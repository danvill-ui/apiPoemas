const express = require('express');
const router = express.Router();
const pool = require('../db/connection'); // asegúrate que exporta Pool de pg
const path = require('path');
const multer = require('multer');
const bcrypt = require('bcryptjs'); // o 'bcrypt'
const { createClient } = require('@supabase/supabase-js');

const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/svg+xml'];
const SUPABASE_BUCKET = process.env.SUPABASE_AVATARS_BUCKET || 'avatares';

const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
    : null;

const uploadAvatar = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2 MB máx.
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      return cb(new Error('Formato no permitido. Solo se permiten JPG, PNG y SVG'));
    }
    cb(null, true);
  },
});

function normalizarRol(rol) {
  const limpio = String(rol || '').trim().toLowerCase();
  return limpio === 'admin' ? 'admin' : 'usuario';
}

// Obtener ficha de autor vinculada al usuario
router.get('/me/autor', async (req, res) => {
  const usuarioId = parseInt(req.query.usuarioId, 10);
  if (isNaN(usuarioId)) {
    return res.status(400).json({ error: 'usuarioId inválido' });
  }

  try {
    const result = await pool.query(
      'SELECT * FROM public.autores WHERE usuario_id = $1',
      [usuarioId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ autor: null });
    }

    return res.json({ autor: result.rows[0] });
  } catch (err) {
    console.error('Error en GET /me/autor:', err);
    return res.status(500).json({ error: 'Error al obtener el autor' });
  }
});

// Crear o actualizar ficha de autor vinculada a usuario_id
router.put('/me/autor', async (req, res) => {
  console.log('PUT /me/autor recibido con body:', req.body);
  const usuarioId = parseInt(req.body.usuario_id, 10);
  const nombre = String(req.body.nombre || '').trim();

  if (isNaN(usuarioId)) {
    return res.status(400).json({ error: 'usuario_id inválido' });
  }
  if (!nombre) {
    return res.status(400).json({ error: 'El nombre del autor es obligatorio' });
  }

  console.log('biografia recibida:', req.body.biografia);
  const imagenUrl = req.body.imagen_url ? String(req.body.imagen_url).trim() : null;
  const biografia = req.body.biografia ? String(req.body.biografia).trim() : null;
  const biografiaResumen = req.body.biografia_resumen
    ? String(req.body.biografia_resumen).trim()
    : null;
  const biografiaCompleta = req.body.biografia_completa
    ? String(req.body.biografia_completa).trim()
    : null;
  const fechaNacimiento = req.body.fecha_nacimiento || null;
  const fechaFallecimiento = req.body.fecha_fallecimiento || null;
  const nacionalidadId = req.body.nacionalidad_id
    ? String(req.body.nacionalidad_id).trim()
    : null;
  const wikidataId = req.body.wikidata_id ? String(req.body.wikidata_id).trim() : null;

  try {
    const query = `
      INSERT INTO public.autores (
        usuario_id,
        nombre,
        imagen_url,
        biografia,
        biografia_resumen,
        biografia_completa,
        fecha_nacimiento,
        fecha_fallecimiento,
        nacionalidad_id,
        wikidata_id
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (usuario_id)
      DO UPDATE SET
        nombre = EXCLUDED.nombre,
        imagen_url = EXCLUDED.imagen_url,
        biografia = EXCLUDED.biografia,
        biografia_resumen = EXCLUDED.biografia_resumen,
        biografia_completa = EXCLUDED.biografia_completa,
        fecha_nacimiento = EXCLUDED.fecha_nacimiento,
        fecha_fallecimiento = EXCLUDED.fecha_fallecimiento,
        nacionalidad_id = EXCLUDED.nacionalidad_id,
        wikidata_id = EXCLUDED.wikidata_id
      RETURNING *
    `;

    const result = await pool.query(query, [
      usuarioId,
      nombre,
      imagenUrl,
      biografia,
      biografiaResumen,
      biografiaCompleta,
      fechaNacimiento,
      fechaFallecimiento,
      nacionalidadId,
      wikidataId,
    ]);

    return res.json({ autor: result.rows[0] });
  } catch (err) {
    console.error('Error en PUT /me/autor:', err);
    return res.status(500).json({ error: 'Error al guardar el autor' });
  }
});

