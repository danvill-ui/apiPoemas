const pool = require('../db/connection');

const TTL_MS = 60_000;
const MAX_CACHE_SIZE = 5000;
const cacheVersos = new Map();

function limpiarCacheSiNecesario() {
  if (cacheVersos.size <= MAX_CACHE_SIZE) return;
  const primeraClave = cacheVersos.keys().next().value;
  cacheVersos.delete(primeraClave);
}

async function obtenerVersoAleatorio(poemaId, { useCache = true } = {}) {
  const id = Number(poemaId);
  if (!Number.isInteger(id) || id <= 0) {
    const error = new Error('ID de poema inválido');
    error.statusCode = 400;
    throw error;
  }

  const ahora = Date.now();
  if (useCache) {
    const cached = cacheVersos.get(id);
    if (cached && cached.expiraEn > ahora) {
      return { ...cached.data, cached: true };
    }
  }

  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS total
     FROM public.versos v
     JOIN public.estrofas e ON v.estrofa_id = e.id
     WHERE e.poema_id = $1
       AND COALESCE(BTRIM(v.contenido), '') <> ''`,
    [id]
  );

  const total = countRes.rows[0]?.total || 0;
  if (total === 0) {
    const data = { poema_id: id, verso: null, estrofa: null, numero: null };
    if (useCache) {
      cacheVersos.set(id, { data, expiraEn: ahora + TTL_MS });
      limpiarCacheSiNecesario();
    }
    return { ...data, cached: false };
  }

  const offset =
    total > 2
      ? 1 + Math.floor(Math.random() * (total - 2))
      : Math.floor(Math.random() * total);

  const versoRes = await pool.query(
    `SELECT
       v.contenido AS verso,
       v.numero,
       e.numero AS estrofa
     FROM public.versos v
     JOIN public.estrofas e ON v.estrofa_id = e.id
     WHERE e.poema_id = $1
       AND COALESCE(BTRIM(v.contenido), '') <> ''
     ORDER BY e.numero ASC, v.numero ASC, v.id ASC
     LIMIT 1 OFFSET $2`,
    [id, offset]
  );

  const row = versoRes.rows[0];
  const data = {
    poema_id: id,
    verso: row?.verso ?? null,
    numero: row?.numero ?? null,
    estrofa: row?.estrofa ?? null,
  };

  if (useCache) {
    cacheVersos.set(id, { data, expiraEn: ahora + TTL_MS });
    limpiarCacheSiNecesario();
  }

  return { ...data, cached: false };
}

function invalidarCacheVerso(poemaId) {
  cacheVersos.delete(Number(poemaId));
}

module.exports = {
  obtenerVersoAleatorio,
  invalidarCacheVerso,
};