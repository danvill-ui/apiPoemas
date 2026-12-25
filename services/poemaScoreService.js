const { OrfeoOnnxScorer } = require('./onnxScorer');

const SQL_POEMA_TEXTO = `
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
  COALESCE(ve.texto, '') AS texto,
  ve.version_id
FROM public.poemas p
LEFT JOIN version_elegida ve ON ve.poema_id = p.id
WHERE p.id = $1;
`;

const SQL_UPDATE_SCORES = `
UPDATE public.poemas
SET
  eco = $1,
  transgresion = $2,
  katarsis = $3
WHERE id = $4
RETURNING id, eco, transgresion, katarsis, xmin;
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
SELECT id, eco, transgresion, katarsis, xmin
FROM public.poemas
WHERE id = $1;
`;

function toDbInt(value, { min = 0, max = 100 } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  const rounded = Math.round(num);
  return Math.min(max, Math.max(min, rounded));
}

class PoemaScoreService {
  constructor(scorer) {
    const instance = scorer || new OrfeoOnnxScorer();
    if (!instance || typeof instance.scoreText !== 'function') {
      throw new Error('scorer inválido: se esperaba una instancia de OrfeoOnnxScorer');
    }
    this.scorer = instance;
  }

  async scoreById(pool, poemaId, { save = false, debugDb = false } = {}) {
    const id = Number.parseInt(poemaId, 10);
    if (!Number.isInteger(id) || id <= 0) {
      const err = new Error('ID de poema inválido');
      err.statusCode = 400;
      throw err;
    }

    const client = await pool.connect();
    let inTx = false;

    try {
      const { rows } = await client.query(SQL_POEMA_TEXTO, [id]);
      if (rows.length === 0) {
        const err = new Error(`Poema ${id} no encontrado`);
        err.statusCode = 404;
        throw err;
      }

      const texto = rows[0].texto || '';
      if (!texto.trim()) {
        const err = new Error(`Poema ${id} no tiene texto en versiones_poema`);
        err.statusCode = 422;
        throw err;
      }

      const prediction = await this.scorer.scoreText(texto);
      const [clipMin, clipMax] = Array.isArray(prediction.clip_range)
        ? prediction.clip_range
        : [0, 100];

      const ecoDb = toDbInt(prediction.eco, { min: clipMin, max: clipMax });
      const transgresionDb = toDbInt(prediction.transgresion, { min: clipMin, max: clipMax });
      const katarsisDb = toDbInt(prediction.katarsis, { min: clipMin, max: clipMax });

      let persisted = null;
      let dbDebug = null;

      if (save) {
        await client.query('BEGIN');
        inTx = true;

        const metaBefore = debugDb ? (await client.query(SQL_META_CONN)).rows[0] : null;

        const updateRes = await client.query(SQL_UPDATE_SCORES, [
          ecoDb,
          transgresionDb,
          katarsisDb,
          id,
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

        if (debugDb) {
          const afterRes = await client.query(SQL_READ_AFTER_COMMIT, [id]);
          dbDebug = {
            meta_before: metaBefore,
            returning_xmin: String(xmin),
            row_after_commit: afterRes.rows[0] || null,
          };
        }
      }

      const response = {
        id,
        version_id: rows[0].version_id ?? null,
        titulo: rows[0].titulo,
        saved: Boolean(save),
        eco: save ? ecoDb : prediction.eco,
        transgresion: save ? transgresionDb : prediction.transgresion,
        katarsis: save ? katarsisDb : prediction.katarsis,
        raw_scores: {
          eco: prediction.eco,
          transgresion: prediction.transgresion,
          katarsis: prediction.katarsis,
        },
        persisted,
        scores: prediction.scores,
        model_file: prediction.model_file,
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
        } catch (_) {}
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

module.exports = { PoemaScoreService };