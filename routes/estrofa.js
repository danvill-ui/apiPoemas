const express = require('express');
const router = express.Router();
const pool = require('../db/connection'); 

router.get('/cuenta/total', async (req, res) => {
  try {
    const result = await pool.query('SELECT COUNT(*) FROM estrofas');
    // COUNT devuelve un string en pg, lo convertimos a número
    const total = parseInt(result.rows[0].count, 10);
    res.json({ total });
  } catch (err) {
    console.error('Error al contar autores:', err);
    res.status(500).json({ error: 'Error al obtener la cuenta de autores' });
  }
});

module.exports = router;