// Fontes de dados de cada rede/corretora.
import { HDKey } from "npm:@scure/bip32@1.6.2";
import * as btc from "npm:@scure/btc-signer@1.6.0";
import { base58 } from "npm:@scure/base@1.1.9";
import { blake2b } from "npm:@noble/hashes@1.5.0/blake2b";
import { isSolAddress, isErdAddress } from "../../../regras.js";

export type Holding = {
  network: string;
  symbol: string;
  name?: string | null;
  contract?: string | null;
  amount: number;
  price_usd?: number | null;
};
export type Tx = {
  network: string;
  tx_hash: string;
  ts: string | null;
  direction: "in" | "out" | "self" | "trade";
  symbol: string | null;
  amount: number | null;
  counterparty?: string | null;
  url?: string | null;
};
// partial: redes cujo saldo não pôde ser lido agora (o servidor mantém o saldo anterior delas)
export type Result = { holdings: Holding[]; txs: Tx[]; meta?: any; partial?: string[]; aviso?: string; leitura?: any };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function fetchJson(url: string, init: RequestInit = {}, tries = 3): Promise<any> {
  let last = "";
  for (let i = 0; i < tries; i++) {
    const r = await fetch(url, {
      ...init,
      headers: { "User-Agent": "carteira-fabio/1.0", ...(init.headers || {}) },
    });
    if (r.status === 429 || r.status >= 500) {
      last = `${r.status} ${await r.text().catch(() => "")}`.slice(0, 200);
      await sleep(800 * (i + 1));
      continue;
    }
    const text = await r.text();
    if (!r.ok) throw new Error(`${new URL(url).host} respondeu ${r.status}: ${text.slice(0, 200)}`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  throw new Error(`${new URL(url).host} indisponível (${last})`);
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    }),
  );
  return out;
}

// ---------------------------------------------------------------- Bitcoin (Trezor)
const ESPLORA = ["https://mempool.space/api", "https://blockstream.info/api"];
async function esplora(path: string): Promise<any> {
  let err: unknown;
  for (const base of ESPLORA) {
    try {
      return await fetchJson(base + path);
    } catch (e) {
      err = e;
    }
  }
  throw err;
}

const VERSIONS: Record<string, number> = { xpub: 0x0488b21e, ypub: 0x049d7cb2, zpub: 0x04b24746 };

