// Solana com respostas simuladas (sem rede): deno test --allow-env tests/solana.test.ts
import { ok as assert, equal as assertEquals } from "node:assert/strict";
import { solana, SOL_LIMIT } from "../supabase/functions/sync/providers.ts";
import { isSolAddress, base58Bytes } from "../regras.js";

const OWNER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"; // endereço fictício de 32 bytes
const sig = (i: number) => `sig${String(i).padStart(6, "0")}`;

type Opt = { nSigs: number; errEvery?: number; txFail?: (s: string) => boolean; tokenAccts?: string[]; tokenSigs?: number };
function mock(o: Opt) {
  const calls: Record<string, number> = {};
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("jup.ag")) return new Response("[]");
    const body = JSON.parse(String(init?.body));
    calls[body.method] = (calls[body.method] || 0) + 1;
    const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    switch (body.method) {
      case "getBalance": return ok({ value: 1e9 });
      case "getTokenAccountsByOwner": {
        const prog = body.params[1].programId;
        const list = prog.startsWith("Tokenkeg") ? (o.tokenAccts || []) : [];
        return ok({ value: list.map((pk) => ({ pubkey: pk, account: { data: { parsed: { info: { mint: "MintX", tokenAmount: { uiAmountString: "0" } } } } } })) });
      }
      case "getSignaturesForAddress": {
        const [addr, { before }] = body.params;
        const total = addr === OWNER ? o.nSigs : (o.tokenSigs || 0);
        const pre = addr === OWNER ? "" : "t";
        const all = Array.from({ length: total }, (_, i) => ({ signature: pre + sig(i), blockTime: 2e9 - i * 10 - (pre ? 5 : 0), err: o.errEvery && (i % o.errEvery === o.errEvery - 1) ? { x: 1 } : null }));
        const start = before ? all.findIndex((s) => s.signature === before) + 1 : 0;
        return ok(all.slice(start, start + 100));
      }
      case "getTransaction": {
        const s = body.params[0];
        if (o.txFail?.(s)) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "indisponível" } }));
        return ok({ blockTime: 1.7e9, transaction: { message: { accountKeys: [{ pubkey: "Outro" }, { pubkey: OWNER }] } }, meta: { fee: 5000, preBalances: [2e9, 0], postBalances: [1e9, 1e9] } });
      }
    }
    return ok(null);
  }) as typeof fetch;
  return calls;
}

Deno.test("endereço: só aceita o que decodifica em 32 bytes", () => {
  assert(isSolAddress(OWNER));
  assert(!isSolAddress("2".repeat(32)), "32 caracteres '2' decodificam em menos de 32 bytes");
  assertEquals(base58Bytes("2".repeat(32))!.length < 32, true);
  assert(!isSolAddress("0x" + "a".repeat(40)));
  assert(!isSolAddress(OWNER + "1"));
  assert(!isSolAddress(""));
});

Deno.test("detalhes indisponíveis: saldo preservado, leitura marcada como incompleta", async () => {
  const calls = mock({ nSigs: 300, txFail: () => true });
  const r = await solana(OWNER);
  assertEquals(r.holdings.find((h) => h.symbol === "SOL")?.amount, 1);
  assertEquals(r.txs.length, 0);
  assertEquals(r.leitura.falhas, 300);
  assert(r.aviso && r.aviso.includes("300 de 300"), r.aviso);
  assertEquals(calls.getTransaction, 600); // cada uma: 1ª rodada + nova tentativa (sem chave da Alchemy no teste = 1 URL)
});

Deno.test("limite de 300: corta antes dos detalhes e avisa do histórico anterior", async () => {
  const calls = mock({ nSigs: 500, errEvery: 100 }); // uma malsucedida por página de 100
  const r = await solana(OWNER);
  assertEquals(r.leitura.listadas, SOL_LIMIT);
  assertEquals(calls.getTransaction, SOL_LIMIT); // nunca 396
  assertEquals(r.leitura.lidas, SOL_LIMIT);
  assert(r.leitura.historico_anterior);
  assert(r.aviso?.includes("histórico anterior"));
});

Deno.test("conta de token entra na lista de assinaturas; histórico curto e lido inteiro não gera aviso", async () => {
  const calls = mock({ nSigs: 20, tokenAccts: ["TokAcc1"], tokenSigs: 5 });
  const r = await solana(OWNER);
  assertEquals(r.leitura.listadas, 25);
  assertEquals(calls.getTransaction, 25);
  assertEquals(r.leitura.falhas, 0);
  assertEquals(r.aviso, undefined);
});

Deno.test("falha pontual é tentada de novo e não sobra", async () => {
  let n = 0;
  mock({ nSigs: 10, txFail: (s) => s === sig(3) && n++ < 1 }); // falha na 1ª rodada, passa na nova tentativa
  const r = await solana(OWNER);
  assertEquals(r.leitura.lidas, 10);
  assertEquals(r.leitura.falhas, 0);
});

Deno.test("6ª: conta de token paginada até o fim — 100, 150 e 301 assinaturas dão 100, 150 e 300 leituras", async () => {
  for (const [n, lidas, antigo] of [[100, 100, false], [150, 150, false], [301, 300, true]] as const) {
    const calls = mock({ nSigs: 0, tokenAccts: ["TokAcc1"], tokenSigs: n });
    const r = await solana(OWNER);
    assertEquals(r.leitura.assinaturas_contas_token, n, `listadas (${n})`);
    assertEquals(calls.getTransaction, lidas, `consultas de detalhe (${n})`);
    assertEquals(r.leitura.lidas, lidas);
    assertEquals(r.leitura.historico_anterior, antigo, `aviso de histórico anterior (${n})`);
    assertEquals(!!r.aviso, antigo);
  }
});

