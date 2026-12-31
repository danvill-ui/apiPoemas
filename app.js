const path = require('path');
const express = require('express');
const cors = require('cors');
const app = express();
const port = process.env.PORT || 4000;

app.set('trust proxy', 1);

// Orígenes permitidos (local + producción + variables de entorno)
// Normaliza envOrigins quitando barras finales por si acaso
const envOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const allowedOrigins = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'https://orfeo.io',
  'https://www.orfeo.io',
  ...envOrigins,
];

function normalizeOrigin(origin) {
  if (!origin) return '';
  return String(origin)
    .split(',')[0]
    .trim()
    .replace(/\/+$/, '');
}

// 1. CORS con credenciales para peticiones desde el frontend (Next.js)
const corsOptions = {
  origin(origin, callback) {
    // Permite peticiones sin Origin (curl, Postman, SSR/server-to-server)
    if (!origin) return callback(null, true);

    const normalizedOrigin = normalizeOrigin(origin);
    const isAllowed =
      allowedOrigins.includes(normalizedOrigin) ||
      /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(normalizedOrigin);

    if (isAllowed) {
      return callback(null, true);
    }

    const err = new Error(`Origen no permitido por CORS: ${normalizedOrigin}`);
    err.statusCode = 403;
    return callback(err);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
};

app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions));

// 2. Ruta estática para servir archivos subidos (avatares, etc.)
app.use(
  '/uploads',
  express.static(path.join(__dirname, 'uploads'), {
    setHeaders(res) {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    },
  })
);

// 3. Middleware para leer JSON
app.use(express.json());

// Importación de rutas
const usersRoutes = require('./routes/users');
const poemaRoute = require('./routes/poema');
const autorRoute = require('./routes/poeta');
const palabraRoute = require('./routes/palabra');
const versoRoute = require('./routes/verso');
const estrofaRoute = require('./routes/estrofa');
const sitemapsRoute = require('./routes/sitemaps');

// 4. Ruta de bienvenida
app.get('/', (req, res) => {
  res.send('Welcome to the REST API!');
});

// 5. Registro de rutas
app.use('/users', usersRoutes);
app.use('/poema', poemaRoute);
app.use('/poeta', autorRoute);
app.use('/palabra', palabraRoute);
app.use('/verso', versoRoute);
app.use('/estrofa', estrofaRoute);
app.use('/sitemap', sitemapsRoute);

// 6. Manejo de errores 404
app.use((req, res) => {
  res.status(404).json({ error: 'Ruta no encontrada' });
});

// 7. Manejo centralizado de errores (incluye CORS)
app.use((err, req, res, next) => {
  if (err && String(err.message || '').startsWith('Origen no permitido por CORS')) {
    return res.status(403).json({ error: err.message });
  }
  console.error('Error no controlado:', err);
  return res.status(err.statusCode || 500).json({ error: 'Error interno del servidor' });
});

// 8. Iniciar servidor
app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});