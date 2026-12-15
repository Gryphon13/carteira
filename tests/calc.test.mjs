// Testes com dados fictícios. Rodar: node --experimental-strip-types --test tests/calc.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { pnlFor, xirr, twr, compareDeclared, closeAtStrict, cdiGaps, bizDaysBetween, parseBRL, compareInformed, closeAge } from "../calc.js";
import { buildTransfers, norm, isStab } from "../supabase/functions/historico/transfers.ts";

const D = 86400e3, H = 3600e3;
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≠ ${b}`);

test("02: US$ 100 comprado a R$ 5 e vendido a R$ 6 → 0% em US$, +20% em R$", () => {
  const r = pnlFor({ amount: 1, p: 100, fx: 6, cb: { qty: 1, cost_usd: 100, cost_brl: 500 } });
  near(r.pnlUsd, 0);
  near(r.pnlBrl, 100);
  near(r.pnlBrl / r.costBrl, 0.2);
  near(r.fxEffect, 100);
  assert.equal(r.fxKnown, true);
  assert.equal(r.avgSrc, "binance");
});

test("02: preço médio manual só em US$ → R$ pelo dólar de hoje, marcado como aproximado", () => {
  const r = pnlFor({ amount: 2, p: 150, fx: 5, st: { avg_cost_usd: 100 } });
  near(r.pnlUsd, 100);
  near(r.costBrl, 1000);
  near(r.pnlBrl, 500);
  assert.equal(r.fxKnown, false);
  assert.equal(r.fxEffect, null);
});

test("02: preço médio manual em R$ manda sobre o calculado", () => {
  const r = pnlFor({ amount: 10, p: 2, fx: 5, st: { avg_cost_brl: 8 }, cb: { qty: 10, cost_usd: 50, cost_brl: 250 } });
  assert.equal(r.avgSrc, "manual");
  near(r.costBrl, 80);
  near(r.pnlBrl, 20);
});

test("05: TIR de 10% ao ano", () => {
  const t0 = Date.UTC(2024, 0, 1);
  near(xirr([{ t: t0, v: -1000 }, { t: t0 + 365.25 * D, v: 1100 }]), 0.1, 1e-6);
});

test("05: TIR sem entrada ou sem saída não existe", () => {
  assert.equal(xirr([{ t: 0, v: -1 }, { t: D, v: -1 }]), null);
});

test("05: retorno ponderado pelo tempo tira o efeito do aporte", () => {
  const t0 = Date.UTC(2026, 0, 1);
  const snaps = [
    { taken_at: new Date(t0).toISOString(), cripto: 100, usd_brl: 5 },
    { taken_at: new Date(t0 + D).toISOString(), cripto: 160, usd_brl: 5 }, // +50 de aporte, +10 de ganho
    { taken_at: new Date(t0 + 2 * D).toISOString(), cripto: 132, usd_brl: 5 }, // −20%
  ];
  const flows = [{ ts: new Date(t0 + D / 2).toISOString(), usd: -50, brl: -250 }];
  near(twr(snaps, flows, "usd").r, 1.1 * 0.825 - 1, 1e-9);
});

test("01: saque da corretora para carteira própria é transferência (só a taxa conta)", () => {
  const T = Date.UTC(2021, 10, 22, 2, 46);
  const out = { ts: new Date(T).toISOString(), direction: "out", symbol: "DOT", amount: "50", tx_hash: "csv-out-1" };
  const win = { ts: new Date(T - 90e3).toISOString(), direction: "in", symbol: "DOT", amount: "49.9" };
  const x = buildTransfers([out], [], [], [win]);
  assert.deepEqual(x.map.get(out), { kind: "toWallet", recv: 49.9 });
  assert.equal(x.stats.para_carteira, 1);
});

test("01: ida e volta Binance → Trezor → Binance", () => {
  const T = Date.UTC(2026, 10, 7);
  const o = { ts: new Date(T).toISOString(), direction: "out", symbol: "BTC", amount: "0.01", tx_hash: "abc" }; // saque pela API
  const wi = { ts: new Date(T + 20 * 60e3).toISOString(), direction: "in", symbol: "BTC", amount: "0.00998" };
  const wo = { ts: new Date(T + 5 * D).toISOString(), direction: "out", symbol: "BTC", amount: "0.00998" };
  const i = { ts: new Date(T + 5 * D + 40 * 60e3).toISOString(), direction: "in", symbol: "BTC", amount: "0.00996", tx_hash: "def" };
  const x = buildTransfers([], [o, i], [], [wi, wo]);
  assert.equal(x.map.get(o).kind, "toWallet");
  assert.equal(x.map.get(i).kind, "fromWallet");
});

test("01: saque para terceiro não casa", () => {
  const o = { ts: "2024-01-01T00:00:00Z", direction: "out", symbol: "ETH", amount: "1", tx_hash: "csv-out-9" };
  const x = buildTransfers([o], [], [], [{ ts: "2024-01-03T00:00:00Z", direction: "in", symbol: "ETH", amount: "1" }]);
  assert.equal(x.map.has(o), false); // chegou 2 dias depois: fora da janela de 24 h
});

test("01: Crypto.com → Binance é transferência entre corretoras", () => {
  const c = { ts: "2022-01-01T10:00:00Z", direction: "out", symbol: "CRO", amount: "100", counterparty: "Crypto.com: CRO Withdrawal" };
  const b = { ts: "2022-01-01T10:30:00Z", direction: "in", symbol: "CRO", amount: "99", tx_hash: "csv-in-5" };
  const x = buildTransfers([b], [], [c], []);
  assert.equal(x.map.get(c).kind, "x2x");
  assert.equal(x.map.get(b).kind, "skip");
});

test("01: saque da API que já está no extrato não conta duas vezes", () => {
  const csv = { ts: "2025-08-04T23:54:08Z", direction: "out", symbol: "SOL", amount: "2", tx_hash: "csv-out-7" };
  const api = { ts: "2025-08-04T23:55:00Z", direction: "out", symbol: "SOL", amount: "2", tx_hash: "0xff" };
  assert.equal(buildTransfers([csv], [api], [], []).apiKeep.length, 0);
});

test("01: USDC.e da carteira = ARBUSDCE da Binance", () => {
  const wo = { ts: "2024-12-05T18:38:40Z", direction: "out", symbol: "USDC.e", amount: "2960.000744" };
  const bi = { ts: "2024-12-05T18:39:16Z", direction: "in", symbol: "ARBUSDCE", amount: "2960.000744", tx_hash: "csv-in-1" };
  assert.equal(buildTransfers([bi], [], [], [wo]).map.get(bi).kind, "fromWallet");
  assert.equal(norm("BTCB"), "BTC");
});

test("06: variantes de dólar digital", () => {
  for (const s of ["USDT", "ARBUSDCE", "MATICUSDCE", "USDC.e", "USDT0"]) assert.ok(isStab(s), s);
  for (const s of ["BTC", "ETH", "DOT", "USUAL"]) assert.ok(!isStab(s), s);
});

// ---------------- casos da 2ª auditoria
import { unmatchedWalletOuts } from "../supabase/functions/historico/transfers.ts";
import { isStab as isStabShared } from "../regras.js";
import { buildBackup, encryptBackup, openBackup } from "../backup.js";

test("2ª/03: carteira idêntica 1 min depois ganha de outra corretora 20 h depois", () => {
  const T0 = Date.UTC(2024, 0, 1);
  const o = { ts: new Date(T0).toISOString(), direction: "out", symbol: "DOT", amount: "100", tx_hash: "csv-out-1" };
  const w = { ts: new Date(T0 + 60e3).toISOString(), direction: "in", symbol: "DOT", amount: "100", wallet_id: "w1" };
  const c = { ts: new Date(T0 + 20 * H).toISOString(), direction: "in", symbol: "DOT", amount: "91", counterparty: "Crypto.com: DOT Deposit" };
  const x = buildTransfers([o], [], [c], [w]);
  assert.equal(x.map.get(o).kind, "toWallet");
  assert.equal(x.map.has(c), false);
});

test("2ª/04: uma linha do extrato cobre só UMA linha da API", () => {
  const csv = { ts: "2026-01-01T00:00:00Z", direction: "out", symbol: "DOT", amount: "100", tx_hash: "csv-out-1" };
  const a1 = { ts: "2026-01-01T00:00:10Z", direction: "out", symbol: "DOT", amount: "100", tx_hash: "0xa" };
  const a2 = { ts: "2026-01-01T00:00:11Z", direction: "out", symbol: "DOT", amount: "100", tx_hash: "0xb" };
  assert.equal(buildTransfers([csv], [a1, a2], [], []).apiKeep.length, 1);
});

test("2ª/03: candidato quase tão bom fica marcado como ambíguo", () => {
  const o = { ts: "2021-05-03T10:00:00Z", direction: "out", symbol: "LTC", amount: "1.4316", tx_hash: "csv-out-2" };
  const w1 = { ts: "2021-05-03T10:10:00Z", direction: "in", symbol: "LTC", amount: "1.4302", wallet_id: "a" };
  const w2 = { ts: "2021-05-03T10:20:00Z", direction: "in", symbol: "LTC", amount: "1.4301", wallet_id: "b" };
  const x = buildTransfers([o], [], [], [w1, w2]);
  assert.equal(x.stats.ambiguas, 1);
});

test("2ª/01: saída que volta depois não é baixa; só a sobra conta, na data da saída", () => {
  const w = [
    { ts: "2023-03-14T19:20:00Z", direction: "out", symbol: "ADA", amount: "1765" },
    { ts: "2023-04-20T19:52:00Z", direction: "out", symbol: "ADA", amount: "1203" },
    { ts: "2023-08-10T13:47:00Z", direction: "in", symbol: "ADA", amount: "1383" },
    { ts: "2021-11-22T03:14:00Z", direction: "out", symbol: "DOT", amount: "47", counterparty: "13UVJyLnbVp77Z2t6xyz" },
  ];
  const r = unmatchedWalletOuts(w, new Set());
  assert.deepEqual(r.map((x) => [x.ts, x.amount]), [["2023-03-14T19:20:00Z", 382], ["2023-04-20T19:52:00Z", 1203]]);
});

test("2ª/08: perda total no TWR vira −100% (aporte no fim do intervalo)", () => {
  const t0 = Date.UTC(2026, 0, 1);
  const snaps = [{ taken_at: new Date(t0).toISOString(), cripto: 100, usd_brl: 5 }, { taken_at: new Date(t0 + D).toISOString(), cripto: 100, usd_brl: 5 }];
  const r = twr(snaps, [{ ts: new Date(t0 + D).toISOString(), usd: -100, brl: -500 }], "usd");
  near(r.r, -1);
});

test("2ª/09: reais parados na corretora ficam fora do TWR", () => {
  const t0 = Date.UTC(2026, 0, 1);
  const snaps = [{ taken_at: new Date(t0).toISOString(), cripto: 110, brl: 10, usd_brl: 5 }, { taken_at: new Date(t0 + D).toISOString(), cripto: 120, brl: 10, usd_brl: 5 }];
  near(twr(snaps, [], "usd").r, 0.1);
});

test("2ª/08: preço médio manual só em R$ → US$ aproximado e sem efeito câmbio", () => {
  const r = pnlFor({ amount: 1, p: 100, fx: 6, st: { avg_cost_brl: 500 } });
  near(r.pnlUsd, 100 - 500 / 6);
  assert.equal(r.usdApprox, true);
  assert.equal(r.fxEffect, null);
});

test("2ª/06: regra de dólar digital é a mesma no app e no servidor", () => {
  for (const s of ["USDC.e", "USDT0", "ARBUSDCE", "USDCE", "usdc.e"]) { assert.ok(isStabShared(s), s); assert.ok(isStab(s), s); }
});

test("2ª/07: backup cifrado abre, confere e detecta senha errada e alteração", async () => {
  const obj = await buildBackup({ wallets: [{ id: "1", label: "Teste" }], holdings: [{ id: 1, symbol: "BTC", amount: 0.5 }] }, new Date("2026-01-01"));
  const text = await encryptBackup(obj, "senha-de-teste");
  const ok = await openBackup(text, "senha-de-teste");
  assert.ok(ok.conferencia.every((c) => c.ok === true));
  assert.deepEqual(ok.backup.tabelas, obj.tabelas);
  await assert.rejects(openBackup(text, "errada"), /senha errada/);
  const plain = JSON.parse(JSON.stringify(obj)); plain.tabelas.holdings[0].amount = 5;
  const bad = await openBackup(JSON.stringify(plain));
  assert.equal(bad.conferencia.find((c) => c.tabela === "holdings").ok, false);
});

// ---------------- casos da 3ª auditoria (correções de segurança)
test("3ª: backup sem uma tabela é reprovado como incompleto", async () => {
  const tabs = {}; for (const t of ["wallets", "holdings", "transactions"]) tabs[t] = [{ id: 1 }];
  const obj = await buildBackup(tabs, new Date("2026-01-01"));
  delete obj.tabelas.transactions; // manifesto continua listando
  const r = await openBackup(JSON.stringify(obj));
  assert.equal(r.completo, false);
  assert.ok(r.faltando.includes("transactions"));
});

test("3ª: câmbio ausente não vira perda total no TWR", () => {
  const t0 = Date.UTC(2026, 0, 1);
  const snaps = [{ taken_at: new Date(t0).toISOString(), cripto: 100, usd_brl: 5 }, { taken_at: new Date(t0 + D).toISOString(), cripto: 100, usd_brl: null }];
  const r = twr(snaps, [], "brl");
  assert.equal(r, null); // só sobra uma foto válida: não há retorno a medir
  const r2 = twr([...snaps, { taken_at: new Date(t0 + 2 * D).toISOString(), cripto: 110, usd_brl: 5 }], [], "brl");
  near(r2.r, 0.1); assert.equal(r2.missing, 1);
});

// ---------------- casos da 3ª auditoria (regras v2.2)
test("3ª/v2.2: extrato casa com a linha da API mais próxima, não com a primeira lida", () => {
  const T0 = Date.UTC(2026, 0, 1), M = 60e3;
  const csv = { ts: new Date(T0 + 100 * M).toISOString(), direction: "out", symbol: "DOT", amount: "50", tx_hash: "csv-out-9" };
  const a0 = { ts: new Date(T0).toISOString(), direction: "out", symbol: "DOT", amount: "50", tx_hash: "0x0" };
  const a1 = { ts: new Date(T0 + 101 * M).toISOString(), direction: "out", symbol: "DOT", amount: "50", tx_hash: "0x1" };
  assert.deepEqual(buildTransfers([csv], [a0, a1], [], [], { v22: true }).apiKeep.map((x) => x.tx_hash), ["0x0"]);
  assert.deepEqual(buildTransfers([csv], [a0, a1], [], []).apiKeep.map((x) => x.tx_hash), ["0x1"]); // regra antiga (v2.1)
});

test("3ª/v2.2: combinação alternativa de pares vira conflito para revisão", () => {
  const T0 = Date.UTC(2026, 0, 1), M = 60e3;
  const o1 = { ts: new Date(T0).toISOString(), direction: "out", symbol: "DOT", amount: "100", tx_hash: "csv-out-a" };
  const o2 = { ts: new Date(T0 + M).toISOString(), direction: "out", symbol: "DOT", amount: "110", tx_hash: "csv-out-b" };
  const i1 = { ts: new Date(T0 + 2 * M).toISOString(), direction: "in", symbol: "DOT", amount: "100", wallet_id: "w" };
  const i2 = { ts: new Date(T0 + 3 * M).toISOString(), direction: "in", symbol: "DOT", amount: "95", wallet_id: "w" };
  const x = buildTransfers([o1, o2], [], [], [i1, i2], { v22: true });
  assert.equal(x.map.get(o1).recv, 100);          // a escolha não muda
  assert.ok(x.ambiguous.some((a) => a.outros === "conflito")); // mas fica marcada
});

test("3ª/v2.2: entrada mais de 180 dias depois não desfaz a saída", () => {
  const w = [
    { ts: "2024-01-01T00:00:00Z", direction: "out", symbol: "DOT", amount: "100" },
    { ts: "2025-01-01T00:00:00Z", direction: "in", symbol: "DOT", amount: "100" },
  ];
  assert.equal(unmatchedWalletOuts(w, new Set(), { v22: true })[0].amount, 100);
  assert.equal(unmatchedWalletOuts(w, new Set()).length, 0); // regra antiga (v2.1)
});

// ---------------- casos da 4ª auditoria
test("4ª: ano declarado — pendente, idêntico, diferença pequena e diferença", () => {
  const saved = { lucro: 100, bens: 500, alienacoes: 3, composicao: [{ ativo: "BTC", qtd: 0.1, custo: 500 }] };
  const comp = [{ ativo: "BTC", qtd: 0.1, custo: 500 }];
  assert.equal(compareDeclared(saved, { lucro: 100, bens: null, alienacoes: 3, composicao: comp }).status, "pendente");
  assert.equal(compareDeclared(saved, { lucro: 100, bens: 500, alienacoes: 3, composicao: comp }).status, "identico");
  const p = compareDeclared(saved, { lucro: 100, bens: 500.99, alienacoes: 3, composicao: comp });
  assert.equal(p.status, "pequena"); near(p.campos[0].dif, 0.99);
  assert.equal(compareDeclared(saved, { lucro: 100, bens: 501, alienacoes: 3, composicao: comp }).status, "diferente");
  assert.equal(compareDeclared(saved, { lucro: 100, bens: 500, alienacoes: 4, composicao: comp }).status, "diferente");
  assert.equal(compareDeclared(saved, { lucro: 100, bens: 500, bens_incompleto: true, alienacoes: 3, composicao: comp }).status, "pendente");
});

test("4ª: cotação do Bitcoin não se estende além de 5 dias do último dado", () => {
  const d0 = Date.UTC(2026, 0, 1);
  const k = { d0, c: [100] };
  assert.equal(closeAtStrict(k, d0 + 3 * D), 100);
  assert.equal(closeAtStrict(k, d0 + 19 * D), null);
  assert.equal(closeAtStrict(k, d0 - D), null);
});

test("4ª: CDI com dias úteis faltando é detectado pelo calendário da B3", () => {
  const t = (y, m, d) => Date.UTC(y, m, d) / 1000;
  assert.equal(cdiGaps([{ t: t(2026, 11, 11), r: 0.05 }, { t: t(2026, 11, 14), r: 0.05 }]).length, 0); // sex → seg
  assert.equal(cdiGaps([{ t: t(2026, 11, 1), r: 0.05 }, { t: t(2026, 11, 11), r: 0.05 }]).length, 7); // 10 dias corridos, 7 úteis sem dado
  assert.equal(cdiGaps([{ t: t(2026, 1, 13), r: 0.05 }, { t: t(2026, 1, 18), r: 0.05 }]).length, 0); // Carnaval
  assert.equal(bizDaysBetween(Date.UTC(2026, 11, 7), Date.UTC(2026, 11, 11)), 3); // aporte 4 dias antes da série: há dias úteis no meio
});

test("4ª: prazo de devolução — dia 180 conta, dia 181 não; simulação com 90/365", () => {
  const w = (days) => [
    { ts: "2024-01-01T00:00:00Z", direction: "out", symbol: "DOT", amount: "100" },
    { ts: new Date(Date.UTC(2024, 0, 1) + days * D).toISOString(), direction: "in", symbol: "DOT", amount: "100" },
  ];
  assert.equal(unmatchedWalletOuts(w(180), new Set(), { v22: true }).length, 0);
  assert.equal(unmatchedWalletOuts(w(181), new Set(), { v22: true }).length, 1);
  assert.equal(unmatchedWalletOuts(w(181), new Set(), { v22: true, backDays: 365 }).length, 0);
  assert.equal(unmatchedWalletOuts(w(91), new Set(), { v22: true, backDays: 90 }).length, 1);
});

test("4ª: ambíguo traz as alternativas; confiança comprovada só com o mesmo identificador", () => {
  const o = { ts: "2021-05-03T10:00:00Z", direction: "out", symbol: "LTC", amount: "1.4316", tx_hash: "csv-out-2" };
  const w1 = { ts: "2021-05-03T10:10:00Z", direction: "in", symbol: "LTC", amount: "1.4302", wallet_id: "a", network: "x" };
  const w2 = { ts: "2021-05-03T10:20:00Z", direction: "in", symbol: "LTC", amount: "1.4301", wallet_id: "b", network: "y" };
  const x = buildTransfers([o], [], [], [w1, w2], { v22: true });
  assert.equal(x.ambiguous[0].alternativas.length, 1);
  assert.equal(x.stats.provaveis, 1);
  const hash = "ab".repeat(32);
  const api = { ts: "2026-11-07T23:06:33Z", direction: "out", symbol: "BTC", amount: "0.01", tx_hash: hash + "-0" };
  const win = { ts: "2026-11-07T23:20:00Z", direction: "in", symbol: "BTC", amount: "0.00998", tx_hash: hash, wallet_id: "t", network: "bitcoin" };
  assert.equal(buildTransfers([], [api], [], [win], { v22: true }).stats.comprovadas, 1);
});

test("4ª: backup v3 exige a tabela de declarações; arquivo v2 continua completo sem ela", async () => {
  const { BK_EXPECTED } = await import("../backup.js");
  const mk = (names) => Object.fromEntries(names.map((t) => [t, [{ id: 1 }]]));
  const v3 = await buildBackup(mk(BK_EXPECTED[3]));
  assert.equal((await openBackup(JSON.stringify(v3))).completo, true);
  delete v3.tabelas.ir_declaracoes;
  assert.equal((await openBackup(JSON.stringify(v3))).completo, false);
  const v2 = await buildBackup(mk(BK_EXPECTED[2])); v2.versao = 2;
  assert.equal((await openBackup(JSON.stringify(v2))).completo, true);
});

test("5ª: valor digitado — formato brasileiro aceito, internacional recusado, nunca multiplicado", () => {
  const ok = (s, v) => assert.deepEqual(parseBRL(s), { ok: true, v }, s);
  ok("500,99", 500.99); ok("1.234,56", 1234.56); ok("1234,56", 1234.56); ok("1.000", 1000); ok("12.345.678,9", 12345678.9);
  ok("-38.862,12", -38862.12); ok("−144,80", -144.8); ok("R$ 9.180,02", 9180.02); ok("0,01", 0.01); ok("7", 7);
  ok("", null); ok("   ", null); ok(null, null);
  for (const s of ["500.99", "1234.56", "1,234.56", "-12.5"]) { const r = parseBRL(s); assert.equal(r.ok, false, s); assert.match(r.erro, /internacional/); }
  for (const s of ["abc", "1.23,4", "12,345", "1..2", "1.2345,00", ","]) assert.equal(parseBRL(s).ok, false, s);
});

test("5ª: informado × calculado é comparado à parte", () => {
  assert.deepEqual(compareInformed(null, { lucro: 1 }), []);
  assert.deepEqual(compareInformed({ lucro: 9180.02, bens: null }, { lucro: 9180.02, bens: 5 }), []);
  const d = compareInformed({ lucro: 9180, bens: 500 }, { lucro: 9180.02, bens: null });
  assert.deepEqual(d, [{ campo: "lucro", informado: 9180, calculado: 9180.02, dif: -0.02 }, { campo: "custo em 31/12", informado: 500, calculado: null, dif: null }]);
});

test("5ª: cotação preenchida para o gráfico não conta como dado real (idade pela data original)", () => {
  const D = 86400000;
  // dia 0 = 100, dias 1 a 9 sem dado (preenchidos com 100 no vetor), dia 10 = 105
  const k = { d0: 0, c: [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 105], r: "10000000001" };
  assert.equal(closeAtStrict(k, 3 * D, 5), 100);
  assert.equal(closeAtStrict(k, 5 * D, 5), 100);
  assert.equal(closeAtStrict(k, 6 * D, 5), null);
  assert.equal(closeAtStrict(k, 9 * D, 5), null, "o dia 9 tinha dado de 9 dias");
  assert.equal(closeAtStrict(k, 10 * D, 5), 105);
  assert.equal(closeAtStrict(k, 15 * D, 5), 105);
  assert.equal(closeAtStrict(k, 16 * D, 5), null);
  assert.equal(closeAge(k, 9 * D), 9);
  assert.equal(closeAge(k, -D), null);
  // só o primeiro dia real: o 20º dia é recusado
  assert.equal(closeAtStrict({ d0: 0, c: [100], r: "1" }, 20 * D, 5), null);
});

test("6ª: espaço entre dígitos é recusado; nas pontas e depois de R$ é aceito", () => {
  const bad = (s, re) => { const r = parseBRL(s); assert.equal(r.ok, false, s); if (re) assert.match(r.erro, re); };
  bad("500 99", /500,99/); bad("1 2,34"); bad("1 234,56"); bad("1 234,56"); bad("1 234"); bad("R$"); bad("R$ ", /falta o número/); bad("R$ abc");
  const ok = (s, v) => assert.deepEqual(parseBRL(s), { ok: true, v }, JSON.stringify(s));
  ok("R$ 1.234,56", 1234.56); ok("R$1.234,56", 1234.56); ok("R$ 1.234,56", 1234.56); ok("  1.234,56  ", 1234.56); ok(" 500,99 ", 500.99);
  ok("", null); ok("   ", null); ok("-R$ 5,00", -5); ok("R$ -5,00", -5);
});

test("6ª: com ativo sem custo, a comparação do custo em 31/12 fica pendente; o lucro segue comparado", () => {
  const calc = { lucro: 679.53, bens: 83341.64, bens_incompleto: true, sem_custo: ["POL"] };
  const d = compareInformed({ lucro: 679.53, bens: 84000 }, calc);
  assert.equal(d.length, 1);
  assert.equal(d[0].pendente, true);
  assert.deepEqual(d[0].sem_custo, ["POL"]);
  assert.equal(d[0].dif, null, "não acusa R$ 658,36");
  const d2 = compareInformed({ lucro: 680, bens: 84000 }, calc);
  assert.deepEqual(d2.map((x) => [x.campo, x.pendente ?? false]), [["lucro", false], ["custo em 31/12", true]]);
  // tudo com custo: volta a comparar até o centavo
  const d3 = compareInformed({ bens: 84000 }, { bens: 83999.99, bens_incompleto: false });
  assert.deepEqual(d3, [{ campo: "custo em 31/12", informado: 84000, calculado: 83999.99, dif: 0.01 }]);
  assert.deepEqual(compareInformed({ bens: 84000 }, { bens: 84000, bens_incompleto: false }), []);
});
