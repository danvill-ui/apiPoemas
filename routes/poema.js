const express = require('express');
const router = express.Router();
const crypto = require('node:crypto');
const pool = require('../db/connection');
const { obtenerVersoAleatorio } = require('../services/versoService');
const { PoemaScoreService } = require('../services/poemaScoreService');

const poemaScoreService = new PoemaScoreService();

function buildLikesLateralJoin(userParamPlaceholder = null) {
  const likedExpr = userParamPlaceholder
    ? `CASE
         WHEN ${userParamPlaceholder}::int IS NULL THEN false
         ELSE BOOL_OR(pl.usuario_id = ${userParamPlaceholder}::int)
       END`
    : 'false';

  return `
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*)::int AS total_likes,
        ${likedExpr} AS liked_by_user
      FROM public.poema_likes pl
      WHERE pl.poema_id = p.id
    ) lk ON true
  `;
}

function computeTextHash(texto) {
  const norm = String(texto ?? '')
    .normalize('NFC')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 16);
}

function toIntScore(value, { min = 0, max = 100 } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, Math.round(num)));
}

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

const MAX_TEMAS_CLAVE = 11;
const HITOS_VITALES = [
  'nacimiento',
  'matrimonio',
  'duelo',
  'muerte',
  'amor',
  'amistad',
  'guerra',
  'naturaleza',
  'viaje',
  'religión',
];

function normalizeHitoVital(value) {
  if (value === null || value === undefined) return '';
  const clean = String(value).trim().toLowerCase();
  if (!clean) return '';
  const normalized = clean === 'religion' ? 'religión' : clean;
  return HITOS_VITALES.includes(normalized) ? normalized : '';
}

function normalizeRawTemasList(input) {
  let rawList = [];
  if (Array.isArray(input)) {
    rawList = input;
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        rawList = Array.isArray(parsed) ? parsed : trimmed.split(',');
      } catch (_) {
        rawList = trimmed.split(',');
      }
    } else {
      rawList = trimmed.split(',');
    }
  }

  return Array.from(
    new Set(
      rawList
        .map((t) => (typeof t === 'string' ? t : t?.nombre ?? t?.tema ?? t?.tag ?? ''))
        .map((t) => String(t).trim().toLowerCase())
        .filter(Boolean)
    )
  );
}

function splitTemasClave(input) {
  const cleanList = normalizeRawTemasList(input);
  const firstAsHito = normalizeHitoVital(cleanList[0]);

  if (firstAsHito) {
    return { hitoVital: firstAsHito, tags: cleanList.slice(1, MAX_TEMAS_CLAVE) };
  }
  return { hitoVital: '', tags: cleanList.slice(0, MAX_TEMAS_CLAVE - 1) };
}

function composeTemasClave(hitoVital, tags = []) {
  const hito = normalizeHitoVital(hitoVital);
  const rest = normalizeRawTemasList(tags)
    .filter((t) => t !== hito)
    .slice(0, MAX_TEMAS_CLAVE - (hito ? 1 : 0));

  return hito ? [hito, ...rest] : rest;
}

