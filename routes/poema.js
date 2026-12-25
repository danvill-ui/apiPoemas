const express = require('express');
const path = require('path');
const router = express.Router();
const pool = require('../db/connection');
const { obtenerVersoAleatorio } = require('../services/versoService');
const { PoemaScoreService } = require('../services/poemaScoreService');
const poemaScoreService = new PoemaScoreService();

// Variable global para mantener el modelo cargado en memoria
let orfeoPipeline = null;

async function esAdmin(client, { userId, email } = {}) {
  const numericId = Number(userId);
  const normalizedEmail =
    typeof email === 'string' ? email.trim().toLowerCase() : '';

  if (Number.isInteger(numericId) && numericId > 0) {
    const res = await client.query(
      'SELECT rol FROM public.usuarios WHERE id = $1',
      [numericId]
    );
    if (res.rowCount > 0 && String(res.rows[0].rol || '').trim().toLowerCase() === 'admin') {
      return true;
    }
  }

  if (normalizedEmail) {
    const res = await client.query(
      'SELECT rol FROM public.usuarios WHERE LOWER(TRIM(email)) = $1',
      [normalizedEmail]
    );
    if (res.rowCount > 0 && String(res.rows[0].rol || '').trim().toLowerCase() === 'admin') {
      return true;
    }
  }

  return false;
}

