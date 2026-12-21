// routes/palabra.js
const express = require('express');
const router = express.Router();
const pool = require('../db/connection'); // tu Pool de pg

function normalizeWord(raw) {
  return String(raw || '').trim().toUpperCase();
}

async function wordExists(texto) {
  const res = await pool.query(
    `SELECT 1
     FROM diccionario_palabras
     WHERE texto = $1
     LIMIT 1;`,
    [texto]
  );
  return res.rowCount > 0;
}

async function fetchRaeWord(textoLower) {
  const url = `https://rae-api.com/api/words/${encodeURIComponent(textoLower)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
  const rawText = await response.text();

  let data = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
  }

  return { response, data, rawText };
}

function hasValidRaeData(data) {
  if (!data || typeof data !== 'object' || data.error) return false;
  const meanings = data?.data?.meanings;
  return Array.isArray(meanings) && meanings.length > 0;
}

// 1. Rutas estáticas ANTES de /:palabra
router.get('/cuenta/total', async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT COUNT(*) FROM public.diccionario_palabras WHERE rae IS NOT NULL AND (rae->>'encontrado')::boolean IS NOT FALSE"
    );
    const total = parseInt(result.rows[0].count, 10);
    res.json({ total });
  } catch (err) {
    console.error('Error al contar palabras:', err);
    res.status(500).json({ error: 'Error al obtener la cuenta de palabras' });
  }
});

// 2. GET palabra completa (texto + rae); si no está o no tiene rae, consulta RAE API y la guarda en BD
router.get('/:palabra', async (req, res) => {
  const texto = normalizeWord(req.params.palabra);
  if (!texto) {
    return res.status(400).json({ error: 'Falta la palabra' });
  }

  try {
    const existing = await pool.query(
      `SELECT texto, rae
       FROM diccionario_palabras
       WHERE texto = $1
       LIMIT 1;`,
      [texto]
    );

    if (existing.rowCount > 0 && hasValidRaeData(existing.rows[0].rae)) {
      return res.json({
        palabra: existing.rows[0],
        source: 'db',
      });
    }

    const { response, data } = await fetchRaeWord(texto.toLowerCase());

    if (!response.ok || !hasValidRaeData(data)) {
      const msg = data?.error || `HTTP ${response.status}`;
      return res.status(response.status === 404 ? 404 : 400).json({
        error: `RAE API error: ${msg}`,
      });
    }

    const upsertQuery = `
      INSERT INTO diccionario_palabras (texto, rae)
      VALUES ($1, $2::jsonb)
      ON CONFLICT (texto)
      DO UPDATE SET rae = CASE
        WHEN diccionario_palabras.rae IS NULL
          OR jsonb_typeof(diccionario_palabras.rae->'data'->'meanings') <> 'array'
        THEN EXCLUDED.rae
        ELSE diccionario_palabras.rae
      END
      RETURNING texto, rae;
    `;

    const saved = await pool.query(upsertQuery, [texto, JSON.stringify(data)]);

    return res.json({
      palabra: saved.rows[0],
      source: 'rae',
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error al obtener o guardar la palabra' });
  }
});

// PATCH para actualizar con definición RAE
router.patch('/:palabra', async (req, res) => {
  const texto = normalizeWord(req.params.palabra);
  if (!texto) {
    return res.status(400).json({ error: 'Falta la palabra' });
  }

  try {
    const checkResult = await pool.query(
      `SELECT rae
       FROM diccionario_palabras
       WHERE texto = $1
       LIMIT 1;`,
      [texto]
    );

    if (checkResult.rowCount === 0) {
      return res.status(404).json({ error: 'No se encontró la palabra en el diccionario' });
    }

    if (checkResult.rows[0].rae) {
      return res.status(400).json({ error: 'El campo RAE ya está relleno' });
    }

    const { response, data } = await fetchRaeWord(texto.toLowerCase());

    if (!response.ok || !hasValidRaeData(data)) {
      const msg = data?.error || `HTTP ${response.status}`;
      console.error(`RAE API error: ${msg}`);
      return res.status(400).json({ error: `RAE API error: ${msg}` });
    }

    const updateResult = await pool.query(
      `UPDATE diccionario_palabras
       SET rae = $1::jsonb
       WHERE texto = $2
       RETURNING texto, rae;`,
      [JSON.stringify(data), texto]
    );

    res.json({
      palabra: {
        texto: updateResult.rows[0].texto,
        rae: updateResult.rows[0].rae,
      },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error al actualizar la palabra' });
  }
});

// PATCH para limpiar definición RAE
router.patch('/:palabra/clear', async (req, res) => {
  const texto = normalizeWord(req.params.palabra);

  try {
    const checkResult = await pool.query(
      `SELECT texto, rae
       FROM diccionario_palabras
       WHERE texto = $1
       LIMIT 1;`,
      [texto]
    );

    if (checkResult.rowCount === 0) {
      return res.status(404).json({ error: 'No se encontró la palabra en el diccionario' });
    }

    const updateResult = await pool.query(
      `UPDATE diccionario_palabras
       SET rae = NULL
       WHERE texto = $1
       RETURNING texto, rae;`,
      [texto]
    );

    res.json({
      palabra: {
        texto: updateResult.rows[0].texto,
        rae: updateResult.rows[0].rae,
      },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error al limpiar la definición RAE' });
  }
});

// Sinónimos
router.get('/:palabra/sinonimos', async (req, res) => {
  const texto = normalizeWord(req.params.palabra);

  try {
    if (!(await wordExists(texto))) {
      return res.status(404).json({ error: 'No se encontró la palabra en el diccionario' });
    }

    const query = `
      SELECT jsonb_array_elements_text(sense->'synonyms') AS sinonimo
      FROM diccionario_palabras,
           jsonb_array_elements(rae->'data'->'meanings') AS meaning,
           jsonb_array_elements(meaning->'senses') AS sense
      WHERE texto = $1
        AND jsonb_typeof(rae->'data'->'meanings') = 'array'
        AND jsonb_typeof(meaning->'senses') = 'array'
        AND jsonb_typeof(sense->'synonyms') = 'array';
    `;

    const result = await pool.query(query, [texto]);

    return res.json({
      palabra: req.params.palabra,
      sinonimos: result.rows.map((r) => r.sinonimo),
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Error al obtener los sinónimos' });
  }
});

// Antónimos
router.get('/:palabra/antonimos', async (req, res) => {
  const texto = normalizeWord(req.params.palabra);

  try {
    if (!(await wordExists(texto))) {
      return res.status(404).json({ error: 'No se encontró la palabra en el diccionario' });
    }

    const query = `
      SELECT DISTINCT
        jsonb_array_elements_text(s->'antonyms') AS antonimo
      FROM diccionario_palabras d
      CROSS JOIN LATERAL jsonb_array_elements(d.rae->'data'->'meanings') AS m
      CROSS JOIN LATERAL jsonb_array_elements(m->'senses') AS s
      WHERE d.texto = $1
        AND jsonb_typeof(d.rae->'data'->'meanings') = 'array'
        AND jsonb_typeof(m->'senses') = 'array'
        AND jsonb_typeof(s->'antonyms') = 'array';
    `;

    const result = await pool.query(query, [texto]);

    return res.json({
      palabra: req.params.palabra,
      antonimos: result.rows.map((r) => r.antonimo),
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Error al obtener los antónimos' });
  }
});

// Acepciones
router.get('/:palabra/acepciones', async (req, res) => {
  const texto = normalizeWord(req.params.palabra);

  try {
    if (!(await wordExists(texto))) {
      return res.status(404).json({ error: 'No se encontró la palabra en el diccionario' });
    }

    const query = `
      SELECT s->>'meaning_number' AS numero,
             s->>'description'    AS descripcion,
             s->>'category'       AS categoria,
             s->>'usage'          AS uso,
             s->>'raw'            AS texto_crudo
      FROM diccionario_palabras d
      CROSS JOIN LATERAL jsonb_array_elements(d.rae->'data'->'meanings') AS m
      CROSS JOIN LATERAL jsonb_array_elements(m->'senses') AS s
      WHERE d.texto = $1
        AND jsonb_typeof(d.rae->'data'->'meanings') = 'array'
        AND jsonb_typeof(m->'senses') = 'array';
    `;

    const result = await pool.query(query, [texto]);

    return res.json({
      palabra: req.params.palabra,
      acepciones: result.rows,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Error al obtener las acepciones' });
  }
});

// Origen
router.get('/:palabra/origen', async (req, res) => {
  const texto = normalizeWord(req.params.palabra);

  try {
    if (!(await wordExists(texto))) {
      return res.status(404).json({ error: 'No se encontró la palabra en el diccionario' });
    }

    const query = `
      SELECT m->'origin'->>'raw'   AS origen_raw,
             m->'origin'->>'text'  AS origen_texto,
             m->'origin'->>'type'  AS tipo,
             m->'origin'->>'voice' AS voz
      FROM diccionario_palabras d
      CROSS JOIN LATERAL jsonb_array_elements(d.rae->'data'->'meanings') AS m
      WHERE d.texto = $1
        AND jsonb_typeof(d.rae->'data'->'meanings') = 'array';
    `;

    const result = await pool.query(query, [texto]);

    return res.json({
      palabra: req.params.palabra,
      origen: result.rows,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Error al obtener el origen de la palabra' });
  }
});

function encontrarConjugacion(conjugations, palabra) {
  if (!conjugations || typeof conjugations !== 'object') return null;
  const target = String(palabra || '').toLowerCase();

  for (const modo in conjugations) {
    const tiempos = conjugations[modo];
    if (!tiempos || typeof tiempos !== 'object') continue;

    if (modo === 'non_personal') {
      for (const forma in tiempos) {
        const val = tiempos[forma];
        if (typeof val === 'string' && val.toLowerCase().includes(target)) {
          return { modo, tiempo: forma, persona: null };
        }
      }
    } else {
      for (const tiempo in tiempos) {
        const personas = tiempos[tiempo];
        if (!personas || typeof personas !== 'object') continue;
        for (const persona in personas) {
          const val = personas[persona];
          if (typeof val === 'string' && val.toLowerCase().includes(target)) {
            return { modo, tiempo, persona };
          }
        }
      }
    }
  }
  return null;
}

// Persona verbal
router.get('/:palabra/persona-verbal', async (req, res) => {
  const texto = normalizeWord(req.params.palabra);

  try {
    const result = await pool.query(
      `SELECT (rae->'data'->'meanings'->0->'conjugations') AS conjugations
       FROM diccionario_palabras
       WHERE texto = $1`,
      [texto]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'No se encontró la palabra en el diccionario' });
    }

    const conjugations = result.rows[0].conjugations;
    const analisis = encontrarConjugacion(conjugations, req.params.palabra);

    if (!analisis) {
      return res.status(404).json({ error: 'No se pudo identificar la forma verbal' });
    }

    res.json({
      palabra: req.params.palabra,
      ...analisis,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error al analizar la forma verbal' });
  }
});

module.exports = router;