function resolveTemasClaveForSave({
  hito_vital,
  hitoVital,
  temas,
  temas_clave,
  existingTemasClave = null,
}) {
  const explicitHitoRaw = hito_vital !== undefined ? hito_vital : hitoVital;
  const rawList = temas_clave !== undefined ? temas_clave : temas;

  if (explicitHitoRaw === undefined && rawList === undefined) return null;

  const existingSplit = splitTemasClave(existingTemasClave ?? []);

  if (explicitHitoRaw === undefined) {
    const incomingSplit = splitTemasClave(rawList);
    const hito = incomingSplit.hitoVital || existingSplit.hitoVital;
    return composeTemasClave(hito, incomingSplit.tags);
  }

  const clearHito =
    explicitHitoRaw === null || explicitHitoRaw === '' || explicitHitoRaw === false;
  const hito = clearHito ? '' : normalizeHitoVital(explicitHitoRaw);
  const incomingSplit = rawList !== undefined ? splitTemasClave(rawList) : null;
  const tagsBase = incomingSplit ? incomingSplit.tags : existingSplit.tags;

  return composeTemasClave(hito, tagsBase);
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

// --- RUTAS ESTÁTICAS / CON NOMBRE (antes de /:id) ---

router.get('/search', async (req, res) => {
  const queryTerm = req.query.q || '';
  const temasParam = req.query.temas || '';
  const temasFiltro = temasParam ? temasParam.split(',').filter(Boolean) : [];

  const parsedUserId = req.query.userId ? Number.parseInt(req.query.userId, 10) : null;
  const userId = Number.isInteger(parsedUserId) && parsedUserId > 0 ? parsedUserId : null;

  const limit = parseInt(req.query.limit, 10) || 20;
  const offset = parseInt(req.query.offset, 10) || 0;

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

    const userParamIndex = paramIndex;
    params.push(userId);
    paramIndex++;

    const limitParamIndex = paramIndex;
    const offsetParamIndex = paramIndex + 1;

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
        p.katarsis,
        COALESCE(lk.total_likes, 0)::int AS total_likes,
        COALESCE(lk.liked_by_user, false) AS liked_by_user,
        COALESCE(cm.total_comentarios, 0)::int AS total_comentarios
      FROM public.poemas p
      LEFT JOIN public.autores a ON p.autor_id = a.id
      ${buildLikesLateralJoin(`$${userParamIndex}`)}
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS total_comentarios
        FROM public.poema_comentarios pc
        WHERE pc.poema_id = p.id
          AND pc.estado = 'visible'
      ) cm ON true
      ${whereClause}
      ORDER BY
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
        (
          (
            (COALESCE(p.eco, 0) + COALESCE(p.transgresion, 0) + COALESCE(p.katarsis, 0))
            / NULLIF(
                (CASE WHEN p.eco IS NOT NULL THEN 1 ELSE 0 END) +
                (CASE WHEN p.transgresion IS NOT NULL THEN 1 ELSE 0 END) +
                (CASE WHEN p.katarsis IS NOT NULL THEN 1 ELSE 0 END),
                0
              )
          )
          + CASE WHEN a.usuario_id IS NOT NULL THEN 15 ELSE 0 END
          + LEAST(LN(1 + COALESCE(lk.total_likes, 0)::numeric) * 6, 20)
          + LEAST(LN(1 + COALESCE(cm.total_comentarios, 0)::numeric) * 5, 15)
        ) DESC NULLS LAST,
        COALESCE(lk.total_likes, 0) DESC,
        COALESCE(cm.total_comentarios, 0) DESC,
        a.fecha_fallecimiento ASC NULLS LAST,
        p.id ASC
      LIMIT $${limitParamIndex} OFFSET $${offsetParamIndex};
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
router.post('/:id/like', async (req, res) => {
  const poemaId = Number.parseInt(req.params.id, 10);
  const usuarioId = Number.parseInt(req.body?.userId, 10);

  if (!Number.isInteger(poemaId) || poemaId <= 0) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }
  if (!Number.isInteger(usuarioId) || usuarioId <= 0) {
    return res.status(400).json({ error: 'userId inválido' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    // Comprobar que el poema existe
    const poemaRes = await client.query(
      'SELECT id FROM public.poemas WHERE id = $1',
      [poemaId]
    );
    if (poemaRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Poema no encontrado' });
    }

    // Intentar quitar el like si ya existía
    const delRes = await client.query(
      `DELETE FROM public.poema_likes
       WHERE usuario_id = $1 AND poema_id = $2
       RETURNING poema_id`,
      [usuarioId, poemaId]
    );

    let liked = false;
    if (delRes.rowCount === 0) {
      await client.query(
        `INSERT INTO public.poema_likes (usuario_id, poema_id)
         VALUES ($1, $2)
         ON CONFLICT (usuario_id, poema_id) DO NOTHING`,
        [usuarioId, poemaId]
      );
      liked = true;
    }

    const countRes = await client.query(
      'SELECT COUNT(*)::int AS total_likes FROM public.poema_likes WHERE poema_id = $1',
      [poemaId]
    );

    await client.query('COMMIT');

    return res.json({
      poema_id: poemaId,
      liked,
      total_likes: countRes.rows[0].total_likes,
    });
  } catch (err) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {}
    }
    console.error('Error al alternar like:', err.message);
    return res.status(500).json({ error: 'Error al actualizar me gusta' });
  } finally {
    if (client) client.release();
  }
});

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

// --- SUBRUTAS DE /:id (antes de GET /:id) ---

router.get('/:id/info', async (req, res) => {
  const poemaId = parseInt(req.params.id, 10);
  if (Number.isNaN(poemaId)) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }

  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `SELECT
         p.titulo AS titulo_poema,
         a.nombre AS autor_nombre
       FROM public.poemas p
       LEFT JOIN public.autores a ON p.autor_id = a.id
       WHERE p.id = $1`,
      [poemaId]
    );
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
router.post('/guardar-version', async (req, res) => {
  const body = req.body || {};
  const rawPoemId = body.poemId ?? body.poemaId;
  const hasPoemId =
    rawPoemId !== undefined &&
    rawPoemId !== null &&
    String(rawPoemId).trim() !== '';
  const targetPoemId = hasPoemId ? Number(rawPoemId) : null;

  const numericUserId = body.userId ? Number(body.userId) : null;
  const textoFinal = String(body.contenido ?? body.textoPlano ?? '');
  const omitirVersiones = Boolean(body.omitirVersiones ?? body.sinVersiones);
  const publicar = Boolean(body.publicar);

  if (hasPoemId && (!Number.isInteger(targetPoemId) || targetPoemId <= 0)) {
    return res.status(400).json({ error: 'poemId inválido' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    let poemId = targetPoemId;
    let poemaRow = null;

    if (poemId) {
      const poemRes = await client.query(
        `SELECT p.id, p.titulo, p.autor_id, p.estado, p.version_publicada_id, a.usuario_id
         FROM public.poemas p
         LEFT JOIN public.autores a ON p.autor_id = a.id
         WHERE p.id = $1`,
        [poemId]
      );

      if (poemRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Poema no encontrado' });
      }

      poemaRow = poemRes.rows[0];
      const esAdminUsuario = await esAdmin(client, { userId: numericUserId, email: body.email });
      const esDueno =
        numericUserId && poemaRow.usuario_id && Number(poemaRow.usuario_id) === numericUserId;

      if (!esAdminUsuario && !esDueno) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Sin permiso para editar este poema' });
      }
    } else {
      // Creación de poema nuevo
      if (!numericUserId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'userId requerido para crear un poema' });
      }

      const autorRes = await client.query(
        `SELECT id FROM public.autores WHERE usuario_id = $1 LIMIT 1`,
        [numericUserId]
      );
      const autorId = autorRes.rows[0]?.id ?? null;

      const tituloNuevo =
        typeof body.titulo === 'string' && body.titulo.trim()
          ? body.titulo.trim()
          : 'Poema sin título';

      const temasArray = Array.isArray(body.temas_clave)
        ? body.temas_clave
        : Array.isArray(body.temas)
          ? body.temas
          : Array.isArray(body.temasClave)
            ? body.temasClave
            : [];

      const insertPoem = await client.query(
        `INSERT INTO public.poemas (titulo, autor_id, estado, temas_clave)
         VALUES ($1, $2, $3, $4::jsonb)
         RETURNING id, titulo, autor_id, estado, version_publicada_id`,
        [
          tituloNuevo,
          autorId,
          publicar ? 'publicado' : 'borrador',
          JSON.stringify(temasArray),
        ]
      );

      poemaRow = insertPoem.rows[0];
      poemId = poemaRow.id;
    }

    const tituloFinal =
      typeof body.titulo === 'string' && body.titulo.trim()
        ? body.titulo.trim()
        : poemaRow.titulo;

    const temasPayload =
      body.temas_clave ?? body.temas ?? body.temasClave;

    if (targetPoemId) {
      await client.query(
        `UPDATE public.poemas
         SET titulo = $1,
             temas_clave = COALESCE($2::jsonb, temas_clave)
         WHERE id = $3`,
        [
          tituloFinal,
          Array.isArray(temasPayload) ? JSON.stringify(temasPayload) : null,
          poemId,
        ]
      );
    }

    let savedVersion = null;
    let estadoActual = poemaRow.estado;

    if (omitirVersiones) {
      await reemplazarEstructuraPoema(client, poemId, textoFinal);
      if (publicar) {
        await client.query(
          `UPDATE public.poemas SET estado = 'publicado' WHERE id = $1`,
          [poemId]
        );
        estadoActual = 'publicado';
      }
    } else {
      const versionInsert = await client.query(
        `INSERT INTO public.versiones_poema (poema_id, contenido)
         VALUES ($1, $2)
         RETURNING *`,
        [poemId, textoFinal]
      );
      savedVersion = versionInsert.rows[0];

      if (savedVersion?.id) {
        if (publicar) {
          await client.query(
            `UPDATE public.poemas
             SET estado = 'publicado',
                 version_publicada_id = $1
             WHERE id = $2`,
            [savedVersion.id, poemId]
          );
          estadoActual = 'publicado';
        } else {
          await client.query(
            `UPDATE public.poemas
             SET version_publicada_id = COALESCE(version_publicada_id, $1)
             WHERE id = $2`,
            [savedVersion.id, poemId]
          );
        }
      }
    }

    const versionsRes = await client.query(
      `SELECT * FROM public.versiones_poema WHERE poema_id = $1 ORDER BY id DESC`,
      [poemId]
    );

    await client.query('COMMIT');

    return res.status(targetPoemId ? 200 : 201).json({
      ok: true,
      poemId,
      titulo: tituloFinal,
      estado: estadoActual,
      omitirVersiones,
      version: savedVersion,
      versions: versionsRes.rows,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('🔥 Error en POST /poema/guardar-version:', error);
    return res.status(500).json({
      error: 'Error al guardar la versión del poema',
      code: error.code,
      detalle: error.message,
    });
  } finally {
    if (client) client.release();
  }
});

router.get('/:id/versiones', async (req, res) => {
  const poemaId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(poemaId) || poemaId <= 0) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }

  const userId = req.query.userId ? Number.parseInt(req.query.userId, 10) : null;
  const email = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';

  let client;
  try {
    client = await pool.connect();

    const poemaRes = await client.query(
      `SELECT id, titulo, autor_id, estado, version_publicada_id
       FROM public.poemas
       WHERE id = $1`,
      [poemaId]
    );
    if (poemaRes.rowCount === 0) {
      return res.status(404).json({ error: 'Poema no encontrado' });
    }

    const poema = poemaRes.rows[0];

    if (userId || email) {
      const admin = await esAdmin(client, { userId, email });
      let esAutor = false;

      if (userId && Number.isInteger(userId) && userId > 0) {
        const autorRes = await client.query(
          `SELECT a.id
           FROM public.autores a
           LEFT JOIN public.usuarios u ON u.id = a.usuario_id
           WHERE a.id = $1 OR a.usuario_id = $1`,
          [userId]
        );
        esAutor = autorRes.rows.some((r) => r.id === poema.autor_id);
      }

      if (!esAutor && email) {
        const autorEmailRes = await client.query(
          `SELECT a.id
           FROM public.autores a
           JOIN public.usuarios u ON u.id = a.usuario_id
           WHERE LOWER(TRIM(u.email)) = $1`,
          [email]
        );
        esAutor = autorEmailRes.rows.some((r) => r.id === poema.autor_id);
      }

      if (!admin && !esAutor && poema.estado !== 'publicado') {
        return res.status(403).json({ error: 'No tienes permiso para ver las versiones de este poema' });
      }
    }

    const versionesRes = await client.query(
      `SELECT *
       FROM public.versiones_poema
       WHERE poema_id = $1
       ORDER BY id DESC`,
      [poemaId]
    );

    res.set('Cache-Control', 'no-store');
    return res.json({
      poema_id: poema.id,
      titulo: poema.titulo,
      estado: poema.estado,
      version_publicada_id: poema.version_publicada_id,
      versiones: versionesRes.rows,
    });
  } catch (err) {
    console.error('🔥 Error al obtener versiones del poema:', {
      message: err.message,
      code: err.code,
      detail: err.detail,
    });
    return res.status(500).json({ error: 'Error interno', detalle: err.message });
  } finally {
    if (client) client.release();
  }
});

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

