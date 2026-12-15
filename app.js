import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.58.0/+esm";
import { xirr, twr, pnlFor, DAY_MS, cdiGaps, bizDaysBetween, closeAtStrict, compareDeclared, parseBRL, compareInformed } from "./calc.js?v=7";
import { isStab, isSolAddress, isErdAddress } from "./regras.js?v=3";
import { BK_TABLES, buildBackup, encryptBackup, openBackup } from "./backup.js?v=3";

// Endereço e chave pública do projeto (a chave pública é feita para ficar no navegador;
// quem protege os dados são as regras de acesso do banco).
const SUPABASE_URL = "https://agfetzppqisffbfkdfaw.supabase.co";
const SUPABASE_KEY = "sb_publishable_eAyyeb_yKTRcJNABrRAh3g_aI0Fle5R";
const REGION = "sa-east-1";
const sb = createClient(SUPABASE_URL, SUPABASE_KEY);

// ------------------------------------------------------------------ estado
const S = {
  user: null,
  wallets: [],
  holdings: [],
  manual: [],
  settings: {},
  txs: [],
  snaps: [],
  live: {}, // SYM -> { p, o } preço e abertura 24h (Binance, em USDT)
  fx: { com: null, comPrev: null, usdt: null },
  b3: {},
  ccy: store("ccy") || "BRL",
  fxSrc: store("fxSrc") || "com",
  range: Number(store("range") ?? 0) || 0,
  hist: null, // evolução reconstruída: [{ time, usd, brl }]
  prefs: {},
  cb: {},
  flags: {},
  ops: [],
  pieMode: store("pie") || "ativo",
  hide: store("hide") === "1",
  filters: loadFilters(),
  sort: { k: "value", d: -1 },
  chPer: ["24h", "7d", "30d"].includes(store("chPer")) ? store("chPer") : "24h", // período da coluna de variação
};
function loadFilters() {
  const def = { q: "", locals: [], net: "", res: "", min: "", minq: "", spam: false };
  try { return { ...def, ...JSON.parse(localStorage.getItem("carteira.filtros") || "{}") }; } catch { return def; }
}
function saveFilters() {
  try { localStorage.setItem("carteira.filtros", JSON.stringify(S.filters)); } catch { /* */ }
}
const STABLE = new Set(["USDT", "USDC", "FDUSD", "BUSD", "DAI", "TUSD", "USDP", "USD1", "USDE", "PYUSD"]);
const NET = {
  bitcoin: "Bitcoin", cardano: "Cardano", solana: "Solana", multiversx: "MultiversX", "multiversx-staking": "MultiversX (staking)", heima: "Heima", "heima-staking": "Heima (staking)", "moonbeam-mainnet": "Moonbeam", polkadot: "Polkadot", "assethub-polkadot": "Polkadot Asset Hub",
  "eth-mainnet": "Ethereum", "bnb-mainnet": "BSC", "matic-mainnet": "Polygon", "arb-mainnet": "Arbitrum",
  "opt-mainnet": "Optimism", "base-mainnet": "Base", "avax-mainnet": "Avalanche", "linea-mainnet": "Linea",
  "zksync-mainnet": "zkSync", "scroll-mainnet": "Scroll",
  "binance-spot": "Binance Spot", "binance-funding": "Binance Funding", "binance-earn": "Binance Earn", binance: "Binance", cryptocom: "Crypto.com",
};
const EVM_NETS = ["eth-mainnet", "bnb-mainnet", "matic-mainnet", "arb-mainnet", "base-mainnet", "opt-mainnet", "avax-mainnet", "linea-mainnet", "zksync-mainnet", "scroll-mainnet", "moonbeam-mainnet"];
const EVM_DEFAULT = ["eth-mainnet", "bnb-mainnet", "matic-mainnet", "arb-mainnet", "base-mainnet", "opt-mainnet"];
const KIND = { evm: "EVM", btc: "Bitcoin", cardano: "Cardano", solana: "Solana", multiversx: "MultiversX", polkadot: "Polkadot", binance: "Binance", cryptocom: "Crypto.com" };

function store(k, v) {
  try {
    if (v === undefined) return localStorage.getItem("carteira." + k);
    localStorage.setItem("carteira." + k, v);
  } catch { /* sem armazenamento local */ }
}
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ------------------------------------------------------------------ formatação
const fBRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const fUSD = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "USD" });
const MASK = "•••••";
function money(v, ccy = S.ccy) {
  if (v == null || !isFinite(v)) return "—";
  if (S.hide) return (ccy === "BRL" ? "R$ " : "US$ ") + MASK;
  return (ccy === "BRL" ? fBRL : fUSD).format(v);
}
function price(v, ccy) {
  if (v == null || !isFinite(v)) return "—";
  const d = v >= 1000 ? 2 : v >= 1 ? 2 : v >= 0.01 ? 4 : 8;
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: ccy, minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
}
function qty(v) {
  if (v == null) return "—";
  if (S.hide) return MASK;
  const d = v >= 1000 ? 2 : v >= 1 ? 4 : 8;
  return new Intl.NumberFormat("pt-BR", { maximumFractionDigits: d }).format(v);
}
function pct(v) {
  if (v == null || !isFinite(v)) return "";
  return `${v >= 0 ? "+" : ""}${(v * 100).toFixed(2).replace(".", ",")}%`;
}
const otherCcy = () => (S.ccy === "BRL" ? "USD" : "BRL");
// valor em US$ mostrado nas duas moedas (principal em cima, a outra embaixo)
function dualUsd(usd, fmt = money, signed = false) {
  const brl = usd != null && rate() ? usd * rate() : null;
  const [a, b] = S.ccy === "BRL" ? [brl, usd] : [usd, brl];
  const c = signed ? cls(usd) : "";
  return `<b class="${c}">${fmt(a, S.ccy)}</b><div class="alt ${c}">${fmt(b, otherCcy())}</div>`;
}
function dualBrl(brl, fmt = money, signed = false) {
  const usd = brl != null && rate() ? brl / rate() : null;
  const [a, b] = S.ccy === "BRL" ? [brl, usd] : [usd, brl];
  const c = signed ? cls(brl) : "";
  return `<b class="${c}">${fmt(a, S.ccy)}</b><div class="alt ${c}">${fmt(b, otherCcy())}</div>`;
}
const cls = (v) => (v > 0 ? "up" : v < 0 ? "down" : "");
const sgnG = (v, f) => (v == null ? "—" : S.hide ? MASK : (v > 0 ? "+" : v < 0 ? "−" : "") + f(Math.abs(v)));
// resultado de um ativo: em US$ pelo custo em dólar; em R$ pelo custo em reais da época (com o efeito do câmbio)
function pnlDual(r) {
  const u = r.pnlUsd, b = r.pnlBrl;
  const pu = r.costUsd ? u / r.costUsd : null, pb = r.costBrl && b != null ? b / r.costBrl : null;
  const [a, pa, ca, o, po, co] = S.ccy === "BRL" ? [b, pb, "BRL", u, pu, "USD"] : [u, pu, "USD", b, pb, "BRL"];
  const fx = r.fxEffect != null && Math.abs(r.fxEffect) >= 0.5 ? ` · câmbio ${sgnG(r.fxEffect, (v) => money(v, "BRL"))}` : "";
  const tip = r.fxKnown ? `Em R$: custo em reais na data de cada compra${fx}` : "Em R$: preço médio só em US$, convertido pelo dólar de hoje";
  return `<b class="${cls(a)}">${money(a, ca)}</b><div class="alt ${cls(o)}">${money(o, co)}</div>` +
    `<div class="nets-small" title="${tip}"><span class="${cls(pa)}">${pa != null ? pct(pa) : ""}</span>${pa != null && po != null ? ` <span class="muted">·</span> <span class="${cls(po)}">${pct(po)} ${co === "BRL" ? "R$" : "US$"}</span>` : ""}${r.avgSrc === "binance" ? ' <span class="muted">· auto</span>' : ""}${r.fxKnown ? "" : ' <span class="muted">· R$ aprox.</span>'}${r.usdApprox ? ' <span class="muted" title="Preço médio informado só em reais: o custo em dólar usa o dólar de hoje">· US$ aprox.</span>' : ""}</div>`;
}
function pmDual(r) {
  const u = r.costUsd / r.amount, b = r.costBrl != null ? r.costBrl / r.amount : null;
  const [a, ca, o, co] = S.ccy === "BRL" ? [b, "BRL", u, "USD"] : [u, "USD", b, "BRL"];
  const e = r.avgSrc === "binance" ? estimOf(r.sym) : "";
  return `<b>${price(a, ca)}</b><div class="alt">${price(o, co)}</div>${e ? `<div class="nets-small"><span class="badge warn" title="${esc(e)}">estimado</span></div>` : ""}`;
}
// custo reconstruído com saídas sem destino confirmado: mostra como estimativa (3ª auditoria)
function estimOf(sym) {
  const sm = S.histSum || {};
  const why = [];
  const bd = (sm.baixas_datadas || []).find((x) => x.ativo === sym);
  if (bd) why.push(`${qtyFmt(bd.qtd)} saíram das carteiras para destino não confirmado (${bd.n} vez(es))`);
  const sr = (sm.sem_registro || []).find((x) => x.ativo === sym);
  if (sr) why.push(`${qtyFmt(sr.qtd)} sumiram sem data identificada`);
  const fx = (sm.faixa?.ativos || []).find((x) => x.ativo === sym);
  if (fx) why.push(`sensibilidade a uma regra: sem a proteção do saldo atual das carteiras, o preço médio seria US$ ${fx.pm_usd_sem_limite ?? "—"} (hoje US$ ${fx.pm_usd}) e só ${qtyFmt(fx.qtd_sem_limite)} de ${qtyFmt(fx.qtd)} teriam custo (${fx.qtd ? Math.round((100 * fx.qtd_sem_limite) / fx.qtd) : 0}%) — isso mede o efeito da regra, não o intervalo onde está o custo verdadeiro`);
  return why.length ? `Preço médio estimado: ${why.join("; ")}.` : "";
}
function ago(ts) {
  if (!ts) return "";
  const s = (Date.now() - new Date(ts).getTime()) / 1000;
  if (s < 60) return "agora";
  if (s < 3600) return `há ${Math.floor(s / 60)} min`;
  if (s < 86400) return `há ${Math.floor(s / 3600)} h`;
  return new Date(ts).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}
function color(sym) {
  let h = 0;
  for (const c of sym) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 55% 42%)`;
}
// ícones: logo do CoinGecko (cripto) ou do brapi (B3); se não houver, bolinha com as letras
const fallbackIco = (sym) => `<span class="ico" style="background:${color(sym)}">${esc(sym.slice(0, 4))}</span>`;
function logoUrl(sym, kind) {
  if (kind === "b3") return /^[A-Z0-9]{4,7}$/.test(sym) ? `https://icons.brapi.dev/icons/${sym.toUpperCase()}.svg` : null;
  if (kind === "rf") return null;
  return CGM.map[sym]?.image || null;
}
function icon(sym, kind, flag) {
  const url = flag ? null : logoUrl(sym, kind);
  if (!url) return fallbackIco(sym);
  return `<img class="ico img" src="${esc(url)}" alt="" loading="lazy" data-sym="${esc(sym)}" onerror="icoFail(this)" />`;
}
window.icoFail = (img) => {
  const sym = img.dataset.sym || "?";
  const span = document.createElement("span");
  span.className = "ico";
  span.style.background = color(sym);
  span.textContent = sym.slice(0, 4);
  img.replaceWith(span);
};

// ------------------------------------------------------------------ CoinGecko (logos e informações)
const CG = "https://api.coingecko.com/api/v3";
const CGM = (() => {
  try { return JSON.parse(localStorage.getItem("carteira.cgm") || "") || { map: {} }; } catch { return { map: {} }; }
})();
const saveCGM = () => { try { localStorage.setItem("carteira.cgm", JSON.stringify(CGM)); } catch { /* */ } };
let cgBusy = false;
const refOf = (px, pctv) => (px && pctv != null && isFinite(pctv) && pctv > -100 ? px / (1 + pctv / 100) : null);
async function loadMarkets() {
  if (cgBusy) return;
  const syms = new Set();
  for (const h of S.holdings) if (!holdingFlag(h) && /^[A-Z0-9]{2,10}$/.test(h.symbol)) syms.add(h.symbol);
  const stale = [...syms].filter((x) => !CGM.map[x] || (CGM.map[x].id && !("ref7" in CGM.map[x])) || Date.now() - (CGM.map[x].at || 0) > (CGM.map[x].id ? 15 : 24 * 60) * 60e3);
  if (!stale.length) return;
  cgBusy = true;
  try {
    for (let i = 0; i < stale.length; i += 40) {
      const part = stale.slice(i, i + 40); // CoinGecko aceita até 50 símbolos por consulta
      const r = await fetch(`${CG}/coins/markets?vs_currency=usd&include_tokens=top&per_page=250&price_change_percentage=24h,7d,30d&symbols=${part.map((x) => x.toLowerCase()).join(",")}`);
      if (!r.ok) break;
      const list = await r.json();
      const got = new Set();
      for (const x of list) {
        const k = String(x.symbol || "").toUpperCase();
        if (got.has(k)) continue; // fica com o de maior valor de mercado
        got.add(k);
        CGM.map[k] = {
          at: Date.now(), id: x.id, name: x.name, image: String(x.image || "").replace("/large/", "/small/"), rank: x.market_cap_rank,
          mcap: x.market_cap, fdv: x.fully_diluted_valuation, vol: x.total_volume, circ: x.circulating_supply, total: x.total_supply, max: x.max_supply,
          ath: x.ath, athDate: x.ath_date, athPct: x.ath_change_percentage, atl: x.atl, atlDate: x.atl_date, atlPct: x.atl_change_percentage,
          high24: x.high_24h, low24: x.low_24h, price: x.current_price,
          // preço de referência de cada período (assim a variação acompanha o preço ao vivo)
          ref24: refOf(x.current_price, x.price_change_percentage_24h_in_currency),
          ref7: refOf(x.current_price, x.price_change_percentage_7d_in_currency),
          ref30: refOf(x.current_price, x.price_change_percentage_30d_in_currency),
        };
      }
      for (const k of part) if (!got.has(k)) CGM.map[k] = { at: Date.now(), id: null };
    }
    saveCGM();
    renderPainel();
    renderMovs();
  } catch { /* sem internet ou CoinGecko fora: fica com as letras */ }
  cgBusy = false;
}

// ------------------------------------------------------------------ câmbio
function rate() {
  const r = S.fxSrc === "usdt" ? S.fx.usdt ?? S.fx.com : S.fx.com ?? S.fx.usdt;
  return r || null;
}
const toCcy = (usd) => (usd == null ? null : S.ccy === "USD" ? usd : rate() ? usd * rate() : null);
const brlToCcy = (brl) => (brl == null ? null : S.ccy === "BRL" ? brl : rate() ? brl / rate() : null);

// ------------------------------------------------------------------ cálculo
function livePrice(sym, fallback) {
  if (STABLE.has(sym)) return 1;
  return S.live[sym]?.p ?? fallback ?? null;
}
function change24(sym) {
  const l = S.live[sym];
  if (l && l.o) return (l.p - l.o) / l.o;
  const m = CGM.map[sym];
  return m?.ref24 && m.price ? livePrice(sym, m.price) / m.ref24 - 1 : null;
}
// variação no período escolhido na coluna da tabela (24h, 7 dias, 30 dias)
const PERIODS = [["24h", "24h"], ["7d", "7 dias"], ["30d", "30 dias"]];
function changeP(sym, per = S.chPer) {
  if (per === "24h") return change24(sym);
  const m = CGM.map[sym], ref = per === "7d" ? m?.ref7 : m?.ref30;
  if (STABLE.has(sym)) return 0;
  return ref && m.price ? livePrice(sym, m.price) / ref - 1 : null;
}
const KIND_LOCAL = { b3: "B3", renda_fixa: "Renda fixa", outro: "Outros" };
// spam/suspeito: sua marcação manual vale mais que a automática
function holdingFlag(h) {
  if (h.contract) {
    const f = S.flags[`${h.network}:${h.contract.toLowerCase()}`];
    if (f === "spam") return "spam";
    if (f === "ok") return null;
  }
  return h.flag || null;
}
function cryptoRows(useFilters = false) {
  const f = S.filters;
  const map = new Map();
  for (const h of S.holdings) {
    const flag = holdingFlag(h);
    if (flag && !(useFilters && f.spam)) continue;
    if (useFilters && f.locals.length && !f.locals.includes(h.source)) continue;
    if (useFilters && f.net && h.network !== f.net) continue;
    const k = h.symbol;
    const r = map.get(k) || { sym: k, name: h.name, amount: 0, priceSync: null, parts: [], hasPrice: false };
    r.amount += Number(h.amount);
    if (h.price_usd != null) {
      r.priceSync = Number(h.price_usd);
      r.hasPrice = true;
    }
    if (!r.name && h.name) r.name = h.name;
    if (flag) r.flag = flag;
    r.parts.push(h);
    map.set(k, r);
  }
  return [...map.values()].map((r) => {
    const p = livePrice(r.sym, r.priceSync);
    const st = S.settings[r.sym] || {};
    const cb = S.cb[r.sym];
    const { pnlUsd, costUsd, costBrl, pnlBrl, fxKnown, fxEffect, avgSrc, usdApprox } = pnlFor({ amount: r.amount, p, fx: rate(), st, cb });
    return { ...r, price: p, value: p != null ? p * r.amount : null, ch: change24(r.sym), chP: changeP(r.sym), hidden: !!st.hidden, st, pnlUsd, costUsd, costBrl, pnlBrl, fxKnown, fxEffect, avgSrc, usdApprox, cb };
  });
}
function manualRows() {
  return S.manual.map((a) => {
    let px = null, prev = null, valueBrl = null;
    const toBrl = (v) => (v == null ? null : a.currency === "USD" ? (rate() ? v * rate() : null) : v);
    if (a.kind === "b3") {
      const q = S.b3[a.symbol.toUpperCase()];
      px = q?.price ?? null;
      prev = q?.prev ?? null;
      valueBrl = toBrl((px ?? Number(a.avg_price || 0)) * Number(a.quantity));
    } else {
      valueBrl = toBrl(a.current_value != null ? Number(a.current_value) : Number(a.avg_price || 0) * Number(a.quantity));
    }
    const costBrl = a.avg_price != null ? toBrl(Number(a.avg_price) * Number(a.quantity)) : null;
    const pnlBrl = costBrl != null && valueBrl != null ? valueBrl - costBrl : null;
    return { ...a, local: KIND_LOCAL[a.kind], px, prev, valueBrl, costBrl, pnlBrl, ch: px && prev ? (px - prev) / prev : null };
  });
}
// filtros combinados (todos precisam bater)
function passCommon({ sym, name, amount, valueCcy, pnl, ch }) {
  const f = S.filters;
  if (f.q) {
    const q = f.q.trim().toUpperCase();
    if (!sym.toUpperCase().includes(q) && !(name || "").toUpperCase().includes(q)) return false;
  }
  if (f.res === "lucro" && !(pnl > 0)) return false;
  if (f.res === "prejuizo" && !(pnl < 0)) return false;
  if (f.res === "sem" && pnl != null) return false;
  if (f.res === "subindo" && !(ch > 0)) return false;
  if (f.res === "caindo" && !(ch < 0)) return false;
  if (f.min !== "" && !(valueCcy >= Number(f.min))) return false;
  if (f.minq !== "" && !(amount >= Number(f.minq))) return false;
  return true;
}
function filteredCrypto() {
  return cryptoRows(true).filter((r) =>
    r.parts.length &&
    (S.filters.spam || r.hasPrice || S.live[r.sym]) &&
    passCommon({ sym: r.sym, name: r.name, amount: r.amount, valueCcy: toCcy(r.value), pnl: r.pnlUsd, ch: r.chP }));
}
function filteredManual() {
  const f = S.filters;
  return manualRows().filter((a) => {
    if (f.net) return false; // redes valem só para cripto
    if (f.locals.length && !f.locals.includes(a.local)) return false;
    return passCommon({ sym: a.symbol, name: a.name, amount: Number(a.quantity), valueCcy: brlToCcy(a.valueBrl), pnl: a.pnlBrl, ch: a.ch });
  });
}
function sortRows(rows, get) {
  const { k, d } = S.sort;
  return rows.sort((a, b) => {
    const x = get(a, k), y = get(b, k);
    if (typeof x === "string" || typeof y === "string") return d * String(x ?? "").localeCompare(String(y ?? ""));
    return d * ((x ?? -Infinity) - (y ?? -Infinity));
  });
}
function totals() {
  const cr = cryptoRows().filter((r) => !r.hidden);
  const cryptoUsd = cr.reduce((s, r) => s + (r.value || 0), 0);
  const ch24Usd = cr.reduce((s, r) => s + (r.value && r.ch != null ? r.value - r.value / (1 + r.ch) : 0), 0);
  const mr = manualRows();
  const by = (k) => mr.filter((m) => m.kind === k).reduce((s, m) => s + (m.valueBrl || 0), 0);
  const b3 = by("b3"), rf = by("renda_fixa"), out = by("outro");
  const b3Ch = mr.filter((m) => m.kind === "b3" && m.ch != null).reduce((s, m) => s + (m.valueBrl - m.valueBrl / (1 + m.ch)), 0);
  const r = rate();
  const totalBrl = r ? cryptoUsd * r + b3 + rf + out : null;
  const totalUsd = r ? cryptoUsd + (b3 + rf + out) / r : null;
  const chBrl = r ? ch24Usd * r + b3Ch : null;
  return { cryptoUsd, b3, rf, out, totalBrl, totalUsd, chBrl };
}

// ------------------------------------------------------------------ dados
// o Supabase devolve no máximo 1000 linhas por consulta: busca em páginas
async function allRows(make) {
  const out = [];
  for (let from = 0; from < 50000; from += 1000) {
    const { data, error } = await make().range(from, from + 999);
    if (error) return { data: null, error };
    out.push(...data);
    if (data.length < 1000) break;
  }
  return { data: out, error: null };
}
async function loadAll() {
  const [w, h, m, st, tx, sn, pf, cb, fl, op, fu, tg, pfl, hs, decl] = await Promise.all([
    sb.from("wallets").select("*").order("created_at"),
    sb.from("holdings").select("*"),
    sb.from("manual_assets").select("*").order("created_at"),
    sb.from("asset_settings").select("*"),
    allRows(() => sb.from("transactions").select("*").order("ts", { ascending: false }).order("id")),
    sb.from("snapshots").select("taken_at,total_usd,total_brl,usd_brl,cripto:breakdown->cripto_usd,brl:breakdown->por_ativo_usd->BRL").order("taken_at").limit(5000),
    sb.from("user_prefs").select("*").maybeSingle(),
    sb.from("cost_basis").select("*"),
    sb.from("token_flags").select("*"),
    sb.from("manual_ops").select("*").order("op_date"),
    allRows(() => sb.from("futures_income").select("ts,kind,asset,amount,trade_id").order("ts").order("id")),
    sb.from("sell_targets").select("*").order("price_usd"),
    allRows(() => sb.from("perf_flows").select("ts,brl,usd,kind,symbol").order("ts").order("id")),
    sb.from("sync_runs").select("summary,started_at").eq("fn", "historico").eq("ok", true).order("started_at", { ascending: false }).limit(1),
    sb.from("ir_declaracoes").select("*").order("versao", { ascending: false }),
  ]);
  for (const r of [w, h, m, st, tx, sn]) if (r.error) throw r.error;
  S.wallets = w.data;
  S.holdings = h.data;
  S.manual = m.data;
  S.settings = Object.fromEntries(st.data.map((s) => [s.symbol, s]));
  S.txs = tx.data;
  S.snaps = sn.data;
  S.prefs = pf.data || {};
  S.cb = Object.fromEntries((cb.data || []).map((c) => [c.symbol, c]));
  S.ops = op.data || [];
  S.fut = fu.data || [];
  S.targets = tg.data || [];
  S.flows = pfl?.data || [];
  S.histSum = hs?.data?.[0]?.summary || {};
  S.declared = {};
  for (const d of decl?.data || []) (S.declared[d.year] ||= []).push(d); // versões, da mais nova para a mais antiga
  S.flags = Object.fromEntries((fl.data || []).map((x) => [`${x.network}:${x.contract.toLowerCase()}`, x.status]));
  const last = S.holdings.reduce((m, x) => (x.updated_at > m ? x.updated_at : m), "");
  $("#last-sync").textContent = last ? `Saldos atualizados ${ago(last)}` : "Ainda não sincronizado";
  connectLive();
  await loadQuotes();
  renderAll();
  loadMarkets();
  computeHistory().catch((e) => console.warn("histórico", e));
}

async function loadQuotes() {
  const syms = S.manual.filter((a) => a.kind === "b3").map((a) => a.symbol.toUpperCase());
  try {
    const { data, error } = await sb.functions.invoke("quotes", { body: { symbols: syms }, region: REGION });
    if (error) throw error;
    if (data.fx?.price) {
      S.fx.com = data.fx.price;
      S.fx.comPrev = data.fx.prev;
    }
    S.b3 = data.b3 || {};
    if (data.ibov?.price) S.ibov = data.ibov;
  } catch (e) {
    console.warn("cotações", e);
  }
  updateNativeTape();
  renderFx();
  if (S.user && S.holdings) renderPie();
}

// ------------------------------------------------------------------ preços ao vivo (Binance)
let ws, wsSyms = "", wsHost = 0;
function connectLive() {
  const syms = new Set(["BTC", "ETH"]);
  for (const h of S.holdings) if (!STABLE.has(h.symbol) && h.price_usd != null) syms.add(h.symbol);
  const streams = [...syms].map((s) => `${s.toLowerCase()}usdt@miniTicker`);
  streams.push("usdtbrl@miniTicker");
  const key = streams.join("/");
  if (key === wsSyms && ws && ws.readyState <= 1) return;
  wsSyms = key;
  try { ws?.close(); } catch { /* */ }
  // data-stream.binance.vision é o endereço só de cotações (funciona em redes que bloqueiam o principal)
  const hosts = ["wss://data-stream.binance.vision", "wss://stream.binance.com:9443"];
  ws = new WebSocket(`${hosts[wsHost % hosts.length]}/stream?streams=${key}`);
  let got = false;
  const sock = ws;
  setTimeout(() => { if (!got && sock === ws) { wsHost++; wsSyms = ""; try { sock.close(); } catch { /* */ } } }, 8000);
  ws.onmessage = (ev) => {
    got = true;
    const d = JSON.parse(ev.data).data;
    if (!d?.s) return;
    if (d.s === "USDTBRL") {
      S.fx.usdt = Number(d.c);
      S.fx.usdtOpen = Number(d.o);
      return;
    }
    const sym = d.s.replace(/USDT$/, "");
    const prev = S.live[sym]?.p;
    S.live[sym] = { p: Number(d.c), o: Number(d.o), dir: prev == null ? 0 : Math.sign(Number(d.c) - prev) };
    dirty = true;
  };
  ws.onclose = () => setTimeout(() => { wsSyms = ""; if (S.user) connectLive(); }, 3000);
}
let dirty = true;
setInterval(() => {
  if (!S.user) return;
  renderFx();
  if (dirty || S.fxSrc === "usdt") {
    dirty = false;
    renderPainel();
    updateNativeTape();
    checkTargetsLive();
  }
}, 1000);
setInterval(() => S.user && loadQuotes(), 30_000);

if (new URLSearchParams(location.search).has("debug")) window.__S = S; // para diagnóstico no console

// ------------------------------------------------------------------ desempenho (TIR e retorno ponderado pelo tempo)
function renderPerf() {
  const card = $("#perf-card");
  const flows = S.flows || [];
  if (!flows.length) { card.classList.add("hidden"); return; }
  card.classList.remove("hidden");
  const ccy = S.perfCcy || "BRL", key = ccy === "BRL" ? "brl" : "usd";
  for (const b of $("#perf-ccy").querySelectorAll("button")) b.classList.toggle("on", b.dataset.c === ccy);
  $("#perf-ccy").onclick = (e) => { const b = e.target.closest("[data-c]"); if (!b) return; S.perfCcy = b.dataset.c; renderPerf(); };
  // reais/dólares parados na corretora não são cripto: ficam fora (mesmo critério dos fluxos e das fotos)
  const nowUsd = cryptoRows().filter((r) => !r.flag && r.value != null && !FIATS.has(r.sym)).reduce((a, r) => a + r.value, 0);
  const now = ccy === "BRL" ? (rate() ? nowUsd * rate() : null) : nowUsd;
  if (now == null) return;
  const inn = flows.filter((x) => Number(x[key]) < 0).reduce((a, x) => a - Number(x[key]), 0);
  const out = flows.filter((x) => Number(x[key]) > 0).reduce((a, x) => a + Number(x[key]), 0);
  const res = now + out - inn;
  const ir = xirr([...flows.map((x) => ({ t: new Date(x.ts).getTime(), v: Number(x[key]) })), { t: Date.now(), v: now }]);
  const tw = twr(S.snaps || [], flows, key);
  const first = new Date(flows[0].ts);
  // por ano
  const byY = new Map();
  for (const x of flows) {
    const y = new Date(x.ts).getFullYear(), v = Number(x[key]);
    const o = byY.get(y) || byY.set(y, { inn: 0, out: 0 }).get(y);
    if (v < 0) o.inn -= v; else o.out += v;
  }
  const M = (v) => (S.hide ? MASK : money(v, ccy));
  $("#perf-box").innerHTML = `
    <div class="d-sum">
      <div class="stat"><div class="muted small">Colocado nas criptos</div><div class="v">${M(inn)}</div><div class="sub2">desde ${first.toLocaleDateString("pt-BR", { month: "short", year: "numeric" })}</div></div>
      <div class="stat"><div class="muted small">Tirado das criptos</div><div class="v">${M(out)}</div><div class="sub2">vendas para ${ccy === "BRL" ? "reais" : "moeda"} e saques</div></div>
      <div class="stat"><div class="muted small">Valor hoje</div><div class="v">${M(now)}</div></div>
      <div class="stat"><div class="muted small">Resultado total</div><div class="v ${cls(res)}">${S.hide ? MASK : sgnG(res, (v) => money(v, ccy))}</div><div class="sub2">hoje + tirado − colocado</div></div>
      <div class="stat" title="Taxa interna de retorno: considera quando cada real entrou e saiu"><div class="muted small">Retorno ao ano (TIR)</div><div class="v ${cls(ir)}">${ir != null ? pct(ir) : "—"}</div><div class="sub2">no período todo, em ${ccy === "BRL" ? "R$" : "US$"}</div></div>
      ${tw ? `<div class="stat" title="Retorno ponderado pelo tempo: mede a carteira sem o efeito de quanto e quando você aportou"><div class="muted small">Retorno desde ${new Date(tw.from).toLocaleDateString("pt-BR")}</div><div class="v ${cls(tw.r)}">${pct(tw.r)}</div><div class="sub2">pelas fotos diárias (sem efeito dos aportes)${tw.bad ? ` · <span class="err">${tw.bad} intervalo(s) inconsistente(s)</span>` : ""}${tw.missing ? ` · <span class="err">${tw.missing} foto(s) sem dado ignorada(s)</span>` : ""}</div></div>` : ""}
    </div>
    <details class="perf-years"><summary>Aportes e retiradas por ano</summary>
      <div class="table-wrap"><table class="assets"><tr><th>Ano</th><th>Colocado</th><th>Tirado</th><th>Saldo do ano</th></tr>
      ${[...byY].sort((a, b) => b[0] - a[0]).map(([y, o]) => `<tr><td>${y}</td><td>${M(o.inn)}</td><td>${M(o.out)}</td><td class="${cls(o.out - o.inn)}">${S.hide ? MASK : sgnG(o.out - o.inn, (v) => money(v, ccy))}</td></tr>`).join("")}
      </table></div></details>
    <p class="muted small">Conta como dinheiro colocado: compras com reais (Binance e Crypto.com) e moedas que chegaram de fora das suas contas (pelo valor do dia). Como tirado: vendas para reais/dólar e moedas enviadas para terceiros. Transferências entre suas contas, rendimentos e trocas entre criptos não contam. Não inclui B3 nem renda fixa.</p>`;
}

// ------------------------------------------------------------------ risco e cenários
function renderRisk() {
  const fx = rate();
  if (!fx) return;
  const cr = cryptoRows().filter((r) => !r.flag && r.value > 0);
  const man = manualRows().filter((a) => a.valueBrl > 0);
  const items = [
    ...cr.map((r) => ({ k: r.sym, brl: r.value * fx, kind: FIATS.has(r.sym) ? "caixa" : r.sym === "BTC" ? "btc" : isStableLike(r.sym) ? "stable" : "alt" })),
    ...man.map((a) => ({ k: a.symbol || a.name, brl: a.valueBrl, kind: a.kind === "b3" ? "b3" : "outro", usd: a.currency === "USD" })),
  ];
  const tot = items.reduce((a, x) => a + x.brl, 0);
  if (!(tot > 0)) { $("#risk-box").innerHTML = '<p class="muted small">Sem dados ainda.</p>'; return; }
  const by = new Map();
  for (const x of items) by.set(x.k, (by.get(x.k) || 0) + x.brl);
  const w = [...by].map(([k, v]) => [k, v / tot]).sort((a, b) => b[1] - a[1]);
  const top3 = w.slice(0, 3).reduce((a, x) => a + x[1], 0);
  let acc = 0, n80 = 0;
  for (const [, v] of w) { acc += v; n80++; if (acc >= 0.8) break; }
  const eff = 1 / w.reduce((a, [, v]) => a + v * v, 0);
  const sumK = (k) => items.filter((x) => x.kind === k).reduce((a, x) => a + x.brl, 0);
  const btc = sumK("btc"), alt = sumK("alt"), stab = sumK("stable"), b3 = sumK("b3");
  const usdMan = items.filter((x) => x.usd).reduce((a, x) => a + x.brl, 0);
  const sc = [
    ["Bitcoin cai 30%", -0.3 * btc],
    ["Altcoins caem 50%", -0.5 * alt],
    ["Dólar sobe 15% (R$)", 0.15 * (btc + alt + stab + usdMan)],
    ["B3 cai 20%", -0.2 * b3],
    ["Inverno cripto: BTC −50%, alts −75%", -0.5 * btc - 0.75 * alt],
    ["Tudo junto: BTC −30%, alts −50%, B3 −20%, dólar +15%", (btc * 0.7 + alt * 0.5 + stab) * 1.15 - (btc + alt + stab) - 0.2 * b3 + 0.15 * usdMan],
  ];
  // quedas: pelo patrimônio total das fotos diárias
  let peak = 0, peakAt = null, mdd = 0, mddAt = null;
  for (const s of S.snaps || []) {
    const v = Number(s.total_brl);
    if (!(v > 0)) continue;
    if (v > peak) { peak = v; peakAt = s.taken_at; }
    const dd = v / peak - 1;
    if (dd < mdd) { mdd = dd; mddAt = s.taken_at; }
  }
  const curDd = peak ? tot / peak - 1 : null;
  const M = (v) => (S.hide ? MASK : money(v, "BRL"));
  const dt = (x) => (x ? new Date(x).toLocaleDateString("pt-BR") : "—");
  $("#risk-box").innerHTML = `
    <div class="d-sum">
      <div class="stat"><div class="muted small">Maior posição</div><div class="v">${esc(w[0][0])} ${pct(w[0][1]).replace("+", "")}</div><div class="sub2">3 maiores: ${pct(top3).replace("+", "")}</div></div>
      <div class="stat" title="Quantos ativos de mesmo tamanho dariam a mesma concentração (1 ÷ soma dos pesos ao quadrado)"><div class="muted small">Diversificação efetiva</div><div class="v">${eff.toFixed(1).replace(".", ",")} ativos</div><div class="sub2">${n80} ativo(s) somam 80% do patrimônio</div></div>
      <div class="stat"><div class="muted small">Cripto no patrimônio</div><div class="v">${pct((btc + alt + stab) / tot).replace("+", "")}</div><div class="sub2">BTC ${pct(btc / tot).replace("+", "")} · alts ${pct(alt / tot).replace("+", "")} · dólar digital ${pct(stab / tot).replace("+", "")}</div></div>
      ${peak ? `<div class="stat" title="Pelas fotos diárias do patrimônio total. Cai também quando você tira dinheiro — o desempenho sem esse efeito está em Desempenho das criptos"><div class="muted small">Distância do pico (patrimônio)</div><div class="v ${cls(curDd)}">${curDd > -0.0005 ? "no pico" : pct(curDd)}</div><div class="sub2">pico ${M(peak)} em ${dt(peakAt)} · pior queda ${pct(mdd)}${mddAt ? ` (${dt(mddAt)})` : ""}</div></div>` : ""}
    </div>
    <div class="table-wrap"><table class="assets">
      <tr><th>Cenário</th><th>Efeito</th><th>Patrimônio ficaria</th></tr>
      ${sc.map(([l, d]) => `<tr><td>${l}</td><td class="${cls(d)}">${S.hide ? MASK : sgnG(d, (v) => money(v, "BRL"))} <span class="small">(${pct(d / tot)})</span></td><td>${M(tot + d)}</td></tr>`).join("")}
    </table></div>
    <p class="muted small">Cenários instantâneos sobre o patrimônio de hoje (${M(tot)}), sem vender nada. A distância do pico e a pior queda olham o patrimônio total, então também caem quando você tira dinheiro. Elas usam as fotos diárias, que começam em ${dt(S.snaps?.[0]?.taken_at)} — não inclui a queda de 2022.</p>`;
}

