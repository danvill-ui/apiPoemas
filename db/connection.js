// db.js
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
console.log('[db.js]', {
  nodeEnv: process.env.NODE_ENV,
  host: process.env.HOSTDATABASE,
  port: process.env.PORTDATABASE,
  database: process.env.DATABASE,
  user: process.env.USERDATABASE,
  hasPass: Boolean(process.env.PASSDATABASE),
});

const { Pool } = require('pg');

const isProduction = process.env.NODE_ENV === 'production';

const pool = new Pool({
  user: process.env.USERDATABASE,        // tu usuario de PostgreSQL
  host: process.env.HOSTDATABASE,       // servidor (localhost si es local)
  database: process.env.DATABASE,      // nombre de tu base de datos
  password: process.env.PASSDATABASE, // contraseña del usuario
  port: process.env.PORTDATABASE,        // puerto por defecto
  ssl: isProduction ? { rejectUnauthorized: false } : false            // puerto por defecto*/
});

module.exports = pool