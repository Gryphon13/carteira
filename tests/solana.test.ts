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
