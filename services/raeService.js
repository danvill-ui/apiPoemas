/**
 * Servicio encargado exclusivamente de la comunicación con la API de la RAE.
 * Utiliza encodeURIComponent para manejar acentos y caracteres especiales.
 */
async function consultarRAE(palabra) {
    // 1. Limpieza y preparación segura de la palabra
    const wordClean = palabra.trim();
    const apiKey = process.env.RAE_API_KEY; // Asegúrate de tener esta variable configurada
    
    // 2. Construcción de la URL segura
    const url = `https://rae-api.com/api/words/${encodeURIComponent(wordClean)}?api_key=rae_live_1195cc50ca11a0b42dc83647abe7cdf20c9e3b4876f6f02ccee25bd07b690448`;
    
    try {
        const response = await fetch(url);
        
        // 3. Gestión de estados HTTP
        // 429: Límite de cuota superado
        if (response.status === 429) {
            throw new Error("CUOTA_AGOTADA");
        }

        // 404: Palabra no encontrada (No es un error, es un resultado válido)
        if (response.status === 404) {
            return { encontrado: false };
        }

        // Si la respuesta no es 200 OK, tratamos como no encontrada
        if (!response.ok) {
            console.error(`Error inesperado ${response.status} para: ${wordClean}`);
            return { encontrado: false };
        }

        // Éxito: retornamos los datos
        const data = await response.json();
        return { encontrado: true, datos: data };
        
    } catch (e) {
        // Relanzamos el error de CUOTA para que los servicios superiores decidan si parar o no
        if (e.message === "CUOTA_AGOTADA") throw e;
        
        console.error(`Error de conexión al consultar RAE para '${wordClean}':`, e.message);
        return { encontrado: false };
    }
}

module.exports = { consultarRAE };