// ------------------------------------------------------------------ simulação: mesmo dinheiro em outros investimentos
async function runSim() {
  const btn = $("#sim-go");
  btn.disabled = true; btn.textContent = "Simulando…";
  try {
    const flows = (S.flows || []).map((x) => ({ t: new Date(x.ts).getTime(), v: Number(x.brl) })).filter((x) => x.v).sort((a, b) => a.t - b.t);
    if (!flows.length) throw new Error("sem aportes registrados");
    const from = new Date(flows[0].t - 7 * DAY).toISOString().slice(0, 10);
    const [bench, kb, kf] = await Promise.all([
      sb.functions.invoke("quotes", { body: { bench: true, from }, region: REGION }).then((r) => r.data || {}),
      dailyCloses("BTCUSDT", flows[0].t - 7 * DAY),
      dailyCloses("USDTBRL", flows[0].t - 7 * DAY),
    ]);
    // cotação mais recente até a data, desde que tenha no máximo 5 dias (feriado/fim de semana); mais velha = ausente
    const STALE = 5 * DAY;
    const cover = {};
    const series = (pts, name) => {
      const a = (pts || []).filter((p) => p.c != null).map((p) => [p.t * 1000, p.c]).sort((x, y) => x[0] - y[0]);
      if (name) cover[name] = a.length ? [a[0][0], a[a.length - 1][0]] : null;
      return (ms) => { let lo = 0, hi = a.length - 1, r = null, rt = 0; while (lo <= hi) { const m = (lo + hi) >> 1; if (a[m][0] <= ms + DAY / 2) { r = a[m][1]; rt = a[m][0]; lo = m + 1; } else hi = m - 1; } return r != null && ms - rt <= STALE ? r : null; };
    };
    const fxY = series(bench.usdbrl, "Dólar (Yahoo)"), sp = series(bench.sp500tr, bench.sp_serie === "^GSPC" ? "S&P 500 sem dividendos" : "S&P 500 com dividendos"), ib = series(bench.ibov, "Ibovespa");
    // CDI acumulado (índice)
    const cdiPts = (bench.cdi || []).sort((a, b) => a.t - b.t);
    let idx = 1; const cdiIdx = cdiPts.map((p) => [p.t * 1000, (idx *= 1 + p.r / 100)]);
    cover["CDI (Banco Central)"] = cdiIdx.length ? [cdiIdx[0][0], cdiIdx[cdiIdx.length - 1][0]] : null;
    // CDI: fora do período coberto pela série (ou com buraco maior que 5 dias) = ausente
    // CDI: dia útil faltando na série (pelo calendário da B3) = lacuna; aporte antes do 1º ponto só vale se não houver dia útil no meio
    const gaps = cdiGaps(cdiPts);
    if (cover["CDI (Banco Central)"]) cover["CDI (Banco Central)"].push(gaps.length);
    const cdiAt = (ms) => {
      if (!cdiIdx.length) return null;
      if (ms < cdiIdx[0][0]) return bizDaysBetween(ms - DAY, cdiIdx[0][0]) === 0 ? 1 : null;
      if (gaps.some((g) => g <= ms + DAY / 2 && g >= cdiIdx[0][0])) return null; // há dia útil sem CDI até aqui
      let r = 1, rt = cdiIdx[0][0];
      for (const [t, v] of cdiIdx) { if (t <= ms + DAY / 2) { r = v; rt = t; } else break; }
      return bizDaysBetween(rt, ms + DAY / 2) <= 1 ? r : null; // no máximo 1 dia útil sem dado (o de hoje)
    };
    // Bitcoin e dólar conferidos separadamente: nenhum dos dois pode passar de 5 dias além do último dado real
    const btcBrl = (ms) => { const d = Math.floor(ms / DAY) * DAY, u = closeAtStrict(kb, d, 5), f = closeAtStrict(kf, d, 5); return u && f ? u * f : null; };
    const zeros = (k) => (typeof k?.r === "string" ? (k.r.match(/0/g) || []).length : 0);
    if (kb?.d0) cover["Bitcoin (Binance)"] = [kb.d0, kb.d0 + (kb.c.length - 1) * DAY, zeros(kb), "dia(s) sem fechamento"];
    if (kf?.d0) cover["Dólar para o Bitcoin (USDT/BRL Binance)"] = [kf.d0, kf.d0 + (kf.c.length - 1) * DAY, zeros(kf), "dia(s) sem fechamento"];
    const now = Date.now();
    const bm = [
      ["Só Bitcoin", btcBrl],
      ["CDI", cdiPts.length ? (ms) => cdiAt(ms) : null],
      [bench.sp_serie === "^GSPC" ? "S&P 500 sem dividendos (em R$) — a série com dividendos falhou" : "S&P 500 com dividendos (em R$)", bench.sp_serie ? (ms) => { const a = sp(ms), f = fxY(ms); return a && f ? a * f : null; } : null],
      ["Ibovespa", ib],
    ];
    const res = [];
    for (const [name, px] of bm) {
      if (!px) { res.push({ name, err: "sem dados" }); continue; }
      // cenário só vale se TODOS os movimentos puderam ser reproduzidos: sem preço ou retirada acima do saldo = incomparável
      let units = 0;
      const miss = [], short = [];
      for (const f of flows) {
        const p = px(f.t);
        if (!p) { miss.push(f); continue; }
        units += -f.v / p; // aporte compra cotas; retirada vende
        if (units < -1e-9) { short.push({ t: f.t, falta: -units * p }); units = 0; }
      }
      const pNow = px(now);
      const val = pNow ? units * pNow : null;
      const ok = val != null && !miss.length && !short.length;
      const ir = ok ? xirr([...flows, { t: now, v: val }]) : null;
      res.push({ name, val, ir, miss, short, ok });
    }
    const fxNow = rate();
    const real = cryptoRows().filter((r) => !r.flag && r.value != null && !FIATS.has(r.sym)).reduce((a, r) => a + r.value, 0) * fxNow;
    const realIr = xirr([...flows, { t: now, v: real }]);
    const M = (v) => (S.hide ? MASK : money(v, "BRL"));
    $("#sim-box").innerHTML = `<div class="table-wrap"><table class="assets">
      <tr><th>Onde</th><th>Valor hoje</th><th>Diferença para a sua</th><th>Retorno ao ano (TIR)</th></tr>
      <tr class="sim-real"><td><b>Sua carteira cripto (real)</b></td><td><b>${M(real)}</b></td><td>—</td><td class="${cls(realIr)}">${realIr != null ? pct(realIr) : "—"}</td></tr>
      ${res.map((r) => {
        if (r.err) return `<tr><td>${r.name}</td><td colspan="3" class="muted small">${r.err}</td></tr>`;
        const dts = (l) => l.slice(0, 4).map((x) => new Date(x.t).toLocaleDateString("pt-BR")).join(", ") + (l.length > 4 ? ` e mais ${l.length - 4}` : "");
        const all = r.miss.length > 4 ? `<details class="small"><summary>ver os ${r.miss.length} movimentos sem referência</summary>${r.miss.map((x) => `${new Date(x.t).toLocaleDateString("pt-BR")} (${M(Math.abs(x.v))} ${x.v < 0 ? "colocado" : "retirado"})`).join(" · ")}</details>` : "";
        const why = [r.miss.length ? `${r.miss.length} movimento(s) sem cotação (${dts(r.miss)})` : "", r.short.length ? `retirada maior que o saldo simulado em ${r.short.length} data(s) (${dts(r.short)}): faltariam ${M(r.short.reduce((a, x) => a + x.falta, 0))}` : ""].filter(Boolean).join("; ");
        return r.ok
          ? `<tr><td>${r.name}</td><td>${M(r.val)}</td><td class="${cls(r.val - real)}">${S.hide ? MASK : sgnG(r.val - real, (v) => money(v, "BRL"))}</td><td class="${cls(r.ir)}">${r.ir != null ? pct(r.ir) : "—"}</td></tr>`
          : `<tr><td>${r.name}<div class="nets-small err">não comparável: ${why}</div>${all}</td><td class="muted">—</td><td class="muted">—</td><td class="muted">—</td></tr>`;
      }).join("")}
    </table></div>
    <p class="muted small">Período coberto por cada série: ${Object.entries(cover).map(([n, c]) => `${esc(n)} ${c ? `${new Date(c[0]).toLocaleDateString("pt-BR")} a ${new Date(c[1]).toLocaleDateString("pt-BR")}${c[2] ? ` (<span class="err">${c[2]} ${c[3] || "dia(s) útil(eis) sem dado"}</span>)` : ""}` : "sem dados"}`).join(" · ")}. Cotação com mais de 5 dias de atraso conta como ausente; o CDI é conferido dia útil a dia útil (calendário da B3).</p>
    <p class="muted small">Mesmas datas e valores em reais dos aportes e retiradas da seção Desempenho (${flows.length} movimentos desde ${new Date(flows[0].t).toLocaleDateString("pt-BR")}). Sem impostos, taxas e come-cotas — o CDI real, líquido de IR, rende menos. Não é recomendação: o passado não garante o futuro.</p>`;
  } catch (e) {
    $("#sim-box").innerHTML = `<p class="err">Não consegui simular: ${esc(e.message || e)}</p>`;
  } finally {
    btn.disabled = false; btn.textContent = "Simular de novo";
  }
}

// ------------------------------------------------------------------ render
function renderAll() {
  renderPainel();
  renderPerf();
  renderRisk();
  $("#sim-card").classList.toggle("hidden", !(S.flows || []).length);
  $("#sim-go").onclick = runSim;
  renderTargetsCard();
  renderChart();
  renderMovs();
  renderCadastros();
  renderTape();
  renderWatchlist();
  renderPie();
}

function renderFx() {
  const r = S.fx;
  $("#fx-com").textContent = r.com ? price(r.com, "BRL") : "—";
  $("#fx-usdt").textContent = r.usdt ? price(r.usdt, "BRL") : "—";
  $("#fx-com").className = S.fxSrc === "com" ? "sel" : "";
  $("#fx-usdt").className = S.fxSrc === "usdt" ? "sel" : "";
  $("#fx").title = `Conversão usando ${S.fxSrc === "com" ? "o dólar comercial" : "o USDT/BRL da Binance"}. Clique para trocar.`;
}

function renderPainel() {
  const t = totals();
  const main = S.ccy === "BRL" ? t.totalBrl : t.totalUsd;
  $("#total").textContent = money(main);
  $("#total-alt").textContent = S.ccy === "BRL" ? money(t.totalUsd, "USD") : money(t.totalBrl, "BRL");
  const ch = t.chBrl != null ? brlToCcy(t.chBrl) : null;
  const base = main != null && ch != null ? main - ch : null;
  const c24 = $("#change24");
  c24.className = "chip " + cls(ch);
  c24.textContent = ch != null && base ? `${money(ch)} (${pct(ch / base)}) em 24h` : "";

  // alocação
  const mainBrl = t.totalBrl;
  const parts = [
    ["Cripto", rate() ? t.cryptoUsd * rate() : null, "#f7931a"],
    ["B3", t.b3, "#0ea5e9"],
    ["Renda fixa", t.rf, "#10b981"],
  ];
  if (t.out) parts.push(["Outros", t.out, "#a78bfa"]);
  $("#alloc").innerHTML = parts
    .map(([n, vBrl, c]) => {
      const p = mainBrl ? (vBrl || 0) / mainBrl : 0;
      return `<div class="stat"><div class="muted">${n} <span class="small">${mainBrl ? (p * 100).toFixed(1).replace(".", ",") + "%" : ""}</span></div><div class="v">${dualBrl(vBrl)}</div><div class="bar"><i style="width:${(p * 100).toFixed(1)}%;background:${c}"></i></div></div>`;
    })
    .join("");

  renderFilters();
  const arrow = (k) => (S.sort.k === k ? (S.sort.d > 0 ? " ▲" : " ▼") : "");
  const th = (k, label, extra = "") => `<th data-k="${k}" class="sortable ${extra}">${label}${arrow(k)}</th>`;

  // tabela cripto
  const rows = sortRows(filteredCrypto(), (r, k) => ({ sym: r.sym, price: r.price, ch: r.chP, amount: r.amount, value: r.value, pnl: r.pnlUsd })[k]);
  const totalC = cryptoRows().filter((r) => !r.hidden).reduce((s, r) => s + (r.value || 0), 0);
  const head = `<tr>${th("sym", "Ativo")}${th("price", "Preço")}<th class="hide-sm">Preço médio</th><th data-k="ch" class="sortable ch-th">Var. <button type="button" class="per-btn" data-per title="Trocar o período: 24h → 7 dias → 30 dias">${PERIODS.find((x) => x[0] === S.chPer)[1]} ▾</button>${arrow("ch")}</th>${th("amount", "Quantidade", "hide-sm")}${th("value", "Valor")}<th class="hide-sm">% cart.</th>${th("pnl", "Resultado", "hide-sm")}</tr>`;
  const body = rows
    .map((r) => {
      const locs = [...new Set(r.parts.map((p) => `${p.source} · ${NET[p.network] || p.network}`))];
      const wallets = [...new Set(r.parts.map((p) => p.source))];
      const nets = locs.length === 1 ? locs[0] : `${wallets[0]}${locs.length > 1 ? ` + ${locs.length - 1} ${locs.length - 1 === 1 ? "local" : "locais"}` : ""}`;
      const netsTitle = locs.join("\n");
      const live = S.live[r.sym];
      const flash = live?.dir > 0 ? "flash-up" : live?.dir < 0 ? "flash-down" : "";
      if (live) live.dir = 0;
      return `<tr class="click ${r.hidden ? "dim" : ""}" data-sym="${esc(r.sym)}">
        <td><div class="asset">${icon(r.sym, "crypto", r.flag)}<div><div class="sym">${esc(r.sym)}${r.flag ? ` <span class="badge warn">${r.flag}</span>` : ""}</div><div class="nets-small locs" title="${esc(netsTitle)}">${esc(nets)}</div></div></div></td>
        <td><span class="price ${flash}">${dualUsd(r.price, price)}</span></td>
        <td class="hide-sm">${r.costUsd && r.amount ? `<span class="price">${pmDual(r)}</span>` : '<span class="muted small">—</span>'}</td>
        <td><span class="pct ${cls(r.chP)}">${pct(r.chP) || '<span class="muted small">—</span>'}</span></td>
        <td class="hide-sm">${qty(r.amount)}</td>
        <td>${dualUsd(r.value)}</td>
        <td class="hide-sm">${totalC && r.value && !r.hidden ? ((r.value / totalC) * 100).toFixed(1).replace(".", ",") + "%" : ""}</td>
        <td class="hide-sm">${r.pnlUsd != null ? pnlDual(r) : '<span class="muted small">sem preço médio</span>'}</td>
      </tr>`;
    })
    .join("");
  const emptyMsg = S.holdings.length
    ? "Nenhum ativo com esses filtros."
    : "Nenhum ativo ainda. Cadastre suas carteiras em <b>Cadastros</b> e clique em <b>Atualizar saldos</b>.";
  const flagged = S.holdings.filter((h) => holdingFlag(h));
  const nSus = flagged.filter((h) => holdingFlag(h) === "suspeito");
  $("#spam-note").innerHTML = flagged.length
    ? `🛡️ ${nSus.length ? `<b>${nSus.length} token(s) suspeito(s)</b> (${esc(nSus.map((h) => h.symbol).join(", "))}) e ` : ""}${flagged.length - nSus.length} token(s) de spam estão fora do total. ${S.filters.spam ? "" : '<a href="#" id="show-flagged">Mostrar para revisar</a>'}`
    : "";
  $("#spam-note").classList.toggle("hidden", !flagged.length);
  $("#crypto-table").innerHTML = head + (body || `<tr><td colspan="8" class="empty">${emptyMsg}</td></tr>`);

  // tabela manual
  const mr = sortRows(filteredManual(), (a, k) => ({ sym: a.symbol, price: a.px, ch: a.ch, amount: Number(a.quantity), value: a.valueBrl, pnl: a.pnlBrl })[k]);
  $("#manual-table").innerHTML =
    `<tr>${th("sym", "Ativo")}${th("price", "Preço")}${th("ch", "Dia")}${th("amount", "Quantidade", "hide-sm")}${th("value", "Valor")}${th("pnl", "Resultado", "hide-sm")}</tr>` +
    (mr
      .map((a) => `<tr class="click" data-mid="${a.id}">
          <td><div class="asset">${icon(a.symbol, a.kind === "b3" ? "b3" : "rf")}<div><div class="sym">${esc(a.symbol)}</div><div class="nets-small">${esc(a.name || a.local)}</div></div></div></td>
          <td><span class="price">${a.kind === "b3" ? dualBrl(a.px, price) : "—"}</span></td>
          <td><span class="pct ${cls(a.ch)}">${pct(a.ch)}</span></td>
          <td class="hide-sm">${a.kind === "b3" ? qty(Number(a.quantity)) : ""}</td>
          <td>${dualBrl(a.valueBrl)}</td>
          <td class="hide-sm">${a.pnlBrl != null ? `${dualBrl(a.pnlBrl, money, true)}<div class="nets-small ${cls(a.pnlBrl)}">${a.costBrl ? pct(a.pnlBrl / a.costBrl) : ""}${a.start_date ? ` · desde ${fmtDate(a.start_date)}` : ""}</div>` : ""}</td>
        </tr>`)
      .join("") || `<tr><td colspan="6" class="empty">${S.manual.length ? "Nenhum ativo com esses filtros." : "Cadastre ações, FIIs e renda fixa em <b>Cadastros</b>."}</td></tr>`);

  // resumo do que está filtrado
  const fUsd = rows.filter((r) => !r.hidden).reduce((s, r) => s + (r.value || 0), 0) + (rate() ? mr.reduce((s, a) => s + (a.valueBrl || 0), 0) / rate() : 0);
  const active = filtersActive();
  $("#f-summary").innerHTML = active
    ? `Filtrado: <b>${rows.length + mr.length}</b> ativo(s) · <b>${money(toCcy(fUsd))}</b> <span class="muted">${money(S.ccy === "BRL" ? fUsd : rate() ? fUsd * rate() : null, otherCcy())}</span>`
    : `<span class="muted">${rows.length + mr.length} ativo(s)</span>`;
  $("#f-clear").classList.toggle("hidden", !active);
}

function filtersActive() {
  const f = S.filters;
  return !!(f.q || f.locals.length || f.net || f.res || f.min !== "" || f.minq !== "");
}
let filtersBuilt = "";
function renderFilters() {
  const f = S.filters;
  const locals = [...new Set([...S.wallets.filter((w) => w.active).map((w) => w.label), ...S.manual.map((a) => KIND_LOCAL[a.kind])])];
  const nets = [...new Set(S.holdings.map((h) => h.network))];
  const key = JSON.stringify([locals, nets, f]);
  if (key === filtersBuilt) return;
  filtersBuilt = key;
  $("#f-locals").innerHTML = locals.map((l) => `<button type="button" class="chip-btn ${f.locals.includes(l) ? "on" : ""}" data-local="${esc(l)}">${esc(l)}</button>`).join("");
  const sel = $("#f-net");
  sel.innerHTML = `<option value="">Todas as redes</option>` + nets.map((n) => `<option value="${esc(n)}">${esc(NET[n] || n)}</option>`).join("");
  sel.value = f.net;
  if (document.activeElement !== $("#f-q")) $("#f-q").value = f.q;
  $("#f-res").value = f.res;
  if (document.activeElement !== $("#f-min")) $("#f-min").value = f.min;
  if (document.activeElement !== $("#f-minq")) $("#f-minq").value = f.minq;
  $("#show-spam").checked = !!f.spam;
  $("#f-min-label").textContent = `Valor mínimo (${S.ccy === "BRL" ? "R$" : "US$"})`;
}

// composição da carteira (pizza): 7 maiores + "Outros"
const PIE = ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#008300", "#9085e9"];
const PIE_OTHER = "#5b6675";
function pieData() {
  const r = rate();
  if (!r) return [];
  const m = new Map();
  const addTo = (k, brl) => brl > 0 && m.set(k, (m.get(k) || 0) + brl);
  if (S.pieMode === "ativo") {
    for (const c of cryptoRows()) if (!c.hidden) addTo(c.sym, (c.value || 0) * r);
    for (const a of manualRows()) addTo(a.symbol, a.valueBrl || 0);
  } else {
    for (const h of S.holdings) {
      if (S.settings[h.symbol]?.hidden || holdingFlag(h)) continue;
      const p = livePrice(h.symbol, h.price_usd != null ? Number(h.price_usd) : null);
      if (p != null) addTo(h.source, p * Number(h.amount) * r);
    }
    for (const a of manualRows()) addTo(a.local, a.valueBrl || 0);
  }
  const all = [...m.entries()].map(([name, brl]) => ({ name, brl })).sort((a, b) => b.brl - a.brl);
  const top = all.slice(0, 7).map((x, i) => ({ ...x, color: PIE[i] }));
  const rest = all.slice(7);
  if (rest.length) top.push({ name: `Outros (${rest.length})`, brl: rest.reduce((s, x) => s + x.brl, 0), color: PIE_OTHER, other: rest.map((x) => x.name) });
  return top;
}
function renderPie() {
  const data = pieData();
  const total = data.reduce((s, d) => s + d.brl, 0);
  document.querySelectorAll("#pie-mode button").forEach((b) => b.classList.toggle("active", b.dataset.m === S.pieMode));
  if (!total) {
    $("#pie").innerHTML = "";
    $("#pie-legend").innerHTML = '<p class="muted">Sem dados ainda.</p>';
    return;
  }
  const R = 100, r0 = 64, C = 110;
  const pt = (a, rad) => [C + rad * Math.sin(a), C - rad * Math.cos(a)];
  let a = 0;
  const paths = data.map((d, i) => {
    const frac = d.brl / total;
    const a1 = a + frac * Math.PI * 2;
    let path;
    if (frac > 0.9999) {
      path = `M ${C} ${C - R} A ${R} ${R} 0 1 1 ${C - 0.01} ${C - R} Z M ${C} ${C - r0} A ${r0} ${r0} 0 1 0 ${C - 0.01} ${C - r0} Z`;
    } else {
      const big = a1 - a > Math.PI ? 1 : 0;
      const [x0, y0] = pt(a, R), [x1, y1] = pt(a1, R), [x2, y2] = pt(a1, r0), [x3, y3] = pt(a, r0);
      path = `M ${x0} ${y0} A ${R} ${R} 0 ${big} 1 ${x1} ${y1} L ${x2} ${y2} A ${r0} ${r0} 0 ${big} 0 ${x3} ${y3} Z`;
    }
    a = a1;
    const tip = `${d.name}: ${(frac * 100).toFixed(1).replace(".", ",")}%${S.hide ? "" : " · " + money(S.ccy === "BRL" ? d.brl : d.brl / rate())}${d.other ? "\n" + d.other.join(", ") : ""}`;
    return `<path data-i="${i}" d="${path}" fill="${d.color}" stroke="var(--panel)" stroke-width="2" fill-rule="evenodd"><title>${esc(tip)}</title></path>`;
  });
  const mainTotal = S.ccy === "BRL" ? total : total / rate();
  S.pieInfo = { data, total, mainTotal };
  $("#pie").innerHTML = `<svg viewBox="0 0 220 220" role="img" aria-label="Composição da carteira">${paths.join("")}
    <text x="110" y="100" text-anchor="middle" class="pie-center-n" id="pie-cn"></text>
    <text x="110" y="${S.pieSel != null ? 120 : 108}" text-anchor="middle" class="pie-center-v" id="pie-cv"></text>
    <text x="110" y="${S.pieSel != null ? 137 : 126}" text-anchor="middle" class="pie-center-l" id="pie-cl"></text></svg>`;
  $("#pie-legend").innerHTML = data
    .map((d, i) => `<div class="pl-row" data-i="${i}" title="${esc(d.other ? d.other.join(", ") : d.name)}"><i style="background:${d.color}"></i><span>${esc(d.name)}</span><span class="pc">${((d.brl / total) * 100).toFixed(1).replace(".", ",")}%</span><span class="vv">${dualBrl(d.brl)}</span></div>`)
    .join("");
  if (S.pieSel != null && !data[S.pieSel]) S.pieSel = null;
  pieHover(S.pieSel);
}
// destaca uma fatia (mouse no computador; toque no celular) e mostra o ativo e a % no centro da rosca
function pieHover(i) {
  if (i == null && S.pieSel != null) i = S.pieSel; // fatia escolhida pelo toque continua marcada
  $("#pie").classList.toggle("hovering", i != null);
  document.querySelectorAll("#pie path").forEach((p) => p.classList.toggle("on", p.dataset.i === String(i)));
  document.querySelectorAll(".pl-row").forEach((p) => p.classList.toggle("on", p.dataset.i === String(i)));
  const info = S.pieInfo, cn = $("#pie-cn"), cv = $("#pie-cv"), cl = $("#pie-cl");
  if (!info || !cv) return;
  const d = i != null ? info.data[i] : null;
  if (d) {
    const pctTxt = ((d.brl / info.total) * 100).toFixed(1).replace(".", ",") + "%";
    cn.textContent = d.name.length > 16 ? d.name.slice(0, 15) + "…" : d.name;
    cn.style.fill = d.color;
    cv.textContent = pctTxt;
    cl.textContent = S.hide ? "" : money(S.ccy === "BRL" ? d.brl : d.brl / rate());
    cv.setAttribute("y", 121); cl.setAttribute("y", 138);
  } else {
    cn.textContent = "";
    cv.textContent = money(info.mainTotal);
    cl.textContent = S.pieMode === "ativo" ? "por ativo" : "por onde está";
    cv.setAttribute("y", 108); cl.setAttribute("y", 126);
  }
}

const isSpamSym = (sym) => {
  const u = String(sym || "").toUpperCase();
  return (S.holdings.some((h) => h.symbol === u && holdingFlag(h) === "spam") && !S.holdings.some((h) => h.symbol === u && !holdingFlag(h))) || /[\s#$:/]|\.(io|com|org|net|app|xyz)$/i.test(u) ? "spam" : null;
};
// trocas on-chain: na mesma transação saiu um token e entrou outro
let swapIdx = null, swapIdxLen = -1;
function swapPeer(t) {
  if (t.network === "binance" || !t.tx_hash) return null;
  if (swapIdxLen !== S.txs.length) {
    swapIdx = new Map();
    for (const x of S.txs) {
      const k = `${x.network}|${x.tx_hash}`;
      (swapIdx.get(k) || swapIdx.set(k, []).get(k)).push(x);
    }
    swapIdxLen = S.txs.length;
  }
  const group = swapIdx.get(`${t.network}|${t.tx_hash}`) || [];
  const want = t.direction === "in" ? "out" : t.direction === "out" ? "in" : null;
  if (!want) return null;
  const peers = group.filter((x) => x.direction === want && (x.symbol || "").toUpperCase() !== (t.symbol || "").toUpperCase());
  if (!peers.length) return null;
  // se saiu ETH e entraram 2 tokens, usa o de maior quantidade como contraparte
  return peers.sort((a, b) => Number(b.amount || 0) - Number(a.amount || 0))[0];
}

// movimentações de um ativo (inclui quando ele foi usado para pagar outra compra)
function assetMovs(sym) {
  const out = [];
  for (const t of S.txs) {
    const base = (t.symbol || "").toUpperCase(), quote = (t.quote_asset || "").toUpperCase();
    const peer = base === sym ? swapPeer(t) : null;
    if (peer) {
      const n = Number(t.amount), m = Number(peer.amount);
      out.push({ t, dir: t.direction === "in" ? "buy" : "sell", amount: n, unit: n ? m / n : null, unitAsset: (peer.symbol || "").toUpperCase(), total: m, swapped: true,
        desc: t.direction === "in" ? `troca: −${qty(m)} ${peer.symbol}` : `troca: +${qty(m)} ${peer.symbol}` });
    } else if (base === sym) {
      out.push({ t, dir: t.direction, amount: Number(t.amount), unit: t.quote_amount && t.amount ? Number(t.quote_amount) / Number(t.amount) : null, unitAsset: quote || null, total: t.quote_amount != null ? Number(t.quote_amount) : null, desc: t.quote_asset ? t.counterparty : t.counterparty });
    } else if (quote === sym && (t.direction === "buy" || t.direction === "sell")) {
      out.push({ t, dir: t.direction === "buy" ? "sell" : "buy", amount: Number(t.quote_amount), unit: Number(t.amount) / Number(t.quote_amount), unitAsset: base, total: Number(t.amount), desc: t.direction === "buy" ? `usado para comprar ${base}` : `recebido pela venda de ${base}` , swapped: true });
    }
  }
  return out;
}
const shortAddr = (t) => (t || "").replace(/0x[0-9a-fA-F]{20,}|[1-9A-HJ-NP-Za-km-z]{32,44}|bc1[0-9a-z]{30,}|addr1[0-9a-z]{40,}/g, (m) => m.slice(0, 8) + "…" + m.slice(-6));
function unitFmt(v, asset) {
  if (v == null || !isFinite(v)) return "—";
  if (STABLE.has(asset)) return price(v, "USD");
  if (asset === "BRL") return price(v, "BRL");
  return `${new Intl.NumberFormat("pt-BR", { maximumSignificantDigits: 6 }).format(v)} ${asset}`;
}
// preço em US$ de um ativo num dia (fechamento diário já baixado para o gráfico de evolução)
function histUsd(asset, ms) {
  if (!asset) return null;
  if (STABLE.has(asset) || asset === "USD") return 1;
  const day = Math.floor(ms / DAY) * DAY;
  if (asset === "BRL") { const r = closeAt(kLoad("USDTBRL"), day); return r ? 1 / r : null; }
  const k = kLoad(asset + "USDT");
  return k && !k.none ? closeAt(k, day) : null;
}
const brlAt = (ms) => { const k = kLoad("USDTBRL"); return (k && !k.none && closeAt(k, Math.floor(ms / DAY) * DAY)) || rate(); };
const dualAt = (usd, ms, fmt = price) => usd == null || !isFinite(usd) ? "—" : `${fmt(usd, "USD")}<div class="sub2">${fmt(brlAt(ms) ? usd * brlAt(ms) : null, "BRL")}</div>`;
const movsFetching = new Set();
function renderAssetMovs(sym) {
  const all = assetMovs(sym);
  const srcOf = (x) => x.t.source || "—";
  // filtro por origem (corretora/carteira); ao abrir o ativo, herda o filtro de locais do painel
  if (S.movSrcSym !== sym) {
    S.movSrcSym = sym;
    const has = new Set(all.map(srcOf));
    S.movSrc = (S.filters.locals || []).filter((l) => has.has(l));
  }
  const srcCount = new Map();
  for (const x of all) srcCount.set(srcOf(x), (srcCount.get(srcOf(x)) || 0) + 1);
  S.movSrc = S.movSrc.filter((l) => srcCount.has(l));
  const list = S.movSrc.length ? all.filter((x) => S.movSrc.includes(srcOf(x))) : all;
  const srcChips = srcCount.size > 1
    ? `<div class="chips mov-src"><button type="button" class="chip-btn ${S.movSrc.length ? "" : "on"}" data-msrc="">Todas (${all.length})</button>${[...srcCount].sort((a, b) => b[1] - a[1]).map(([l, n]) => `<button type="button" class="chip-btn ${S.movSrc.includes(l) ? "on" : ""}" data-msrc="${esc(l)}">${esc(l)} (${n})</button>`).join("")}</div>`
    : "";
  $("#d-movs").onclick = (e) => {
    const b = e.target.closest("[data-msrc]");
    if (!b) return;
    const l = b.dataset.msrc;
    S.movSrc = !l ? [] : S.movSrc.includes(l) ? S.movSrc.filter((x) => x !== l) : [...S.movSrc, l];
    renderAssetMovs(sym);
  };
  const dname = { in: "Entrada", out: "Saída", self: "Interna", trade: "Troca", buy: "Compra", sell: "Venda" };
  const sum = (d) => list.filter((x) => x.dir === d).reduce((s, x) => s + (x.amount || 0), 0);
  const cnt = (d) => list.filter((x) => x.dir === d).length;
  // valor de cada movimentação em US$ na data (pelo preço da operação ou, sem ele, pelo fechamento do dia)
  let missing = false;
  for (const x of list) {
    const ms = new Date(x.t.ts).getTime();
    let u = null;
    if (x.unit != null && x.unitAsset) { const q = histUsd(x.unitAsset, ms); if (q != null) u = x.unit * q; }
    if (u == null) { u = histUsd(sym, ms); x.market = u != null; }
    if (u == null && !STABLE.has(sym)) missing = true;
    x.ms = ms;
    x.usdUnit = u;
    x.usdTotal = u != null ? u * x.amount : null;
  }
  if (missing && !movsFetching.has(sym) && list.length) {
    movsFetching.add(sym);
    const from = Math.floor(Math.min(...list.map((x) => x.ms)) / DAY) * DAY;
    Promise.all([dailyCloses(sym + "USDT", from), dailyCloses("USDTBRL", from)]).then(() => { if (S.detail?.sym === sym) renderAssetMovs(sym); }).catch(() => {});
  }
  const tot = (d) => list.filter((x) => x.dir === d && x.usdTotal != null).reduce((a, x) => [a[0] + x.usdTotal, a[1] + x.usdTotal * (brlAt(x.ms) || 0)], [0, 0]);
  // compras: quanto cada uma ganha ou perde com o preço de agora
  const pxNow = curPx(sym), fxNow = rate();
  let pnlU = 0, pnlB = 0, pnlCostU = 0, pnlCostB = 0, pnlN = 0;
  for (const x of list) {
    x.pnl = null;
    if (x.dir !== "buy" || x.usdUnit == null || !pxNow || !x.amount) continue;
    const costB = x.usdTotal * (brlAt(x.ms) || 0), nowU = pxNow * x.amount, nowB = fxNow ? nowU * fxNow : null;
    x.pnl = { u: nowU - x.usdTotal, pu: nowU / x.usdTotal - 1, b: nowB != null && costB ? nowB - costB : null, pb: nowB != null && costB ? nowB / costB - 1 : null };
    pnlU += x.pnl.u; pnlCostU += x.usdTotal; pnlN++;
    if (x.pnl.b != null) { pnlB += x.pnl.b; pnlCostB += costB; }
  }
  const sgn = (v, f) => (v == null ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + f(Math.abs(v)));
  const pnlCell = (p) => !p ? "" : `<span class="${cls(p.u)}">${S.hide ? MASK : sgn(p.u, (v) => money(v, "USD"))} <span class="small">(${pct(p.pu)})</span></span>${p.b != null ? `<div class="sub2 ${cls(p.b)}">${S.hide ? MASK : sgn(p.b, (v) => money(v, "BRL"))} <span class="small">(${pct(p.pb)})</span></div>` : ""}`;
  const [buyU, buyB] = tot("buy"), [sellU, sellB] = tot("sell");
  $("#d-tabs").querySelector('[data-t="movs"]').textContent = `Movimentações (${all.length})`;
  $("#d-movs").innerHTML = `${srcChips}
    <div class="d-sum">
      <div class="stat"><div class="muted small">Comprado (${cnt("buy")})</div><div class="v up">${qty(sum("buy"))}</div><div class="sub2">${money(buyU, "USD")} · ${money(buyB, "BRL")}</div></div>
      ${pnlN ? `<div class="stat" title="Soma de todas as compras listadas comparadas ao preço de agora, inclusive moedas que depois foram vendidas ou transferidas"><div class="muted small">Compras × preço de hoje</div><div class="v ${cls(pnlU)}">${S.hide ? MASK : sgn(pnlU, (v) => money(v, "USD"))}</div><div class="sub2"><span class="${cls(pnlB)}">${S.hide ? MASK : sgn(pnlB, (v) => money(v, "BRL"))}</span> · ${pct(pnlCostU ? pnlU / pnlCostU : null)} em US$ · ${pct(pnlCostB ? pnlB / pnlCostB : null)} em R$</div></div>` : ""}
      <div class="stat"><div class="muted small">Vendido / usado (${cnt("sell")})</div><div class="v down">${qty(sum("sell"))}</div><div class="sub2">${money(sellU, "USD")} · ${money(sellB, "BRL")}</div></div>
      <div class="stat"><div class="muted small">Entradas (${cnt("in")})</div><div class="v">${qty(sum("in"))}</div></div>
      <div class="stat"><div class="muted small">Saídas (${cnt("out")})</div><div class="v">${qty(sum("out"))}</div></div>
    </div>
    <p class="muted small">Valores em US$ e R$ na data de cada movimentação. Nas entradas e saídas sem preço próprio, uso o fechamento do dia (marcado com ≈). "Resultado hoje": em cada compra, quanto ela vale agora comparado ao que custou (em US$ e em R$, com o dólar de cada data).</p>
    <div class="table-wrap"><table class="assets">
      <tr><th>Data</th><th>Tipo</th><th>Quantidade</th><th>Preço unitário</th><th class="hide-sm">Total</th><th title="Nas compras: quanto ganha ou perde com o preço de agora">Resultado hoje</th><th class="hide-sm">Onde / detalhe</th><th></th></tr>
      ${list.map((x) => `<tr>
        <td>${x.t.ts ? new Date(x.t.ts).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }) : "—"}</td>
        <td><span class="${x.dir === "buy" || x.dir === "in" ? "up" : x.dir === "sell" || x.dir === "out" ? "down" : ""}">${dname[x.dir] || x.dir}</span></td>
        <td>${qty(x.amount)}</td>
        <td>${x.market ? '<span class="muted" title="fechamento do dia">≈ </span>' : ""}${dualAt(x.usdUnit, x.ms, price)}${x.unitAsset && !STABLE.has(x.unitAsset) && x.unitAsset !== "BRL" && x.unitAsset !== "USD" ? `<div class="nets-small">${unitFmt(x.unit, x.unitAsset)}</div>` : ""}</td>
        <td class="hide-sm">${S.hide ? MASK : dualAt(x.usdTotal, x.ms, money)}</td>
        <td class="pnl-cell">${pnlCell(x.pnl)}</td>
        <td class="hide-sm det"><span class="nets-small cp" title="${esc(x.t.counterparty || "")}">${esc(x.t.source)} · ${esc(NET[x.t.network] || x.t.network)}${(x.swapped ? x.desc : x.t.counterparty) ? " · " + esc(shortAddr(x.swapped ? x.desc : x.t.counterparty)) : ""}</span></td>
        <td>${x.t.url ? `<a href="${esc(x.t.url)}" target="_blank" rel="noopener">ver ↗</a>` : ""}</td>
      </tr>`).join("") || (all.length ? '<tr><td colspan="8" class="empty">Nenhuma movimentação nas origens escolhidas.</td></tr>' : '<tr><td colspan="8" class="empty">Nenhuma movimentação registrada para este ativo.</td></tr>')}
    </table></div>`;
}
function showDetailTab(tab) {
  document.querySelectorAll("#d-tabs button").forEach((b) => b.classList.toggle("active", b.dataset.t === tab));
  $("#d-chart").classList.toggle("hidden", tab !== "chart");
  $("#d-movs").classList.toggle("hidden", tab !== "movs");
  $("#d-evo").classList.toggle("hidden", tab !== "evo");
  $("#d-info").classList.toggle("hidden", tab !== "info");
  $("#d-metas").classList.toggle("hidden", tab !== "metas");
  if (tab === "evo") renderEvolution();
  if (tab === "metas") renderAssetTargets(S.detail?.sym);
  if (tab === "info") renderInfo();
}

