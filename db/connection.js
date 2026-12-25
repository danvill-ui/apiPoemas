// db.js
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

const { Pool } = require('pg');

const host = process.env.HOSTDATABASE;
const port = Number(process.env.PORTDATABASE) || 5432;
const isPooler = typeof host === 'string' && host.includes('pooler.supabase.com');
const isProduction = process.env.NODE_ENV === 'production';

console.log('[db.js]', {
  nodeEnv: process.env.NODE_ENV,
  host,
  port,
  database: process.env.DATABASE,
  user: process.env.USERDATABASE,
  hasPass: Boolean(process.env.PASSDATABASE),
  ssl: isProduction || isPooler,
});

const pool = new Pool({
  user: process.env.USERDATABASE,
  host,
  database: process.env.DATABASE,
  password: process.env.PASSDATABASE,
  port,
  ssl: isProduction || isPooler ? { rejectUnauthorized: false } : false,
  max: isPooler ? 5 : 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

pool.on('error', (err) => {
  console.error('[db.js] Error en cliente idle:', err.message);
});

module.exports = pool;