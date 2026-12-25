const { OrfeoOnnxScorer } = require('./onnxScorer');

const SQL_POEMA_TEXTO = `
WITH estrofas_armadas AS (
  SELECT
    e.poema_id,
    e.id AS estrofa_id,
    e.numero AS estrofa_numero,
    STRING_AGG(
      BTRIM(COALESCE(v.contenido, '')),
      E'\\n'
      ORDER BY v.numero ASC NULLS LAST, v.id ASC
    ) FILTER (WHERE BTRIM(COALESCE(v.contenido, '')) <> '') AS texto_estrofa
  FROM public.estrofas e
  LEFT JOIN public.versos v ON v.estrofa_id = e.id
  WHERE e.poema_id = $1
  GROUP BY e.poema_id, e.id, e.numero
)
SELECT
  p.id,
  p.titulo,
  COALESCE(
    STRING_AGG(
      ea.texto_estrofa,
      E'\\n\\n'
      ORDER BY ea.estrofa_numero ASC NULLS LAST, ea.estrofa_id ASC
    ),
    ''
  ) AS texto
FROM public.poemas p
LEFT JOIN estrofas_armadas ea ON ea.poema_id = p.id
WHERE p.id = $1
GROUP BY p.id, p.titulo;
`;

const SQL_UPDATE_SCORES = `
UPDATE public.poemas
SET
  eco = $1,
  transgresion = $2,
  katarsis = $3
WHERE id = $4
RETURNING id, eco, transgresion, katarsis;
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

  async scoreById(pool, poemaId, { save = false } = {}) {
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
        const err = new Error(`Poema ${id} no tiene texto en estrofas/versos`);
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

      if (save) {
        await client.query('BEGIN');
        inTx = true;

        const updateRes = await client.query(SQL_UPDATE_SCORES, [
          ecoDb,
          transgresionDb,
          katarsisDb,
          id,
        ]);

        await client.query('COMMIT');
        inTx = false;
        persisted = updateRes.rows[0] || null;
      }

      return {
        id,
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