// ------------------------------------------------------------------ metas de venda (avisos no celular / e-mail)
const curPx = (sym) => cryptoRows().find((r) => r.sym === sym)?.price ?? livePrice(sym, null);
const tgtDone = (t) => !!t.hit_at || !t.active;
const pctTxt = (v) => (v == null || !isFinite(v) ? "—" : `${v >= 0 ? "+" : ""}${(v * 100).toLocaleString("pt-BR", { maximumFractionDigits: Math.abs(v) < 0.1 ? 1 : 0 })}%`);
const hasNotify = () => !!(S.prefs?.ntfy_topic || S.prefs?.notify_email);
function targetsOf(sym) {
  return (S.targets || []).filter((t) => !sym || t.symbol === sym).sort((a, b) => tgtDone(a) - tgtDone(b) || Number(a.price_usd) - Number(b.price_usd));
}
function setTargetsTabLabel(sym) {
  const n = targetsOf(sym).filter((t) => !tgtDone(t)).length;
  $("#d-tabs").querySelector('[data-t="metas"]').textContent = n ? `Metas (${n})` : "Metas";
}
function tgtRow(t, withSym = false) {
  const done = tgtDone(t), up = t.direction === "up", buy = t.kind === "buy", isRsi = t.trigger === "rsi";
  const p = curPx(t.symbol), target = Number(t.price_usd);
  const r = cryptoRows().find((x) => x.sym === t.symbol);
  const q = t.sell_pct && r ? (r.amount * Number(t.sell_pct)) / 100 : null;
  const refPx = isRsi ? p : target;
  const amount = buy
    ? (t.buy_usd ? `investir ${money(Number(t.buy_usd), "USD")}${refPx ? ` ≈ ${qty(Number(t.buy_usd) / refPx)} ${esc(t.symbol)}` : ""}` : "meta de compra")
    : t.sell_pct ? `vender ${Number(t.sell_pct).toLocaleString("pt-BR")}%${q != null && refPx ? ` (${qty(q)} ${esc(t.symbol)} ≈ ${S.hide ? MASK : money(q * refPx, "USD")})` : ""}` : isRsi ? "alerta de RSI" : up ? "meta de venda" : "alerta de queda";
  let what, status, bar = "";
  if (isRsi) {
    const tfl = (RSI_LABEL[t.rsi_tf] || t.rsi_tf).toLowerCase(), lvl = Number(t.rsi_level);
    const cur = rsiMem.get(`${t.symbol}|${t.rsi_tf}`)?.v;
    if (!done && cur === undefined) rsiNow(t.symbol, t.rsi_tf).then(() => { renderTargetsCard(); if (S.detail?.sym === t.symbol && !$("#d-metas").classList.contains("hidden")) renderAssetTargets(t.symbol); });
    what = `<b>${buy ? "Comprar" : "Vender"} quando o RSI ${tfl} ficar ${up ? "acima" : "abaixo"} de ${lvl.toLocaleString("pt-BR")}</b>`;
    status = done
      ? (t.hit_at ? `<span class="up">✓ atingida em ${new Date(t.hit_at).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}${t.hit_rsi ? ` (RSI ${rsiFmt(Number(t.hit_rsi))}${t.hit_price ? ` · ${price(Number(t.hit_price), "USD")}` : ""})` : ""}</span>${t.notified ? ' <span class="muted small">· aviso enviado</span>' : ""}` : '<span class="muted">pausada</span>')
      : `<span class="muted small">RSI ${tfl} agora</span> <b class="${rsiCls(cur)}">${rsiFmt(cur)}</b>`;
    if (!done && cur != null) bar = `<div class="tgt-bar rsi"><i style="width:${Math.max(0, Math.min(100, cur)).toFixed(1)}%"></i><s style="left:${lvl}%"></s></div>`;
  } else {
    const prog = p ? Math.max(0, Math.min(1, up ? p / target : target / p)) : 0;
    const dist = p ? target / p - 1 : null;
    what = `<b>${buy ? (up ? "Comprar se subir a" : "Comprar a") : up ? "Vender a" : "Avisar se cair a"} ${price(target, "USD")}</b><span class="muted small"> · ${price(rate() ? target * rate() : null, "BRL")}</span>`;
    status = done
      ? (t.hit_at ? `<span class="up">✓ atingida em ${new Date(t.hit_at).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}${t.hit_price ? ` (${price(Number(t.hit_price), "USD")})` : ""}</span>${t.notified ? ' <span class="muted small">· aviso enviado</span>' : ""}` : '<span class="muted">pausada</span>')
      : `<span class="muted small">${up ? "falta subir" : "falta cair"}</span> <b>${dist == null ? "—" : pctTxt(Math.abs(dist)).replace("+", "")}</b>`;
    if (!done) bar = `<div class="tgt-bar"><i style="width:${(prog * 100).toFixed(1)}%"></i></div>`;
  }
  return `<div class="tgt ${done ? "done" : ""}">
    <div class="tgt-main">
      ${withSym ? `<button type="button" class="link tgt-sym" data-open="${esc(t.symbol)}">${icon(t.symbol, "crypto")}<b>${esc(t.symbol)}</b></button>` : ""}
      <div class="tgt-what"><span class="tgt-kind ${buy ? "buy" : "sell"}">${buy ? "Compra" : "Venda"}</span>${isRsi ? '<span class="tgt-kind rsi">RSI</span>' : ""} ${what}
        <div class="small muted">${amount}${t.note ? ` · ${esc(t.note)}` : ""}</div>
        ${t.thesis || t.invalidation ? `<div class="tgt-diary small">${t.thesis ? `<div><b>Tese:</b> ${esc(t.thesis)}</div>` : ""}${t.invalidation ? `<div><b>Muda se:</b> ${esc(t.invalidation)}</div>` : ""}<div class="muted">${t.horizon ? `horizonte ${{ curto: "curto", medio: "médio", longo: "longo" }[t.horizon] || esc(t.horizon)} · ` : ""}criada em ${new Date(t.created_at).toLocaleDateString("pt-BR")}${t.reviewed_at ? ` · revisada em ${new Date(t.reviewed_at).toLocaleDateString("pt-BR")}` : ""}${t.review_at ? ` · próxima revisão ${new Date(t.review_at + "T12:00").toLocaleDateString("pt-BR")}` : ""}</div>${tgtReviewDue(t) ? `<div class="tgt-rev"><span class="badge warn">hora de revisar</span> A tese ainda vale? <button type="button" class="btn small" data-tg-rev="${t.id}">Sim, continua valendo</button></div>` : ""}</div>` : ""}
      </div>
      <div class="tgt-st">${status}<div class="small muted">preço ${price(p, "USD")}</div></div>
      <div class="tgt-btns">${done ? `<button type="button" class="btn small" data-tg-re="${t.id}">Reativar</button>` : ""}<button type="button" class="btn small ghost" data-tg-del="${t.id}" title="Excluir meta">×</button></div>
    </div>
    ${bar}
  </div>`;
}
// RSI (Wilder, 14) calculado no navegador com as velas fechadas da Binance — o mesmo do TradingView
const RSI_TF = [["15m", "15 min"], ["1h", "1 h"], ["4h", "4 h"], ["1d", "Diário"], ["1w", "Semanal"], ["1M", "Mensal"]];
const RSI_LABEL = Object.fromEntries(RSI_TF);
function wilderRsi(c, n = 14) {
  if (c.length < n + 1) return null;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; g += Math.max(d, 0); l += Math.max(-d, 0); }
  g /= n; l /= n;
  for (let i = n + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
const rsiMem = new Map(); // "SYM|tf" -> { v, at }
async function rsiNow(sym, tf) {
  const key = `${sym}|${tf}`, m = rsiMem.get(key);
  if (m && Date.now() - m.at < 5 * 60e3) return m.v;
  let v = null;
  for (const q of ["USDT", "FDUSD", "USDC"]) {
    try {
      const r = await fetch(`${KLINES}?symbol=${sym}${q}&interval=${tf}&limit=500`);
      if (!r.ok) continue;
      const k = await r.json();
      if (!k.length) continue;
      v = wilderRsi(k.filter((x) => x[6] < Date.now()).map((x) => Number(x[4])));
      break;
    } catch { /* próximo par */ }
  }
  rsiMem.set(key, { v, at: Date.now() });
  return v;
}
const rsiFmt = (v) => (v == null ? "—" : v.toFixed(1).replace(".", ","));
const rsiCls = (v) => (v == null ? "" : v <= 30 ? "up" : v >= 70 ? "down" : "");
function renderAssetTargets(sym) {
  if (!sym) return;
  const p = curPx(sym);
  const r = cryptoRows().find((x) => x.sym === sym);
  const cbx = S.cb[sym], st = S.settings[sym] || {};
  const avg = st.avg_cost_usd ? Number(st.avg_cost_usd) : cbx && Number(cbx.qty) ? Number(cbx.cost_usd) / Number(cbx.qty) : null;
  const ath = CGM.map[sym]?.ath;
  const buy = S.tgKind === "buy";
  const isRsi = S.tgTrig === "rsi";
  const quick = (buy
    ? [p && ["−10%", p * 0.9], p && ["−20%", p * 0.8], p && ["−30%", p * 0.7], p && ["−50%", p * 0.5], avg && p && avg < p && ["Preço médio", avg]]
    : [p && ["+25%", p * 1.25], p && ["+50%", p * 1.5], p && ["2×", p * 2], p && ["3×", p * 3], avg && avg > (p || 0) && ["Preço médio", avg], ath && ath > (p || 0) && ["Máxima histórica", ath]]
  ).filter(Boolean);
  const defLvl = buy ? 30 : 70;
  const list = targetsOf(sym);
  const amountField = buy
    ? '<label>Valor a investir (US$)<input id="tg-buy" type="number" step="any" min="0" placeholder="opcional" /></label>'
    : '<label>Vender (% da posição)<input id="tg-pct" type="number" step="any" min="0" max="100" placeholder="opcional" /></label>';
  $("#d-metas").innerHTML = `
    ${hasNotify() ? "" : '<div class="flagbox warn">Os avisos ainda não estão ligados. Configure o celular ou o e-mail em <b>Cadastros → Avisos das metas de compra e venda</b>; enquanto isso, a meta só aparece aqui no app.</div>'}
    <div class="rsi-now"><span class="muted small">RSI(14) agora:</span> ${RSI_TF.map(([tf, l]) => `<span class="rsi-cell" data-rsi-tf="${tf}"><span class="muted small">${l}</span> <b>…</b></span>`).join("")}</div>
    <div class="tgt-list">${list.map((t) => tgtRow(t)).join("") || '<p class="muted">Nenhuma meta para este ativo ainda.</p>'}</div>
    <form id="tg-form" class="form compact">
      <div class="tg-head"><h3>Nova meta</h3>
        <div class="tg-segs">
          <div class="seg small" id="tg-kind"><button type="button" data-k="sell" class="${buy ? "" : "active"}">Vender</button><button type="button" data-k="buy" class="${buy ? "active" : ""}">Comprar</button></div>
          <div class="seg small" id="tg-trig"><button type="button" data-g="price" class="${isRsi ? "" : "active"}">Por preço</button><button type="button" data-g="rsi" class="${isRsi ? "active" : ""}">Por RSI</button></div>
        </div>
      </div>
      ${isRsi ? `
      <div class="row">
        <label>Tempo gráfico<select id="tg-tf">${RSI_TF.map(([tf, l]) => `<option value="${tf}" ${tf === (S.tgTf || "1d") ? "selected" : ""}>${l}</option>`).join("")}</select></label>
        <label>Quando o RSI ficar<select id="tg-cond"><option value="down" ${buy ? "selected" : ""}>abaixo de</option><option value="up" ${buy ? "" : "selected"}>acima de</option></select></label>
        <label>Nível<input id="tg-lvl" type="number" step="any" min="1" max="99" required value="${defLvl}" /></label>
      </div>
      <div class="row">${amountField}<label>Nota<input id="tg-note" maxlength="120" placeholder="${buy ? "Ex.: sobrevendido no diário" : "Ex.: sobrecomprado no semanal"}" /></label></div>
      <div class="chips tg-quick">${[20, 25, 30].map((v) => `<button type="button" class="chip-btn" data-tg-lvl="${v}" data-tg-c="down">abaixo de ${v}</button>`).join("")}${[70, 75, 80].map((v) => `<button type="button" class="chip-btn" data-tg-lvl="${v}" data-tg-c="up">acima de ${v}</button>`).join("")}</div>`
      : `
      <div class="row">
        <label>Preço alvo (US$)<input id="tg-price" type="number" step="any" min="0" required placeholder="${p ? String(+(p * (buy ? 0.8 : 1.5)).toPrecision(5)) : ""}" /></label>
        ${amountField}
        <label>Nota<input id="tg-note" maxlength="120" placeholder="${buy ? "Ex.: aumentar posição no fundo" : "Ex.: garantir o custo de volta"}" /></label>
      </div>
      ${quick.length ? `<div class="chips tg-quick">${quick.map(([l, v]) => `<button type="button" class="chip-btn" data-tg-px="${v}">${l} · ${price(v, "USD")}</button>`).join("")}</div>` : ""}`}
      <details class="tg-diary"><summary>Diário da decisão <span class="muted small">(opcional — por que estou fazendo isso?)</span></summary>
        <label>Tese<textarea id="tg-thesis" rows="2" maxlength="600" placeholder="${buy ? "Ex.: acredito que o ciclo de 2027 leva BTC acima de US$ 150 mil; compro no fundo para baixar o preço médio" : "Ex.: realizar parte no topo do ciclo para recuperar o que investi"}"></textarea></label>
        <div class="row">
          <label>O que me faria mudar de ideia<input id="tg-inval" maxlength="300" placeholder="Ex.: perder a média de 200 semanas" /></label>
          <label>Horizonte<select id="tg-hz"><option value="">—</option><option value="curto">Curto (até 3 meses)</option><option value="medio">Médio (3 a 12 meses)</option><option value="longo">Longo (mais de 1 ano)</option></select></label>
          <label>Revisar em<input id="tg-rev" type="date" value="${new Date(Date.now() + 182 * DAY).toISOString().slice(0, 10)}" /></label>
        </div>
      </details>
      <p class="small muted" id="tg-preview"></p>
      <div class="row-btns"><button class="btn primary" type="submit">Criar meta</button></div>
      <p class="hint">${isRsi
        ? "RSI de 14 períodos, igual ao padrão do TradingView no par da Binance (ex.: BINANCE:BTCUSDT), calculado só com velas já fechadas — o diário fecha às 21h (horário de Brasília). Abaixo de 30 costuma ser lido como <b>sobrevendido</b> e acima de 70 como <b>sobrecomprado</b>. Só funciona para moedas negociadas na Binance."
        : buy ? "Compra: normalmente abaixo do preço atual (avisa quando cair até lá); acima, avisa quando subir até lá." : "Venda: acima do preço atual vira <b>meta de venda</b>; abaixo, <b>alerta de queda</b>."} O servidor confere a cada 10 minutos e avisa uma vez; depois você pode reativar.</p>
    </form>`;
  // RSI atual em todos os tempos gráficos
  for (const [tf] of RSI_TF) rsiNow(sym, tf).then((v) => {
    const el = $(`#d-metas [data-rsi-tf="${tf}"] b`);
    if (el) { el.textContent = rsiFmt(v); el.className = rsiCls(v); }
    if (isRsi && tf === $("#tg-tf")?.value) prev();
  });
  const prev = () => {
    const out = $("#tg-preview");
    if (!out) return;
    const b = buy ? Number($("#tg-buy")?.value) : 0, k = !buy ? Number($("#tg-pct")?.value) : 0;
    const q = k && r ? (r.amount * k) / 100 : null;
    const amt = buy ? (b ? ` Investindo ${money(b, "USD")} (${money(rate() ? b * rate() : null, "BRL")})${p ? ` ≈ ${qty(b / p)} ${esc(sym)} no preço de hoje` : ""}.` : "") : q != null ? ` Vendendo ${k.toLocaleString("pt-BR")}% = ${qty(q)} ${esc(sym)}${p ? ` ≈ ${money(q * p, "USD")} no preço de hoje` : ""}.` : "";
    if (isRsi) {
      const tf = $("#tg-tf").value, lvl = Number($("#tg-lvl").value), cond = $("#tg-cond").value;
      const cur = rsiMem.get(`${sym}|${tf}`)?.v;
      const already = cur != null && lvl && (cond === "up" ? cur >= lvl : cur <= lvl);
      out.innerHTML = `Avisa quando o RSI ${RSI_LABEL[tf].toLowerCase()} ficar ${cond === "up" ? "acima" : "abaixo"} de ${lvl || "—"}. RSI ${RSI_LABEL[tf].toLowerCase()} agora: <b>${rsiFmt(cur)}</b>.${already ? ' <span class="down">Já está nessa condição: o aviso sai na próxima conferência.</span>' : ""}${amt}`;
      return;
    }
    const v = Number($("#tg-price").value);
    if (!v || !p) return (out.textContent = "");
    const up = v >= p;
    if (buy) out.innerHTML = `Compra ${up ? "se subir" : "na queda"}: ${pctTxt(v / p - 1)} do preço atual (${price(p, "USD")}).${b ? ` Investindo ${money(b, "USD")} (${money(rate() ? b * rate() : null, "BRL")}) ≈ ${qty(b / v)} ${esc(sym)}.` : ""}`;
    else out.innerHTML = `${up ? "Meta de venda" : "Alerta de queda"}: ${pctTxt(v / p - 1)} do preço atual (${price(p, "USD")}).${q != null ? ` Vendendo ${k.toLocaleString("pt-BR")}% = ${qty(q)} ${esc(sym)} ≈ ${money(q * v, "USD")} · ${money(rate() ? q * v * rate() : null, "BRL")}.` : ""}`;
  };
  $("#tg-form").oninput = (e) => { if (e.target.id === "tg-tf") S.tgTf = e.target.value; prev(); };
  $("#tg-form").onchange = prev;
  prev();
  $("#d-metas").onclick = async (e) => {
    const qb = e.target.closest("[data-tg-px]");
    if (qb) { $("#tg-price").value = +Number(qb.dataset.tgPx).toPrecision(6); prev(); return; }
    const lb = e.target.closest("[data-tg-lvl]");
    if (lb) { $("#tg-lvl").value = lb.dataset.tgLvl; $("#tg-cond").value = lb.dataset.tgC; prev(); return; }
    const kb = e.target.closest("#tg-kind [data-k]");
    if (kb) { S.tgKind = kb.dataset.k; renderAssetTargets(sym); return; }
    const gb = e.target.closest("#tg-trig [data-g]");
    if (gb) { S.tgTrig = gb.dataset.g; renderAssetTargets(sym); return; }
    if (await targetAction(e)) renderAssetTargets(sym);
  };
  $("#tg-form").onsubmit = async (e) => {
    e.preventDefault();
    const base = { user_id: S.user.id, symbol: sym, kind: buy ? "buy" : "sell", sell_pct: buy ? null : Number($("#tg-pct").value) || null, buy_usd: buy ? Number($("#tg-buy").value) || null : null, note: $("#tg-note").value.trim() || null,
      thesis: $("#tg-thesis").value.trim() || null, invalidation: $("#tg-inval").value.trim() || null, horizon: $("#tg-hz").value || null,
      review_at: $("#tg-thesis").value.trim() || $("#tg-inval").value.trim() ? $("#tg-rev").value || null : null };
    let row, label;
    if (isRsi) {
      const lvl = Number($("#tg-lvl").value), tf = $("#tg-tf").value, cond = $("#tg-cond").value;
      if (!(lvl > 0 && lvl < 100)) return toast("O nível do RSI vai de 1 a 99.", "err");
      row = { ...base, trigger: "rsi", rsi_tf: tf, rsi_level: lvl, price_usd: null, direction: cond };
      label = `RSI ${RSI_LABEL[tf].toLowerCase()} ${cond === "up" ? "acima" : "abaixo"} de ${lvl}`;
    } else {
      const v = Number($("#tg-price").value);
      if (!(v > 0)) return;
      const now = curPx(sym);
      row = { ...base, trigger: "price", price_usd: v, direction: now && v < now ? "down" : "up" };
      label = `a ${price(v, "USD")}`;
    }
    const { data, error } = await sb.from("sell_targets").insert(row).select().single();
    if (error) return toast(`✗ Não consegui salvar a meta: ${esc(error.message)}`, "err", 12000);
    S.targets.push(data);
    toast(`✓ Meta de ${buy ? "compra" : "venda"} criada: ${esc(sym)} ${label}${hasNotify() ? "" : " (ligue os avisos em Cadastros)"}`);
    renderAssetTargets(sym);
    setTargetsTabLabel(sym);
    renderTargetsCard();
  };
}
const tgtReviewDue = (t) => !!t.review_at && new Date(t.review_at + "T12:00").getTime() <= Date.now();
async function targetAction(e) {
  const del = e.target.closest("[data-tg-del]"), re = e.target.closest("[data-tg-re]"), rev = e.target.closest("[data-tg-rev]");
  if (rev) {
    const t = S.targets.find((x) => x.id === rev.dataset.tgRev);
    const patch = { reviewed_at: new Date().toISOString(), review_at: new Date(Date.now() + 182 * DAY).toISOString().slice(0, 10) };
    const { error } = await sb.from("sell_targets").update(patch).eq("id", t.id);
    if (error) { toast(`✗ ${esc(error.message)}`, "err"); return false; }
    Object.assign(t, patch);
    toast("✓ Revisão registrada. Próxima em 6 meses.");
  } else if (del) {
    if (!(await confirmBox("Excluir esta meta?"))) return false;
    const { error } = await sb.from("sell_targets").delete().eq("id", del.dataset.tgDel);
    if (error) { toast(`✗ ${esc(error.message)}`, "err"); return false; }
    S.targets = S.targets.filter((t) => t.id !== del.dataset.tgDel);
  } else if (re) {
    const t = S.targets.find((x) => x.id === re.dataset.tgRe);
    const now = curPx(t.symbol);
    const patch = { active: true, hit_at: null, hit_price: null, hit_rsi: null, notified: false, direction: t.trigger === "rsi" ? t.direction : now && Number(t.price_usd) < now ? "down" : "up" };
    const { error } = await sb.from("sell_targets").update(patch).eq("id", t.id);
    if (error) { toast(`✗ ${esc(error.message)}`, "err"); return false; }
    Object.assign(t, patch);
    S.tgtToasted?.delete(t.id);
  } else return false;
  renderTargetsCard();
  if (S.detail?.sym) setTargetsTabLabel(S.detail.sym);
  return true;
}
function renderTargetsCard() {
  const card = $("#targets-card");
  if (!card) return;
  const recent = Date.now() - 30 * 86400e3;
  const list = targetsOf().filter((t) => !tgtDone(t) || (t.hit_at && new Date(t.hit_at).getTime() > recent) || tgtReviewDue(t));
  const dueRev = list.filter(tgtReviewDue).length;
  card.classList.remove("hidden");
  const add = `<form id="tg-any" class="tg-any"><input id="tg-any-sym" placeholder="Ativo (ex.: BTC, SOL)" autocomplete="off" spellcheck="false" maxlength="15" /><button class="btn small" type="submit">+ Nova meta</button></form>`;
  if (!list.length) {
    $("#targets-sum").textContent = hasNotify() ? "" : "avisos desligados (Cadastros)";
    $("#targets-list").innerHTML = `<p class="muted small">Nenhuma meta ainda. Crie pela aba <b>Metas</b> de qualquer ativo ou digite um ativo aqui (vale também para moedas que você ainda não tem, para metas de compra).</p>${add}`;
    return;
  }
  // as ativas mais perto de bater primeiro
  const near = (t) => {
    if (t.trigger === "rsi") { const v = rsiMem.get(`${t.symbol}|${t.rsi_tf}`)?.v; return v != null ? Math.abs(v - Number(t.rsi_level)) / 100 : 9; }
    const p = curPx(t.symbol); return p ? Math.abs(Number(t.price_usd) / p - 1) : 9;
  };
  list.sort((a, b) => tgtDone(a) - tgtDone(b) || near(a) - near(b));
  const act = list.filter((t) => !tgtDone(t)).length;
  $("#targets-sum").textContent = `${act} ativa(s)${dueRev ? ` · ${dueRev} para revisar` : ""}${hasNotify() ? "" : " · avisos desligados (Cadastros)"}`;
  $("#targets-list").innerHTML = `<div class="tgt-list">${list.map((t) => tgtRow(t, true)).join("")}</div>${add}`;
}
// com o app aberto: avisa na hora (o servidor manda o celular/e-mail na próxima conferência)
function checkTargetsLive() {
  if (!S.targets?.length) return;
  S.tgtToasted ||= new Set();
  let any = false;
  for (const t of S.targets) {
    if (tgtDone(t) || t.trigger === "rsi" || S.tgtToasted.has(t.id)) continue;
    const p = S.live[t.symbol]?.p;
    if (!p) continue;
    const hit = t.direction === "up" ? p >= Number(t.price_usd) : p <= Number(t.price_usd);
    if (!hit) continue;
    S.tgtToasted.add(t.id);
    any = true;
    const buy = t.kind === "buy";
    toast(`${buy ? "🛒" : "🎯"} <b>${esc(t.symbol)}</b> ${t.direction === "up" ? "chegou a" : "caiu para"} ${price(Number(t.price_usd), "USD")}${buy ? (t.buy_usd ? ` — sua meta: comprar ${money(Number(t.buy_usd), "USD")}` : " — meta de compra") : t.sell_pct ? ` — sua meta: vender ${Number(t.sell_pct).toLocaleString("pt-BR")}%` : ""}`, "info", 0);
  }
  if (any) renderTargetsCard();
}
// Cadastros → canais de aviso
function renderNotifyBox() {
  const box = $("#notify-box");
  if (!box) return;
  const pf = S.prefs || {};
  box.innerHTML = `
    <div class="nt-grid">
      <div class="nt-ch">
        <h3>📱 Celular (app ntfy, grátis)</h3>
        ${pf.ntfy_topic ? `
          <p class="small">Canal ativo: <code class="cp" id="nt-topic">${esc(pf.ntfy_topic)}</code> <button type="button" class="btn small" id="nt-copy">Copiar</button></p>
          <ol class="small muted">
            <li>Instale o app <b>ntfy</b> (App Store ou Google Play).</li>
            <li>Toque em <b>+</b> e cole o nome do canal acima (servidor padrão, ntfy.sh).</li>
            <li>Permita notificações e toque em <b>Enviar aviso de teste</b> aqui embaixo.</li>
          </ol>
          <p class="hint">O nome do canal funciona como senha: quem souber o nome recebe os avisos (só ativo e preço, nunca saldo). Não compartilhe.</p>
          <div class="row-btns"><button type="button" class="btn small" id="nt-new">Gerar outro canal</button><button type="button" class="btn small ghost" id="nt-off">Desligar celular</button></div>`
        : `<p class="small muted">Receba uma notificação no celular quando um ativo chegar na meta, mesmo com o app fechado.</p>
           <button type="button" class="btn primary small" id="nt-new">Ativar avisos no celular</button>`}
      </div>
      <div class="nt-ch">
        <h3>✉️ E-mail</h3>
        <form id="nt-mail-form" class="form compact">
          <label>Endereço<input id="nt-mail" type="email" placeholder="voce@email.com" value="${esc(pf.notify_email || "")}" /></label>
          <div class="row-btns"><button class="btn small" type="submit">${pf.notify_email ? "Salvar" : "Ativar e-mail"}</button>${pf.notify_email ? '<button type="button" class="btn small ghost" id="nt-mail-off">Desligar e-mail</button>' : ""}</div>
        </form>
        <details class="hint"><summary>Primeira vez: ligar o envio de e-mail (5 minutos)</summary>
          <ol>
            <li>Crie uma conta grátis em <a href="https://resend.com/signup" target="_blank" rel="noopener">resend.com</a> <b>com o mesmo e-mail que vai receber os avisos</b> (sem domínio próprio, o Resend só entrega para o e-mail da conta).</li>
            <li>No Resend: <b>API Keys → Create API Key</b> (permissão “Sending access”) e copie a chave (começa com <code>re_</code>).</li>
            <li>No Supabase: <a href="https://supabase.com/dashboard/project/agfetzppqisffbfkdfaw/functions/secrets" target="_blank" rel="noopener">Edge Functions → Secrets</a> → <b>Add new secret</b>, nome <code>RESEND_API_KEY</code>, cole a chave e salve.</li>
            <li>Volte aqui e clique em <b>Enviar aviso de teste</b>. Confira também o spam no primeiro e-mail.</li>
          </ol>
        </details>
      </div>
    </div>
    <div class="row-btns"><button type="button" class="btn" id="nt-test" ${hasNotify() ? "" : "disabled"}>Enviar aviso de teste</button></div>`;
  if (!$("#nt-mail").value && S.user?.email) $("#nt-mail").placeholder = S.user.email;
}
async function savePrefs(patch) {
  const { error } = await sb.from("user_prefs").upsert({ user_id: S.user.id, ...patch, updated_at: new Date().toISOString() });
  if (error) { toast(`✗ Não consegui salvar: ${esc(error.message)}`, "err", 12000); return false; }
  S.prefs = { ...(S.prefs || {}), ...patch };
  renderNotifyBox();
  renderTargetsCard();
  return true;
}
function newTopic() {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return "carteira-" + [...a].map((b) => "abcdefghijkmnpqrstuvwxyz23456789"[b % 32]).join("");
}

// ------------------------------------------------------------------ app instalável (PWA)
if ("serviceWorker" in navigator && location.protocol === "https:") {
  addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch((e) => console.warn("service worker", e)));
}

// ------------------------------------------------------------------ tema claro / escuro
const theme = () => (document.documentElement.dataset.theme === "light" ? "light" : "dark");
const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
function rgba(hex, a) {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
const chartOpts = () => ({
  layout: { background: { color: "transparent" }, textColor: cssVar("--muted"), fontFamily: "Inter" },
  grid: { vertLines: { visible: false }, horzLines: { color: cssVar("--grid") } },
});
const areaOpts = (c) => ({ lineColor: c, topColor: rgba(c, theme() === "light" ? 0.22 : 0.32), bottomColor: rgba(c, 0) });
const SUN = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
const MOON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
let lastAdv = null; // último gráfico do TradingView aberto no detalhe
function advChart(tv, interval) {
  lastAdv = { tv, interval };
  tvWidget($("#d-chart"), "advanced-chart", {
    autosize: true, symbol: tv, interval, timezone: "America/Sao_Paulo", theme: theme(), style: "1",
    locale: "br", allow_symbol_change: true, hide_side_toolbar: false, calendar: false, support_host: "https://www.tradingview.com",
    backgroundColor: cssVar("--panel"), gridColor: cssVar("--grid"), studies: ["STD;RSI"],
  }, () => fallbackChart(tv, interval));
}
// gráfico próprio (velas da Binance) quando o TradingView não carrega
let fbChart = null;
async function fallbackChart(tv, interval) {
  const el = $("#d-chart");
  const m = /^BINANCE:([A-Z0-9]+?)(USDT|FDUSD|USDC)$/.exec(tv || "");
  const link = `<a href="https://br.tradingview.com/chart/?symbol=${encodeURIComponent(tv)}" target="_blank" rel="noopener">abrir no TradingView ↗</a>`;
  if (!m) {
    el.innerHTML = `<div class="tv-fail">O gráfico do TradingView não carregou nesta conexão. Tente recarregar a página ou ${link}.</div>`;
    return;
  }
  const tf = { 15: "15m", 60: "1h", 240: "4h", D: "1d", W: "1w", M: "1M" }[interval] || "1d";
  el.innerHTML = `<div class="tv-fail small">O TradingView não carregou nesta conexão; mostrando o gráfico do próprio app (Binance, ${esc(RSI_LABEL[tf] || tf)}) · ${link}</div><div class="fb-chart"></div>`;
  try {
    const r = await fetch(`${KLINES}?symbol=${m[1]}${m[2]}&interval=${tf}&limit=500`);
    const k = await r.json();
    const box = el.querySelector(".fb-chart");
    if (!box) return;
    if (fbChart) { try { fbChart.remove(); } catch { /* */ } }
    fbChart = LightweightCharts.createChart(box, { ...chartOpts(), autoSize: true, timeScale: { timeVisible: tf !== "1d" && tf !== "1w" && tf !== "1M" }, rightPriceScale: { borderVisible: false } });
    const s = fbChart.addCandlestickSeries({ upColor: cssVar("--green"), downColor: cssVar("--red"), wickUpColor: cssVar("--green"), wickDownColor: cssVar("--red"), borderVisible: false });
    s.setData(k.map((x) => ({ time: Math.floor(x[0] / 1000), open: +x[1], high: +x[2], low: +x[3], close: +x[4] })));
    fbChart.timeScale().fitContent();
  } catch {
    el.querySelector(".fb-chart").innerHTML = `<p class="muted">Não consegui carregar as velas da Binance agora.</p>`;
  }
}
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  store("theme", t);
  $("#theme").innerHTML = t === "light" ? MOON : SUN;
  $("#theme").title = t === "light" ? "Tema escuro" : "Tema claro";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", cssVar("--bg"));
  if (chart) { chart.applyOptions(chartOpts()); series.applyOptions(areaOpts(cssVar("--chart"))); }
  if (evoChart) evoChart.applyOptions(chartOpts());
  if (futChart) renderFutures();
  if (!S.user) return;
  renderTape();
  renderWatchlist();
  renderPie();
  if (lastAdv && !$("#modal").classList.contains("hidden") && $("#d-chart").innerHTML) advChart(lastAdv.tv, lastAdv.interval);
}

