// Testes com dados fictícios. Rodar: node --experimental-strip-types --test tests/calc.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { pnlFor, xirr, twr } from "../calc.js";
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