function parseBtcInput(input: string): { key?: string; type: string; address?: string } {
  const s = input.trim();
  const m = s.match(/([xyz]pub[1-9A-HJ-NP-Za-km-z]{100,})/);
  if (!m) return { type: "address", address: s };
  const key = m[1];
  if (/^tr\(/i.test(s)) return { key, type: "p2tr" };
  if (/^sh\(wpkh/i.test(s)) return { key, type: "p2sh-p2wpkh" };
  if (/^wpkh\(/i.test(s)) return { key, type: "p2wpkh" };
  if (/^pkh\(/i.test(s)) return { key, type: "p2pkh" };
  const p = key.slice(0, 4);
  return { key, type: p === "zpub" ? "p2wpkh" : p === "ypub" ? "p2sh-p2wpkh" : "p2pkh" };
}

function addrFrom(pub: Uint8Array, type: string): string {
  if (type === "p2wpkh") return btc.p2wpkh(pub).address!;
  if (type === "p2sh-p2wpkh") return btc.p2sh(btc.p2wpkh(pub)).address!;
  if (type === "p2tr") return btc.p2tr(pub.slice(1)).address!;
  return btc.p2pkh(pub).address!;
}

export async function bitcoin(input: string, meta: any = {}): Promise<Result> {
  const parsed = parseBtcInput(input);
  type A = { address: string; funded: number; spent: number; txs: number; chain?: number; idx?: number };
  const used: A[] = [];
  let newMeta: any = undefined;

  const check = async (address: string): Promise<A> => {
    const d = await esplora(`/address/${address}`);
    return {
      address,
      funded: d.chain_stats.funded_txo_sum + d.mempool_stats.funded_txo_sum,
      spent: d.chain_stats.spent_txo_sum + d.mempool_stats.spent_txo_sum,
      txs: d.chain_stats.tx_count + d.mempool_stats.tx_count,
    };
  };

  if (parsed.type === "address") {
    used.push(await check(parsed.address!));
  } else {
    const hd = HDKey.fromExtendedKey(parsed.key!, { private: 0, public: VERSIONS[parsed.key!.slice(0, 4)] });
    const known: { chain: number; idx: number; address: string }[] = Array.isArray(meta?.used) && meta.type === parsed.type ? meta.used : [];
    const deadline = Date.now() + 60_000; // limite de tempo para não estourar a função
    // Endereços já conhecidos (descobertos pelo navegador ou em sincronizações anteriores)
    if (known.length) {
      const res = await pool(known, 4, async (k) => ({ ...(await check(k.address)), chain: k.chain, idx: k.idx }));
      used.push(...res.filter((a) => a.txs > 0));
    }
    // Procura endereços novos depois do último usado (gap menor quando já há histórico)
    const gapLimit = known.length ? 5 : 20;
    for (const chain of [0, 1]) {
      const node = hd.deriveChild(chain);
      const lastKnown = known.filter((k) => k.chain === chain).reduce((m, k) => Math.max(m, k.idx), -1);
      let idx = lastKnown + 1;
      let gap = 0;
      while (gap < gapLimit && idx < 2000) {
        if (Date.now() > deadline) throw new Error(`a leitura do Bitcoin passou de 60s (${used.length} endereços usados até o índice ${idx}). Atualize pela página para a primeira leitura ser feita pelo seu navegador.`);
        const n = gapLimit === 5 ? 5 : 10;
        const batch = Array.from({ length: n }, (_, k) => ({ idx: idx + k, address: addrFrom(node.deriveChild(idx + k).publicKey!, parsed.type) }));
        idx += n;
        const res = await pool(batch, 4, async (b) => ({ ...(await check(b.address)), chain, idx: b.idx }));
        for (const a of res) {
          if (a.txs > 0) {
            used.push(a);
            gap = 0;
          } else gap++;
        }
      }
    }
    newMeta = { type: parsed.type, used: used.map((a) => ({ chain: a.chain, idx: a.idx, address: a.address })), at: new Date().toISOString() };
  }

  const sats = used.reduce((s, a) => s + a.funded - a.spent, 0);
  const holdings: Holding[] = [{ network: "bitcoin", symbol: "BTC", name: "Bitcoin", amount: sats / 1e8 }];

  // Movimentações: últimas transações dos endereços usados
  const mine = new Set(used.map((a) => a.address));
  const seen = new Map<string, any>();
  const recent = used.slice(-15); // endereços mais recentes
  const lists = await pool(recent, 5, (a) => esplora(`/address/${a.address}/txs`).catch(() => []));
  for (const l of lists) for (const t of l as any[]) seen.set(t.txid, t);
  const txs: Tx[] = [...seen.values()]
    .map((t) => {
      const out = t.vout.filter((o: any) => mine.has(o.scriptpubkey_address)).reduce((s: number, o: any) => s + o.value, 0);
      const inn = t.vin.filter((i: any) => i.prevout && mine.has(i.prevout.scriptpubkey_address))
        .reduce((s: number, i: any) => s + i.prevout.value, 0);
      const net = out - inn;
      return {
        network: "bitcoin",
        tx_hash: t.txid,
        ts: t.status?.block_time ? new Date(t.status.block_time * 1000).toISOString() : new Date().toISOString(),
        direction: net > 0 ? "in" : net < 0 ? "out" : "self",
        symbol: "BTC",
        amount: Math.abs(net) / 1e8,
        url: `https://mempool.space/tx/${t.txid}`,
      } as Tx;
    })
    .sort((a, b) => (b.ts || "").localeCompare(a.ts || ""))
    .slice(0, 60);
  return { holdings, txs, meta: newMeta };
}

// ---------------------------------------------------------------- EVM (MetaMask, BSC...) via Alchemy
export const EVM_NETWORKS: Record<string, { native: string; name: string; explorer: string }> = {
  "eth-mainnet": { native: "ETH", name: "Ethereum", explorer: "https://etherscan.io/tx/" },
  "bnb-mainnet": { native: "BNB", name: "BNB Smart Chain", explorer: "https://bscscan.com/tx/" },
  "matic-mainnet": { native: "POL", name: "Polygon", explorer: "https://polygonscan.com/tx/" },
  "arb-mainnet": { native: "ETH", name: "Arbitrum", explorer: "https://arbiscan.io/tx/" },
  "opt-mainnet": { native: "ETH", name: "Optimism", explorer: "https://optimistic.etherscan.io/tx/" },
  "base-mainnet": { native: "ETH", name: "Base", explorer: "https://basescan.org/tx/" },
  "avax-mainnet": { native: "AVAX", name: "Avalanche", explorer: "https://snowtrace.io/tx/" },
  "linea-mainnet": { native: "ETH", name: "Linea", explorer: "https://lineascan.build/tx/" },
  "zksync-mainnet": { native: "ETH", name: "zkSync", explorer: "https://explorer.zksync.io/tx/" },
  "scroll-mainnet": { native: "ETH", name: "Scroll", explorer: "https://scrollscan.com/tx/" },
  // Moonbeam (GLMR) não está na Alchemy: lida pela Subscan (mesma chave da Polkadot)
  "moonbeam-mainnet": { native: "GLMR", name: "Moonbeam", explorer: "https://moonbeam.subscan.io/tx/" },
};

function units(raw: string, decimals: number): number {
  const v = BigInt(raw);
  const d = 10n ** BigInt(decimals);
  return Number(v / d) + Number(v % d) / Number(d);
}

export async function evm(address: string, networks: string[]): Promise<Result> {
  const key = Deno.env.get("ALCHEMY_API_KEY");
  if (!key) throw new Error("Falta a chave da Alchemy (ALCHEMY_API_KEY) no Supabase");
  const all = networks.length ? networks : ["eth-mainnet", "bnb-mainnet", "matic-mainnet", "arb-mainnet", "base-mainnet", "opt-mainnet"];
  const nets = all.filter((n) => n !== "moonbeam-mainnet");
  const holdings: Holding[] = [];
  const extraTx: Tx[] = [];
  const partial: string[] = [];
  if (all.includes("moonbeam-mainnet")) {
    try { const m = await moonbeam(address); holdings.push(...m.holdings); extraTx.push(...m.txs); }
    catch { partial.push("moonbeam-mainnet"); } // Subscan fora: mantém o saldo anterior dessa rede
  }
  for (let i = 0; i < nets.length; i += 5) {
    const chunk = nets.slice(i, i + 5);
    let pageKey: string | undefined;
    do {
      const body: any = {
        addresses: [{ address, networks: chunk }],
        withMetadata: true,
        withPrices: true,
        includeNativeTokens: true,
        includeErc20Tokens: true,
      };
      if (pageKey) body.pageKey = pageKey;
      const r = await fetchJson(`https://api.g.alchemy.com/data/v1/${key}/assets/tokens/by-address`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      for (const t of r.data?.tokens ?? []) {
        if (t.error || !t.tokenBalance) continue;
        const native = !t.tokenAddress;
        const meta = t.tokenMetadata || {};
        const dec = native ? 18 : meta.decimals ?? 18;
        let amount = 0;
        try {
          amount = units(t.tokenBalance, dec);
        } catch {
          continue;
        }
        if (!(amount > 0)) continue;
        const price = (t.tokenPrices || []).find((p: any) => String(p.currency).toLowerCase() === "usd");
        holdings.push({
          network: t.network,
          symbol: (native ? EVM_NETWORKS[t.network]?.native : meta.symbol) || "?",
          name: native ? EVM_NETWORKS[t.network]?.name : meta.name,
          contract: t.tokenAddress ?? null,
          amount,
          price_usd: price ? Number(price.value) : null,
        });
      }
      pageKey = r.data?.pageKey || undefined;
    } while (pageKey);
  }

  // Movimentações: histórico completo (todas as páginas) de entrada e saída por rede
  const SPAMSYM = /[\s#$:/]|\.(io|com|org|net|app|xyz|site|finance|vip|club|top|live|gift|info|cc|me|fi|pro|ai)$/i;
  const agg = new Map<string, Tx>();
  await pool(nets, 3, async (net) => {
    for (const dir of ["out", "in"] as const) {
      let pageKey: string | undefined;
      let pages = 0;
      do {
        const params: any = {
          fromBlock: "0x0",
          toBlock: "latest",
          category: net === "eth-mainnet" || net === "matic-mainnet" ? ["external", "internal", "erc20"] : ["external", "erc20"],
          withMetadata: true,
          excludeZeroValue: true,
          maxCount: "0x3e8",
          order: "desc",
        };
        if (pageKey) params.pageKey = pageKey;
        params[dir === "out" ? "fromAddress" : "toAddress"] = address;
        let r: any;
        try {
          r = await fetchJson(`https://${net}.g.alchemy.com/v2/${key}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "alchemy_getAssetTransfers", params: [params] }),
          });
        } catch (_e) {
          break; // rede sem suporte a histórico
        }
        for (const t of r.result?.transfers ?? []) {
          if (!t.asset || SPAMSYM.test(t.asset)) continue; // tokens com site no nome = golpe
          const k = `${net}|${t.hash}|${t.asset}|${dir}`;
          const prev = agg.get(k);
          if (prev) {
            prev.amount = (prev.amount || 0) + (t.value || 0);
            continue;
          }
          agg.set(k, {
            network: net,
            tx_hash: t.hash,
            ts: t.metadata?.blockTimestamp ?? null,
            direction: dir,
            symbol: t.asset,
            amount: t.value ?? null,
            counterparty: dir === "out" ? t.to : t.from,
            url: (EVM_NETWORKS[net]?.explorer ?? "") + t.hash,
          });
        }
        pageKey = r.result?.pageKey;
        pages++;
      } while (pageKey && pages < 10);
    }
  });
  const txs = [...agg.values(), ...extraTx];
  return { holdings, txs, ...(partial.length ? { partial } : {}) };
}

// Moonbeam pela Subscan: saldo de GLMR (total, inclusive staking) e transferências de GLMR (entradas do
// crowdloan e de staking entram como "in"; saques de corretora casam pelo valor e horário)
async function moonbeam(address: string): Promise<Result> {
  const s = await subscan("moonbeam", "/api/v2/scan/search", { key: address });
  if (s.code !== 0) throw new Error(s.message || `Subscan ${s.code}`);
  const acc = s.data?.account || {};
  const holdings: Holding[] = [];
  const bal = Number(acc.balance || 0);
  if (bal > 0) holdings.push({ network: "moonbeam-mainnet", symbol: "GLMR", name: "Moonbeam", amount: bal });
  const txs: Tx[] = [];
  const me = address.toLowerCase();
  for (let page = 0; page < 40; page++) {
    const t = await subscan("moonbeam", "/api/v2/scan/transfers", { address, row: 25, page });
    if (t.code !== 0) throw new Error(t.message || `Subscan ${t.code}`);
    const list = t.data?.transfers ?? [];
    for (const x of list) {
      if (!x.success) continue;
      const out = String(x.from).toLowerCase() === me, inn = String(x.to).toLowerCase() === me;
      if (out === inn) continue;
      txs.push({ network: "moonbeam-mainnet", tx_hash: x.hash || x.extrinsic_index, ts: new Date(x.block_timestamp * 1000).toISOString(), direction: out ? "out" : "in",
        symbol: x.asset_symbol || "GLMR", amount: Number(x.amount), counterparty: out ? x.to : x.from, url: `https://moonbeam.subscan.io/extrinsic/${x.extrinsic_index || x.hash}` });
    }
    if (list.length < 25) break;
    await sleep(1100);
  }
  return { holdings, txs };
}

// Chamada à Subscan: chave da PubFi (pf_sk_…) pelo gateway gratuito, ou chave direta da Subscan
function subscan(net: string, path: string, body: unknown): Promise<any> {
  const key = (Deno.env.get("SUBSCAN_API_KEY") || "").trim();
  if (!key) return Promise.reject(new Error("sem chave (SUBSCAN_API_KEY)"));
  return key.startsWith("pf_sk_")
    ? fetchJson(`https://api.pubfi.ai/v1/gateway/subscan/${net}${path}:free`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: JSON.stringify(body) }, 2)
    : fetchJson(`https://${net}.api.subscan.io${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": key }, body: JSON.stringify(body) }, 2);
}

// ---------------------------------------------------------------- Polkadot via Subscan
const DOT_NETS = ["polkadot", "assethub-polkadot"]; // Heima: o gateway gratuito (PubFi) não atende essa rede; só o saldo vem pelo nó público
// Saldo direto da blockchain (nós públicos da Parity, sem chave): System.Account de cada rede.
// Desde a migração de 2025 o DOT fica no Asset Hub; a rede principal (relay) é consultada também.
const DOT_RPC: Record<string, string> = {
  "assethub-polkadot": "https://polkadot-asset-hub-rpc.polkadot.io",
  polkadot: "https://rpc.polkadot.io",
};
const hexOf = (u: Uint8Array) => [...u].map((b) => b.toString(16).padStart(2, "0")).join("");
// conta (chave pública de 32 bytes) de um endereço SS58 em qualquer formato (1…, 5…, 15…)
function dotAcc(address: string): Uint8Array {
  const raw = base58.decode(address.trim());
  return raw.length === 35 ? raw.slice(1, 33) : raw.slice(2, 34); // prefixo de 1 ou 2 bytes
}
const sameAcc = (a: string, b: string) => { try { return hexOf(dotAcc(a)) === hexOf(dotAcc(b)); } catch { return a === b; } };
async function dotRpc(address: string): Promise<Holding[]> {
  const acc = dotAcc(address);
  const key = "0x26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9" + hexOf(blake2b(acc, { dkLen: 16 })) + hexOf(acc);
  const out: Holding[] = [];
  let ok = 0;
  for (const [net, url] of Object.entries(DOT_RPC)) {
    try {
      const r = await fetchJson(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "state_getStorage", params: [key] }) });
      ok++;
      const h: string | null = r.result;
      if (!h || h.length < 2 + 96) continue;
      const le = (from: number) => { let v = 0n; for (let i = 15; i >= 0; i--) v = (v << 8n) + BigInt(parseInt(h.slice(2 + (from + i) * 2, 4 + (from + i) * 2), 16)); return v; };
      const amt = Number(le(16) + le(32)) / 1e10; // livre + reservado (DOT em nomination pool fica na conta do pool e não entra)
      if (amt > 0) out.push({ network: net, symbol: "DOT", name: "Polkadot", amount: amt });
    } catch { /* nó indisponível */ }
  }
  if (!ok) throw new Error("nós públicos da Polkadot indisponíveis no momento");
  // Heima (antiga Litentry, token HEI): mesma chave da carteira Polkadot. Livre e reservado (staking com coletor)
  // em linhas separadas; nó público próprio da rede. Se não responder, segue sem a Heima.
  try {
    const r = await fetchJson("https://rpc.heima-parachain.heima.network", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "state_getStorage", params: [key] }) });
    const h: string | null = r.result;
    if (h && h.length >= 2 + 96) {
      const le = (from: number) => { let v = 0n; for (let i = 15; i >= 0; i--) v = (v << 8n) + BigInt(parseInt(h.slice(2 + (from + i) * 2, 4 + (from + i) * 2), 16)); return v; };
      const free = Number(le(16)) / 1e18, res = Number(le(32)) / 1e18;
      if (free > 0) out.push({ network: "heima", symbol: "HEI", name: "Heima (ex-Litentry)", amount: free });
      if (res > 0) out.push({ network: "heima-staking", symbol: "HEI", name: "HEI em staking (reservado)", amount: res });
    }
  } catch { /* nó da Heima indisponível */ }
  return out;
}
export let dotHistErr = "";
export async function polkadot(address: string): Promise<Result> {
  const holdings = await dotRpc(address);
  // movimentações: precisam de chave (PubFi pf_sk_… ou Subscan direta); sem ela, só o saldo
  dotHistErr = "";
  const txs = await polkadotHist(address).catch((e) => { dotHistErr = String(e?.message || e); return [] as Tx[]; });
  return { holdings, txs };
}
// Histórico via Subscan. Chave da PubFi (gratuita, pf_sk_…) passa pelo gateway api.pubfi.ai;
// chave direta da Subscan (planos pagos) vai em X-API-Key no host da rede.
async function polkadotHist(address: string): Promise<Tx[]> {
  const key = (Deno.env.get("SUBSCAN_API_KEY") || "").trim();
  if (!key) throw new Error("sem chave (SUBSCAN_API_KEY)");
  const pubfi = key.startsWith("pf_sk_");
  const post = (net: string, path: string, body: unknown) =>
    pubfi
      ? fetchJson(`https://api.pubfi.ai/v1/gateway/subscan/${net}${path}:free`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          body: JSON.stringify(body),
        }, 2)
      : fetchJson(`https://${net}.api.subscan.io${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-API-Key": key },
          body: JSON.stringify(body),
        }, 2);
  const txs: Tx[] = [];
  const errs: string[] = [];
  let okNets = 0;
  const ROWS = [100, 50, 25, 10];
  let row = 100;
  for (const net of DOT_NETS) {
    try {
      for (let page = 0; page < 40; page++) {
        let t: any;
        for (;;) {
          try {
            t = await post(net, "/api/v2/scan/transfers", { address, row, page });
            break;
          } catch (e) {
            // o plano grátis limita linhas por página: diminui e tenta de novo
            const i = ROWS.indexOf(row);
            if (/row_limit/.test(String((e as Error).message)) && i < ROWS.length - 1 && page === 0) { row = ROWS[i + 1]; continue; }
            throw e;
          }
        }
        if (t.code !== 0) throw new Error(t.message || `código ${t.code}`);
        const list = t.data?.transfers ?? [];
        for (const x of list) {
          if (!x.success) continue;
          const out = sameAcc(x.from, address);
          if (out && sameAcc(x.to, address)) continue;
          txs.push({
            network: net,
            tx_hash: x.hash || x.extrinsic_index,
            ts: new Date(x.block_timestamp * 1000).toISOString(),
            direction: out ? "out" : "in",
            symbol: net === "heima" ? (!x.asset_symbol || /^(LIT|HEI)$/i.test(x.asset_symbol) ? "HEI" : x.asset_symbol) : x.asset_symbol || "DOT", // LIT virou HEI 1:1
            amount: Number(x.amount),
            counterparty: out ? x.to : x.from,
            url: `https://${net}.subscan.io/extrinsic/${x.extrinsic_index || x.hash}`,
          });
        }
        if (list.length < row) break;
        await sleep(pubfi ? 1100 : 300);
      }
      okNets++;
    } catch (e) {
      errs.push(`${net}: ${String((e as Error).message || e).slice(0, 160)}`);
    }
  }
  if (!okNets) throw new Error(`Subscan${pubfi ? " via PubFi" : ""} — ${errs.join(" | ")}`);
  if (errs.length) dotHistErr = errs.join(" | ");
  return txs;
}

// ---------------------------------------------------------------- Cardano via Koios
const KOIOS = "https://api.koios.rest/api/v1";
export async function cardano(input: string): Promise<Result> {
  const post = (path: string, body: unknown) =>
    fetchJson(KOIOS + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let stake: string | null = null;
  let addr: string | null = null;
  let lovelace = 0n;
  const s = input.trim();
  if (s.startsWith("stake1")) stake = s;
  else {
    addr = s;
    const info = await post("/address_info", { _addresses: [s] });
    stake = info?.[0]?.stake_address ?? null;
    if (!stake) lovelace = BigInt(info?.[0]?.balance ?? 0);
  }
  if (stake) {
    const acc = await post("/account_info", { _stake_addresses: [stake] });
    lovelace = BigInt(acc?.[0]?.total_balance ?? 0);
  }
  const holdings: Holding[] = [{ network: "cardano", symbol: "ADA", name: "Cardano", amount: Number(lovelace) / 1e6 }];

  // Movimentações: histórico completo (para conciliar com os saques das corretoras)
  let list: any[] = [];
  if (stake) {
    for (let off = 0; off < 5000; off += 1000) {
      const page: any[] = await fetchJson(`${KOIOS}/account_txs?_stake_address=${stake}&order=block_time.desc&offset=${off}&limit=1000`);
      list.push(...page);
      if (page.length < 1000) break;
    }
  } else list = await post("/address_txs", { _addresses: [addr] });
  const last = list.sort((a, b) => (b.block_time ?? 0) - (a.block_time ?? 0)).slice(0, 600);
  const txs: Tx[] = [];
  const isMine = (o: any) => (stake ? o.stake_addr === stake : o.payment_addr?.bech32 === addr);
  for (let i = 0; i < last.length; i += 50) {
    const info = await post("/tx_info", { _tx_hashes: last.slice(i, i + 50).map((t) => t.tx_hash), _inputs: true });
    for (const t of info) {
      const out = (t.outputs || []).filter(isMine).reduce((s: number, o: any) => s + Number(o.value), 0);
      const inn = (t.inputs || []).filter(isMine).reduce((s: number, o: any) => s + Number(o.value), 0);
      const net = out - inn;
      txs.push({
        network: "cardano",
        tx_hash: t.tx_hash,
        ts: t.tx_timestamp ? new Date(t.tx_timestamp * 1000).toISOString() : null,
        direction: net > 0 ? "in" : net < 0 ? "out" : "self",
        symbol: "ADA",
        amount: Math.abs(net) / 1e6,
        url: `https://cardanoscan.io/transaction/${t.tx_hash}`,
      });
    }
  }
  return { holdings, txs };
}

// ---------------------------------------------------------------- Binance (chave só de leitura)
const BINANCE = "https://api.binance.com";
async function signed(path: string, params: Record<string, string | number> = {}, method = "GET"): Promise<any> {
  const apiKey = Deno.env.get("BINANCE_API_KEY");
  const secret = Deno.env.get("BINANCE_API_SECRET");
  if (!apiKey || !secret) throw new Error("Faltam BINANCE_API_KEY / BINANCE_API_SECRET no Supabase");
  const q = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])), recvWindow: "10000", timestamp: String(Date.now()) });
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(q.toString()));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return fetchJson(`${BINANCE}${path}?${q}&signature=${hex}`, { method, headers: { "X-MBX-APIKEY": apiKey } }, 2);
}

