const pool = require('../db/connection');
const { consultarRAE } = require('./raeService');

/**
 * Servicio encargado de asegurar la integridad léxica del poema.
 * Procesa palabras en lotes limitados para evitar agotar cuotas de API.
 */
async function sincronizarDiccionarioPorPoema(poemaId) {
    const client = await pool.connect();
    const LIMITE_POR_SOLICITUD = 20; 

    try {
        // 1. Obtener palabras pendientes
        const res = await client.query(`
            SELECT DISTINCT p.original 
            FROM public.palabras p
            JOIN public.versos v ON p.verso_id = v.id
            JOIN public.estrofas e ON v.estrofa_id = e.id
            LEFT JOIN public.diccionario_palabras d ON p.palabra_id = d.id
            LEFT JOIN public.fallos_rae f ON p.original = f.texto
            WHERE e.poema_id = $1 
            AND d.rae IS NULL 
            AND f.texto IS NULL
            LIMIT $2`, [poemaId, LIMITE_POR_SOLICITUD]);

        if (res.rows.length === 0) {
            console.log(`[INFO] Diccionario completo para el poema ${poemaId}.`);
            return;
        }

        console.log(`[SYNC] Iniciando sincronización de ${res.rows.length} palabras para el poema ${poemaId}...`);

        // 2. Procesar palabras una a una
        for (const row of res.rows) {
            const palabra = row.original;
            console.log(`[PROCESANDO] Consultando RAE para: "${palabra}"`);
            
            try {
                const resultado = await consultarRAE(palabra);
                
                if (resultado.encontrado) {
                    const palabraNormalizada = palabra.toUpperCase().replace(/[.,;:!?"'()]/g, "");
                    
                    await client.query(
                        `INSERT INTO public.diccionario_palabras (texto, rae) 
                         VALUES ($1, $2) 
                         ON CONFLICT (texto) DO UPDATE SET rae = EXCLUDED.rae`,
                        [palabraNormalizada, JSON.stringify(resultado.datos)]
                    );
                    console.log(`[ÉXITO] Palabra "${palabraNormalizada}" guardada en BD.`);
                } else {
                    console.log(`[NOT_FOUND] "${palabra}" no encontrada en RAE. Marcando en fallos...`);
                    await client.query(
                        'INSERT INTO public.fallos_rae (texto) VALUES ($1) ON CONFLICT DO NOTHING', 
                        [palabra]
                    );
                }
            } catch (err) {
                if (err.message === "CUOTA_AGOTADA") {
                    console.warn("[ALERTA] Límite RAE alcanzado. Deteniendo sincronización...");
                    break; 
                }
                console.error(`[ERROR] Fallo inesperado con la palabra "${palabra}":`, err.message);
            }
        }
        console.log(`[INFO] Sincronización finalizada para el poema ${poemaId}.`);
        
    } catch (err) {
        console.error(`[CRITICAL] Error en sincronizarDiccionarioPorPoema (Poema ${poemaId}):`, err.message);
        throw err;
    } finally {
        client.release();
        console.log(`[INFO] Cliente de BD liberado para poema ${poemaId}.`);
    }
}

module.exports = { sincronizarDiccionarioPorPoema };