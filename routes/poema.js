const express = require('express');
const path = require('path');
const router = express.Router();
const pool = require('../db/connection'); 


// Variable global para mantener el modelo cargado en memoria
let orfeoPipeline = null;

/*async function getOrfeoPipeline() {
    // Forzamos la carga limpia eliminando el singleton temporalmente para descartar caché
    if (!orfeoPipeline) {
        console.log("⏳ Cargando el modelo local 'orfeo' desde cero...");
        
        env.allowRemoteModels = false;
        env.localModelPath = path.resolve(__dirname, '../'); 
        
        orfeoPipeline = await pipeline('text-classification', 'orfeo', {
            top_k: null
        });
        
        console.log("✅ ¡Modelo 'orfeo' recargado!");
    }
    return orfeoPipeline;
}*/

function clasificarEtimologia(rawText) {
  if (!rawText) return "desconocido";
  const texto = rawText.toLowerCase();

  if (/\bgr\b|\bgriego\b/.test(texto)) return "gr";
  if (/\bfr\b|\bfrancés\b/.test(texto)) return "fr";
  if (/\blat\b|\blatín\b/.test(texto)) return "lat";
  if (/\bar\b|\bárabe\b/.test(texto)) return "ar";
  if (/\bger\b|\bgermánico\b/.test(texto)) return "ger";
  if (/\bit\b|\bitaliano\b/.test(texto)) return "it";
  if (/\bingl\b|\binglés\b/.test(texto)) return "ingl";

  return "otros";
}

// --- COLOCA ESTO ANTES DE CUALQUIER RUTA QUE USE /:id ---
router.get('/search', async (req, res) => {
    const queryTerm = req.query.q || '';
    const temaFiltro = req.query.tema || null;
    const limit = parseInt(req.query.limit) || 20;
    const offset = parseInt(req.query.offset) || 0;
    
    const client = await pool.connect().then(() => console.log('✅ Conectado a PostgreSQL'))
  .catch(err => console.error('❌ Error detallado al conectar a PostgreSQL:', err.message));
    try {
        let condiciones = [];
        let params = [];
        let paramIndex = 1;

        // Condición para el texto de búsqueda
        if (queryTerm) {
            condiciones.push(`(p.titulo ILIKE $${paramIndex} OR v.contenido ILIKE $${paramIndex})`);
            params.push(`%${queryTerm}%`);
            paramIndex++;
        }

       // Condición para el filtro por tema clave (compatible con columnas jsonb)
        if (temaFiltro) {
            condiciones.push(`EXISTS (
                SELECT 1 
                FROM jsonb_array_elements_text(p.temas_clave) AS tema_item 
                WHERE tema_item ILIKE $${paramIndex}
            )`);
            params.push(`%${temaFiltro}%`);
            paramIndex++;
        }

        const whereClause = condiciones.length > 0 ? `WHERE ${condiciones.join(' AND ')}` : '';

        // 1. Obtener el total de elementos
        const countQuery = `
            SELECT COUNT(DISTINCT p.id) as total
            FROM public.poemas p
            LEFT JOIN public.autores a ON p.autor_id = a.id
            LEFT JOIN public.estrofas e ON p.id = e.poema_id
            LEFT JOIN public.versos v ON e.id = v.estrofa_id
            ${whereClause};
        `;
        const countResult = await client.query(countQuery, params);
        const totalItems = parseInt(countResult.rows[0].total, 10);

        // 2. Obtener los datos completos
        const dataQuery = `
            SELECT DISTINCT 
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
            LEFT JOIN public.estrofas e ON p.id = e.poema_id
            LEFT JOIN public.versos v ON e.id = v.estrofa_id
            ${whereClause}
            ORDER BY p.fecha_creacion DESC
            LIMIT $${paramIndex} OFFSET $${paramIndex + 1};
        `;
        
        const queryParams = [...params, limit, offset];
        const result = await client.query(dataQuery, queryParams);

        res.json({
            data: result.rows,
            meta: {
                totalItems: totalItems
            }
        });

    } catch (err) {
        console.error('🔥 Error en la búsqueda:', err.message);
        res.status(500).json({ error: 'Error al realizar la búsqueda', detalle: err.message });
    } finally {
        client.release();
    }
});

router.get('/', async (req, res) => {
  const client = await pool.connect();
  try {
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
    client.release();
  }
});

router.get('/:id/info', async (req, res) => {
    const poemaId = parseInt(req.params.id, 10);

    if (isNaN(poemaId)) {
        return res.status(400).json({ error: 'ID de poema inválido' });
    }

    try {
        const query = `
            SELECT 
                p.titulo AS titulo_poema, 
                a.nombre AS autor_nombre
            FROM public.poemas p
            LEFT JOIN public.autores a ON p.autor_id = a.id
            WHERE p.id = $1;
        `;
        
        const result = await pool.query(query, [poemaId]);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Poema no encontrado' });
        }

        res.json(result.rows[0]);

    } catch (err) {
        console.error('🔥 Error al obtener info del poema:', err.message);
        res.status(500).json({ error: 'Error interno', detalle: err.message });
    }
});

