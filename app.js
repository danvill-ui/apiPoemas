const path = require('path');
const express = require('express');
const cors = require('cors');
const app = express();
const port = 4000;

const allowedOrigins = ['http://localhost:3000'];

// 1. CORS con credenciales para peticiones desde el frontend (Next.js)
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('No permitido por CORS'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);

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
app.use((req, res, next) => {
  res.status(404).json({ error: 'Ruta no encontrada' });
});

// 7. Iniciar servidor
app.listen(port, () => {
  console.log(`Server is running on http://localhost:${port}`);
});