export async function binance(): Promise<Result> {
  const holdings: Holding[] = [];
  const add = (network: string, asset: string, amount: number) => {
    if (amount > 0) holdings.push({ network, symbol: asset, amount });
  };
  const acc = await signed("/api/v3/account", { omitZeroBalances: "true" });
  for (const b of acc.balances ?? []) add("binance-spot", b.asset, Number(b.free) + Number(b.locked));
  // Funding e Earn: se a consulta falhar, NÃO vira saldo zero — a rede entra em "partial" e o saldo anterior fica
  const partial: string[] = [];
  const fund = await signed("/sapi/v1/asset/get-funding-asset", {}, "POST").catch(() => null);
  if (fund == null) partial.push("binance-funding");
  for (const b of fund ?? []) add("binance-funding", b.asset, Number(b.free) + Number(b.locked) + Number(b.freeze || 0));
  const flex = await signed("/sapi/v1/simple-earn/flexible/position", { size: 100 }).catch(() => null);
  const locked = await signed("/sapi/v1/simple-earn/locked/position", { size: 100 }).catch(() => null);
  if (flex == null || locked == null) partial.push("binance-earn");
  else {
    for (const r of flex.rows ?? []) add("binance-earn", r.asset, Number(r.totalAmount));
    for (const r of locked.rows ?? []) add("binance-earn", r.asset, Number(r.amount));
  }

  const txs: Tx[] = [];
  const dep = await signed("/sapi/v1/capital/deposit/hisrec", { limit: 100 }).catch(() => []);
  for (const d of dep ?? []) {
    if (d.status !== 1 && d.status !== 6) continue;
    txs.push({
      network: "binance",
      tx_hash: d.txId || `dep-${d.id || d.insertTime}`,
      ts: new Date(d.insertTime).toISOString(),
      direction: "in",
      symbol: d.coin,
      amount: Number(d.amount),
      counterparty: `depósito via ${d.network}`,
      url: null,
    });
  }
  const wd = await signed("/sapi/v1/capital/withdraw/history", { limit: 100 }).catch(() => []);
  for (const w of wd ?? []) {
    if (w.status !== 6) continue;
    txs.push({
      network: "binance",
      tx_hash: w.txId || `wd-${w.id}`,
      ts: new Date(w.completeTime || w.applyTime + "Z").toISOString(),
      direction: "out",
      symbol: w.coin,
      amount: Number(w.amount),
      counterparty: `saque via ${w.network} para ${w.address}`,
      url: null,
    });
  }
  return { holdings, txs, partial };
}

