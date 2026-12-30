const express = require('express');
const router = express.Router();
const pool = require('../db/connection');

// ==========================================
// 1. RUTAS ESTÁTICAS Y DE BÚSQUEDA (PRIMERO)
// ==========================================

// Buscar autores por query en el nombre (Ej: /search?q=s)
router.get('/search', async (req, res) => {
  const { q } = req.query;
  try {
    const query = `
      SELECT 
        a.*, 
        n.nombre_pais,
        EXTRACT(YEAR FROM a.fecha_nacimiento) AS anio_nacimiento,
        EXTRACT(YEAR FROM a.fecha_fallecimiento) AS anio_fallecimiento,
        ROUND(AVG(p.eco)::numeric, 2) AS media_eco,
        ROUND(AVG(p.transgresion)::numeric, 2) AS media_transgresion,
        ROUND(AVG(p.katarsis)::numeric, 2) AS media_katarsis,
        COUNT(p.id) AS total_poemas_calculados
      FROM autores a 
      LEFT JOIN nacionalidades n ON a.nacionalidad_id = n.codigo_wikidata
      LEFT JOIN poemas p ON a.id = p.autor_id
      WHERE a.nombre ILIKE $1
      GROUP BY a.id, n.nombre_pais
      ORDER BY a.nombre ASC;
    `;

    const searchTerm = `%${q || ''}%`;
    const result = await pool.query(query, [searchTerm]);

    res.json(result.rows);
  } catch (err) {
    console.error('Error al buscar autores:', err);
    res.status(500).json({ error: 'Error al buscar autores' });
  }
});

// Obtener el total de autores
router.get('/top/destacados', async (req, res) => {
  try {
    const query = `
      WITH antiguos AS (
        SELECT
          a.id,
          a.nombre,
          a.imagen_url,
          a.biografia,
          COUNT(p.id) AS cantidad_poemas,
          'antiguo' AS tipo_destacado
        FROM public.autores a
        JOIN public.poemas p ON a.id = p.autor_id
        WHERE a.imagen_url IS NOT NULL
          AND BTRIM(a.imagen_url) <> ''
          AND a.usuario_id IS NULL
          AND a.fecha_fallecimiento < '2000-01-01'
          AND a.nombre ~* '(^|\\s)d'
        GROUP BY a.id, a.nombre, a.imagen_url, a.biografia
        HAVING COUNT(p.id) >= 10
        ORDER BY RANDOM()
        LIMIT 2
      ),
      nuevos AS (
        SELECT
          a.id,
          a.nombre,
          a.imagen_url,
          a.biografia,
          COUNT(p.id) AS cantidad_poemas,
          'nuevo' AS tipo_destacado
        FROM public.autores a
        LEFT JOIN public.poemas p ON a.id = p.autor_id
        WHERE a.imagen_url IS NOT NULL
          AND BTRIM(a.imagen_url) <> ''
          AND a.usuario_id IS NOT NULL
        GROUP BY a.id, a.nombre, a.imagen_url, a.biografia
        HAVING COUNT(p.id) >= 1
        ORDER BY RANDOM()
        LIMIT 2
      ),
      combinados AS (
        SELECT * FROM antiguos
        UNION ALL
        SELECT * FROM nuevos
      )
      SELECT id, nombre, imagen_url, biografia, cantidad_poemas, tipo_destacado
      FROM combinados
      ORDER BY RANDOM();
    `;

    const result = await pool.query(query);
    res.json(result.rows);
  } catch (err) {
    console.error('Error al obtener autores destacados:', err);
    res.status(500).json({ error: 'Error al obtener autores destacados' });
  }
});

// Obtener todos los autores con nombre de país
router.get('/', async (req, res) => {
  try {
    const query = `
      SELECT a.*, n.nombre_pais 
      FROM autores a
      LEFT JOIN nacionalidades n ON a.nacionalidad_id = n.codigo_wikidata;
    `;
    const result = await pool.query(query);
    res.json(result.rows);
  } catch (err) {
    console.error('Error al obtener autores:', err);
    res.status(500).json({ error: 'Error al obtener autores' });
  }
});