// ------------------------------------------------------------------ evolução reconstruída pelas movimentações
// Parte do saldo de hoje e "desfaz" cada movimentação, do presente para o passado,
// valorizando o saldo de cada dia pelo fechamento diário da Binance (US$) e do USDT/BRL.
const DAY = 86400e3;
const KLINES = "https://data-api.binance.vision/api/v3/klines";
const kCache = new Map();
function kLoad(pair) {
  if (kCache.has(pair)) return kCache.get(pair);
  try { return JSON.parse(localStorage.getItem("carteira.k." + pair) || "null"); } catch { return null; }
}
function kSave(pair, v) {
  kCache.set(pair, v);
  try { localStorage.setItem("carteira.k." + pair, JSON.stringify(v)); } catch { /* armazenamento cheio: fica só na memória */ }
}
async function dailyCloses(pair, from) {
  const today = Math.floor(Date.now() / DAY) * DAY;
  let k = kLoad(pair);
  if (k?.none) { if (Date.now() - k.at < 7 * DAY) return null; k = null; }
  if (k && k.from > from) k = null; // precisa de mais passado
  if (k && typeof k.r !== "string") k = null; // cache antigo sem a marca de dia real: baixa de novo
  if (k && k.at > Date.now() - 6 * 3600e3 && k.d0 + (k.c.length - 1) * DAY >= today - DAY) return k;
  if (!k) k = { from, d0: null, c: [], r: "" };
  const real = k.r.split(""); // "1" = fechamento real daquele dia; "0" = dia sem dado, preenchido só para o gráfico
  let start = k.d0 != null ? k.d0 + Math.max(0, k.c.length - 2) * DAY : from;
  for (let guard = 0; guard < 10 && start <= today; guard++) {
    const r = await fetch(`${KLINES}?symbol=${pair}&interval=1d&startTime=${start}&limit=1000`);
    if (r.status === 400) break; // par não existe
    if (!r.ok) throw new Error(`Binance ${r.status}`);
    const rows = await r.json();
    if (!rows.length) break;
    for (const x of rows) {
      if (k.d0 == null) k.d0 = x[0];
      const i = Math.round((x[0] - k.d0) / DAY);
      k.c[i] = Number(Number(x[4]).toPrecision(6));
      real[i] = "1";
    }
    start = rows[rows.length - 1][0] + DAY;
    if (rows.length < 1000) break;
  }
  if (k.d0 == null) { kSave(pair, { none: 1, at: Date.now() }); return null; }
  for (let i = 0; i < k.c.length; i++) if (real[i] !== "1") real[i] = "0";
  for (let i = 1; i < k.c.length; i++) if (k.c[i] == null) k.c[i] = k.c[i - 1];
  k.r = real.join("");
  k.at = Date.now();
  kSave(pair, k);
  return k;
}
const closeAt = (k, day) => {
  if (!k) return null;
  const i = Math.round((day - k.d0) / DAY);
  if (i < 0) return null;
  return k.c[Math.min(i, k.c.length - 1)];
};
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const x = items[i++]; await fn(x); } }));
}
let histBusy = false;
async function computeHistory() {
  if (histBusy) return;
  histBusy = true;
  try {
    const note = $("#chart-note");
    const valid = (x) => /^[A-Z0-9]{2,10}$/.test(x) && !isSpamSym(x) && !S.settings[x]?.hidden;
    const okSyms = new Set(S.holdings.filter((h) => !holdingFlag(h)).map((h) => h.symbol));
    const flaggedSyms = new Set(S.holdings.filter((h) => holdingFlag(h) && !okSyms.has(h.symbol)).map((h) => h.symbol));
    // saldo de hoje por "gaveta" (carteira + rede + ativo; a Binance conta como uma gaveta só)
    const bucket = (net, wid, sym) => (String(net).startsWith("binance") ? `binance||${sym}` : `${wid}|${net}|${sym}`);
    const symOf = (k) => k.slice(k.lastIndexOf("|") + 1);
    // moeda nativa em redes onde não vemos as "transferências internas" (ETH devolvido por um contrato,
    // BNB recebido numa troca na PancakeSwap…): para essas, conta do passado para o presente, sem deixar ficar negativo
    const NATIVE = { "bnb-mainnet": "BNB", "arb-mainnet": "ETH", "opt-mainnet": "ETH", "base-mainnet": "ETH", "avax-mainnet": "AVAX", "linea-mainnet": "ETH", "zksync-mainnet": "ETH", "scroll-mainnet": "ETH" };
    const isFwd = (net, sym) => NATIVE[net] === sym;
    const bal = new Map(), fwdNow = new Map();
    for (const h of S.holdings) {
      if (holdingFlag(h) || !valid(h.symbol)) continue;
      const k = bucket(h.network, h.wallet_id, h.symbol);
      const m = isFwd(h.network, h.symbol) ? fwdNow : bal;
      m.set(k, (m.get(k) || 0) + Number(h.amount));
    }
    // movimentações (sem duplicar depósitos/saques da Binance que vieram pela API e pelo extrato)
    const seen = new Set(), list = [];
    for (const t of S.txs) {
      const sym = (t.symbol || "").toUpperCase();
      if (!t.ts || !["in", "out", "buy", "sell"].includes(t.direction) || !valid(sym) || flaggedSyms.has(sym)) continue;
      if (t.network === "binance" && (t.direction === "in" || t.direction === "out")) {
        const key = `${sym}|${t.direction}|${Number(t.amount).toPrecision(6)}|${Math.round(new Date(t.ts).getTime() / 3600e3)}`;
        if (seen.has(key)) continue;
        seen.add(key);
      }
      list.push({ ...t, sym, q: (t.quote_asset || "").toUpperCase(), ms: new Date(t.ts).getTime() });
    }
    // antes da primeira movimentação registrada de uma gaveta, ela estava vazia
    // (evita contar em dobro moeda que chegou por ponte/contrato sem registro de entrada)
    const firstOf = new Map();
    const touch = (k, ms) => firstOf.set(k, Math.min(firstOf.get(k) ?? Infinity, ms));
    for (const t of list) {
      touch(bucket(t.network, t.wallet_id, t.sym), t.ms);
      if (t.q) touch(bucket(t.network, t.wallet_id, t.q), t.ms);
    }
    const opsB3 = S.ops.filter((o) => o.op_date);
    const firstMs = Math.min(...list.map((t) => t.ms), ...opsB3.map((o) => new Date(o.op_date + "T12:00:00Z").getTime()), Date.now());
    const first = Math.floor(firstMs / DAY) * DAY;
    const today = Math.floor(Date.now() / DAY) * DAY;
    if (today - first < 3 * DAY) return;
    note.classList.remove("hidden");
    note.textContent = "Reconstruindo a evolução com as cotações de cada dia…";
    const syms = new Set([...[...bal.keys()].map(symOf), ...list.map((t) => t.sym), ...list.map((t) => t.q).filter((q) => q && valid(q))]);
    const K = {};
    const usdt = await dailyCloses("USDTBRL", first);
    const toFetch = [...syms].filter((x) => !STABLE.has(x) && x !== "BRL");
    await pool(toFetch, 4, async (x) => { K[x] = await dailyCloses(x + "USDT", first).catch(() => null); });
    const pxUsd = (x, day) => (STABLE.has(x) ? 1 : x === "BRL" ? (closeAt(usdt, day) ? 1 / closeAt(usdt, day) : null) : closeAt(K[x], day));
    // B3: fechamentos diários desde a primeira compra
    const b3 = S.manual.filter((a) => a.kind === "b3");
    const B = {};
    await pool(b3, 2, async (a) => {
      const ops = opsOf(a.id);
      if (!ops.length) return;
      const { data } = await sb.functions.invoke("quotes", { body: { history: a.symbol, from: ops[0].op_date }, region: REGION }).catch(() => ({}));
      const m = new Map();
      for (const p of data?.pontos || []) m.set(Math.floor((p.t * 1000) / DAY) * DAY, p.c);
      B[a.id] = { m, ops };
    });
    // percorre do presente para o passado
    list.sort((a, b) => b.ms - a.ms);
    const add = (t, x, v) => { if (!syms.has(x) || isFwd(t.network, x)) return; const k = bucket(t.network, t.wallet_id, x); bal.set(k, (bal.get(k) || 0) + v); };
    let idx = 0;
    const pts = [];
    const yearEnd = new Map();
    const lastB3 = {};
    const days = [];
    for (let d = first; d <= today; d += DAY) days.push(d);
    const b3Brl = new Map(); // valor da B3 por dia (calculado para frente)
    for (const [id, b] of Object.entries(B)) {
      let qtyNow = 0, oi = 0, px = null;
      for (const d of days) {
        while (oi < b.ops.length && new Date(b.ops[oi].op_date + "T00:00:00Z").getTime() < d + DAY) {
          const o = b.ops[oi++];
          qtyNow += (o.kind === "buy" ? 1 : -1) * Number(o.quantity);
          px ??= Number(o.price);
        }
        if (b.m.has(d)) px = b.m.get(d);
        if (qtyNow > 0 && px) b3Brl.set(d, (b3Brl.get(d) || 0) + qtyNow * px);
      }
      lastB3[id] = px;
    }
    // séries "para frente" das moedas nativas sem transferências internas
    const fwd = new Map();
    const fwdTx = new Map();
    for (const t of list) if ((t.direction === "in" || t.direction === "out") && isFwd(t.network, t.sym)) {
      const k = bucket(t.network, t.wallet_id, t.sym);
      (fwdTx.get(k) || fwdTx.set(k, []).get(k)).push(t);
    }
    for (const k of new Set([...fwdTx.keys(), ...fwdNow.keys()])) {
      const txs = (fwdTx.get(k) || []).slice().sort((a, b) => a.ms - b.ms);
      const arr = new Float64Array(days.length);
      let q = 0, ti = 0;
      for (let di = 0; di < days.length; di++) {
        while (ti < txs.length && txs[ti].ms < days[di] + DAY) {
          const t = txs[ti++];
          q = Math.max(0, q + (t.direction === "in" ? 1 : -1) * Number(t.amount || 0));
        }
        arr[di] = q;
      }
      // acerta com o saldo real de hoje a partir da última movimentação
      const delta = (fwdNow.get(k) || 0) - q;
      const lastDay = txs.length ? Math.floor(txs[txs.length - 1].ms / DAY) * DAY : days[0];
      for (let di = 0; di < days.length; di++) if (days[di] >= lastDay) arr[di] = Math.max(0, arr[di] + delta);
      fwd.set(k, arr);
    }
    const rf = manualRows().filter((a) => a.kind !== "b3");
    for (let di = days.length - 1; di >= 0; di--) {
      const d = days[di];
      while (idx < list.length && list[idx].ms >= d + DAY) {
        const t = list[idx++];
        const a = Number(t.amount) || 0, qa = Number(t.quote_amount) || 0;
        if (t.direction === "in") add(t, t.sym, -a);
        else if (t.direction === "out") add(t, t.sym, a);
        else if (t.direction === "buy") { add(t, t.sym, -a); if (t.q) add(t, t.q, qa); }
        else if (t.direction === "sell") { add(t, t.sym, a); if (t.q) add(t, t.q, -qa); }
      }
      let usd = 0;
      for (const [k, q] of bal) {
        if (!(q > 0)) continue;
        if (firstOf.has(k) && d + DAY <= firstOf.get(k)) continue;
        const p = pxUsd(symOf(k), d);
        if (p) usd += q * p;
      }
      for (const [k, arr] of fwd) {
        const q = arr[di];
        if (!(q > 0)) continue;
        const p = pxUsd(symOf(k), d);
        if (p) usd += q * p;
      }
      const fx = closeAt(usdt, d) || rate();
      let brl = usd * fx;
      const extra = (b3Brl.get(d) || 0) + rf.reduce((s2, a) => {
        const start = a.start_date || opsOf(a.id)[0]?.op_date;
        return start && new Date(start + "T00:00:00Z").getTime() <= d ? s2 + (a.costBrl ?? a.valueBrl ?? 0) : s2;
      }, 0);
      brl += extra;
      usd += fx ? extra / fx : 0;
      pts.push({ time: d / 1000, usd, brl });
      // quantidade de cada ativo em cada lugar no fim do ano (e hoje), para a aba Imposto de Renda
      const dd = new Date(d);
      if (di === days.length - 1 || (dd.getUTCMonth() === 11 && dd.getUTCDate() === 31)) {
        const yr = di === days.length - 1 ? dd.getUTCFullYear() : dd.getUTCFullYear();
        const snapRows = [];
        for (const [k, q] of bal) if (q > 1e-9 && !(firstOf.has(k) && d + DAY <= firstOf.get(k))) snapRows.push({ k, sym: symOf(k), qty: q });
        for (const [k, arr] of fwd) if (arr[di] > 1e-9) snapRows.push({ k, sym: symOf(k), qty: arr[di] });
        if (!yearEnd.has(yr)) yearEnd.set(yr, snapRows);
      }
    }
    pts.reverse();
    // descarta o começo em que ainda não havia nada
    while (pts.length > 2 && pts[0].brl < 1) pts.shift();
    S.hist = pts;
    S.yearEnd = yearEnd;
    if (!$("#tab-ir").classList.contains("hidden")) renderIR();
    const nowVal = Object.fromEntries(cryptoRows().map((r) => [r.sym, r.value || 0]));
    const semPreco = toFetch.filter((x) => !K[x] && nowVal[x] > 1);
    if (window.__S) window.__hist = { bal, firstOf, K };
    const binMoves = list.some((t) => t.network === "binance" && (t.direction === "in" || t.direction === "out") && t.ms < Date.now() - 100 * DAY);
    note.textContent = `Reconstruído desde ${new Date(pts[0].time * 1000).toLocaleDateString("pt-BR")} com ${list.length} movimentações e o fechamento de cada dia (Binance para cripto, Yahoo para a B3).`
      + (semPreco.length ? ` Sem cotação histórica na Binance (ficam fora do passado): ${semPreco.join(", ")}.` : "")
      + (binMoves ? "" : " ⚠️ Ainda faltam os depósitos e saques antigos da Binance: até você importar o extrato (Cadastros → Binance → Importar extrato), alguns períodos aparecem maiores ou menores do que foram de verdade.");
    renderChart();
  } finally {
    histBusy = false;
  }
}

// ------------------------------------------------------------------ cor do gráfico
const SWATCHES = ["#f5a524", "#3987e5", "#16c784", "#9085e9", "#e5578f", "#14b8a6", "#ef4444", "#8e8e99"];
function contrastText(hex) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.35 ? "#14110a" : "#ffffff";
}
function applyColors() {
  const root = document.documentElement.style;
  const c = store("chartColor");
  const all = store("colorAll") === "1";
  for (const v of ["--chart", "--accent", "--accent-2", "--link", "--on-accent"]) root.removeProperty(v);
  if (c) {
    root.setProperty("--chart", c);
    if (all) {
      root.setProperty("--accent", c);
      root.setProperty("--accent-2", c);
      root.setProperty("--link", c);
      root.setProperty("--on-accent", contrastText(c));
    }
  }
  const cur = cssVar("--chart");
  $("#color-btn .dot").style.background = cur;
  $("#color-input").value = /^#[0-9a-f]{6}$/i.test(cur) ? cur : "#f5a524";
  $("#color-all").checked = all;
  $("#swatches").innerHTML = SWATCHES.map((x) => `<button type="button" class="sw ${x.toLowerCase() === cur.toLowerCase() ? "on" : ""}" data-c="${x}" style="background:${x}" title="${x}"></button>`).join("");
  if (series) series.applyOptions(areaOpts(cur));
}
function setChartColor(c) {
  if (c) store("chartColor", c);
  else { try { localStorage.removeItem("carteira.chartColor"); } catch { /* */ } }
  applyColors();
}

// ------------------------------------------------------------------ exportar a pizza (só porcentagens)
function roundRect(x, X, Y, W, H, R) {
  x.beginPath();
  x.moveTo(X + R, Y); x.arcTo(X + W, Y, X + W, Y + H, R); x.arcTo(X + W, Y + H, X, Y + H, R); x.arcTo(X, Y + H, X, Y, R); x.arcTo(X, Y, X + W, Y, R);
  x.closePath();
}
async function pieImage(mode, th) {
  const saved = S.pieMode;
  S.pieMode = mode;
  const data = pieData();
  S.pieMode = saved;
  const total = data.reduce((s2, d) => s2 + d.brl, 0);
  const C = th === "light"
    ? { bg: "#f4f5f7", card: "#ffffff", line: "#e4e6eb", text: "#16171b", muted: "#6a6f7c" }
    : { bg: "#0b0b0d", card: "#151518", line: "#26262c", text: "#f3f3f5", muted: "#8e8e99" };
  await document.fonts?.ready;
  const W = 1080, rows = data.length;
  // "Outros": no máximo 2 linhas de nomes
  const otherD = data.find((d) => d.other);
  const oLines = [];
  if (otherD) {
    const m = document.createElement("canvas").getContext("2d");
    m.font = "400 24px Inter, sans-serif";
    const names = otherD.other;
    let line = "Outros: ", used = 0;
    for (const n of names) {
      const piece = n + ", ";
      if (m.measureText(line + piece).width > W - 260) {
        oLines.push(line);
        line = "";
        if (oLines.length === 2) break;
      }
      line += piece;
      used++;
    }
    if (oLines.length < 2 && line) oLines.push(line);
    const rest = names.length - used;
    oLines[oLines.length - 1] = oLines[oLines.length - 1].replace(/, $/, "") + (rest > 0 ? ` e mais ${rest}` : "");
  }
  const legendH = rows * 64 + oLines.length * 32 + (oLines.length ? 20 : 0);
  const H = 160 + 640 + legendH + 130;
  const cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  const x = cv.getContext("2d");
  x.fillStyle = C.bg; x.fillRect(0, 0, W, H);
  x.fillStyle = C.card; roundRect(x, 40, 40, W - 80, H - 80, 36); x.fill();
  x.strokeStyle = C.line; x.lineWidth = 2; x.stroke();
  x.fillStyle = C.text; x.font = "700 52px Inter, sans-serif"; x.textBaseline = "alphabetic";
  x.fillText("Composição da carteira", 96, 140);
  x.fillStyle = C.muted; x.font = "400 30px Inter, sans-serif";
  x.fillText(`${new Date().toLocaleDateString("pt-BR", { day: "numeric", month: "long", year: "numeric" })} · ${mode === "ativo" ? "por ativo" : "por onde está"}`, 96, 190);
  // rosca
  const cx = W / 2, cy = 520, R = 260, r0 = 160;
  let a = -Math.PI / 2;
  for (const d of data) {
    const f = d.brl / total, a1 = a + f * Math.PI * 2;
    x.beginPath(); x.arc(cx, cy, R, a, a1); x.arc(cx, cy, r0, a1, a, true); x.closePath();
    x.fillStyle = d.color; x.fill();
    x.strokeStyle = C.card; x.lineWidth = 4; x.stroke();
    if (f >= 0.05) {
      const m = (a + a1) / 2, rr = (R + r0) / 2;
      x.fillStyle = "#ffffff"; x.font = "700 28px Inter, sans-serif"; x.textAlign = "center"; x.textBaseline = "middle";
      x.fillText(`${Math.round(f * 100)}%`, cx + rr * Math.cos(m), cy + rr * Math.sin(m));
    }
    a = a1;
  }
  x.textAlign = "center"; x.textBaseline = "middle";
  x.fillStyle = C.text; x.font = "700 56px Inter, sans-serif";
  x.fillText(String(mode === "ativo" ? data.reduce((n, d) => n + (d.other ? d.other.length : 1), 0) : data.length), cx, cy - 14);
  x.fillStyle = C.muted; x.font = "400 26px Inter, sans-serif";
  x.fillText(mode === "ativo" ? "ativos" : "lugares", cx, cy + 34);
  // legenda
  x.textAlign = "left"; x.textBaseline = "middle";
  let y = 860;
  for (const d of data) {
    x.fillStyle = d.color; roundRect(x, 110, y - 14, 28, 28, 7); x.fill();
    x.fillStyle = C.text; x.font = "600 32px Inter, sans-serif";
    x.fillText(d.name, 160, y);
    const pc = `${((d.brl / total) * 100).toFixed(1).replace(".", ",")}%`;
    x.textAlign = "right"; x.font = "500 32px 'JetBrains Mono', monospace"; x.fillText(pc, W - 110, y); x.textAlign = "left";
    // barrinha
    x.fillStyle = C.line; roundRect(x, 160, y + 24, W - 270, 8, 4); x.fill();
    x.fillStyle = d.color; roundRect(x, 160, y + 24, Math.max(8, (W - 270) * (d.brl / total)), 8, 4); x.fill();
    y += 64;
  }
  x.fillStyle = C.muted; x.font = "400 24px Inter, sans-serif";
  oLines.forEach((l, i) => x.fillText(l.replace(/, $/, ""), 110, y + 4 + i * 32));
  x.fillStyle = C.muted; x.font = "400 22px Inter, sans-serif"; x.textAlign = "center";
  x.fillText("Porcentagens do patrimônio · valores não exibidos", W / 2, H - 80);
  return cv;
}
let xMode = "ativo", xTheme = "dark", xBlob = null;
async function renderExport() {
  document.querySelectorAll("#x-mode button").forEach((b) => b.classList.toggle("active", b.dataset.m === xMode));
  document.querySelectorAll("#x-theme button").forEach((b) => b.classList.toggle("active", b.dataset.t === xTheme));
  const cv = await pieImage(xMode, xTheme);
  const url = cv.toDataURL("image/png");
  $("#x-img").src = url;
  $("#x-download").href = url;
  $("#x-download").download = `composicao-carteira-${new Date().toISOString().slice(0, 10)}.png`;
  xBlob = await new Promise((r) => cv.toBlob(r, "image/png"));
  const file = new File([xBlob], "composicao-carteira.png", { type: "image/png" });
  $("#x-share").classList.toggle("hidden", !(navigator.canShare && navigator.canShare({ files: [file] })));
  $("#x-copy").classList.toggle("hidden", !(navigator.clipboard && window.ClipboardItem));
}

// gráfico do patrimônio
let chart, series;
function renderChart() {
  const el = $("#chart");
  if (!window.LightweightCharts) return;
  if (!chart) {
    chart = LightweightCharts.createChart(el, {
      ...chartOpts(),
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false, timeVisible: true, minBarSpacing: 0.05 },
      localization: { locale: "pt-BR", priceFormatter: (v) => money(v) },
      autoSize: true,
    });
    series = chart.addAreaSeries({ ...areaOpts(cssVar("--chart")), lineWidth: 2 });
  }
  const since = S.range ? Date.now() - S.range * 86400e3 : 0;
  const pts = [];
  if (S.hist?.length) {
    const t = totals();
    for (const h of S.hist) if (h.time * 1000 >= since - 86400e3) pts.push({ time: h.time, value: S.ccy === "BRL" ? h.brl : h.usd });
    // último ponto = patrimônio de agora (preços ao vivo)
    const now = S.ccy === "BRL" ? t.totalBrl : t.totalUsd;
    if (now != null && pts.length) pts[pts.length - 1] = { time: pts[pts.length - 1].time, value: now };
    series.setData(pts);
    chart.timeScale().fitContent();
    $("#chart-empty").classList.add("hidden");
    return;
  }
  for (const s of S.snaps) {
    const t = new Date(s.taken_at).getTime();
    if (t < since) continue;
    const v = S.ccy === "BRL" ? Number(s.total_brl ?? s.total_usd * (s.usd_brl || 0)) : Number(s.total_usd);
    const time = Math.floor(t / 1000);
    if (pts.length && pts[pts.length - 1].time >= time) continue;
    pts.push({ time, value: v });
  }
  series.setData(pts);
  chart.timeScale().fitContent();
  $("#chart-empty").classList.toggle("hidden", pts.length > 1);
}

