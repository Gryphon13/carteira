// Regras puras (sem banco nem rede), usadas pela função e pelos testes.
import { STABLE_LIST, isStab, norm, ALIAS, isStakingPool } from "../../../regras.js";
export { isStab, norm, ALIAS, isStakingPool };
export const STABLE = new Set<string>(STABLE_LIST);

const H = 3600_000;
const T = (r: any) => new Date(r.ts).getTime();
// o valor que chega pode ser menor (taxa), nunca maior; até 10% de taxa
export const fits = (sent: number, got: number) => got <= sent * 1.0005 + 1e-9 && got >= sent * 0.9;
// nota de um par (menor é melhor): 1 ponto por hora de diferença + 0,5 ponto por 1% de taxa
export const pairScore = (dtMs: number, sent: number, got: number) => Math.abs(dtMs) / H + 50 * (1 - got / sent);

type X = { r: any; venue: string; dir: string; sym: string; amt: number; t: number; wallet?: string; net?: string };
type Pair = { from: X; to: X; kind: "x2x" | "toWallet" | "fromWallet" | "w2w"; s: number };

// rules.v22: regras da 3ª auditoria (API×CSV pela menor distância global; conflitos entre combinações de pares)
export function buildTransfers(moves: any[], apiMoves: any[], cdc: any[], wtx: any[], rules: { v22?: boolean } = {}) {
  // 04 — saque/depósito da API que já está no extrato (CSV): cada linha do extrato cobre UMA linha da API
  const csvX = moves.filter((m) => /^csv-(in|out)-/.test(m.tx_hash || ""));
  const usedCsv = new Set<any>();
  const apiKeep: any[] = [];
  const sameMove = (c: any, a: any) => c.direction === a.direction && norm(c.symbol) === norm(a.symbol) &&
    Math.abs(Number(c.amount) - Number(a.amount)) <= Math.max(1e-9, Number(a.amount) * 0.002) && Math.abs(T(c) - T(a)) < 2 * H;
  if (rules.v22) {
    // todos os pares extrato × API, do mais próximo no tempo ao mais distante; cada lado usado uma vez
    const cand: [any, any, number][] = [];
    for (const a of apiMoves) for (const c of csvX) if (sameMove(c, a)) cand.push([c, a, Math.abs(T(c) - T(a))]);
    cand.sort((x, y) => x[2] - y[2]);
    const usedApi = new Set<any>();
    for (const [c, a] of cand) if (!usedCsv.has(c) && !usedApi.has(a)) { usedCsv.add(c); usedApi.add(a); }
    for (const a of apiMoves) if (!usedApi.has(a)) apiKeep.push(a);
  } else {
    for (const a of [...apiMoves].sort((x, y) => T(x) - T(y))) {
      const c = csvX.filter((c) => !usedCsv.has(c) && sameMove(c, a)).sort((x, y) => Math.abs(T(x) - T(a)) - Math.abs(T(y) - T(a)))[0];
      if (c) usedCsv.add(c); else apiKeep.push(a);
    }
  }
  const ex: X[] = [
    ...csvX.map((r) => ({ r, venue: "binance", dir: r.direction, sym: norm(r.symbol), amt: Number(r.amount), t: T(r) })),
    ...apiKeep.map((r) => ({ r, venue: "binance", dir: r.direction, sym: norm(r.symbol), amt: Number(r.amount), t: T(r) })),
    ...cdc.filter((r) => r.symbol !== "BRL" && ((r.direction === "in" && /Deposit/i.test(r.counterparty || "")) || (r.direction === "out" && /Withdraw/i.test(r.counterparty || ""))))
      .map((r) => ({ r, venue: "cryptocom", dir: r.direction, sym: norm(r.symbol), amt: Number(r.amount), t: T(r) })),
  ].filter((x) => x.amt > 0);
  const wl: X[] = wtx.map((r) => ({ r, venue: "wallet", dir: r.direction, sym: norm(r.symbol), amt: Number(r.amount), t: T(r), wallet: r.wallet_id, net: r.network }))
    .filter((x) => x.amt > 0);

  // 03 — todos os candidatos de todos os lados, com nota; depois escolhe os melhores pares sem repetir ninguém
  const pairs: Pair[] = [];
  const bySym = (list: X[], dir: string) => {
    const m = new Map<string, X[]>();
    for (const x of list) if (x.dir === dir) (m.get(x.sym) || m.set(x.sym, []).get(x.sym)!).push(x);
    return m;
  };
  const exIn = bySym(ex, "in"), wIn = bySym(wl, "in");
  const win = (from: X, to: X) => to.t - from.t >= -H && to.t - from.t <= 24 * H;
  const add = (from: X, to: X, kind: Pair["kind"]) => {
    if (win(from, to) && fits(from.amt, to.amt)) pairs.push({ from, to, kind, s: pairScore(to.t - from.t, from.amt, to.amt) });
  };
  for (const o of ex.filter((x) => x.dir === "out")) {
    for (const i of exIn.get(o.sym) || []) if (i.venue !== o.venue) add(o, i, "x2x");
    for (const w of wIn.get(o.sym) || []) add(o, w, "toWallet");
  }
  for (const o of wl.filter((x) => x.dir === "out")) {
    for (const i of exIn.get(o.sym) || []) add(o, i, "fromWallet");
    // entre carteiras suas (ou a mesma carteira em outra rede, por ponte)
    for (const w of wIn.get(o.sym) || []) if (w.r !== o.r && (w.wallet !== o.wallet || w.net !== o.net)) add(o, w, "w2w");
  }
  pairs.sort((a, b) => a.s - b.s);
  const used = new Set<any>();
  const map = new Map<any, { kind: "toWallet" | "fromWallet" | "x2x" | "skip"; recv: number }>();
  const walletUsed = new Set<any>();
  const stats = { para_carteira: 0, da_carteira: 0, entre_corretoras: 0, entre_carteiras: 0, ambiguas: 0 };
  const chosen: Pair[] = [];
  for (const p of pairs) {
    if (used.has(p.from.r) || used.has(p.to.r)) continue;
    used.add(p.from.r); used.add(p.to.r);
    chosen.push(p);
    if (p.kind === "x2x") { map.set(p.from.r, { kind: "x2x", recv: p.to.amt }); map.set(p.to.r, { kind: "skip", recv: p.to.amt }); stats.entre_corretoras++; }
    else if (p.kind === "toWallet") { map.set(p.from.r, { kind: "toWallet", recv: p.to.amt }); walletUsed.add(p.to.r); stats.para_carteira++; }
    else if (p.kind === "fromWallet") { map.set(p.to.r, { kind: "fromWallet", recv: p.to.amt }); walletUsed.add(p.from.r); stats.da_carteira++; }
    else { walletUsed.add(p.from.r); walletUsed.add(p.to.r); stats.entre_carteiras++; }
  }
  // ambíguas: havia outro candidato quase tão bom (até 1 ponto de diferença) para a mesma ponta
  const ambiguous: any[] = [];
  const side = (x: X) => ({ ts: x.r.ts, qtd: x.amt, lado: x.venue === "wallet" ? (x.net || "carteira") : x.venue, dir: x.dir });
  for (const c of chosen) {
    const rivals = pairs.filter((p) => p !== c && (p.from === c.from || p.to === c.to) && p.s <= c.s + 1);
    if (rivals.length) {
      stats.ambiguas++;
      ambiguous.push({ ts: c.from.r.ts, ativo: c.from.sym, qtd: c.from.amt, tipo: c.kind, outros: rivals.length,
        escolhido: { de: side(c.from), para: side(c.to), nota: +c.s.toFixed(3) },
        alternativas: rivals.map((p) => ({ de: side(p.from), para: side(p.to), nota: +p.s.toFixed(3) })) });
    }
  }
  // confiança: "comprovada" quando as duas pontas têm o mesmo identificador de transação na blockchain; senão "provável"
  const hashOf = (r: any) => String(r?.tx_hash || "").toLowerCase().replace(/^0x/, "").split("-")[0];
  (stats as any).comprovadas = 0; (stats as any).provaveis = 0;
  for (const c of chosen) {
    const h1 = hashOf(c.from.r), h2 = hashOf(c.to.r);
    if (h1 && h1.length >= 32 && !h1.startsWith("csv") && h1 === h2) (stats as any).comprovadas++; else (stats as any).provaveis++;
  }
  // conflitos (v22): uma ponta ficou sem par porque o candidato dela foi usado por um par que tinha alternativa livre.
  // Outra combinação também fecharia dentro das tolerâncias — não troco nada, mas marco para revisão.
  const conflicts: any[] = [];
  if (rules.v22) {
    const chosenBy = new Map<any, Pair>();
    for (const c of chosen) { chosenBy.set(c.from.r, c); chosenBy.set(c.to.r, c); }
    const free = (x: any) => !used.has(x);
    const seen = new Set<Pair>();
    for (const p of pairs) {
      const fromFree = free(p.from.r), toFree = free(p.to.r);
      if (fromFree === toFree) continue; // ou os dois livres (não casou por outro motivo) ou os dois usados
      const c = chosenBy.get(fromFree ? p.to.r : p.from.r)!;
      if (!c || seen.has(c)) continue;
      // a ponta usada por c tem alternativa livre?
      const otherEnd = fromFree ? c.from : c.to;
      const alt = pairs.some((q) => q !== c && (fromFree ? q.from === otherEnd && free(q.to.r) : q.to === otherEnd && free(q.from.r)));
      if (!alt) continue;
      seen.add(c);
      stats.ambiguas++;
      const loose = fromFree ? p.from : p.to;
      conflicts.push({ ts: c.from.r.ts, ativo: c.from.sym, qtd: c.from.amt, tipo: c.kind, outros: "conflito",
        sem_par: { ts: loose.r.ts, qtd: loose.amt, lado: loose.venue, direcao: loose.dir } });
    }
  }
  return { map, apiKeep, stats, walletUsed, ambiguous: [...ambiguous, ...conflicts] };
}