router.get('/:id/score', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const latest = req.query.mode === 'latest' || req.query.latest === '1';
    const data = await poemaScoreService.scoreById(pool, req.params.id, {
      save: false,
      latest,
    });

    const [clipMin, clipMax] = Array.isArray(data?.clip_range)
      ? data.clip_range
      : [0, 100];
    const toInt = (v) => Math.min(clipMax, Math.max(clipMin, Math.round(Number(v) || 0)));

    const eco = toInt(data?.eco ?? data?.scores?.eco);
    const transgresion = toInt(data?.transgresion ?? data?.scores?.transgresion);
    const katarsis = toInt(data?.katarsis ?? data?.scores?.katarsis);

    return res.json({
      ...data,
      eco,
      transgresion,
      katarsis,
      scores: { eco, transgresion, katarsis },
      raw_scores: data?.raw_scores ?? data?.scores ?? null,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    return next(err);
  }
});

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
    const textHash = computeTextHash(data?.texto);

    console.log('[score-and-save]', {
      id: poemId,
      dryRun,
      check,
      origin: req.headers.origin || null,
      referer: req.headers.referer || null,
      version_id: data?.version_id ?? null,
      text_hash: textHash,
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
        text_hash: textHash,
        _check: {
          ...(checkRes.rows[0] ?? null),
          origin: req.headers.origin || null,
          referer: req.headers.referer || null,
        },
      });
    }

    res.set('Cache-Control', 'no-store');
    return res.json({
      ...data,
      text_hash: textHash,
    });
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

