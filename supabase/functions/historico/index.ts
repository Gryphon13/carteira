// Importa o histórico de operações da Binance (spot, convert e compras com reais),
// calcula o preço médio de cada ativo e grava as compras/vendas em Movimentações.
// Incremental: cada chamada continua de onde a anterior parou.
import { createClient } from "npm:@supabase/supabase-js@2.58.0";
import { buildTransfers, buildTransfersV20, isStab, norm, STABLE, unmatchedWalletOuts } from "./transfers.ts";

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

const BINANCE = "https://api.binance.com";
const DAY = 86_400_000;
const START = Date.UTC(2019, 0, 1); // até onde voltar no tempo
const XFER_LIVE = true;
// baixas com data (2ª auditoria, item 01): só na simulação até o Fábio ver a comparação
const DATED_LIVE = true;
// regras da 3ª auditoria: só na simulação até aprovação (a simulação usa por padrão; {"rules":"v21"} força as atuais)
const RULES_V22_LIVE = true;
const QUOTES = ["USDT", "FDUSD", "USDC", "BRL", "BTC", "ETH", "BNB", "BUSD", "TUSD"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url: string, init: RequestInit = {}, tries = 3): Promise<any> {
  let last = "";
  for (let i = 0; i < tries; i++) {
    const r = await fetch(url, init);
    if (r.status === 429 || r.status === 418 || r.status >= 500) {
      last = `${r.status} ${(await r.text().catch(() => "")).slice(0, 150)}`;
      const wait = Number(r.headers.get("retry-after") || 0) * 1000 || 1500 * (i + 1);
      if (r.status === 418 || wait > 20_000) break;
      await sleep(wait);
      continue;
    }
    const text = await r.text();
    if (!r.ok) throw new Error(`Binance ${r.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text);
  }
  throw new Error(`Binance limitou as consultas (${last}). Tente de novo em alguns minutos.`);
}

async function signed(path: string, params: Record<string, string | number> = {}): Promise<any> {
  const apiKey = Deno.env.get("BINANCE_API_KEY");
  const secret = Deno.env.get("BINANCE_API_SECRET");
  if (!apiKey || !secret) throw new Error("Faltam BINANCE_API_KEY / BINANCE_API_SECRET no Supabase");
  const q = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])), recvWindow: "15000", timestamp: String(Date.now()) });
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(q.toString()));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return fetchJson(`${BINANCE}${path}?${q}&signature=${hex}`, { headers: { "X-MBX-APIKEY": apiKey } });
}

// ---------------------------------------------------------------- preços históricos (fechamento diário)
const klines = new Map<string, Map<number, number>>();
const fetched = new Map<string, [number, number][]>(); // períodos já consultados por par
async function close(sym: string, ts: number): Promise<number | null> {
  const day = Math.floor(ts / DAY) * DAY;
  let m = klines.get(sym);
  if (!m) klines.set(sym, (m = new Map()));
  if (m.has(day)) return m.get(day)!;
  const ranges = fetched.get(sym) || [];
  if (!ranges.some(([a, b]) => day >= a && day <= b)) {
    const start = day - 400 * DAY;
    ranges.push([start, start + 999 * DAY]);
    fetched.set(sym, ranges);
    try {
      const k = await fetchJson(`${BINANCE}/api/v3/klines?symbol=${sym}&interval=1d&startTime=${start}&limit=1000`);
      for (const c of k as any[]) m.set(c[0], Number(c[4]));
    } catch (e) {
      // par que não existe na Binance (400) é normal; qualquer outra falha interrompe o cálculo
      // para não gravar custo errado por falta de preço
      if (!/Binance 400/.test(String((e as Error).message))) throw new Error(`preço histórico de ${sym} indisponível agora: ${(e as Error).message}`);
    }
  }
  let best: number | null = null, dist = Infinity;
  for (const [d, v] of m) if (Math.abs(d - day) < dist) { dist = Math.abs(d - day); best = v; }
  const v = dist <= 7 * DAY ? best : null;
  if (v != null) m.set(day, v);
  return v;
}
async function usdAt(asset: string, ts: number): Promise<number | null> {
  if (isStab(asset)) return 1;
  if (asset === "BRL") {
    const r = await close("USDTBRL", ts);
    return r ? 1 / r : null;
  }
  return close(`${asset}USDT`, ts);
}
async function brlPerUsd(ts: number): Promise<number> {
  return (await close("USDTBRL", ts)) || 5.2;
}

// ---------------------------------------------------------------- leitura paginada segura
// ordem por chave única (senão linhas com o mesmo horário podem repetir ou sumir entre páginas)
// e qualquer erro interrompe o cálculo: melhor não gravar nada do que gravar com dados faltando
async function readAll(what: string, make: () => any): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await make().range(from, from + 999);
    if (error) throw new Error(`leitura de ${what} falhou (página ${from / 1000 + 1}): ${error.message}`);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

// ---------------------------------------------------------------- estado
async function getState(userId: string): Promise<Map<string, string>> {
  const { data } = await admin.from("sync_state").select("key,value").eq("user_id", userId);
  return new Map((data ?? []).map((r) => [r.key, r.value]));
}
async function setState(userId: string, key: string, value: string | number) {
  await admin.from("sync_state").upsert({ user_id: userId, key, value: String(value) });
}
async function saveTrades(userId: string, rows: any[]) {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await admin.from("binance_trades").upsert(rows.slice(i, i + 500).map((r) => ({ ...r, user_id: userId })), { onConflict: "user_id,id", ignoreDuplicates: true });
    if (error) throw error;
  }
}

async function run(userId: string, opts: { dry?: boolean; trace?: string; rules?: string; listFlows?: boolean; backDays?: number } = {}) {
  const t0 = Date.now();
  try {
    const r = await runInner(userId, opts);
    // faixa de incerteza: o mesmo cálculo SEM o limite "nunca abaixo do saldo atual das carteiras"
    try {
      const alt: any = await runInner(userId, { ...opts, dry: true, internal: true, noCap: true, trace: undefined, rules: opts.dry ? opts.rules : (RULES_V22_LIVE ? "v22" : "v21") });
      const base = r._cmp, faixa: any[] = [];
      for (const [sym, a] of Object.entries<any>(base.cb)) {
        const b = alt.cb[sym];
        const pmA = a.usd / a.qty, pmB = b && b.qty > 0 ? b.usd / b.qty : null;
        if (pmB == null || Math.abs(pmB / pmA - 1) > 0.005 || Math.abs((b?.qty || 0) / a.qty - 1) > 0.005)
          faixa.push({ ativo: sym, pm_usd: +pmA.toPrecision(6), pm_usd_sem_limite: pmB != null ? +pmB.toPrecision(6) : null, qtd: +a.qty.toFixed(6), qtd_sem_limite: b ? +b.qty.toFixed(6) : 0,
            qtd_sem_custo_sem_limite: +Math.max(0, a.qty - (b?.qty || 0)).toFixed(6) });
      }
      const anos: any[] = [];
      // todos os anos, em centavos (sem arredondar nem omitir diferenças pequenas)
      for (const y of [...new Set([...Object.keys(base.gy), ...Object.keys(alt.gy)])].sort()) {
        const a = Math.round((base.gy[y] || 0) * 100) / 100, b = Math.round((alt.gy[y] || 0) * 100) / 100;
        anos.push({ ano: +y, lucro: a, lucro_sem_limite: b, dif: Math.round((b - a) * 100) / 100 });
      }
      r.faixa = { ativos: faixa, anos };
    } catch (e) { r.faixa = { erro: String((e as Error).message || e) }; }
    if (!opts.dry) await admin.from("sync_runs").insert({ user_id: userId, fn: "historico", ms: Date.now() - t0, ok: true,
      summary: { aviso: r.aviso, spot: r.spot, convert: r.convert, compras_com_reais: r.compras_com_reais, completo: r.completo, transferencias: r.transferencias, alienacoes: r.alienacoes,
        sem_registro: r.saiu_das_carteiras_sem_registro, baixas_datadas: r.baixas_datadas, baixas_lista: r.baixas_lista, ambiguas: r.transferencias_ambiguas, faixa: r.faixa, regras: r.regras } });
    return r;
  } catch (e) {
    if (!opts.dry) await admin.from("sync_runs").insert({ user_id: userId, fn: "historico", ms: Date.now() - t0, ok: false, summary: { erro: String((e as Error).message || e) } });
    throw e;
  }
}
async function runInner(userId: string, opts: { dry?: boolean; trace?: string; noCap?: boolean; rules?: string; internal?: boolean; listFlows?: boolean; backDays?: number } = {}) {
  const t0 = Date.now();
  const v22 = opts.dry ? opts.rules !== "v21" : RULES_V22_LIVE;
  const left = () => 110_000 - (Date.now() - t0);
  const state = await getState(userId);
  const rep: any = { spot: { pares: 0, novas: 0 }, convert: { novas: 0 }, compras_com_reais: { novas: 0 }, completo: true };

  if (!opts.dry) {
  // ---------- 1) Spot: todos os pares dos ativos que você tem ou já teve
  const tick = await fetchJson(`${BINANCE}/api/v3/ticker/price`);
  const exists = new Set((tick as any[]).map((t) => t.symbol));
  const { data: hold } = await admin.from("holdings").select("symbol").eq("user_id", userId);
  const { data: past } = await admin.from("binance_trades").select("base").eq("user_id", userId).neq("kind", "csv").limit(5000);
  const assets = new Set([...(hold ?? []).map((h) => h.symbol), ...(past ?? []).map((p) => p.base)]);
  const pairs: { sym: string; base: string; quote: string }[] = [];
  for (const a of assets) for (const q of QUOTES) if (a !== q && exists.has(a + q)) pairs.push({ sym: a + q, base: a, quote: q });
  rep.spot.pares = pairs.length;
  let pi = 0;
  const worker = async () => {
    while (pi < pairs.length && left() > 40_000) {
      const p = pairs[pi++];
      let from = Number(state.get(`spot:${p.sym}`) ?? -1) + 1;
      while (left() > 40_000) {
        const list = await signed("/api/v3/myTrades", { symbol: p.sym, fromId: from, limit: 1000 });
        if (!list.length) break;
        await saveTrades(userId, list.map((t: any) => ({
          id: `spot:${p.sym}:${t.id}`, kind: "spot", ts: new Date(t.time).toISOString(), base: p.base, quote: p.quote,
          base_qty: Number(t.qty), quote_qty: Number(t.quoteQty), is_buy: !!t.isBuyer, fee: Number(t.commission), fee_asset: t.commissionAsset,
        })));
        rep.spot.novas += list.length;
        from = list[list.length - 1].id + 1;
        await setState(userId, `spot:${p.sym}`, from - 1);
        if (list.length < 1000) break;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (pi < pairs.length) rep.completo = false;

  // ---------- 2) Convert e compras com reais: janelas de 30 dias
  // primeiro o período novo (desde a última vez), depois volta no tempo até 2019
  const now = Date.now();
  let newest = Number(state.get("win:newest") ?? 0);
  let oldest = Number(state.get("win:oldest") ?? 0);
  if (!newest) { newest = now - 30 * DAY; oldest = now - 30 * DAY; }
  const windows: [number, number][] = [];
  for (let s = newest; s < now; s += 30 * DAY) windows.push([s, Math.min(s + 30 * DAY - 1, now)]);
  for (let e = oldest; e > START; e -= 30 * DAY) windows.push([Math.max(e - 30 * DAY, START), e - 1]);
  let lastConvert = 0;
  for (const [s, e] of windows) {
    if (left() < 8_000) { rep.completo = false; break; }
    // convert: no máximo ~1 consulta por segundo (limite da Binance)
    const wait = 1100 - (Date.now() - lastConvert);
    if (wait > 0) await sleep(wait);
    lastConvert = Date.now();
    const cv = await signed("/sapi/v1/convert/tradeFlow", { startTime: s, endTime: e, limit: 1000 });
    const cvRows = (cv.list ?? []).filter((x: any) => x.orderStatus === "SUCCESS").map((x: any) => ({
      id: `convert:${x.orderId}`, kind: "convert", ts: new Date(x.createTime).toISOString(), base: x.toAsset, quote: x.fromAsset,
      base_qty: Number(x.toAmount), quote_qty: Number(x.fromAmount), is_buy: true, fee: null, fee_asset: null,
    }));
    const fiatRows: any[] = [];
    // compras/vendas com reais: se a consulta falhar, este período NÃO é marcado como lido (tenta de novo na próxima vez)
    let fiatFail: string | null = null;
    for (const type of [0, 1]) {
      if (fiatFail) break;
      for (let page = 1; page < 20; page++) {
        const fp = await signed("/sapi/v1/fiat/payments", { transactionType: type, beginTime: s, endTime: e, page, rows: 500 })
          .catch((err: Error) => { fiatFail = String(err?.message || err); return null; });
        if (!fp) break;
        const data = (fp.data ?? []).filter((x: any) => String(x.status).toLowerCase() === "completed");
        for (const x of data) {
          fiatRows.push(type === 0
            ? { id: `fiat:${x.orderNo}`, kind: "fiat", ts: new Date(Number(x.createTime)).toISOString(), base: x.cryptoCurrency, quote: x.fiatCurrency, base_qty: Number(x.obtainAmount), quote_qty: Number(x.sourceAmount), is_buy: true, fee: Number(x.totalFee || 0), fee_asset: x.fiatCurrency }
            : { id: `fiat:${x.orderNo}`, kind: "fiat", ts: new Date(Number(x.createTime)).toISOString(), base: x.cryptoCurrency, quote: x.fiatCurrency, base_qty: Number(x.sourceAmount), quote_qty: Number(x.obtainAmount), is_buy: false, fee: Number(x.totalFee || 0), fee_asset: x.fiatCurrency });
        }
        if ((fp.data ?? []).length < 500) break;
      }
    }
    if (fiatFail) {
      rep.completo = false;
      rep.aviso = `compras com reais de ${new Date(s).toISOString().slice(0, 10)} a ${new Date(e).toISOString().slice(0, 10)} não puderam ser lidas (${String(fiatFail).slice(0, 120)}); o período fica para a próxima atualização`;
      break;
    }
    await saveTrades(userId, [...cvRows, ...fiatRows]);
    rep.convert.novas += cvRows.length;
    rep.compras_com_reais.novas += fiatRows.length;
    if (s >= newest) { newest = Math.max(newest, Math.min(e + 1, now)); await setState(userId, "win:newest", newest); }
    else { oldest = Math.min(oldest, s); await setState(userId, "win:oldest", oldest); }
  }
  rep.historico_ate = new Date(Math.max(oldest, START)).toISOString().slice(0, 10);
  }

  // ---------- 3) Preço médio (custo médio ponderado) e movimentações
  const trades = await readAll("operações da Binance", () => admin.from("binance_trades").select("*").eq("user_id", userId).order("ts").order("id"));
  type Pos = { qty: number; usd: number; brl: number; n: number; first: string | null; last: string | null };
  const pos = new Map<string, Pos>();
  const P = (a: string) => pos.get(a) || (pos.set(a, { qty: 0, usd: 0, brl: 0, n: 0, first: null, last: null }), pos.get(a)!);
  const add = (a: string, q: number, usd: number, brl: number, ts: string) => {
    if (isStab(a) || a === "BRL" || !(q > 0)) return;
    const p = P(a);
    p.qty += q; p.usd += usd; p.brl += brl; p.n++;
    p.first ??= ts; p.last = ts;
  };
  const sub = (a: string, q: number, ts: string) => {
    if (isStab(a) || a === "BRL" || !(q > 0)) return;
    const p = P(a);
    if (p.qty > 0) {
      const f = Math.min(q, p.qty) / p.qty;
      p.usd *= 1 - f; p.brl *= 1 - f; p.qty -= Math.min(q, p.qty);
    }
    p.n++; p.last = ts;
  };
  // taxa de transferência entre contas próprias: a quantidade diminui, o custo total fica
  const fee = (a: string, q: number, ts: string) => {
    if (isStab(a) || a === "BRL" || !(q > 0)) return;
    const p = P(a);
    p.qty = Math.max(0, p.qty - q); p.n++; p.last = ts;
  };
  // quanto de cada moeda saiu das corretoras para carteiras próprias (continua no seu custo)
  const outside = new Map<string, number>();
  // troca de nome do token (redenominação / migração): o custo passa do antigo para o novo
  const rename = (from: string, fromQty: number, to: string, toQty: number, ts: string) => {
    const p = P(from);
    const f = p.qty > 0 ? Math.min(fromQty, p.qty) / p.qty : 0;
    const usd = p.usd * f, brl = p.brl * f;
    p.usd -= usd; p.brl -= brl; p.qty -= Math.min(fromQty, p.qty); p.n++; p.last = ts;
    if (isStab(to) || !(toQty > 0)) return;
    const q = P(to);
    q.qty += toQty; q.usd += usd; q.brl += brl; q.n++; q.first ??= ts; q.last = ts;
  };
  const RENAMES = new Set(["LUNA>LUNC", "RNDR>RENDER", "MATIC>POL", "AGIX>FET", "OCEAN>FET", "FXS>FRAX", "FTM>S", "MKR>SKY", "EOS>A"]);
  // depósitos, saques, rendimentos, taxas e ajustes vindos do extrato (CSV)
  const moves = await readAll("extrato da Binance", () => admin.from("transactions").select("id,ts,direction,symbol,amount,tx_hash,counterparty")
    .eq("user_id", userId).eq("network", "binance").like("tx_hash", "csv-%").order("ts").order("id"));
  // Crypto.com (extrato do app): compras, vendas, recompensas e transferências, com o valor em US$ da data
  const cdc = await readAll("extrato da Crypto.com", () => admin.from("transactions").select("id,ts,direction,symbol,amount,quote_asset,quote_amount,tx_hash,counterparty")
    .eq("user_id", userId).eq("network", "cryptocom").order("ts").order("id"));
  // ---------- transferências entre contas próprias (corretora ↔ carteira, corretora ↔ corretora)
  // não são compra nem venda: o custo continua o mesmo, só a taxa da rede diminui a quantidade
  const apiMoves = await readAll("saques e depósitos da Binance", () => admin.from("transactions").select("id,ts,direction,symbol,amount,tx_hash,counterparty")
    .eq("user_id", userId).eq("network", "binance").in("direction", ["in", "out"]).not("tx_hash", "like", "csv-%").order("ts").order("id"));
  const wtx = await readAll("movimentações das carteiras", () => admin.from("transactions").select("id,ts,direction,symbol,amount,network,wallet_id,tx_hash,counterparty")
    .eq("user_id", userId).in("direction", ["in", "out"]).not("network", "in", "(binance,cryptocom)").order("ts").order("id"));
  // XFER_LIVE: liga a regra nova no cálculo gravado (até lá, só na simulação)
  const xfer: any = opts.dry && opts.rules === "v20" ? { ...buildTransfersV20(moves, apiMoves, cdc, wtx), walletUsed: new Set(), ambiguous: [] }
    : opts.dry || XFER_LIVE ? buildTransfers(moves, apiMoves, cdc, wtx, { v22 }) : { map: new Map(), apiKeep: [], stats: null, walletUsed: new Set(), ambiguous: [] };
  rep.transferencias = xfer.stats;
  if (xfer.ambiguous.length) rep.transferencias_ambiguas = xfer.ambiguous.slice(0, 100);
  // 01 — saídas das carteiras sem destino conhecido: baixa na própria data
  const wOuts = opts.dry || DATED_LIVE ? unmatchedWalletOuts(wtx, xfer.walletUsed, { v22, backDays: opts.dry ? opts.backDays : undefined }) : [];
  const datedOut: any[] = [];
  // "Asset Recovery" (sai o token antigo) + "Token Swap - Distribution" (entra o novo) em até 4 dias = troca de nome
  const used = new Set<any>();
  const renameEv: any[] = [];
  for (const i of moves.filter((m) => m.direction === "in" && /Token Swap - Distribution/i.test(m.counterparty || ""))) {
    const ti = new Date(i.ts).getTime();
    const o = moves.find((m) => !used.has(m) && m.direction === "out" && /Asset Recovery/i.test(m.counterparty || "") && ti - new Date(m.ts).getTime() >= 0 && ti - new Date(m.ts).getTime() < 4 * DAY);
    if (!o) continue;
    used.add(o); used.add(i);
    renameEv.push({ ts: i.ts, from: o.symbol, fromQty: Number(o.amount), to: i.symbol, toQty: Number(i.amount) });
  }
  type Ev = { ts: string; kind: "trade" | "move" | "rename" | "cdc" | "wout"; x: any };
  const events: Ev[] = [
    ...trades.map((t) => ({ ts: t.ts, kind: "trade" as const, x: t })),
    ...moves.filter((m) => !used.has(m) && !m.tx_hash.startsWith("csv-fut")).map((m) => ({ ts: m.ts, kind: "move" as const, x: m })),
    ...renameEv.map((r) => ({ ts: r.ts, kind: "rename" as const, x: r })),
    ...cdc.map((m) => ({ ts: m.ts, kind: "cdc" as const, x: m })),
    ...xfer.apiKeep.map((m: any) => ({ ts: m.ts, kind: "move" as const, x: m })),
    ...wOuts.map((m: any) => ({ ts: m.ts, kind: "wout" as const, x: m })),
  ].sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
  // ganho de capital: cada alienação (venda ou troca por outra cripto) com o custo médio da época
  const gains: any[] = [];
  const isCashQ = (q: string) => isStab(q) || q === "BRL" || q === "USD";
  const realize = (sym: string, q: number, procBrl: number, ts: string, venue: string, kind: string, counter: string | null) => {
    if (isCashQ(sym) || !(q > 0)) return;
    const p = pos.get(sym);
    const f = p && p.qty > 0 ? Math.min(q, p.qty) / p.qty : 0;
    gains.push({ user_id: userId, ts, symbol: sym, qty: q, proceeds_brl: procBrl || 0, cost_brl: p ? p.brl * f : 0, venue, kind, counter });
  };
  // posição de cada ativo em 31/12 de cada ano (horário de Brasília)
  const BRT = 3 * 3600_000;
  const yearRows: any[] = [];
  let curYear: number | null = null;
  const snap = (y: number) => {
    for (const [symbol, p] of pos) if (p.qty > 1e-12) yearRows.push({ user_id: userId, year: y, symbol, qty: p.qty, cost_usd: p.usd, cost_brl: p.brl });
  };
  // saldos de hoje (corretoras e carteiras): servem para a cobertura e para não baixar moeda que ainda está nas carteiras
  const { data: hold, error: eHold } = await admin.from("holdings").select("symbol,amount,network").eq("user_id", userId);
  if (eHold) throw new Error(`leitura dos saldos falhou: ${eHold.message}`);
  const bal = new Map<string, number>(), walBal = new Map<string, number>();
  for (const h of hold ?? []) {
    const k = norm(h.symbol), a = Number(h.amount || 0);
    bal.set(k, (bal.get(k) || 0) + a);
    if (!/^binance|^cryptocom/.test(h.network || "")) walBal.set(k, (walBal.get(k) || 0) + a);
  }
  const txRows: any[] = [];
  // dinheiro que entrou e saiu das criptos (para a rentabilidade): negativo = aporte, positivo = retirada
  const flows: any[] = [];
  const flow = async (tsIso: string, ms: number, brl: number | null, usd: number | null, kind: string, sym: string) => {
    const fx = await brlPerUsd(ms);
    if (usd == null && brl != null) usd = brl / fx;
    if (brl == null && usd != null) brl = usd * fx;
    if (!usd || !isFinite(usd)) return;
    flows.push({ ts: tsIso, brl, usd, kind, symbol: sym });
  };
  const mkt = async (sym: string, a: number, ms: number) => (isStab(sym) ? a : ((await usdAt(sym, ms)) ?? 0) * a) || null;
  // rastro de um ativo (só na simulação): como a quantidade e o preço médio mudaram em cada evento
  const trace: any[] = [];
  let curEv: any = null, lastQ = -1, lastU = -1;
  const traceOn = opts.trace ? () => {
    const p = pos.get(opts.trace!);
    if (!p || !curEv) return;
    if (Math.abs(p.qty - lastQ) > 1e-9 || Math.abs(p.usd - lastU) > 1e-6) {
      const x = curEv.x;
      trace.push({ ts: String(curEv.ts).slice(0, 10), ev: curEv.kind === "trade" ? `${x.is_buy ? "compra" : "venda"} ${x.base}/${x.quote} ${x.kind}` : `${curEv.kind} ${x.direction ?? ""} ${x.symbol ?? ""} ${x.amount ?? ""} ${xfer.map.get(x)?.kind ?? ""}`.trim(),
        qtd: +p.qty.toFixed(4), pm_usd: p.qty > 0 ? +(p.usd / p.qty).toFixed(4) : null });
      lastQ = p.qty; lastU = p.usd;
    }
  } : null;
  for (const ev of events) {
    const ts = new Date(ev.ts).getTime();
    const y = new Date(ts - BRT).getUTCFullYear();
    if (curYear == null) curYear = y;
    while (y > curYear) { snap(curYear); curYear++; }
    if (opts.trace && traceOn) { traceOn(); }
    curEv = ev;
    if (ev.kind === "move" || ev.kind === "cdc") {
      const tr = xfer.map.get(ev.x);
      if (tr) {
        const m = ev.x, a = Number(m.amount);
        if (tr.kind === "skip") continue; // ponta de chegada de uma transferência entre corretoras
        if (tr.kind === "x2x" || tr.kind === "toWallet") {
          fee(m.symbol, a - tr.recv, m.ts);
          if (tr.kind === "toWallet") outside.set(norm(m.symbol), (outside.get(norm(m.symbol)) || 0) + tr.recv);
          continue;
        }
        if (tr.kind === "fromWallet") {
          const back = Math.min(a, outside.get(norm(m.symbol)) || 0);
          outside.set(norm(m.symbol), (outside.get(norm(m.symbol)) || 0) - back);
          const rest = a - back; // o que veio de fora do que a corretora registrou: entra pelo preço do dia
          if (rest > 1e-12) {
            const px = await usdAt(m.symbol, ts);
            if (px) add(m.symbol, rest, rest * px, rest * px * (await brlPerUsd(ts)), m.ts);
            // veio de carteira sua (ex.: fruto de troca em DEX): já fazia parte do patrimônio, não é aporte novo
          }
          continue;
        }
      }
    }
    if (ev.kind === "wout") {
      // nunca baixa abaixo do que as carteiras ainda têm hoje (essa parte continua sua, com o custo de origem)
      const m = ev.x, k = norm(m.symbol), have = outside.get(k) || 0, q = Math.min(Number(m.amount), opts.noCap ? have : Math.max(0, have - (walBal.get(k) || 0)));
      if (q > 1e-12) {
        outside.set(k, have - q);
        sub(k, q, m.ts);
        const v = await mkt(k, q, ts);
        datedOut.push({ ts: m.ts, ativo: k, qtd: +q.toFixed(8), rede: m.network, valor_usd: v != null ? +v.toFixed(2) : null });
      }
      continue;
    }
    if (ev.kind === "rename") { rename(ev.x.from, ev.x.fromQty, ev.x.to, ev.x.toQty, ev.ts); continue; }
    if (ev.kind === "cdc") {
      const m = ev.x, a = Number(m.amount), q = m.quote_asset || null, qa = Number(m.quote_amount || 0);
      const fx = await brlPerUsd(ts);
      const usdOfQuote = async () => !q || !qa ? null : q === "USD" || isStab(q) ? qa : q === "BRL" ? qa / fx : ((await usdAt(q, ts)) ?? 0) * qa || null;
      if (m.symbol !== "BRL" && q !== null && (m.direction === "buy" || m.direction === "sell") && (q === "BRL" || q === "USD")) {
        const v = q === "BRL" ? qa : null, u = q === "USD" ? qa : null;
        await flow(m.ts, ts, v != null ? (m.direction === "buy" ? -v : v) : null, u != null ? (m.direction === "buy" ? -u : u) : null, m.direction === "buy" ? "compra" : "venda", m.symbol);
      }
      if (m.direction === "out" && /Sold /i.test(m.counterparty || "") && q === "USD" && qa) await flow(m.ts, ts, null, qa, "venda", m.symbol);
      if (m.symbol !== "BRL" && ((m.direction === "in" && /Deposit/i.test(m.counterparty || "")) || (m.direction === "out" && /Withdraw/i.test(m.counterparty || "")))) {
        const v = await mkt(m.symbol, a, ts);
        if (v) await flow(m.ts, ts, null, m.direction === "out" ? v : -v, m.direction === "out" ? "saque" : "deposito", m.symbol);
      }
      if (m.direction === "buy") {
        let usd = await usdOfQuote();
        if (usd == null) { const px = await usdAt(m.symbol, ts); usd = px ? px * a : 0; }
        if (q && !isCashQ(q)) realize(q, qa, usd * fx, m.ts, "cryptocom", "permuta", m.symbol);
        add(m.symbol, a, usd, q === "BRL" ? qa : usd * fx, m.ts);
        if (q && q !== "USD") sub(q, qa, m.ts);
      } else if (m.direction === "sell") {
        const pu = await usdOfQuote();
        realize(m.symbol, a, q === "BRL" ? qa : (pu || 0) * fx, m.ts, "cryptocom", q && !isCashQ(q) ? "permuta" : "venda", q);
        sub(m.symbol, a, m.ts);
        if (q && q !== "USD" && q !== "BRL") { const u = await usdOfQuote(); add(q, qa, u || 0, (u || 0) * fx, m.ts); }
      } else if (m.direction === "in") {
        let usd = q === "USD" && qa ? qa : null;
        if (usd == null) { const px = await usdAt(m.symbol, ts); if (px) usd = px * a; }
        if (usd != null) add(m.symbol, a, usd, usd * fx, m.ts);
      } else if (m.direction === "out") sub(m.symbol, a, m.ts);
      continue;
    }
    if (ev.kind === "move") {
      const m = ev.x, a = Number(m.amount);
      // saque para terceiros / depósito vindo de fora (não casou com conta sua): conta como retirada / aporte
      const isApi = !/^csv-/.test(m.tx_hash || "");
      if (m.symbol !== "BRL" && (isApi || /^csv-(in|out)-/.test(m.tx_hash || ""))) {
        const v = await mkt(m.symbol, a, ts);
        if (v) await flow(m.ts, ts, null, m.direction === "out" ? v : -v, m.direction === "out" ? "saque" : "deposito", m.symbol);
      }
      if (m.direction === "out") sub(m.symbol, a, m.ts);
      else {
        // entrada (depósito, rendimento, ajuste): custo = preço do dia
        const px = await usdAt(m.symbol, ts);
        if (px) add(m.symbol, a, a * px, a * px * (await brlPerUsd(ts)), m.ts);
      }
      continue;
    }
    const t = ev.x;
    const bq = Number(t.base_qty), qq = Number(t.quote_qty);
    let usd: number | null = null;
    if (isStab(t.quote)) usd = qq;
    else if (t.quote === "BRL") usd = qq / (await brlPerUsd(ts));
    else { const px = await usdAt(t.quote, ts); if (px) usd = qq * px; }
    if (usd == null) { const px = await usdAt(t.base, ts); usd = px ? bq * px : 0; }
    const brl = t.quote === "BRL" ? qq : usd * (await brlPerUsd(ts));
    if (t.quote === "BRL") await flow(t.ts, ts, t.is_buy ? -qq : qq, null, t.is_buy ? "compra" : "venda", t.base);
    else if (t.base === "BRL") await flow(t.ts, ts, t.is_buy ? bq : -bq, null, t.is_buy ? "venda" : "compra", t.quote);
    if (RENAMES.has(`${t.quote}>${t.base}`)) {
      rename(t.quote, qq, t.base, bq, t.ts);
      txRows.push({ user_id: userId, wallet_id: null, source: "Binance", network: "binance", tx_hash: t.id, ts: t.ts, direction: "buy", symbol: t.base, amount: bq, quote_asset: t.quote, quote_amount: qq, counterparty: `Troca de token ${t.quote} → ${t.base}`, url: null });
      continue;
    }
    if (t.is_buy) { if (!isCashQ(t.quote)) realize(t.quote, qq, brl, t.ts, "binance", "permuta", t.base); }
    else realize(t.base, bq, brl, t.ts, "binance", isCashQ(t.quote) ? "venda" : "permuta", t.quote);
    const feeBase = t.kind !== "csv" && t.fee_asset === t.base ? Number(t.fee || 0) : 0;
    const feeQuote = t.kind !== "csv" && t.fee_asset === t.quote ? Number(t.fee || 0) : 0;
    if (t.is_buy) {
      add(t.base, bq - feeBase, usd, brl, t.ts);
      sub(t.quote, qq, t.ts);
    } else {
      sub(t.base, bq, t.ts);
      add(t.quote, qq - feeQuote, usd, brl, t.ts);
    }
    // taxas pagas em outra moeda (ex.: BNB); nas operações do extrato elas já vêm somadas por mês
    if (t.kind !== "csv" && t.fee_asset && t.fee_asset !== t.base && t.fee_asset !== t.quote) sub(t.fee_asset, Number(t.fee || 0), t.ts);
    txRows.push({
      user_id: userId, wallet_id: null, source: "Binance", network: "binance", tx_hash: t.id, ts: t.ts,
      direction: t.is_buy ? "buy" : "sell", symbol: t.base, amount: bq, quote_asset: t.quote, quote_amount: qq,
      counterparty: t.kind === "convert" ? `Convert ${t.quote} → ${t.base}` : t.kind === "fiat" ? `${t.is_buy ? "Compra" : "Venda"} com ${t.quote}` : t.kind === "csv" ? `Extrato ${t.base}/${t.quote}` : `Spot ${t.base}/${t.quote}`,
      url: null,
    });
  }
  if (traceOn) traceOn();
  // conversões automáticas da corretora (ex.: USDC → BUSD em 2022) aparecem como saque + depósito de dólar digital
  // no mesmo valor: não são dinheiro entrando nem saindo
  const drop = new Set<any>();
  for (const f of flows) {
    if (f.kind !== "saque" || !isStab(f.symbol) || drop.has(f)) continue;
    const t = new Date(f.ts).getTime();
    const g = flows.find((x) => x !== f && !drop.has(x) && x.kind === "deposito" && isStab(x.symbol) && Math.abs(new Date(x.ts).getTime() - t) < 2 * DAY && Math.abs(-x.usd - f.usd) <= Math.max(0.5, f.usd * 0.005));
    if (g) { drop.add(f); drop.add(g); }
  }
  if (drop.size) { const keep = flows.filter((x) => !drop.has(x)); flows.length = 0; flows.push(...keep); }
  // o que foi para carteiras próprias e não está mais nelas saiu por algum caminho sem registro
  // (troca em DEX, gás, ponte...): sai do custo agora, para a quantidade bater com o saldo real
  const semRegistro: any[] = [];
  for (const [sym, q] of outside) {
    const excess = q - (walBal.get(norm(sym)) || 0);
    if (excess > 1e-9 && !isStab(sym)) { sub(sym, excess, new Date().toISOString()); semRegistro.push({ ativo: sym, qtd: +excess.toFixed(6) }); }
  }
  if (semRegistro.length) rep.saiu_das_carteiras_sem_registro = semRegistro;
  // baixas com data (saídas das carteiras sem destino conhecido), resumidas por ativo
  if (datedOut.length) {
    const agg = new Map<string, any>();
    for (const d of datedOut) {
      const a = agg.get(d.ativo) || agg.set(d.ativo, { ativo: d.ativo, n: 0, qtd: 0, valor_usd: 0, sem_cotacao: 0, primeira: d.ts, ultima: d.ts }).get(d.ativo);
      a.n++; a.qtd += d.qtd; a.ultima = d.ts;
      if (d.valor_usd == null) a.sem_cotacao++; else a.valor_usd += d.valor_usd; // sem cotação não é US$ 0
    }
    rep.baixas_datadas = [...agg.values()].map((a) => ({ ...a, qtd: +a.qtd.toFixed(6), valor_usd: +a.valor_usd.toFixed(2) })).sort((a, b) => b.valor_usd - a.valor_usd);
    rep.baixas_lista = datedOut.slice(-150);
  }
  // liga as movimentações à carteira Binance (se existir)
  const { data: bw } = await admin.from("wallets").select("id,label").eq("user_id", userId).eq("kind", "binance").limit(1).maybeSingle();
  for (const r of txRows) { r.wallet_id = bw?.id ?? null; r.source = bw?.label ?? "Binance"; }
  const cb = [...pos.entries()].filter(([, p]) => p.qty > 1e-9 && p.usd > 0).map(([symbol, p]) => ({
    user_id: userId, symbol, qty: p.qty, cost_usd: p.usd, cost_brl: p.brl, n_ops: p.n, first_ts: p.first, last_ts: p.last, updated_at: new Date().toISOString(),
  }));
  const nowY = new Date(Date.now() - BRT).getUTCFullYear();
  if (curYear != null) while (curYear <= nowY) { snap(curYear); curYear++; }
  // cobertura: quanto do saldo de hoje tem custo conhecido
  rep.cobertura = cb.filter((c) => (bal.get(c.symbol) || 0) > 0).map((c) => ({ ativo: c.symbol, com_custo: +c.qty.toFixed(6), saldo: +(bal.get(c.symbol) || 0).toFixed(6), pct: Math.round(1000 * c.qty / (bal.get(c.symbol) || 1)) / 10 }))
    .sort((a, b) => a.pct - b.pct).slice(0, 40);
  // números para a faixa com/sem limite (comparados em run())
  const gy: Record<string, number> = {};
  for (const g of gains) { const y = new Date(new Date(g.ts).getTime() - BRT).getUTCFullYear(); gy[y] = (gy[y] || 0) + Number(g.proceeds_brl) - Number(g.cost_brl); }
  const cmp = { cb: Object.fromEntries(cb.map((c) => [c.symbol, { qty: c.qty, usd: c.cost_usd, brl: c.cost_brl }])), gy };
  if (opts.internal) return cmp;
  Object.defineProperty(rep, "_cmp", { value: cmp, enumerable: false });
  rep.regras = v22 ? "v2.2 (3ª auditoria)" : "v2.1";
  if (opts.dry) {
    const { data: old } = await admin.from("cost_basis").select("symbol,qty,cost_usd,cost_brl").eq("user_id", userId);
    const om = new Map((old ?? []).map((o) => [o.symbol, o]));
    rep.comparar = cb.filter((c) => (bal.get(c.symbol) || 0) > 0 || om.has(c.symbol)).map((c) => {
      const o: any = om.get(c.symbol);
      return { ativo: c.symbol, saldo: bal.get(c.symbol) || 0,
        antes: o ? { qtd: +Number(o.qty).toFixed(4), pm_usd: +(o.cost_usd / o.qty).toPrecision(6), pm_brl: +(o.cost_brl / o.qty).toPrecision(6) } : null,
        depois: { qtd: +c.qty.toFixed(4), pm_usd: +(c.cost_usd / c.qty).toPrecision(6), pm_brl: +(c.cost_brl / c.qty).toPrecision(6) } };
    });
    if (opts.trace) { rep.rastro = trace; rep.fora_das_corretoras = Object.fromEntries(outside); }
    if (opts.listFlows) rep.fluxos_lista = flows.map((f) => ({ ts: f.ts, k: f.kind, s: f.symbol, brl: Math.round(f.brl * 100) / 100 }));
    // fotos de fim de ano e ganhos por ano: antes × depois
    const watch = new Set(["ADA", "ETH", "DOT", "BTC", "SOL"]);
    const { data: oldY } = await admin.from("cost_basis_year").select("year,symbol,qty,cost_usd,cost_brl").eq("user_id", userId);
    const yk = (y: number, s: string) => `${y}|${s}`;
    const oy = new Map((oldY ?? []).map((o) => [yk(o.year, o.symbol), o]));
    const pm = (o: any) => o && Number(o.qty) > 0 ? { qtd: +Number(o.qty).toFixed(4), pm_usd: +(Number(o.cost_usd) / Number(o.qty)).toPrecision(5), custo_brl: Math.round(Number(o.cost_brl)) } : null;
    rep.anos = yearRows.filter((r) => watch.has(r.symbol)).map((r) => ({ ano: r.year, ativo: r.symbol, antes: pm(oy.get(yk(r.year, r.symbol))), depois: pm(r) }));
    const oldG = await readAll("ganhos realizados", () => admin.from("realized_gains").select("ts,proceeds_brl,cost_brl").eq("user_id", userId).order("id"));
    const byY = (list: any[]) => {
      const m: Record<string, any> = {};
      for (const g of list) {
        const y = new Date(new Date(g.ts).getTime() - BRT).getUTCFullYear();
        const o = m[y] ||= { n: 0, vendido: 0, lucro: 0 };
        o.n++; o.vendido += Number(g.proceeds_brl); o.lucro += Number(g.proceeds_brl) - Number(g.cost_brl);
      }
      for (const k in m) { m[k].vendido = Math.round(m[k].vendido); m[k].lucro = Math.round(m[k].lucro); }
      return m;
    };
    rep.ganhos_por_ano = { antes: byY(oldG), depois: byY(gains) };
    // por mês (horário de Brasília), só os meses que mudaram — em centavos; vendido = total do mês (faixa de R$ 35 mil)
    const byM = (list: any[]) => {
      const m: Record<string, any> = {};
      for (const g of list) {
        const k = new Date(new Date(g.ts).getTime() - BRT).toISOString().slice(0, 7);
        const o = m[k] ||= { n: 0, vendido: 0, lucro: 0 };
        o.n++; o.vendido += Number(g.proceeds_brl); o.lucro += Number(g.proceeds_brl) - Number(g.cost_brl);
      }
      return m;
    };
    const mA = byM(oldG), mD = byM(gains), r2 = (v: number) => Math.round(v * 100) / 100;
    rep.ganhos_por_mes_mudou = [...new Set([...Object.keys(mA), ...Object.keys(mD)])].sort()
      .filter((k) => Math.round((mA[k]?.lucro ?? 0) * 100) !== Math.round((mD[k]?.lucro ?? 0) * 100) || (mA[k]?.n ?? 0) !== (mD[k]?.n ?? 0))
      .map((k) => ({ mes: k, n: [mA[k]?.n ?? 0, mD[k]?.n ?? 0], vendido: [r2(mA[k]?.vendido ?? 0), r2(mD[k]?.vendido ?? 0)], lucro: [r2(mA[k]?.lucro ?? 0), r2(mD[k]?.lucro ?? 0)] }));
    rep.ms = Date.now() - t0;
    return rep;
  }
  for (let i = 0; i < txRows.length; i += 500) {
    await admin.from("transactions").upsert(txRows.slice(i, i + 500), { onConflict: "user_id,network,tx_hash,symbol,direction", ignoreDuplicates: true });
  }
  // preço médio, fotos de fim de ano e ganhos realizados trocados numa só transação
  const strip = (rows: any[]) => rows.map(({ user_id, ...r }) => r);
  const { error: eRep } = await admin.rpc("replace_cost_tables", { p_user: userId, p_cb: strip(cb), p_years: strip(yearRows), p_gains: strip(gains), p_flows: flows });
  if (eRep) throw new Error(`gravar preço médio: ${eRep.message}`);
  rep.alienacoes = gains.length;
  rep.fluxos = flows.length;
  rep.operacoes = trades?.length ?? 0;
  rep.ativos_com_preco_medio = cb.length;
  rep.ms = Date.now() - t0;
  return rep;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const cronSecret = req.headers.get("x-cron-secret");
    const body = await req.json().catch(() => ({}));
    const dry = body?.dry === true; // simulação: calcula e compara, sem gravar nada
    const trace = dry && typeof body?.trace === "string" ? body.trace.toUpperCase() : undefined;
    const rules = dry && ["v20", "v21", "v22"].includes(body?.rules) ? body.rules : undefined;
    const listFlows = dry && body?.listFlows === true;
    const backDays = dry && [30, 90, 180, 365, 730].includes(Number(body?.backDays)) ? Number(body.backDays) : undefined;
    if (cronSecret) {
      const { data } = await admin.from("app_config").select("value").eq("key", "cron_secret").single();
      if (!data || data.value !== cronSecret) return json({ erro: "não autorizado" }, 401);
      const { data: allowed } = await admin.from("allowed_users").select("email");
      const emails = new Set((allowed ?? []).map((a) => a.email.toLowerCase()));
      const { data: users } = await admin.auth.admin.listUsers();
      const out: any[] = [];
      for (const u of users?.users ?? []) {
        if (!u.email || !emails.has(u.email.toLowerCase())) continue;
        const { data: w } = await admin.from("wallets").select("id").eq("user_id", u.id).eq("kind", "binance").eq("active", true).limit(1);
        if (w?.length) out.push(await run(u.id, { dry, trace, rules, listFlows, backDays }));
      }
      return json({ ok: true, resultado: out });
    }
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u, error } = await admin.auth.getUser(token);
    if (error || !u?.user) return json({ erro: "faça login" }, 401);
    const { data: ok } = await admin.from("allowed_users").select("email").ilike("email", u.user.email || "-").maybeSingle();
    if (!ok) return json({ erro: "usuário sem permissão" }, 403);
    return json({ ok: true, ...(await run(u.user.id, { dry, trace, rules, listFlows, backDays })) });
  } catch (e) {
    return json({ erro: String((e as Error).message || e) }, 500);
  }
});
