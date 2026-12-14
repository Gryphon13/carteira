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
