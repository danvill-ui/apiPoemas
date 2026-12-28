'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { OrfeoOnnxScorer } = require('./onnxScorer');

const DEFAULT_ARTIFACTS_DIR = path.resolve(__dirname, '../../orfeo/artifacts_v1');
const DEFAULT_AGENT_ID = 'Orfeo-Clasico-RAE-v2-Calibrado';

const SQL_POEMA_TEXTO_PUBLISHED_FIRST = `
WITH version_elegida AS (
  SELECT
    vp.id AS version_id,
    vp.poema_id,
    COALESCE(vp.contenido, '') AS texto
  FROM public.versiones_poema vp
  JOIN public.poemas p ON p.id = vp.poema_id
  WHERE p.id = $1
  ORDER BY
    CASE WHEN p.version_publicada_id IS NOT NULL AND vp.id = p.version_publicada_id THEN 0 ELSE 1 END,
    vp.id DESC
  LIMIT 1
)
SELECT
  p.id,
  p.titulo,
  p.version_publicada_id,
  COALESCE(ve.texto, '') AS texto,
  ve.version_id
FROM public.poemas p
LEFT JOIN version_elegida ve ON ve.poema_id = p.id
WHERE p.id = $1;
`;

const SQL_POEMA_TEXTO_LATEST = `
WITH version_elegida AS (
  SELECT
    vp.id AS version_id,
    vp.poema_id,
    COALESCE(vp.contenido, '') AS texto
  FROM public.versiones_poema vp
  WHERE vp.poema_id = $1
  ORDER BY vp.id DESC
  LIMIT 1
)
SELECT
  p.id,
  p.titulo,
  p.version_publicada_id,
  COALESCE(ve.texto, '') AS texto,
  ve.version_id
FROM public.poemas p
LEFT JOIN version_elegida ve ON ve.poema_id = p.id
WHERE p.id = $1;
`;

const SQL_TEXTO_DESDE_VERSOS = `
SELECT STRING_AGG(
  v.contenido,
  E'\\n'
  ORDER BY e.numero NULLS LAST, e.id, v.numero NULLS LAST, v.id
) AS texto
FROM public.estrofas e
JOIN public.versos v ON v.estrofa_id = e.id
WHERE e.poema_id = $1
  AND BTRIM(COALESCE(v.contenido, '')) <> '';
`;

const SQL_UPDATE_SCORES = `
UPDATE public.poemas
SET
  eco = $1,
  transgresion = $2,
  katarsis = $3,
  id_agente = COALESCE(NULLIF(BTRIM($5), ''), id_agente)
WHERE id = $4
RETURNING id, eco, transgresion, katarsis, id_agente, xmin::text AS xmin;
`;

const SQL_META_CONN = `
SELECT
  current_database() AS db,
  current_user AS usr,
  current_schema() AS schema,
  pg_backend_pid() AS pid,
  pg_current_xact_id_if_assigned()::text AS xid_in_tx;
`;

const SQL_READ_AFTER_COMMIT = `
SELECT id, eco, transgresion, katarsis, id_agente, xmin::text AS xmin
FROM public.poemas
WHERE id = $1;
`;

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveArtifactsDir(customDir) {
  const candidates = [
    customDir,
    process.env.ORFEO_ARTIFACTS_DIR,
    DEFAULT_ARTIFACTS_DIR,
    path.resolve(process.cwd(), 'orfeo/artifacts_v1'),
    path.resolve(process.cwd(), 'artifacts_v1'),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'tfidf_svd.json'))) {
      return dir;
    }
  }

  return candidates[0] || DEFAULT_ARTIFACTS_DIR;
}

function computeTextHash(texto) {
  const norm = String(texto ?? '')
    .normalize('NFC')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 16);
}