async function reemplazarEstructuraPoema(client, poemId, textoPlano) {
  const normalizado = String(textoPlano || '').replace(/\r\n/g, '\n').trim();

  await client.query(
    `DELETE FROM public.versos
     WHERE estrofa_id IN (SELECT id FROM public.estrofas WHERE poema_id = $1)`,
    [poemId]
  );
  await client.query('DELETE FROM public.estrofas WHERE poema_id = $1', [poemId]);

  if (!normalizado) return;

  const bloquesEstrofa = normalizado
    .split(/\n\s*\n+/)
    .map((b) => b.trim())
    .filter(Boolean);

  for (let eIdx = 0; eIdx < bloquesEstrofa.length; eIdx++) {
    const numeroEstrofa = eIdx + 1;
    const estrofaInsert = await client.query(
      `INSERT INTO public.estrofas (poema_id, numero, contenido)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [poemId, numeroEstrofa, bloquesEstrofa[eIdx]]
    );
    const estrofaId = estrofaInsert.rows[0].id;

    const versosLines = bloquesEstrofa[eIdx]
      .split('\n')
      .map((v) => v.trim())
      .filter(Boolean);

    for (let vIdx = 0; vIdx < versosLines.length; vIdx++) {
      await client.query(
        `INSERT INTO public.versos (estrofa_id, numero, contenido)
         VALUES ($1, $2, $3)`,
        [estrofaId, vIdx + 1, versosLines[vIdx]]
      );
    }
  }
}

function clasificarEtimologia(rawText) {
  if (!rawText) return 'desconocido';
  const texto = rawText.toLowerCase();

  if (/\bgr\b|\bgriego\b/.test(texto)) return 'gr';
  if (/\bfr\b|\bfrancés\b/.test(texto)) return 'fr';
  if (/\blat\b|\blatín\b/.test(texto)) return 'lat';
  if (/\bar\b|\bárabe\b/.test(texto)) return 'ar';
  if (/\bger\b|\bgermánico\b/.test(texto)) return 'ger';
  if (/\bit\b|\bitaliano\b/.test(texto)) return 'it';
  if (/\bingl\b|\binglés\b/.test(texto)) return 'ingl';

  return 'otros';
}

// --- RUTA /search ---
router.get('/search', async (req, res) => {
  const queryTerm = req.query.q || '';
  const temasParam = req.query.temas || '';
  const temasFiltro = temasParam ? temasParam.split(',').filter(Boolean) : [];

  const limit = parseInt(req.query.limit, 10) || 20;
  const offset = parseInt(req.query.offset, 10) || 0;

  let client;
  try {
    client = await pool.connect();
  } catch (connErr) {
    console.error('❌ Error crítico al conectar con PostgreSQL:', connErr.message);
    return res.status(500).json({ error: 'Error de conexión con la base de datos', detalle: connErr.message });
  }

  try {
    const condiciones = [];
    const params = [];
    let paramIndex = 1;

    if (queryTerm) {
      const palabras = queryTerm.trim().replace(/\s+/g, ' ').split(' ');
      const subCondicionesQuery = [];

      palabras.forEach((palabra) => {
        subCondicionesQuery.push(
          `(
            LOWER(public.unaccent(COALESCE(p.texto_busqueda::text, ''))) ILIKE LOWER(public.unaccent($${paramIndex}::text))
            OR LOWER(public.unaccent(COALESCE(p.titulo::text, ''))) ILIKE LOWER(public.unaccent($${paramIndex}::text))
          )`
        );
        params.push(`%${palabra}%`);
        paramIndex++;
      });

      condiciones.push(`(${subCondicionesQuery.join(' AND ')})`);
    }
    if (temasFiltro.length > 0) {
      temasFiltro.forEach((tema) => {
        condiciones.push(`EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(p.temas_clave) AS tema_item
          WHERE LOWER(public.unaccent(CAST(tema_item AS TEXT))) ILIKE LOWER(public.unaccent(CAST($${paramIndex} AS TEXT)))
        )`);
        params.push(`%${tema.trim()}%`);
        paramIndex++;
      });
    }

    const whereClause = condiciones.length > 0 ? `WHERE ${condiciones.join(' AND ')}` : '';

    const countQuery = `
      SELECT COUNT(p.id) AS total
      FROM public.poemas p
      ${whereClause};
    `;
    const countResult = await client.query(countQuery, params);
    const totalItems = parseInt(countResult.rows[0].total, 10);

    // 1º Media más alta (DESC), 2º Fecha de fallecimiento más antigua (ASC)
    const dataQuery = `
      SELECT
        p.id AS poema_id,
        p.titulo AS titulo_poema,
        p.fecha_creacion,
        a.nombre AS autor_nombre,
        a.imagen_url AS autor_imagen,
        '/poema/' || p.id AS enlace_poema,
        p.temas_clave,
        p.eco,
        p.transgresion,
        p.katarsis
      FROM public.poemas p
      LEFT JOIN public.autores a ON p.autor_id = a.id
      ${whereClause}
    ORDER BY
  -- 1º Penaliza poemas sin métricas válidas o con las 3 métricas en 0 (0 = normal, 1 = penalizado)
  CASE
    WHEN (
      (CASE WHEN p.eco IS NOT NULL THEN 1 ELSE 0 END) +
      (CASE WHEN p.transgresion IS NOT NULL THEN 1 ELSE 0 END) +
      (CASE WHEN p.katarsis IS NOT NULL THEN 1 ELSE 0 END)
    ) = 0 THEN 1
    WHEN COALESCE(p.eco, 0) = 0
     AND COALESCE(p.transgresion, 0) = 0
     AND COALESCE(p.katarsis, 0) = 0 THEN 1
    ELSE 0
  END ASC,
  -- 2º Media aritmética de métricas disponibles (DESC)
  (
    (COALESCE(p.eco, 0) + COALESCE(p.transgresion, 0) + COALESCE(p.katarsis, 0))
    / NULLIF(
        (CASE WHEN p.eco IS NOT NULL THEN 1 ELSE 0 END) +
        (CASE WHEN p.transgresion IS NOT NULL THEN 1 ELSE 0 END) +
        (CASE WHEN p.katarsis IS NOT NULL THEN 1 ELSE 0 END),
        0
      )
  ) DESC NULLS LAST,
  -- 3º Fecha de fallecimiento del autor más antigua (ASC)
  a.fecha_fallecimiento ASC NULLS LAST,
  -- 4º Desempate determinista
  p.id ASC
LIMIT $${paramIndex} OFFSET $${paramIndex + 1};
    `;

    const queryParams = [...params, limit, offset];
    const result = await client.query(dataQuery, queryParams);

    res.json({
      data: result.rows,
      meta: {
        totalItems,
      },
    });
  } catch (err) {
    console.error('🔥 Error en la búsqueda:', err.message);
    res.status(500).json({ error: 'Error al realizar la búsqueda', detalle: err.message });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA / ---
router.get('/', async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `SELECT id, titulo, fecha_creacion
       FROM poemas
       ORDER BY fecha_creacion DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Error al obtener poemas:', err);
    res.status(500).json({ error: 'Error al obtener poemas' });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /:id/info ---
router.get('/:id/info', async (req, res) => {
  const poemaId = parseInt(req.params.id, 10);

  if (Number.isNaN(poemaId)) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }

  let client;
  try {
    client = await pool.connect();
    const query = `
      SELECT
        p.titulo AS titulo_poema,
        a.nombre AS autor_nombre
      FROM public.poemas p
      LEFT JOIN public.autores a ON p.autor_id = a.id
      WHERE p.id = $1;
    `;

    const result = await client.query(query, [poemaId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Poema no encontrado' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('🔥 Error al obtener info del poema:', err.message);
    res.status(500).json({ error: 'Error interno', detalle: err.message });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /:id/verso-aleatorio ---
router.get('/:id/verso-aleatorio', async (req, res) => {
  try {
    const useCache = req.query.nocache !== '1';
    const resultado = await obtenerVersoAleatorio(req.params.id, { useCache });
    return res.json(resultado);
  } catch (err) {
    if (err.statusCode === 400) {
      return res.status(400).json({ error: err.message });
    }
    console.error('Error al obtener verso aleatorio:', err.code, err.message);
    return res.status(500).json({ error: 'Error al obtener verso aleatorio' });
  }
});

// --- RUTA /:id (Sin N+1 en estrofas y versos + match de forma_metrica como string) ---
router.get('/:id', async (req, res) => {
  const poemaIdNum = Number(req.params.id);
  if (!Number.isInteger(poemaIdNum) || poemaIdNum <= 0) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }

  let client;
  try {
    client = await pool.connect();

    const poemaResult = await client.query(
      `SELECT
         p.id,
         p.titulo,
         p.autor_id,
         p.estado,
         p.transgresion,
         p.eco,
         p.katarsis,
         p.temas_clave,
         p.forma_metrica AS forma_metrica_id,
         CASE
           WHEN tr.id IS NOT NULL THEN jsonb_build_object(
             'id', tr.id,
             'nombre', tr.nombre,
             'estructura', tr.esquema_rima
           )
           WHEN BTRIM(COALESCE(p.forma_metrica::text, '')) <> '' THEN jsonb_build_object(
             'id', NULL,
             'nombre', BTRIM(p.forma_metrica::text),
             'estructura', NULL
           )
           ELSE NULL
         END AS forma_metrica
       FROM public.poemas p
       LEFT JOIN public.tipos_rima tr
         ON BTRIM(COALESCE(p.forma_metrica::text, '')) <> ''
        AND (
          tr.id::text = BTRIM(p.forma_metrica::text)
          OR LOWER(public.unaccent(tr.nombre)) = LOWER(public.unaccent(BTRIM(p.forma_metrica::text)))
        )
       WHERE p.id = $1::bigint`,
      [poemaIdNum]
    );

    if (poemaResult.rows.length === 0) {
      return res.status(404).json({ error: 'Poema no encontrado' });
    }

    const estructuraResult = await client.query(
      `SELECT
         e.id AS estrofa_id,
         e.numero AS estrofa_numero,
         v.numero AS verso_numero,
         COALESCE(v.contenido, '') AS verso_contenido
       FROM public.estrofas e
       LEFT JOIN public.versos v ON v.estrofa_id = e.id
       WHERE e.poema_id = $1
       ORDER BY e.numero ASC, v.numero ASC NULLS LAST, v.id ASC`,
      [poemaIdNum]
    );

    const mapaEstrofas = new Map();
    for (const row of estructuraResult.rows) {
      if (!mapaEstrofas.has(row.estrofa_id)) {
        mapaEstrofas.set(row.estrofa_id, {
          numero: row.estrofa_numero,
          versos: [],
        });
      }
      if (row.verso_numero !== null && row.verso_numero !== undefined) {
        mapaEstrofas.get(row.estrofa_id).versos.push({
          numero: row.verso_numero,
          contenido: row.verso_contenido,
        });
      }
    }

    res.json({
      poema: poemaResult.rows[0],
      estrofas: Array.from(mapaEstrofas.values()),
    });
  } catch (err) {
    console.error('🔥 ERROR al obtener el poema:', err.message);
    res.status(500).json({ error: 'Error interno', detalle: err.message });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /:id/score (solo cálculo ONNX, sin escribir en BD) ---
router.get('/:id/score', async (req, res, next) => {
  try {
    const data = await poemaScoreService.scoreById(pool, req.params.id, { save: false });
    return res.json(data);
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    return next(err);
  }
});

// --- RUTA /:id/score-and-save (calcula y persiste en public.poemas) ---
router.post('/:id/score-and-save', async (req, res, next) => {
  try {
    const poemId = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(poemId) || poemId <= 0) {
      return res.status(400).json({ error: 'ID de poema inválido' });
    }

    const dryRun = Boolean(req.body && req.body.dry_run);
    const check = req.query.check === '1';

    const data = await poemaScoreService.scoreById(pool, poemId, {
      save: !dryRun,
      debugDb: check,
    });

    console.log('[score-and-save]', {
      id: poemId,
      dryRun,
      check,
      origin: req.headers.origin || null,
      referer: req.headers.referer || null,
      version_id: data?.version_id ?? null,
      titulo: data?.titulo ?? null,
      persisted: data?.persisted ?? null,
      returning_xmin: data?.db_debug?.returning_xmin ?? null,
    });

    if (check) {
      const checkRes = await pool.query(
        `
        SELECT
          current_database() AS db,
          current_user AS usr,
          current_schema() AS schema,
          pg_backend_pid() AS pid,
          pg_current_xact_id_if_assigned()::text AS xid,
          (
            SELECT row_to_json(p)
            FROM (
              SELECT id, titulo, version_publicada_id, eco, transgresion, katarsis, xmin
              FROM public.poemas
              WHERE id = $1
            ) p
          ) AS row_after
        `,
        [poemId]
      );

      res.set('Cache-Control', 'no-store');
      return res.json({
        ...data,
        _check: {
          ...(checkRes.rows[0] ?? null),
          origin: req.headers.origin || null,
          referer: req.headers.referer || null,
        },
      });
    }

    return res.json(data);
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    if (req.query.check === '1') {
      res.set('Cache-Control', 'no-store');
      return res.status(500).json({
        error: 'Error interno del servidor',
        debug_message: err.message,
        debug_code: err.code || null,
        debug_stage: err.stage || null,
      });
    }
    return next(err);
  }
});

// --- RUTA /:id/autor ---
router.get('/:id/autor', async (req, res) => {
  const poemaId = Number(req.params.id);
  if (!Number.isInteger(poemaId) || poemaId <= 0) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }

  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `SELECT
         a.id,
         a.nombre,
         a.nacionalidad_id,
         a.imagen_url,
         a.wikidata_id,
         a.usuario_id
       FROM public.autores a
       JOIN public.poemas p ON p.autor_id = a.id
       WHERE p.id = $1`,
      [poemaId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Autor no encontrado' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error al obtener autor:', err.message);
    res.status(500).json({ error: 'Error interno' });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /:id/relacionados ---
router.get('/:id/relacionados', async (req, res) => {
  const poemaId = Number.parseInt(req.params.id, 10);
  if (Number.isNaN(poemaId)) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }

  const parsedLimit = Number.parseInt(req.query.limit, 10);
  const parsedDistance = Number.parseFloat(req.query.distance);

  const limit = Number.isNaN(parsedLimit) ? 12 : Math.min(Math.max(parsedLimit, 1), 100);
  const distance = Number.isNaN(parsedDistance) ? 3 : Math.max(parsedDistance, 0);

  let client;
  try {
    client = await pool.connect();
  } catch (connErr) {
    console.error('❌ Error crítico al conectar con PostgreSQL:', connErr.message);
    return res.status(500).json({
      error: 'Error de conexión con la base de datos',
      detalle: connErr.message,
    });
  }

  try {
    const actualRes = await client.query(
      'SELECT eco, transgresion, katarsis FROM public.poemas WHERE id = $1',
      [poemaId]
    );
    if (actualRes.rows.length === 0) {
      return res.status(404).json({ error: 'Poema no encontrado' });
    }

    const { eco, transgresion, katarsis } = actualRes.rows[0];

    const query = `
      WITH poemas_con_distancia AS (
        SELECT
          p.id AS poema_id,
          p.titulo AS titulo_poema,
          a.nombre AS autor_nombre,
          a.imagen_url AS autor_imagen,
          '/poema/' || p.id AS enlace_poema,
          p.eco,
          p.transgresion,
          p.katarsis,
          (
            ABS(COALESCE(p.eco, 0) - COALESCE($2, 0)) +
            ABS(COALESCE(p.transgresion, 0) - COALESCE($3, 0)) +
            ABS(COALESCE(p.katarsis, 0) - COALESCE($4, 0))
          ) AS distancia_emocional
        FROM public.poemas p
        LEFT JOIN public.autores a ON p.autor_id = a.id
        WHERE p.id != $1
      )
      SELECT *
      FROM poemas_con_distancia
      WHERE distancia_emocional <= $5
      ORDER BY distancia_emocional ASC, poema_id ASC
      LIMIT $6;
    `;

    const result = await client.query(query, [
      poemaId,
      eco,
      transgresion,
      katarsis,
      distance,
      limit,
    ]);

    return res.json(result.rows);
  } catch (err) {
    console.error('🔥 Error en relacionados:', err.message);
    return res.status(500).json({ error: 'Error interno', detalle: err.message });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /:id/entrenamiento ---
router.get('/:id/entrenamiento', async (req, res) => {
  const poemaId = req.params.id;
  let client;

  try {
    client = await pool.connect();

    const poemaResult = await client.query(
      'SELECT id, titulo, transgresion, eco, katarsis, temas_clave, forma_metrica FROM poemas WHERE id = $1',
      [poemaId]
    );
    if (poemaResult.rows.length === 0) return res.status(404).json({ error: 'Poema no encontrado' });

    const estrofasResult = await client.query(
      'SELECT id, numero FROM estrofas WHERE poema_id = $1 ORDER BY numero',
      [poemaId]
    );

    const palabrasSet = new Set();
    const estrofasCrudas = [];

    for (const estrofaRow of estrofasResult.rows) {
      const versosResult = await client.query(
        "SELECT id, numero, COALESCE(contenido, '') AS contenido FROM versos WHERE estrofa_id = $1 ORDER BY numero",
        [estrofaRow.id]
      );

      const versosTemp = [];
      for (const versoRow of versosResult.rows) {
        const textoVerso = versoRow.contenido || '';
        const tokensReales = [];
        const regex = /[a-zA-ZáéíóúÁÉÍÓÚñÑüÜ0-9]+|[.,;:?¿!¡()]/g;
        let match;

        while ((match = regex.exec(textoVerso)) !== null) {
          const token = match[0];
          tokensReales.push(token);
          if (!/^[.,;?¿!¡()]$/.test(token)) {
            palabrasSet.add(token.toLowerCase());
          }
        }

        versosTemp.push({ numero: versoRow.numero, tokens: tokensReales });
      }
      estrofasCrudas.push({ numero: estrofaRow.numero, versos: versosTemp });
    }

    const palabrasArray = Array.from(palabrasSet);
    const diccionarioMap = new Map();

    if (palabrasArray.length > 0) {
      const dicRes = await client.query(
        'SELECT texto, rae FROM diccionario_palabras WHERE LOWER(texto) = ANY($1::text[])',
        [palabrasArray]
      );
      for (const row of dicRes.rows) {
        if (row.texto) {
          diccionarioMap.set(row.texto.toLowerCase(), row.rae);
        }
      }
    }

    const estrofasEstructuradas = estrofasCrudas.map((estrofa) => ({
      numero: estrofa.numero,
      versos: estrofa.versos.map((verso) => ({
        numero: verso.numero,
        palabras: verso.tokens.map((token) => {
          const esSigno = /^[.,;?¿!¡()]$/.test(token);
          let definicionRae = null;
          if (!esSigno) {
            definicionRae = diccionarioMap.get(token.toLowerCase()) || 'Definición no registrada.';
          }
          return { original: token, tipo: esSigno ? 'signo' : 'palabra', definicion: definicionRae };
        }),
      })),
    }));

    res.json({
      poema: poemaResult.rows[0],
      estrofas_tokens: estrofasEstructuradas,
    });
  } catch (err) {
    console.error('🔥 ERROR al generar datos de entrenamiento:', err.message);
    res.status(500).json({ error: 'Error interno', detalle: err.message });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /cuenta/total ---
router.get('/cuenta/total', async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const result = await client.query('SELECT COUNT(*) FROM poemas');
    res.json({ total: parseInt(result.rows[0].count, 10) });
  } catch (err) {
    console.error('Error al contar poemas:', err.message);
    res.status(500).json({ error: 'Error' });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /top/analisis ---
router.get('/top/analisis', async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const query = `
      SELECT p.id AS poema_id, p.titulo, a.nombre AS autor, a.imagen_url,
             p.transgresion, p.eco, p.katarsis, v.contenido AS primer_verso
      FROM public.poemas p
      JOIN public.autores a ON p.autor_id = a.id
      JOIN public.estrofas e ON p.id = e.poema_id AND e.numero = 1
      JOIN public.versos v ON e.id = v.estrofa_id AND v.numero = 1
      ORDER BY RANDOM()
      LIMIT 20
    `;
    const result = await client.query(query);
    res.json(result.rows);
  } catch (err) {
    console.error('Error en top análisis:', err.message);
    res.status(500).json({ error: 'Error' });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /:id/etimologia ---
router.get('/:id/etimologia', async (req, res) => {
  const poemaId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    const query = `
      SELECT DISTINCT p.original AS palabra, COALESCE(d.rae, vr.datos_rae) AS rae_data
      FROM palabras p
      LEFT JOIN diccionario_palabras d ON p.original = d.texto
      LEFT JOIN mapa_conjugaciones mc ON p.original = mc.forma_conjugada
      LEFT JOIN verbos_rae vr ON mc.infinitivo = vr.infinitivo
      JOIN versos v ON p.verso_id = v.id
      JOIN estrofas e ON v.estrofa_id = e.id
      WHERE e.poema_id = $1`;

    const { rows } = await client.query(query, [poemaId]);
    const origenFrecuencia = {};
    const detallada = rows.map((row) => {
      const etimologiaRaw = row.rae_data?.meanings?.[0]?.origin?.raw || null;
      const tipo = clasificarEtimologia(etimologiaRaw);
      if (tipo !== 'desconocido' && etimologiaRaw) {
        origenFrecuencia[tipo] = (origenFrecuencia[tipo] || 0) + 1;
      }
      return { palabra: row.palabra, etimologia: etimologiaRaw, tipo_raiz: tipo };
    });
    res.json({ detallada, resumen_general: origenFrecuencia });
  } catch (err) {
    console.error('Error en etimología:', err.message);
    res.status(500).json({ error: 'Error' });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /:id/evaluar ---
router.get('/:id/evaluar', async (req, res) => {
  const poemaId = req.params.id;
  let client;

  try {
    client = await pool.connect();
    const poemaResult = await client.query('SELECT titulo FROM public.poemas WHERE id = $1', [poemaId]);
    if (poemaResult.rows.length === 0) {
      return res.status(404).json({ error: 'Poema no encontrado' });
    }
    const tituloPoema = poemaResult.rows[0].titulo;

    const estrofasResult = await client.query(
      'SELECT id FROM public.estrofas WHERE poema_id = $1 ORDER BY numero',
      [poemaId]
    );

    const estrofasFormateadas = [];
    for (const estrofaRow of estrofasResult.rows) {
      const versosResult = await client.query(
        'SELECT contenido FROM public.versos WHERE estrofa_id = $1 ORDER BY numero',
        [estrofaRow.id]
      );

      const versosDeEstrofa = versosResult.rows.map((versoRow) =>
        (versoRow.contenido || '').trim().split(/\s+/)
      );
      estrofasFormateadas.push({ versos: versosDeEstrofa });
    }

    const responsePython = await fetch('http://127.0.0.1:8000/predecir-estrofas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ estrofas: estrofasFormateadas }),
    });

    if (!responsePython.ok) {
      throw new Error(`Error en la API de Python: ${responsePython.statusText}`);
    }

    const dataPython = await responsePython.json();
    const { katarsis, eco, transgresion } = dataPython.prediccion_regresion;
    const normalizar = (valor) => {
      if (typeof valor !== 'number' || Number.isNaN(valor)) return 0;
      return Math.min(100, Math.max(0, Math.round(valor * 10)));
    };

    res.json({
      success: true,
      poema_id: poemaId,
      titulo: tituloPoema,
      metricas_motor: {
        katarsis: normalizar(katarsis),
        eco: normalizar(eco),
        transgresion: normalizar(transgresion),
      },
      texto_analizado: dataPython.texto_reconstruido,
    });
  } catch (err) {
    console.error('🔥 Error al evaluar el poema con la API:', err.message);
    res.status(500).json({ error: 'Error interno al evaluar el poema', detalle: err.message });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /:id/metricas ---
router.post('/:id/metricas', async (req, res) => {
  const poemaId = req.params.id;
  const { userId, eco, transgresion, katarsis } = req.body;

  if (!userId) {
    return res.status(401).json({ error: 'Usuario no autenticado o ID no proporcionado' });
  }

  let client;
  try {
    client = await pool.connect();
    const query = `
      INSERT INTO poema_usuario_metricas (user_id, poema_id, eco, transgresion, katarsis, updated_at)
      VALUES ($1, $2, $3, $4, $5, NOW())
      ON CONFLICT (user_id, poema_id)
      DO UPDATE SET
        eco = EXCLUDED.eco,
        transgresion = EXCLUDED.transgresion,
        katarsis = EXCLUDED.katarsis,
        updated_at = NOW()
      RETURNING *;
    `;

    const resultado = await client.query(query, [userId, poemaId, eco, transgresion, katarsis]);

    res.status(200).json({
      message: 'Métricas guardadas con éxito',
      data: resultado.rows[0],
    });
  } catch (error) {
    console.error('🔥 Error SQL al guardar métricas:', error);
    res.status(500).json({ error: 'Error interno del servidor al guardar las métricas' });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /guardar-version ---
router.post('/guardar-version', async (req, res) => {
  const {
    userId = null,
    email = null,
    poemId = null,
    poemaId: bodyPoemaId = null,
    titulo = 'Poema sin título',
    contenido = '',
    plainText,
    editorStateJSON = null,
    modoDirecto = false,
    sinVersiones = false,
  } = req.body;

  const numericUserId = Number(userId);
  const hasValidUserId = Number.isInteger(numericUserId) && numericUserId > 0;
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

  if (!hasValidUserId && !normalizedEmail) {
    return res.status(400).json({ error: 'userId o email válido es obligatorio' });
  }

  const textoFinal = typeof contenido === 'string' ? contenido : plainText || '';
  const tituloFinal = String(titulo || 'Poema sin título').trim() || 'Poema sin título';
  const rawId = poemId ?? bodyPoemaId;

  let client;
  try {
    client = await pool.connect();
  } catch (connErr) {
    return res.status(500).json({
      error: 'Error de conexión con la base de datos',
      detalle: connErr.message,
    });
  }

  try {
    await client.query('BEGIN');

    let autorId = null;
    let usuarioRow = null;

    if (hasValidUserId) {
      const userRes = await client.query(
        'SELECT id, nombre, email, rol FROM public.usuarios WHERE id = $1',
        [numericUserId]
      );
      if (userRes.rowCount > 0) {
        usuarioRow = userRes.rows[0];
      }
    }

    if (!usuarioRow && normalizedEmail) {
      const byEmailRes = await client.query(
        'SELECT id, nombre, email, rol FROM public.usuarios WHERE LOWER(TRIM(email)) = $1',
        [normalizedEmail]
      );
      if (byEmailRes.rowCount > 0) {
        usuarioRow = byEmailRes.rows[0];
      }
    }

    if (usuarioRow) {
      const autorRes = await client.query(
        'SELECT id FROM public.autores WHERE usuario_id = $1',
        [usuarioRow.id]
      );

      if (autorRes.rowCount > 0) {
        autorId = autorRes.rows[0].id;
      } else {
        const nuevoAutor = await client.query(
          'INSERT INTO public.autores (nombre, usuario_id) VALUES ($1, $2) RETURNING id',
          [usuarioRow.nombre || `Usuario ${usuarioRow.id}`, usuarioRow.id]
        );
        autorId = nuevoAutor.rows[0].id;
      }
    } else if (hasValidUserId) {
      const autorByIdRes = await client.query(
        'SELECT id FROM public.autores WHERE id = $1',
        [numericUserId]
      );
      if (autorByIdRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Usuario o autor no encontrado' });
      }
      autorId = autorByIdRes.rows[0].id;
    } else {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Usuario o autor no encontrado' });
    }

    const admin = await esAdmin(client, {
      userId: usuarioRow?.id ?? (hasValidUserId ? numericUserId : null),
      email: usuarioRow?.email ?? normalizedEmail,
    });

    const parsedId =
      rawId !== null && rawId !== undefined && rawId !== '' ? Number(rawId) : null;
    let targetPoemId = Number.isInteger(parsedId) && parsedId > 0 ? parsedId : null;
    let estadoActual = 'borrador';
    let esPoemaAjeno = false;

    const analisisPayload = editorStateJSON
      ? JSON.stringify({ lexical_state: editorStateJSON })
      : null;

    if (!targetPoemId) {
      const insertPoema = await client.query(
        `INSERT INTO public.poemas (titulo, autor_id, estado, analisis_orfeo)
         VALUES ($1, $2, 'borrador', $3::jsonb)
         RETURNING id, titulo, autor_id, estado, fecha_creacion`,
        [tituloFinal, autorId, analisisPayload]
      );
      targetPoemId = insertPoema.rows[0].id;
      estadoActual = insertPoema.rows[0].estado || 'borrador';
    } else {
      const checkPoema = await client.query(
        'SELECT id, autor_id, estado, analisis_orfeo FROM public.poemas WHERE id = $1',
        [targetPoemId]
      );

      if (checkPoema.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Poema no encontrado' });
      }

      esPoemaAjeno = checkPoema.rows[0].autor_id !== autorId;
      if (esPoemaAjeno && !admin) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'El poema no pertenece a este usuario' });
      }

      estadoActual = checkPoema.rows[0].estado || 'borrador';

      const analisisActual =
        checkPoema.rows[0].analisis_orfeo && typeof checkPoema.rows[0].analisis_orfeo === 'object'
          ? checkPoema.rows[0].analisis_orfeo
          : {};

      const siguienteAnalisis = editorStateJSON
        ? JSON.stringify({ ...analisisActual, lexical_state: editorStateJSON })
        : JSON.stringify(analisisActual);

      await client.query(
        `UPDATE public.poemas
         SET titulo = $1,
             analisis_orfeo = $2::jsonb
         WHERE id = $3`,
        [tituloFinal, siguienteAnalisis, targetPoemId]
      );
    }

    const omitirVersiones = admin && (Boolean(modoDirecto) || Boolean(sinVersiones) || esPoemaAjeno);

    let savedVersion = null;
    if (omitirVersiones) {
      await reemplazarEstructuraPoema(client, targetPoemId, textoFinal);
    } else {
      const versionInsert = await client.query(
        `INSERT INTO public.versiones_poema (poema_id, titulo, contenido)
         VALUES ($1, $2, $3)
         RETURNING id, poema_id, titulo, contenido, fecha_version`,
        [targetPoemId, tituloFinal, textoFinal]
      );
      savedVersion = versionInsert.rows[0];
    }

    const versionesRes = omitirVersiones
      ? { rows: [] }
      : await client.query(
          `SELECT id, poema_id, titulo, contenido, fecha_version
           FROM public.versiones_poema
           WHERE poema_id = $1
           ORDER BY id DESC`,
          [targetPoemId]
        );

    await client.query('COMMIT');

    return res.status(200).json({
      poemId: targetPoemId,
      autorId,
      userId: usuarioRow?.id ?? (hasValidUserId ? numericUserId : null),
      titulo: tituloFinal,
      estado: estadoActual,
      sinVersiones: omitirVersiones,
      savedVersion,
      versions: versionesRes.rows,
      commits: versionesRes.rows,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('🔥 Error en POST /poema/guardar-version:', error);
    return res.status(500).json({
      error: 'Error al guardar la versión del poema',
      detalle: error.message,
    });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /:poemId/versiones ---
router.get('/:poemId/versiones', async (req, res) => {
  const poemId = Number(req.params.poemId);
  const numericUserId = Number(req.query.userId);
  const email = req.query.email;

  if (!poemId || (!numericUserId && !email)) {
    return res.status(400).json({ error: 'poemId y userId o email son obligatorios' });
  }

  let client;
  try {
    client = await pool.connect();
  } catch (connErr) {
    console.error('❌ Error crítico al conectar con PostgreSQL:', connErr.message);
    return res.status(500).json({ error: 'Error de conexión con la base de datos', detalle: connErr.message });
  }

  try {
    const poemRes = await client.query(
      `SELECT p.id, p.titulo, p.autor_id, a.usuario_id
       FROM public.poemas p
       LEFT JOIN public.autores a ON p.autor_id = a.id
       WHERE p.id = $1`,
      [poemId]
    );

    if (poemRes.rowCount === 0) {
      return res.status(404).json({ error: 'Poema no encontrado' });
    }

    const admin = await esAdmin(client, { userId: numericUserId, email });
    if (!admin && poemRes.rows[0].usuario_id && poemRes.rows[0].usuario_id !== numericUserId) {
      return res.status(403).json({ error: 'Sin permiso sobre este poema' });
    }

    const versionesRes = await client.query(
      `SELECT id, poema_id, titulo, contenido, fecha_version
       FROM public.versiones_poema
       WHERE poema_id = $1
       ORDER BY id DESC`,
      [poemId]
    );

    return res.status(200).json({
      poem: poemRes.rows[0],
      versions: versionesRes.rows,
    });
  } catch (error) {
    console.error('🔥 Error en GET /:poemId/versiones:', error.message);
    return res.status(500).json({ error: 'Error al obtener versiones', detalle: error.message });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /:poemId/publicar-directo ---
router.post('/:poemId/publicar-directo', async (req, res) => {
  const poemId = Number(req.params.poemId);
  const numericUserId = Number(req.body?.userId);
  const email = req.body?.email;
  const titulo = typeof req.body?.titulo === 'string' ? req.body.titulo.trim() : null;
  const textoPlano = String(req.body?.contenido ?? req.body?.plainText ?? '').replace(/\r\n/g, '\n');
  const editorStateJSON = req.body?.editorStateJSON ?? null;

  if (!Number.isInteger(poemId) || poemId <= 0) {
    return res.status(400).json({ error: 'poemId inválido' });
  }
  if (!numericUserId && !email) {
    return res.status(400).json({ error: 'userId o email son obligatorios' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    const poemRes = await client.query(
      `SELECT p.id, p.titulo, p.autor_id, p.analisis_orfeo, a.usuario_id
       FROM public.poemas p
       LEFT JOIN public.autores a ON p.autor_id = a.id
       WHERE p.id = $1`,
      [poemId]
    );

    if (poemRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Poema no encontrado' });
    }

    const poemRow = poemRes.rows[0];
    const admin = await esAdmin(client, { userId: numericUserId, email });
    const esPropietario = poemRow.usuario_id && Number(poemRow.usuario_id) === numericUserId;

    if (!admin && !esPropietario) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Sin permiso sobre este poema' });
    }

    await reemplazarEstructuraPoema(client, poemId, textoPlano);

    const analisisActual =
      poemRow.analisis_orfeo && typeof poemRow.analisis_orfeo === 'object'
        ? poemRow.analisis_orfeo
        : {};
    const siguienteAnalisis = editorStateJSON
      ? JSON.stringify({ ...analisisActual, lexical_state: editorStateJSON })
      : JSON.stringify(analisisActual);

    const tituloFinal = titulo || poemRow.titulo;

    await client.query(
      `UPDATE public.poemas
       SET titulo = $1,
           estado = 'publicado',
           analisis_orfeo = $2::jsonb
       WHERE id = $3`,
      [tituloFinal, siguienteAnalisis, poemId]
    );

    await client.query('COMMIT');

    return res.status(200).json({
      message: 'Poema actualizado y publicado directamente',
      poemId,
      titulo: tituloFinal,
      estado: 'publicado',
      sinVersiones: true,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('🔥 Error en POST /:poemId/publicar-directo:', error);
    return res.status(500).json({
      error: 'Error al publicar el poema directamente',
      detalle: error.message,
    });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA /:poemId/publicar ---
router.post('/:poemId/publicar', async (req, res) => {
  const poemId = Number(req.params.poemId);
  const numericUserId = Number(req.body.userId);
  const email = req.body.email;
  const requestedVersionId = req.body.versionId ? Number(req.body.versionId) : null;

  if (!poemId || (!numericUserId && !email)) {
    return res.status(400).json({ error: 'poemId y userId o email son obligatorios' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    const poemRes = await client.query(
      `SELECT p.id, p.titulo, p.autor_id, a.usuario_id
       FROM public.poemas p
       LEFT JOIN public.autores a ON p.autor_id = a.id
       WHERE p.id = $1`,
      [poemId]
    );

    if (poemRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Poema no encontrado' });
    }

    const admin = await esAdmin(client, { userId: numericUserId, email });
    if (!admin && poemRes.rows[0].usuario_id && poemRes.rows[0].usuario_id !== numericUserId) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Sin permiso sobre este poema' });
    }

    const versionRes = requestedVersionId
      ? await client.query(
          `SELECT id, poema_id, titulo, contenido, fecha_version
           FROM public.versiones_poema
           WHERE id = $1 AND poema_id = $2`,
          [requestedVersionId, poemId]
        )
      : await client.query(
          `SELECT id, poema_id, titulo, contenido, fecha_version
           FROM public.versiones_poema
           WHERE poema_id = $1
           ORDER BY id DESC
           LIMIT 1`,
          [poemId]
        );

    if (versionRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Versión no encontrada para este poema' });
    }

    const version = versionRes.rows[0];
    await reemplazarEstructuraPoema(client, poemId, version.contenido || '');

    await client.query(
      `UPDATE public.poemas
       SET estado = 'publicado',
           version_publicada_id = $1,
           titulo = COALESCE($2, titulo)
       WHERE id = $3`,
      [version.id, version.titulo || null, poemId]
    );

    await client.query('COMMIT');

    return res.status(200).json({
      message: 'Poema publicado con éxito',
      poemId,
      versionId: version.id,
      estado: 'publicado',
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('🔥 Error en POST /:poemId/publicar:', error);
    return res.status(500).json({
      error: 'Error al publicar el poema',
      detalle: error.message,
    });
  } finally {
    if (client) client.release();
  }
});

module.exports = router;