router.post('/:id/puntuacion-manual', async (req, res) => {
  const poemaId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(poemaId) || poemaId <= 0) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }

  const {
    userId = null,
    email = null,
    versionId = null,
    eco,
    transgresion,
    katarsis,
    comentario = null,
    textHash = null,
  } = req.body || {};

  const ecoVal = Number(eco);
  const transVal = Number(transgresion);
  const katVal = Number(katarsis);
  if (![ecoVal, transVal, katVal].every((n) => Number.isInteger(n) && n >= 0 && n <= 100)) {
    return res.status(400).json({
      error: 'eco, transgresion y katarsis deben ser enteros entre 0 y 100',
    });
  }

  const numericUserId = Number(userId);
  const hasValidUserId = Number.isInteger(numericUserId) && numericUserId > 0;
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!hasValidUserId && !normalizedEmail) {
    return res.status(400).json({ error: 'userId o email válido es obligatorio' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    let usuario = null;
    if (hasValidUserId) {
      const u = await client.query(
        'SELECT id, rol, email FROM public.usuarios WHERE id = $1',
        [numericUserId]
      );
      if (u.rowCount > 0) usuario = u.rows[0];
    }
    if (!usuario && normalizedEmail) {
      const u = await client.query(
        'SELECT id, rol, email FROM public.usuarios WHERE LOWER(TRIM(email)) = $1',
        [normalizedEmail]
      );
      if (u.rowCount > 0) usuario = u.rows[0];
    }
    if (!usuario) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Usuario no encontrado' });
    }

    const poemaRes = await client.query(
      `SELECT id, autor_id, version_publicada_id, eco, transgresion, katarsis, id_agente
       FROM public.poemas
       WHERE id = $1
       FOR UPDATE`,
      [poemaId]
    );
    if (poemaRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Poema no encontrado' });
    }
    const poema = poemaRes.rows[0];

    const admin = await esAdmin(client, { userId: usuario.id, email: usuario.email });
    let esAutor = false;
    if (!admin) {
      const autorRes = await client.query(
        'SELECT id FROM public.autores WHERE usuario_id = $1',
        [usuario.id]
      );
      esAutor = autorRes.rows.some((r) => r.id === poema.autor_id);
    }

    if (!admin && !esAutor) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'No tienes permiso para puntuar este poema' });
    }

    const rolOrigen = admin ? 'admin' : 'autor';
    const requestedVersionId =
      versionId !== null && versionId !== undefined && versionId !== ''
        ? Number.parseInt(versionId, 10)
        : null;
    const targetVersionId =
      Number.isInteger(requestedVersionId) && requestedVersionId > 0
        ? requestedVersionId
        : poema.version_publicada_id;

    let resolvedHash = typeof textHash === 'string' && textHash.trim() ? textHash.trim() : null;
    if (!resolvedHash && targetVersionId) {
      const verRes = await client.query(
        'SELECT contenido FROM public.versiones_poema WHERE id = $1 AND poema_id = $2',
        [targetVersionId, poemaId]
      );
      if (verRes.rowCount > 0) {
        resolvedHash = computeTextHash(verRes.rows[0].contenido);
      }
    }


    const fbRes = await client.query(
      `INSERT INTO public.poema_puntuaciones_feedback (
         poema_id, version_poema_id, usuario_id, rol_origen,
         eco, transgresion, katarsis,
         eco_anterior, transgresion_anterior, katarsis_anterior, agente_anterior,
         text_hash, comentario, estado_revision
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'aplicado')
       RETURNING id, rol_origen, estado_revision, creado_en`,
      [
        poemaId,
        targetVersionId || null,
        usuario.id,
        rolOrigen,
        ecoVal,
        transVal,
        katVal,
        poema.eco,
        poema.transgresion,
        poema.katarsis,
        poema.id_agente,
        resolvedHash,
        comentario ? String(comentario).trim() : null,
      ]
    );

    const updRes = await client.query(
      `UPDATE public.poemas
       SET eco = $1,
           transgresion = $2,
           katarsis = $3,
           puntuacion_origen = $4,
           puntuacion_actualizada_en = now()
       WHERE id = $5
       RETURNING id, eco, transgresion, katarsis, id_agente, puntuacion_origen, puntuacion_actualizada_en`,
      [ecoVal, transVal, katVal, rolOrigen, poemaId]
    );

    await client.query('COMMIT');
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({
      ok: true,
      feedback: fbRes.rows[0],
      poema: updRes.rows[0],
    });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    console.error('🔥 Error en /puntuacion-manual:', {
      message: err.message,
      code: err.code,
      detail: err.detail,
    });
    return res.status(500).json({
      error: 'Error al guardar la puntuación manual',
      detalle: err.message,
    });
  } finally {
    if (client) client.release();
  }
});


router.get('/:id/puntuaciones-historial', async (req, res) => {
  const poemaId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(poemaId) || poemaId <= 0) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }

  let client;
  try {
    client = await pool.connect();
    const poemaRes = await client.query(
      `SELECT id, eco, transgresion, katarsis, id_agente, puntuacion_origen, puntuacion_actualizada_en
       FROM public.poemas
       WHERE id = $1`,
      [poemaId]
    );
    if (poemaRes.rowCount === 0) {
      return res.status(404).json({ error: 'Poema no encontrado' });
    }

    const histRes = await client.query(
      `SELECT f.id, f.version_poema_id, f.usuario_id, u.nombre AS usuario_nombre,
              f.rol_origen, f.eco, f.transgresion, f.katarsis,
              f.eco_anterior, f.transgresion_anterior, f.katarsis_anterior,
              f.agente_anterior, f.text_hash, f.comentario, f.estado_revision, f.creado_en
       FROM public.poema_puntuaciones_feedback f
       LEFT JOIN public.usuarios u ON u.id = f.usuario_id
       WHERE f.poema_id = $1
       ORDER BY f.creado_en DESC, f.id DESC
       LIMIT 50`,
      [poemaId]
    );

    res.set('Cache-Control', 'no-store');
    return res.json({
      poema: poemaRes.rows[0],
      historial: histRes.rows,
    });
  } catch (err) {
    console.error('🔥 Error al obtener historial de puntuaciones:', err.message);
    return res.status(500).json({ error: 'Error interno', detalle: err.message });
  } finally {
    if (client) client.release();
  }
});

const PG_INT_MAX = 2147483647;

function parsePgIntId(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0 || num > PG_INT_MAX) return null;
  return num;
}

