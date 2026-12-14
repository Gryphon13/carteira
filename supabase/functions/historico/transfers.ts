// Regras puras (sem banco nem rede), usadas pela função e pelos testes.
export const STABLE = new Set(["USDT", "USDC", "FDUSD", "BUSD", "DAI", "TUSD", "USDP", "USD1", "USDE", "PYUSD"]);
// variantes de dólar digital (USDC.e de pontes, USDT0 etc.) contam como dólar: custo = valor em US$
export const isStab = (a: string) => STABLE.has(a) || /^[A-Z]*USDC(E)?$|^[A-Z]*USDT0?$|^USDC\.E$/.test(String(a || "").toUpperCase());
// ---------------------------------------------------------------- transferências entre contas próprias
export const ALIAS: Record<string, string> = { BTCB: "BTC", WETH: "ETH", WBTC: "BTC" };
// o mesmo dólar digital com nomes diferentes (USDC.e na carteira = ARBUSDCE na Binance)
export const norm = (x: string) => {
  const u = String(x || "").toUpperCase();
  if (ALIAS[u]) return ALIAS[u];
  if (/^[A-Z]*USDC(\.?E)?$/.test(u)) return "USDC";
  if (/^[A-Z]*USDT0?$/.test(u)) return "USDT";
  return u;
};
export function buildTransfers(moves: any[], apiMoves: any[], cdc: any[], wtx: any[]) {
  const T = (r: any) => new Date(r.ts).getTime();
  const H = 3600_000;
  // saques/depósitos da API que já estão no extrato (CSV) não contam duas vezes
  const csvX = moves.filter((m) => /^csv-(in|out)-/.test(m.tx_hash || ""));
  const apiKeep = apiMoves.filter((a) => !csvX.some((c) => c.direction === a.direction && norm(c.symbol) === norm(a.symbol) &&
    Math.abs(Number(c.amount) - Number(a.amount)) <= Math.max(1e-9, Number(a.amount) * 0.002) && Math.abs(T(c) - T(a)) < 2 * H));
  type X = { r: any; venue: string; dir: string; sym: string; amt: number; t: number };
  const ex: X[] = [
    ...csvX.map((r) => ({ r, venue: "binance", dir: r.direction, sym: norm(r.symbol), amt: Number(r.amount), t: T(r) })),
    ...apiKeep.map((r) => ({ r, venue: "binance", dir: r.direction, sym: norm(r.symbol), amt: Number(r.amount), t: T(r) })),
    ...cdc.filter((r) => r.symbol !== "BRL" && ((r.direction === "in" && /Deposit/i.test(r.counterparty || "")) || (r.direction === "out" && /Withdraw/i.test(r.counterparty || ""))))
      .map((r) => ({ r, venue: "cryptocom", dir: r.direction, sym: norm(r.symbol), amt: Number(r.amount), t: T(r) })),
  ].filter((x) => x.amt > 0);
  const wl = wtx.map((r) => ({ r, dir: r.direction, sym: norm(r.symbol), amt: Number(r.amount), t: T(r) })).filter((x) => x.amt > 0);
  const used = new Set<any>();
  const map = new Map<any, { kind: "toWallet" | "fromWallet" | "x2x" | "skip"; recv: number }>();
  const stats = { para_carteira: 0, da_carteira: 0, entre_corretoras: 0 };
  // o valor que chega pode ser menor (taxa), nunca maior; até 10% de taxa
  const fits = (sent: number, got: number) => got <= sent * 1.0005 + 1e-9 && got >= sent * 0.9;
  const best = <C extends { t: number; r: any }>(c: C[], t0: number) => c.sort((a, b) => Math.abs(a.t - t0) - Math.abs(b.t - t0))[0];
  for (const o of ex.filter((x) => x.dir === "out")) {
    // corretora → outra corretora
    const e2 = best(ex.filter((x) => x.dir === "in" && x.venue !== o.venue && !used.has(x.r) && x.sym === o.sym && fits(o.amt, x.amt) && x.t >= o.t - H && x.t <= o.t + 24 * H), o.t);
    if (e2) { used.add(e2.r); map.set(o.r, { kind: "x2x", recv: e2.amt }); map.set(e2.r, { kind: "skip", recv: e2.amt }); stats.entre_corretoras++; continue; }
    // corretora → carteira própria
    const w = best(wl.filter((x) => x.dir === "in" && !used.has(x.r) && x.sym === o.sym && fits(o.amt, x.amt) && x.t >= o.t - H && x.t <= o.t + 24 * H), o.t);
    if (w) { used.add(w.r); map.set(o.r, { kind: "toWallet", recv: w.amt }); stats.para_carteira++; }
  }
  for (const i of ex.filter((x) => x.dir === "in" && !map.has(x.r))) {
    // carteira própria → corretora
    const w = best(wl.filter((x) => x.dir === "out" && !used.has(x.r) && x.sym === i.sym && fits(x.amt, i.amt) && x.t >= i.t - 24 * H && x.t <= i.t + H), i.t);
    if (w) { used.add(w.r); map.set(i.r, { kind: "fromWallet", recv: i.amt }); stats.da_carteira++; }
  }
  return { map, apiKeep, stats };
}

