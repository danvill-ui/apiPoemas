const { Client } = require('pg');
const fs = require('fs');

const SQL_SNAPSHOT = `
WITH cols AS (
  SELECT
    c.table_name,
    c.column_name,
    c.ordinal_position,
    c.data_type,
    c.udt_name,
    c.character_maximum_length,
    c.numeric_precision,
    c.numeric_scale,
    c.is_nullable,
    c.column_default
  FROM information_schema.columns c
  JOIN information_schema.tables t
    ON t.table_schema = c.table_schema AND t.table_name = c.table_name
  WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
),
constraints_def AS (
  SELECT
    cl.relname AS table_name,
    con.conname AS name,
    con.contype AS type,
    pg_get_constraintdef(con.oid, true) AS definition
  FROM pg_constraint con
  JOIN pg_class cl ON cl.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = cl.relnamespace
  WHERE n.nspname = 'public'
),
indexes_def AS (
  SELECT
    tablename AS table_name,
    indexname AS name,
    indexdef AS definition
  FROM pg_indexes
  WHERE schemaname = 'public'
)
SELECT json_build_object(
  'columns', COALESCE((SELECT json_agg(cols ORDER BY table_name, ordinal_position) FROM cols), '[]'::json),
  'constraints', COALESCE((SELECT json_agg(constraints_def ORDER BY table_name, name) FROM constraints_def), '[]'::json),
  'indexes', COALESCE((SELECT json_agg(indexes_def ORDER BY table_name, name) FROM indexes_def), '[]'::json)
) AS snapshot;
`;

function indexBy(arr, keyFn) {
  const map = new Map();
  for (const item of arr || []) map.set(keyFn(item), item);
  return map;
}

function buildClient(connStr) {
  if (!connStr) {
    throw new Error('Falta la cadena de conexión (pasa DB_REMOTA como 2.º argumento o variable de entorno).');
  }
  const isLocal = /localhost|127\.0\.0\.1|::1/.test(connStr);
  return new Client({
    connectionString: connStr,
    ssl: isLocal ? false : { rejectUnauthorized: false },
  });
}

function normalizeDefault(val) {
  if (val === null || val === undefined) return '';
  return String(val).replace(/::[a-zA-Z0-9_ "]+/g, '').trim();
}

async function main() {
  const refPath = process.argv[2] || 'schema_local.json';
  const connStr = process.argv[3] || process.env.DB_REMOTA || process.env.DATABASE_URL;

  if (!fs.existsSync(refPath)) {
    throw new Error(`No se encuentra el archivo de referencia: ${refPath}`);
  }

  const local = JSON.parse(fs.readFileSync(refPath, 'utf8'));
  const client = buildClient(connStr);

  await client.connect();
  const { rows } = await client.query(SQL_SNAPSHOT);
  const remote = rows[0].snapshot;
  await client.end();

  const localCols = indexBy(local.columns, (c) => `${c.table_name}.${c.column_name}`);
  const remoteCols = indexBy(remote.columns, (c) => `${c.table_name}.${c.column_name}`);

  const diffs = {
    solo_en_local_columnas: [],
    solo_en_servidor_columnas: [],
    columnas_distintas: [],
    solo_en_local_constraints: [],
    solo_en_servidor_constraints: [],
    solo_en_local_indexes: [],
    solo_en_servidor_indexes: [],
  };

  for (const [k, lCol] of localCols) {
    const rCol = remoteCols.get(k);
    if (!rCol) {
      diffs.solo_en_local_columnas.push(k);
    } else {
      const fields = ['data_type', 'udt_name', 'numeric_precision', 'numeric_scale', 'is_nullable'];
      const changes = fields.filter((f) => String(lCol[f] ?? '') !== String(rCol[f] ?? ''));
      if (normalizeDefault(lCol.column_default) !== normalizeDefault(rCol.column_default)) {
        changes.push('column_default');
      }
      if (changes.length) {
        diffs.columnas_distintas.push({
          columna: k,
          cambios: Object.fromEntries(changes.map((f) => [f, { local: lCol[f], servidor: rCol[f] }])),
        });
      }
    }
  }
  for (const k of remoteCols.keys()) {
    if (!localCols.has(k)) diffs.solo_en_servidor_columnas.push(k);
  }

  const localCons = indexBy(local.constraints, (c) => `${c.table_name}.${c.name}`);
  const remoteCons = indexBy(remote.constraints, (c) => `${c.table_name}.${c.name}`);
  for (const [k, v] of localCons) {
    const rv = remoteCons.get(k);
    if (!rv || rv.definition !== v.definition) diffs.solo_en_local_constraints.push(k);
  }
  for (const k of remoteCons.keys()) {
    if (!localCons.has(k)) diffs.solo_en_servidor_constraints.push(k);
  }

  const localIdx = indexBy(local.indexes, (i) => `${i.table_name}.${i.name}`);
  const remoteIdx = indexBy(remote.indexes, (i) => `${i.table_name}.${i.name}`);
  for (const [k, v] of localIdx) {
    const rv = remoteIdx.get(k);
    if (!rv || rv.definition !== v.definition) diffs.solo_en_local_indexes.push(k);
  }
  for (const k of remoteIdx.keys()) {
    if (!localIdx.has(k)) diffs.solo_en_servidor_indexes.push(k);
  }

  console.log(JSON.stringify(diffs, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});