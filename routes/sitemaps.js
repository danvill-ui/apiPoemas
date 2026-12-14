const express = require('express');
const router = express.Router();
const pool = require('../db/connection');


router.get("/poemas", async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT id, fecha_creacion
      FROM public.poemas
      ORDER BY id ASC
    `);
    res.json(rows);
  } catch (error) {
    console.error("Error en Express /sitemap/poemas:", error);
    res.status(500).json({ error: "Error obteniendo poemas para el sitemap" });
  }
});

router.get("/poetas", async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT id
      FROM public.autores
      ORDER BY id ASC
    `);
    res.json(rows);
  } catch (error) {
    console.error("Error en Express /sitemap/autores:", error);
    res.status(500).json({ error: "Error obteniendo autores para el sitemap" });
  }
});

module.exports = router;