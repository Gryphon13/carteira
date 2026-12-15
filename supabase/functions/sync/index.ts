// Sincroniza saldos e movimentações de todas as carteiras e grava uma foto do patrimônio.
// Chamada pela página (usuário logado) ou pelo agendamento diário (cabeçalho x-cron-secret).
import { createClient } from "npm:@supabase/supabase-js@2.58.0";
import { binance, binancePrices, bitcoin, cardano, dotHistErr, evm, Holding, polkadot, priceFromBinance, Result, solana, multiversx, yahoo } from "./providers.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-region",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

async function runWallet(w: any): Promise<Result> {
  switch (w.kind) {
    case "btc":
      return bitcoin(w.address, w.meta);
    case "evm":
      return evm(w.address, w.networks || []);
    case "polkadot":
      return polkadot(w.address);
    case "cardano":
      return cardano(w.address);
    case "solana":
      return solana(w.address);
    case "multiversx":
      return multiversx(w.address);
    case "binance":
      return binance();
    case "cryptocom":
      // saldos calculados na importação do extrato (app da Crypto.com não tem API)
      return {
        holdings: Object.entries(w.meta?.saldos || {}).map(([symbol, amount]) => ({ network: "cryptocom", symbol, amount: Number(amount), name: null, contract: null, price_usd: null })),
        txs: [],
      };
    default:
      throw new Error(`tipo desconhecido: ${w.kind}`);
  }
}