// ---------------------------------------------------------------- Preços
export async function binancePrices(): Promise<Map<string, number>> {
  const all = await fetchJson(`${BINANCE}/api/v3/ticker/price`);
  return new Map((all as any[]).map((p) => [p.symbol, Number(p.price)]));
}

const STABLE = new Set(["USDT", "USDC", "FDUSD", "BUSD", "DAI", "TUSD", "USDP", "USD1", "USDE", "PYUSD"]);
export function priceFromBinance(sym: string, m: Map<string, number>): number | null {
  const s = sym.toUpperCase();
  if (STABLE.has(s)) return m.get(`${s}USDT`) ?? 1;
  if (s === "BRL") return 1 / (m.get("USDTBRL") || 5.5);
  return m.get(`${s}USDT`) ?? m.get(`${s}FDUSD`) ?? m.get(`${s}USDC`) ??
    (m.get(`${s}BTC`) && m.get("BTCUSDT") ? m.get(`${s}BTC`)! * m.get("BTCUSDT")! : null);
}

// Yahoo Finance: B3 e dólar comercial
export async function yahoo(symbol: string): Promise<{ price: number; prev: number; time: number; currency: string } | null> {
  try {
    const r = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=5m`, {
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    const m = r.chart?.result?.[0]?.meta;
    if (!m) return null;
    return { price: m.regularMarketPrice, prev: m.chartPreviousClose ?? m.previousClose, time: m.regularMarketTime, currency: m.currency };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- Solana (RPC da Alchemy, com o nó público de reserva)
const SPL_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
// moedas mais comuns (o resto vem do catálogo da Jupiter)
const SPL_KNOWN: Record<string, { s: string; n: string }> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { s: "USDC", n: "USD Coin" },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { s: "USDT", n: "Tether" },
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: { s: "JUP", n: "Jupiter" },
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: { s: "BONK", n: "Bonk" },
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: { s: "MSOL", n: "Marinade SOL" },
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: { s: "JITOSOL", n: "Jito Staked SOL" },
  "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R": { s: "RAY", n: "Raydium" },
  HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3: { s: "PYTH", n: "Pyth Network" },
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: { s: "WIF", n: "dogwifhat" },
};
export { isSolAddress, isErdAddress };

async function solRpc(method: string, params: any[]): Promise<any> {
  const key = Deno.env.get("ALCHEMY_API_KEY");
  const urls = [key ? `https://solana-mainnet.g.alchemy.com/v2/${key}` : null, "https://api.mainnet-beta.solana.com"].filter(Boolean) as string[];
  let last: any = null;
  for (const url of urls) {
    try {
      const r = await fetchJson(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }) });
      if (r.error) { last = new Error(`${method}: ${r.error.message || JSON.stringify(r.error)}`); continue; }
      return r.result;
    } catch (e) { last = e; }
  }
  throw last ?? new Error(`${method}: sem resposta`);
}

