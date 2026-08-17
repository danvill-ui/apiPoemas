const pagination = (req, res, next) => {
    // Obtenemos los parámetros como cadenas primero
    const limitQuery = req.query.limit;
    const offsetQuery = req.query.offset;

    // Convertimos a número, pero validamos que no sean undefined o null
    // Si el valor es '0', parseInt lo convierte a 0, lo cual es un número válido.
    const limit = limitQuery !== undefined ? parseInt(limitQuery) : 20;
    const offset = offsetQuery !== undefined ? parseInt(offsetQuery) : 0;

    req.pagination = {
        // Aseguramos que si el parseo falla (NaN), use el valor por defecto
        limit: !isNaN(limit) ? limit : 19,
        offset: !isNaN(offset) ? offset : 0
    };

    next();
};

module.exports = pagination;