router.post('/:id/publicar', async (req, res) => {
  const poemaId = parsePgIntId(req.params.id);
  if (!poemaId) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }

  const {
    userId = null,
    email = null,
    versionId = null,
    hito_vital,
    hitoVital,
    temas,
    temas_clave,
  } = req.body || {};

  const numericUserId = parsePgIntId(userId);
  const hasValidUserId = Boolean(numericUserId);
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

  if (!hasValidUserId && !normalizedEmail) {
    return res.status(400).json({ error: 'userId o email válido es obligatorio' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    const poemaRes = await client.query(
      `SELECT id, titulo, autor_id, estado, version_publicada_id, temas_clave
       FROM public.poemas
       WHERE id = $1
       FOR UPDATE`,
      [poemaId]
    );
    if (poemaRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Poema no encontrado' });
    }

    const poema = poemaRes.rows[0];

    let usuarioRow = null;
    if (hasValidUserId) {
      const userRes = await client.query(
        'SELECT id, nombre, email, rol FROM public.usuarios WHERE id = $1',
        [numericUserId]
      );
      if (userRes.rowCount > 0) usuarioRow = userRes.rows[0];
    }
    if (!usuarioRow && normalizedEmail) {
      const byEmailRes = await client.query(
        'SELECT id, nombre, email, rol FROM public.usuarios WHERE LOWER(TRIM(email)) = $1',
        [normalizedEmail]
      );
      if (byEmailRes.rowCount > 0) usuarioRow = byEmailRes.rows[0];
    }

    const admin = await esAdmin(client, {
      userId: usuarioRow?.id ?? numericUserId,
      email: usuarioRow?.email ?? normalizedEmail,
    });

    let esAutor = false;
    if (!admin) {
      const autorRes = await client.query(
        `SELECT a.id
         FROM public.autores a
         LEFT JOIN public.usuarios u ON u.id = a.usuario_id
         WHERE ($1::int IS NOT NULL AND (a.usuario_id = $1 OR a.id = $1))
            OR ($2::text <> '' AND LOWER(TRIM(u.email)) = $2)`,
        [usuarioRow?.id ?? numericUserId, usuarioRow?.email ?? normalizedEmail]
      );
      esAutor = autorRes.rows.some((r) => r.id === poema.autor_id);
    }

    if (!admin && !esAutor) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'No tienes permiso para publicar este poema' });
    }

    const targetVersionId = parsePgIntId(versionId) ?? poema.version_publicada_id ?? null;

    let versionPublicada = null;
    if (targetVersionId) {
      const verRes = await client.query(
        `SELECT *
         FROM public.versiones_poema
         WHERE id = $1 AND poema_id = $2`,
        [targetVersionId, poemaId]
      );
      if (verRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Versión no encontrada para este poema' });
      }
      versionPublicada = verRes.rows[0];
    }

    const resolvedTemas = resolveTemasClaveForSave({
      hito_vital,
      hitoVital,
      temas,
      temas_clave,
      existingTemasClave: poema.temas_clave,
    });
    const currentSplit = splitTemasClave(poema.temas_clave);
    const temasFinales =
      resolvedTemas ?? composeTemasClave(currentSplit.hitoVital, currentSplit.tags);

    const updRes = await client.query(
      `UPDATE public.poemas
       SET estado = 'publicado',
           version_publicada_id = COALESCE($1, version_publicada_id),
           temas_clave = $2::jsonb
       WHERE id = $3
       RETURNING id, titulo, estado, version_publicada_id, temas_clave`,
      [versionPublicada?.id ?? null, JSON.stringify(temasFinales), poemaId]
    );

    if (versionPublicada?.contenido) {
      await client.query('SAVEPOINT sp_estructura_pub');
      try {
        await reemplazarEstructuraPoema(client, poemaId, versionPublicada.contenido);
        await client.query('RELEASE SAVEPOINT sp_estructura_pub');
      } catch (structErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_estructura_pub');
        console.warn('⚠️ Aviso al sincronizar estructura al publicar:', structErr.message);
      }
    }

    await client.query('COMMIT');

    const { hitoVital: respHito } = splitTemasClave(updRes.rows[0].temas_clave);

    res.set('Cache-Control', 'no-store');
    return res.status(200).json({
      ok: true,
      poemId: updRes.rows[0].id,
      titulo: updRes.rows[0].titulo,
      estado: updRes.rows[0].estado,
      version_publicada_id: updRes.rows[0].version_publicada_id,
      versionPublicada,
      hito_vital: respHito || null,
      temas_clave: updRes.rows[0].temas_clave,
    });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    console.error('🔥 Error en /:id/publicar:', err.message);
    return res.status(500).json({
      error: 'Error al publicar el poema',
      detalle: err.message,
    });
  } finally {
    if (client) client.release();
  }
});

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