// nome e preço dos tokens pelo catálogo público da Jupiter (sem chave); sem resposta = só o endereço do token
async function splMeta(mints: string[]): Promise<Map<string, { s: string; n: string; p: number | null; v?: boolean }>> {
  const out = new Map<string, { s: string; n: string; p: number | null; v?: boolean }>();
  for (const m of mints) if (SPL_KNOWN[m]) out.set(m, { ...SPL_KNOWN[m], p: null, v: true });
  const ask = mints; // nome conhecido fica; preço vem do catálogo
  for (let i = 0; i < ask.length; i += 50) {
    try {
      const r = await fetchJson(`https://lite-api.jup.ag/tokens/v2/search?query=${ask.slice(i, i + 50).join(",")}`);
      for (const t of Array.isArray(r) ? r : []) {
        const prev = out.get(t.id);
        out.set(t.id, { s: prev?.s || String(t.symbol || "").toUpperCase(), n: prev?.n || t.name || null, p: Number(t.usdPrice) || null, v: !!prev?.v || t.isVerified === true || (Array.isArray(t.tags) && t.tags.includes("verified")) });
      }
    } catch { /* catálogo fora do ar: segue sem nome/preço */ }
  }
  return out;
}

// Token da Solana: o símbolo só é usado puro quando o token é conhecido/verificado; senão leva o começo do
// identificador (mint), para um "USDC" falso não se misturar com o verdadeiro no preço médio.
const solSym = (mint: string, m?: { s: string; v?: boolean }) => !m?.s ? mint.slice(0, 6) + "…" : m.v ? m.s : `${m.s}·${mint.slice(0, 4)}`;
export const SOL_LIMIT = 300;

