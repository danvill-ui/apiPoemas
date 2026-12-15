const express = require('express');
const router = express.Router();
const pool = require('../db/connection'); // asegúrate que exporta Pool de pg

// Obtener todos los usuarios
router.get('/', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM usuarios');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).send('Error al obtener usuarios');
  }
});

// Obtener usuario por ID
router.get('/:id', async (req, res) => {
  const userId = parseInt(req.params.id);
  if (isNaN(userId)) {
    return res.status(400).send('ID de usuario inválido');
  }

  try {
    const result = await pool.query('SELECT * FROM usuarios WHERE id = $1', [userId]);
    if (result.rows.length > 0) {
      res.json(result.rows[0]);
    } else {
      res.status(404).send('Usuario no encontrado');
    }
  } catch (err) {
    console.error('Error al consultar la base de datos:', err);
    res.status(500).send('Error interno del servidor');
  }
});

// Login de usuario
router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    // Hacemos un LEFT JOIN para traer también los datos del autor/poeta vinculado
    const query = `
      SELECT 
        u.id AS user_id, 
        u.nombre AS user_nombre, 
        u.email, 
        a.id AS autor_id, 
        a.nombre AS autor_nombre,
        a.biografia
      FROM usuarios u
      LEFT JOIN autores a ON a.usuario_id = u.id
      WHERE u.email = $1 AND u.password = $2
    `;

    const result = await pool.query(query, [email, password]);

    if (result.rows.length > 0) {
      const row = result.rows[0];
      
      // Devolvemos el usuario junto con la información del poeta
      res.json({ 
        id: row.user_id, 
        name: row.user_nombre, 
        email: row.email,
        autor: row.autor_id ? {
          id: row.autor_id,
          nombre: row.autor_nombre,
          biografia: row.biografia
        } : null // Si no tiene poeta vinculado, devuelve null
      });
    } else {
      res.status(401).send('Credenciales inválidas');
    }
  } catch (err) {
    console.error(err);
    res.status(500).send('Error interno');
  }
});

router.post('/register', async (req, res) => {

  console.log(req)
  const { nombre, email, password } = req.body;

  try {
    // Generar hash de la contraseña
   // const hashedPassword = await bcrypt.hash(password, 10);
    console.log(req.body)
    // Insertar en la base de datos
    await pool.query(
      'INSERT INTO usuarios (nombre, email, password) VALUES ($1, $2, $3)',
      [nombre, email, password]
    );

    res.status(201).send('Usuario registrado correctamente');
  } catch (err) {
    console.error(err);
    res.status(500).send('Error al registrar usuario');
  }
});
// Login o Registro automático con Google
router.post('/google-login', async (req, res) => {
  const { email, name } = req.body;

  if (!email) {
    return res.status(400).json({ error: 'Email requerido' });
  }

  try {
    // 1. Buscamos si el usuario ya existe por su email (y traemos su autor si tiene)
    const selectQuery = `
      SELECT 
        u.id AS user_id, 
        u.nombre AS user_nombre, 
        u.email, 
        a.id AS autor_id, 
        a.nombre AS autor_nombre,
        a.biografia
      FROM usuarios u
      LEFT JOIN autores a ON a.usuario_id = u.id
      WHERE u.email = $1
    `;
    const existingUser = await pool.query(selectQuery, [email]);

    // 2. Si ya existe, devolvemos exactamente el mismo formato que /login
    if (existingUser.rows.length > 0) {
      const row = existingUser.rows[0];
      return res.json({
        id: row.user_id,
        name: row.user_nombre,
        email: row.email,
        autor: row.autor_id ? {
          id: row.autor_id,
          nombre: row.autor_nombre,
          biografia: row.biografia
        } : null
      });
    }

    // 3. Si NO existe, lo creamos en la tabla usuarios y devolvemos su nuevo ID
    // (Usamos un string aleatorio o null en password por si la columna tiene restricción NOT NULL)
    const dummyPassword = `google_oauth_${Date.now()}`;
    const insertQuery = `
      INSERT INTO usuarios (nombre, email, password) 
      VALUES ($1, $2, $3) 
      RETURNING id, nombre, email
    `;
    const newUserResult = await pool.query(insertQuery, [
      name || email.split('@')[0],
      email,
      dummyPassword
    ]);

    const newUser = newUserResult.rows[0];

    return res.status(201).json({
      id: newUser.id,
      name: newUser.nombre,
      email: newUser.email,
      autor: null // Al ser nuevo, aún no tiene perfil de autor vinculado
    });

  } catch (err) {
    console.error('Error en /google-login:', err);
    res.status(500).json({ error: 'Error interno al sincronizar con Google' });
  }
});

module.exports = router;