router.get('/:id/relacionados', async (req, res) => {
  const poemaId = Number.parseInt(req.params.id, 10);
  if (Number.isNaN(poemaId)) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }

  const parsedLimit = Number.parseInt(req.query.limit, 10);
  const parsedDistance = Number.parseFloat(req.query.distance);

  const limit = Number.isNaN(parsedLimit) ? 12 : Math.min(Math.max(parsedLimit, 1), 100);
  const distance = Number.isNaN(parsedDistance) ? 25 : Math.max(parsedDistance, 0);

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
      'SELECT autor_id, eco, transgresion, katarsis, temas_clave FROM public.poemas WHERE id = $1',
      [poemaId]
    );
    if (actualRes.rows.length === 0) {
      return res.status(404).json({ error: 'Poema no encontrado' });
    }

    const {
      autor_id: autorActualId,
      eco,
      transgresion,
      katarsis,
      temas_clave: temasActualesRaw,
    } = actualRes.rows[0];

    const temasActuales = Array.isArray(temasActualesRaw)
      ? temasActualesRaw.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
      : [];

    const query = `
      WITH temas_actuales AS (
        SELECT DISTINCT LOWER(BTRIM(val)) AS tema
        FROM jsonb_array_elements_text($7::jsonb) AS val
        WHERE BTRIM(val) <> ''
      ),
      stats_comentarios AS (
        SELECT poema_id, COUNT(*)::int AS num_comentarios
        FROM public.poema_comentarios
        GROUP BY poema_id
      ),
      stats_likes AS (
        SELECT poema_id, COUNT(*)::int AS num_likes
        FROM public.poema_likes
        GROUP BY poema_id
      ),
      poemas_con_distancia AS (
        SELECT
          p.id AS poema_id,
          p.titulo AS titulo_poema,
          a.nombre AS autor_nombre,
          a.imagen_url AS autor_imagen,
          '/poema/' || p.id AS enlace_poema,
          p.eco,
          p.transgresion,
          p.katarsis,
          COALESCE(sc.num_comentarios, 0)::int AS num_comentarios,
          COALESCE(sl.num_likes, 0)::int AS num_likes,
          COALESCE(p.temas_clave, '[]'::jsonb) AS temas_clave,
          CASE
            WHEN jsonb_typeof(COALESCE(p.temas_clave, '[]'::jsonb)) = 'array'
             AND jsonb_array_length(COALESCE(p.temas_clave, '[]'::jsonb)) > 0
            THEN p.temas_clave->>0
            ELSE NULL
          END AS hito_vital,
          COALESCE(
            (
              SELECT jsonb_agg(elem)
              FROM (
                SELECT elem
                FROM jsonb_array_elements_text(COALESCE(p.temas_clave, '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
                WHERE ord > 1
              ) sub
            ),
            '[]'::jsonb
          ) AS categorias,
          (
            SELECT COUNT(*)::int
            FROM jsonb_array_elements_text(COALESCE(p.temas_clave, '[]'::jsonb)) AS t
            WHERE LOWER(BTRIM(t)) IN (SELECT tema FROM temas_actuales)
          ) AS coincidencias_temas,
          (
            ABS(COALESCE(p.eco, 0) - COALESCE($2, 0)) +
            ABS(COALESCE(p.transgresion, 0) - COALESCE($3, 0)) +
            ABS(COALESCE(p.katarsis, 0) - COALESCE($4, 0))
          ) AS distancia_emocional,
          CASE
            WHEN $8::int IS NOT NULL AND p.autor_id = $8::int THEN 1
            ELSE 0
          END AS mismo_autor
        FROM public.poemas p
        LEFT JOIN public.autores a ON p.autor_id = a.id
        LEFT JOIN stats_comentarios sc ON sc.poema_id = p.id
        LEFT JOIN stats_likes sl ON sl.poema_id = p.id
        WHERE p.id != $1
      )
      SELECT
        *,
        (distancia_emocional <= $5) AS dentro_umbral
      FROM poemas_con_distancia
      ORDER BY
        num_comentarios DESC,
        num_likes DESC,
        dentro_umbral DESC,
        coincidencias_temas DESC,
        mismo_autor DESC,
        distancia_emocional ASC,
        poema_id ASC
      LIMIT $6;
    `;

    const result = await client.query(query, [
      poemaId,
      eco,
      transgresion,
      katarsis,
      distance,
      limit,
      JSON.stringify(temasActuales),
      autorActualId ?? null,
    ]);

    return res.json(result.rows);
  } catch (err) {
    console.error('🔥 Error en relacionados:', err.message);
    return res.status(500).json({ error: 'Error interno', detalle: err.message });
  } finally {
    if (client) client.release();
  }
});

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

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let responsePython;
    try {
      responsePython = await fetch('http://127.0.0.1:8000/predecir-estrofas', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ estrofas: estrofasFormateadas }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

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
function normalizeTagQuery(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

router.get('/tags', async (req, res) => {
  const qRaw = String(req.query.q ?? '').trim();
  const qNorm = normalizeTagQuery(qRaw);
  const tokens = qNorm ? qNorm.split(' ').filter(Boolean) : [];

  const parsedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), 50)
    : 20;

  const includeOrphans = req.query.includeOrphans === '1';

  let client;
  try {
    client = await pool.connect();

    const buildQuery = (useUnaccent) => {
      const fn = useUnaccent ? 'public.unaccent' : '';
      const normSql = (expr) =>
        useUnaccent
          ? `LOWER(${fn}(BTRIM(${expr})))`
          : `LOWER(TRANSLATE(BTRIM(${expr}), 'áéíóúüñÁÉÍÓÚÜÑ', 'aeiouunaeiouun'))`;

      const orphanCte = includeOrphans
        ? `
          UNION ALL
          SELECT NULL::int AS poema_id, LOWER(BTRIM(t.nombre)) AS tag
          FROM public.temas t
        `
        : '';

      return `
        WITH jsonb_tags AS (
          SELECT
            p.id AS poema_id,
            LOWER(BTRIM(elem)) AS tag
          FROM public.poemas p
          CROSS JOIN LATERAL jsonb_array_elements_text(
            CASE
              WHEN jsonb_typeof(p.temas_clave) = 'array' THEN p.temas_clave
              WHEN jsonb_typeof(p.temas_clave) = 'string'
                   AND LEFT(BTRIM(p.temas_clave #>> '{}'), 1) = '['
                   AND (p.temas_clave #>> '{}') IS NOT NULL
                THEN (p.temas_clave #>> '{}')::jsonb
              ELSE '[]'::jsonb
            END
          ) AS elem
          WHERE p.temas_clave IS NOT NULL
        ),
        rel_tags AS (
          SELECT
            pt.poema_id,
            LOWER(BTRIM(t.nombre)) AS tag
          FROM public.poema_temas pt
          JOIN public.temas t ON t.id = pt.tema_id
        ),
        all_tags AS (
          SELECT poema_id, tag FROM jsonb_tags WHERE tag <> ''
          UNION
          SELECT poema_id, tag FROM rel_tags WHERE tag <> ''
          ${orphanCte}
        ),
        agg AS (
          SELECT
            tag,
            COUNT(DISTINCT poema_id)::int AS poemas_count,
            COALESCE(ARRAY_AGG(DISTINCT poema_id ORDER BY poema_id) FILTER (WHERE poema_id IS NOT NULL), '{}') AS poema_ids
          FROM all_tags
          GROUP BY tag
        ),
        scored AS (
          SELECT
            tag,
            poemas_count,
            poema_ids[1:8] AS poema_ids_muestra,
            ${normSql('tag')} AS tag_norm
          FROM agg
          WHERE tag IS NOT NULL AND tag <> ''
        )
        SELECT
          tag,
          poemas_count,
          poema_ids_muestra,
          (tag_norm = $1) AS exact_match
        FROM scored
        WHERE (
          $1 = ''
          OR (
            tag_norm LIKE '%' || $1 || '%'
            AND (
              CARDINALITY($2::text[]) = 0
              OR NOT EXISTS (
                SELECT 1
                FROM unnest($2::text[]) AS tok
                WHERE tag_norm NOT LIKE '%' || tok || '%'
              )
            )
          )
        )
        ORDER BY
          CASE
            WHEN $1 = '' THEN 2
            WHEN tag_norm = $1 THEN 0
            WHEN tag_norm LIKE $1 || '%' THEN 1
            ELSE 2
          END ASC,
          poemas_count DESC,
          tag ASC
        LIMIT $3;
      `;
    };

    let result;
    try {
      result = await client.query(buildQuery(true), [qNorm, tokens, limit]);
    } catch (unaccentErr) {
      const msg = String(unaccentErr?.message || '');
      if (msg.includes('unaccent')) {
        result = await client.query(buildQuery(false), [qNorm, tokens, limit]);
      } else {
        throw unaccentErr;
      }
    }

    res.set('Cache-Control', 'public, max-age=60');
    return res.json({
      query: qRaw,
      tags: result.rows.map((r) => r.tag),
      items: result.rows,
    });
  } catch (err) {
    console.error('🔥 Error en GET /tags:', err.message);
    return res.status(500).json({
      error: 'Error al buscar tags',
      detalle: err.message,
    });
  } finally {
    if (client) client.release();
  }
});
router.post('/:id/tags', async (req, res) => {
  const poemaId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(poemaId) || poemaId <= 0) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }

  const {
    userId = null,
    email = null,
    tags,
    temas,
    temas_clave,
    mode = 'replace', // 'replace' | 'add' | 'remove'
  } = req.body || {};

  const numericUserId = Number(userId);
  const hasValidUserId = Number.isInteger(numericUserId) && numericUserId > 0;
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

  if (!hasValidUserId && !normalizedEmail) {
    return res.status(400).json({ error: 'userId o email válido es obligatorio' });
  }

  const rawInput =
    tags !== undefined ? tags : temas !== undefined ? temas : temas_clave;

  if (rawInput === undefined) {
    return res.status(400).json({
      error: 'Debes enviar tags, temas o temas_clave',
    });
  }

  const modo = ['replace', 'add', 'remove'].includes(String(mode).toLowerCase())
    ? String(mode).toLowerCase()
    : 'replace';

  const inputTags = normalizeTagsInput(rawInput, 20);

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    let usuarioRow = null;
    if (hasValidUserId) {
      const u = await client.query(
        'SELECT id, email, rol FROM public.usuarios WHERE id = $1',
        [numericUserId]
      );
      if (u.rowCount > 0) usuarioRow = u.rows[0];
    }
    if (!usuarioRow && normalizedEmail) {
      const u = await client.query(
        'SELECT id, email, rol FROM public.usuarios WHERE LOWER(TRIM(email)) = $1',
        [normalizedEmail]
      );
      if (u.rowCount > 0) usuarioRow = u.rows[0];
    }
    if (!usuarioRow) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Usuario no encontrado' });
    }

    const poemaRes = await client.query(
      `SELECT id, titulo, autor_id, temas_clave
       FROM public.poemas
       WHERE id = $1
       FOR UPDATE`,
      [poemaId]
    );
    if (poemaRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Poema no encontrado' });
    }
    const poema = poemaRes.rows[0];

    const admin = await esAdmin(client, {
      userId: usuarioRow.id,
      email: usuarioRow.email,
    });

    let esAutor = false;
    if (!admin) {
      const autorRes = await client.query(
        'SELECT id FROM public.autores WHERE usuario_id = $1',
        [usuarioRow.id]
      );
      esAutor = autorRes.rows.some((r) => r.id === poema.autor_id);
    }

    if (!admin && !esAutor) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'No tienes permiso para modificar este poema' });
    }

    const actuales = Array.isArray(poema.temas_clave)
      ? normalizeTagsInput(poema.temas_clave, 20)
      : [];

    let siguientes;
    if (modo === 'add') {
      siguientes = Array.from(new Set([...actuales, ...inputTags])).slice(0, 10);
    } else if (modo === 'remove') {
      const quitar = new Set(inputTags);
      siguientes = actuales.filter((t) => !quitar.has(t));
    } else {
      siguientes = inputTags.slice(0, 10);
    }

    const temasFinales = await sincronizarTemasPoema(client, poemaId, siguientes);

    await client.query('COMMIT');
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({
      ok: true,
      poemId,
      titulo: poema.titulo,
      mode: modo,
      tags: temasFinales,
      temas_clave: temasFinales,
    });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    console.error('🔥 Error en POST /:id/tags:', err.message);
    return res.status(500).json({
      error: 'Error al guardar las tags del poema',
      detalle: err.message,
    });
  } finally {
    if (client) client.release();
  }
});