// Crear un autor
router.post('/', async (req, res) => {
  const { nombre, nacionalidad_id, fecha_nacimiento, fecha_fallecimiento, biografia } = req.body;

  try {
    const result = await pool.query(
      `INSERT INTO autores (nombre, nacionalidad_id, fecha_nacimiento, fecha_fallecimiento, biografia)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [nombre, nacionalidad_id, fecha_nacimiento, fecha_fallecimiento, biografia]
    );

    res.status(201).json({ mensaje: 'Autor creado exitosamente', id: result.rows[0].id });
  } catch (err) {
    console.error('Error al insertar autor:', err);
    res.status(500).json({ error: 'Error al guardar el autor' });
  }
});

// ==========================================
// 2. RUTAS DINÁMICAS CON PARÁMETROS (DESPUÉS)
// ==========================================

// Obtener autor por ID con nombre de país
router.get('/:id', async (req, res) => {
  const autorId = req.params.id;
  try {
    const query = `
      SELECT 
        a.*, 
        n.nombre_pais,
        EXTRACT(YEAR FROM a.fecha_nacimiento) AS anio_nacimiento,
        EXTRACT(YEAR FROM a.fecha_fallecimiento) AS anio_fallecimiento,
        ROUND(AVG(p.eco)::numeric, 2) AS media_eco,
        ROUND(AVG(p.transgresion)::numeric, 2) AS media_transgresion,
        ROUND(AVG(p.katarsis)::numeric, 2) AS media_katarsis,
        COUNT(p.id) AS total_poemas_calculados
      FROM autores a 
      LEFT JOIN nacionalidades n ON a.nacionalidad_id = n.codigo_wikidata
      LEFT JOIN poemas p ON a.id = p.autor_id
      WHERE a.id = $1
      GROUP BY a.id, n.nombre_pais`;

    const result = await pool.query(query, [autorId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Autor no encontrado' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error al obtener autor:', err);
    res.status(500).json({ error: 'Error al obtener autor' });
  }
});

// Actualizar autor
router.put('/:id', async (req, res) => {
  const autorId = req.params.id;
  const { nombre, nacionalidad_id, fecha_nacimiento, fecha_fallecimiento, biografia } = req.body;

  try {
    await pool.query(
      `UPDATE autores
       SET nombre = $1, 
           nacionalidad_id = $2, 
           fecha_nacimiento = $3, 
           fecha_fallecimiento = $4, 
           biografia = $5
       WHERE id = $6`,
      [nombre, nacionalidad_id, fecha_nacimiento, fecha_fallecimiento, biografia, autorId]
    );
    res.json({ mensaje: 'Autor actualizado correctamente' });
  } catch (err) {
    console.error('Error al actualizar autor:', err);
    res.status(500).json({ error: 'Error al actualizar autor' });
  }
});

// Eliminar autor
router.delete('/:id', async (req, res) => {
  const autorId = req.params.id;
  try {
    await pool.query('DELETE FROM autores WHERE id = $1', [autorId]);
    res.json({ mensaje: 'Autor eliminado correctamente' });
  } catch (err) {
    console.error('Error al eliminar autor:', err);
    res.status(500).json({ error: 'Error al eliminar autor' });
  }
});

// Obtener todos los poemas de un autor (métrica y temas relacionales, sin sorteo de versos)
// Obtener todos los poemas de un autor (métrica y temas relacionales, sin sorteo de versos)
router.get('/:autorId/poemas', async (req, res) => {
  const autorId = Number(req.params.autorId);
  if (!Number.isInteger(autorId) || autorId <= 0) {
    return res.status(400).json({ error: 'ID de autor inválido' });
  }

  try {
    const query = `
      SELECT
        p.id,
        p.titulo,
        p.eco,
        p.katarsis,
        p.transgresion,
        ROUND(
          (
            COALESCE(p.eco, 0) +
            COALESCE(p.transgresion, 0) +
            COALESCE(p.katarsis, 0)
          ) / 3.0,
          2
        ) AS media_emocional,
        p.tipo_rima_id,
        p.forma_metrica AS forma_metrica_texto,
        CASE
          WHEN tr.id IS NOT NULL THEN jsonb_build_object(
            'id', tr.id,
            'nombre', tr.nombre,
            'estructura', tr.esquema_rima
          )
          ELSE NULL
        END AS forma_metrica,
        COALESCE(
          (
            SELECT jsonb_agg(t.nombre ORDER BY t.nombre)
            FROM public.poema_temas pt
            JOIN public.temas t ON t.id = pt.tema_id
            WHERE pt.poema_id = p.id
          ),
          '[]'::jsonb
        ) AS temas_clave
      FROM public.poemas p
      LEFT JOIN public.tipos_rima tr
        ON tr.id = p.tipo_rima_id
      WHERE p.autor_id = $1
      ORDER BY
        (
          COALESCE(p.eco, 0) +
          COALESCE(p.transgresion, 0) +
          COALESCE(p.katarsis, 0)
        ) / 3.0 DESC NULLS LAST,
        p.id DESC;
    `;
    const result = await pool.query(query, [autorId]);
    res.json(result.rows);
  } catch (err) {
    console.error('Error al obtener poemas del autor:', err.code, err.message);
    res.status(500).json({ error: 'Error al obtener lista de poemas' });
  }
});

// Obtener los temas únicos de los poemas de un autor desde el catálogo relacional
router.get('/:autorId/temas', async (req, res) => {
  const { autorId } = req.params;
  try {
    const query = `
      SELECT DISTINCT LOWER(BTRIM(t.nombre)) AS tema
      FROM public.poemas p
      JOIN public.poema_temas pt ON pt.poema_id = p.id
      JOIN public.temas t ON t.id = pt.tema_id
      WHERE p.autor_id = $1
        AND COALESCE(BTRIM(t.nombre), '') <> ''
      ORDER BY tema ASC;
    `;
    const result = await pool.query(query, [autorId]);
    res.json(result.rows.map(row => row.tema));
  } catch (err) {
    console.error('Error al obtener los temas del autor:', err);
    res.status(500).json({ error: 'Error al obtener los temas del autor' });
  }
});

module.exports = router;