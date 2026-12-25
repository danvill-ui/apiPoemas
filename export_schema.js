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

function buildClient(connStr) {
  const isLocal = /localhost|127\.0\.0\.1|::1/.test(connStr || '');
  return new Client({
    connectionString: connStr,
    ssl: isLocal ? false : { rejectUnauthorized: false },
  });
}

async function main() {
  const connStr = process.argv[2] || process.env.DB_LOCAL || process.env.DATABASE_URL;
  const outFile = process.argv[3] || 'schema_local.json';
  const client = buildClient(connStr);
  await client.connect();
  const { rows } = await client.query(SQL_SNAPSHOT);
  fs.writeFileSync(outFile, JSON.stringify(rows[0].snapshot, null, 2), 'utf8');
  await client.end();
  console.log(`Exportado: ${outFile}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