// TradingView: faixa de cotações
function tvSymbol(sym) {
  const st = S.settings[sym];
  if (st?.tv_symbol) return st.tv_symbol;
  if (sym === "USDT") return "BINANCE:USDTBRL";
  return `BINANCE:${sym}USDT`;
}
// lista do TradingView (exportada em .txt ou colada): "###Seção,BINANCE:BTCUSDT,BMFBOVESPA:PETR4"
function parseWatchlist(text) {
  const groups = [];
  let cur = { name: "Minha lista", symbols: [] };
  for (const tok of (text || "").split(/[,\n\r;]+/).map((x) => x.trim()).filter(Boolean)) {
    if (tok.startsWith("###")) {
      if (cur.symbols.length) groups.push(cur);
      cur = { name: tok.replace(/^#+/, "").trim() || "Lista", symbols: [] };
    } else if (/^[A-Z0-9_.!]+:[A-Z0-9_.!/-]+$/i.test(tok)) {
      cur.symbols.push(tok.toUpperCase());
    }
  }
  if (cur.symbols.length) groups.push(cur);
  return groups;
}
function renderWatchlist() {
  const groups = parseWatchlist(S.prefs.tv_watchlist);
  const n = groups.reduce((s, g) => s + g.symbols.length, 0);
  $("#tv-list").value = S.prefs.tv_watchlist || "";
  $("#tv-count").textContent = n ? `${n} símbolo(s) em ${groups.length} seção(ões)` : "Nenhuma lista salva.";
  $("#watch-card").classList.toggle("hidden", !n);
  if (!n) return;
  const height = Math.min(900, 80 + groups.length * 36 + n * 40);
  $("#tv-watch").style.height = height + "px";
  tvWidget($("#tv-watch"), "market-quotes", {
    width: "100%", height, isTransparent: true, colorTheme: theme(), locale: "br", showSymbolLogo: true,
    symbolsGroups: groups.map((g) => ({ name: g.name, symbols: g.symbols.map((x) => ({ name: x, displayName: x.split(":")[1] })) })),
  }, () => { $("#tv-watch").innerHTML = '<div class="tv-fail">A lista do TradingView não carregou nesta conexão. Tente recarregar a página mais tarde.</div>'; });
}
function renderTape() {
  const watch = parseWatchlist(S.prefs.tv_watchlist).flatMap((g) => g.symbols).map((x) => ({ proName: x, title: x.split(":")[1] }));
  const top = cryptoRows().filter((r) => r.value && !STABLE.has(r.sym)).slice(0, 8).map((r) => ({ proName: tvSymbol(r.sym), title: r.sym }));
  const b3 = S.manual.filter((a) => a.kind === "b3").map((a) => ({ proName: a.tv_symbol || `BMFBOVESPA:${a.symbol.toUpperCase()}`, title: a.symbol.toUpperCase() }));
  let symbols = [...top, { proName: "BMFBOVESPA:IBOV", title: "Ibovespa" }, ...b3, { proName: "FX_IDC:USDBRL", title: "USD/BRL" }, ...watch];
  if (!top.length && !watch.length) symbols.unshift({ proName: "BINANCE:BTCUSDT", title: "BTC" }, { proName: "BINANCE:ETHUSDT", title: "ETH" });
  const seen = new Set();
  symbols = symbols.filter((x) => !seen.has(x.proName) && seen.add(x.proName)).slice(0, 40);
  // fita própria (dá para arrastar com o mouse ou o dedo); o widget do TradingView não permite arrastar
  renderNativeTape();
}
// fita de cotações própria (preços ao vivo da Binance + B3/Ibovespa/dólar do app), sem depender do TradingView
function tapeItems() {
  const items = cryptoRows().filter((r) => r.value && !STABLE.has(r.sym) && !["BRL", "EUR", "USD"].includes(r.sym)).slice(0, 12)
    .map((r) => ({ k: "c:" + r.sym, label: r.sym, icon: icon(r.sym, "crypto"), get: () => ({ p: livePrice(r.sym, r.price), ch: change24(r.sym), ccy: "USD" }) }));
  items.push({ k: "ibov", label: "Ibovespa", get: () => ({ p: S.ibov?.price, ch: S.ibov?.prev ? S.ibov.price / S.ibov.prev - 1 : null, ccy: "pts" }) });
  for (const a of S.manual.filter((m) => m.kind === "b3")) {
    const sym = a.symbol.toUpperCase();
    items.push({ k: "b:" + sym, label: sym, icon: icon(sym, "b3"), get: () => { const q = S.b3[sym]; return { p: q?.price, ch: q?.prev ? q.price / q.prev - 1 : null, ccy: "BRL" }; } });
  }
  items.push({ k: "usd", label: "USD/BRL", get: () => ({ p: S.fx.com, ch: S.fx.comPrev ? S.fx.com / S.fx.comPrev - 1 : null, ccy: "BRL" }) });
  return items;
}
function tapeVal(v) {
  if (v.p == null) return "—";
  if (v.ccy === "pts") return Math.round(v.p).toLocaleString("pt-BR");
  return price(v.p, v.ccy);
}
function renderNativeTape() {
  const el = $("#tv-tape");
  const items = tapeItems();
  S.tapeItems = items;
  const one = items.map((it) => `<span class="nt-item" data-tk="${esc(it.k)}">${it.icon || ""}<b>${esc(it.label)}</b> <span class="nt-p"></span> <span class="nt-ch"></span></span>`).join("");
  el.innerHTML = `<div class="nt-tape" title="Arraste para os lados para ver os outros ativos; toque num ativo para abrir"><div class="nt-track">${one}${one}</div></div>`;
  S.tapeNative = true;
  tapeMotion(el.querySelector(".nt-tape"), el.querySelector(".nt-track"));
  updateNativeTape();
}
// rolagem automática da fita + arrastar com mouse/dedo (com embalo ao soltar)
let tapeAnim = null;
function tapeMotion(box, track) {
  if (tapeAnim) cancelAnimationFrame(tapeAnim.raf);
  const st = (tapeAnim = { raf: 0, x: tapeAnim?.x || 0, v: 0, drag: null, hover: false, last: performance.now() });
  const SPEED = 40; // px por segundo
  const wrap = () => {
    const half = track.scrollWidth / 2;
    if (!half) return;
    while (st.x <= -half) st.x += half;
    while (st.x > 0) st.x -= half;
  };
  const tick = (now) => {
    const dt = Math.min(0.1, (now - st.last) / 1000);
    st.last = now;
    if (!st.drag) {
      if (Math.abs(st.v) > 5) { st.x += st.v * dt; st.v *= Math.pow(0.05, dt); } // embalo
      else if (!st.hover) st.x -= SPEED * dt;
    }
    wrap();
    track.style.transform = `translate3d(${st.x}px,0,0)`;
    st.raf = requestAnimationFrame(tick);
  };
  st.raf = requestAnimationFrame(tick);
  box.onpointerenter = (e) => { if (e.pointerType === "mouse") st.hover = true; };
  box.onpointerleave = () => { st.hover = false; };
  box.onpointerdown = (e) => {
    st.drag = { x0: e.clientX, y0: e.clientY, sx: st.x, moved: 0, t: performance.now(), lx: e.clientX, id: e.pointerId };
    st.v = 0;
  };
  box.onpointermove = (e) => {
    const d = st.drag;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x0;
    if (!d.cap && Math.abs(dx) > 6 && Math.abs(dx) > Math.abs(e.clientY - d.y0)) { d.cap = true; box.setPointerCapture(e.pointerId); box.classList.add("dragging"); }
    if (!d.cap) return;
    const now = performance.now();
    st.v = ((e.clientX - d.lx) / Math.max(1, now - d.t)) * 1000;
    d.t = now; d.lx = e.clientX;
    d.moved = Math.max(d.moved, Math.abs(dx));
    st.x = d.sx + dx;
  };
  const end = (e) => {
    const d = st.drag;
    if (!d || d.id !== e.pointerId) return;
    st.drag = null;
    box.classList.remove("dragging");
    if (!d.cap) { // foi um toque: abre o ativo
      st.v = 0;
      const it = e.target.closest?.("[data-tk]");
      const k = it?.dataset.tk || "";
      if (k.startsWith("c:")) openAsset(k.slice(2));
      else if (k.startsWith("b:")) openAsset(k.slice(2), true);
    }
  };
  box.onpointerup = end;
  box.onpointercancel = end;
}
function updateNativeTape() {
  if (!S.tapeNative || !S.tapeItems) return;
  for (const it of S.tapeItems) {
    const v = it.get();
    for (const node of document.querySelectorAll(`#tv-tape [data-tk="${CSS.escape(it.k)}"]`)) {
      node.querySelector(".nt-p").textContent = tapeVal(v);
      const c = node.querySelector(".nt-ch");
      c.textContent = v.ch == null ? "" : pct(v.ch);
      c.className = "nt-ch " + cls(v.ch);
    }
  }
}
// O TradingView entrega os widgets por s3.tradingview.com e www.tradingview-widget.com; em algumas
// conexões esses endereços ficam sem responder. Se o widget não carregar em 10 s, entra o plano B.
function tvWidget(el, name, cfg, onFail) {
  const token = (el._tvToken = (el._tvToken || 0) + 1);
  if (onFail) {
    const mark = () => { el._tvOk = token; };
    new MutationObserver((muts, obs) => {
      const f = el.querySelector("iframe");
      if (f) { obs.disconnect(); f.addEventListener("load", mark, { once: true }); }
    }).observe(el, { childList: true, subtree: true });
    setTimeout(() => { if (el._tvToken === token && el._tvOk !== token) onFail(); }, 10000);
  }
  el.innerHTML = "";
  const c = document.createElement("div");
  c.className = "tradingview-widget-container";
  c.style.height = "100%";
  const w = document.createElement("div");
  w.className = "tradingview-widget-container__widget";
  w.style.height = "100%";
  c.appendChild(w);
  const s = document.createElement("script");
  s.src = `https://s3.tradingview.com/external-embedding/embed-widget-${name}.js`;
  s.async = true;
  s.textContent = JSON.stringify(cfg);
  c.appendChild(s);
  el.appendChild(c);
}

// detalhe do ativo
function openAsset(sym, isB3 = false) {
  const tv = isB3 ? (S.manual.find((a) => a.symbol === sym)?.tv_symbol || `BMFBOVESPA:${sym.toUpperCase()}`) : tvSymbol(sym);
  S.detail = { kind: isB3 ? "b3" : "crypto", sym };
  const fl = !isB3 && (cryptoRows(true).find((x) => x.sym === sym)?.flag || null);
  $("#d-title").innerHTML = `${icon(sym, isB3 ? "b3" : "crypto", fl)}<span>${esc(sym)}</span>${!isB3 && CGM.map[sym]?.name ? `<span class="muted d-name">${esc(CGM.map[sym].name)}</span>` : ""}`;
  $("#d-info").innerHTML = "";
  $("#d-flag").innerHTML = "";
  $("#d-tv-link").href = `https://br.tradingview.com/chart/?symbol=${encodeURIComponent(tv)}`;
  $("#d-form").classList.toggle("hidden", isB3);
  if (!isB3) {
    const r = cryptoRows().find((x) => x.sym === sym) || cryptoRows(true).find((x) => x.sym === sym);
    const st = S.settings[sym] || {};
    $("#d-avg-usd").value = st.avg_cost_usd ?? "";
    $("#d-avg-brl").value = st.avg_cost_brl ?? "";
    $("#d-tv").value = st.tv_symbol ?? "";
    $("#d-hidden").checked = !!st.hidden;
    $("#d-form").dataset.sym = sym;
    const pBrl = r?.price != null && rate() ? r.price * rate() : null;
    $("#d-stats").innerHTML = [
      ["Preço (US$)", price(r?.price, "USD")],
      ["Preço (R$)", price(pBrl, "BRL")],
      ["24h", `<span class="${cls(r?.ch)}">${pct(r?.ch) || "—"}</span>`],
      ["7 dias", `<span class="${cls(changeP(sym, "7d"))}">${pct(changeP(sym, "7d")) || "—"}</span>`],
      ["30 dias", `<span class="${cls(changeP(sym, "30d"))}">${pct(changeP(sym, "30d")) || "—"}</span>`],
      ["Quantidade", qty(r?.amount)],
      ["Valor", `${money(r?.value, "USD")}<div class="small muted">${money(r?.value != null && rate() ? r.value * rate() : null, "BRL")}</div>`],
      ["Preço médio" + (r?.avgSrc === "binance" ? " (automático)" : r?.avgSrc === "manual" ? " (manual)" : ""), r?.costUsd && r?.amount ? `${r.avgSrc === "binance" && estimOf(sym) ? `<span class="badge warn" title="${esc(estimOf(sym))}">estimado</span> ` : ""}${price(r.costUsd / r.amount, "USD")}<div class="sub2">${price(r.costBrl != null ? r.costBrl / r.amount : null, "BRL")}${r.fxKnown ? "" : " (dólar de hoje)"}</div>` : '<span class="muted small">não informado</span>'],
      ["Resultado", r?.pnlUsd != null ? `<span class="${cls(r.pnlUsd)}">${money(r.pnlUsd, "USD")} <span class="small">(${r.costUsd ? pct(r.pnlUsd / r.costUsd) : "—"})${r.usdApprox ? " aprox." : ""}</span></span><div class="sub2 ${cls(r.pnlBrl)}">${money(r.pnlBrl, "BRL")} (${r.costBrl ? pct(r.pnlBrl / r.costBrl) : "—"})${r.fxEffect != null && Math.abs(r.fxEffect) >= 0.5 ? `<br><span class="muted">efeito do câmbio: ${sgnG(r.fxEffect, (v) => money(v, "BRL"))}</span>` : ""}</div>` : '<span class="muted small">—</span>'],
    ].map(([k, v]) => `<div class="stat"><div class="muted small">${k}</div><div class="v">${v}</div></div>`).join("");
    const cbx = S.cb[sym];
    const avgUsd = cbx && Number(cbx.qty) ? Number(cbx.cost_usd) / Number(cbx.qty) : null;
    const avgBrl = cbx && Number(cbx.qty) ? Number(cbx.cost_brl) / Number(cbx.qty) : null;
    $("#d-avg-usd").placeholder = avgUsd ? `Binance: ${avgUsd.toFixed(avgUsd < 1 ? 6 : 2)}` : "";
    $("#d-avg-brl").placeholder = avgBrl ? `Binance: ${avgBrl.toFixed(avgBrl < 1 ? 6 : 2)}` : "";
    $("#d-cb").innerHTML = cbx
      ? `<b>Preço médio pelo histórico da Binance:</b> ${price(avgUsd, "USD")} · ${price(avgBrl, "BRL")}<br><span class="muted small">${cbx.n_ops} operação(ões) de ${new Date(cbx.first_ts).toLocaleDateString("pt-BR")} a ${new Date(cbx.last_ts).toLocaleDateString("pt-BR")}; cobre ${qty(Number(cbx.qty))} unidade(s). Moedas que chegaram por depósito (vindas de outra carteira) não entram na conta. Se preencher os campos abaixo, o seu valor manual passa a valer.</span>`
      : '<span class="muted small">Sem histórico de compra deste ativo na Binance. Você pode informar o preço médio à mão.</span>';
    const contracts = (cryptoRows(true).find((x) => x.sym === sym) || r)?.parts?.filter((p) => p.contract) || [];
    const anyFlag = contracts.some((p) => holdingFlag(p));
    $("#d-flag").innerHTML = contracts.length
      ? `<div class="flagbox ${anyFlag ? "warn" : ""}">${anyFlag ? `<b>Token marcado como ${esc(holdingFlag(contracts[0]))}.</b> Ele não entra no total.` : "Token de contrato (não é a moeda nativa da rede)."}
          <span class="muted small">Contrato: <span class="cp">${esc(contracts[0].contract)}</span> (${esc(NET[contracts[0].network] || contracts[0].network)})</span>
          <div class="row-btns"><button type="button" class="btn small danger" data-flag="spam">Marcar como spam</button><button type="button" class="btn small" data-flag="ok">É legítimo, contar no total</button></div></div>`
      : "";
    $("#d-flag").dataset.sym = sym;
    $("#d-where").innerHTML = (r?.parts || [])
      .map((p) => `<div class="where"><span>${esc(p.source)} · <span class="muted">${esc(NET[p.network] || p.network)}</span></span><span>${qty(Number(p.amount))}</span></div>`)
      .join("") || '<p class="muted">—</p>';
  } else {
    const a = manualRows().find((x) => x.symbol === sym);
    $("#d-stats").innerHTML = [
      ["Preço", price(a?.px, "BRL")],
      ["Dia", `<span class="${cls(a?.ch)}">${pct(a?.ch) || "—"}</span>`],
      ["Quantidade", qty(Number(a?.quantity))],
      ["Valor", money(a?.valueBrl, "BRL")],
    ].map(([k, v]) => `<div class="stat"><div class="muted small">${k}</div><div class="v">${v}</div></div>`).join("");
    $("#d-where").innerHTML = `<p class="muted">${esc(a?.notes || "")}</p><a class="btn ghost" href="https://br.tradingview.com/chart/?symbol=${encodeURIComponent(tv)}" target="_blank" rel="noopener">Abrir no TradingView ↗</a>`;
  }
  advChart(tv, "240");
  $("#d-tabs").classList.toggle("hidden", isB3);
  $("#d-tabs").querySelector('[data-t="chart"]').classList.remove("hidden");
  $("#d-tabs").querySelector('[data-t="movs"]').classList.remove("hidden");
  $("#d-tabs").querySelector('[data-t="info"]').classList.toggle("hidden", isB3);
  $("#d-tabs").querySelector('[data-t="metas"]').classList.toggle("hidden", isB3);
  $("#d-tabs").querySelector('[data-t="evo"]').classList.add("hidden");
  if (!isB3) setTargetsTabLabel(sym);
  $("#d-evo").innerHTML = "";
  S.movSrcSym = null;
  if (!isB3) renderAssetMovs(sym);
  showDetailTab("chart");
  $("#modal").classList.remove("hidden");
}

// ------------------------------------------------------------------ aba Futuros
let futChart = null;
async function renderFutures() {
  const rows = (S.fut || []).map((r) => ({ ...r, ms: new Date(r.ts).getTime(), v: Number(r.amount) }));
  if (!rows.length) {
    $("#fut-total").textContent = "—";
    $("#fut-sub").textContent = "Importe o extrato da Binance (Cadastros → Binance → Importar extrato) para ver o desempenho em futuros.";
    $("#fut-stats").innerHTML = "";
    $("#fut-table").innerHTML = "";
    return;
  }
  // cotação do dólar em reais em cada dia (USDT/BRL da Binance)
  const first = Math.floor(rows[0].ms / DAY) * DAY;
  const fxK = await dailyCloses("USDTBRL", first).catch(() => null);
  const fxAt = (ms) => (fxK && closeAt(fxK, Math.floor(ms / DAY) * DAY)) || rate() || 5;
  const res = rows.filter((r) => r.kind !== "transfer");
  const sum = (k) => rows.filter((r) => r.kind === k).reduce((a, r) => a + r.v, 0);
  const sumBrl = (list) => list.reduce((a, r) => a + r.v * fxAt(r.ms), 0);
  const pnl = sum("pnl"), fees = sum("fee"), funding = sum("funding"), ins = sum("insurance"), other = sum("other");
  const total = pnl + fees + funding + ins + other;
  const totalBrlThen = sumBrl(res);
  const putIn = rows.filter((r) => r.kind === "transfer" && r.v > 0).reduce((a, r) => a + r.v, 0);
  const takenOut = Math.abs(rows.filter((r) => r.kind === "transfer" && r.v < 0).reduce((a, r) => a + r.v, 0));
  const pnlRows = rows.filter((r) => r.kind === "pnl");
  const wins = pnlRows.filter((r) => r.v > 0), losses = pnlRows.filter((r) => r.v < 0);
  const trades = new Set(rows.filter((r) => r.kind === "fee" && r.trade_id).map((r) => r.trade_id)).size;
  const liq = new Set(rows.filter((r) => r.kind === "insurance").map((r) => Math.floor(r.ms / 60000))).size;
  const best = pnlRows.reduce((m, r) => (r.v > (m?.v ?? -Infinity) ? r : m), null);
  const worst = pnlRows.reduce((m, r) => (r.v < (m?.v ?? Infinity) ? r : m), null);
  const fmtD = (ms) => new Date(ms).toLocaleDateString("pt-BR");
  const nowRate = rate();
  const both = (usd, brlThen) => `${money(usd, "USD")}<div class="sub2">${brlThen != null ? `${money(brlThen, "BRL")} na época · ` : ""}${money(nowRate ? usd * nowRate : null, "BRL")} hoje</div>`;

  $("#fut-total").innerHTML = `<span class="${cls(total)}">${money(total, "USD")}</span>`;
  $("#fut-sub").innerHTML = `${money(totalBrlThen, "BRL")} no câmbio de cada dia · ${money(nowRate ? total * nowRate : null, "BRL")} no câmbio de hoje · de ${fmtD(rows[0].ms)} a ${fmtD(rows[rows.length - 1].ms)}`;
  const stat = (k, v, extra = "") => `<div class="stat"><div class="muted small">${k}</div><div class="v">${v}</div>${extra}</div>`;
  $("#fut-stats").innerHTML = [
    stat("Colocado na conta de futuros", money(putIn, "USD"), `<div class="sub2">retirado de volta: ${money(takenOut, "USD")}</div>`),
    stat("Lucro/prejuízo das posições", `<span class="${cls(pnl)}">${money(pnl, "USD")}</span>`, `<div class="sub2">${wins.length} fechamentos no lucro (${money(wins.reduce((a, r) => a + r.v, 0), "USD")}) · ${losses.length} no prejuízo (${money(losses.reduce((a, r) => a + r.v, 0), "USD")})</div>`),
    stat("Taxas de negociação", `<span class="down">${money(fees, "USD")}</span>`, `<div class="sub2">${trades} execuções de ordem</div>`),
    stat("Funding (taxa de financiamento)", `<span class="${cls(funding)}">${money(funding, "USD")}</span>`),
    stat("Liquidações", `<span class="down">${money(ins, "USD")}</span>`, `<div class="sub2">taxa do fundo de seguro em ${liq} liquidação(ões)</div>`),
    stat("Acerto", pnlRows.length ? `${Math.round((wins.length / pnlRows.length) * 100)}%` : "—", `<div class="sub2">melhor: ${best ? money(best.v, "USD") + " em " + fmtD(best.ms) : "—"}<br>pior: ${worst ? money(worst.v, "USD") + " em " + fmtD(worst.ms) : "—"}</div>`),
  ].join("");

  // mês a mês
  const months = new Map();
  for (const r of rows) {
    const k = new Date(r.ms).toISOString().slice(0, 7);
    const m = months.get(k) || months.set(k, { pnl: 0, fee: 0, funding: 0, insurance: 0, other: 0, transfer: 0, brl: 0 }).get(k);
    m[r.kind] = (m[r.kind] || 0) + r.v;
    if (r.kind !== "transfer") m.brl += r.v * fxAt(r.ms);
  }
  let acc = 0;
  const lines = [...months].sort(([a], [b]) => a.localeCompare(b)).map(([k, m]) => {
    const resM = m.pnl + m.fee + m.funding + m.insurance + m.other;
    acc += resM;
    return `<tr><td>${k.split("-").reverse().join("/")}</td><td>${m.transfer ? money(m.transfer, "USD") : "—"}</td><td><span class="${cls(m.pnl)}">${money(m.pnl, "USD")}</span></td>
      <td class="hide-sm">${money(m.fee + m.funding, "USD")}</td><td class="hide-sm">${m.insurance ? `<span class="down">${money(m.insurance, "USD")}</span>` : "—"}</td>
      <td><b class="${cls(resM)}">${money(resM, "USD")}</b><div class="sub2">${money(m.brl, "BRL")}</div></td><td class="hide-sm"><span class="${cls(acc)}">${money(acc, "USD")}</span></td></tr>`;
  });
  $("#fut-table").innerHTML = `<tr><th>Mês</th><th>Depósitos (+) / retiradas (−)</th><th>Lucro/prejuízo</th><th class="hide-sm">Taxas + funding</th><th class="hide-sm">Liquidações</th><th>Resultado</th><th class="hide-sm">Acumulado</th></tr>` + lines.reverse().join("");
  $("#fut-note").textContent = "Valores em dólar (USDT/BUSD). O valor em reais usa o USDT/BRL do dia de cada lançamento. Fonte: extrato de transações da Binance (conta USD-M Futures).";

  // gráfico do acumulado
  if (!window.LightweightCharts) return;
  if (!futChart) {
    futChart = LightweightCharts.createChart($("#fut-chart"), {
      ...chartOpts(), autoSize: true,
      rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false, minBarSpacing: 0.05 },
      localization: { locale: "pt-BR", priceFormatter: (v) => money(v, "USD") },
    });
    futChart.series = futChart.addBaselineSeries({ baseValue: { type: "price", price: 0 }, lineWidth: 2 });
  }
  futChart.applyOptions(chartOpts());
  const g = cssVar("--green"), rd = cssVar("--red");
  futChart.series.applyOptions({ topLineColor: g, topFillColor1: rgba(g, 0.25), topFillColor2: rgba(g, 0.02), bottomLineColor: rd, bottomFillColor1: rgba(rd, 0.02), bottomFillColor2: rgba(rd, 0.25) });
  const byDay = new Map();
  let run = 0;
  for (const r of res) { run += r.v; byDay.set(Math.floor(r.ms / DAY) * DAY / 1000, run); }
  futChart.series.setData([...byDay].map(([time, value]) => ({ time, value })));
  futChart.timeScale().fitContent();
}

// ------------------------------------------------------------------ aba Imposto de Renda
const IR_LINKS = {
  pr: "https://www.gov.br/receitafederal/pt-br/centrais-de-conteudo/publicacoes/perguntas-e-respostas/dirpf",
  meu: "https://www.gov.br/receitafederal/pt-br/assuntos/meu-imposto-de-renda",
  faq: "https://www.gov.br/receitafederal/pt-br/acesso-a-informacao/perguntas-frequentes/imposto-de-renda/dirpf",
};
// stablecoins (inclui versões "pontes", ex.: ARBUSDCE = USDC.e da Arbitrum)
// mesma regra do servidor (regras.js)
const isStableLike = (sym) => isStab(sym);
const irCode = (sym) => (sym === "BTC" ? ["01", "Bitcoin (BTC)"] : isStableLike(sym) ? ["03", "Stablecoins"] : ["02", "Outras criptomoedas (altcoins)"]);
function irRegimes() {
  let r = {};
  try { r = JSON.parse(store("ir.regime") || "{}"); } catch { /* */ }
  // Binance: considerada corretora com sede no Brasil (Binance Brasil / CNPJ 45.165.233/0001-82) → regra nacional, por escolha do usuário
  return { binance: "brasil", cryptocom: "exterior", self: "brasil", ...r };
}
const brlFmt = (v) => (v == null || !isFinite(v) ? "—" : v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" }));
const qtyFmt = (v) => Number(v).toLocaleString("pt-BR", { maximumFractionDigits: 8 });
function irPlace(k) {
  if (k.startsWith("binance|")) return { place: "binance", id: "binance", label: "Binance" };
  const [wid, net] = k.split("|");
  const w = S.wallets.find((x) => x.id === wid);
  if (w?.kind === "cryptocom") return { place: "cryptocom", id: "cryptocom", label: "Crypto.com" };
  return { place: "self", id: wid, label: w ? w.label : "Carteira", net: NET[net] || net };
}
let irLoaded = false;
// lista do que falta resolver para os números do IR ficarem confiáveis
const fmtNota = (n) => Number(n ?? 0).toLocaleString("pt-BR", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
async function renderIRPend(Y, gains, stableGains) {
  const items = [];
  const noCost = [...new Set(S.irNoCost || [])];
  if (noCost.length) items.push(["warn", `Sem custo de aquisição em 31/12/${Y}: <b>${noCost.map(esc).join(", ")}</b>. Informe o preço médio em reais no detalhe do ativo (Painel → ativo → Ajustar preço médio).`]);
  const zero = gains.filter((x) => !(Number(x.cost_brl) > 0));
  if (zero.length) {
    const syms = [...new Set(zero.map((x) => x.symbol))];
    const proc = zero.reduce((a, x) => a + Number(x.proceeds_brl || 0), 0);
    items.push(["warn", `${zero.length} venda(s)/troca(s) em ${Y} sem custo conhecido (o lucro sai igual ao valor vendido, ${brlFmt(proc)}): <b>${syms.map(esc).join(", ")}</b>. Normalmente são moedas que chegaram por depósito de fora das corretoras; confira a origem.`]);
  }
  // cobertura de hoje: quanto do saldo de cada moeda tem custo conhecido (só faz sentido no ano em andamento)
  if (Y === new Date().getFullYear()) {
    const low = cryptoRows().filter((r) => !r.hidden && r.value > 20 && r.cb && Number(r.cb.qty) > 0 && !r.st?.avg_cost_usd && !r.st?.avg_cost_brl)
      .map((r) => ({ sym: r.sym, pct: Number(r.cb.qty) / r.amount })).filter((x) => x.pct < 0.97 || x.pct > 1.03);
    if (low.length) items.push(["info", `Quantidade com custo conhecido diferente do saldo de hoje: ${low.map((x) => `<b>${esc(x.sym)}</b> ${Math.round(x.pct * 100)}%`).join(", ")}. O preço médio vale para o saldo todo, mas parte dele veio de um lugar sem histórico (carteira não cadastrada ou anterior ao extrato).`]);
  }
  // o que o último recálculo tirou por ter saído das carteiras sem registro (DEX, ponte, gás)
  try {
    const { data } = await sb.from("sync_runs").select("summary,started_at").eq("fn", "historico").eq("ok", true).order("started_at", { ascending: false }).limit(1);
    const sm = data?.[0]?.summary || {};
    const yOf = (ts) => new Date(new Date(ts).getTime() - 3 * 3600e3).getUTCFullYear();
    const dated = (sm.baixas_lista || []).filter((x) => yOf(x.ts) === Y);
    if (dated.length) {
      const by = new Map();
      for (const x of dated) { const o = by.get(x.ativo) || by.set(x.ativo, { q: 0, v: 0, sem: 0, n: 0 }).get(x.ativo); o.q += x.qtd; o.n++; if (x.valor_usd == null) o.sem++; else o.v += x.valor_usd; }
      // sem cotação na data não é US$ 0: diz quantas saídas ficaram sem valor
      const val = (o) => o.sem === o.n ? "sem cotação" : o.sem ? `≈ ${money(o.v, "USD")}, ${o.sem} de ${o.n} saída(s) sem cotação` : `≈ ${money(o.v, "USD")}`;
      items.push(["info", `Em ${Y}, saíram das suas carteiras para destinos desconhecidos (troca em DEX, ponte, carteira não cadastrada…) e foram baixados do custo na data: ${[...by].map(([a, o]) => `${qtyFmt(o.q)} ${esc(a)} (${val(o)})`).join(", ")}. Se foram trocas ou vendas, contam como alienação para a Receita — confira a origem; se foram para outra carteira sua, cadastre-a e recalcule.`]);
    }
    const sr = sm.sem_registro;
    if (sr?.length) items.push(["info", `Sem data identificada (saíram e não voltaram, mas não achei a saída na blockchain): ${sr.map((x) => `${qtyFmt(x.qtd)} ${esc(x.ativo)}`).join(", ")}. Foram baixados do custo no último recálculo.`]);
    if (sm.ambiguas?.length) {
      const dt = (t) => new Date(t).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
      const pt = (x) => x ? `${qtyFmt(x.qtd)} ${x.dir === "out" ? "saindo de" : "chegando em"} ${esc(NET[x.lado] || x.lado)} (${dt(x.ts)})` : "—";
      items.push(["info", `${sm.ambiguas.length} transferência(s) entre contas suas tinham mais de um par possível. Escolhi o par de melhor nota (horário e valor mais próximos; quanto menor a nota, mais próximos) — é uma ligação <b>provável</b>, não comprovada.
        <details><summary>Ver todas, com as alternativas</summary><ol class="amb">${sm.ambiguas.map((x) => `<li><b>${qtyFmt(x.qtd)} ${esc(x.ativo)}</b> em ${dt(x.ts)}${x.outros === "conflito" ? ' <span class="badge warn">conflito</span>' : ""}
          ${x.escolhido ? `<div>escolhido: ${pt(x.escolhido.de)} → ${pt(x.escolhido.para)} <span class="muted">(nota ${fmtNota(x.escolhido.nota)})</span></div>` : ""}
          ${(x.alternativas || []).map((a) => `<div class="muted">alternativa: ${pt(a.de)} → ${pt(a.para)} (nota ${fmtNota(a.nota)})</div>`).join("")}
          ${x.sem_par ? `<div class="muted">ficou sem par: ${qtyFmt(x.sem_par.qtd)} em ${dt(x.sem_par.ts)}</div>` : ""}</li>`).join("")}</ol></details>`]);
    }
    const tr = sm.transferencias;
    if (tr?.comprovadas != null) items.push(["info", `Transferências entre contas suas: ${tr.comprovadas} comprovada(s) pelo mesmo identificador de transação nas duas pontas e ${tr.provaveis} provável(eis) (casadas por horário e valor).`]);
  } catch { /* sem registro ainda */ }
  if (stableGains.length) items.push(["ok", `${stableGains.length} troca(s) envolvendo dólar digital (USDT, USDC, USDC.e…) ficaram fora do lucro: valem praticamente US$ 1 e só mudam de nome.`]);
  // sensibilidade do lucro do ano à regra do saldo atual (efeito de uma regra, não intervalo do valor verdadeiro)
  const fa = (S.histSum?.faixa?.anos || []).find((x) => x.ano === Y);
  if (fa && fa.dif != null && Math.abs(fa.dif) >= 0.01) items.push(["info", `Sensibilidade a uma regra: sem a proteção do saldo atual das carteiras, o lucro de ${Y} seria ${brlFmt(fa.lucro_sem_limite)} em vez de ${brlFmt(fa.lucro)} (${fa.dif > 0 ? "+" : ""}${brlFmt(fa.dif)}). Mede o efeito dessa regra; não é um intervalo para o valor verdadeiro.`]);
  // ano já declarado: compara a versão registrada mais recente com os números de agora (não troca em silêncio)
  const lucroY = gains.reduce((a, x) => a + Number(x.proceeds_brl) - Number(x.cost_brl), 0);
  const nowSnap = { lucro: lucroY, bens: S.irBensTot ?? null, bens_incompleto: !!S.irBensIncompleto, sem_custo: [...new Set((S.irBensList || []).filter((x) => x.custo == null).map((x) => x.ativo))], alienacoes: gains.length, composicao: S.irBensList || null, regras: S.histSum?.regras || null };
  const versions = S.declared?.[Y] || [];
  const dec = versions[0];
  const f = (v) => (v == null ? "—" : brlFmt(v));
  if (dec) {
    const c = compareDeclared(dec.calculado, nowSnap);
    const when = `versão ${dec.versao}, registrada em ${new Date(dec.registrado_em).toLocaleDateString("pt-BR")}`;
    const inf = dec.informado && (dec.informado.lucro != null || dec.informado.bens != null)
      ? ` Você informou ter declarado: ${dec.informado.lucro != null ? `lucro ${f(dec.informado.lucro)}` : ""}${dec.informado.lucro != null && dec.informado.bens != null ? "; " : ""}${dec.informado.bens != null ? `custo em 31/12 ${f(dec.informado.bens)}` : ""}.` : "";
    const det = [...c.campos.map((x) => x.contagem ? `${x.campo} ${x.antes} → ${x.agora}` : `${x.campo} ${f(x.antes)} → ${f(x.agora)} (${x.dif > 0 ? "+" : ""}${brlFmt(x.dif)})`),
      ...c.ativos.slice(0, 8).map((x) => `${esc(x.ativo)}: ${qtyFmt(x.qtd_antes)} → ${qtyFmt(x.qtd_agora)}, custo ${f(x.custo_antes)} → ${f(x.custo_agora)}`)].join("; ");
    const reg = c.regras ? ` As regras de cálculo mudaram (${esc(c.regras.antes)} → ${esc(c.regras.agora)}).` : "";
    const infDif = compareInformed(dec.informado, nowSnap);
    const infPend = infDif.filter((x) => x.pendente), infReal = infDif.filter((x) => !x.pendente);
    if (infPend.length) items.push(["info", `${Y}: <b>comparação do custo em 31/12 pendente</b> — falta o custo de ${esc(infPend[0].sem_custo.join(", ") || "algum ativo")}. O app só tem o subtotal conhecido (${f(infPend[0].calculado)}); você informou ${f(infPend[0].informado)}. Quando todos os custos existirem, a comparação volta, até o centavo.`]);
    if (infReal.length) items.push(["warn", `${Y}: o que você informou ter declarado não bate com o cálculo de agora — ${infReal.map((x) => x.calculado == null ? `${x.campo}: informado ${f(x.informado)}, calculado indisponível` : `${x.campo}: informado ${f(x.informado)} × calculado ${f(x.calculado)} (${x.dif > 0 ? "+" : ""}${brlFmt(x.dif)})`).join("; ")}. Isso é separado da comparação entre cálculos: dois cálculos iguais não confirmam o valor declarado.`]);
    if (c.status === "pendente") items.unshift(["warn", `${Y} declarado (${when}): <b>comparação pendente</b> — falta ${c.pend.join(", ")} para conferir.${inf}`]);
    else if (c.status === "diferente") items.unshift(["warn", `Os números de ${Y} <b>mudaram</b> desde a ${when}: ${det}.${reg}${inf} Veja o motivo antes de retificar.`]);
    else if (c.status === "pequena") items.push(["info", `${Y} declarado (${when}): só diferenças abaixo de R$ 1 — ${det}.${reg}${inf}`]);
    else items.push(["ok", `${Y} declarado (${when}): números idênticos ao centavo.${reg}${inf}`]);
  }
  const canReg = Y < new Date().getFullYear() && S.irBensList && S.irBensTot != null;
  const decBtn = Y >= new Date().getFullYear() ? ""
    : !canReg ? `<p class="muted small">O registro de ${Y} como declarado aparece quando o custo em 31/12 terminar de ser calculado (abra o Painel uma vez e volte).</p>`
    : `<details class="ir-decl"><summary>${dec ? `Registrar nova versão da declaração de ${Y} (atual: versão ${dec.versao})` : `Registrar ${Y} como declarado`}</summary>
        <p class="muted small">Guarda o que o app calculou agora — lucro ${f(lucroY)}, ${S.irBensIncompleto ? `subtotal conhecido do custo em 31/12 ${f(S.irBensTot)} (há ativo sem custo)` : `custo em 31/12 ${f(S.irBensTot)}`}, ${gains.length} alienação(ões) e a composição por ativo — e, separado, o que você informar abaixo. Versões anteriores ficam guardadas.</p>
        <div class="row-flex">
          <input id="ir-inf-lucro" inputmode="decimal" placeholder="Lucro que você declarou (opcional, ex.: 1.234,56)" />
          <input id="ir-inf-bens" inputmode="decimal" placeholder="Custo em 31/12 que você declarou (opcional, ex.: 1.234,56)" />
          <button class="btn small" type="button" id="ir-declare">Registrar versão ${(dec?.versao || 0) + 1}</button>
        </div>
        ${versions.length > 1 ? `<p class="muted small">Versões guardadas: ${versions.map((v) => `v${v.versao} (${new Date(v.registrado_em).toLocaleDateString("pt-BR")})`).join(", ")}.</p>` : ""}
      </details>`;
  $("#ir-pend-sum").textContent = items.filter((i) => i[0] === "warn").length ? `${items.filter((i) => i[0] === "warn").length} para resolver` : "nada bloqueando";
  $("#ir-pend").innerHTML = (items.length
    ? `<ul class="ir-pend">${items.map(([k, t]) => `<li class="${k}">${t}</li>`).join("")}</ul>`
    : '<p class="up">Nenhuma pendência encontrada para este ano.</p>') + decBtn;
  const btn = $("#ir-declare");
  if (btn) btn.onclick = async () => {
    const pl = parseBRL($("#ir-inf-lucro").value), pb = parseBRL($("#ir-inf-bens").value);
    for (const [p, nome] of [[pl, "Lucro"], [pb, "Custo em 31/12"]]) if (!p.ok) return toast(`${nome}: ${esc(p.erro)}`, "err");
    const inf = { lucro: pl.v, bens: pb.v };
    const versao = (dec?.versao || 0) + 1;
    const bensLbl = S.irBensIncompleto ? "Custo em 31/12 (subtotal conhecido; há ativo sem custo)" : "Custo em 31/12";
    const cell = (v) => (v == null ? '<span class="muted">não informado</span>' : brlFmt(v));
    const html = `<p><b>Registrar a versão ${versao} da declaração de ${Y}?</b></p>
      <table class="assets"><tr><th></th><th>Calculado pelo app</th><th>Informado por você</th></tr>
        <tr><td>Lucro</td><td>${brlFmt(lucroY)}</td><td>${cell(inf.lucro)}</td></tr>
        <tr><td>${bensLbl}</td><td>${brlFmt(S.irBensTot)}</td><td>${cell(inf.bens)}</td></tr>
        <tr><td>Alienações</td><td>${gains.length}</td><td></td></tr></table>
      <p class="muted small">Confira os valores que você digitou: é assim que serão gravados.</p>`;
    if (!(await confirmBox(html, { html: true, ok: "Registrar" }))) return;
    const row = { user_id: S.user.id, year: Y, versao, regras: nowSnap.regras,
      calculado: { lucro: Math.round(lucroY * 100) / 100, bens: Math.round(S.irBensTot * 100) / 100, bens_incompleto: nowSnap.bens_incompleto, alienacoes: gains.length, composicao: nowSnap.composicao, regras: nowSnap.regras },
      informado: inf.lucro != null || inf.bens != null ? inf : null };
    const { data, error } = await sb.from("ir_declaracoes").insert(row).select().single();
    if (error) return toast(`✗ ${esc(error.message)}`, "err");
    (S.declared[Y] ||= []).unshift(data);
    toast(`✓ ${Y}: versão ${versao} registrada.`);
    renderIRPend(Y, gains, stableGains);
  };
}
async function renderIR() {
  if (!irLoaded) {
    $("#ir-intro").innerHTML = '<p class="muted">Carregando…</p>';
    const [cy, rg] = await Promise.all([
      allRows(() => sb.from("cost_basis_year").select("year,symbol,qty,cost_brl").order("year").order("symbol")),
      allRows(() => sb.from("realized_gains").select("ts,symbol,qty,proceeds_brl,cost_brl,venue,kind,counter").order("ts").order("id")),
    ]);
    S.irCB = cy.data || [];
    S.irGains = rg.data || [];
    irLoaded = true;
  }
  const nowY = new Date().getFullYear();
  const years = [...new Set([...(S.irCB || []).map((r) => r.year), ...(S.yearEnd ? [...S.yearEnd.keys()] : [])])].filter((y) => y <= nowY).sort((a, b) => b - a);
  const sel = $("#ir-year");
  if (!sel.options.length) {
    sel.innerHTML = years.map((y) => `<option value="${y}">${y}${y === nowY ? " (em andamento)" : ""} — IRPF ${y + 1}</option>`).join("");
    sel.value = String(years.includes(nowY - 1) ? nowY - 1 : years[0]);
  }
  const Y = Number(sel.value);
  const reg = irRegimes();
  const regOf = (venue) => (Y < 2024 ? "brasil" : reg[venue] || "exterior");

  $("#ir-intro").innerHTML = `
    <p>Esta aba monta, a partir do seu histórico, <b>o que lançar na declaração do ano-calendário ${Y}</b> (IRPF ${Y + 1}). Os valores de <b>Bens e Direitos</b> são pelo <b>custo de aquisição</b> (preço médio pago em reais), nunca pelo valor de mercado.</p>
    <ul class="ir-list">
      <li>É obrigatório informar cada criptoativo cujo custo de aquisição em 31/12 seja de <b>R$ 5.000 ou mais</b>; abaixo disso é opcional (mas ajuda a manter o histórico).</li>
      <li>Códigos do grupo 08: <b>01</b> Bitcoin, <b>02</b> outras criptomoedas (altcoins), <b>03</b> stablecoins, <b>10</b> NFTs, <b>99</b> outros.</li>
      <li>Vendas e trocas: em corretora no Brasil (e carteira própria), vendas de até <b>R$ 35 mil no mês</b> (somando todas as criptos) são isentas; acima disso, 15% sobre o lucro, com DARF até o último dia útil do mês seguinte. Em corretora no exterior (Lei 14.754/2023, desde 2024), o lucro é tributado a 15% no ajuste anual, sem a faixa de isenção.</li>
      <li>O <b>Meu Imposto de Renda</b> não importa arquivos de outros apps: os itens são digitados (ou vêm da declaração pré-preenchida, com o que corretoras brasileiras informaram). Use os botões <b>Copiar</b> abaixo para colar a discriminação.</li>
    </ul>
    <p class="muted small">Isto é um apoio para organizar os números, não uma consultoria. Regras mudam e alguns pontos (como Binance ser tratada como exterior) são discutidos: confira no <a href="${IR_LINKS.pr}" target="_blank" rel="noopener">Perguntas e Respostas IRPF</a> da Receita ou com um contador.</p>`;

  // regimes
  const places = [["binance", "Binance"], ["cryptocom", "Crypto.com"], ["self", "Carteiras próprias (Trezor, MetaMask, Trust, Lace…)"]];
  $("#ir-regimes").innerHTML = places.map(([k, label]) => `
    <label class="ir-reg">${esc(label)}
      <select data-reg="${k}">
        <option value="exterior" ${reg[k] === "exterior" ? "selected" : ""}>Exterior — Lei 14.754 (15% ao ano, sem isenção)</option>
        <option value="brasil" ${reg[k] === "brasil" ? "selected" : ""}>Brasil — isenção até R$ 35 mil/mês</option>
      </select>
    </label>`).join("") + `<p class="muted small">Binance está na regra nacional por escolha sua (ela tem empresa e CNPJ no Brasil); a própria Binance, porém, diz que as operações são "no exterior" — guarde esse ponto caso a Receita pergunte. Carteiras de autocustódia (sem intermediário) seguem a regra nacional. Antes de 2024 tudo seguia a regra nacional. ${Y < 2024 ? `<b>Para ${Y}, aplico a regra nacional para tudo.</b>` : ""}</p>`;

  // ---------------- 1) Bens e Direitos
  const cb = new Map((S.irCB || []).map((r) => [`${r.year}|${r.symbol}`, r]));
  const avgAt = (y, sym) => {
    const r = cb.get(`${y}|${sym}`);
    if (r && Number(r.qty) > 0 && Number(r.cost_brl) > 0) return Number(r.cost_brl) / Number(r.qty);
    // ano sem posição na corretora: usa o último preço médio conhecido antes
    for (let yy = y - 1; yy >= y - 6; yy--) { const o = cb.get(`${yy}|${sym}`); if (o && Number(o.qty) > 0 && Number(o.cost_brl) > 0) return Number(o.cost_brl) / Number(o.qty); }
    const st = S.settings[sym];
    if (st?.avg_cost_brl) return Number(st.avg_cost_brl);
    // dólar digital: custo ≈ US$ 1 pelo dólar do fim do ano
    if (isStableLike(sym)) return brlAt(Date.UTC(y, 11, 31)) || null;
    return null;
  };
  const items = (y) => {
    const rows = S.yearEnd?.get(y) || [];
    const m = new Map();
    for (const r of rows) {
      if (r.sym === "BRL") continue;
      const pl = irPlace(r.k);
      const key = `${r.sym}|${pl.id}`;
      const it = m.get(key) || m.set(key, { sym: r.sym, ...pl, qty: 0, nets: new Set() }).get(key);
      it.qty += r.qty;
      if (pl.net) it.nets.add(pl.net);
    }
    for (const it of m.values()) { it.avg = avgAt(y, it.sym); it.cost = it.avg != null ? it.avg * it.qty : null; }
    return m;
  };
  S.irNoCost = [];
  S.irBensTot = null; // não reaproveita o custo de outro ano
  S.irBensList = null; S.irBensIncompleto = false;
  if (!S.yearEnd) {
    $("#ir-bens").innerHTML = "";
    $("#ir-bens-note").innerHTML = "Calculando as quantidades de cada fim de ano… (abra o Painel uma vez e volte aqui se demorar)";
  } else {
    const cur = items(Y), prev = items(Y - 1);
    const bySym = new Map();
    for (const it of cur.values()) bySym.set(it.sym, (bySym.get(it.sym) || 0) + (it.cost || 0));
    const list = [...cur.values()].filter((it) => it.qty * (histUsd(it.sym, Date.UTC(Y, 11, 31)) || 0) * (brlAt(Date.UTC(Y, 11, 31)) || 5) > 1 || (it.cost || 0) > 1)
      .sort((a, b) => (bySym.get(b.sym) || 0) - (bySym.get(a.sym) || 0) || (b.cost || 0) - (a.cost || 0));
    // itens que existiam no ano anterior e zeraram (informar situação atual 0)
    const gone = [...prev.values()].filter((p) => !cur.has(`${p.sym}|${p.id}`) && (p.cost || 0) > 1);
    const row = (it, prevIt, zero) => {
      const [code, cname] = irCode(it.sym);
      const obrig = (bySym.get(it.sym) || 0) >= 5000;
      const regime = it.place === "self" ? reg.self : reg[it.place];
      const name = CGM.map[it.sym]?.name;
      const where = it.place === "self" ? `em carteira de autocustódia (${it.label}${it.nets.size ? ", rede " + [...it.nets].join("/") : ""}), sem intermediário` : `custodiados na corretora ${it.label}${regime === "exterior" ? " (exterior)" : ""}`;
      const desc = zero
        ? `${it.sym}${name ? ` (${name})` : ""} ${where}: posição encerrada em ${Y}.`
        : `${qtyFmt(it.qty)} ${it.sym}${name ? ` (${name})` : ""} ${where}. Custo médio de aquisição: ${brlFmt(it.avg)} por unidade.`;
      return `<tr class="${!zero && !obrig ? "dim" : ""}">
        <td><div class="asset sm">${icon(it.sym, "crypto")}<div><b>${esc(it.sym)}</b><div class="nets-small">${esc(it.label)}</div></div></div></td>
        <td><b>08 / ${code}</b><div class="nets-small">${cname}</div></td>
        <td class="hide-sm">${zero ? "0" : qtyFmt(it.qty)}</td>
        <td>${brlFmt(prevIt?.cost ?? 0)}</td>
        <td><b>${zero ? brlFmt(0) : it.cost != null ? brlFmt(it.cost) : '<span class="err">sem custo</span>'}</b></td>
        <td class="hide-sm">${zero ? "informar" : obrig ? '<span class="badge warn">obrigatório</span>' : '<span class="muted small">opcional</span>'}</td>
        <td><button class="btn small ghost" type="button" data-copy-ir="${esc(desc)}" title="${esc(desc)}">Copiar texto</button></td>
      </tr>`;
    };
    $("#ir-bens").innerHTML = `<tr><th>Ativo / onde</th><th>Grupo / código</th><th class="hide-sm">Quantidade em 31/12</th><th>Situação em 31/12/${Y - 1}</th><th>Situação em 31/12/${Y}</th><th class="hide-sm"></th><th>Discriminação</th></tr>`
      + list.map((it) => row(it, prev.get(`${it.sym}|${it.id}`), false)).join("")
      + gone.map((it) => row(it, it, true)).join("");
    const tot = list.reduce((a, it) => a + (it.cost || 0), 0);
    S.irBensTot = tot;
    S.irBensIncompleto = list.some((it) => it.cost == null); // custo desconhecido não é zero
    S.irBensList = list.map((it) => ({ ativo: it.sym, local: it.id || null, qtd: +Number(it.qty).toFixed(8), custo: it.cost != null ? Math.round(it.cost * 100) / 100 : null }));
    $("#ir-bens-sum").textContent = S.irBensIncompleto ? `subtotal conhecido do custo em 31/12/${Y}: ${brlFmt(tot)} (há ativo sem custo)` : `custo total em 31/12/${Y}: ${brlFmt(tot)}`;
    const noCost = list.filter((it) => it.cost == null).map((it) => it.sym);
    S.irNoCost = list.filter((it) => it.cost == null && (bySym.get(it.sym) || 0) >= 0).map((it) => it.sym);
    $("#ir-bens-note").innerHTML = `<p>Um item por ativo e por local de custódia. <b>Localização (país):</b> Brasil para carteira própria; para corretora no exterior, o país da corretora. <b>CNPJ:</b> só para corretora brasileira (em branco para exterior e autocustódia). Na discriminação, copie o texto do botão.</p>`
      + (gone.length ? `<p>Itens com situação em 31/12/${Y} igual a zero: ativos que você tinha em ${Y - 1} e não tem mais naquele local.</p>` : "")
      + (noCost.length ? `<p class="err">Sem custo conhecido (vieram por depósito ou troca fora das corretoras): ${noCost.join(", ")}. Informe o preço médio em reais no detalhe do ativo (Painel → clique no ativo → Ajustar preço médio).</p>` : "")
      + `<p>Quantidade em 31/12 reconstruída pelas movimentações; custo pelo preço médio ponderado (Binance + Crypto.com) daquela data.</p>`;
  }

  // ---------------- 2) Vendas e trocas
  const yrOf = (ts) => new Date(new Date(ts).getTime() - 3 * 3600e3).getUTCFullYear();
  const g = (S.irGains || []).filter((x) => yrOf(x.ts) === Y && !isStableLike(x.symbol));
  const months = new Map();
  let extProc = 0, extGain = 0;
  for (const x of g) {
    const mth = new Date(new Date(x.ts).getTime() - 3 * 3600e3).getUTCMonth();
    const m = months.get(mth) || months.set(mth, { nProc: 0, nGain: 0, eProc: 0, eGain: 0, n: 0 }).get(mth);
    const gain = Number(x.proceeds_brl) - Number(x.cost_brl);
    m.n++;
    if (regOf(x.venue) === "brasil") { m.nProc += Number(x.proceeds_brl); m.nGain += gain; }
    else { m.eProc += Number(x.proceeds_brl); m.eGain += gain; extProc += Number(x.proceeds_brl); extGain += gain; }
  }
  const MES = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];
  let isentoTot = 0, darfTot = 0;
  const mrows = [...months].sort(([a], [b]) => a - b).map(([mth, m]) => {
    const over = m.nProc > 35000;
    const tax = over && m.nGain > 0 ? m.nGain * 0.15 : 0;
    if (!over && m.nGain > 0) isentoTot += m.nGain;
    darfTot += tax;
    return `<tr><td>${MES[mth]}/${Y}</td><td class="hide-sm">${m.n}</td>
      <td>${brlFmt(m.nProc)}</td><td><span class="${cls(m.nGain)}">${brlFmt(m.nGain)}</span></td>
      <td>${m.nProc ? (over ? `<span class="badge warn">acima de R$ 35 mil</span><div class="nets-small">imposto ≈ ${brlFmt(tax)}</div>` : '<span class="up">isento</span>') : "—"}</td>
      <td>${brlFmt(m.eProc)}</td><td><span class="${cls(m.eGain)}">${brlFmt(m.eGain)}</span></td></tr>`;
  });
  $("#ir-gain-sum").textContent = g.length ? `${g.length} alienação(ões) em ${Y}` : "";
  $("#ir-gains").innerHTML = !g.length ? `<p class="muted">Nenhuma venda ou troca registrada em ${Y} nas corretoras.</p>` : `
    <div class="table-wrap"><table class="assets">
      <tr><th>Mês</th><th class="hide-sm">Operações</th><th>Vendido — regra Brasil</th><th>Lucro</th><th>Situação</th><th>Vendido — exterior</th><th>Lucro</th></tr>
      ${mrows.join("")}
    </table></div>
    <div class="ir-boxes">
      <div class="info-box"><h3>Regra Brasil (isenção de R$ 35 mil/mês)</h3>
        <div class="kv"><span>Lucro isento no ano</span><b>${brlFmt(isentoTot)}</b></div>
        <div class="kv"><span>Imposto estimado (meses acima de R$ 35 mil)</span><b>${brlFmt(darfTot)}</b></div>
        <p class="small muted">Lucro isento: ficha <b>Rendimentos Isentos e Não Tributáveis</b> (ganho de capital na alienação de bens de pequeno valor — confira o código no programa). Meses acima de R$ 35 mil: preencha o <b>GCAP</b> e pague DARF de 15% até o último dia útil do mês seguinte (em 2026 a Receita criou o código 1897 para cripto).</p></div>
      <div class="info-box"><h3>Exterior (Lei 14.754/2023)</h3>
        <div class="kv"><span>Total vendido no ano</span><b>${brlFmt(extProc)}</b></div>
        <div class="kv"><span>Lucro − prejuízo no ano</span><b class="${cls(extGain)}">${brlFmt(extGain)}</b></div>
        <div class="kv"><span>Imposto (15%)</span><b>${brlFmt(Math.max(0, extGain) * 0.15)}</b></div>
        <p class="small muted">Apurado uma vez por ano, na própria declaração (sem DARF mensal e sem a faixa de R$ 35 mil); prejuízos do ano compensam lucros. Veja no Perguntas e Respostas o item “Aplicação financeira no exterior — como declarar”.</p></div>
    </div>
    <p class="muted small">Trocas entre criptos (ex.: USDT → BTC conta como compra; ETH → BTC é venda de ETH) também são alienações para a Receita. Transferências entre suas carteiras não são. Trocas feitas direto na blockchain (DEX, PancakeSwap…) não entram nesta conta.</p>`;

  // ---------------- pendências (o que conferir antes de declarar)
  renderIRPend(Y, g, (S.irGains || []).filter((x) => yrOf(x.ts) === Y && isStableLike(x.symbol)));

  // ---------------- 3) Outros pontos
  const yearTx = S.txs.filter((t) => t.ts && yrOf(t.ts) === Y);
  let rendBrl = 0;
  for (const t of yearTx) {
    if (!/^csv-(rend|cdc-rend)/.test(t.tx_hash || "")) continue;
    const ms = new Date(t.ts).getTime();
    const usd = t.quote_asset === "USD" && t.quote_amount ? Number(t.quote_amount) : (histUsd((t.symbol || "").toUpperCase(), ms) || 0) * Number(t.amount);
    rendBrl += usd * (brlAt(ms) || 0);
  }
  const futY = (S.fut || []).filter((r) => r.kind !== "transfer" && yrOf(r.ts) === Y);
  const futRes = futY.reduce((a, r) => a + Number(r.amount), 0);
  $("#ir-other").innerHTML = `
    <div class="kv"><span>Rendimentos em cripto (Earn, staking, airdrops, cashback)</span><b>${brlFmt(rendBrl)}</b></div>
    <p class="small muted">O tratamento desses ganhos não é pacífico: o mais comum é entrar no custo das moedas pelo valor do dia em que chegaram (é assim que o app calcula o preço médio). Consulte o Perguntas e Respostas ou um contador.</p>
    ${futY.length ? `<div class="kv"><span>Resultado em futuros na Binance</span><b class="${cls(futRes)}">${money(futRes, "USD")} (${brlFmt(futY.reduce((a, r) => a + Number(r.amount) * (brlAt(new Date(r.ts).getTime()) || 0), 0))})</b></div>
    <p class="small muted">Derivativos em corretora no exterior: a partir de 2024 entram como aplicação no exterior (Lei 14.754); antes disso, prejuízo não gera imposto.</p>` : ""}`;

  // ---------------- passo a passo
  $("#ir-steps").innerHTML = `
    <ol class="ir-list">
      <li>Entre no <a href="${IR_LINKS.meu}" target="_blank" rel="noopener">Meu Imposto de Renda</a> com sua conta gov.br (prata ou ouro) e, se puder, comece pela <b>declaração pré-preenchida</b>: ela traz o que corretoras brasileiras informaram à Receita. O que estiver em corretora estrangeira e em carteira própria você lança à mão.</li>
      <li>Abra a ficha <b>Bens e Direitos</b> → <b>Novo</b> → grupo <b>08 – Criptoativos</b> → código da tabela acima (01, 02 ou 03).</li>
      <li>Preencha <b>Localização (país)</b>, <b>CNPJ</b> (só corretora brasileira), cole a <b>Discriminação</b> (botão Copiar texto) e informe a <b>Situação em 31/12</b> do ano anterior e do ano da declaração (as duas colunas da tabela). Se já tinha o item na declaração passada, edite o mesmo item em vez de criar outro.</li>
      <li>Se em algum mês as vendas passaram de R$ 35 mil (regra Brasil), o lucro vai pelo programa <b>GCAP</b> e o DARF deveria ter sido pago no mês seguinte; meses abaixo do limite com lucro entram em <b>Rendimentos Isentos</b>.</li>
      <li>Lucro de cripto no exterior (Lei 14.754) é apurado na própria declaração anual, a 15%. Se tiver esse caso, confira se o “Meu Imposto de Renda” on-line aceita; algumas situações exigem o programa de computador (PGD).</li>
      <li>Guarde os extratos da Binance e da Crypto.com (os mesmos que você importou aqui) como comprovante.</li>
    </ol>
    <p class="small"><a href="${IR_LINKS.pr}" target="_blank" rel="noopener">Perguntas e Respostas IRPF (Receita Federal) ↗</a> · <a href="${IR_LINKS.faq}" target="_blank" rel="noopener">Perguntas frequentes do IR ↗</a></p>`;
}

// ------------------------------------------------------------------ aba Informações
const cgDetail = new Map();
const big = (v, ccy) => {
  if (v == null || !isFinite(v)) return "—";
  if (S.hide) return "•••••";
  const sym = ccy === "BRL" ? "R$" : "US$";
  const a = Math.abs(v);
  const [d, u] = a >= 1e12 ? [1e12, " tri"] : a >= 1e9 ? [1e9, " bi"] : a >= 1e6 ? [1e6, " mi"] : a >= 1e3 ? [1e3, " mil"] : [1, ""];
  return `${sym} ${(v / d).toLocaleString("pt-BR", { maximumFractionDigits: d === 1 ? 2 : 2 })}${u}`;
};
const units = (v) => (v == null || !isFinite(v) ? "—" : Number(v).toLocaleString("pt-BR", { maximumFractionDigits: 0 }));
const bothBig = (usd) => `${big(usd, "USD")}<div class="sub2">${big(usd != null && rate() ? usd * rate() : null, "BRL")}</div>`;
const bothPx = (usd) => `${price(usd, "USD")}<div class="sub2">${price(usd != null && rate() ? usd * rate() : null, "BRL")}</div>`;
const dt = (d) => (d ? new Date(d).toLocaleDateString("pt-BR") : "");
const statBox = ([k, v]) => `<div class="stat"><div class="muted small">${k}</div><div class="v">${v}</div></div>`;
const slugify = (x) => String(x || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const EXPLORER = {
  ethereum: "https://etherscan.io/token/", "binance-smart-chain": "https://bscscan.com/token/", "polygon-pos": "https://polygonscan.com/token/",
  "arbitrum-one": "https://arbiscan.io/token/", base: "https://basescan.org/token/", "optimistic-ethereum": "https://optimistic.etherscan.io/token/",
  avalanche: "https://snowtrace.io/token/", solana: "https://solscan.io/token/", tron: "https://tronscan.org/#/token20/",
  "polygon-zkevm": "https://zkevm.polygonscan.com/token/", linea: "https://lineascan.build/token/", zksync: "https://explorer.zksync.io/address/",
};
function linkBtn(href, label) {
  if (!href || !/^https?:\/\//i.test(href)) return "";
  return `<a class="lnk" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)} ↗</a>`;
}
function plainText(html) {
  const d = document.createElement("div");
  d.innerHTML = String(html || "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n"); // só lido como texto, nunca inserido
  return (d.textContent || "").replace(/\n{3,}/g, "\n\n").trim();
}
async function renderInfo() {
  const el = $("#d-info");
  const d = S.detail;
  if (!d || el.dataset.for === `${d.kind}:${d.sym}` && el.innerHTML) return;
  el.dataset.for = `${d.kind}:${d.sym}`;
  el.innerHTML = '<p class="muted">Carregando informações…</p>';
  try {
    if (d.kind === "b3") return await renderInfoB3(el, d.sym);
    const m = CGM.map[d.sym];
    if (!m?.id) {
      el.innerHTML = `<p class="muted">Não encontrei <b>${esc(d.sym)}</b> no CoinGecko (token pequeno ou falso).</p>
        <div class="links">${linkBtn(`https://www.coingecko.com/pt/search?query=${encodeURIComponent(d.sym)}`, "Procurar no CoinGecko")}${linkBtn(`https://coinmarketcap.com/search/?q=${encodeURIComponent(d.sym)}`, "Procurar no CoinMarketCap")}</div>`;
      return;
    }
    let c = cgDetail.get(m.id);
    if (!c || Date.now() - c.at > 10 * 60e3) {
      const r = await fetch(`${CG}/coins/${encodeURIComponent(m.id)}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false`);
      if (r.status === 429) throw new Error("O CoinGecko limitou as consultas por um minuto. Tente de novo daqui a pouco.");
      if (!r.ok) throw new Error(`CoinGecko respondeu ${r.status}`);
      c = { at: Date.now(), j: await r.json() };
      cgDetail.set(m.id, c);
    }
    if (S.detail !== d) return;
    const j = c.j, md = j.market_data || {};
    const U = (o) => (o && typeof o === "object" ? o.usd : o);
    const circ = md.circulating_supply, max = md.max_supply, tot = md.total_supply;
    const circPct = circ && (max || tot) ? circ / (max || tot) : null;
    const L = j.links || {};
    const desc = plainText(j.description?.pt || j.description?.en || "");
    const contracts = Object.entries(j.detail_platforms || {}).filter(([, v]) => v?.contract_address);
    const slug = j.web_slug || j.id;
    const changes = [["24h", md.price_change_percentage_24h], ["7d", md.price_change_percentage_7d], ["30d", md.price_change_percentage_30d], ["1 ano", md.price_change_percentage_1y]];
    el.innerHTML = `
      <div class="info-head">
        ${j.market_cap_rank ? `<span class="rank">#${j.market_cap_rank}</span>` : ""}
        <b>${esc(j.name)}</b> <span class="muted">${esc(String(j.symbol || "").toUpperCase())}</span>
        ${(j.categories || []).filter(Boolean).slice(0, 5).map((x) => `<span class="badge">${esc(x)}</span>`).join("")}
      </div>
      <div class="d-stats">${[
        ["Valor de mercado", bothBig(U(md.market_cap))],
        ["Valor totalmente diluído", bothBig(U(md.fully_diluted_valuation))],
        ["Volume 24h", bothBig(U(md.total_volume))],
        ["Máx. / mín. 24h", `${price(U(md.high_24h), "USD")}<div class="sub2">${price(U(md.low_24h), "USD")}</div>`],
      ].map(statBox).join("")}</div>
      <div class="info-grid">
        <div class="info-box">
          <h3>Fornecimento</h3>
          <div class="kv"><span>Em circulação</span><b>${units(circ)} ${esc(String(j.symbol || "").toUpperCase())}</b></div>
          <div class="kv"><span>Fornecimento total</span><b>${units(tot)}</b></div>
          <div class="kv"><span>Fornecimento máximo</span><b>${md.max_supply_infinite ? "∞ sem limite" : units(max)}</b></div>
          ${circPct ? `<div class="bar"><i style="width:${Math.min(100, circPct * 100).toFixed(1)}%;background:var(--accent)"></i></div><div class="muted small">${(circPct * 100).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}% do ${max ? "máximo" : "total"} já está em circulação</div>` : ""}
        </div>
        <div class="info-box">
          <h3>Recordes de preço</h3>
          <div class="kv"><span>Máxima histórica</span><b>${bothPx(U(md.ath))}</b></div>
          <div class="kv"><span>em</span><b>${dt(U(md.ath_date))} <span class="pct ${cls(U(md.ath_change_percentage))}">${U(md.ath_change_percentage) != null ? pct(U(md.ath_change_percentage) / 100) + " desde lá" : ""}</span></b></div>
          <div class="kv"><span>Mínima histórica</span><b>${bothPx(U(md.atl))}</b></div>
          <div class="kv"><span>em</span><b>${dt(U(md.atl_date))} <span class="pct ${cls(U(md.atl_change_percentage))}">${U(md.atl_change_percentage) != null ? pct(U(md.atl_change_percentage) / 100) + " desde lá" : ""}</span></b></div>
        </div>
        <div class="info-box">
          <h3>Variação do preço</h3>
          ${changes.map(([k, v]) => `<div class="kv"><span>${k}</span><b class="pct ${cls(v)}">${v != null ? pct(v / 100) : "—"}</b></div>`).join("")}
          ${j.genesis_date ? `<div class="kv"><span>Lançamento</span><b>${dt(j.genesis_date)}</b></div>` : ""}
          ${j.hashing_algorithm ? `<div class="kv"><span>Algoritmo</span><b>${esc(j.hashing_algorithm)}</b></div>` : ""}
        </div>
      </div>
      <h3>Links</h3>
      <div class="links">
        ${(L.homepage || []).filter(Boolean).slice(0, 1).map((u) => linkBtn(u, "Site do projeto")).join("")}
        ${linkBtn(L.whitepaper, "Whitepaper")}
        ${(L.blockchain_site || []).filter(Boolean).slice(0, 4).map((u) => linkBtn(u, "Explorador: " + u.replace(/^https?:\/\/(www\.)?/, "").split("/")[0])).join("")}
        ${(L.repos_url?.github || []).slice(0, 1).map((u) => linkBtn(u, "GitHub")).join("")}
        ${L.twitter_screen_name ? linkBtn(`https://x.com/${L.twitter_screen_name}`, "X (Twitter)") : ""}
        ${linkBtn(L.subreddit_url, "Reddit")}
        ${L.telegram_channel_identifier ? linkBtn(`https://t.me/${L.telegram_channel_identifier}`, "Telegram") : ""}
        ${linkBtn(`https://www.coingecko.com/pt/moedas/${slug}`, "CoinGecko")}
        ${linkBtn(`https://coinmarketcap.com/currencies/${slugify(j.name)}/`, "CoinMarketCap")}
      </div>
      ${contracts.length ? `<h3>Endereços do contrato</h3><div class="contracts">${contracts.slice(0, 8).map(([net, v]) => `
        <div class="kv"><span>${esc(net.replace(/-/g, " "))}</span><b><span class="cp mono">${esc(v.contract_address)}</span>
        <button type="button" class="btn small ghost" data-copy="${esc(v.contract_address)}" title="Copiar">Copiar</button>
        ${EXPLORER[net] ? linkBtn(EXPLORER[net] + v.contract_address, "ver") : ""}</b></div>`).join("")}</div>` : ""}
      ${desc ? `<h3>Sobre</h3><details class="about"><summary>${esc(desc.slice(0, 320))}${desc.length > 320 ? "… <span class='lnk'>ler mais</span>" : ""}</summary><p>${esc(desc.slice(320))}</p></details>` : ""}
      <p class="muted small">Dados do CoinGecko · atualizados ${ago(md.last_updated || j.last_updated)}.</p>`;
  } catch (e) {
    el.dataset.for = "";
    el.innerHTML = `<p class="err">${esc(e.message || e)}</p>`;
  }
}
async function renderInfoB3(el, sym) {
  const { data, error } = await sb.functions.invoke("quotes", { body: { info: sym }, region: REGION });
  if (error || !data?.info) throw new Error("Não consegui buscar os dados desta ação agora.");
  const i = data.info;
  const fromAth = i.ath && i.price ? i.price / i.ath - 1 : null;
  el.innerHTML = `
    <div class="info-head"><b>${esc(i.name || sym)}</b> <span class="muted">${esc(sym)} · ${esc(i.exchange || "B3")}</span></div>
    <div class="d-stats">${[
      ["Preço", `${price(i.price, "BRL")}<div class="sub2">${price(i.price && rate() ? i.price / rate() : null, "USD")}</div>`],
      ["Máx. / mín. do dia", `${price(i.dayHigh, "BRL")}<div class="sub2">${price(i.dayLow, "BRL")}</div>`],
      ["Máx. / mín. 52 semanas", `${price(i.w52High, "BRL")}<div class="sub2">${price(i.w52Low, "BRL")}</div>`],
      ["Volume do dia", units(i.volume)],
    ].map(statBox).join("")}</div>
    <div class="info-grid">
      <div class="info-box">
        <h3>Recordes desde 2009 (fechamento mensal)</h3>
        <div class="kv"><span>Maior fechamento</span><b>${price(i.ath, "BRL")}</b></div>
        <div class="kv"><span>em</span><b>${i.athDate ? new Date(i.athDate * 1000).toLocaleDateString("pt-BR", { month: "long", year: "numeric" }) : "—"} <span class="pct ${cls(fromAth)}">${fromAth != null ? pct(fromAth) + " desde lá" : ""}</span></b></div>
        <div class="kv"><span>Menor fechamento</span><b>${price(i.atl, "BRL")}</b></div>
        <div class="kv"><span>em</span><b>${i.atlDate ? new Date(i.atlDate * 1000).toLocaleDateString("pt-BR", { month: "long", year: "numeric" }) : "—"}</b></div>
      </div>
      <div class="info-box">
        <h3>Variação</h3>
        ${[["1 mês", i.r1m], ["12 meses", i.r1y], ["5 anos", i.r5y]].map(([k, v]) => `<div class="kv"><span>${k}</span><b class="pct ${cls(v)}">${v != null ? pct(v) : "—"}</b></div>`).join("")}
        ${i.first ? `<div class="kv"><span>Histórico desde</span><b>${new Date(i.first * 1000).getFullYear()}</b></div>` : ""}
      </div>
    </div>
    <h3>Links</h3>
    <div class="links">
      ${linkBtn(`https://statusinvest.com.br/acoes/${sym.toLowerCase()}`, "Status Invest (indicadores e dividendos)")}
      ${linkBtn(`https://investidor10.com.br/acoes/${sym.toLowerCase()}/`, "Investidor10")}
      ${linkBtn(`https://br.tradingview.com/symbols/BMFBOVESPA-${sym}/`, "TradingView")}
      ${linkBtn(`https://finance.yahoo.com/quote/${sym}.SA`, "Yahoo Finance")}
      ${/^PETR/.test(sym) ? linkBtn("https://www.investidorpetrobras.com.br/", "Relações com investidores") : ""}
    </div>
    <p class="muted small">Cotação com atraso de ~15 min (Yahoo Finance).</p>`;
}

// movimentações
function renderMovs() {
  const sel = $("#mov-wallet");
  const cur = sel.value;
  sel.innerHTML = `<option value="">Todas as carteiras</option>` + S.wallets.map((w) => `<option value="${w.id}">${esc(w.label)}</option>`).join("");
  sel.value = cur;
  const dir = $("#mov-dir").value;
  const q = $("#mov-q").value.trim().toUpperCase();
  const prices = Object.fromEntries(cryptoRows().map((r) => [r.sym, r.price]));
  const list = S.txs.filter((t) => (!cur || t.wallet_id === cur) && (!dir || t.direction === dir) && (!q || (t.symbol || "").toUpperCase().includes(q)));
  const dname = { in: "Entrada", out: "Saída", self: "Interna", trade: "Troca", buy: "Compra", sell: "Venda" };
  $("#movs-table").innerHTML =
    `<tr><th>Data</th><th>Tipo</th><th>Ativo</th><th>Quantidade</th><th class="hide-sm">Valor hoje</th><th class="hide-sm">Carteira</th><th class="hide-sm">Contraparte</th><th></th></tr>` +
    (list
      .map((t) => {
        const p = livePrice((t.symbol || "").toUpperCase(), prices[(t.symbol || "").toUpperCase()]);
        const v = p != null && t.amount != null ? p * Number(t.amount) : null;
        const peer = swapPeer(t);
        let cp = t.counterparty ? (t.counterparty.length > 26 && !t.quote_asset ? t.counterparty.slice(0, 10) + "…" + t.counterparty.slice(-8) : t.counterparty) : "";
        if (peer) cp = `troca ${t.direction === "in" ? "por" : "em"} ${qty(Number(peer.amount))} ${peer.symbol}`;
        if (t.quote_asset) cp += ` · ${qty(Number(t.quote_amount))} ${t.quote_asset}`;
        return `<tr>
          <td>${t.ts ? new Date(t.ts).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }) : "—"}</td>
          <td><span class="${t.direction === "in" || t.direction === "buy" ? "up" : t.direction === "out" || t.direction === "sell" ? "down" : ""}">${peer ? (t.direction === "in" ? "Troca (entrou)" : "Troca (saiu)") : dname[t.direction] || t.direction}</span></td>
          <td><div class="asset sm">${icon((t.symbol || "?").toUpperCase(), "crypto", isSpamSym(t.symbol))}<div><b>${esc(t.symbol || "")}</b><div class="nets-small">${esc(NET[t.network] || t.network)}</div></div></div></td>
          <td>${qty(Number(t.amount))}</td>
          <td class="hide-sm">${dualUsd(v)}</td>
          <td class="hide-sm">${esc(t.source)}</td>
          <td class="hide-sm"><span class="nets-small cp" title="${esc(t.counterparty || "")}">${esc(cp)}</span></td>
          <td>${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noopener">ver ↗</a>` : ""}</td>
        </tr>`;
      })
      .join("") || `<tr><td colspan="8" class="empty">Sem movimentações ainda.</td></tr>`);
}

// cadastros
const HINTS = {
  evm: "Endereço 0x… da MetaMask (ou da conta Ethereum do Trezor). O mesmo endereço vale para todas as redes marcadas abaixo.",
  btc: "Cole a chave pública da conta (zpub…, ypub…, xpub… ou o descritor tr(…) da conta Taproot do Trezor Suite). Um endereço bc1… avulso também funciona. A chave pública só permite ver saldos.",
  cardano: "Endereço addr1… ou o endereço de stake stake1… (pega todos os endereços da carteira).",
  polkadot: "Endereço Polkadot (começa com 1…). Soma a rede principal e o Asset Hub.",
  multiversx: "Endereço MultiversX (antiga Elrond; app Maiar/xPortal): começa com erd1 e tem 62 caracteres. Um endereço 0x da MetaMask, mesmo criado com as mesmas palavras, é outra conta e não serve aqui. Onde achar: no xPortal (Receber), ou no histórico de saques de EGLD da Binance (endereço de destino). Lê EGLD, EGLD em staking, tokens e até 2.000 transferências.",
  solana: "Endereço Solana (letras e números, 32 a 44 caracteres, sem 0x — copie em Receber › Solana na Trust/Phantom). Lê SOL, tokens e as últimas 300 transações.",
  binance: "Não precisa de endereço: usa a chave só de leitura guardada no Supabase.",
};
function renderWalletForm() {
  const k = $("#w-kind").value;
  $("#w-hint").textContent = HINTS[k];
  $("#w-addr-wrap").classList.toggle("hidden", k === "binance");
  $("#w-address").placeholder = { evm: "0x…", btc: "zpub… ou bc1…", cardano: "addr1… ou stake1…", polkadot: "1…", solana: "Ex.: 7xKX…", multiversx: "erd1…" }[k] || "";
  $("#w-nets").innerHTML = k === "evm"
    ? EVM_NETS.map((n) => `<label><input type="checkbox" value="${n}" ${EVM_DEFAULT.includes(n) ? "checked" : ""}/> ${NET[n]}</label>`).join("")
    : "";
}
// ------------------------------------------------------------------ backup (arquivo no seu aparelho)
const bkLast = () => { try { return Number(localStorage.getItem("bkLast") || 0); } catch { return 0; } };
function renderBackupBox() {
  const last = bkLast(), days = last ? Math.floor((Date.now() - last) / DAY) : null;
  $("#bk-last").innerHTML = last ? `último: ${new Date(last).toLocaleDateString("pt-BR")}${days > 30 ? ' <span class="badge warn">faz mais de 30 dias</span>' : ""}` : '<span class="badge warn">nenhum ainda</span>';
  $("#backup-box").innerHTML = `
    <p class="muted small">Baixa num arquivo tudo o que o app guarda (${Object.keys(BK_TABLES).length} tabelas): carteiras, saldos, movimentações, histórico da Binance, preços médios, fluxos de rentabilidade, metas, fotos diárias e o registro de atualizações. Cada tabela vai com a quantidade de linhas e uma impressão digital (SHA-256) para conferir depois. As chaves da Binance e do Resend <b>não</b> vão no arquivo. Os endereços das carteiras vão: por isso dá para proteger com senha.</p>
    <div class="row-flex">
      <input id="bk-pass" type="password" autocomplete="new-password" placeholder="Senha do arquivo (opcional, recomendada)" />
      <button class="btn" type="button" id="bk-go">Baixar backup</button>
    </div>
    <p class="muted small">Guarde o arquivo fora do celular (Google Drive, pendrive…). Sem a senha, o arquivo protegido não abre — ninguém consegue recuperar. A senha é sua: digite-a só aqui, no seu aparelho; nunca a mande por chat ou e-mail.</p>
    <details class="bk-check"><summary>Conferir um backup</summary>
      <p class="muted small">Abre o arquivo aqui mesmo no aparelho (nada é enviado), confere cada tabela pela impressão digital e compara com o que está no banco agora.</p>
      <div class="row-flex"><input id="bk-file" type="file" accept=".json,application/json" /><input id="bk-pass2" type="password" autocomplete="off" placeholder="Senha do arquivo (se tiver)" /><button class="btn small" type="button" id="bk-check">Conferir</button></div>
      <div id="bk-result"></div>
    </details>`;
  $("#bk-go").onclick = doBackup;
  $("#bk-check").onclick = checkBackup;
}
async function readTable(t) {
  return allRows(() => BK_TABLES[t].reduce((q, c) => q.order(c), sb.from(t).select("*")));
}
async function doBackup() {
  const btn = $("#bk-go");
  btn.disabled = true;
  try {
    const tables = {};
    for (const t of Object.keys(BK_TABLES)) {
      btn.textContent = `Lendo ${t}…`;
      const { data, error } = await readTable(t);
      if (error) throw new Error(`${t}: ${error.message}`);
      tables[t] = data;
    }
    btn.textContent = "Montando arquivo…";
    const obj = await buildBackup(tables);
    const pass = $("#bk-pass").value;
    let name = `carteira-backup-${new Date().toISOString().slice(0, 10)}`;
    const text = pass ? await encryptBackup(obj, pass) : JSON.stringify(obj);
    name += pass ? "-protegido.json" : ".json";
    // confere o próprio arquivo antes de entregar (abre, decifra e compara as impressões digitais)
    const chk = await openBackup(text, pass);
    if (!chk.integro || !chk.completo) throw new Error("o arquivo gerado não passou na conferência");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
    try { localStorage.setItem("bkLast", String(Date.now())); } catch { /* navegador sem armazenamento */ }
    const n = Object.values(tables).reduce((x, r) => x + r.length, 0);
    toast(`Backup pronto e conferido: ${n.toLocaleString("pt-BR")} registros em ${name}`);
    $("#bk-pass").value = "";
  } catch (e) {
    toast(`Não consegui gerar o backup: ${esc(e.message || e)}`, "err");
  } finally {
    btn.disabled = false;
    renderBackupBox();
  }
}
async function checkBackup() {
  const f = $("#bk-file").files?.[0], out = $("#bk-result");
  if (!f) { out.innerHTML = '<p class="err small">Escolha o arquivo do backup.</p>'; return; }
  out.innerHTML = '<p class="muted small">Conferindo…</p>';
  try {
    const { backup, conferencia, cifrado, integro, completo, faltando } = await openBackup(await f.text(), $("#bk-pass2").value);
    $("#bk-pass2").value = "";
    const now = {}, semConta = [];
    for (const t of new Set([...Object.keys(backup.tabelas), ...faltando])) {
      if (!BK_TABLES[t]) continue;
      const { count, error } = await sb.from(t).select("*", { count: "exact", head: true });
      if (error || count == null) semConta.push(t); else now[t] = count;
    }
    // só afirma "mesmas quantidades" se TODAS as contagens vieram; quantidade igual não prova conteúdo igual
    const igual = !semConta.length && !faltando.length && conferencia.every((c) => now[c.tabela] === c.linhas);
    const line = (ok, yes, no) => `<li class="${ok ? "up" : "err"}">${ok ? "✓" : "✗"} ${ok ? yes : no}</li>`;
    out.innerHTML = `<ul class="bk-verdict">
        ${line(integro, "Íntegro: cada tabela bate com a impressão digital registrada.", `Não íntegro: ${conferencia.filter((c) => c.ok !== true).map((c) => esc(c.tabela)).join(", ")} não bate(m) com o manifesto.`)}
        ${line(completo, "Completo: todas as tabelas da versão estão no arquivo.", `Incompleto: falta(m) ${faltando.map(esc).join(", ")}.`)}
        <li class="muted">${semConta.length ? `? Não foi possível conferir com o banco: ${semConta.map(esc).join(", ")}.` : igual ? "= Mesmas quantidades de linhas do banco agora (isso não prova que o conteúdo é igual)." : "≠ Quantidades diferentes do banco agora (normal se o backup é de outro dia)."}</li>
        <li class="muted small">${cifrado ? "Protegido por senha: qualquer alteração no arquivo impede abrir." : "Sem senha: a conferência pega corrupção acidental, mas alguém poderia alterar dados e manifesto juntos."}</li>
      </ul>
      <p class="muted small">Gerado em ${new Date(backup.gerado_em).toLocaleString("pt-BR")}.</p>
      <div class="table-wrap"><table class="assets"><tr><th>Tabela</th><th>No arquivo</th><th>No banco agora</th><th>Impressão digital</th></tr>
      ${[...conferencia, ...faltando.map((t) => ({ tabela: t, linhas: null, ok: "falta" }))].map((c) => `<tr><td>${esc(c.tabela)}</td><td>${c.linhas != null ? c.linhas.toLocaleString("pt-BR") : '<span class="down">ausente</span>'}</td><td>${now[c.tabela] != null ? now[c.tabela].toLocaleString("pt-BR") : semConta.includes(c.tabela) ? '<span class="err">não conferido</span>' : "—"}</td><td>${c.ok === true ? '<span class="up">ok</span>' : c.ok === false ? '<span class="down">diferente</span>' : c.ok === "falta" ? '<span class="down">falta</span>' : '<span class="muted">sem manifesto</span>'}</td></tr>`).join("")}
      </table></div>`;
  } catch (e) {
    out.innerHTML = `<p class="err small">✗ ${esc(e.message || e)}</p>`;
  }
}
// registro das últimas atualizações (saldos e histórico)
async function renderRuns() {
  const { data } = await sb.from("sync_runs").select("fn,started_at,ms,ok,summary").order("started_at", { ascending: false }).limit(12);
  const nm = { sync: "Saldos", historico: "Histórico Binance / preço médio" };
  $("#runs-box").innerHTML = !data?.length ? '<p class="muted small">Ainda sem registros.</p>' : `<div class="table-wrap"><table class="assets">
    <tr><th>Quando</th><th>O quê</th><th>Resultado</th><th class="hide-sm">Tempo</th></tr>
    ${data.map((r) => {
      const bad = (r.summary?.carteiras || []).filter((c) => !c.ok);
      const warn = [...(r.summary?.carteiras || []).filter((c) => c.ok && c.e), ...(r.summary?.aviso ? [{ c: "Histórico", e: r.summary.aviso }] : [])];
      const det = !r.ok || warn.length ? esc(r.summary?.erro || [...bad, ...warn].map((c) => `${c.c}: ${c.e || "erro"}`).join("; ") || "erro") : r.fn === "historico" ? `${r.summary?.alienacoes ?? "—"} vendas/trocas · ${r.summary?.transferencias ? r.summary.transferencias.para_carteira + r.summary.transferencias.da_carteira + r.summary.transferencias.entre_corretoras + " transferências entre contas suas" : ""}` : `${(r.summary?.carteiras || []).length} carteira(s)`;
      return `<tr><td>${new Date(r.started_at).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}</td><td>${nm[r.fn] || r.fn}</td><td><span class="${r.ok && !warn.length ? "up" : "down"}">${r.ok && !warn.length ? "ok" : !bad.length && warn.length ? "parcial" : "falhou"}</span><div class="nets-small">${det}</div></td><td class="hide-sm">${r.ms != null ? (r.ms / 1000).toFixed(1).replace(".", ",") + " s" : "—"}</td></tr>`;
    }).join("")}</table></div>`;
}
function renderCadastros() {
  renderNotifyBox();
  renderBackupBox();
  renderRuns().catch(() => {});
  // o botão avulso da Crypto.com só aparece até a carteira existir (depois fica na própria carteira)
  $("#cdc-hint")?.classList.toggle("hidden", S.wallets.some((w) => w.kind === "cryptocom"));
  $("#wallet-list").innerHTML = S.wallets
    .map((w) => {
      const n = S.holdings.filter((h) => h.wallet_id === w.id);
      const v = n.reduce((s, h) => s + Number(h.value_usd || 0), 0);
      const last = n.reduce((m, x) => (x.updated_at > m ? x.updated_at : m), "");
      return `<div class="item ${w.active ? "" : "off"}">
        <span class="badge">${KIND[w.kind]}</span>
        <div class="grow"><b>${esc(w.label)}</b> <span class="muted small">${money(toCcy(v))}${last ? " · " + ago(last) : ""}</span>
          <div class="addr">${esc(w.address || "chave guardada no Supabase")}${w.kind === "evm" ? " · " + (w.networks || []).map((x) => NET[x] || x).join(", ") : ""}</div>
          ${S.syncStatus[w.id] ? `<div class="small ${S.syncStatus[w.id].ok ? "up" : "err"}">${S.syncStatus[w.id].ok ? "✓ atualizado agora" : "✗ " + esc(S.syncStatus[w.id].msg)}</div>` : ""}</div>
        <button class="btn small" data-act="sync" data-id="${w.id}">Atualizar</button>
        ${w.kind === "cryptocom" ? `<button class="btn small" data-act="cdc" data-id="${w.id}">Importar extrato (CSV)</button>` : ""}
        ${w.kind === "binance" ? `<button class="btn small" data-act="hist" data-id="${w.id}">Importar histórico</button><button class="btn small" data-act="csv" data-id="${w.id}" title="Para operações antigas que a API da Binance não devolve">Importar extrato (CSV)</button>` : ""}
        <button class="btn small ghost" data-act="rename" data-id="${w.id}">Renomear</button>
        <button class="btn small ghost" data-act="toggle" data-id="${w.id}">${w.active ? "Desativar" : "Ativar"}</button>
        <button class="btn small ghost danger" data-act="del" data-id="${w.id}">Excluir</button>
      </div>`;
    })
    .join("") || '<p class="muted">Nenhuma carteira cadastrada.</p>';

  const kindName = { b3: "B3", renda_fixa: "Renda fixa", outro: "Outro" };
  $("#manual-list").innerHTML = S.manual
    .map((a) => `<div class="item">
        <span class="badge">${kindName[a.kind]}</span>
        <div class="grow"><b>${esc(a.symbol)}</b> <span class="muted small">${esc(a.name || "")}</span>
          <div class="addr">${a.kind === "b3" ? `${qty(Number(a.quantity))} × ${price(Number(a.avg_price || 0), a.currency)}` : money(a.current_value ?? null, a.currency)}${a.start_date ? " · desde " + fmtDate(a.start_date) : " · sem data"} · ${opsOf(a.id).length} operação(ões)${a.notes ? " · " + esc(a.notes) : ""}</div></div>
        <button class="btn small" data-mact="ops" data-id="${a.id}">Operações</button>
        <button class="btn small ghost" data-mact="edit" data-id="${a.id}">Editar</button>
        <button class="btn small ghost danger" data-mact="del" data-id="${a.id}">Excluir</button>
      </div>`)
    .join("") || '<p class="muted">Nenhum ativo cadastrado.</p>';
}

// ------------------------------------------------------------------ Bitcoin: primeira leitura pelo navegador
// (os servidores públicos de Bitcoin limitam muito as consultas vindas de servidores na nuvem;
// do seu navegador a varredura é rápida. Depois disso o servidor só confere os endereços já conhecidos.)
const BTC_VERS = { xpub: 0x0488b21e, ypub: 0x049d7cb2, zpub: 0x04b24746 };
function parseBtc(input) {
  const s = input.trim();
  const m = s.match(/([xyz]pub[1-9A-HJ-NP-Za-km-z]{100,})/);
  if (!m) return null;
  const key = m[1];
  if (/^tr\(/i.test(s)) return { key, type: "p2tr" };
  if (/^sh\(wpkh/i.test(s)) return { key, type: "p2sh-p2wpkh" };
  if (/^wpkh\(/i.test(s)) return { key, type: "p2wpkh" };
  if (/^pkh\(/i.test(s)) return { key, type: "p2pkh" };
  const p = key.slice(0, 4);
  return { key, type: p === "zpub" ? "p2wpkh" : p === "ypub" ? "p2sh-p2wpkh" : "p2pkh" };
}
async function btcDiscover(w, onProgress) {
  const parsed = parseBtc(w.address || "");
  if (!parsed) return;
  const [{ HDKey }, btc] = await Promise.all([
    import("https://cdn.jsdelivr.net/npm/@scure/bip32@1.6.2/+esm"),
    import("https://cdn.jsdelivr.net/npm/@scure/btc-signer@1.6.0/+esm"),
  ]);
  const hd = HDKey.fromExtendedKey(parsed.key, { private: 0, public: BTC_VERS[parsed.key.slice(0, 4)] });
  const addr = (pub) =>
    parsed.type === "p2wpkh" ? btc.p2wpkh(pub).address
    : parsed.type === "p2sh-p2wpkh" ? btc.p2sh(btc.p2wpkh(pub)).address
    : parsed.type === "p2tr" ? btc.p2tr(pub.slice(1)).address
    : btc.p2pkh(pub).address;
  const get = async (a, tries = 4) => {
    for (let i = 0; i < tries; i++) {
      const r = await fetch(`https://mempool.space/api/address/${a}`).catch(() => null);
      if (r?.ok) return r.json();
      await new Promise((ok) => setTimeout(ok, 700 * (i + 1)));
    }
    throw new Error("mempool.space não respondeu");
  };
  const used = [];
  for (const chain of [0, 1]) {
    const node = hd.deriveChild(chain);
    let idx = 0, gap = 0;
    while (gap < 20 && idx < 2000) {
      const batch = Array.from({ length: 10 }, (_, k) => ({ idx: idx + k, address: addr(node.deriveChild(idx + k).publicKey) }));
      idx += 10;
      const res = [];
      for (let i = 0; i < batch.length; i += 5) res.push(...(await Promise.all(batch.slice(i, i + 5).map(async (b) => ({ ...b, d: await get(b.address) })))));
      for (const b of res) {
        const n = b.d.chain_stats.tx_count + b.d.mempool_stats.tx_count;
        if (n > 0) { used.push({ chain, idx: b.idx, address: b.address }); gap = 0; } else gap++;
      }
      onProgress?.(`${w.label}: ${used.length} endereço(s) com uso encontrados (verificados ${chain ? "troco" : "recebimento"} até o nº ${idx})`);
    }
  }
  const meta = { type: parsed.type, used, at: new Date().toISOString(), via: "navegador" };
  const { error } = await sb.from("wallets").update({ meta }).eq("id", w.id);
  if (error) throw error;
  w.meta = meta;
}

// ------------------------------------------------------------------ sincronização
// avisos flutuantes (sempre visíveis, no canto da tela)
function toast(html, kind = "ok", ms = 7000) {
  let box = $("#toasts");
  if (!box) { box = document.createElement("div"); box.id = "toasts"; document.body.appendChild(box); }
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.innerHTML = `<div class="t-body">${html}</div><button type="button" class="t-x" aria-label="Fechar">×</button>`;
  el.querySelector(".t-x").onclick = () => el.remove();
  box.appendChild(el);
  if (ms) setTimeout(() => el.classList.add("out"), ms);
  if (ms) setTimeout(() => el.remove(), ms + 400);
  return el;
}
S.syncStatus = {};
S.syncing = new Set();
async function runSync(walletId, wbtn) {
  // não dispara a mesma atualização duas vezes ao mesmo tempo (toque duplo / evento repetido)
  const key = walletId || "*";
  if (S.syncing.has(key) || S.syncing.has("*")) return;
  S.syncing.add(key);
  try { return await runSyncInner(walletId, wbtn); } finally { S.syncing.delete(key); }
}
async function runSyncInner(walletId, wbtn) {
  if (wbtn) { wbtn.disabled = true; wbtn.textContent = "Atualizando…"; }
  const wait = toast(walletId ? `Atualizando <b>${esc(S.wallets.find((w) => w.id === walletId)?.label || "carteira")}</b>…` : "Atualizando todas as carteiras… pode levar até um minuto.", "info", 0);
  const btn = $("#sync");
  btn.disabled = true;
  btn.textContent = "Atualizando…";
  const rep = reportBox();
  rep.classList.remove("hidden");
  rep.innerHTML = '<span class="muted">Consultando blockchains e corretoras… pode levar até um minuto.</span>';
  try {
    const btcs = S.wallets.filter((w) => w.active && w.kind === "btc" && parseBtc(w.address || "") && (walletId ? w.id === walletId : !w.meta?.used));
    for (const w of btcs) {
      await btcDiscover(w, (t) => (rep.innerHTML = `<span class="muted">Lendo o Bitcoin pelo navegador… ${esc(t)}</span>`)).catch((e) => console.warn(e));
    }
    rep.innerHTML = '<span class="muted">Consultando blockchains e corretoras… pode levar até um minuto.</span>';
    const { data, error } = await sb.functions.invoke("sync", { body: walletId ? { wallet_id: walletId } : {}, region: REGION });
    if (error) {
      let msg = error.message;
      try { msg = (await error.context.json()).erro || msg; } catch { /* */ }
      throw new Error(msg);
    }
    const lines = (data.carteiras || [])
      .map((c) => c.ok ? `<div>${c.aviso ? "⚠" : "✓"} <b>${esc(c.carteira)}</b> <span class="muted">${c.ativos} ativo(s), ${c.movimentacoes} movimentação(ões)${c.leitura ? ` — ${c.leitura.lidas} de ${c.leitura.listadas} transação(ões) lidas` : ""}</span>${c.aviso ? `<div class="muted small">${esc(c.aviso)}</div>` : ""}</div>`
        : c.erro ? `<div class="err">✗ <b>${esc(c.carteira)}</b>: ${esc(c.erro)}</div>` : `<div class="muted">${esc(c.carteira)}: ${esc(c.aviso)}</div>`)
      .join("") || '<span class="muted">Nenhuma carteira ativa.</span>';
    rep.innerHTML = lines;
    for (const c of data.carteiras || []) {
      const w = S.wallets.find((x) => x.label === c.carteira);
      if (w && (c.ok || c.erro)) S.syncStatus[w.id] = { ok: !!c.ok, msg: c.ok ? `${c.ativos} ativo(s)` : c.erro, at: Date.now() };
    }
    const errs = (data.carteiras || []).filter((c) => c.erro);
    wait.remove();
    if (errs.length) toast(`<b>${errs.length} carteira(s) com problema</b>${errs.map((c) => `<div>✗ ${esc(c.carteira)}: ${esc(c.erro)}</div>`).join("")}`, "err", 15000);
    else toast(`✓ <b>Saldos atualizados</b> (${(data.carteiras || []).length} carteira(s)).`, "ok");
    const warns = (data.carteiras || []).filter((c) => c.aviso);
    if (warns.length) toast(`<b>Leitura incompleta</b>${warns.map((c) => `<div>⚠ ${esc(c.carteira)}: ${esc(c.aviso)}</div>`).join("")}`, "err", 15000);
    await loadAll();
    if (!S.bkNag && Date.now() - bkLast() > 30 * DAY) { S.bkNag = true; toast("💾 Faz tempo que você não baixa um <b>backup</b> dos dados. Está em <b>Cadastros → Backup dos seus dados</b>.", "ok", 12000); }
    // compras e vendas da Binance vêm por outra consulta (mais lenta): roda em segundo plano
    if (!walletId || S.wallets.find((w) => w.id === walletId)?.kind === "binance") bgHistorico();
  } catch (e) {
    rep.innerHTML = `<div class="err">Erro: ${esc(e.message)}</div>`;
    wait.remove();
    toast(`✗ <b>Não deu para atualizar</b>: ${esc(e.message)}`, "err", 15000);
  } finally {
    btn.disabled = false;
    btn.textContent = "Atualizar saldos";
    if (wbtn) { wbtn.disabled = false; wbtn.textContent = "Atualizar"; }
    renderCadastros();
  }
}

// o quadro de avisos aparece na aba que estiver aberta
function reportBox() {
  const rep = $("#sync-report");
  const vis = [...document.querySelectorAll("main.tab")].find((m) => !m.classList.contains("hidden"));
  if (vis && !vis.contains(rep)) {
    if (vis.id === "tab-painel") $(".hero").after(rep);
    else vis.prepend(rep);
  }
  return rep;
}

// ------------------------------------------------------------------ extrato CSV da Binance
// Binance → Carteira → Histórico de transações → Gerar todos os extratos (máx. 12 meses por arquivo)
// Colunas: User_ID, UTC_Time, Account, Operation, Coin, Change, Remark
function parseCSV(text) {
  const rows = [];
  let row = [], cur = "", q = false;
  text = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === "," || c === ";") { row.push(cur); cur = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cur); cur = "";
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
    } else cur += c;
  }
  row.push(cur);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows;
}
function csvDate(s) {
  s = s.trim();
  let m;
  if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/))) return Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  if ((m = s.match(/^(\d{2})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?/))) return Date.UTC(2000 + +m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2})(?::(\d{2}))?/))) return Date.UTC(+m[3], m[2] - 1, +m[1], +m[4], +m[5], +(m[6] || 0));
  const t = Date.parse(s + "Z");
  return isNaN(t) ? null : t;
}
// lê .csv, .xlsx ou .zip (com .csv/.xlsx dentro) e devolve uma lista de tabelas (linhas de células)
async function readTables(file) {
  const name = file.name.toLowerCase();
  const buf = new Uint8Array(await file.arrayBuffer());
  if (name.endsWith(".zip") || (buf[0] === 0x50 && buf[1] === 0x4b && !name.endsWith(".xlsx"))) {
    const { unzipSync } = await import("https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js");
    const files = unzipSync(buf);
    const out = [];
    for (const [n, data] of Object.entries(files)) {
      if (/\.(csv|xlsx)$/i.test(n) && !n.startsWith("__MACOSX")) out.push(...(await readTables(new File([data], n))));
    }
    return out;
  }
  if (name.endsWith(".xlsx") || name.endsWith(".xls")) {
    const XLSX = await import("https://cdn.jsdelivr.net/npm/xlsx@0.18.5/+esm");
    const wb = XLSX.read(buf, { type: "array" });
    return wb.SheetNames.map((sn) => XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true, defval: "" }));
  }
  return [parseCSV(new TextDecoder().decode(buf))];
}
const norm = (x) => String(x ?? "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
const HEAD = {
  t: ["utc_time", "time", "date", "date_utc", "horario_utc", "hora_utc", "data_utc", "data", "horario", "tempo_utc", "tempo", "hora", "data_hora"],
  a: ["account", "conta"],
  o: ["operation", "operacao", "tipo", "type"],
  c: ["coin", "moeda", "asset", "ativo", "criptomoeda"],
  v: ["change", "alteracao", "alterar", "mudanca", "variacao", "quantidade", "amount", "valor"],
  r: ["remark", "observacao", "obs", "comentario"],
};
const FIATS = new Set(["BRL", "USD", "EUR"]);
const isCash = (c) => STABLE.has(c) || FIATS.has(c);
// Classifica as linhas do "Histórico de transações" da Binance.
// all: [{ ts (UTC ms), acc, op, coin, v }]; api: trades que já vieram pela API
function classifyStatement(all, api) {
  const FUT = /futures|futuros|margin|margem/i;
  const SKIP = /transfer between|transfer[eê]ncia entre|subscription|redemption|subscri[cç][aã]o|resgate|slot auction staking|launchpad subscribe|savings purchase|savings principal|staking purchase|main account|funding account|isolated/i;
  const INCOME = /interest|reward|airdrop|launchpool|launchpad token distribution|^distribution|cashback|commission|bonus|dividend|voucher|campaign|mining|juros|recompensa|rendimento|b[oô]nus|comiss[aã]o/i;
  const MOVE_IN = /^deposit$|crypto deposit|fiat deposit|^dep[oó]sito/i;
  const MOVE_OUT = /^withdraw|crypto withdraw|fiat withdraw|^saque|^retirada/i;
  const FEE = /fee|taxa/i;
  const month = (ts) => new Date(ts).toISOString().slice(0, 7);
  const mDate = (ym) => new Date(ym + "-28T12:00:00Z").toISOString();
  const agg = (m, k, v) => m.set(k, (m.get(k) || 0) + v);
  const lastTs = new Map(); // data do último lançamento de cada mês agrupado
  const aggM = (m, coin, ts, v, kind) => { const k = `${coin}|${month(ts)}`; agg(m, k, v); lastTs.set(kind + k, Math.max(lastTs.get(kind + k) || 0, ts)); };
  const groups = new Map(), income = new Map(), fut = new Map(), fees = new Map();
  const txs = [], trades = [], futures = [];
  const futIds = new Map();
  let moves = 0, other = 0, dupes = 0;
  for (const r of all) {
    if (FUT.test(r.acc)) {
      if (!/transfer/i.test(r.op)) aggM(fut, r.coin, r.ts, r.v, "fut");
      const kind = /realized|realizado/i.test(r.op) ? "pnl" : /funding/i.test(r.op) ? "funding" : /insurance|seguro/i.test(r.op) ? "insurance"
        : /transfer/i.test(r.op) ? "transfer" : /fee|taxa/i.test(r.op) ? "fee" : "other";
      const base = `${r.ts}:${kind}:${r.coin}:${Number(r.v)}`;
      const n = (futIds.get(base) || 0) + 1;
      futIds.set(base, n);
      futures.push({ id: n > 1 ? `${base}:${n}` : base, ts: new Date(r.ts).toISOString(), kind, op: r.op, asset: r.coin, amount: r.v, trade_id: (r.rem.match(/(\d{4,})/) || [])[1] || null });
      continue;
    }
    if (MOVE_IN.test(r.op) || MOVE_OUT.test(r.op)) {
      const dir = r.v > 0 ? "in" : "out";
      txs.push({ tx_hash: `csv-${dir}-${r.ts}-${r.coin}-${Math.abs(r.v)}`, ts: new Date(r.ts).toISOString(), direction: dir, symbol: r.coin, amount: Math.abs(r.v), counterparty: `extrato Binance: ${r.op}` });
      moves++;
      continue;
    }
    if (SKIP.test(r.op)) continue; // dinheiro só trocou de "gaveta" dentro da Binance
    if (INCOME.test(r.op) && r.v > 0) { aggM(income, r.coin, r.ts, r.v, "rend"); continue; }
    const k = `${Math.floor(r.ts / 1000)}|${r.acc}`;
    (groups.get(k) || groups.set(k, []).get(k)).push(r);
  }
  const apiKeys = api.map((t) => ({ t: new Date(t.ts).getTime(), pair: [t.base, t.quote].sort().join("/") }));
  const dupe = (ts, a, b) => { const pair = [a, b].sort().join("/"); return apiKeys.some((x) => x.pair === pair && Math.abs(x.t - ts) < 90_000); };
  for (const [, rs] of groups) {
    const net = new Map(), fee = new Map();
    for (const r of rs) agg(FEE.test(r.op) ? fee : net, r.coin, r.v);
    for (const [c, v] of fee) aggM(fees, c, rs[0].ts, v, "taxa");
    const pos = [...net].filter(([, v]) => v > 0), neg = [...net].filter(([, v]) => v < 0);
    const ts = rs[0].ts;
    if (pos.length === 1 && neg.length === 1) {
      const [rc, rv] = pos[0], [sc, sv] = neg[0];
      if (dupe(ts, rc, sc)) { dupes++; continue; }
      const sell = isCash(rc) && !isCash(sc);
      const t = sell
        ? { base: sc, quote: rc, base_qty: -sv, quote_qty: rv, is_buy: false }
        : { base: rc, quote: sc, base_qty: rv, quote_qty: -sv, is_buy: true };
      const [fc, fv] = [...fee][0] || [null, 0];
      trades.push({ kind: "csv", ts: new Date(ts).toISOString(), ...t, fee: fc ? Math.abs(fv) : null, fee_asset: fc, id: `csv:${ts}:${t.base}:${t.quote}:${t.base_qty}` });
      continue;
    }
    // mais de duas moedas (ex.: "poeira" convertida em BNB) ou uma só (troca de token, ajuste): entra como entrada/saída
    for (const [c, v] of net) {
      if (!v) continue;
      const dir = v > 0 ? "in" : "out";
      txs.push({ tx_hash: `csv-aj-${ts}-${c}-${dir}`, ts: new Date(ts).toISOString(), direction: dir, symbol: c, amount: Math.abs(v), counterparty: `extrato Binance: ${[...new Set(rs.map((r) => r.op))].join(", ")}` });
      other++;
    }
  }
  const monthly = (m, kind, label) => {
    for (const [k, v] of m) {
      if (Math.abs(v) < 1e-12) continue;
      const [coin, ym] = k.split("|");
      const dir = v > 0 ? "in" : "out";
      txs.push({ tx_hash: `csv-${kind}-${coin}-${ym}`, ts: new Date(lastTs.get(kind + k) || Date.parse(mDate(ym))).toISOString(), direction: dir, symbol: coin, amount: Math.abs(v), counterparty: `${label} de ${ym.split("-").reverse().join("/")}` });
    }
  };
  monthly(income, "rend", "rendimentos (Earn, staking, airdrops)");
  monthly(fut, "fut", "resultado de futuros (lucro/prejuízo, taxas e funding)");
  monthly(fees, "taxa", "taxas de negociação");
  const months = (m) => new Set([...m.keys()].map((k) => k.split("|")[1])).size;
  return { trades, txs, futures, stats: { trades: trades.length, moves, other, dupes, incomeMonths: months(income), futMonths: months(fut) } };
}
// fuso do arquivo: "…(UTC-3)…" no nome ou coluna UTC_Time
function fileOffsetMs(name, timeHeader) {
  if (/utc_time/.test(timeHeader)) return 0;
  const m = String(name).match(/UTC([+-]{1,2})(\d{1,2})(?::?(\d{2}))?/i);
  if (!m) return 0;
  const sign = m[1].slice(-1) === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 3600e3 + Number(m[3] || 0) * 60e3);
}

