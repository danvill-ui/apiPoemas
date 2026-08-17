// dbHelper.js
const pool = require('./connection'); // Apunta a tu archivo de conexión

const queryConPaginacion = async (text, params = [], pagination = {}) => {
    const limit = pagination.limit ?? 19;
    const offset = pagination.offset ?? 0;

    // Ejecutamos el conteo de una forma más segura
    const countQuery = `SELECT COUNT(*) FROM (${text}) AS subquery`;
    const countResult = await pool.query(countQuery, params);
    const totalItems = parseInt(countResult.rows[0].count);

    // Ejecutamos los datos
    const dataText = `${text} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    const dataResult = await pool.query(dataText, [...params, limit, offset]);

    return {
        data: dataResult.rows,
        meta: { totalItems, totalPages: Math.ceil(totalItems / limit), currentPage: Math.floor(offset / limit) + 1, limit }
    };
};

module.exports = { queryConPaginacion };