Deno.test("6ª: endereço principal com exatamente 100 não avisa histórico anterior", async () => {
  const calls = mock({ nSigs: 100 });
  const r = await solana(OWNER);
  assertEquals(calls.getTransaction, 100);
  assertEquals(r.leitura.historico_anterior, false);
  assertEquals(r.aviso, undefined);
});

Deno.test("6ª: duas contas de token com assinaturas repetidas contam uma vez", async () => {
  const calls = mock({ nSigs: 0, tokenAccts: ["TokAcc1", "TokAcc2"], tokenSigs: 120 }); // as duas devolvem as mesmas 120
  const r = await solana(OWNER);
  assertEquals(r.leitura.listadas, 120);
  assertEquals(calls.getTransaction, 120);
});

// ---------------------------------------------------------------- MultiversX (respostas simuladas)
import { multiversx } from "../supabase/functions/sync/providers.ts";
import { isErdAddress } from "../regras.js";
const ERD = "erd17tmkhsurtyayz5yl0c3epsjmf8lkuyza8ze0evjeknull2j8qx6smg3e7f"; // endereço público de exemplo
const DELEG = "erd1qqqqqqqqqqqqqqqpqqqqqqqqqqqqqqqqqqqqqqqqqqqqq48llllszfjtl6";
const BIN = "erd1binancehotwalletexemplo";
Deno.test("MultiversX: endereço erd1 validado; 0x recusado", () => {
  assert(isErdAddress(ERD));
  assert(!isErdAddress(ERD.slice(0, -1) + "g"), "checksum errado");
  assert(!isErdAddress("0x" + "a".repeat(40)));
  assert(!isErdAddress("erd1abc"));
});
Deno.test("MultiversX: staking não vira venda; EGLD e tokens nos dois sentidos", async () => {
  const E = (n: number) => (BigInt(Math.round(n * 1e6)) * 10n ** 12n).toString();
  globalThis.fetch = (async (url: string) => {
    const u = String(url);
    const j = (x: unknown) => new Response(JSON.stringify(x));
    if (u.endsWith(`/accounts/${ERD}`)) return j({ balance: E(0.5) });
    if (u.includes("/delegation-legacy")) return j({});
    if (u.includes("/delegation")) return j([{ userActiveStake: E(12), claimableRewards: E(0.03) }]);
    if (u.includes("/tokens")) return j([{ identifier: "USDC-c76f1f", ticker: "USDC", decimals: 6, balance: "2500000", assets: {}, price: 1 }, { identifier: "FAKE-123456", ticker: "USDC", decimals: 6, balance: "1000000" }]);
    if (u.includes("/transfers")) return j(u.includes("from=0") ? [
      { txHash: "a", sender: BIN, receiver: ERD, value: E(7.07), timestamp: 1636138245, type: "Transaction" },               // saque da Binance chega
      { txHash: "b", sender: ERD, receiver: DELEG, value: E(12), function: "delegate", timestamp: 1636200000, type: "Transaction" }, // delega
      { txHash: "c0", sender: ERD, receiver: DELEG, value: "0", function: "claimRewards", timestamp: 1638999990, type: "Transaction" },
      { txHash: "c", sender: DELEG, receiver: ERD, value: E(0.4), function: "transfer", originalTxHash: "c0", timestamp: 1639000000, type: "SmartContractResult" }, // recompensa
      { txHash: "d0", sender: ERD, receiver: DELEG, value: "0", function: "withdraw", timestamp: 1639999990, type: "Transaction" },
      { txHash: "d", sender: DELEG, receiver: ERD, value: E(12), function: "transfer", originalTxHash: "d0", timestamp: 1640000000, type: "SmartContractResult" }, // saca do staking (SCR vem como "transfer")
      { txHash: "e", sender: ERD, receiver: BIN, value: E(13.02), timestamp: 1640617956, type: "Transaction" },             // volta para a Binance
      { txHash: "f", sender: ERD, receiver: ERD, value: "0", function: "MultiESDTNFTTransfer", timestamp: 1640700000, type: "Transaction",
        action: { arguments: { receiver: BIN, transfers: [{ type: "FungibleESDT", token: "USDC-c76f1f", ticker: "USDC", decimals: 6, value: "1000000", svgUrl: "x" }, { type: "MetaESDT", identifier: "FARM-1-01", ticker: "FARM", decimals: 18, value: "1" }] } } },
    ] : []);
    return j(null);
  }) as typeof fetch;
  const r = await solanaFreeMvx();
  const by = (h: string, s = "EGLD") => r.txs.find((t) => t.tx_hash === h && t.symbol === s);
  assertEquals(by("a")?.direction, "in");
  assertEquals(by("b")?.direction, "self");
  assertEquals(by("c")?.direction, "in");
  assertEquals(by("d")?.direction, "self");
  assertEquals(by("e")?.direction, "out");
  assertEquals(by("f", "USDC")?.direction, "out");
  assertEquals(by("f", "USDC")?.amount, 1);
  assertEquals(r.leitura.ignoradas, 1);
  assertEquals(r.holdings.find((h) => h.network === "multiversx-staking")?.amount, 12.03);
  assertEquals(r.holdings.filter((h) => h.symbol === "USDC").length, 1, "o USDC sem verificação leva o identificador");
  assert(r.holdings.some((h) => h.symbol === "USDC·1234"));
});
async function solanaFreeMvx() { return await multiversx(ERD); }
