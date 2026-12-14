const express = require('express');
const cors = require('cors');
const app = express();
const port = 4000;

// 1. Configuración única y consolidada de CORS
// Esto soluciona los conflictos de cabeceras duplicadas
// En tu server.js, sustituye TU bloque de cors por ESTE, sin restricciones:
app.use(cors({
  origin: '*', // Permite CUALQUIER origen
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));
// Importación de rutas
const usersRoutes = require('./routes/users');
const poemaRoute = require('./routes/poema');
const autorRoute = require('./routes/poeta');
const palabraRoute = require('./routes/palabra');
const versoRoute = require('./routes/verso');
const estrofaRoute = require('./routes/estrofa');
const sitemapsRoute = require('./routes/sitemaps');


// 2. Middleware para leer JSON (debe ir después de CORS)
app.use(express.json());

// 3. Ruta de bienvenida
app.get('/', (req, res) => {
  res.send('Welcome to the REST API!');
});

// 4. Registro de rutas
app.use('/users', usersRoutes);
app.use('/poema', poemaRoute);
app.use('/poeta', autorRoute);
app.use('/palabra', palabraRoute);
app.use('/verso', versoRoute);
app.use('/estrofa', estrofaRoute);
app.use('/sitemap', sitemapsRoute);

// 5. Manejo de errores 404 (opcional pero recomendado)
app.use((req, res, next) => {
  res.status(404).json({ error: "Ruta no encontrada" });
});

// 6. Iniciar servidor
app.listen(port, () => {
  console.log(`Server is running on http://localhost:${port}`);
});