// saídas das suas carteiras que não casaram com nada viram baixa NA DATA, mas só a parte que nunca voltou:
// moeda que sai para um destino desconhecido e depois entra de volta (outra carteira sua não cadastrada,
// staking, troca e destroca) não é venda. Entradas sem origem conhecida "devolvem" as saídas mais antigas (FIFO).
// rules.v22: só conta como devolução a entrada em até 180 dias depois da saída
export function unmatchedWalletOuts(wtx: any[], walletUsed: Set<any>, rules: { v22?: boolean; backDays?: number } = {}) {
  // prazo é critério de triagem, não prova; a simulação compara 90/180/365 dias
  const MAXBACK = rules.backDays ? rules.backDays * 24 * H : rules.v22 ? 180 * 24 * H : Infinity;
  const free = wtx.filter((r) => !walletUsed.has(r) && Number(r.amount) > 0 && !isStab(r.symbol))
    .sort((a, b) => T(a) - T(b));
  const open = new Map<string, { r: any; left: number }[]>(); // saídas ainda sem volta, por ativo
  for (const r of free) {
    const k = norm(r.symbol);
    if (r.direction === "out") {
      if (isStakingPool(r.counterparty)) continue; // staking da Polkadot: continua sendo seu
      (open.get(k) || open.set(k, []).get(k)!).push({ r, left: Number(r.amount) });
    } else {
      let q = Number(r.amount);
      for (const o of open.get(k) || []) {
        if (q <= 1e-12) break;
        if (T(r) - T(o.r) > MAXBACK) continue; // saída antiga demais: a entrada nova não a desfaz
        const take = Math.min(q, o.left);
        o.left -= take; q -= take;
      }
    }
  }
  const out: any[] = [];
  for (const list of open.values()) for (const o of list) if (o.left > 1e-9) out.push({ ...o.r, amount: o.left, parcial: o.left < Number(o.r.amount) - 1e-9 });
  return out.sort((a, b) => T(a) - T(b));
}

// regra da v2.0 (sequencial, procura outra corretora antes da carteira) — só para diagnóstico/comparação na simulação
export function buildTransfersV20(moves: any[], apiMoves: any[], cdc: any[], wtx: any[]) {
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
