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

// Endereço MultiversX (antiga Elrond, app Maiar/xPortal): bech32 com prefixo "erd", checksum válido e 32 bytes.
// Um endereço 0x gerado pela MetaMask com as mesmas palavras NÃO é a conta MultiversX (outra curva e outro caminho).
const B32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function bech32Polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) { const b = chk >>> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= G[i]; }
  return chk >>> 0;
}
export function bech32Bytes(addr, hrp) {
  const s = String(addr ?? "").trim();
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) return null;
  const a = s.toLowerCase(), pos = a.lastIndexOf("1");
  if (pos < 1 || a.slice(0, pos) !== hrp || a.length - pos - 1 < 7) return null;
  const data = [];
  for (const ch of a.slice(pos + 1)) { const v = B32.indexOf(ch); if (v < 0) return null; data.push(v); }
  const hrpx = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
  if (bech32Polymod(hrpx.concat(data)) !== 1) return null;
  let acc = 0, bits = 0; const out = [];
  for (const v of data.slice(0, -6)) { acc = (acc << 5) | v; bits += 5; while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); } }
  if (bits >= 5 || ((acc << (8 - bits)) & 255)) return null;
  return out;
}
export const isErdAddress = (a) => (bech32Bytes(a, "erd") || []).length === 32;