export async function solana(address: string): Promise<Result> {
  const owner = String(address || "").trim();
  if (!isSolAddress(owner)) throw new Error("endereço Solana inválido (precisa decodificar em 32 bytes)");
  const holdings: Holding[] = [];
  // saldo em SOL (lamports) e contas de token (SPL e Token-2022)
  const bal = await solRpc("getBalance", [owner, { commitment: "confirmed" }]);
  const sol = Number(bal?.value ?? 0) / 1e9;
  if (sol > 0) holdings.push({ network: "solana", symbol: "SOL", name: "Solana", amount: sol });
  const accts: any[] = [];
  for (const programId of SPL_PROGRAMS) {
    const r = await solRpc("getTokenAccountsByOwner", [owner, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }]);
    accts.push(...(r?.value ?? []));
  }
  const byMint = new Map<string, number>();
  for (const a of accts) {
    const info = a.account?.data?.parsed?.info;
    const amt = Number(info?.tokenAmount?.uiAmountString ?? info?.tokenAmount?.uiAmount ?? 0);
    if (info?.mint && amt > 0) byMint.set(info.mint, (byMint.get(info.mint) || 0) + amt);
  }
  const meta = await splMeta([...byMint.keys()]);
  for (const [mint, amt] of byMint) {
    const m = meta.get(mint);
    holdings.push({ network: "solana", symbol: solSym(mint, m), name: m?.n || null, contract: mint, amount: amt, price_usd: m?.p ?? null });
  }

  // movimentações: assinaturas do endereço principal e de cada conta de token (uma entrada de token
  // costuma citar só a conta de token, não o dono). Junta, ordena pela mais recente e corta em 300 ANTES
  // de buscar os detalhes. Falhas são contadas: leitura incompleta vira aviso ("parcial"), não "ok".
  const leitura: any = { assinaturas_principal: 0, contas_token: accts.length, assinaturas_contas_token: 0, lidas: 0, falhas: 0, falhas_listagem: 0, cortado: false, historico_anterior: false };
  const bySig = new Map<string, any>();
  // Pagina cada endereço até acabar o histórico. Para antes só quando a página já é mais antiga que as 300
  // transações mais recentes juntando tudo (daí em diante nenhuma entraria no corte) — corte justificado.
  const listAll = async (addr: string) => {
    let before: string | undefined, n = 0;
    for (let p = 0; p < 50; p++) { // 5.000 assinaturas por endereço: trava de segurança, avisada
      const page = await solRpc("getSignaturesForAddress", [addr, { limit: 100, ...(before ? { before } : {}) }]);
      if (!page?.length) return { n, antigo: false };
      for (const s of page) { n++; if (!s.err && !bySig.has(s.signature)) bySig.set(s.signature, s); }
      if (page.length < 100) return { n, antigo: false };
      before = page[page.length - 1].signature;
      const lastT = page[page.length - 1].blockTime ?? 0;
      let newer = 0;
      for (const v of bySig.values()) if ((v.blockTime ?? 0) > lastT) newer++;
      if (newer >= SOL_LIMIT) return { n, antigo: true };
    }
    leitura.trava_paginas = true;
    return { n, antigo: true };
  };
  const r0 = await listAll(owner); // falha aqui = erro da carteira inteira (o saldo anterior fica)
  leitura.assinaturas_principal = r0.n;
  if (r0.antigo) leitura.historico_anterior = true;
  for (const a of accts) {
    try {
      const r = await listAll(a.pubkey);
      leitura.assinaturas_contas_token += r.n;
      if (r.antigo) leitura.historico_anterior = true;
    } catch { leitura.falhas_listagem++; }
  }
  let sigs = [...bySig.values()].sort((x, y) => (y.blockTime ?? 0) - (x.blockTime ?? 0));
  if (sigs.length > SOL_LIMIT) { sigs = sigs.slice(0, SOL_LIMIT); leitura.cortado = true; leitura.historico_anterior = true; }
  leitura.listadas = sigs.length;

  const txs: Tx[] = [];
  const allMints = new Set<string>();
  const parsed: any[] = [];
  const failed: any[] = [];
  const getTx = (sig: string) => solRpc("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
  const take = (s: any, t: any) => { parsed.push([s, t]); for (const b of [...(t.meta?.preTokenBalances || []), ...(t.meta?.postTokenBalances || [])]) if (b.owner === owner) allMints.add(b.mint); };
  // 8 consultas por vez; as que falharem são tentadas de novo, uma a uma
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < sigs.length) {
      const s = sigs[next++];
      try { const t = await getTx(s.signature); if (t) take(s, t); else failed.push(s); } catch { failed.push(s); }
    }
  }));
  const still: any[] = [];
  for (const s of failed) { try { const t = await getTx(s.signature); if (t) take(s, t); else still.push(s); } catch { still.push(s); } }
  leitura.lidas = parsed.length;
  leitura.falhas = still.length;

  const tmeta = await splMeta([...allMints].filter((m) => !meta.has(m)));
  for (const [k, v] of meta) tmeta.set(k, v);
  for (const [s, t] of parsed) {
    const ts = t.blockTime ? new Date(t.blockTime * 1000).toISOString() : null;
    const keys = (t.transaction?.message?.accountKeys || []).map((k: any) => (typeof k === "string" ? k : k.pubkey));
    const i = keys.indexOf(owner);
    const url = `https://solscan.io/tx/${s.signature}`;
    if (i >= 0) {
      const fee = i === 0 ? Number(t.meta?.fee || 0) : 0; // taxa paga pelo dono não é transferência
      const d = (Number(t.meta?.postBalances?.[i] ?? 0) - Number(t.meta?.preBalances?.[i] ?? 0) + fee) / 1e9;
      if (Math.abs(d) >= 1e-9) {
        // contraparte: a outra conta com variação de sinal oposto (transferência simples)
        let cp: string | null = null;
        (t.meta?.postBalances || []).forEach((pb: number, j: number) => { if (j !== i && Math.sign(pb - t.meta.preBalances[j]) === -Math.sign(d) && !cp) cp = keys[j]; });
        txs.push({ network: "solana", tx_hash: s.signature, ts, direction: d > 0 ? "in" : "out", symbol: "SOL", amount: Math.abs(d), counterparty: cp, url });
      }
    }
    const pre = new Map<string, number>(), post = new Map<string, number>();
    for (const b of t.meta?.preTokenBalances || []) if (b.owner === owner) pre.set(b.mint, (pre.get(b.mint) || 0) + Number(b.uiTokenAmount?.uiAmountString || 0));
    for (const b of t.meta?.postTokenBalances || []) if (b.owner === owner) post.set(b.mint, (post.get(b.mint) || 0) + Number(b.uiTokenAmount?.uiAmountString || 0));
    for (const mint of new Set([...pre.keys(), ...post.keys()])) {
      const d = (post.get(mint) || 0) - (pre.get(mint) || 0);
      if (Math.abs(d) < 1e-12) continue;
      txs.push({ network: "solana", tx_hash: s.signature, ts, direction: d > 0 ? "in" : "out", symbol: solSym(mint, tmeta.get(mint)), amount: Math.abs(d), counterparty: null, url });
    }
  }
  const avisos: string[] = [];
  if (leitura.falhas) avisos.push(`${leitura.falhas} de ${leitura.listadas} transação(ões) não puderam ser lidas (tento de novo na próxima atualização)`);
  if (leitura.falhas_listagem) avisos.push(`não consegui listar ${leitura.falhas_listagem} conta(s) de token`);
  if (leitura.historico_anterior) avisos.push(`há histórico anterior às ${SOL_LIMIT} transações mais recentes (não lido; ${leitura.assinaturas_principal + leitura.assinaturas_contas_token} assinatura(s) listadas)`);
  return { holdings, txs, leitura, ...(avisos.length ? { aviso: avisos.join("; ") } : {}) };
}


