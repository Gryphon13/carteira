// Restauração num Postgres vazio (PGlite, em memória) com um backup fictício cifrado das 18 tabelas (inclui ir_declaracoes com 2 versões).
// Rodar: node --experimental-strip-types --test tests/restauracao.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { buildBackup, encryptBackup } from "../backup.js";
import { restore } from "../tools/restaurar.mjs";

const U = "00000000-0000-4000-8000-000000000001", W = "00000000-0000-4000-8000-0000000000aa", A = "00000000-0000-4000-8000-0000000000bb";
const ts = "2026-12-14T15:52:47.360147+00:00";
const tabelas = {
  wallets: [{ id: W, user_id: U, label: "Trezor (teste)", kind: "evm", address: "0xabc", networks: ["arb-mainnet", "opt-mainnet"], active: true, created_at: ts, meta: { used: [{ i: 1 }], at: ts } }],
  holdings: [{ id: 1, user_id: U, wallet_id: W, source: "Trezor", network: "arb-mainnet", symbol: "ETH", name: null, contract: null, amount: 0.052390072169575354, price_usd: 2900.12, value_usd: 151.94, updated_at: ts, flag: null }],
  transactions: [{ id: 10, user_id: U, wallet_id: W, source: "Trezor", network: "arb-mainnet", tx_hash: "0x1", ts, direction: "out", symbol: "ETH", amount: 0.4234585518976202, counterparty: "0xc364", url: null, quote_asset: null, quote_amount: null },
    { id: 11, user_id: U, wallet_id: null, source: "Binance", network: "binance", tx_hash: "csv-out-1", ts: null, direction: "out", symbol: "DOT", amount: 50, counterparty: "extrato", url: null, quote_asset: "USD", quote_amount: 1.5e-7 }],
  binance_trades: [{ user_id: U, id: "spot:DOTUSDT:1", kind: "spot", ts, base: "DOT", quote: "USDT", base_qty: 10, quote_qty: 25.5, is_buy: true, fee: 0.01, fee_asset: "DOT" }],
  cost_basis: [{ user_id: U, symbol: "DOT", qty: 421.5071, cost_usd: 3921.53, cost_brl: 21655.1, n_ops: 12, first_ts: ts, last_ts: ts, updated_at: ts }],
  cost_basis_year: [{ user_id: U, year: 2025, symbol: "DOT", qty: 299.05, cost_usd: 3895.6, cost_brl: 21488.0 }],
  realized_gains: [{ user_id: U, id: 5, ts, symbol: "ADA", qty: 100, proceeds_brl: 250.5, cost_brl: 0.0001, venue: "binance", kind: "venda", counter: null }],
  futures_income: [{ user_id: U, id: "f1", ts, kind: "pnl", op: "REALIZED_PNL", asset: "USDT", amount: -12.34, trade_id: "t1" }],
  snapshots: [{ id: 7, user_id: U, taken_at: ts, total_usd: 6307.85, usd_brl: 5.43, total_brl: 34251.6, breakdown: { cripto_usd: 5100, por_ativo_usd: { BTC: 1975.59, BRL: 12.3 } } }],
  manual_assets: [{ id: A, user_id: U, kind: "b3", symbol: "PETR4", name: "Petrobras", quantity: 100, avg_price: 32.1, currency: "BRL", current_value: null, tv_symbol: null, notes: "aspas \"e\" acentos ção", created_at: ts, start_date: "2024-03-01" }],
  manual_ops: [{ id: "00000000-0000-4000-8000-0000000000cc", user_id: U, asset_id: A, op_date: "2024-03-01", kind: "compra", quantity: 100, price: 32.1, fees: 0, notes: null, created_at: ts }],
  asset_settings: [{ user_id: U, symbol: "POL", avg_cost_usd: null, avg_cost_brl: 2.5, tv_symbol: "BINANCE:POLUSDT", hidden: false }],
  token_flags: [{ user_id: U, network: "bnb-mainnet", contract: "0xdead", status: "spam" }],
  user_prefs: [{ user_id: U, tv_watchlist: "BTC,ETH", updated_at: ts, ntfy_topic: null, notify_email: null }],
  sell_targets: [{ id: "00000000-0000-4000-8000-0000000000dd", user_id: U, symbol: "BTC", direction: "up", price_usd: 150000, sell_pct: 25, note: null, active: true, hit_at: null, hit_price: null, notified: false, created_at: ts, kind: "sell", buy_usd: null, trigger: "price", rsi_tf: null, rsi_level: null, rsi_period: 14, hit_rsi: null, thesis: "ciclo de 2027", invalidation: null, horizon: "longo", review_at: "2027-06-14", reviewed_at: null }],
  perf_flows: [{ id: 3, user_id: U, ts, brl: -500.5, usd: -92.17, kind: "compra", symbol: "BTC" }],
  sync_runs: [{ id: 9, user_id: U, fn: "historico", started_at: ts, ms: 52676, ok: true, summary: { regras: "v2.1", faixa: { ativos: [] } } }],
  ir_declaracoes: [
    { id: 1, user_id: U, year: 2025, versao: 1, calculado: { lucro: 9180.02, bens: 41234.5, bens_incompleto: false, alienacoes: 8, composicao: [{ ativo: "BTC", local: null, qtd: 0.0424, custo: 18023.11 }], regras: "v2.2 (3ª auditoria)" }, informado: { lucro: 9180, bens: null }, regras: "v2.2 (3ª auditoria)", registrado_em: ts },
    { id: 2, user_id: U, year: 2025, versao: 2, calculado: { lucro: 9175.5, bens: 41234.5, bens_incompleto: false, alienacoes: 8, composicao: [], regras: "v2.3" }, informado: null, regras: "v2.3", registrado_em: ts },
  ],
};

test("backup cifrado das 18 tabelas (com declarações em 2 versões) restaura num banco vazio e confere linha a linha", async () => {
  const text = await encryptBackup(await buildBackup(tabelas), "senha-de-teste");
  const res = await restore(text, "senha-de-teste", new PGlite());
  assert.equal(res.length, 18); // inclui ir_declaracoes preenchida (2 versões de 2025)
  for (const r of res) assert.ok(r.iguais, `${r.tabela}: ${r.restauradas}/${r.linhas}`);
});

test("restauração recusa backup incompleto", async () => {
  const obj = await buildBackup(structuredClone(tabelas));
  delete obj.tabelas.transactions;
  await assert.rejects(restore(JSON.stringify(obj), undefined, new PGlite()), /faltam transactions/);
});

test("backup antigo (v2, sem declarações) continua restaurando", async () => {
  const t2 = structuredClone(tabelas); delete t2.ir_declaracoes;
  const obj = await buildBackup(t2); obj.versao = 2;
  const res = await restore(JSON.stringify(obj), undefined, new PGlite());
  assert.equal(res.length, 17);
  for (const r of res) assert.ok(r.iguais, r.tabela);
});