// Subir avatar a Supabase Storage y guardar la URL pública en public.autores.imagen_url
router.post('/me/avatar', uploadAvatar.single('avatar'), async (req, res) => {
  const usuarioId = parseInt(req.body.usuario_id, 10);
  if (isNaN(usuarioId)) {
    return res.status(400).json({ error: 'usuario_id inválido' });
  }
  if (!req.file) {
    return res.status(400).json({ error: 'No se recibió ninguna imagen' });
  }
  if (!supabase) {
    return res.status(500).json({
      error: 'Falta configurar SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY en el servidor',
    });
  }

  const ext = path.extname(req.file.originalname || '').toLowerCase();
  const safeExt = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext)
    ? ext
    : '.png';
  const objectPath = `autor-${usuarioId}-${Date.now()}${safeExt}`;

  try {
    const { error: uploadError } = await supabase.storage
      .from(SUPABASE_BUCKET)
      .upload(objectPath, req.file.buffer, {
        contentType: req.file.mimetype,
        upsert: true,
      });

    if (uploadError) {
      console.error('Error subiendo avatar a Supabase Storage:', uploadError);
      return res.status(500).json({
        error: 'No se pudo subir la imagen a Storage',
        detalle: uploadError.message,
      });
    }

    const { data: urlData } = supabase.storage
      .from(SUPABASE_BUCKET)
      .getPublicUrl(objectPath);

    const publicUrl = urlData?.publicUrl;
    if (!publicUrl) {
      return res.status(500).json({ error: 'No se pudo obtener la URL pública del avatar' });
    }

    const result = await pool.query(
      `
        INSERT INTO public.autores (usuario_id, nombre, imagen_url)
        VALUES ($1, COALESCE((SELECT nombre FROM public.autores WHERE usuario_id = $1), 'Autor'), $2)
        ON CONFLICT (usuario_id)
        DO UPDATE SET imagen_url = EXCLUDED.imagen_url
        RETURNING *
      `,
      [usuarioId, publicUrl]
    );

    return res.status(200).json({
      imagen_url: publicUrl,
      autor: result.rows[0],
    });
  } catch (err) {
    console.error('Error en POST /me/avatar:', err);
    return res.status(500).json({ error: 'Error al guardar el avatar' });
  }
});

