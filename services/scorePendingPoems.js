'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { PoemaScoreService } = require('./poemaScoreService');

const DEFAULT_AGENT_ID = 'Orfeo-Clasico-RAE-v2-Calibrado';

function loadEnvIfPresent() {
  const envPath = path.resolve(__dirname, '../../.env');
  if (!fs.existsSync(envPath)) return;

  try {
    require('dotenv').config({ path: envPath, override: false });
  } catch (_) {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
}

function loadPool() {
  loadEnvIfPresent();

  const candidates = ['../db', '../db/db', '../../db'];

  for (const rel of candidates) {
    try {
      const mod = require(rel);
      const candidate =
        (typeof mod?.getPool === 'function' ? mod.getPool() : null) ||
        mod?.pool ||
        (typeof mod?.query === 'function' ? mod : null);

      if (candidate && typeof candidate.query === 'function') {
        return candidate;
      }
    } catch (err) {
      if (err.code !== 'MODULE_NOT_FOUND') throw err;
    }
  }

  const password = String(
    process.env.PASSDATABASE ??
      process.env.PGPASSWORD ??
      process.env.DB_PASSWORD ??
      process.env.POSTGRES_PASSWORD ??
      ''
  );

  if (!password) {
    throw new Error(
      'Falta contraseña de PostgreSQL en el entorno (PASSDATABASE / PGPASSWORD / DB_PASSWORD)'
    );
  }

  return new Pool({
    host:
      process.env.HOSTDATABASE ||
      process.env.PGHOST ||
      process.env.DB_HOST ||
      '127.0.0.1',
    port: Number(
      process.env.PORTDATABASE ||
        process.env.PGPORT ||
        process.env.DB_PORT ||
        5432
    ),
    database:
      process.env.DATABASE ||
      process.env.PGDATABASE ||
      process.env.DB_NAME ||
      'alAlimon',
    user:
      process.env.USERDATABASE ||
      process.env.PGUSER ||
      process.env.DB_USER ||
      'postgres',
    password,
    ssl: false,
  });
}

const pool = loadPool();

function parseArgs(argv) {
  const opts = {
    after: 0,
    limit: 200,
    batch: 50,
    delay: 150,
    latest: false,
    force: false,
    save: true,
    idsArg: '',
    agent: DEFAULT_AGENT_ID,
    errorLog: path.join(__dirname, 'logs', 'errores_lote.json'),
  };

  for (const raw of argv) {
    if (raw === '--force') {
      opts.force = true;
      continue;
    }
    if (raw === '--latest') {
      opts.latest = true;
      continue;
    }
    if (raw === '--dry-run') {
      opts.save = false;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    if (!raw.startsWith('--') || eqIdx === -1) continue;

    const key = raw.slice(2, eqIdx);
    const val = raw.slice(eqIdx + 1);

    if (key === 'after') opts.after = Number.parseInt(val, 10) || 0;
    if (key === 'limit') opts.limit = Number.parseInt(val, 10) || 200;
    if (key === 'batch') opts.batch = Number.parseInt(val, 10) || 50;
    if (key === 'delay') opts.delay = Number.parseInt(val, 10) || 150;
    if (key === 'ids') opts.idsArg = val || '';
    if (key === 'agent' && val) opts.agent = val;
    if (key === 'error-log' && val) opts.errorLog = path.resolve(process.cwd(), val);
  }

  return opts;
}

function loadIdsFromArg(idsArg) {
  if (!idsArg) return [];

  const candidatePath = path.resolve(process.cwd(), idsArg);
  if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
    const content = fs.readFileSync(candidatePath, 'utf8');
    if (candidatePath.endsWith('.json')) {
      const parsed = JSON.parse(content);
      return Array.isArray(parsed) ? parsed : [];
    }
    return content
      .split(/[\s,;\r\n]+/)
      .map((s) => Number.parseInt(s, 10))
      .filter((n) => Number.isInteger(n) && n > 0);
  }

  return idsArg
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
}

function appendErrorLog(errorLogPath, payload) {
  if (!errorLogPath || !payload.errors || payload.errors.length === 0) return;
  fs.mkdirSync(path.dirname(errorLogPath), { recursive: true });
  fs.appendFileSync(errorLogPath, JSON.stringify(payload) + '\n', 'utf8');
}

async function fetchUncalibratedIds(poolClient, { after, limit, agent }) {
  const { rows } = await poolClient.query(
    `
    SELECT id
    FROM public.poemas
    WHERE id > $1
      AND COALESCE(BTRIM(id_agente), '') <> $2
    ORDER BY id ASC
    LIMIT $3
    `,
    [after, agent, limit]
  );
  return rows.map((r) => r.id);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const svc = new PoemaScoreService();

  const explicitIds = loadIdsFromArg(opts.idsArg);
  let ids;

  if (explicitIds.length > 0) {
    ids = explicitIds;
  } else if (typeof svc.getUncalibratedIds === 'function') {
    ids = await svc.getUncalibratedIds(pool, {
      after: opts.after,
      limit: opts.limit,
      agentId: opts.agent,
    });
  } else {
    ids = await fetchUncalibratedIds(pool, opts);
  }

  console.log(
    `Lote listo: ${ids.length} IDs | after=${opts.after} | force=${opts.force} | latest=${opts.latest} | save=${opts.save}`
  );

  if (ids.length === 0) {
    console.log(
      'Resumen:',
      JSON.stringify({
        total_requested: 0,
        saved: 0,
        skipped: 0,
        errors_count: 0,
        last_id: null,
      })
    );
    if (typeof pool.end === 'function') await pool.end();
    return;
  }

  const summary =
    typeof svc.scoreBatch === 'function'
      ? await svc.scoreBatch(pool, ids, {
          batchSize: opts.batch,
          delayMs: opts.delay,
          save: opts.save,
          latest: opts.latest,
          force: opts.force,
          fallbackVersos: true,
          agentId: opts.agent,
          onProgress: (p) => {
            console.log(
              `Progreso ${p.processed}/${p.total_requested} | guardados=${p.saved} | omitidos=${p.skipped || 0} | err=${p.errors_count} | last_id=${p.last_id}`
            );
          },
        })
      : await (async () => {
          const errors = [];
          let saved = 0;
          let lastId = null;
          for (const id of ids) {
            lastId = id;
            try {
              const res = await svc.scoreById(pool, id, {
                save: opts.save,
                latest: opts.latest,
                agentId: opts.agent,
              });
              if (res.saved) saved += 1;
            } catch (err) {
              errors.push({
                id,
                statusCode: err?.statusCode ?? 500,
                message: err?.message || String(err),
              });
            }
          }
          return { total_requested: ids.length, saved, skipped: 0, errors, last_id: lastId };
        })();

  if (summary.errors.length > 0) {
    appendErrorLog(opts.errorLog, {
      timestamp: new Date().toISOString(),
      after: opts.after,
      last_id: summary.last_id,
      errors: summary.errors,
    });
  }

  console.log(
    'Resumen:',
    JSON.stringify({
      total_requested: summary.total_requested,
      saved: summary.saved,
      skipped: summary.skipped || 0,
      errors_count: summary.errors.length,
      last_id: summary.last_id,
    })
  );

  if (summary.errors.length > 0) {
    console.log('Primeros errores:', summary.errors.slice(0, 10));
  }

  if (typeof pool.end === 'function') await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  try {
    if (typeof pool.end === 'function') await pool.end();
  } catch (_) {}
  process.exit(1);
});