// ------------------------------------------------------------------ extrato da Crypto.com (app do celular)
// Arquivos "crypto_transactions_record_*.csv" (carteira de cripto) e "cash_transactions_record_*.csv" (conta em reais).
// Arquivos com períodos sobrepostos não duplicam: cada linha idêntica conta no máximo o número de vezes que aparece num único arquivo.
function mergeNoDup(tables) {
  const best = new Map();
  for (const rows of tables) {
    const c = new Map();
    for (const r of rows) { const k = JSON.stringify(r); c.set(k, (c.get(k) || 0) + 1); }
    for (const [k, n] of c) best.set(k, Math.max(best.get(k) || 0, n));
  }
  const out = [];
  for (const [k, n] of best) for (let i = 0; i < n; i++) out.push(JSON.parse(k));
  return out;
}
function classifyCryptoCom(cryptoRows, cashRows) {
  const LOCK = /lockup|supercharger_deposit|supercharger_withdrawal|dpos_lock/;
  const INCOME = /reward|cashback|reimbursement|admin_wallet_credited|referral|bonus|interest|airdrop|gift/;
  const num = (x) => Number(String(x ?? "").trim()) || 0;
  const ms = (x) => Date.parse(String(x).trim().replace(" ", "T") + "Z");
  const month = (t) => new Date(t).toISOString().slice(0, 7);
  const txs = [], bal = new Map(), income = new Map(), incomeUsd = new Map(), lastTs = new Map();
  const addBal = (c, v) => c && c !== "BRL" && bal.set(c, (bal.get(c) || 0) + v);
  const tx = ({ t, ...o }) => txs.push({ url: null, quote_asset: null, quote_amount: null, ...o, ts: new Date(t).toISOString() });
  const swapPend = new Map();
  let n = 0;
  for (const r of cryptoRows) {
    const t = ms(r.ts), kind = r.kind, cur = r.cur, amt = num(r.amt), to = r.tocur, toAmt = num(r.toamt), usd = Math.abs(num(r.nusd));
    if (!t || !kind) continue;
    if (LOCK.test(kind)) continue; // CRO travado continua sendo seu
    const id = `csv-cdc-${t}-${kind}-${cur}-${amt}-${n++}`;
    if (kind === "crypto_exchange") {
      tx({ tx_hash: id, t, direction: "buy", symbol: to, amount: toAmt, quote_asset: cur, quote_amount: Math.abs(amt), counterparty: `Crypto.com: ${r.desc}` });
      addBal(cur, amt); addBal(to, toAmt);
    } else if (kind === "viban_purchase" || kind === "recurring_buy_order") {
      tx({ tx_hash: id, t, direction: "buy", symbol: to, amount: toAmt, quote_asset: cur, quote_amount: Math.abs(amt), counterparty: `Crypto.com: ${r.desc}${kind === "recurring_buy_order" ? " (compra recorrente)" : ""}` });
      addBal(to, toAmt);
    } else if (kind === "crypto_viban_exchange") {
      tx({ tx_hash: id, t, direction: "sell", symbol: cur, amount: Math.abs(amt), quote_asset: to, quote_amount: toAmt, counterparty: `Crypto.com: ${r.desc}` });
      addBal(cur, amt);
    } else if (kind === "crypto_wallet_swap_debited" || kind === "crypto_wallet_swap_credited") {
      // conversão de saldo (ex.: LUNA → LUNC, CUDOS → FET): junta as duas pontas pelo horário
      const p = swapPend.get(t);
      if (p && p.kind !== kind) {
        swapPend.delete(t);
        const deb = kind.endsWith("debited") ? r : p.r, cred = kind.endsWith("credited") ? r : p.r;
        tx({ tx_hash: id, t, direction: "buy", symbol: cred.cur, amount: num(cred.amt), quote_asset: deb.cur, quote_amount: Math.abs(num(deb.amt)), counterparty: `Crypto.com: conversão ${deb.cur} → ${cred.cur}` });
      } else swapPend.set(t, { kind, r });
      addBal(cur, amt);
    } else if (INCOME.test(kind) && amt > 0) {
      const k = `${cur}|${month(t)}`;
      income.set(k, (income.get(k) || 0) + amt);
      incomeUsd.set(k, (incomeUsd.get(k) || 0) + usd);
      lastTs.set(k, Math.max(lastTs.get(k) || 0, t));
      addBal(cur, amt);
    } else if (amt) {
      // depósito, saque, recarga do cartão, poeira convertida…
      const dir = amt > 0 ? "in" : "out";
      // valor em US$ na data (vem no próprio extrato) para o preço médio
      tx({ tx_hash: id, t, direction: dir, symbol: cur, amount: Math.abs(amt), quote_asset: usd ? "USD" : null, quote_amount: usd || null, counterparty: `Crypto.com: ${r.desc}`, url: null });
      addBal(cur, amt);
    }
  }
  for (const [, p] of swapPend) { // ponta sem par
    const r = p.r, amt = num(r.amt), t = ms(r.ts);
    tx({ tx_hash: `csv-cdc-${t}-${r.kind}-${r.cur}-${amt}-x`, t, direction: amt > 0 ? "in" : "out", symbol: r.cur, amount: Math.abs(amt), counterparty: `Crypto.com: ${r.desc}` });
  }
  for (const [k, v] of income) {
    const [cur, ym] = k.split("|");
    tx({ tx_hash: `csv-cdc-rend-${cur}-${ym}`, t: lastTs.get(k), direction: "in", symbol: cur, amount: v, quote_asset: "USD", quote_amount: incomeUsd.get(k) || null, counterparty: `Crypto.com: recompensas e cashback de ${ym.split("-").reverse().join("/")}` });
  }
  // conta em reais: só depósitos, saques e recargas do cartão (compras e vendas já vieram pela carteira de cripto)
  let brl = 0;
  for (const r of cashRows) {
    const t = ms(r.ts), kind = r.kind, amt = num(r.amt);
    if (!t) continue;
    const id = `csv-cdc-brl-${t}-${kind}-${amt}`;
    if (kind === "viban_deposit" || kind === "viban_admin_credit") { tx({ tx_hash: id, t, direction: "in", symbol: "BRL", amount: Math.abs(amt), counterparty: `Crypto.com: ${r.desc}` }); brl += Math.abs(amt); }
    else if (kind === "viban_withdrawal") { tx({ tx_hash: id, t, direction: "out", symbol: "BRL", amount: Math.abs(amt), counterparty: `Crypto.com: ${r.desc}` }); brl -= Math.abs(amt); }
    else if (kind === "viban_card_top_up") { tx({ tx_hash: id, t, direction: "out", symbol: "BRL", amount: Math.abs(amt), counterparty: "Crypto.com: recarga do cartão" }); brl -= Math.abs(amt); }
    else if (kind === "viban_purchase" || kind === "recurring_buy_order") brl -= Math.abs(amt);
    else if (kind === "crypto_viban") brl += num(r.toamt);
  }
  if (Math.abs(brl) > 0.005) bal.set("BRL", brl);
  const saldos = Object.fromEntries([...bal].filter(([, v]) => Math.abs(v) > 1e-9).map(([k, v]) => [k, Number(v.toPrecision(12))]));
  return { txs, saldos, stats: { rows: cryptoRows.length + cashRows.length, txs: txs.length, incomeMonths: income.size } };
}
async function importCryptoCom(files) {
  const rep = reportBox();
  rep.classList.remove("hidden");
  rep.innerHTML = '<span class="muted">Lendo os extratos da Crypto.com…</span>';
  const crypto = [], cash = [];
  let raw = 0;
  for (const f of files) {
    const tables = await readTables(f);
    for (const rows of tables) {
      const hi = rows.findIndex((r) => r.some((c) => norm(c) === "transaction_kind"));
      if (hi < 0) continue;
      const head = rows[hi].map(norm);
      const g = (r, n) => r[head.indexOf(n)] ?? "";
      const list = rows.slice(hi + 1).filter((r) => r.some((c) => String(c).trim())).map((r) => ({
        ts: g(r, "timestamp_utc"), desc: g(r, "transaction_description"), cur: String(g(r, "currency")).toUpperCase(), amt: g(r, "amount"),
        tocur: String(g(r, "to_currency")).toUpperCase(), toamt: g(r, "to_amount"), kind: g(r, "transaction_kind"), hash: g(r, "transaction_hash"),
        nusd: g(r, "native_amount_in_usd"),
      }));
      raw += list.length;
      const isCash = /cash|fiat/i.test(f.name) || (list.length && list.every((x) => x.cur === "BRL" || /^viban|crypto_viban$/.test(x.kind)));
      (isCash ? cash : crypto).push(list);
    }
  }
  const cr = mergeNoDup(crypto), ca = mergeNoDup(cash);
  if (!cr.length && !ca.length) { rep.innerHTML = '<div class="err">Não reconheci os arquivos. Use os extratos "crypto_transactions_record" e "cash_transactions_record" exportados pelo app da Crypto.com.</div>'; return; }
  const res = classifyCryptoCom(cr, ca);
  // carteira "Crypto.com" (criada na primeira importação)
  let w = S.wallets.find((x) => x.kind === "cryptocom");
  if (!w) {
    const { data, error } = await sb.from("wallets").insert({ user_id: S.user.id, kind: "cryptocom", label: "Crypto.com", address: "extrato", networks: [], active: true }).select().single();
    if (error) { rep.innerHTML = `<div class="err">Erro ao criar a carteira: ${esc(error.message)}</div>`; return; }
    w = data;
    S.wallets.push(w);
  }
  await sb.from("wallets").update({ meta: { ...(w.meta || {}), saldos: res.saldos, importado_em: new Date().toISOString() } }).eq("id", w.id);
  const txs = res.txs.map((t) => ({ ...t, user_id: S.user.id, wallet_id: w.id, source: w.label, network: "cryptocom" }));
  await sb.from("transactions").delete().eq("wallet_id", w.id).like("tx_hash", "csv-cdc-%");
  for (let i = 0; i < txs.length; i += 500) {
    const { error } = await sb.from("transactions").upsert(txs.slice(i, i + 500), { onConflict: "user_id,network,tx_hash,symbol,direction" });
    if (error) { rep.innerHTML = `<div class="err">Erro ao gravar: ${esc(error.message)}</div>`; return; }
  }
  const dup = raw - cr.length - ca.length;
  rep.innerHTML = `<div>✓ <b>Crypto.com importada</b>: ${raw} linhas${dup ? ` (${dup} repetidas entre arquivos foram descartadas)` : ""}, ${res.txs.length} movimentações. Saldo calculado: ${Object.entries(res.saldos).map(([k, v]) => `${qty(v)} ${k}`).join(", ") || "zerado"}.</div><div class="muted">Atualizando saldos…</div>`;
  await sb.functions.invoke("sync", { body: { wallet_id: w.id }, region: REGION }).catch(() => {});
  await loadAll();
  rep.innerHTML = rep.innerHTML.replace(/<div class="muted">Atualizando saldos…<\/div>/, "<div class=\"muted\">Recalculando o preço médio…</div>");
  await runHist(null, true, true);
}