// Obtener todos los usuarios (sin exponer contraseñas)
router.get('/', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, nombre, email, COALESCE(rol, 'usuario') AS rol, auth_provider
       FROM usuarios`
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).send('Error al obtener usuarios');
  }
});

// Obtener usuario por ID (sin exponer contraseñas)
router.get('/:id', async (req, res) => {
  const userId = parseInt(req.params.id, 10);
  if (isNaN(userId)) {
    return res.status(400).send('ID de usuario inválido');
  }

  try {
    const result = await pool.query(
      `SELECT id, nombre, email, COALESCE(rol, 'usuario') AS rol, auth_provider
       FROM usuarios
       WHERE id = $1`,
      [userId]
    );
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
  const email = typeof req.body?.email === 'string'
    ? req.body.email.trim().toLowerCase()
    : '';
  const password = typeof req.body?.password === 'string'
    ? req.body.password
    : '';

  if (!email || !password) {
    return res.status(400).json({ error: 'Email y contraseña obligatorios' });
  }

  try {
    const query = `
      SELECT 
        u.id AS user_id, 
        u.nombre AS user_nombre, 
        u.email,
        u.password,
        COALESCE(u.rol, 'usuario') AS rol,
        a.id AS autor_id, 
        a.nombre AS autor_nombre,
        a.biografia
      FROM usuarios u
      LEFT JOIN autores a ON a.usuario_id = u.id
      WHERE LOWER(TRIM(u.email)) = $1
      LIMIT 1
    `;

    const result = await pool.query(query, [email]);

    if (result.rows.length === 0) {
      return res.status(401).send('Credenciales inválidas');
    }

    const row = result.rows[0];
    if (!row.password) {
      return res.status(401).send('Credenciales inválidas');
    }

    const isValidPassword = await bcrypt.compare(password, row.password);
    if (!isValidPassword) {
      return res.status(401).send('Credenciales inválidas');
    }

    const rol = normalizarRol(row.rol);

    return res.json({
      id: row.user_id,
      name: row.user_nombre,
      email: row.email,
      rol,
      autor: row.autor_id
        ? {
            id: row.autor_id,
            nombre: row.autor_nombre,
            biografia: row.biografia,
          }
        : null,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).send('Error interno');
  }
});

router.post('/register', async (req, res) => {
  const reqId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  console.log(`[register ${reqId}] IN`, {
    hasBody: Boolean(req.body),
    keys: req.body ? Object.keys(req.body) : [],
    nombreType: typeof req.body?.nombre,
    email: typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : null,
    passwordLen: typeof req.body?.password === 'string' ? req.body.password.length : null,
  });

  const rawNombre = typeof req.body?.nombre === 'string' ? req.body.nombre.trim() : '';
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!email || !password) {
    console.warn(`[register ${reqId}] 400: faltan email o password`);
    return res.status(400).json({ error: 'Email y contraseña obligatorios', reqId });
  }

  const nombreFinal = rawNombre || email.split('@')[0];

  try {
    const passwordHash = await bcrypt.hash(password, 10);

    const insertQuery = `
      INSERT INTO public.usuarios (nombre, email, password, password_hash, auth_provider)
      VALUES ($1, $2, $3, $4, 'local')
      RETURNING id, nombre, email, auth_provider, COALESCE(rol, 'usuario') AS rol
    `;

    console.log(`[register ${reqId}] QUERY_START`, {
      email,
      nombreFinal,
      hashPrefix: passwordHash.slice(0, 7),
    });

    const result = await pool.query(insertQuery, [
      nombreFinal,
      email,
      passwordHash,
      passwordHash,
    ]);

    console.log(`[register ${reqId}] OK`, { userId: result.rows[0]?.id });

    return res.status(201).json({
      message: 'Usuario registrado correctamente',
      user: result.rows[0],
    });
  } catch (err) {
    console.error(`[register ${reqId}] CATCH`, {
      name: err?.name,
      message: err?.message,
      code: err?.code,
      errno: err?.errno,
      detail: err?.detail,
      schema: err?.schema,
      table: err?.table,
      column: err?.column,
      constraint: err?.constraint,
      stack: err?.stack,
    });

    if (err?.code === '23505') {
      return res.status(409).json({ error: 'Ese correo electrónico ya está registrado', reqId });
    }

    if (err?.code === '23502') {
      return res.status(400).json({
        error: `Falta el campo obligatorio: ${err?.column || 'desconocido'}`,
        reqId,
      });
    }

    if (err?.code === '23514') {
      return res.status(400).json({
        error: `Violación de restricción (${err?.constraint || 'CHECK'})`,
        reqId,
      });
    }

    return res.status(500).json({
      error: 'Error al registrar usuario',
      reqId,
      debug: process.env.NODE_ENV !== 'production' ? err?.message : undefined,
    });
  }
});

// Login o Registro automático con Google
router.post('/google-login', async (req, res) => {
  const email = typeof req.body?.email === 'string'
    ? req.body.email.trim().toLowerCase()
    : '';
  const name = req.body?.name;

  if (!email) {
    return res.status(400).json({ error: 'Email requerido' });
  }

  try {
    const selectQuery = `
      SELECT 
        u.id AS user_id, 
        u.nombre AS user_nombre, 
        u.email,
        COALESCE(u.rol, 'usuario') AS rol,
        a.id AS autor_id, 
        a.nombre AS autor_nombre,
        a.biografia
      FROM usuarios u
      LEFT JOIN autores a ON a.usuario_id = u.id
      WHERE LOWER(TRIM(u.email)) = $1
      LIMIT 1
    `;
    const existingUser = await pool.query(selectQuery, [email]);

    if (existingUser.rows.length > 0) {
      const row = existingUser.rows[0];
      return res.json({
        id: row.user_id,
        name: row.user_nombre,
        email: row.email,
        rol: normalizarRol(row.rol),
        autor: row.autor_id
          ? {
              id: row.autor_id,
              nombre: row.autor_nombre,
              biografia: row.biografia,
            }
          : null,
      });
    }

    const dummyPassword = `google_oauth_${Date.now()}`;
    const insertQuery = `
      INSERT INTO usuarios (nombre, email, password, auth_provider) 
      VALUES ($1, $2, $3, 'google') 
      RETURNING id, nombre, email, COALESCE(rol, 'usuario') AS rol
    `;
    const newUserResult = await pool.query(insertQuery, [
      name || email.split('@')[0],
      email,
      dummyPassword,
    ]);

    const newUser = newUserResult.rows[0];

    return res.status(201).json({
      id: newUser.id,
      name: newUser.nombre,
      email: newUser.email,
      rol: normalizarRol(newUser.rol),
      autor: null,
    });
  } catch (err) {
    console.error('Error en /google-login:', err);
    res.status(500).json({ error: 'Error interno al sincronizar con Google' });
  }
});

module.exports = router;