// Tokens falsos: nomes com site/convite ("visit", "claim", ".io"...) são spam; token de contrato
// valendo US$ 500 ou mais fica "suspeito" até você confirmar que é legítimo.
const SYMBOL_BAD = /[\s#$:/]|\.(io|com|org|net|app|xyz|site|finance|vip|club|top|live|gift|info|cc|me|fi|pro|ai)$/i;
const NAME_BAD = /https?:|www\.|\.(io|com|org|net|app|xyz|site|finance|vip|club|top|live|gift|info|cc|me|fi|pro|fitness)\b|visit|claim|airdrop|reward|voucher/i;
function tokenFlag(h: Holding, value: number | null, userFlag: Map<string, string>): string | null {
  if (!h.contract) return null; // moeda nativa da rede (ETH, BNB, POL...)
  const f = userFlag.get(`${h.network}:${h.contract.toLowerCase()}`);
  if (f === "spam") return "spam";
  if (f === "ok") return null;
  if (SYMBOL_BAD.test(h.symbol || "") || NAME_BAD.test(h.name || "")) return "spam";
  if (value != null && value >= 500) return "suspeito";
  return null;
}

// preço pelo CoinGecko para moedas que a Binance não lista (ex.: CRO)
const cgCache = new Map<string, number | null>();
async function cgPrices(syms: string[]) {
  const need = [...new Set(syms.map((x) => x.toLowerCase()))].filter((x) => /^[a-z0-9]{2,10}$/.test(x) && !cgCache.has(x));
  for (let i = 0; i < need.length; i += 40) {
    try {
      const r = await fetch(`https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&include_tokens=top&per_page=250&symbols=${need.slice(i, i + 40).join(",")}`, { headers: { accept: "application/json" } });
      if (!r.ok) break;
      for (const x of await r.json()) {
        const k = String(x.symbol || "").toLowerCase();
        if (!cgCache.has(k) && x.current_price != null) cgCache.set(k, Number(x.current_price));
      }
    } catch { break; }
  }
  for (const x of need) if (!cgCache.has(x)) cgCache.set(x, null);
}

async function syncUser(userId: string, onlyWallet?: string) {
  const t0 = Date.now();
  try {
    const r = await syncUserInner(userId, onlyWallet);
    await admin.from("sync_runs").insert({ user_id: userId, fn: "sync", ms: Date.now() - t0, ok: !r.carteiras.some((c: any) => c.ok === false || c.aviso),
      summary: { carteiras: r.carteiras.map((c: any) => ({ c: c.carteira, ok: c.ok !== false, e: c.erro ?? c.aviso ?? undefined, l: c.leitura ?? undefined })), total_usd: r.total_usd, so: onlyWallet ?? undefined } });
    return r;
  } catch (e) {
    await admin.from("sync_runs").insert({ user_id: userId, fn: "sync", ms: Date.now() - t0, ok: false, summary: { erro: String((e as Error).message || e) } });
    throw e;
  }
}
async function syncUserInner(userId: string, onlyWallet?: string) {
  let q = admin.from("wallets").select("*").eq("user_id", userId).eq("active", true);
  if (onlyWallet) q = q.eq("id", onlyWallet);
  const { data: wallets, error } = await q;
  if (error) throw error;

  const prices = await binancePrices();
  const report: any[] = [];
  const { data: flags } = await admin.from("token_flags").select("network,contract,status").eq("user_id", userId);
  const userFlag = new Map((flags ?? []).map((f) => [`${f.network}:${String(f.contract).toLowerCase()}`, f.status]));

  const results = await Promise.all(
    (wallets ?? []).map(async (w) => {
      const t0 = Date.now();
      try {
        const r = await runWallet(w);
        return { w, r, ms: Date.now() - t0 };
      } catch (e) {
        return { w, err: String((e as Error).message || e), ms: Date.now() - t0 };
      }
    }),
  );

  for (const { w, r, err, ms } of results as any[]) {
    if (err) {
      report.push({ carteira: w.label, ok: false, erro: err, ms });
      continue;
    }
    // Crypto.com: moedas que a Binance não lista (ex.: CRO) ganham preço pelo CoinGecko
    const noPrice = w.kind === "cryptocom" ? (r.holdings as Holding[]).filter((h) => priceFromBinance(h.symbol, prices) == null) : [];
    if (noPrice.length) await cgPrices(noPrice.map((h) => h.symbol));
    const rows = (r.holdings as Holding[]).map((h) => {
      let symbol = h.symbol;
      let price = h.price_usd ?? null;
      if (w.kind === "binance" && symbol.startsWith("LD") && priceFromBinance(symbol, prices) == null) {
        const base = symbol.slice(2);
        if (priceFromBinance(base, prices) != null) symbol = base; // LDBTC (Earn antigo) -> BTC
      }
      if (price == null || !isFinite(price)) price = priceFromBinance(symbol, prices);
      if ((price == null || !isFinite(price)) && w.kind === "cryptocom") price = cgCache.get(symbol.toLowerCase()) ?? null;
      const value = price != null ? price * h.amount : null;
      return {
        flag: tokenFlag(h, value, userFlag),
        user_id: userId,
        wallet_id: w.id,
        source: w.label,
        network: h.network,
        symbol: symbol.toUpperCase(),
        name: h.name ?? null,
        contract: h.contract ?? null,
        amount: h.amount,
        price_usd: price,
        value_usd: value,
      };
    });
    // redes que não puderam ser lidas agora: mantém as linhas anteriores delas
    if (r.partial?.length) {
      const { data: prev, error: ePrev } = await admin.from("holdings").select("*").eq("wallet_id", w.id).in("network", r.partial);
      if (ePrev) { report.push({ carteira: w.label, ok: false, erro: `saldo anterior: ${ePrev.message}`, ms }); continue; }
      for (const h of prev ?? []) { const { id, updated_at, ...keep } = h; rows.push(keep); }
    }
    if (r.meta) await admin.from("wallets").update({ meta: r.meta }).eq("id", w.id);
    // apaga e grava o saldo da carteira na mesma transação: se der erro, fica o saldo anterior
    const { error: e1 } = await admin.rpc("replace_holdings", { p_wallet: w.id, p_rows: rows });
    if (e1) { report.push({ carteira: w.label, ok: false, erro: `saldo: ${e1.message}`, ms }); continue; }
    const txs = (r.txs as any[]).map((t) => ({ ...t, user_id: userId, wallet_id: w.id, source: w.label }));
    for (let i = 0; i < txs.length; i += 500) {
      const { error: e2 } = await admin.from("transactions").upsert(txs.slice(i, i + 500), {
        onConflict: "user_id,network,tx_hash,symbol,direction",
        ignoreDuplicates: false,
      });
      if (e2) { report.push({ carteira: w.label, aviso: `movimentações: ${e2.message}` }); break; }
    }
    const avisos = [r.partial?.length ? `não consegui ler ${r.partial.join(", ")} agora: mantive o saldo anterior dessa parte` : null, r.aviso || null].filter(Boolean);
    report.push({ carteira: w.label, ok: true, ativos: rows.length, movimentacoes: txs.length, ms,
      ...(r.leitura ? { leitura: r.leitura } : {}), ...(avisos.length ? { aviso: avisos.join("; ") } : {}) });
  }

  // Carteiras desativadas saem do patrimônio
  const { data: inactive } = await admin.from("wallets").select("id").eq("user_id", userId).eq("active", false);
  if (inactive?.length) await admin.from("holdings").delete().in("wallet_id", inactive.map((w) => w.id));

  // Foto do patrimônio
  const { data: all } = await admin.from("holdings").select("symbol, source, value_usd").eq("user_id", userId).is("flag", null);
  const cryptoUsd = (all ?? []).reduce((s, h) => s + Number(h.value_usd || 0), 0);
  const bySymbol: Record<string, number> = {};
  for (const h of all ?? []) bySymbol[h.symbol] = (bySymbol[h.symbol] || 0) + Number(h.value_usd || 0);

  const fx = await yahoo("BRL=X");
  const usdBrl = fx?.price || prices.get("USDTBRL") || null;

  const { data: manual } = await admin.from("manual_assets").select("*").eq("user_id", userId);
  let b3Brl = 0, rfBrl = 0, otherBrl = 0;
  for (const a of manual ?? []) {
    const toBrl = (v: number) => (a.currency === "USD" ? v * (usdBrl || 0) : v);
    if (a.kind === "b3") {
      const qt = await yahoo(`${a.symbol.toUpperCase()}.SA`);
      const px = qt?.price ?? Number(a.avg_price || 0);
      b3Brl += toBrl(px * Number(a.quantity));
    } else if (a.kind === "renda_fixa") {
      rfBrl += toBrl(Number(a.current_value ?? Number(a.avg_price || 0) * Number(a.quantity)));
    } else {
      otherBrl += toBrl(Number(a.current_value ?? Number(a.avg_price || 0) * Number(a.quantity)));
    }
  }
  const totalBrl = usdBrl ? cryptoUsd * usdBrl + b3Brl + rfBrl + otherBrl : null;
  const totalUsd = usdBrl ? cryptoUsd + (b3Brl + rfBrl + otherBrl) / usdBrl : cryptoUsd;
  await admin.from("snapshots").insert({
    user_id: userId,
    total_usd: totalUsd,
    usd_brl: usdBrl,
    total_brl: totalBrl,
    breakdown: { cripto_usd: cryptoUsd, b3_brl: b3Brl, renda_fixa_brl: rfBrl, outros_brl: otherBrl, por_ativo_usd: bySymbol },
  });

  return { carteiras: report, total_usd: totalUsd, total_brl: totalBrl, usd_brl: usdBrl };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const body = await req.json().catch(() => ({}));
    const cronSecret = req.headers.get("x-cron-secret");
    if (cronSecret) {
      const { data } = await admin.from("app_config").select("value").eq("key", "cron_secret").single();
      if (!data || data.value !== cronSecret) return json({ erro: "não autorizado" }, 401);
      if (body.teste) {
        // diagnóstico: roda uma fonte sem gravar nada
        const t0 = Date.now();
        try {
          const r = await runWallet(body.teste);
          return json({ ms: Date.now() - t0, holdings: body.semDetalhe ? r.holdings.length : r.holdings, txs: body.semDetalhe ? undefined : body.simbolo ? r.txs.filter((t: any) => String(t.symbol || "").toUpperCase().includes(String(body.simbolo).toUpperCase())) : r.txs.slice(0, 5), n_txs: r.txs.length, leitura: r.leitura, aviso: r.aviso, dot_hist: dotHistErr || undefined });
        } catch (e) {
          return json({ ms: Date.now() - t0, erro: String((e as Error).message || e) });
        }
      }
      const { data: allowed } = await admin.from("allowed_users").select("email");
      const emails = new Set((allowed ?? []).map((a) => a.email.toLowerCase()));
      const { data: users } = await admin.auth.admin.listUsers();
      const out: any[] = [];
      for (const u of users?.users ?? []) {
        if (u.email && emails.has(u.email.toLowerCase())) out.push(await syncUser(u.id));
      }
      return json({ ok: true, usuarios: out.length, resultado: out });
    }

    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u, error } = await admin.auth.getUser(token);
    if (error || !u?.user) return json({ erro: "faça login" }, 401);
    const { data: ok } = await admin.from("allowed_users").select("email").ilike("email", u.user.email || "-").maybeSingle();
    if (!ok) return json({ erro: "usuário sem permissão" }, 403);
    return json({ ok: true, ...(await syncUser(u.user.id, body.wallet_id)) });
  } catch (e) {
    return json({ erro: String((e as Error).message || e) }, 500);
  }
});