async function importBinanceCSV(files) {
  const rep = reportBox();
  rep.classList.remove("hidden");
  rep.innerHTML = '<span class="muted">Lendo o extrato…</span>';
  rep.scrollIntoView({ behavior: "smooth", block: "center" });
  const all = [];
  const seenHeads = [];
  let validHead = false;
  for (const f of files) {
    let tables;
    try { tables = await readTables(f); } catch (e) {
      rep.innerHTML = `<div class="err">Não consegui abrir ${esc(f.name)}: ${esc(e.message || e)}</div>`;
      return;
    }
    for (const rows of tables) {
      // o cabeçalho pode não estar na primeira linha
      const hi = rows.findIndex((r) => r.some((c) => HEAD.o.includes(norm(c))) && r.some((c) => HEAD.c.includes(norm(c))));
      if (hi < 0) { seenHeads.push(`${f.name}: ${(rows[0] || []).slice(0, 8).join(" | ")}`); continue; }
      const head = rows[hi].map(norm);
      const ix = (k) => head.findIndex((h) => HEAD[k].includes(h));
      const iT = ix("t"), iA = ix("a"), iO = ix("o"), iC = ix("c"), iV = ix("v"), iR = ix("r");
      if (iT < 0 || iV < 0) { seenHeads.push(`${f.name}: ${rows[hi].join(" | ")}`); continue; }
      const off = fileOffsetMs(f.name, head[iT]); // horário local do arquivo → UTC
      validHead = true;
      for (const r of rows.slice(hi + 1)) {
        const raw = r[iT];
        const t0 = typeof raw === "number" ? Math.round((raw - 25569) * 86400e3) : csvDate(String(raw || ""));
        const ts = t0 ? t0 - off : null;
        const vv = r[iV];
        const v = typeof vv === "number" ? vv : Number(String(vv || "").replace(/\s/g, "").replace(/,(?=\d{1,8}$)/, ".").replace(/[^\d.eE+-]/g, ""));
        if (!ts || !isFinite(v) || !v) continue;
        all.push({ ts, acc: String(r[iA] ?? "").trim(), op: String(r[iO] ?? "").trim(), coin: String(r[iC] ?? "").trim().toUpperCase(), v, rem: iR >= 0 ? String(r[iR] ?? "").trim() : "" });
      }
    }
  }
  if (!all.length && validHead) {
    rep.innerHTML = `<div class="err">O arquivo da Binance veio <b>vazio</b>: o formato está certo, mas não há nenhum lançamento no período escolhido (a própria Binance escreveu "Nenhum dado corresponde aos critérios"). Gere de novo escolhendo um período em que houve movimentação.</div>`;
    toast("Arquivo da Binance sem lançamentos no período", "err");
    return;
  }
  if (!all.length) {
    rep.innerHTML = `<div class="err">Não encontrei lançamentos no arquivo. Ele precisa ser o <b>Histórico de transações</b> da Binance (colunas de data, operação, moeda e alteração).</div>`
      + (seenHeads.length ? `<div class="muted small">Cabeçalhos encontrados: ${esc(seenHeads.slice(0, 3).join(" · "))}</div>` : "");
    return;
  }
  const { data: api } = await sb.from("binance_trades").select("id,ts,base,quote").neq("kind", "csv").limit(10000);
  const res = classifyStatement(all, api || []);
  const wid = S.wallets.find((w) => w.kind === "binance")?.id ?? null;
  const trades = res.trades.map((t) => ({ ...t, user_id: S.user.id }));
  const txs = res.txs.map((t) => ({ ...t, user_id: S.user.id, source: "Binance", wallet_id: wid, network: "binance" }));
  rep.innerHTML = `<span class="muted">Gravando ${trades.length} operações e ${txs.length} movimentações…</span>`;
  for (let i = 0; i < trades.length; i += 500) {
    const { error } = await sb.from("binance_trades").upsert(trades.slice(i, i + 500), { onConflict: "user_id,id", ignoreDuplicates: true });
    if (error) { rep.innerHTML = `<div class="err">Erro ao gravar: ${esc(error.message)}</div>`; return; }
  }
  for (let i = 0; i < txs.length; i += 500) {
    const { error } = await sb.from("transactions").upsert(txs.slice(i, i + 500), { onConflict: "user_id,network,tx_hash,symbol,direction" });
    if (error) { rep.innerHTML = `<div class="err">Erro ao gravar: ${esc(error.message)}</div>`; return; }
  }
  const fut = res.futures.map((f) => ({ ...f, user_id: S.user.id }));
  for (let i = 0; i < fut.length; i += 500) {
    const { error } = await sb.from("futures_income").upsert(fut.slice(i, i + 500), { onConflict: "user_id,id", ignoreDuplicates: true });
    if (error) { rep.innerHTML = `<div class="err">Erro ao gravar futuros: ${esc(error.message)}</div>`; return; }
  }
  const st = res.stats;
  const first = new Date(Math.min(...all.map((r) => r.ts))).toLocaleDateString("pt-BR");
  const last = new Date(Math.max(...all.map((r) => r.ts))).toLocaleDateString("pt-BR");
  rep.innerHTML = `<div>✓ <b>Extrato lido</b> (${first} a ${last}, ${all.length} linhas): ${st.trades} compra(s)/venda(s)/conversão(ões), ${st.moves} depósito(s)/saque(s), ${st.incomeMonths} mês(es) de rendimentos${st.futMonths ? `, ${st.futMonths} mês(es) de resultado de futuros` : ""} e ${st.other} outro(s) ajuste(s) de saldo (poeira convertida em BNB, troca de token etc.).${st.dupes ? ` ${st.dupes} operação(ões) já tinham vindo pela API e não foram repetidas.` : ""}</div><div class="muted">Recalculando o preço médio…</div>`;
  await runHist(null, true);
}

// histórico da Binance (compras, vendas, convert, compras com reais) → preço médio
let binHistBusy = false;
async function bgHistorico() {
  if (binHistBusy || !S.wallets.some((w) => w.active && w.kind === "binance")) return;
  binHistBusy = true;
  const wait = toast("Buscando compras e vendas novas na Binance… (uns 30 a 60 segundos, pode continuar usando)", "info", 0);
  try {
    const { data, error } = await sb.functions.invoke("historico", { body: {}, region: REGION });
    if (error) {
      let msg = error.message;
      try { msg = (await error.context.json()).erro || msg; } catch { /* */ }
      throw new Error(msg);
    }
    wait.remove();
    const n = (data.spot?.novas || 0) + (data.convert?.novas || 0) + (data.compras_com_reais?.novas || 0);
    if (n) {
      toast(`✓ <b>${n} compra(s)/venda(s) nova(s) da Binance</b> importada(s); preço médio atualizado.`, "ok");
      await loadAll();
    } else toast("Nenhuma compra ou venda nova na Binance desde a última consulta.", "info", 4000);
  } catch (e) {
    wait.remove();
    toast(`✗ <b>Não consegui buscar as operações da Binance</b>: ${esc(e.message)}`, "err", 15000);
  } finally {
    binHistBusy = false;
  }
}
async function runHist(btn, keep, quiet) {
  const rep = reportBox();
  btn && (btn.disabled = true);
  rep.classList.remove("hidden");
  const before = keep ? rep.innerHTML.replace(/<div class="muted">Recalculando[^<]*<\/div>/, "") : "";
  rep.innerHTML = before + (quiet ? '<span class="muted">Recalculando o preço médio… leva uns 30 a 60 segundos.</span>' : '<span class="muted">Importando o histórico da Binance… a primeira vez pode levar uns 2 minutos.</span>');
  rep.scrollIntoView({ behavior: "smooth", block: "center" });
  try {
    const { data, error } = await sb.functions.invoke("historico", { body: {}, region: REGION });
    if (error) {
      let msg = error.message;
      try { msg = (await error.context.json()).erro || msg; } catch { /* */ }
      throw new Error(msg);
    }
    toast(quiet ? "✓ <b>Preço médio recalculado</b>." : `✓ <b>Histórico da Binance importado</b>: ${data.operacoes} operações.`, "ok");
    if (quiet) rep.innerHTML = before + `<div>✓ <b>Preço médio recalculado</b> para ${data.ativos_com_preco_medio} ativo(s), juntando Binance e Crypto.com.</div>`;
    else rep.innerHTML = before + `<div>✓ <b>Histórico da Binance</b>: ${data.operacoes} operação(ões) no total (novas agora: ${data.spot.novas} spot, ${data.convert.novas} convert, ${data.compras_com_reais.novas} compras/vendas com reais). Preço médio calculado para ${data.ativos_com_preco_medio} ativo(s).</div>` +
      (data.completo ? `<div class="muted">Histórico lido desde ${new Date(data.historico_ate + "T12:00").toLocaleDateString("pt-BR")}.</div>` : `<div class="err">Ainda falta uma parte (lido até ${new Date(data.historico_ate + "T12:00").toLocaleDateString("pt-BR")}). Clique em "Importar histórico" de novo para continuar de onde parou.</div>`);
    await loadAll();
  } catch (e) {
    rep.innerHTML = `<div class="err">Erro no histórico: ${esc(e.message)}</div>`;
    toast(`✗ <b>Erro no histórico</b>: ${esc(e.message)}`, "err", 15000);
  } finally {
    btn && (btn.disabled = false);
  }
}

// ------------------------------------------------------------------ operações de B3 / renda fixa
const fmtDate = (d) => (d ? new Date(d + "T12:00").toLocaleDateString("pt-BR") : "");
const daysSince = (d) => Math.max(0, Math.round((Date.now() - new Date(d + "T12:00").getTime()) / 86400e3));
function opsOf(assetId) {
  return S.ops.filter((o) => o.asset_id === assetId).sort((a, b) => a.op_date.localeCompare(b.op_date) || a.created_at.localeCompare(b.created_at));
}
// custo médio: compras somam (com taxas); vendas tiram pelo preço médio
function calcPosition(ops, until = null) {
  let q = 0, cost = 0;
  for (const o of ops) {
    if (until && o.op_date > until) break;
    const n = Number(o.quantity), p = Number(o.price), f = Number(o.fees || 0);
    if (o.kind === "buy") { cost += n * p + f; q += n; }
    else if (q > 0) { const sold = Math.min(n, q); cost -= (cost / q) * sold; q -= sold; }
  }
  return { q, cost, avg: q > 0 ? cost / q : null };
}
async function recalcAsset(assetId) {
  const ops = opsOf(assetId);
  if (!ops.length) return;
  const p = calcPosition(ops);
  await sb.from("manual_assets").update({ quantity: p.q, avg_price: p.avg, start_date: ops[0].op_date }).eq("id", assetId);
}
async function afterOpsChange(assetId) {
  const { data } = await sb.from("manual_ops").select("*").order("op_date");
  S.ops = data || [];
  await recalcAsset(assetId);
  await loadAll();
  openManual(assetId, "movs");
}
function alertOp(t) {
  const el = $("#op-msg");
  if (el) { el.textContent = t; el.className = "msg err"; } else alertMsg(t);
}

