// Regras compartilhadas entre o app (navegador) e o servidor (funções do Supabase).
// Um lugar só, para as duas pontas classificarem as moedas do mesmo jeito.

export const STABLE_LIST = ["USDT", "USDC", "FDUSD", "BUSD", "DAI", "TUSD", "USDP", "USD1", "USDE", "PYUSD"];
const STABLE_SET = new Set(STABLE_LIST);

// dólar digital, incluindo variantes de pontes e redes (USDC.e, ARBUSDCE, MATICUSDCE, USDT0…)
export const isStab = (a) => {
  const u = String(a || "").toUpperCase();
  return STABLE_SET.has(u) || /^[A-Z]*USDC(\.?E)?$/.test(u) || /^[A-Z]*USDT0?$/.test(u);
};

export const ALIAS = { BTCB: "BTC", WETH: "ETH", WBTC: "BTC" };

// mesmo ativo com nomes diferentes entre carteira e corretora (USDC.e na carteira = ARBUSDCE na Binance)
export const norm = (x) => {
  const u = String(x || "").toUpperCase();
  if (ALIAS[u]) return ALIAS[u];
  if (/^[A-Z]*USDC(\.?E)?$/.test(u)) return "USDC";
  if (/^[A-Z]*USDT0?$/.test(u)) return "USDT";
  return u;
};

// pools de nomeação da Polkadot (staking): enviar para eles não é vender
export const isStakingPool = (addr) => /^13UVJyLnbVp77Z2t6/.test(String(addr || ""));

// Endereço Solana: base58 que decodifica em exatamente 32 bytes (chave pública ed25519).
// Só o tamanho do texto não basta: "222…2" (32 caracteres) decodifica em menos bytes.
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58Bytes(s) {
  s = String(s ?? "").trim();
  if (!s || s.length > 64) return null;
  let n = 0n;
  for (const ch of s) { const v = B58.indexOf(ch); if (v < 0) return null; n = n * 58n + BigInt(v); }
  const out = [];
  while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; }
  for (const ch of s) { if (ch !== "1") break; out.unshift(0); } // cada "1" à esquerda é um byte zero
  return out;
}
export const isSolAddress = (a) => { const b = base58Bytes(a); return !!b && b.length === 32 && String(a).trim().length >= 32 && String(a).trim().length <= 44; };
