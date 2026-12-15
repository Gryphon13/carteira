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

// ---------------------------------------------------------------- calendário de dias úteis (B3 / CDI)
// feriados nacionais fixos + móveis (Carnaval, Sexta-feira Santa, Corpus Christi); 20/11 nacional desde 2024
function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return Date.UTC(y, month - 1, day);
}
const holCache = new Map();
export function brHolidays(y) {
  if (holCache.has(y)) return holCache.get(y);
  const e = easter(y), D = 86400e3;
  const s = new Set([[0, 1], [3, 21], [4, 1], [8, 7], [9, 12], [10, 2], [10, 15], [11, 25]].map(([m, d]) => Date.UTC(y, m, d)));
  if (y >= 2024) s.add(Date.UTC(y, 10, 20));
  for (const off of [-48, -47, -2, 60]) s.add(e + off * D); // Carnaval (seg/ter), Sexta-feira Santa, Corpus Christi
  holCache.set(y, s);
  return s;
}
export const isBizDay = (ms) => {
  const d = new Date(ms), day0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()), wd = d.getUTCDay();
  return wd !== 0 && wd !== 6 && !brHolidays(d.getUTCFullYear()).has(day0);
};
// dias úteis que faltam numa série diária (CDI) entre o primeiro e o último ponto; pts = [{t: segundos, r}]
export function cdiGaps(pts) {
  const D = 86400e3, have = new Set(pts.map((p) => Math.floor((p.t * 1000) / D) * D));
  if (!have.size) return [];
  const sorted = [...have].sort((a, b) => a - b), out = [];
  for (let t = sorted[0]; t <= sorted[sorted.length - 1]; t += D) if (isBizDay(t) && !have.has(t)) out.push(t);
  return out;
}
// existe algum dia útil entre a e b (exclusive)? — para aceitar um aporte no fim de semana antes do 1º ponto do CDI
export function bizDaysBetween(a, b) {
  const D = 86400e3; let n = 0;
  for (let t = Math.floor(a / D) * D + D; t < Math.floor(b / D) * D; t += D) if (isBizDay(t)) n++;
  return n;
}
// cotação diária de uma série da Binance sem estender além do último dado real (no máximo maxAge dias)
export function closeAtStrict(k, day, maxAge = 5) {
  if (!k || k.d0 == null) return null;
  const i = Math.round((day - k.d0) / DAY);
  if (i < 0) return null;
  // idade pela última observação REAL (k.r: "1" real, "0" preenchido para o gráfico), não pela posição no vetor
  let j = Math.min(i, k.c.length - 1);
  if (typeof k.r === "string") while (j >= 0 && k.r[j] !== "1") j--;
  if (j < 0 || i - j > maxAge) return null;
  return k.c[j] ?? null;
}
// Idade (em dias) da cotação usada para o dia; null se não há observação real antes.
export function closeAge(k, day) {
  if (!k || k.d0 == null) return null;
  const i = Math.round((day - k.d0) / DAY);
  if (i < 0) return null;
  let j = Math.min(i, k.c.length - 1);
  if (typeof k.r === "string") while (j >= 0 && k.r[j] !== "1") j--;
  return j < 0 ? null : i - j;
}

// ---------------------------------------------------------------- ano declarado × números de agora
// status: "pendente" (falta algum número de agora para comparar), "identico" (tudo igual ao centavo),
// "pequena" (só diferenças abaixo de R$ 1), "diferente". Custo desconhecido nunca vira zero.
export function compareDeclared(saved, now) {
  const cents = (v) => (v == null || !isFinite(Number(v)) ? null : Math.round(Number(v) * 100));
  const campos = [], pend = [];
  const money = (campo, a, b) => {
    const A = cents(a), B = cents(b);
    if (A == null || B == null) { pend.push(campo); return; }
    if (A !== B) campos.push({ campo, antes: A / 100, agora: B / 100, dif: (B - A) / 100 });
  };
  money("lucro", saved.lucro, now.lucro);
  if (saved.bens_incompleto || now.bens_incompleto) pend.push("custo em 31/12 (há ativo sem custo)");
  money("custo em 31/12", saved.bens, now.bens);
  if (saved.alienacoes != null && now.alienacoes != null && saved.alienacoes !== now.alienacoes) campos.push({ campo: "alienações", antes: saved.alienacoes, agora: now.alienacoes, dif: now.alienacoes - saved.alienacoes, contagem: true });
  const ativos = [];
  const key = (x) => x.ativo + "|" + (x.local || "");
  const A = new Map((saved.composicao || []).map((x) => [key(x), x])), B = new Map((now.composicao || []).map((x) => [key(x), x]));
  for (const k of new Set([...A.keys(), ...B.keys()])) {
    const a = A.get(k), b = B.get(k);
    const qa = a ? Math.round(Number(a.qtd) * 1e8) : 0, qb = b ? Math.round(Number(b.qtd) * 1e8) : 0;
    const ca = a ? cents(a.custo) : 0, cb = b ? cents(b.custo) : 0;
    if (qa !== qb || ca !== cb) ativos.push({ ativo: (a || b).ativo, local: (a || b).local || null, qtd_antes: a?.qtd ?? 0, qtd_agora: b?.qtd ?? 0, custo_antes: a?.custo ?? null, custo_agora: b?.custo ?? null });
  }
  const regras = saved.regras && now.regras && saved.regras !== now.regras ? { antes: saved.regras, agora: now.regras } : null;
  const status = pend.length ? "pendente"
    : campos.some((c) => c.contagem || Math.abs(c.dif) >= 1) || ativos.some((x) => x.custo_antes == null || x.custo_agora == null || Math.abs((x.custo_agora ?? 0) - (x.custo_antes ?? 0)) >= 1 || x.qtd_antes !== x.qtd_agora) ? "diferente"
    : campos.length || ativos.length ? "pequena" : "identico";
  return { status, campos, ativos, pend, regras };
}

