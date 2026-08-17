const express = require('express');
const router = express.Router();
const { OpenAI } = require('openai');
const { Pool } = require('pg');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const pool = new Pool({ /* ... tus datos de conexión ... */ });

router.post('/comparar', async (req, res) => {
    const { textoUsuario } = req.body;

    try {
        // 1. Obtener embedding del texto del usuario
        const embeddingRes = await openai.embeddings.create({
            model: "text-embedding-3-small",
            input: textoUsuario,
        });
        const vector = embeddingRes.data[0].embedding;

        // 2. Buscar en la BD los versos más similares semánticamente
        // El operador <=> calcula la distancia coseno (pgvector)
        const query = `
            SELECT v.contenido, p.titulo, 1 - (v.embedding <=> $1::vector) AS similitud
            FROM versos v
            JOIN estrofas e ON v.estrofa_id = e.id
            JOIN poemas p ON e.poema_id = p.id
            WHERE v.embedding IS NOT NULL
            ORDER BY similitud DESC
            LIMIT 5
        `;

        const resultados = await pool.query(query, [JSON.stringify(vector)]);
        
        res.json({
            status: 'success',
            coincidencias: resultados.rows
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Error al procesar la comparación semántica' });
    }
});

module.exports = router;