let evoChart = null;
function openManual(id, tab) {
  const a = manualRows().find((x) => x.id === id);
  if (!a) return;
  const isB3 = a.kind === "b3";
  const tv = a.tv_symbol || `BMFBOVESPA:${a.symbol.toUpperCase()}`;
  const ops = opsOf(id);
  S.detail = { kind: isB3 ? "b3" : "rf", sym: a.symbol, id };
  $("#d-title").innerHTML = `${icon(a.symbol, isB3 ? "b3" : "rf")}<span>${esc(a.symbol)}</span>${a.name ? `<span class="muted d-name">${esc(a.name)}</span>` : ""}`;
  $("#d-info").innerHTML = "";
  $("#d-tabs").querySelector('[data-t="info"]').classList.toggle("hidden", !isB3);
  $("#d-flag").innerHTML = "";
  $("#d-form").classList.add("hidden");
  $("#d-tabs").classList.remove("hidden");
  $("#d-tabs").querySelector('[data-t="chart"]').classList.toggle("hidden", !isB3);
  $("#d-tabs").querySelector('[data-t="evo"]').classList.remove("hidden");
  $("#d-tabs").querySelector('[data-t="movs"]').textContent = `Movimentações (${ops.length})`;
  const first = ops[0]?.op_date || a.start_date;
  $("#d-stats").innerHTML = [
    ...(isB3 ? [["Preço agora", `${price(a.px, "BRL")}<div class="sub2">${price(a.px && rate() ? a.px / rate() : null, "USD")}</div>`], ["Dia", `<span class="${cls(a.ch)}">${pct(a.ch) || "—"}</span>`], ["Quantidade", qty(Number(a.quantity))]] : []),
    [isB3 ? "Preço médio" : "Valor aplicado", isB3 ? `${price(Number(a.avg_price) || null, "BRL")}` : money(a.costBrl, "BRL")],
    ["Valor hoje", `${money(a.valueBrl, "BRL")}<div class="sub2">${money(a.valueBrl && rate() ? a.valueBrl / rate() : null, "USD")}</div>`],
    ["Resultado", a.pnlBrl != null ? `<span class="${cls(a.pnlBrl)}">${money(a.pnlBrl, "BRL")}</span><div class="sub2 ${cls(a.pnlBrl)}">${a.costBrl ? pct(a.pnlBrl / a.costBrl) : ""}</div>` : "—"],
    ["Desde", first ? `${fmtDate(first)}<div class="sub2">há ${daysSince(first)} dias</div>` : '<span class="muted small">sem data</span>'],
  ].map(([k, v]) => `<div class="stat"><div class="muted small">${k}</div><div class="v">${v}</div></div>`).join("");
  $("#d-where").innerHTML = `<p class="muted">${esc(a.notes || "")}</p>${isB3 ? `<a class="btn ghost" href="https://br.tradingview.com/chart/?symbol=${encodeURIComponent(tv)}" target="_blank" rel="noopener">Abrir no TradingView ↗</a>` : ""}`;
  renderManualOps(a, ops);
  if (isB3) {
    advChart(tv, "D");
  } else $("#d-chart").innerHTML = "";
  $("#d-evo").dataset.asset = id;
  $("#d-evo").dataset.loaded = "";
  showDetailTab(tab || (ops.length ? (isB3 ? "evo" : "movs") : "movs"));
  $("#modal").classList.remove("hidden");
}
function renderManualOps(a, ops) {
  const isB3 = a.kind === "b3";
  const px = isB3 ? a.px : null;
  const today = new Date().toISOString().slice(0, 10);
  const noDate = !ops.length && Number(a.quantity) > 0;
  $("#d-movs").innerHTML = `
    ${noDate ? `<div class="flagbox warn"><b>Esta posição ainda não tem data.</b> Informe abaixo a data da compra (já preenchi quantidade e preço com o que estava cadastrado) para o app mostrar a evolução desde então.</div>` : ""}
    <div class="table-wrap"><table class="assets">
      <tr><th>Data</th><th>Operação</th>${isB3 ? "<th>Quantidade</th><th>Preço</th>" : ""}<th>Total</th>${isB3 ? '<th class="hide-sm">Resultado hoje</th>' : ""}<th></th></tr>
      ${ops.slice().reverse().map((o) => {
        const n = Number(o.quantity), p = Number(o.price), tot = n * p + (o.kind === "buy" ? 1 : -1) * Number(o.fees || 0);
        const res = isB3 && o.kind === "buy" && px ? (px - p) * n : null;
        return `<tr>
          <td>${fmtDate(o.op_date)}<div class="nets-small">há ${daysSince(o.op_date)} dias</div></td>
          <td><span class="${o.kind === "buy" ? "up" : "down"}">${o.kind === "buy" ? (isB3 ? "Compra" : "Aplicação") : (isB3 ? "Venda" : "Resgate")}</span></td>
          ${isB3 ? `<td>${qty(n)}</td><td>${price(p, "BRL")}</td>` : ""}
          <td>${money(tot, "BRL")}${o.fees ? `<div class="nets-small">taxas ${money(Number(o.fees), "BRL")}</div>` : ""}</td>
          ${isB3 ? `<td class="hide-sm">${res != null ? `<span class="${cls(res)}">${money(res, "BRL")}</span><div class="nets-small ${cls(res)}">${pct(res / (n * p))}</div>` : "—"}</td>` : ""}
          <td><button type="button" class="btn small ghost danger" data-delop="${o.id}" title="Excluir">✕</button></td>
        </tr>`;
      }).join("") || `<tr><td colspan="7" class="empty">Nenhuma operação registrada.</td></tr>`}
    </table></div>
    <form id="op-form" class="form" data-asset="${a.id}">
      <h3>${noDate ? "Registrar a compra com data" : "Adicionar operação"}</h3>
      <div class="row">
        <label>Operação<select name="kind"><option value="buy">${isB3 ? "Compra" : "Aplicação"}</option><option value="sell">${isB3 ? "Venda" : "Resgate"}</option></select></label>
        <label>Data<input type="date" name="date" max="${today}" required /></label>
        ${isB3 ? `<label>Quantidade<input type="number" name="qty" step="any" min="0" value="${noDate ? Number(a.quantity) : ""}" /></label>` : '<input type="hidden" name="qty" value="1" />'}
        <label>${isB3 ? "Preço por ação (R$)" : "Valor (R$)"}<input type="number" name="price" step="any" min="0" value="${noDate && a.avg_price ? Number(a.avg_price) : ""}" /></label>
        <label>Taxas (R$)<input type="number" name="fees" step="any" min="0" placeholder="0" /></label>
      </div>
      <label>Observação<input name="notes" placeholder="opcional" /></label>
      <div class="row-btns"><button class="btn primary" type="submit">Salvar operação</button></div>
      <p id="op-msg" class="msg"></p>
    </form>`;
}
// evolução da posição: valor da posição em cada dia × quanto foi investido
async function renderEvolution() {
  const el = $("#d-evo");
  const a = manualRows().find((x) => x.id === el.dataset.asset);
  if (!a || el.dataset.loaded) return;
  el.dataset.loaded = "1";
  const ops = opsOf(a.id);
  if (!ops.length) {
    el.innerHTML = '<p class="muted">Registre a data da compra na aba <b>Movimentações</b> para ver a evolução.</p>';
    return;
  }
  if (a.kind !== "b3") {
    el.innerHTML = `<p class="muted">Renda fixa não tem cotação diária pública. Aplicado: <b>${money(a.costBrl, "BRL")}</b> desde ${fmtDate(ops[0].op_date)}; valor atual informado: <b>${money(a.valueBrl, "BRL")}</b> (${a.costBrl ? pct(a.pnlBrl / a.costBrl) : "—"}).</p>`;
    return;
  }
  el.innerHTML = '<div class="evo-legend"><span><i style="background:#3987e5"></i>Valor da posição</span><span><i style="background:#d95926"></i>Valor investido</span></div><div id="evo-chart" class="evo-chart"></div><p class="muted small" id="evo-note">Carregando o histórico de preços…</p>';
  try {
    const { data, error } = await sb.functions.invoke("quotes", { body: { history: a.symbol, from: ops[0].op_date }, region: REGION });
    if (error) throw error;
    const pts = (data.pontos || []).filter((p) => new Date(p.t * 1000).toISOString().slice(0, 10) >= ops[0].op_date);
    if (!pts.length) throw new Error("sem dados de preço para o período");
    const value = [], invested = [];
    for (const p of pts) {
      const day = new Date(p.t * 1000).toISOString().slice(0, 10);
      const pos = calcPosition(ops, day);
      value.push({ time: p.t, value: +(pos.q * p.c).toFixed(2) });
      invested.push({ time: p.t, value: +pos.cost.toFixed(2) });
    }
    if (a.px) {
      const pos = calcPosition(ops);
      const now = Math.floor(Date.now() / 1000);
      if (now > value[value.length - 1].time + 3600) { value.push({ time: now, value: +(pos.q * a.px).toFixed(2) }); invested.push({ time: now, value: +pos.cost.toFixed(2) }); }
    }
    evoChart?.remove();
    evoChart = LightweightCharts.createChart($("#evo-chart"), {
      ...chartOpts(),
      rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false },
      localization: { locale: "pt-BR", priceFormatter: (v) => money(v, "BRL") }, autoSize: true,
    });
    const sv = evoChart.addAreaSeries({ lineColor: "#3987e5", topColor: "rgba(57,135,229,.3)", bottomColor: "rgba(57,135,229,0)", lineWidth: 2 });
    sv.setData(value);
    evoChart.addLineSeries({ color: "#d95926", lineWidth: 2, lineStyle: 2, lineType: 1 }).setData(invested);
    sv.setMarkers(ops.map((o) => {
      const t = Math.floor(new Date(o.op_date + "T12:00").getTime() / 1000);
      const near = value.reduce((b, v) => (Math.abs(v.time - t) < Math.abs(b.time - t) ? v : b), value[0]);
      return { time: near.time, position: o.kind === "buy" ? "belowBar" : "aboveBar", color: o.kind === "buy" ? "#16c784" : "#ea3943", shape: o.kind === "buy" ? "arrowUp" : "arrowDown", text: `${o.kind === "buy" ? "Compra" : "Venda"} ${S.hide ? "" : qty(Number(o.quantity))}` };
    }).sort((x, y) => x.time - y.time));
    evoChart.timeScale().fitContent();
    const last = value[value.length - 1].value, inv = invested[invested.length - 1].value;
    $("#evo-note").innerHTML = `Desde ${fmtDate(ops[0].op_date)}: investido ${money(inv, "BRL")}, vale ${money(last, "BRL")} hoje (<span class="${cls(last - inv)}">${pct(inv ? (last - inv) / inv : null)}</span>). Fechamentos diários da B3 (Yahoo Finance); dividendos não estão incluídos.`;
  } catch (e) {
    $("#evo-note").textContent = `Não consegui carregar o histórico: ${e.message}`;
  }
}

// ------------------------------------------------------------------ eventos
function bind() {
  document.querySelectorAll(".tabs button").forEach((b) =>
    b.addEventListener("click", () => {
      document.querySelectorAll(".tabs button").forEach((x) => x.classList.toggle("active", x === b));
      document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("hidden", t.id !== "tab-" + b.dataset.tab));
      if (b.dataset.tab === "painel") renderChart();
      if (b.dataset.tab === "futuros") renderFutures();
      if (b.dataset.tab === "ir") renderIR();
    }));
  document.querySelectorAll("#ccy button").forEach((b) => {
    b.classList.toggle("active", b.dataset.ccy === S.ccy);
    b.addEventListener("click", () => {
      S.ccy = b.dataset.ccy;
      store("ccy", S.ccy);
      document.querySelectorAll("#ccy button").forEach((x) => x.classList.toggle("active", x === b));
      renderAll();
    });
  });
  document.querySelectorAll("#range button").forEach((b) =>
    b.addEventListener("click", () => {
      S.range = Number(b.dataset.r);
      store("range", String(S.range));
      document.querySelectorAll("#range button").forEach((x) => x.classList.toggle("active", x === b));
      renderChart();
    }));
  setTheme(theme());
  applyColors();
  $("#theme").addEventListener("click", () => { setTheme(theme() === "light" ? "dark" : "light"); applyColors(); });
  document.querySelectorAll("#range button").forEach((x) => x.classList.toggle("active", Number(x.dataset.r) === S.range));
  $("#color-btn").addEventListener("click", (e) => { e.stopPropagation(); $("#color-pop").classList.toggle("hidden"); });
  document.addEventListener("click", (e) => { if (!e.target.closest(".pop-wrap")) $("#color-pop").classList.add("hidden"); });
  $("#swatches").addEventListener("click", (e) => { const b = e.target.closest("[data-c]"); if (b) setChartColor(b.dataset.c); });
  $("#color-input").addEventListener("input", (e) => setChartColor(e.target.value));
  $("#color-all").addEventListener("change", (e) => { store("colorAll", e.target.checked ? "1" : "0"); applyColors(); });
  $("#color-reset").addEventListener("click", () => { store("colorAll", "0"); setChartColor(null); });
  $("#pie-export").addEventListener("click", () => {
    xMode = S.pieMode; xTheme = theme();
    $("#export-modal").classList.remove("hidden");
    renderExport();
  });
  $("#x-close").addEventListener("click", () => $("#export-modal").classList.add("hidden"));
  $("#export-modal").addEventListener("click", (e) => { if (e.target.id === "export-modal") $("#export-modal").classList.add("hidden"); });
  $("#x-mode").addEventListener("click", (e) => { const b = e.target.closest("[data-m]"); if (b) { xMode = b.dataset.m; renderExport(); } });
  $("#x-theme").addEventListener("click", (e) => { const b = e.target.closest("[data-t]"); if (b) { xTheme = b.dataset.t; renderExport(); } });
  $("#x-share").addEventListener("click", () => {
    const file = new File([xBlob], "composicao-carteira.png", { type: "image/png" });
    navigator.share({ files: [file], title: "Composição da carteira" }).catch(() => {});
  });
  $("#x-copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": xBlob })]);
      $("#x-copy").textContent = "Copiada ✓";
    } catch { $("#x-copy").textContent = "Não deu para copiar"; }
    setTimeout(() => ($("#x-copy").textContent = "Copiar imagem"), 1800);
  });
  $("#ir-year").addEventListener("change", () => renderIR());
  $("#ir-regimes").addEventListener("change", (e) => {
    const sel = e.target.closest("[data-reg]");
    if (!sel) return;
    const r = irRegimes();
    r[sel.dataset.reg] = sel.value;
    store("ir.regime", JSON.stringify(r));
    renderIR();
  });
  $("#tab-ir").addEventListener("click", (e) => {
    const b = e.target.closest("[data-copy-ir]");
    if (!b) return;
    navigator.clipboard?.writeText(b.dataset.copyIr).then(() => { b.textContent = "Copiado ✓"; setTimeout(() => (b.textContent = "Copiar texto"), 1500); });
  });
  $("#d-info").addEventListener("click", (e) => {
    const b = e.target.closest("[data-copy]");
    if (!b) return;
    navigator.clipboard?.writeText(b.dataset.copy).then(() => { b.textContent = "Copiado ✓"; setTimeout(() => (b.textContent = "Copiar"), 1500); });
  });
  const applyEye = () => {
    document.body.classList.toggle("privacy", S.hide);
    $("#eye").innerHTML = S.hide ? EYE_OFF : EYE_ON;
    $("#eye").title = S.hide ? "Mostrar valores" : "Ocultar valores";
  };
  applyEye();
  $("#eye").addEventListener("click", () => {
    S.hide = !S.hide;
    store("hide", S.hide ? "1" : "0");
    applyEye();
    filtersBuilt = "";
    renderAll();
  });
  $("#fx").addEventListener("click", () => {
    S.fxSrc = S.fxSrc === "com" ? "usdt" : "com";
    store("fxSrc", S.fxSrc);
    renderFx();
    renderAll();
  });
  const setF = (k, v) => {
    S.filters[k] = v;
    saveFilters();
    renderPainel();
  };
  $("#show-spam").addEventListener("change", (e) => setF("spam", e.target.checked));
  $("#f-q").addEventListener("input", (e) => setF("q", e.target.value));
  $("#f-net").addEventListener("change", (e) => setF("net", e.target.value));
  $("#f-res").addEventListener("change", (e) => setF("res", e.target.value));
  $("#f-min").addEventListener("input", (e) => setF("min", e.target.value));
  $("#f-minq").addEventListener("input", (e) => setF("minq", e.target.value));
  $("#f-locals").addEventListener("click", (e) => {
    const b = e.target.closest("[data-local]");
    if (!b) return;
    const l = b.dataset.local;
    const ls = S.filters.locals;
    setF("locals", ls.includes(l) ? ls.filter((x) => x !== l) : [...ls, l]);
  });
  $("#f-clear").addEventListener("click", () => {
    S.filters = { q: "", locals: [], net: "", res: "", min: "", minq: "", spam: S.filters.spam };
    saveFilters();
    renderPainel();
  });
  ["#crypto-table", "#manual-table"].forEach((id) =>
    $(id).addEventListener("click", (e) => {
      if (e.target.closest("[data-per]")) {
        e.stopPropagation();
        const i = PERIODS.findIndex((x) => x[0] === S.chPer);
        S.chPer = PERIODS[(i + 1) % PERIODS.length][0];
        store("chPer", S.chPer);
        renderPainel();
        return;
      }
      const h = e.target.closest("th[data-k]");
      if (!h) return;
      e.stopPropagation();
      const k = h.dataset.k;
      S.sort = { k, d: S.sort.k === k ? -S.sort.d : k === "sym" ? 1 : -1 };
      renderPainel();
    }, true));
  $("#tv-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (file) $("#tv-list").value = await file.text();
  });
  $("#tv-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("#tv-list").value.trim();
    const { error } = await sb.from("user_prefs").upsert({ user_id: S.user.id, tv_watchlist: text || null, updated_at: new Date().toISOString() });
    if (error) return alertMsg(error.message);
    S.prefs.tv_watchlist = text;
    renderWatchlist();
    renderTape();
  });
  $("#sync").addEventListener("click", () => runSync());
  $("#logout").addEventListener("click", async () => { await sb.auth.signOut(); location.reload(); });

  $("#crypto-table").addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-sym]");
    if (tr) openAsset(tr.dataset.sym);
  });
  $("#manual-table").addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-mid]");
    if (tr) openManual(tr.dataset.mid);
  });
  $("#d-movs").addEventListener("submit", async (e) => {
    if (e.target.id !== "op-form") return;
    e.preventDefault();
    const f = e.target;
    const a = S.manual.find((x) => x.id === f.dataset.asset);
    const isRF = a.kind !== "b3";
    const row = {
      asset_id: a.id, kind: f.kind.value, op_date: f.date.value,
      quantity: isRF ? 1 : Number(f.qty.value), price: Number(f.price.value), fees: Number(f.fees.value || 0), notes: f.notes.value.trim() || null,
    };
    if (!row.op_date || !(row.quantity > 0) || !(row.price > 0)) return alertOp("Preencha data, quantidade e preço.");
    const { error } = await sb.from("manual_ops").insert(row);
    if (error) return alertOp(error.message);
    await afterOpsChange(a.id);
  });
  $("#d-movs").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-delop]");
    if (!b) return;
    const o = S.ops.find((x) => x.id === b.dataset.delop);
    if (!(await confirmBox("Excluir esta operação?"))) return;
    await sb.from("manual_ops").delete().eq("id", o.id);
    await afterOpsChange(o.asset_id);
  });
  $("#d-close").addEventListener("click", closeModal);
  $("#targets-list").addEventListener("submit", (e) => {
    if (e.target.id !== "tg-any") return;
    e.preventDefault();
    const sym = $("#tg-any-sym").value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!sym) return;
    S.tgKind = cryptoRows().some((r) => r.sym === sym) ? S.tgKind : "buy";
    openAsset(sym);
    showDetailTab("metas");
  });
  $("#targets-list").addEventListener("click", async (e) => {
    const o = e.target.closest("[data-open]");
    if (o) return openAsset(o.dataset.open);
    await targetAction(e);
  });
  $("#notify-box").addEventListener("click", async (e) => {
    const id = e.target.closest("button")?.id;
    if (id === "nt-new") {
      if (S.prefs?.ntfy_topic && !(await confirmBox("Gerar outro canal? O celular precisará assinar o novo nome.", { ok: "Gerar" }))) return;
      if (await savePrefs({ ntfy_topic: newTopic() })) toast("✓ Canal criado. Agora assine o nome dele no app ntfy.");
    } else if (id === "nt-off") {
      if (await savePrefs({ ntfy_topic: null })) toast("Avisos no celular desligados.", "info");
    } else if (id === "nt-copy") {
      navigator.clipboard?.writeText(S.prefs.ntfy_topic).then(() => toast("✓ Nome do canal copiado"), () => {});
    } else if (id === "nt-mail-off") {
      if (await savePrefs({ notify_email: null })) toast("Avisos por e-mail desligados.", "info");
    } else if (id === "nt-test") {
      const b = e.target.closest("button");
      b.disabled = true;
      b.textContent = "Enviando…";
      try {
        const { data, error } = await sb.functions.invoke("alertas", { body: { teste: true }, region: REGION });
        if (error) throw new Error((await error.context?.json?.().catch(() => null))?.erro || error.message);
        if (data.canais?.length) toast(`✓ Aviso de teste enviado (${data.canais.join(" e ")}). Confira o ${data.canais.includes("celular") ? "celular" : "e-mail"}.`);
        if (data.erros?.length) toast(`✗ ${esc(data.erros.join(" | "))}`, "err", 15000);
      } catch (err) {
        toast(`✗ Falha no teste: ${esc(err.message || err)}`, "err", 15000);
      }
      b.disabled = false;
      b.textContent = "Enviar aviso de teste";
    }
  });
  $("#notify-box").addEventListener("submit", async (e) => {
    if (e.target.id !== "nt-mail-form") return;
    e.preventDefault();
    const v = $("#nt-mail").value.trim() || S.user?.email || "";
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return toast("Informe um e-mail válido.", "err");
    if (await savePrefs({ notify_email: v })) toast("✓ E-mail salvo. Use “Enviar aviso de teste” para conferir.");
  });
  $("#spam-note").addEventListener("click", (e) => {
    if (e.target.id !== "show-flagged") return;
    e.preventDefault();
    setF("spam", true);
  });
  $("#d-flag").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-flag]");
    if (!b) return;
    const sym = $("#d-flag").dataset.sym;
    const parts = S.holdings.filter((h) => h.symbol === sym && h.contract);
    const rows = parts.map((p) => ({ user_id: S.user.id, network: p.network, contract: p.contract.toLowerCase(), status: b.dataset.flag }));
    const { error } = await sb.from("token_flags").upsert(rows);
    if (error) return alertMsg(error.message);
    for (const r of rows) S.flags[`${r.network}:${r.contract}`] = r.status;
    closeModal();
    renderAll();
    sb.functions.invoke("sync", { body: {}, region: REGION }).then(() => loadAll()).catch(() => {});
  });
  $("#d-tabs").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-t]");
    if (b) showDetailTab(b.dataset.t);
  });
  $("#pie-mode").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-m]");
    if (!b) return;
    S.pieMode = b.dataset.m;
    store("pie", S.pieMode);
    renderPie();
  });
  $("#pie").addEventListener("mouseover", (e) => { const p = e.target.closest("path"); pieHover(p ? p.dataset.i : null); });
  $("#pie").addEventListener("mouseleave", () => pieHover(null));
  // toque (celular) ou clique: fixa a fatia; tocar de novo ou fora dela solta
  $("#pie").addEventListener("click", (e) => {
    const p = e.target.closest("path");
    const i = p ? Number(p.dataset.i) : null;
    S.pieSel = i == null || S.pieSel === i ? null : i;
    pieHover(S.pieSel);
  });
  $("#pie-legend").addEventListener("mouseover", (e) => { const r = e.target.closest(".pl-row"); pieHover(r ? r.dataset.i : null); });
  $("#pie-legend").addEventListener("mouseleave", () => pieHover(null));
  $("#pie-legend").addEventListener("click", (e) => {
    const r = e.target.closest(".pl-row");
    if (!r) return;
    const i = Number(r.dataset.i);
    S.pieSel = S.pieSel === i ? null : i;
    pieHover(S.pieSel);
  });
  $("#modal").addEventListener("click", (e) => e.target.id === "modal" && closeModal());
  document.addEventListener("keydown", (e) => e.key === "Escape" && closeModal());
  $("#d-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const sym = e.target.dataset.sym;
    const num = (id) => ($(id).value === "" ? null : Number($(id).value));
    const row = { user_id: S.user.id, symbol: sym, avg_cost_usd: num("#d-avg-usd"), avg_cost_brl: num("#d-avg-brl"), tv_symbol: $("#d-tv").value.trim() || null, hidden: $("#d-hidden").checked };
    const { error } = await sb.from("asset_settings").upsert(row);
    if (error) return alertMsg(error.message);
    S.settings[sym] = row;
    closeModal();
    renderAll();
  });

  ["#mov-wallet", "#mov-dir", "#mov-q"].forEach((s) => $(s).addEventListener("input", renderMovs));

  $("#w-kind").addEventListener("change", renderWalletForm);
  $("#wallet-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const kind = $("#w-kind").value;
    const address = $("#w-address").value.trim();
    if (kind !== "binance" && !address) return alertMsg("Informe o endereço ou a chave pública.");
    if (kind === "evm" && !/^0x[0-9a-fA-F]{40}$/.test(address)) return alertMsg(isSolAddress(address) ? "Esse parece um endereço Solana: escolha o tipo “Solana” acima." : "Endereço EVM inválido (deve ser 0x seguido de 40 caracteres).");
    if (kind === "multiversx" && !isErdAddress(address)) return alertMsg(/^0x/i.test(address) ? "Esse é um endereço 0x (da MetaMask). Na MultiversX o endereço começa com erd1: a MetaMask, mesmo com as mesmas palavras, gera outra conta, que não tem o seu EGLD." : "Endereço MultiversX inválido: começa com erd1, tem 62 caracteres e precisa passar na conferência (copie de novo em Receber no xPortal ou do histórico de saques da Binance).");
    if (kind === "solana" && !isSolAddress(address)) return alertMsg("Endereço Solana inválido: precisa ter de 32 a 44 letras e números (sem 0, O, I e l) e corresponder a uma chave de 32 bytes. Copie de novo em Receber › Solana.");
    const btnSub = e.submitter || $("#wallet-form button[type=submit]");
    if (btnSub?.disabled) return;
    if (btnSub) btnSub.disabled = true;
    const networks = kind === "evm" ? [...document.querySelectorAll("#w-nets input:checked")].map((i) => i.value) : [];
    const { data, error } = await sb.from("wallets").insert({ kind, label: $("#w-label").value.trim(), address: kind === "binance" ? null : address, networks }).select().single();
    if (btnSub) btnSub.disabled = false;
    if (error) return alertMsg(error.message);
    e.target.reset();
    renderWalletForm();
    S.wallets.push(data);
    renderCadastros();
    runSync(data.id);
  });
  $("#wallet-list").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-act]");
    if (!b) return;
    const w = S.wallets.find((x) => x.id === b.dataset.id);
    if (b.dataset.act === "sync") return runSync(w.id, b);
    if (b.dataset.act === "rename") return renameWallet(w);
    if (b.dataset.act === "hist") return runHist(b);
    if (b.dataset.act === "csv") return $("#csv-file").click();
    if (b.dataset.act === "cdc") return $("#cdc-file").click();
    if (b.dataset.act === "toggle") {
      await sb.from("wallets").update({ active: !w.active }).eq("id", w.id);
      w.active = !w.active;
      if (!w.active) await runSync("00000000-0000-0000-0000-000000000000");
      else await runSync(w.id);
    }
    if (b.dataset.act === "del") {
      if (!(await confirmBox(`Excluir a carteira "${w.label}"? Os saldos e movimentações dela saem do app.`))) return;
      await sb.from("wallets").delete().eq("id", w.id);
      await loadAll();
    }
  });

  $("#m-kind").addEventListener("change", manualFormLabels);
  $("#cdc-file").addEventListener("change", async (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if (files.length) await importCryptoCom(files).catch((err) => alertMsg(`Erro no extrato da Crypto.com: ${err.message}`));
  });
  $("#cdc-btn").addEventListener("click", () => $("#cdc-file").click());
  $("#csv-file").addEventListener("change", async (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if (files.length) await importBinanceCSV(files).catch((err) => alertMsg(`Erro no extrato: ${err.message}`));
  });
  $("#manual-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const num = (id) => ($(id).value === "" ? null : Number($(id).value));
    const kind = $("#m-kind").value;
    const row = {
      kind,
      symbol: $("#m-symbol").value.trim().toUpperCase().replace(/\.SA$/, ""),
      name: $("#m-name").value.trim() || null,
      quantity: num("#m-qty") ?? 0,
      avg_price: num("#m-avg"),
      currency: $("#m-ccy").value,
      current_value: kind === "b3" ? null : num("#m-cur"),
      notes: $("#m-notes").value.trim() || null,
    };
    const id = $("#m-id").value;
    if (id) {
      const { error } = await sb.from("manual_assets").update(row).eq("id", id);
      if (error) return alertMsg(error.message);
    } else {
      // nova compra/aplicação: cria o ativo (se ainda não existe) e a operação com data
      const date = $("#m-date").value;
      if (!date) return alertMsg("Informe a data da compra/aplicação.");
      if (!(row.avg_price > 0)) return alertMsg(kind === "b3" ? "Informe o preço pago por ação." : "Informe o valor aplicado.");
      const qtyOp = kind === "b3" ? row.quantity : 1;
      if (!(qtyOp > 0)) return alertMsg("Informe a quantidade.");
      let asset = S.manual.find((x) => x.kind === kind && x.symbol.toUpperCase() === row.symbol);
      if (!asset) {
        const { data, error } = await sb.from("manual_assets").insert({ ...row, quantity: 0, avg_price: null }).select().single();
        if (error) return alertMsg(error.message);
        asset = data;
        S.manual.push(asset);
      }
      const { error: e2 } = await sb.from("manual_ops").insert({ asset_id: asset.id, kind: $("#m-op").value, op_date: date, quantity: qtyOp, price: row.avg_price, fees: num("#m-fees") ?? 0 });
      if (e2) return alertMsg(e2.message);
      if (kind !== "b3" && row.current_value != null) await sb.from("manual_assets").update({ current_value: row.current_value }).eq("id", asset.id);
      const { data: ops } = await sb.from("manual_ops").select("*").order("op_date");
      S.ops = ops || [];
      await recalcAsset(asset.id);
    }
    resetManualForm();
    await loadAll();
  });
  $("#m-cancel").addEventListener("click", resetManualForm);
  $("#manual-list").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-mact]");
    if (!b) return;
    const a = S.manual.find((x) => x.id === b.dataset.id);
    if (b.dataset.mact === "ops") return openManual(a.id, "movs");
    if (b.dataset.mact === "del") {
      if (!(await confirmBox(`Excluir ${a.symbol}?`))) return;
      await sb.from("manual_assets").delete().eq("id", a.id);
      return loadAll();
    }
    $("#m-id").value = a.id;
    $("#m-kind").value = a.kind;
    $("#m-symbol").value = a.symbol;
    $("#m-name").value = a.name || "";
    $("#m-qty").value = a.quantity ?? 0;
    $("#m-avg").value = a.avg_price ?? "";
    $("#m-ccy").value = a.currency;
    $("#m-cur").value = a.current_value ?? "";
    $("#m-notes").value = a.notes || "";
    $("#m-title").textContent = `Editar ${a.symbol}`;
    $("#m-cancel").classList.remove("hidden");
    manualFormLabels();
    $("#manual-form").scrollIntoView({ behavior: "smooth" });
  });
}
function manualFormLabels() {
  const k = $("#m-kind").value, editing = !!$("#m-id").value;
  $("#m-qty-wrap").classList.toggle("hidden", k !== "b3");
  $("#m-avg-label").textContent = k === "b3" ? (editing ? "Preço médio" : "Preço por ação") : (editing ? "Valor aplicado" : "Valor aplicado");
  $("#m-cur-wrap").classList.toggle("hidden", k === "b3");
  $("#m-op-wrap").classList.toggle("hidden", editing);
  $("#m-date-wrap").classList.toggle("hidden", editing);
  $("#m-fees-wrap").classList.toggle("hidden", editing);
  $("#m-op").options[0].text = k === "b3" ? "Compra" : "Aplicação";
  $("#m-op").options[1].text = k === "b3" ? "Venda" : "Resgate";
}
function resetManualForm() {
  $("#manual-form").reset();
  $("#m-id").value = "";
  $("#m-title").textContent = "Adicionar compra ou aplicação";
  $("#m-cancel").classList.add("hidden");
  $("#m-date").value = new Date().toISOString().slice(0, 10);
  manualFormLabels();
}
function closeModal() {
  $("#modal").classList.add("hidden");
  evoChart?.remove();
  evoChart = null;
  $("#d-evo").innerHTML = "";
  $("#d-chart").innerHTML = "";
}
// avisos dentro da página (alert/confirm do navegador podem ser bloqueados)
function alertMsg(text) {
  const rep = reportBox();
  rep.classList.remove("hidden");
  rep.innerHTML = `<div class="err">${esc(text)}</div>`;
  rep.scrollIntoView({ behavior: "smooth", block: "center" });
}
// Pede um texto num quadro (Enter confirma, Esc cancela). Devolve o texto ou null.
function promptBox(title, value, opt = {}) {
  return new Promise((resolve) => {
    const d = document.createElement("div");
    d.className = "modal";
    d.innerHTML = `<div class="modal-card" style="max-width:420px"><p><b>${esc(title)}</b></p>
      <input type="text" maxlength="${opt.max || 60}" style="width:100%" value="${esc(value || "")}" />
      ${opt.hint ? `<p class="muted small">${esc(opt.hint)}</p>` : ""}
      <div class="row-btns"><button class="btn" data-v="1">${esc(opt.ok || "Salvar")}</button><button class="btn ghost" data-v="0">Cancelar</button></div></div>`;
    const inp = d.querySelector("input");
    const done = (v) => { d.remove(); resolve(v); };
    d.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (b) return done(b.dataset.v === "1" ? inp.value : null);
      if (e.target === d) done(null);
    });
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") done(inp.value); if (e.key === "Escape") done(null); });
    document.body.appendChild(d);
    inp.focus(); inp.select();
  });
}
// Renomeia a carteira: nome, saldos e movimentações mudam juntos no servidor; filtros salvos acompanham
async function renameWallet(w) {
  const v = await promptBox(`Novo nome para “${w.label}”`, w.label, { hint: "Muda em todo o app: painel, filtros, movimentações e Imposto de Renda. O custo e o histórico não mudam.", ok: "Renomear" });
  if (v == null) return;
  const novo = v.trim();
  if (!novo || novo === w.label) return;
  const { data, error } = await sb.rpc("rename_wallet", { p_wallet: w.id, p_label: novo });
  if (error) return toast(`✗ ${esc(error.message)}`, "err");
  const old = w.label;
  w.label = data || novo;
  for (const h of S.holdings) if (h.wallet_id === w.id) h.source = w.label;
  for (const t of S.txs || []) if (t.wallet_id === w.id) t.source = w.label;
  if (S.filters.locals.includes(old)) { S.filters.locals = S.filters.locals.map((x) => (x === old ? w.label : x)); saveFilters(); }
  if (Array.isArray(S.movSrc)) S.movSrc = S.movSrc.map((x) => (x === old ? w.label : x));
  toast(`✓ “${esc(old)}” agora se chama “${esc(w.label)}”.`);
  renderAll();
}
function confirmBox(text, opt = {}) {
  return new Promise((resolve) => {
    const d = document.createElement("div");
    d.className = "modal";
    d.innerHTML = `<div class="modal-card" style="max-width:${opt.html ? 520 : 420}px">${opt.html ? text : `<p>${esc(text)}</p>`}<div class="row-btns"><button class="btn ${opt.ok ? "" : "danger"}" data-v="1">${esc(opt.ok || "Excluir")}</button><button class="btn ghost" data-v="0">Cancelar</button></div></div>`;
    d.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b && e.target !== d) return;
      d.remove();
      resolve(b?.dataset.v === "1");
    });
    document.body.appendChild(d);
  });
}

const EYE_ON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 19c-6.5 0-10-7-10-7a18.5 18.5 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c6.5 0 10 7 10 7a18.5 18.5 0 0 1-2.16 3.19M1 1l22 22"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/></svg>';

// ------------------------------------------------------------------ login
async function start() {
  bind();
  renderWalletForm();
  resetManualForm();
  const { data } = await sb.auth.getSession();
  if (data.session) return enter(data.session.user);
  $("#login").classList.remove("hidden");
  const msg = $("#login-msg");
  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    msg.className = "msg";
    msg.textContent = "Entrando…";
    const { data, error } = await sb.auth.signInWithPassword({ email: $("#email").value, password: $("#password").value });
    if (error) {
      msg.className = "msg err";
      msg.textContent = error.message.includes("not confirmed") ? "Confirme o e-mail antes de entrar (veja sua caixa de entrada)." : "E-mail ou senha incorretos.";
      return;
    }
    enter(data.user);
  });
  $("#signup").addEventListener("click", async () => {
    if (!$("#login-form").reportValidity()) return;
    msg.className = "msg";
    msg.textContent = "Criando conta…";
    const { data, error } = await sb.auth.signUp({ email: $("#email").value, password: $("#password").value, options: { emailRedirectTo: location.href } });
    if (error) {
      msg.className = "msg err";
      msg.textContent = error.message;
      return;
    }
    if (data.session) return enter(data.user);
    msg.textContent = "Conta criada. Clique no link de confirmação que chegou no seu e-mail e depois entre aqui.";
  });
}
async function enter(user) {
  S.user = user;
  $("#login").classList.add("hidden");
  $("#app").classList.remove("hidden");
  try {
    await loadAll();
  } catch (e) {
    alertMsg(`Não consegui carregar os dados: ${e.message}`);
  }
}
start();