// ------------------------------------------------------------------ MultiversX (antiga Elrond; app Maiar/xPortal)
// API pública oficial (sem chave): saldo de EGLD, tokens ESDT, EGLD delegado (staking) e transferências
// (EGLD e tokens, nos dois sentidos). Delegar e sacar do staking não é venda: vira "self" (fica de fora do custo).
const MVX = "https://api.multiversx.com";
const MVX_LIMIT = 2000;
// contratos de delegação (staking providers) ficam no espaço de contratos de sistema
const isMvxDelegation = (a: string) => /^erd1qqqqqqqqqqqqqqqpqqqqqqqqqqqqqqqqqqqqqqqqqqqqq/.test(a || "");
const STAKE_FN = new Set(["delegate", "stake", "unDelegate", "unStake", "withdraw", "unBond", "reDelegateRewards", "unJail"]);
const mvxAmt = (v: string, d: number) => { const n = Number(v || 0) / 10 ** d; return isFinite(n) ? n : 0; };
const mvxSym = (t: any) => { const tk = String(t.ticker || t.token || t.identifier || "").split("-")[0].toUpperCase(); const id = String(t.token || t.identifier || ""); return t.svgUrl || t.assets ? tk : `${tk}·${(id.split("-")[1] || "").slice(0, 4)}`; };

