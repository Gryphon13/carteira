// Contas puras do app (sem tela nem banco), separadas para poderem ser testadas.
export const DAY_MS = 86400e3;
const DAY = DAY_MS;

// Resultado de uma posição: custo e resultado em US$ e em R$.
// st = preço médio manual {avg_cost_usd, avg_cost_brl}; cb = custo calculado {qty, cost_usd, cost_brl}; fx = R$ por US$ hoje
export function pnlFor({ amount, p, fx, st = {}, cb = null }) {
  // custo em US$ e em R$: o resultado em reais usa o dólar da época de cada compra (não o de hoje)
  let pnlUsd = null, costUsd = null, costBrl = null;
  // usdApprox: custo em US$ convertido pelo dólar de HOJE (preço médio manual só em R$)
  let usdApprox = false;
  if (st.avg_cost_usd && p != null) {
    costUsd = st.avg_cost_usd * amount;
    if (st.avg_cost_brl) costBrl = st.avg_cost_brl * amount;
    pnlUsd = p * amount - costUsd;
  } else if (st.avg_cost_brl && p != null && fx) {
    costBrl = st.avg_cost_brl * amount;
    costUsd = costBrl / fx;
    pnlUsd = p * amount - costUsd;
    usdApprox = true;
  }
  let avgSrc = st.avg_cost_usd || st.avg_cost_brl ? "manual" : null;
  if (!avgSrc && cb && Number(cb.qty) > 0 && p != null) {
    costUsd = (Number(cb.cost_usd) / Number(cb.qty)) * amount;
    costBrl = Number(cb.cost_brl) > 0 ? (Number(cb.cost_brl) / Number(cb.qty)) * amount : null;
    pnlUsd = p * amount - costUsd;
    avgSrc = "binance";
  }
  const valueBrl = p != null && fx ? p * amount * fx : null;
  // sem custo em R$ conhecido (preço médio manual só em US$): usa o dólar de hoje e avisa
  const fxKnown = costBrl != null;
  if (costBrl == null && costUsd != null && fx) costBrl = costUsd * fx;
  const pnlBrl = costBrl != null && valueBrl != null ? valueBrl - costBrl : null;
  // o efeito do câmbio só existe quando os dois custos (US$ e R$) são históricos
  const fxEffect = fxKnown && !usdApprox && pnlBrl != null && pnlUsd != null && fx ? pnlBrl - pnlUsd * fx : null;
  return { pnlUsd, costUsd, costBrl, pnlBrl, fxKnown, fxEffect, avgSrc, usdApprox };
}

// TIR (XIRR): a taxa anual que faz o valor presente de todos os aportes, retiradas e do saldo de hoje dar zero
export function xirr(cf) {
  const f = cf.filter((x) => x.v && isFinite(x.v)).sort((a, b) => a.t - b.t);
  if (f.length < 2 || !f.some((x) => x.v < 0) || !f.some((x) => x.v > 0)) return null;
  const t0 = f[0].t, Y = 365.25 * DAY;
  const npv = (r) => f.reduce((a, x) => a + x.v / Math.pow(1 + r, (x.t - t0) / Y), 0);
  let lo = -0.9999, hi = 10, flo = npv(lo), fhi = npv(hi);
  if (flo * fhi > 0) return null;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2, fm = npv(mid);
    if (Math.abs(fm) < 1e-7 || hi - lo < 1e-9) return mid;
    if (flo * fm < 0) { hi = mid; fhi = fm; } else { lo = mid; flo = fm; }
  }
  return (lo + hi) / 2;
}
// retorno ponderado pelo tempo: encadeia o resultado de cada dia, tirando o efeito dos aportes e retiradas
// retorno ponderado pelo tempo: encadeia o resultado de cada intervalo entre fotos, tirando o efeito dos aportes e retiradas
// (aporte/retirada contado no fim do intervalo). Fator ≤ 0 = perda total ou intervalo inconsistente: entra como −100% e é sinalizado.
// key "usd" ou "brl"; cada foto: { taken_at, cripto (US$), usd_brl, brl? (reais parados na corretora, em US$) }
export function twr(snaps, flows, key) {
  const days = new Map();
  let missing = 0;
  const num = (x) => (x == null || x === "" ? NaN : Number(x));
  for (const s of snaps) {
    // dado ausente (valor ou câmbio nulo) NÃO vira zero: a foto é ignorada e contada como faltante
    const c = num(s.cripto), fx = num(s.usd_brl);
    if (!isFinite(c) || (key !== "usd" && !(fx > 0))) { missing++; continue; }
    const cu = c - (Number(s.brl) || 0);
    const v = key === "usd" ? cu : cu * fx;
    if (v > 0 || days.size) days.set(Math.floor(new Date(s.taken_at).getTime() / DAY), { t: new Date(s.taken_at).getTime(), v });
  }
  const pts = [...days.values()].sort((a, b) => a.t - b.t);
  if (pts.length < 2) return null;
  let acc = 1, fi = 0, bad = 0;
  const fl = flows.map((x) => ({ t: new Date(x.ts).getTime(), v: Number(x[key]) })).sort((a, b) => a.t - b.t);
  while (fi < fl.length && fl[fi].t <= pts[0].t) fi++;
  for (let i = 1; i < pts.length; i++) {
    let contrib = 0;
    while (fi < fl.length && fl[fi].t <= pts[i].t) { contrib -= fl[fi].v; fi++; }
    if (!(pts[i - 1].v > 0)) { if (pts[i].v - contrib > 0) bad++; continue; } // começou zerado: sem base para medir
    const r = (pts[i].v - contrib) / pts[i - 1].v;
    if (!isFinite(r)) { bad++; continue; }
    if (r <= 0) { acc = 0; bad += r < 0 ? 1 : 0; continue; }
    acc *= r;
  }
  return { r: acc - 1, from: pts[0].t, to: pts[pts.length - 1].t, bad, missing };
}
