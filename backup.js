// Backup: o que entra, em que ordem, e a cifra. Funciona igual no navegador e no Node (testes).
// A senha é digitada só no aparelho de quem abre o arquivo; nada daqui sai pela rede.

// tabela → colunas da chave primária (a leitura é ordenada por elas para nenhuma linha repetir ou sumir entre páginas)
export const BK_TABLES = {
  wallets: ["id"], holdings: ["id"], transactions: ["id"], binance_trades: ["user_id", "id"],
  cost_basis: ["user_id", "symbol"], cost_basis_year: ["user_id", "year", "symbol"], realized_gains: ["id"],
  futures_income: ["user_id", "id"], snapshots: ["id"], manual_assets: ["id"], manual_ops: ["id"],
  asset_settings: ["user_id", "symbol"], token_flags: ["user_id", "network", "contract"], user_prefs: ["user_id"],
  sell_targets: ["id"], perf_flows: ["id"], sync_runs: ["id"], ir_declaracoes: ["id"],
};
// tabelas que cada versão do formato deve ter (arquivos antigos continuam abrindo)
export const BK_VERSION = 3;
const V2 = ["wallets", "holdings", "transactions", "binance_trades", "cost_basis", "cost_basis_year", "realized_gains", "futures_income",
  "snapshots", "manual_assets", "manual_ops", "asset_settings", "token_flags", "user_prefs", "sell_targets", "perf_flows", "sync_runs"];
export const BK_EXPECTED = { 2: V2, 3: [...V2, "ir_declaracoes"] };
export const BK_ITER = 310000;

const enc = new TextEncoder();
const b64 = (u) => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

// impressão digital de uma tabela: SHA-256 do JSON das linhas na ordem da chave
export async function tableHash(rows) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(JSON.stringify(rows))));
}
// monta o objeto do backup com o manifesto (quantidade e impressão digital de cada tabela)
export async function buildBackup(tables, when = new Date()) {
  const manifesto = {};
  for (const [t, rows] of Object.entries(tables)) manifesto[t] = { linhas: rows.length, sha256: await tableHash(rows) };
  return { app: "carteira", versao: BK_VERSION, gerado_em: when.toISOString(), manifesto, tabelas: tables };
}
async function keyFrom(pass, salt, usage) {
  const base = await crypto.subtle.importKey("raw", enc.encode(pass), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: BK_ITER, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, [usage]);
}
// cifra (AES-256-GCM, chave por PBKDF2-SHA256) — devolve o texto do arquivo
export async function encryptBackup(obj, pass) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyFrom(pass, salt, "encrypt"), enc.encode(JSON.stringify(obj))));
  return JSON.stringify({ app: "carteira", cifrado: "AES-256-GCM/PBKDF2-SHA256", iteracoes: BK_ITER, salt: b64(salt), iv: b64(iv), dados: b64(ct) });
}
// abre um arquivo de backup (cifrado ou não) e responde três perguntas separadas:
//  íntegro  — cada tabela bate com a própria impressão digital do manifesto (pega corrupção; contra alteração proposital, só a senha protege)
//  completo — o arquivo tem todas as tabelas que a versão dele deveria ter, e o manifesto não lista tabela ausente
//  (igual ao banco — comparado fora daqui, pela tela)
export async function openBackup(text, pass) {
  let obj = JSON.parse(text);
  const cifrado = !!obj.cifrado;
  if (cifrado) {
    if (!pass) throw new Error("este backup tem senha");
    let plain;
    try {
      plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(obj.iv) }, await keyFrom(pass, unb64(obj.salt), "decrypt"), unb64(obj.dados));
    } catch { throw new Error("senha errada ou arquivo alterado"); }
    obj = JSON.parse(new TextDecoder().decode(plain));
  }
  if (obj.app !== "carteira" || !obj.tabelas) throw new Error("não é um backup da Carteira");
  const conferencia = [];
  for (const [t, rows] of Object.entries(obj.tabelas)) {
    const m = obj.manifesto?.[t];
    const h = await tableHash(rows);
    conferencia.push({ tabela: t, linhas: rows.length, ok: m ? m.linhas === rows.length && m.sha256 === h : null });
  }
  // completude: versão 2 deve ter exatamente as tabelas de BK_TABLES
  const esperadas = BK_EXPECTED[obj.versao] || (obj.versao > BK_VERSION ? Object.keys(obj.manifesto || obj.tabelas) : Object.keys(obj.tabelas));
  const faltando = [...new Set([...esperadas, ...Object.keys(obj.manifesto || {})])].filter((t) => !(t in obj.tabelas));
  const integro = conferencia.every((c) => c.ok === true);
  return { backup: obj, conferencia, cifrado, integro, completo: faltando.length === 0, faltando, versao: obj.versao ?? 1 };
}