router.get('/:id', async (req, res) => {
    const poemaId = req.params.id;
    const client = await pool.connect();

    try {
        const poemaResult = await client.query(
            'SELECT titulo, transgresion, eco, katarsis, temas_clave, forma_metrica FROM poemas WHERE id = $1', 
            [poemaId]
        );
        if (poemaResult.rows.length === 0) return res.status(404).json({ error: 'Poema no encontrado' });

        const estrofasResult = await client.query(
            'SELECT id, numero, COALESCE(contenido, \'\') as contenido FROM estrofas WHERE poema_id = $1 ORDER BY numero',
            [poemaId]
        );

        const palabrasSet = new Set();
        const estrofasCrudas = [];

        for (const estrofaRow of estrofasResult.rows) {
            const versosResult = await client.query(
                'SELECT id, numero, COALESCE(contenido, \'\') as contenido FROM versos WHERE estrofa_id = $1 ORDER BY numero',
                [estrofaRow.id]
            );

            const versosTemp = [];
            for (const versoRow of versosResult.rows) {
                const textoVerso = versoRow.contenido || "";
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

        const estrofas = estrofasCrudas.map(estrofa => ({
            numero: estrofa.numero,
            versos: estrofa.versos.map(verso => ({
                numero: verso.numero,
                palabras: verso.tokens.map(token => {
                    const esSigno = /^[.,;?¿!¡()]$/.test(token);
                    let definicionRae = null;
                    if (!esSigno) {
                        definicionRae = diccionarioMap.get(token.toLowerCase()) || "Definición no registrada.";
                    }
                    return { original: token, tipo: esSigno ? 'signo' : 'palabra', definicion: definicionRae };
                })
            }))
        }));

        res.json({ poema: poemaResult.rows[0], estrofas });

    } catch (err) {
        console.error('🔥 ERROR CRÍTICO:', err.message);
        res.status(500).json({ error: 'Error interno', detalle: err.message });
    } finally {
        client.release();
    }
});


router.get('/:id/autor', async (req, res) => {
  const poemaId = req.params.id;
  try {
    const result = await pool.query(
      `SELECT a.id, a.nombre, a.nacionalidad_id , a.imagen_url
       FROM autores a JOIN poemas p ON p.autor_id = a.id WHERE p.id = $1`,
      [poemaId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Autor no encontrado' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Error interno' });
  }
});

router.get('/:id/relacionados', async (req, res) => {
    const poemaId = parseInt(req.params.id, 10);
    
    if (isNaN(poemaId)) {
        return res.status(400).json({ error: 'ID de poema inválido' });
    }

    const client = await pool.connect()
    .then(() => console.log('✅ Conectado a PostgreSQL'))
    .catch(err => console.error('❌ Error detallado al conectar a PostgreSQL:', err.message));
    try {
        const actualRes = await client.query('SELECT eco, transgresion, katarsis FROM public.poemas WHERE id = $1', [poemaId]);
        if (actualRes.rows.length === 0) {
            return res.status(404).json({ error: 'Poema no encontrado' });
        }

        const { eco, transgresion, katarsis } = actualRes.rows[0];
        
        const query = `
            SELECT 
                p.id AS poema_id, 
                p.titulo AS titulo_poema, 
                a.nombre AS autor_nombre,
                a.imagen_url AS autor_imagen, 
                '/poema/' || p.id AS enlace_poema,
                p.eco, 
                p.transgresion, 
                p.katarsis,
                (ABS(p.eco - $2) + ABS(p.transgresion - $3) + ABS(p.katarsis - $4)) AS distancia_emocional
            FROM public.poemas p
            LEFT JOIN public.autores a ON p.autor_id = a.id
            WHERE p.id != $1
            ORDER BY distancia_emocional ASC, RANDOM()
            LIMIT 12;
        `;
        
        const result = await client.query(query, [poemaId, eco, transgresion, katarsis]);
        res.json(result.rows);
    } catch (err) {
        console.error('🔥 Error en relacionados:', err.message);
        res.status(500).json({ error: 'Error interno', detalle: err.message });
    } finally {
        client.release();
    }
});

router.get('/cuenta/total', async (req, res) => {
  try {
    const result = await pool.query('SELECT COUNT(*) FROM poemas');
    res.json({ total: parseInt(result.rows[0].count, 10) });
  } catch (err) {
    res.status(500).json({ error: 'Error' });
  }
});

router.get('/top/analisis', async (req, res) => {
  try {
    const query = `
      SELECT p.id AS poema_id, p.titulo, a.nombre AS autor, a.imagen_url,
             p.transgresion, p.eco, p.katarsis, v.contenido AS primer_verso
      FROM public.poemas p
      JOIN public.autores a ON p.autor_id = a.id
      JOIN public.estrofas e ON p.id = e.poema_id AND e.numero = 1
      JOIN public.versos v ON e.id = v.estrofa_id AND v.numero = 1
      ORDER BY RANDOM()
    `;
    const result = await pool.query(query);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Error' });
  }
});

router.get('/:id/etimologia', async (req, res) => {
  const poemaId = req.params.id;
  try {
    const query = `
      SELECT DISTINCT p.original as palabra, COALESCE(d.rae, vr.datos_rae) as rae_data
      FROM palabras p
      LEFT JOIN diccionario_palabras d ON p.original = d.texto
      LEFT JOIN mapa_conjugaciones mc ON p.original = mc.forma_conjugada
      LEFT JOIN verbos_rae vr ON mc.infinitivo = vr.infinitivo
      JOIN versos v ON p.verso_id = v.id
      JOIN estrofas e ON v.estrofa_id = e.id
      WHERE e.poema_id = $1`;

    const { rows } = await pool.query(query, [poemaId]);
    const origenFrecuencia = {};
    const detallada = rows.map(row => {
      const etimologiaRaw = row.rae_data?.meanings?.[0]?.origin?.raw || null;
      const tipo = clasificarEtimologia(etimologiaRaw);
      if (tipo !== "desconocido" && etimologiaRaw) {
        origenFrecuencia[tipo] = (origenFrecuencia[tipo] || 0) + 1;
      }
      return { palabra: row.palabra, etimologia: etimologiaRaw, tipo_raiz: tipo };
    });
    res.json({ detallada, resumen_general: origenFrecuencia });
  } catch (err) {
    res.status(500).json({ error: 'Error' });
  }
});

// RUTA /evaluar: Sin tocar base de datos, evaluando y devolviendo los 3 valores en pantalla
router.get('/:id/evaluar', async (req, res) => {
    const poemaId = req.params.id;
    const client = await pool.connect();

    try {
        // 1. Obtener el título del poema
        const poemaResult = await client.query('SELECT titulo FROM public.poemas WHERE id = $1', [poemaId]);
        if (poemaResult.rows.length === 0) {
            return res.status(404).json({ error: 'Poema no encontrado' });
        }
        const tituloPoema = poemaResult.rows[0].titulo;

        // 2. Obtener las estrofas del poema
        const estrofasResult = await client.query('SELECT id FROM public.estrofas WHERE poema_id = $1 ORDER BY numero', [poemaId]);
        
        let estrofasFormateadas = [];

        // Incluimos el título como parte del texto a evaluar si tu API de Python lo procesa,
        // o construimos la estructura de versos por estrofa.
        for (const estrofaRow of estrofasResult.rows) {
            const versosResult = await client.query('SELECT contenido FROM public.versos WHERE estrofa_id = $1 ORDER BY numero', [estrofaRow.id]);
            
            let versosDeEstrofa = [];
            for (const versoRow of versosResult.rows) {
                const textoVerso = versoRow.contenido || "";
                // Si guardas las palabras separadas, ajusta esto. 
                // Si guardas la frase completa del verso, la separamos en palabras por espacios:
                const palabrasVerso = textoVerso.trim().split(/\s+/);
                versosDeEstrofa.push(palabrasVerso);
            }
            estrofasFormateadas.push({ versos: versosDeEstrofa });
        }

        // 3. Hacer la llamada HTTP POST a tu API de Python en el puerto 8000
        const responsePython = await fetch('http://127.0.0.1:8000/predecir-estrofas', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                estrofas: estrofasFormateadas
            })
        });

        if (!responsePython.ok) {
            throw new Error(`Error en la API de Python: ${responsePython.statusText}`);
        }

        const dataPython = await responsePython.json();
        const { katarsis, eco, transgresion } = dataPython.prediccion_regresion;

        // 4. Devolver la respuesta final al cliente
        res.json({
            success: true,
            poema_id: poemaId,
            titulo: tituloPoema,
            metricas_motor: {
                katarsis,
                eco,
                transgresion
            },
            texto_analizado: dataPython.texto_reconstruido
        });

    } catch (err) {
        console.error('🔥 Error al evaluar el poema con la API:', err.message);
        res.status(500).json({ error: 'Error interno al evaluar el poema', detalle: err.message });
    } finally {
        client.release();
    }
});

router.post('/:id/metricas', async (req, res) => {
  const poemaId = req.params.id;
  const { userId, eco, transgresion, katarsis } = req.body;

  // 🔍 PASO 1: Revisa qué llega exactamente en la consola de Node.js
  console.log("📥 Datos recibidos en backend:", { poemaId, userId, eco, transgresion, katarsis });

  if (!userId) {
    return res.status(401).json({ error: 'Usuario no autenticado o ID no proporcionado' });
  }

  try {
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

    const values = [userId, poemaId, eco, transgresion, katarsis];
    const resultado = await pool.query(query, values);

    // 🔍 PASO 2: Revisa si la base de datos devolvió la fila insertada
    console.log("💾 Fila guardada en BD:", resultado.rows[0]);

    res.status(200).json({
      message: 'Métricas guardadas con éxito',
      data: resultado.rows[0]
    });

  } catch (error) {
    console.error('🔥 Error SQL al guardar métricas:', error);
    res.status(500).json({ error: 'Error interno del servidor al guardar las métricas' });
  }
});


module.exports = router;