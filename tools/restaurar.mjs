// Restaura um backup da Carteira num Postgres VAZIO e confere cada tabela.
// Uso:  node tools/restaurar.mjs arquivo.json [--senha-env VAR]   (a senha vem de uma variável de ambiente, nunca do chat)
// Por padrão restaura num Postgres temporário em memória (PGlite) só para conferir; não toca no banco de produção.
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { openBackup, BK_TABLES } from "../backup.js";

// json com as chaves em ordem (o Postgres reordena as chaves do jsonb)
const deep = (v) => Array.isArray(v) ? v.map(deep) : v && typeof v === "object" ? Object.keys(v).sort().reduce((o, k) => ((o[k] = deep(v[k])), o), {}) : v;
// mesma representação dos dois lados: números como número, datas como instante, json como texto canônico
const canon = (v) => {
  if (v == null) return null;
  if (v instanceof Date) return v.getTime();
  if (Array.isArray(v)) return v.map(canon);
  if (typeof v === "object") return JSON.stringify(deep(v));
  if (typeof v === "string" && /^-?\d+(\.\d+)?(e-?\d+)?$/i.test(v)) return Number(v);
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?)?$/.test(v)) return new Date(v.length === 10 ? v + "T00:00:00Z" : v.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00")).getTime();
  return v;
};
const sig = (rows, cols) => JSON.stringify(rows.map((r) => cols.map((c) => canon(r[c]))));

export async function restore(text, pass, db) {
  const { backup, integro, completo, faltando } = await openBackup(text, pass);
  if (!integro || !completo) throw new Error(`backup reprovado antes de restaurar: ${!integro ? "não íntegro" : ""} ${!completo ? "faltam " + faltando.join(", ") : ""}`);
  await db.exec(await readFile(new URL("./schema-restauracao.sql", import.meta.url), "utf8"));
  const out = [];
  for (const [t, pk] of Object.entries(BK_TABLES)) {
    if (!(t in backup.tabelas)) continue; // arquivo de versão anterior: tabela que ainda não existia
    const rows = backup.tabelas[t];
    const { rows: colInfo } = await db.query(`select column_name, data_type from information_schema.columns where table_name = $1 order by ordinal_position`, [t]);
    const cols = colInfo.map((c) => c.column_name);
    // carrega pelo próprio Postgres: o JSON do backup vira linhas com o tipo de cada coluna
    await db.query(`insert into ${t} select * from jsonb_populate_recordset(null::${t}, $1::jsonb)`, [JSON.stringify(rows)]);
    const back = (await db.query(`select * from ${t} order by ${pk.join(", ")}`)).rows;
    const ok = back.length === rows.length && sig(back, cols) === sig(rows, cols);
    out.push({ tabela: t, linhas: rows.length, restauradas: back.length, iguais: ok });
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2];
  const envName = process.argv.includes("--senha-env") ? process.argv[process.argv.indexOf("--senha-env") + 1] : null;
  const pass = envName ? process.env[envName] : undefined;
  const db = new PGlite();
  const res = await restore(await readFile(file, "utf8"), pass, db);
  console.table(res);
  process.exit(res.every((r) => r.iguais) ? 0 : 1);
}