// --- RUTA GENÉRICA /:id (al final) ---

router.get('/:id', async (req, res) => {
  const poemaIdNum = Number(req.params.id);
  if (!Number.isInteger(poemaIdNum) || poemaIdNum <= 0) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }

  const parsedUserId = req.query.userId ? Number.parseInt(req.query.userId, 10) : null;
  const userId = Number.isInteger(parsedUserId) && parsedUserId > 0 ? parsedUserId : null;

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
         COALESCE(lk.total_likes, 0)::int AS total_likes,
         COALESCE(lk.liked_by_user, false) AS liked_by_user,
         COALESCE(cm.total_comentarios, 0)::int AS total_comentarios,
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
       LEFT JOIN LATERAL (
         SELECT
           COUNT(*)::int AS total_likes,
           CASE
             WHEN $2::int IS NULL THEN false
             ELSE BOOL_OR(pl.usuario_id = $2::int)
           END AS liked_by_user
         FROM public.poema_likes pl
         WHERE pl.poema_id = p.id
       ) lk ON true
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS total_comentarios
         FROM public.poema_comentarios pc
         WHERE pc.poema_id = p.id
       ) cm ON true
       WHERE p.id = $1::bigint`,
      [poemaIdNum, userId]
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

router.post('/:id/hito-vital', async (req, res) => {
  const poemaId = parsePgIntId(req.params.id);
  if (!poemaId) {
    return res.status(400).json({ error: 'ID de poema inválido' });
  }

  const { userId = null, email = null, hito_vital, hitoVital } = req.body || {};
  const rawHito = hito_vital !== undefined ? hito_vital : hitoVital;
  const numericUserId = parsePgIntId(userId);
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

  if (!numericUserId && !normalizedEmail) {
    return res.status(400).json({ error: 'userId o email válido es obligatorio' });
  }

  const limpiarHito = rawHito === null || rawHito === '' || rawHito === false;
  const hitoNormalizado = limpiarHito ? null : normalizeHitoVital(rawHito);
  if (!limpiarHito && !hitoNormalizado) {
    return res.status(400).json({ error: 'hito_vital no válido' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    const poemaRes = await client.query(
      'SELECT id, titulo, autor_id, hito_vital FROM public.poemas WHERE id = $1 FOR UPDATE',
      [poemaId]
    );
    if (poemaRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Poema no encontrado' });
    }
    const poema = poemaRes.rows[0];

    const admin = await esAdmin(client, { userId: numericUserId, email: normalizedEmail });
    let esAutor = false;
    if (!admin) {
      const autorRes = await client.query(
        `SELECT a.id
         FROM public.autores a
         LEFT JOIN public.usuarios u ON u.id = a.usuario_id
         WHERE ($1::int IS NOT NULL AND (a.usuario_id = $1 OR a.id = $1))
            OR ($2::text <> '' AND LOWER(TRIM(u.email)) = $2)`,
        [numericUserId, normalizedEmail]
      );
      esAutor = autorRes.rows.some((r) => r.id === poema.autor_id);
    }

    if (!admin && !esAutor) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'No tienes permiso para modificar este poema' });
    }

    const updRes = await client.query(
      `UPDATE public.poemas
       SET hito_vital = $1
       WHERE id = $2
       RETURNING id, titulo, hito_vital`,
      [hitoNormalizado, poemaId]
    );

    await client.query('COMMIT');
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({
      ok: true,
      poemId: updRes.rows[0].id,
      titulo: updRes.rows[0].titulo,
      hito_vital: updRes.rows[0].hito_vital,
    });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    console.error('🔥 Error en POST /:id/hito-vital:', err.message);
    return res.status(500).json({
      error: 'Error al actualizar el hito vital',
      detalle: err.message,
    });
  } finally {
    if (client) client.release();
  }
});

function parsePositiveIntId(val) {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function getComentarioActor(req) {
  const userId = parsePositiveIntId(req.user?.id ?? req.body?.userId ?? req.body?.usuarioId);
  const email = req.user?.email ?? req.body?.email ?? null;
  return { userId, email };
}

// GET /:id/comentarios
router.get('/:id/comentarios', async (req, res) => {
  const poemId = parsePositiveIntId(req.params.id);
  if (!poemId) {
    return res.status(400).json({ error: 'ID de poema no válido' });
  }

  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);

  let client;
  try {
    client = await pool.connect();
    const { rows } = await client.query(
      `SELECT c.id,
              c.poema_id,
              c.usuario_id,
              u.nombre AS autor_nombre,
              c.padre_id,
              c.comentario,
              c.creado_en,
              c.actualizado_en
         FROM public.poema_comentarios c
         JOIN public.usuarios u ON u.id = c.usuario_id
        WHERE c.poema_id = $1
          AND c.estado = 'visible'
        ORDER BY c.creado_en ASC
        LIMIT $2 OFFSET $3`,
      [poemId, limit, offset]
    );
    return res.json({ comentarios: rows });
  } catch (err) {
    console.error('❌ Error al listar comentarios:', err.message);
    return res.status(500).json({ error: 'Error al obtener los comentarios' });
  } finally {
    if (client) client.release();
  }
});

// POST /:id/comentarios
// POST /:id/comentarios
router.post('/:id/comentarios', async (req, res) => {
  const poemId = parsePositiveIntId(req.params.id);
  const { userId } = getComentarioActor(req);
  const padreId = req.body?.padre_id ? parsePositiveIntId(req.body.padre_id) : null;
  const texto = typeof req.body?.comentario === 'string' ? req.body.comentario.trim() : '';

  if (!poemId) {
    return res.status(400).json({ error: 'ID de poema no válido' });
  }
  if (!userId) {
    return res.status(401).json({ error: 'Usuario no autenticado' });
  }
  if (req.body?.padre_id && !padreId) {
    return res.status(400).json({ error: 'padre_id no válido' });
  }
  if (!texto || texto.length > 2000) {
    return res.status(400).json({ error: 'El comentario debe tener entre 1 y 2000 caracteres' });
  }

  let client;
  try {
    client = await pool.connect();

    const poemaRes = await client.query('SELECT id FROM public.poemas WHERE id = $1', [poemId]);
    if (poemaRes.rowCount === 0) {
      return res.status(404).json({ error: 'Poema no encontrado' });
    }

    if (padreId) {
      const padreRes = await client.query(
        `SELECT id FROM public.poema_comentarios
          WHERE id = $1 AND poema_id = $2 AND estado = 'visible'`,
        [padreId, poemId]
      );
      if (padreRes.rowCount === 0) {
        return res.status(400).json({ error: 'El comentario padre no existe en este poema' });
      }
    }

    const { rows } = await client.query(
      `INSERT INTO public.poema_comentarios (poema_id, usuario_id, padre_id, comentario)
       VALUES ($1, $2, $3, $4)
       RETURNING id, poema_id, usuario_id, padre_id, comentario, estado, creado_en, actualizado_en`,
      [poemId, userId, padreId, texto]
    );

    return res.status(201).json({ comentario: rows[0] });
  } catch (err) {
    console.error('❌ Error al crear comentario:', err.message);
    return res.status(500).json({ error: 'Error al guardar el comentario' });
  } finally {
    if (client) client.release();
  }
});


// PATCH /:id/comentarios/:comentarioId
router.patch('/:id/comentarios/:comentarioId', async (req, res) => {
  const poemId = parsePositiveIntId(req.params.id);
  const comentarioId = parsePositiveIntId(req.params.comentarioId);
  const { userId, email } = getComentarioActor(req);
  const texto = typeof req.body?.comentario === 'string' ? req.body.comentario.trim() : '';

  if (!poemId || !comentarioId) {
    return res.status(400).json({ error: 'Parámetros no válidos' });
  }
  if (!userId) {
    return res.status(401).json({ error: 'Usuario no autenticado' });
  }
  if (!texto || texto.length > 2000) {
    return res.status(400).json({ error: 'El comentario debe tener entre 1 y 2000 caracteres' });
  }

  let client;
  try {
    client = await pool.connect();

    const existing = await client.query(
      `SELECT id, usuario_id, estado
         FROM public.poema_comentarios
        WHERE id = $1 AND poema_id = $2`,
      [comentarioId, poemId]
    );
    if (existing.rowCount === 0) {
      return res.status(404).json({ error: 'Comentario no encontrado' });
    }
    if (existing.rows[0].estado !== 'visible') {
      return res.status(409).json({ error: 'No se puede editar un comentario eliminado u oculto' });
    }

    const admin = await esAdmin(client, { userId, email });
    if (!admin && existing.rows[0].usuario_id !== userId) {
      return res.status(403).json({ error: 'Sin permisos para editar este comentario' });
    }

    const { rows } = await client.query(
      `UPDATE public.poema_comentarios
          SET comentario = $1,
              actualizado_en = NOW()
        WHERE id = $2
        RETURNING id, poema_id, usuario_id, padre_id, comentario, estado, creado_en, actualizado_en`,
      [texto, comentarioId]
    );

    return res.json({ comentario: rows[0] });
  } catch (err) {
    console.error('❌ Error al editar comentario:', err);
    console.error('❌ Error al editar comentario:', err.message);
    return res.status(500).json({ error: 'Error al actualizar el comentario' });
  } finally {
    if (client) client.release();
  }
});

// DELETE /:id/comentarios/:comentarioId (borrado lógico)
router.delete('/:id/comentarios/:comentarioId', async (req, res) => {
  const poemId = parsePositiveIntId(req.params.id);
  const comentarioId = parsePositiveIntId(req.params.comentarioId);
  const { userId, email } = getComentarioActor(req);

  if (!poemId || !comentarioId) {
    return res.status(400).json({ error: 'Parámetros no válidos' });
  }
  if (!userId) {
    return res.status(401).json({ error: 'Usuario no autenticado' });
  }

  let client;
  try {
    client = await pool.connect();

    const existing = await client.query(
      `SELECT id, usuario_id
         FROM public.poema_comentarios
        WHERE id = $1 AND poema_id = $2`,
      [comentarioId, poemId]
    );
    if (existing.rowCount === 0) {
      return res.status(404).json({ error: 'Comentario no encontrado' });
    }

    const admin = await esAdmin(client, { userId, email });
    if (!admin && existing.rows[0].usuario_id !== userId) {
      return res.status(403).json({ error: 'Sin permisos para borrar este comentario' });
    }

    await client.query(
      `UPDATE public.poema_comentarios
          SET estado = 'eliminado',
              actualizado_en = NOW()
        WHERE id = $1`,
      [comentarioId]
    );

    return res.json({ ok: true, id: comentarioId });
  } catch (err) {
    console.error('❌ Error al borrar comentario:', err.message);
    return res.status(500).json({ error: 'Error al borrar el comentario' });
  } finally {
    if (client) client.release();
  }
});



module.exports = router;