// ---------------------------------------------------------------- valor em reais digitado (formato brasileiro)
// Aceita "1.234,56", "1234,56", "500,99", "-12,30", "R$ 1.000". Recusa o que só faria sentido no formato
// internacional ("500.99", "1,234.56") em vez de adivinhar. Vazio = null (campo opcional).
export function parseBRL(input) {
  // espaço só nas pontas e logo depois do "R$"; espaço entre dígitos (inclusive o invisível de textos copiados) é recusado
  const raw = String(input ?? "");
  const SP = /[\s\u00a0\u2007\u202f]/;
  let t = raw.replace(/^[\s\u00a0\u2007\u202f]+|[\s\u00a0\u2007\u202f]+$/g, "");
  if (!t) return { ok: true, v: null };
  const shown = t;
  if (/^[-−]?R\$/i.test(t)) { t = t.replace(/^([-−]?)R\$[\s\u00a0\u2007\u202f]*/i, "$1"); }
  if (!t) return { ok: false, erro: "Depois de “R$” falta o número. Digite um valor (ex.: 1.234,56) ou deixe o campo vazio." };
  if (SP.test(t)) {
    const sug = /^[-−]?\d+[\s\u00a0\u2007\u202f]\d{1,2}$/.test(t) ? ` Quis dizer ${t.replace(SP, ",")}?` : "";
    return { ok: false, erro: `“${shown}” tem espaço entre os dígitos.${sug} Use vírgula para os centavos e ponto (ou nada) para os milhares (ex.: 1.234,56).` };
  }
  t = t.replace(/^−/, "-");
  const neg = t.startsWith("-");
  if (neg) t = t.slice(1);
  let v = null;
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(t)) v = Number(t.replace(/\./g, "").replace(",", "."));
  else if (/^\d+(,\d{1,2})?$/.test(t)) v = Number(t.replace(",", "."));
  else if (/^\d+\.\d{1,2}$/.test(t) || /^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(t))
    return { ok: false, erro: `“${shown}” parece estar no formato internacional. Use vírgula para os centavos (ex.: 1.234,56).` };
  else return { ok: false, erro: `“${shown}” não é um valor em reais válido (ex.: 1.234,56).` };
  return { ok: true, v: neg ? -v : v };
}

// Valor que você informou × o que o app calculou (separado da comparação entre cálculos).
// Enquanto faltar custo de algum ativo, o total calculado é só subtotal: a comparação do custo fica pendente
// (com a lista dos ativos sem custo); o lucro continua sendo comparado. Com tudo conhecido, compara até o centavo.
export function compareInformed(informado, calculado) {
  const out = [];
  if (!informado) return out;
  const cents = (v) => (v == null || !isFinite(Number(v)) ? null : Math.round(Number(v) * 100));
  for (const [k, nome] of [["lucro", "lucro"], ["bens", "custo em 31/12"]]) {
    const I = cents(informado[k]), C = cents(calculado?.[k]);
    if (I == null) continue;
    if (k === "bens" && calculado?.bens_incompleto) { out.push({ campo: nome, informado: I / 100, calculado: C == null ? null : C / 100, dif: null, pendente: true, sem_custo: calculado.sem_custo || [] }); continue; }
    if (C == null) out.push({ campo: nome, informado: I / 100, calculado: null, dif: null });
    else if (I !== C) out.push({ campo: nome, informado: I / 100, calculado: C / 100, dif: (I - C) / 100 });
  }
  return out;
}