function toDbInt(value, { min = 0, max = 100 } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizePrediction(raw, scorerMeta) {
  const scores = raw?.scores ?? raw ?? {};
  const eco = Number(scores.eco ?? raw?.eco);
  const transgresion = Number(scores.transgresion ?? raw?.transgresion);
  const katarsis = Number(scores.katarsis ?? raw?.katarsis);

  const clipRange = Array.isArray(raw?.clip_range) ? raw.clip_range : [0, 100];
  const modelFile =
    raw?.model_file ??
    scorerMeta?.onnx_file ??
    'orfeo_destilado_v1.onnx';
  const modelVersion =
    raw?.model_version ??
    scorerMeta?.model_version ??
    'camino-c-v1';

  return {
    eco,
    transgresion,
    katarsis,
    scores: { eco, transgresion, katarsis },
    clip_range: clipRange,
    model_file: modelFile,
    model_version: modelVersion,
  };
}

class PoemaScoreService {
  constructor(scorerOrOptions = {}) {
    const isScorer =
      scorerOrOptions &&
      (typeof scorerOrOptions.scoreOne === 'function' ||
        typeof scorerOrOptions.scoreText === 'function');

    if (isScorer) {
      this.scorer = scorerOrOptions;
      this.artifactsDir = null;
    } else {
      this.scorer = null;
      this.artifactsDir = resolveArtifactsDir(scorerOrOptions?.artifactsDir);
    }
    this._scorerPromise = null;
  }

  async getScorer() {
    if (this.scorer) return this.scorer;
    if (!this._scorerPromise) {
      console.log('[PoemaScoreService] Inicializando OrfeoOnnxScorer', {
        artifactsDir: this.artifactsDir,
      });
      this._scorerPromise = OrfeoOnnxScorer.create(this.artifactsDir)
        .then((instance) => {
          this.scorer = instance;
          console.log('[PoemaScoreService] OrfeoOnnxScorer listo', {
            model_version: instance?.meta?.model_version ?? null,
            onnx_file: instance?.meta?.onnx_file ?? null,
          });
          return instance;
        })
        .catch((err) => {
          console.error('[PoemaScoreService] Error cargando OrfeoOnnxScorer:', err.message);
          this._scorerPromise = null;
          throw err;
        });
    }
    return this._scorerPromise;
  }

  async scorePoem({ titulo = '', texto = '' }) {
    const scorer = await this.getScorer();
    const raw =
      typeof scorer.scoreOne === 'function'
        ? await scorer.scoreOne({ titulo, texto })
        : await scorer.scoreText(texto);
    return normalizePrediction(raw, scorer.meta);
  }

  async scoreById(
    pool,
    poemaId,
    {
      save = false,
      debugDb = false,
      latest = false,
      fallbackVersos = true,
      agentId = DEFAULT_AGENT_ID,
    } = {}
  ) {
    const id = Number.parseInt(poemaId, 10);
    if (!Number.isInteger(id) || id <= 0) {
      const err = new Error('ID de poema inválido');
      err.statusCode = 400;
      throw err;
    }

    const client = await pool.connect();
    let inTx = false;

    try {
      const mode = latest ? 'latest' : 'published_or_latest';
      const sqlText = latest ? SQL_POEMA_TEXTO_LATEST : SQL_POEMA_TEXTO_PUBLISHED_FIRST;
      const { rows } = await client.query(sqlText, [id]);
      if (rows.length === 0) {
        const err = new Error(`Poema ${id} no encontrado`);
        err.statusCode = 404;
        throw err;
      }

      const titulo = rows[0].titulo || '';
      let texto = rows[0].texto || '';
      let textSource = 'versiones_poema';

      if (!texto.trim() && fallbackVersos) {
        const versosRes = await client.query(SQL_TEXTO_DESDE_VERSOS, [id]);
        const reconstruido = versosRes.rows[0]?.texto || '';
        if (reconstruido.trim()) {
          texto = reconstruido;
          textSource = 'estrofas_versos';
        }
      }

      if (!texto.trim()) {
        const err = new Error(`Poema ${id} no tiene texto en versiones_poema ni en versos`);
        err.statusCode = 422;
        throw err;
      }

      const textHash = computeTextHash(texto);
      const prediction = await this.scorePoem({ titulo, texto });
      const [clipMin, clipMax] = prediction.clip_range;

      const ecoDb = toDbInt(prediction.eco, { min: clipMin, max: clipMax });
      const transgresionDb = toDbInt(prediction.transgresion, { min: clipMin, max: clipMax });
      const katarsisDb = toDbInt(prediction.katarsis, { min: clipMin, max: clipMax });

      console.log('[PoemaScoreService] scoreById calculado', {
        id,
        mode,
        text_source: textSource,
        version_id: rows[0].version_id ?? null,
        version_publicada_id: rows[0].version_publicada_id ?? null,
        text_hash: textHash,
        save: Boolean(save),
        raw: {
          eco: prediction.eco,
          transgresion: prediction.transgresion,
          katarsis: prediction.katarsis,
        },
        db_int: { eco: ecoDb, transgresion: transgresionDb, katarsis: katarsisDb },
      });

      let persisted = null;
      let dbDebug = null;

      if (save) {
        const normalizedAgentId =
          typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null;

        await client.query('BEGIN');
        inTx = true;

        const metaBefore = debugDb ? (await client.query(SQL_META_CONN)).rows[0] : null;

        const updateRes = await client.query(SQL_UPDATE_SCORES, [
          ecoDb,
          transgresionDb,
          katarsisDb,
          id,
          normalizedAgentId,
        ]);

        if (updateRes.rowCount !== 1) {
          const err = new Error(
            `No se pudo persistir el poema ${id} (rowCount=${updateRes.rowCount})`
          );
          err.statusCode = 409;
          throw err;
        }

        await client.query('COMMIT');
        inTx = false;

        const { xmin, ...persistedRow } = updateRes.rows[0];
        persisted = persistedRow;

        console.log('[PoemaScoreService] scoreById persistido', {
          id,
          text_source: textSource,
          version_id: rows[0].version_id ?? null,
          text_hash: textHash,
          id_agente: persisted.id_agente,
          eco: persisted.eco,
          transgresion: persisted.transgresion,
          katarsis: persisted.katarsis,
          xmin,
        });

        if (debugDb) {
          const afterRes = await client.query(SQL_READ_AFTER_COMMIT, [id]);
          dbDebug = {
            meta_before: metaBefore,
            returning_xmin: xmin,
            row_after_commit: afterRes.rows[0] || null,
          };
        }
      }

      const response = {
        id,
        version_id: rows[0].version_id ?? null,
        version_publicada_id: rows[0].version_publicada_id ?? null,
        selection_mode: mode,
        text_source: textSource,
        titulo: rows[0].titulo,
        text_hash: textHash,
        saved: Boolean(save),
        eco: save ? ecoDb : prediction.eco,
        transgresion: save ? transgresionDb : prediction.transgresion,
        katarsis: save ? katarsisDb : prediction.katarsis,
        raw_scores: {
          eco: prediction.eco,
          transgresion: prediction.transgresion,
          katarsis: prediction.katarsis,
        },
        id_agente: persisted?.id_agente ?? null,
        persisted,
        scores: prediction.scores,
        model_file: prediction.model_file,
        model_version: prediction.model_version,
        clip_range: prediction.clip_range,
      };

      if (debugDb) {
        response.db_debug = dbDebug;
      }

      return response;
    } catch (err) {
      if (inTx) {
        try {
          await client.query('ROLLBACK');
          console.warn('[PoemaScoreService] ROLLBACK ejecutado', { id, code: err.code || null });
        } catch (_) {}
      }
      console.error('[PoemaScoreService] Error en scoreById', {
        id,
        save: Boolean(save),
        statusCode: err.statusCode || null,
        code: err.code || null,
        message: err.message,
      });
      throw err;
    } finally {
      client.release();
    }
  }

  async scoreBatch(
    pool,
    ids,
    {
      batchSize = 50,
      delayMs = 150,
      save = true,
      latest = false,
      fallbackVersos = true,
      agentId = DEFAULT_AGENT_ID,
      onProgress = null,
    } = {}
  ) {
    const cleanIds = [...new Set(
      (Array.isArray(ids) ? ids : [])
        .map((v) => Number.parseInt(v, 10))
        .filter((n) => Number.isInteger(n) && n > 0)
    )];

    const summary = {
      total_requested: cleanIds.length,
      processed: 0,
      saved: 0,
      skipped: 0,
      errors: [],
      last_id: null,
    };

    for (let i = 0; i < cleanIds.length; i += batchSize) {
      const chunk = cleanIds.slice(i, i + batchSize);
      for (const id of chunk) {
        summary.processed += 1;
        summary.last_id = id;
        try {
          const res = await this.scoreById(pool, id, {
            save,
            latest,
            fallbackVersos,
            agentId,
          });
          if (res.saved) summary.saved += 1;
        } catch (err) {
          summary.errors.push({
            id,
            statusCode: err?.statusCode ?? 500,
            message: err?.message || String(err),
          });
        }
      }

      if (typeof onProgress === 'function') {
        onProgress({ ...summary, errors_count: summary.errors.length });
      }
      if (i + batchSize < cleanIds.length && delayMs > 0) {
        await sleep(delayMs);
      }
    }

    return summary;
  }
}

module.exports = { PoemaScoreService, computeTextHash };