export async function multiversx(address: string): Promise<Result> {
  const me = String(address || "").trim().toLowerCase();
  if (!isErdAddress(me)) throw new Error("endereço MultiversX inválido (começa com erd1 e tem 62 caracteres; um endereço 0x da MetaMask não serve para esta rede)");
  const holdings: Holding[] = [];
  const acct = await fetchJson(`${MVX}/accounts/${me}`);
  const egld = mvxAmt(acct?.balance, 18);
  if (egld > 0) holdings.push({ network: "multiversx", symbol: "EGLD", name: "MultiversX", amount: egld });
  // EGLD delegado (staking): continua sendo seu; entra como posição separada
  let staked = 0;
  for (const path of ["delegation", "delegation-legacy"]) {
    try {
      const d = await fetchJson(`${MVX}/accounts/${me}/${path}`);
      for (const x of Array.isArray(d) ? d : [d]) {
        staked += mvxAmt(x?.userActiveStake, 18) + mvxAmt(x?.claimableRewards, 18) + (x?.userUndelegatedList || []).reduce((a: number, u: any) => a + mvxAmt(u.amount, 18), 0);
        staked += mvxAmt(x?.userWithdrawOnlyStake, 18) + mvxAmt(x?.userWaitingStake, 18) + mvxAmt(x?.userUnstakedStake, 18) + mvxAmt(x?.userDeferredPaymentStake, 18);
      }
    } catch { /* sem delegação */ }
  }
  if (staked > 1e-9) holdings.push({ network: "multiversx-staking", symbol: "EGLD", name: "EGLD delegado (staking)", amount: staked });
  const toks = await fetchJson(`${MVX}/accounts/${me}/tokens?size=500`);
  for (const t of Array.isArray(toks) ? toks : []) {
    const amt = mvxAmt(t.balance, Number(t.decimals ?? 18));
    if (amt > 0) holdings.push({ network: "multiversx", symbol: mvxSym(t), name: t.name || null, contract: t.identifier, amount: amt, price_usd: Number(t.price) || null });
  }

  // transferências (mais recentes primeiro), até 2.000
  const leitura: any = { listadas: 0, usadas: 0, ignoradas: 0, historico_anterior: false };
  const items: any[] = [];
  const fields = "txHash,sender,receiver,value,function,type,status,timestamp,action,originalTxHash";
  for (let from = 0; from < MVX_LIMIT; from += 100) {
    const page = await fetchJson(`${MVX}/accounts/${me}/transfers?from=${from}&size=100&status=success&order=desc&fields=${fields}`);
    if (!Array.isArray(page) || !page.length) break;
    items.push(...page);
    if (page.length < 100) break;
    if (from + 100 >= MVX_LIMIT) leitura.historico_anterior = true;
  }
  leitura.listadas = items.length;
  const txs: Tx[] = [];
  // resultado de contrato (SCR) vem com função "transfer": a função que vale é a da transação que o originou
  // (withdraw = EGLD voltando do staking; claimRewards = recompensa)
  const fnOf = new Map(items.map((i: any) => [i.txHash, String(i.function || "")]));
  for (const it of items) {
    const ts = it.timestamp ? new Date(it.timestamp * 1000).toISOString() : null;
    const hash = it.txHash, url = `https://explorer.multiversx.com/transactions/${it.originalTxHash || it.txHash}`;
    const own = String(it.function || it.action?.arguments?.functionName || "");
    const fn = it.type === "SmartContractResult" && it.originalTxHash && fnOf.get(it.originalTxHash) ? fnOf.get(it.originalTxHash)! : own;
    let used = false;
    // EGLD
    const v = mvxAmt(it.value, 18);
    if (v > 0 && (it.sender === me || it.receiver === me) && it.sender !== it.receiver) {
      const out = it.sender === me, cp = out ? it.receiver : it.sender;
      const stake = isMvxDelegation(cp) && (STAKE_FN.has(fn) || out); // delegar / sacar do staking: não é venda nem compra
      txs.push({ network: "multiversx", tx_hash: hash, ts, direction: stake ? "self" : out ? "out" : "in", symbol: "EGLD", amount: v, counterparty: cp, url });
      used = true;
    }
    // tokens ESDT (só fungíveis; LP de farm/NFT ficam de fora e são contados)
    const tr = it.action?.arguments?.transfers;
    if (Array.isArray(tr) && tr.length) {
      const to = it.action?.arguments?.receiver || it.receiver;
      for (const t of tr) {
        if (t.type && t.type !== "FungibleESDT") { leitura.ignoradas++; continue; }
        const out = it.sender === me && to !== me, inn = to === me && it.sender !== me;
        if (!out && !inn) continue;
        const sym = mvxSym(t);
        if (sym === "EGLD" && v > 0) continue; // EGLD já contado pelo valor da transação
        txs.push({ network: "multiversx", tx_hash: hash, ts, direction: out ? "out" : "in", symbol: sym, amount: mvxAmt(t.value, Number(t.decimals ?? 18)), counterparty: out ? to : it.sender, url });
        used = true;
      }
    }
    if (used) leitura.usadas++;
  }
  const avisos: string[] = [];
  if (leitura.historico_anterior) avisos.push(`há histórico anterior às ${MVX_LIMIT} transferências mais recentes (não lido)`);
  if (leitura.ignoradas) avisos.push(`${leitura.ignoradas} movimentação(ões) de tokens de farm/LP ou NFT não entraram no cálculo`);
  return { holdings, txs, leitura, ...(avisos.length ? { aviso: avisos.join("; ") } : {}) };
}
