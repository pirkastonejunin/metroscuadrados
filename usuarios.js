// --------------------------------------------------------------------------
// Usuarios y roles — control de acceso configurable para el personal de
// oficina/administración.
//
// Reemplaza la contraseña única compartida (OBRAS_ADMIN_PASSWORD) que hasta
// ahora usaban por igual obras.js y visitas.js, por usuarios con nombre de
// usuario y contraseña propios, cada uno con un rol asignado. Un rol es
// simplemente una lista de "módulos" habilitados (ver MODULOS acá abajo) —
// el panel de Usuarios (public/admin-usuarios.html) permite crear los roles
// que hagan falta y tildar a qué módulos entra cada uno.
//
// Colocadores NO pasan por acá — siguen entrando con su PIN (ver
// authColocador en obras.js), que ya es en sí un mecanismo de login propio.
//
// Vendedores SÍ pasan por acá (a partir de la ronda "sistema completo"):
// cada vendedor tiene su propio usuario/contraseña, vinculado a su registro
// de la colección visitas_vendedores mediante el campo `vendedorId` del
// usuario. Reemplaza la selección de una lista sin contraseña que se usaba
// antes en public/vendedor.html — las rutas /api/visitas/vendedor/:vendedorId/*
// ahora exigen [authUsuario, requiereVendedorPropio] (ver más abajo), en vez
// de confiar ciegamente en el vendedorId que venga en la URL.
//
// Colecciones nuevas:
//   - usuarios : { nombre, usuario (login, único, en minúsculas), passwordHash,
//                  rolId, activo, vendedorId (ObjectId opcional, si esta
//                  cuenta es de un vendedor — referencia a visitas_vendedores),
//                  createdAt, updatedAt }
//   - roles    : { nombre, modulos: [String], protegido (bool), createdAt,
//                  updatedAt }
//
// MÓDULOS: registro único acá abajo (MODULOS). Agregar un módulo nuevo más
// adelante es: (1) sumar una entrada acá, (2) usar requiereModulo('esaClave')
// en las rutas de ese módulo nuevo. El rol "Administrador" (protegido) tiene
// SIEMPRE todos los módulos, incluidos los que se agreguen a futuro, sin
// tener que volver a tocarlo — así no hace falta migrar nada cada vez que
// se suma un módulo.
//
// Nota sobre "Calendario": no es un módulo propio acá — /calendario.html
// combina datos de Visitas y de Obras (llama a endpoints de los dos), así
// que un rol necesita AMBOS módulos para verlo completo. No tendría sentido
// un módulo "calendario" separado mientras no tenga sus propios endpoints.
//
// Migración: en el primer login (si todavía no existe ningún usuario), se
// crea automáticamente el rol "Administrador" (protegido) y un usuario
// "admin" con la contraseña que ya tenía OBRAS_ADMIN_PASSWORD — así nadie
// queda afuera al desplegar esto. Desde ahí ese usuario puede crear el
// resto del personal con su propio usuario y contraseña, y renombrar o
// desactivar "admin" si quiere (el sistema no deja desactivar/borrar al
// último usuario activo que administra usuarios y roles).
//
// --------------------------------------------------------------------------
// ORGANIZACIONES (multi-tenant, 24/9/2026) — soporte para franquiciados que
// usan el mismo sistema con los mismos módulos, pero con sus propios datos
// (visitas, obras, oportunidades CRM, etc) sin verse entre sí.
//
// Colección nueva:
//   - organizaciones : { nombre, tiendanubeStoreId (String opcional — si no
//                        está, esa organización usa la tienda real de
//                        Piedra Negra para el Cotizador), activa,
//                        createdAt, updatedAt }
//
// El usuario pasa a tener `orgIds: [ObjectId]` (antes no existía el
// concepto) — normalmente uno solo, pero soporta varios por si una misma
// persona necesita operar más de una organización (ej. alguien de Piedra
// Negra dando soporte a un franquiciado). Solo el rol protegido
// (Administrador general de Piedra Negra) puede crear/editar organizaciones
// y puede además "ver todas" sin elegir una — cualquier otro usuario
// necesita al menos una organización asignada para poder usar el resto de
// la app.
//
// Cómo se elige CON QUÉ organización se está trabajando en cada request:
// el frontend manda el id elegido en el header `x-org-id` (mismo patrón que
// ya usa `x-admin-token`), guardado en localStorage junto al token. Si el
// usuario tiene una sola organización, el frontend ni pregunta — la manda
// siempre. Si tiene varias, muestra un selector. El rol protegido puede
// mandar `x-org-id: todas` para ver todo sin filtrar (reportes globales),
// o el id de una organización puntual para pararse "adentro" de esa
// franquicia. `resolverOrg` (más abajo) valida todo esto y deja el
// resultado en `req.orgId` (un ObjectId, o null si es protegido viendo
// "todas"); `filtroOrg(req)` da el objeto para mezclar en cualquier query
// de Mongo de los otros módulos (visitas.js, obras.js, crm.js,
// notificaciones.js).
//
// Migración de datos viejos: los documentos creados antes de esto no tienen
// `orgId`. En vez de una migración manual, cada módulo de datos hace un
// backfill perezoso (una sola vez por proceso) que les asigna la
// organización por defecto ("Piedra Negra", creada sola si no existe —
// ver `asegurarOrgPorDefecto`) — así nada queda "sin organización" sin
// tocar nada a mano.
// --------------------------------------------------------------------------

const express = require('express');
const crypto = require('crypto');
const { MongoClient, ObjectId } = require('mongodb');
// Calendario propio (3/10/2026, pedido de Mato: cuando un presupuesto
// queda "en seguimiento" con una fecha, el recordatorio se guarda en el
// calendario de Google del usuario que lo está cargando, mismo mecanismo
// que ya usan vendedores/colocadores — ver google-calendar.js).
const googleCalendar = require('./google-calendar');

const router = express.Router();

const DB_NAME = 'calculadora_m2';

let mongoClient;
let mongoConectando = null;
async function getDb() {
  if (!mongoClient) {
    // Carrera de conexión (4/10/2026, ver compras.js): se guarda la
    // conexión EN CURSO para que los requests simultáneos de un proceso
    // recién arrancado esperen la misma, en vez de usar un cliente que
    // todavía no terminó de conectar.
    if (!mongoConectando) {
      const nuevoCliente = new MongoClient(process.env.MONGODB_URI);
      mongoConectando = nuevoCliente.connect().then(
        () => { mongoClient = nuevoCliente; mongoConectando = null; },
        (e) => { mongoConectando = null; throw e; }
      );
    }
    await mongoConectando;
  }
  return mongoClient.db(DB_NAME);
}
async function conReintento(fn) {
  try {
    return await fn();
  } catch (e) { if (!require('./reintento').reintentable(e)) throw e;
        mongoClient = null; // fuerza reconexión, mismo patrón que el resto de la app
    return await fn();
  }
}
function toObjectId(id) { try { return new ObjectId(id); } catch (e) { return null; } }
function err(status, message) { const e = new Error(message); e.status = status; return e; }
function normalizarTexto(v) { return v == null ? '' : String(v).trim(); }

// ---------------------------------------------------------------------
// Módulos
// ---------------------------------------------------------------------
const MODULOS = [
  { key: 'visitas', label: 'Visitas', descripcion: 'Alta de visitas, presupuestos, confirmar obra, reportes de embudo.' },
  { key: 'crm', label: 'CRM y Bot de WhatsApp', descripcion: 'Pantalla CRM (leads entrantes de WhatsApp, oportunidades y campañas) y el Bot de WhatsApp. Quien ya tiene Visitas también lo ve.' },
  { key: 'obras', label: 'Obras', descripcion: 'Asignar colocador, seguimiento de tareas, reportes de m² y pago.' },
  { key: 'costos', label: 'Costos de Producción', descripcion: 'Insumos con costo variable en el tiempo, recetas por producto (por unidad o por m²) y cálculo de costo de producción.' },
  { key: 'fabrica', label: 'Producción — Carga de fábrica', descripcion: 'Carga diaria de lo fabricado (productos y paquetes) para generar el ingreso de stock a Dux. Pensado para el personal de fábrica — no da acceso al resto de Costos de Producción.' },
  { key: 'productos', label: 'Productos', descripcion: 'Catálogo maestro de productos (nombre, SKU, rubro, precio) — base para ir migrando Ventas, Stock, Compras y Facturación desde Dux a este sistema.' },
  { key: 'clientes', label: 'Clientes', descripcion: 'Registro maestro de clientes (datos personales, facturación y contacto) — base para ir migrando Ventas, Cta. Cte. y Facturación desde Dux a este sistema.' },
  { key: 'proveedores', label: 'Proveedores', descripcion: 'Registro maestro de proveedores (datos generales, fiscales, bancarios y de contacto) — base para ir migrando Compras y Cta. Cte. desde Dux a este sistema.' },
  { key: 'stock', label: 'Stock', descripcion: 'Depósitos, movimientos de stock (ingresos, egresos, transferencias) y existencias actuales por producto, sobre el catálogo de Productos.' },
  { key: 'ventas', label: 'Ventas', descripcion: 'Registro interno de ventas (sin facturación electrónica AFIP todavía): cliente, productos, entrega con descuento de stock y cobros. Base para ir migrando Ventas desde Dux a este sistema.' },
  { key: 'compras', label: 'Compras', descripcion: 'Registro interno de compras a proveedores (sin facturación electrónica AFIP todavía): proveedor, productos, recepción con ingreso de stock y pagos. Base para ir migrando Compras desde Dux a este sistema.' },
  { key: 'pedidos_proveedor', label: 'Pedidos a proveedor', descripcion: 'Anotar lo que hay que pedir a los proveedores (cliente, proveedor, producto y cantidad) y ver la lista de pendientes para hacer el pedido. No mueve stock ni saldos: es solo el aviso de qué pedir.' },
  { key: 'gastos', label: 'Gastos', descripcion: 'Erogaciones no vinculadas a productos (alquileres, servicios, honorarios, etc.): proveedor, concepto de gasto, comprobante y pagos — sin impacto en stock, a diferencia de Compras.' },
  { key: 'tesoreria', label: 'Tesorería', descripcion: 'Cajas, bancos, movimientos y cheques (de terceros y propios) — adónde van los cobros de Ventas y los pagos de Compras y Gastos.' },
  { key: 'fiscal', label: 'Fiscal', descripcion: 'Conexión con ARCA (certificado, punto de venta), autorización de facturas electrónicas (CAE), consulta de CUIT, Libro IVA Ventas/Compras y reporte de percepciones y retenciones.' },
  { key: 'cotizador', label: 'Cotizador', descripcion: 'Armar presupuestos con el cotizador y, si además tiene el rol para eso, configurar tipos de obra, catálogos y tarifas. Aplica solo a la tienda real de Piedra Negra — las demás tiendas que usan la app siguen sin login.' },
  { key: 'tablero', label: 'Tablero de inicio (embudo comercial)', descripcion: 'La pantalla de inicio pasa a mostrar el embudo (CRM, visitas, presupuestos y ventas con % de efectividad) con filtros de fecha y el calendario, y se ocultan los accesos. Muestra los números de todo el equipo de la sucursal y se puede filtrar por vendedor.' },
  { key: 'tablero_facturacion', label: 'Tablero de facturación por sucursal', descripcion: 'Comparativa entre sucursales de facturación, cobros y pagos, posición fiscal (IVA ventas menos IVA compras) y saldos de deuda (por cobrar menos por pagar). Cada usuario ve las sucursales que tiene asignadas.' },
  { key: 'sueldos', label: 'Sueldos', descripcion: 'Legajo de empleados con su sector, carga mensual del costo laboral (sueldo, adicionales, aguinaldo, cargas sociales y descuentos), adelantos y pago de sueldos desde Tesorería. Alimenta el Estado de resultados.' },
  { key: 'informe_ventas', label: 'Informe de ventas', descripcion: 'Informe detallado de ventas del menú Reportes: filtros por fecha, vendedor, cliente, producto y rubro; agrupado por cliente, vendedor, producto o rubro, o comprobante por comprobante; exportable a Excel. Muestra la sucursal elegida arriba.' },
  { key: 'informe_resultados', label: 'Estado de resultados', descripcion: 'Estado de resultados del menú Reportes: ventas netas menos costo de mercadería menos gastos, mes a mes, de la sucursal elegida o de todas las asignadas; exportable a Excel.' },
  { key: 'informe_deudores', label: 'Informe de deudores', descripcion: 'Informe del menú Reportes con lo que te deben los clientes: saldo pendiente de cobro por cliente o comprobante, con antigüedad de la deuda (0-30, 31-60, 61-90 y más de 90 días); exportable a Excel.' },
  { key: 'informe_proveedores', label: 'Informe de proveedores', descripcion: 'Informe del menú Reportes con lo que debés a los proveedores: saldo pendiente de pago de Compras y Gastos por proveedor o comprobante, con antigüedad de la deuda; exportable a Excel.' },
  { key: 'notificaciones', label: 'Notificaciones personales', descripcion: 'Elegir qué alertas (vencimientos de cheques, recordatorios, stock, etc.) recibe el propio usuario en la campanita. No da acceso al resto de Configuración.' },
  { key: 'usuarios', label: 'Configuración', descripcion: 'Usuarios, roles, organizaciones, vendedores, colocadores y notificaciones. Dárselo con cuidado.' }
];
const MODULOS_KEYS = MODULOS.map(m => m.key);

// ---------------------------------------------------------------------
// Contraseñas — scrypt con salt propio por usuario, sin dependencias nuevas.
// ---------------------------------------------------------------------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verificarPassword(password, almacenado) {
  if (!almacenado || typeof almacenado !== 'string' || !almacenado.includes(':')) return false;
  const [salt, hash] = almacenado.split(':');
  let hashIntentado;
  try { hashIntentado = crypto.scryptSync(String(password), salt, 64).toString('hex'); }
  catch (e) { return false; }
  try { return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(hashIntentado, 'hex')); }
  catch (e) { return false; }
}

// ---------------------------------------------------------------------
// Sesión — mismo esquema (payload + firma HMAC, en base64) que ya usa
// obras.js para el token del colocador, con un "namespace" propio en la
// firma para que un token de usuario nunca valide como token de colocador
// ni viceversa aunque compartan el mismo OBRAS_TOKEN_SECRET.
// ---------------------------------------------------------------------
if (!process.env.OBRAS_TOKEN_SECRET) console.error('[seguridad] Falta OBRAS_TOKEN_SECRET en las variables de entorno: las sesiones se firman con una clave por defecto. Cargala en Render.');
function hmac(data) {
  const secret = process.env.OBRAS_TOKEN_SECRET || 'cambiar-este-secreto';
  return crypto.createHmac('sha256', secret).update('usuario.' + data).digest('hex');
}
// Sesiones (auditoría 3/11/2026, etapa 4): cada login crea una sesión en la colección `sesiones` (dura 30 días y se renueva sola
// mientras se use). El token lleva el id de la sesión, así se puede cerrar desde otro lado ("cerrar sesión en ese celular").
// Los tokens viejos (sin sesión, de antes de este cambio) siguen valiendo hasta LEGACY_HASTA, para no sacar a todos de golpe.
const SESION_DIAS = 30;
const LEGACY_HASTA = new Date('2026-11-17T00:00:00-03:00');
const INACTIVIDAD_MS = 3 * 60 * 60 * 1000;
function crearToken(usuarioId, sesionId) {
  const payload = `${usuarioId}.${Date.now()}.${sesionId}`;
  return Buffer.from(payload).toString('base64') + '.' + hmac(payload);
}
// Devuelve { usuarioId, issuedAt, sid } (sid null en tokens viejos) o null si la firma no cierra.
function verificarToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const idx = token.lastIndexOf('.');
  const payloadB64 = token.slice(0, idx);
  const firma = token.slice(idx + 1);
  let payload;
  try { payload = Buffer.from(payloadB64, 'base64').toString('utf8'); } catch (e) { return null; }
  if (hmac(payload) !== firma) return null;
  const [usuarioId, issuedAtStr, sid] = payload.split('.');
  const issuedAt = Number(issuedAtStr);
  if (!usuarioId || !issuedAt) return null;
  if (!sid) {
    const CIENTO_OCHENTA_DIAS_MS = 180 * 24 * 60 * 60 * 1000;
    if (Date.now() - issuedAt > CIENTO_OCHENTA_DIAS_MS || Date.now() > LEGACY_HASTA.getTime()) return null; // token viejo: vencido
  }
  return { usuarioId, issuedAt, sid: sid || null };
}
let indicesSesionesListos = false;
function asegurarIndicesSesiones(db) {
  if (indicesSesionesListos) return; indicesSesionesListos = true;
  db.collection('sesiones').createIndex({ expira: 1 }, { expireAfterSeconds: 7 * 86400, name: 'ttl_expira' }).catch(() => {});
  db.collection('sesiones').createIndex({ usuarioId: 1, ultimoUso: -1 }).catch(() => {});
}
function dispositivoDe(req) {
  const ua = String(req.headers['user-agent'] || '');
  const so = /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Otro dispositivo';
  const nav = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '';
  return (nav ? nav + ' en ' : '') + so;
}
async function crearSesion(db, req, usuarioId) {
  asegurarIndicesSesiones(db);
  const ahora = new Date();
  const r = await db.collection('sesiones').insertOne({ usuarioId, creada: ahora, ultimoUso: ahora, expira: new Date(ahora.getTime() + SESION_DIAS * 864e5), dispositivo: dispositivoDe(req), ip: ipDe(req), revocada: false });
  return r.insertedId;
}

// ---------------------------------------------------------------------
// Bootstrap perezoso: si no hay ningún usuario cargado todavía, crea el rol
// Administrador y (si OBRAS_ADMIN_PASSWORD está configurada) un usuario
// "admin" con esa misma contraseña, para no dejar a nadie afuera la
// primera vez que corre este código.
// ---------------------------------------------------------------------
async function asegurarBootstrap(db) {
  const hayUsuarios = await db.collection('usuarios').countDocuments({}, { limit: 1 });
  if (hayUsuarios) return;

  let rolAdmin = await db.collection('roles').findOne({ protegido: true });
  if (!rolAdmin) {
    const r = await db.collection('roles').insertOne({
      nombre: 'Administrador',
      modulos: MODULOS_KEYS, // informativo nomás — protegido ya implica TODOS, incluidos los futuros
      protegido: true,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    rolAdmin = { _id: r.insertedId };
  }

  const passInicial = process.env.OBRAS_ADMIN_PASSWORD;
  if (!passInicial) return; // sin contraseña vieja que migrar, no hay con qué crear el usuario inicial
  await db.collection('usuarios').insertOne({
    nombre: 'Administrador',
    usuario: 'admin',
    passwordHash: hashPassword(passInicial),
    rolId: rolAdmin._id,
    activo: true,
    createdAt: new Date(),
    updatedAt: new Date()
  });
}

// ---------------------------------------------------------------------
// Organizaciones — creada sola la primera vez que hace falta (mismo
// espíritu que asegurarBootstrap), así ningún dato viejo queda "sin
// organización" y no hace falta un script de migración aparte.
// ---------------------------------------------------------------------
const NOMBRE_ORG_POR_DEFECTO = 'Piedra Negra';
let orgPorDefectoIdCache = null;
async function asegurarOrgPorDefecto(db) {
  if (orgPorDefectoIdCache) return orgPorDefectoIdCache;
  let org = await db.collection('organizaciones').findOne({ nombre: NOMBRE_ORG_POR_DEFECTO });
  if (!org) {
    const r = await db.collection('organizaciones').insertOne({
      nombre: NOMBRE_ORG_POR_DEFECTO,
      tiendanubeStoreId: null,
      activa: true,
      createdAt: new Date(),
      updatedAt: new Date()
    });
    org = { _id: r.insertedId };
  }
  orgPorDefectoIdCache = org._id;
  return org._id;
}

async function usuarioConRol(db, usuarioId) {
  const usuario = await db.collection('usuarios').findOne({ _id: toObjectId(usuarioId) });
  if (!usuario) return null;
  const rol = await db.collection('roles').findOne({ _id: usuario.rolId });
  return { usuario, rol };
}

// req.usuario = { _id, nombre, usuario, rol: { _id, nombre, modulos, protegido } }
async function authUsuario(req, res, next) {
  try {
    const token = req.headers['x-admin-token'];
    const tk = verificarToken(token);
    if (!tk) return res.status(401).json({ error: 'Sesión inválida o vencida, iniciá sesión de nuevo' });
    const usuarioId = tk.usuarioId;
    const db = await getDb();
    const datos = await conReintento(() => usuarioConRol(db, usuarioId));
    if (!datos || !datos.usuario.activo) return res.status(401).json({ error: 'Usuario inactivo o inexistente' });
    // "Cerrar todas las sesiones" deja una marca: lo anterior a ella no vale (incluye los tokens viejos sin sesión).
    if (datos.usuario.sesionesDesde && tk.issuedAt < new Date(datos.usuario.sesionesDesde).getTime()) return res.status(401).json({ error: 'Sesión cerrada, iniciá sesión de nuevo' });
    if (tk.sid) {
      const sesion = await conReintento(() => db.collection('sesiones').findOne({ _id: toObjectId(tk.sid), usuarioId: datos.usuario._id }));
      const ahora = Date.now();
      if (!sesion || sesion.revocada || new Date(sesion.expira).getTime() < ahora) return res.status(401).json({ error: 'Sesión cerrada o vencida, iniciá sesión de nuevo' });
      // Inactividad: más de 3 horas sin usar el sistema → la sesión se cierra (hay que volver a entrar).
      const ultimo = new Date(sesion.ultimoUso || sesion.creada).getTime();
      if (ahora - ultimo > INACTIVIDAD_MS) {
        db.collection('sesiones').updateOne({ _id: sesion._id }, { $set: { revocada: true, revocadaEn: new Date(), revocadaPor: 'inactividad' } }).catch(() => {});
        return res.status(401).json({ error: 'Sesión cerrada por inactividad (más de 3 horas), iniciá sesión de nuevo' });
      }
      // Se renueva con el uso (a lo sumo una vez cada 2 minutos, para no escribir en cada pedido).
      if (ahora - new Date(sesion.ultimoUso).getTime() > 2 * 60 * 1000) db.collection('sesiones').updateOne({ _id: sesion._id }, { $set: { ultimoUso: new Date(ahora), expira: new Date(ahora + SESION_DIAS * 864e5), ip: ipDe(req) } }).catch(() => {});
      req.sesionId = String(sesion._id);
    }
    if (!datos.rol) return res.status(401).json({ error: 'Este usuario no tiene un rol asignado — pedile a un administrador que le asigne uno' });
    req.usuario = {
      _id: datos.usuario._id,
      nombre: datos.usuario.nombre,
      usuario: datos.usuario.usuario,
      vendedorId: datos.usuario.vendedorId ? datos.usuario.vendedorId.toString() : null,
      orgIds: (datos.usuario.orgIds || []).map(id => id.toString()),
      rol: { _id: datos.rol._id, nombre: datos.rol.nombre, modulos: datos.rol.modulos || [], protegido: !!datos.rol.protegido }
    };
    next();
  } catch (e) { res.status(500).json({ error: e.message }); }
}

function tieneModulo(usuario, moduloKey) {
  return !!(usuario && usuario.rol && (usuario.rol.protegido || (usuario.rol.modulos || []).includes(moduloKey)));
}

// Deja pasar a quien tenga CUALQUIERA de los módulos (p. ej. CRM: lo ve quien tiene 'crm' o el viejo 'visitas').
function requiereAlgunModulo(...keys) {
  return (req, res, next) => {
    if (!keys.some(k => tieneModulo(req.usuario, k))) return res.status(403).json({ error: 'Tu usuario no tiene acceso a este módulo. Pedile a un administrador que te lo habilite.' });
    next();
  };
}
function requiereModulo(moduloKey) {
  return (req, res, next) => {
    if (!tieneModulo(req.usuario, moduloKey)) {
      return res.status(403).json({ error: 'Tu usuario no tiene acceso a este módulo. Pedile a un administrador que te lo habilite.' });
    }
    next();
  };
}

// Resuelve con qué organización está trabajando este request y la deja en
// req.orgId (un ObjectId, o null solo cuando un usuario protegido pidió
// explícitamente "todas"). Usar SIEMPRE después de authUsuario, y antes de
// cualquier ruta de visitas.js/obras.js/crm.js/notificaciones.js que lea o
// escriba datos — filtroOrg(req) da el objeto listo para mezclar en la
// query de Mongo.
function resolverOrg(req, res, next) {
  const header = req.headers['x-org-id'];
  const u = req.usuario;
  if (u.rol.protegido) {
    if (!header || header === 'todas') {
      // "Vista: todas las sucursales" (solo lectura de datos de todas). Para GUARDAR algo hay que elegir con qué sucursal se opera
      // (header x-org-operar, que manda la barra superior): las altas y cambios se hacen siempre en UNA sucursal.
      req.orgId = null; req.vistaTodas = true;
      { const opH0 = String(req.headers['x-org-operar'] || ''); if (/^[0-9a-f]{24}$/i.test(opH0)) req.orgOperar = toObjectId(opH0); } // sucursal de operación (también en lecturas): la usan las pantallas que son de UNA sucursal, como Fiscal
      if (header === 'todas' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        const opH = String(req.headers['x-org-operar'] || ''); const op = /^[0-9a-f]{24}$/i.test(opH) ? toObjectId(opH) : null;
        if (!op) return res.status(400).json({ error: 'Estás viendo todas las sucursales: elegí en la barra de arriba con qué sucursal operás para poder guardar.' });
        req.orgId = op; req.orgOperar = op;
      }
      return next();
    }
    const oid = toObjectId(header);
    if (!oid) return res.status(400).json({ error: 'x-org-id inválido' });
    req.orgId = oid;
    return next();
  }
  if (!u.orgIds.length) {
    return res.status(403).json({ error: 'Tu usuario no tiene ninguna organización asignada. Pedile a un administrador que te asigne una.' });
  }
  const elegido = header || u.orgIds[0];
  if (!u.orgIds.includes(String(elegido))) {
    return res.status(403).json({ error: 'No tenés acceso a esa organización.' });
  }
  req.orgId = toObjectId(elegido);
  next();
}

// Vista "Todas las sucursales" (auditoría 3/11/2026): al guardar, resolverOrg usa la sucursal elegida para operar. En las acciones
// sobre un registro que YA existe (editar, anular, cobrar, entregar…) hay que operar en la sucursal de ese registro; si no, sale
// "no encontrado" cuando el registro es de otra sucursal. `colDe` = nombre de la colección, o función (req) → colección o null.
function orgDelRegistro(colDe) {
  return async (req, res, next) => {
    try {
      if (!req.vistaTodas || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
      const id = req.params && req.params.id;
      if (!/^[0-9a-f]{24}$/i.test(String(id || ''))) return next();
      const col = typeof colDe === 'function' ? colDe(req) : colDe;
      if (!col) return next();
      const db = await getDb();
      const d = await db.collection(col).findOne({ _id: toObjectId(id) }, { projection: { orgId: 1 } });
      if (d && d.orgId) { req.orgId = d.orgId; req.orgOperar = d.orgId; }
      next();
    } catch (e) { next(e); }
  };
}
function filtroOrg(req) {
  return req.orgId ? { orgId: req.orgId } : {};
}
// Clientes: además de los de la sucursal, los clientes COMPARTIDOS con ella (un mismo cliente que opera en varias sucursales, unificado
// con "Unificar duplicados"): tienen su sucursal de origen en orgId y las demás en orgIdsCompartidas.
function filtroOrgClientes(req) {
  // 11/11/2026 (pedido de Mato): clientes y proveedores son UNA sola base para todas las sucursales (una ficha, una cuenta corriente).
  return {};
}
// Backfill perezoso, una sola vez por proceso: le pone la organización por
// defecto a los documentos viejos de `coleccion` que no tienen orgId
// todavía. Cada módulo de datos (visitas.js, obras.js, crm.js,
// notificaciones.js) lo llama una vez antes de su primera query de lista.
const backfillHecho = {};
async function backfillOrgId(db, coleccion) {
  if (backfillHecho[coleccion]) return;
  try {
    const orgId = await asegurarOrgPorDefecto(db);
    await db.collection(coleccion).updateMany({ orgId: { $exists: false } }, { $set: { orgId } });
    backfillHecho[coleccion] = true;
  } catch (e) {
    // Con la base sin espacio las escrituras fallan: que las lecturas sigan andando (se reintenta en la próxima).
    console.error('backfillOrgId ' + coleccion + ':', e.message);
  }
}

// Valida un array de ids de organización contra la colección real, y que
// no venga vacío (salvo que sea protegido, que no necesita ninguna — ve
// todas siempre).
async function validarOrgIds(db, orgIdsRaw, esProtegido) {
  const ids = Array.isArray(orgIdsRaw) ? orgIdsRaw : [];
  const objectIds = ids.map(toObjectId).filter(Boolean);
  if (!objectIds.length) {
    if (esProtegido) return [];
    throw err(400, 'Asignale al menos una organización a este usuario');
  }
  const encontradas = await db.collection('organizaciones')
    .find({ _id: { $in: objectIds } }, { projection: { _id: 1 } }).toArray();
  if (encontradas.length !== objectIds.length) throw err(400, 'Alguna organización no existe');
  return objectIds;
}

// Gatea las rutas /api/visitas/vendedor/:vendedorId/* — permite pasar si el
// usuario logueado ES ese vendedor (usuario.vendedorId coincide con el de la
// URL), o si es personal de oficina con acceso al módulo Visitas (para poder
// dar una mano o revisar algo desde admin-visitas.html si hiciera falta).
// Reemplaza el comportamiento anterior, que confiaba ciegamente en el
// vendedorId que viniera en la URL sin pedir ninguna credencial.
function requiereVendedorPropio(req, res, next) {
  const vendedorIdRuta = req.params.vendedorId;
  const u = req.usuario;
  const esPropio = !!(u && u.vendedorId && vendedorIdRuta && u.vendedorId === String(vendedorIdRuta));
  const esOficina = tieneModulo(u, 'visitas');
  if (!esPropio && !esOficina) {
    return res.status(403).json({ error: 'No tenés acceso a las visitas de este vendedor.' });
  }
  next();
}

// Cuántos usuarios ACTIVOS (además de excluirId, si se pasa) tienen acceso
// al módulo "usuarios" — para no dejar la app sin nadie que pueda
// administrar usuarios y roles.
async function usuariosConAccesoAUsuarios(db, excluirUsuarioId) {
  const rolesConAcceso = await db.collection('roles')
    .find({ $or: [{ protegido: true }, { modulos: 'usuarios' }] }, { projection: { _id: 1 } })
    .toArray();
  const idsRoles = rolesConAcceso.map(r => r._id);
  const filtro = { activo: true, rolId: { $in: idsRoles } };
  if (excluirUsuarioId) filtro._id = { $ne: excluirUsuarioId };
  return db.collection('usuarios').countDocuments(filtro);
}

// ---------------------------------------------------------------------
// LOGIN — reemplaza a los /login de obras.js y visitas.js (que quedaban
// duplicados y compartían la misma contraseña única para cualquiera). El
// token que devuelve sirve para /api/obras, /api/visitas y acá mismo —
// mismo header x-admin-token y misma clave de localStorage
// ("obras_admin_token") que ya usaban los tres paneles, así no hace falta
// tocar esa parte del resto del frontend.
// ---------------------------------------------------------------------
// Límite de intentos (auditoría 3/11/2026): 10 fallidos en 15 minutos por usuario o por IP bloquean el login 15 minutos.
// En memoria del proceso: se reinicia con cada despliegue, alcanza para frenar pruebas masivas de contraseñas.
const LOGIN_VENTANA_MS = 15 * 60 * 1000, LOGIN_MAX_FALLOS = 10;
const loginFallos = new Map();
function ipDe(req) { return String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim(); }
function loginBloqueado(claves) {
  const ahora = Date.now();
  return claves.some(k => { const f = loginFallos.get(k); if (f && ahora - f.desde > LOGIN_VENTANA_MS) { loginFallos.delete(k); return false; } return !!(f && f.n >= LOGIN_MAX_FALLOS); });
}
function registrarFallo(claves) {
  const ahora = Date.now();
  claves.forEach(k => { const f = loginFallos.get(k); if (!f || ahora - f.desde > LOGIN_VENTANA_MS) loginFallos.set(k, { n: 1, desde: ahora }); else f.n++; });
  if (loginFallos.size > 5000) { for (const [k, f] of loginFallos) if (ahora - f.desde > LOGIN_VENTANA_MS) loginFallos.delete(k); }
}
router.post('/login', async (req, res) => {
  try {
    const { usuario, password } = req.body || {};
    if (!usuario || !password) throw err(400, 'Ingresá usuario y contraseña');
    const claves = ['u:' + String(usuario).trim().toLowerCase(), 'ip:' + ipDe(req)];
    if (loginBloqueado(claves)) throw err(429, 'Demasiados intentos fallidos. Esperá 15 minutos y probá de nuevo.');
    const db = await getDb();
    await conReintento(() => asegurarBootstrap(db));
    const doc = await conReintento(() => db.collection('usuarios').findOne({ usuario: String(usuario).trim().toLowerCase() }));
    if (!doc || !doc.activo || !verificarPassword(password, doc.passwordHash)) {
      registrarFallo(claves);
      throw err(401, 'Usuario o contraseña incorrectos');
    }
    claves.forEach(k => { if (k.startsWith('u:')) loginFallos.delete(k); });
    const sid = await conReintento(() => crearSesion(db, req, doc._id));
    res.json({ ok: true, token: crearToken(doc._id.toString(), String(sid)) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ---------------------------------------------------------------------
// Sesiones abiertas: cada uno ve y cierra las suyas; el administrador (módulo usuarios) las de cualquiera.
// ---------------------------------------------------------------------
function puedeVerSesionesDe(req, usuarioId) { return String(usuarioId) === String(req.usuario._id) || tieneModulo(req.usuario, 'usuarios'); }
router.get('/sesiones', authUsuario, async (req, res) => {
  try {
    const uid = req.query.usuarioId ? toObjectId(req.query.usuarioId) : req.usuario._id;
    if (!uid) throw err(400, 'usuarioId inválido');
    if (!puedeVerSesionesDe(req, uid)) throw err(403, 'Solo podés ver tus propias sesiones.');
    const db = await getDb();
    const lista = await conReintento(() => db.collection('sesiones').find({ usuarioId: uid, revocada: { $ne: true }, expira: { $gt: new Date() } }).sort({ ultimoUso: -1 }).toArray());
    res.json({ sesiones: lista.map(x => ({ _id: x._id, dispositivo: x.dispositivo || '', ip: x.ip || '', creada: x.creada, ultimoUso: x.ultimoUso, expira: x.expira, actual: String(x._id) === req.sesionId })), sinSesionActual: !req.sesionId, vencenSesionesViejas: LEGACY_HASTA });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.post('/sesiones/cerrar-todas', authUsuario, async (req, res) => {
  try {
    const b = req.body || {};
    const uid = b.usuarioId ? toObjectId(b.usuarioId) : req.usuario._id;
    if (!uid) throw err(400, 'usuarioId inválido');
    if (!puedeVerSesionesDe(req, uid)) throw err(403, 'Solo podés cerrar tus propias sesiones.');
    const propia = String(uid) === String(req.usuario._id);
    const conservar = propia && b.conservarActual && req.sesionId ? toObjectId(req.sesionId) : null; // si el token es viejo (sin sesión) no se puede conservar
    const db = await getDb();
    const n = await conReintento(async () => {
      const filtro = Object.assign({ usuarioId: uid, revocada: { $ne: true } }, conservar ? { _id: { $ne: conservar } } : {});
      const r = await db.collection('sesiones').updateMany(filtro, { $set: { revocada: true, revocadaEn: new Date(), revocadaPor: req.usuario.nombre } });
      // La marca cubre también los tokens viejos; si se conserva la actual, la marca queda justo antes de su último uso.
      await db.collection('usuarios').updateOne({ _id: uid }, { $set: { sesionesDesde: conservar ? new Date(Date.now() - 1000) : new Date() } });
      return r.modifiedCount;
    });
    res.json({ ok: true, cerradas: n, conservadaActual: !!conservar });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.post('/sesiones/:sid/cerrar', authUsuario, async (req, res) => {
  try {
    const sid = toObjectId(req.params.sid); if (!sid) throw err(400, 'id inválido');
    const db = await getDb();
    const s = await conReintento(() => db.collection('sesiones').findOne({ _id: sid }));
    if (!s) throw err(404, 'Sesión no encontrada.');
    if (!puedeVerSesionesDe(req, s.usuarioId)) throw err(403, 'No podés cerrar esa sesión.');
    await conReintento(() => db.collection('sesiones').updateOne({ _id: sid }, { $set: { revocada: true, revocadaEn: new Date(), revocadaPor: req.usuario.nombre } }));
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// "Cerrar sesión" desde el menú: además de borrar el token del navegador, anula la sesión en el servidor.
router.post('/logout', authUsuario, async (req, res) => {
  try {
    if (req.sesionId) { const db = await getDb(); await conReintento(() => db.collection('sesiones').updateOne({ _id: toObjectId(req.sesionId) }, { $set: { revocada: true, revocadaEn: new Date(), revocadaPor: req.usuario.nombre } })); }
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Quién soy — para que cada panel sepa de entrada (sin tener que adivinar
// por un código de error) si el usuario logueado tiene el módulo que ese
// panel necesita, y para pintar su nombre.
router.get('/me', authUsuario, async (req, res) => {
  try {
    const db = await getDb();
    let organizaciones;
    if (req.usuario.rol.protegido) {
      organizaciones = await conReintento(() => db.collection('organizaciones').find({}).sort({ nombre: 1 }).toArray());
    } else {
      const ids = req.usuario.orgIds.map(toObjectId).filter(Boolean);
      organizaciones = await conReintento(() => db.collection('organizaciones').find({ _id: { $in: ids } }).sort({ nombre: 1 }).toArray());
    }
    res.json({
      usuario: { _id: String(req.usuario._id), nombre: req.usuario.nombre, usuario: req.usuario.usuario, vendedorId: req.usuario.vendedorId, orgIds: req.usuario.orgIds },
      rol: req.usuario.rol,
      modulos: MODULOS,
      organizaciones,
      // El protegido puede además "ver todas" (sin pararse en una sola) —
      // el frontend lo ofrece como una opción más del selector.
      puedeVerTodas: !!req.usuario.rol.protegido
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Gatea la administración de organizaciones — solo el rol protegido
// (Administrador general de Piedra Negra) puede dar de alta o modificar
// franquicias; un administrador normal de una franquicia solo puede
// listarlas (para el selector), no crear ninguna nueva.
function requiereSuperAdmin(req, res, next) {
  if (!req.usuario.rol.protegido) {
    return res.status(403).json({ error: 'Solo el Administrador general puede administrar organizaciones.' });
  }
  next();
}

// ---------------------------------------------------------------------
// ORGANIZACIONES
// ---------------------------------------------------------------------
router.get('/organizaciones', authUsuario, async (req, res) => {
  try {
    const db = await getDb();
    if (req.usuario.rol.protegido) {
      return res.json(await conReintento(() => db.collection('organizaciones').find({}).sort({ nombre: 1 }).toArray()));
    }
    const ids = req.usuario.orgIds.map(toObjectId).filter(Boolean);
    res.json(await conReintento(() => db.collection('organizaciones').find({ _id: { $in: ids } }).sort({ nombre: 1 }).toArray()));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Datos del negocio para esta organización/sucursal, para los
// imprimibles (3/10/2026, pedido de Mato: "tene en cuenta que tiene que
// tener los datos del negocio (de cada una de las sucursales) en
// Configuracion podrias agregar todos los datos necesarios para
// imprimir"). Cada sucursal es su propia razón social a los efectos de
// lo que se imprime (comprobante de venta, recibo, remito y, más
// adelante, factura) — por eso viven en `organizaciones`, no en un
// único documento global. `condicionIva` usa el mismo enum que
// `categoriaFiscal` en Clientes/Proveedores, por consistencia. `logo`
// es un data URI (base64) chico, no un archivo aparte — no hay storage
// de archivos armado todavía y un logo pesa unos KB, entra bien en el
// propio documento de Mongo.
const CONDICION_IVA_OPCIONES = ['responsable_inscripto', 'monotributista', 'exento', 'consumidor_final', 'iva_no_alcanzado'];
function normalizarDatosNegocio(body, set) {
  if (body.razonSocial !== undefined) set.razonSocial = normalizarTexto(body.razonSocial);
  if (body.cuit !== undefined) set.cuit = normalizarTexto(body.cuit);
  if (body.direccion !== undefined) set.direccion = normalizarTexto(body.direccion);
  if (body.telefono !== undefined) set.telefono = normalizarTexto(body.telefono);
  if (body.email !== undefined) set.email = normalizarTexto(body.email);
  if (body.condicionIva !== undefined) {
    const v = normalizarTexto(body.condicionIva).toLowerCase();
    if (v && !CONDICION_IVA_OPCIONES.includes(v)) throw err(400, `Condición de IVA inválida (opciones: ${CONDICION_IVA_OPCIONES.join(', ')})`);
    set.condicionIva = v || null;
  }
  if (body.logoBase64 !== undefined) set.logoBase64 = body.logoBase64 ? String(body.logoBase64) : null;
  // Sumados el 3/10/2026, pedido de Mato: "hace el diseño del comprobante
  // más parecido a esto" (mandó un comprobante real de Dux) — ese diseño
  // muestra Inicio de actividad, Ingresos brutos y un texto de condición
  // de venta al pie. Los tres son opcionales y solo se imprimen si están
  // cargados (ver imprimibles del comprobante en ventas.js).
  if (body.inicioActividad !== undefined) set.inicioActividad = normalizarTexto(body.inicioActividad);
  if (body.ingresosBrutos !== undefined) set.ingresosBrutos = normalizarTexto(body.ingresosBrutos);
  if (body.condicionVenta !== undefined) set.condicionVenta = normalizarTexto(body.condicionVenta);
  // Link para que los clientes califiquen el negocio en Google (19/12/2026,
  // pedido de Mato: botón para mandarlo por WhatsApp). Va por organización
  // porque Pirka y Piedra Negra tienen perfiles de Google distintos.
  // `mensajeResena` es opcional: texto propio con {nombre} y {link}.
  if (body.linkResenaGoogle !== undefined) {
    const v = normalizarTexto(body.linkResenaGoogle);
    if (v && !/^https?:\/\/\S+$/i.test(v)) throw err(400, 'El link de reseñas de Google tiene que empezar con https://');
    set.linkResenaGoogle = v;
  }
  if (body.mensajeResena !== undefined) set.mensajeResena = String(body.mensajeResena || '').trim().slice(0, 1000);
}

router.post('/organizaciones', authUsuario, requiereSuperAdmin, async (req, res) => {
  try {
    const { nombre, tiendanubeStoreId } = req.body || {};
    if (!nombre || !String(nombre).trim()) throw err(400, 'La organización necesita un nombre');
    const doc = {
      nombre: String(nombre).trim(),
      tiendanubeStoreId: tiendanubeStoreId ? String(tiendanubeStoreId).trim() : null,
      razonSocial: '', cuit: '', direccion: '', telefono: '', condicionIva: null, logoBase64: null,
      inicioActividad: '', ingresosBrutos: '', condicionVenta: '',
      activa: true,
      createdAt: new Date(),
      updatedAt: new Date()
    };
    normalizarDatosNegocio(req.body || {}, doc);
    const r = await conReintento(async () => (await getDb()).collection('organizaciones').insertOne(doc));
    doc._id = r.insertedId;
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.put('/organizaciones/:id', authUsuario, requiereSuperAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const { nombre, tiendanubeStoreId, activa } = req.body || {};
    const set = { updatedAt: new Date() };
    if (nombre !== undefined) {
      if (!String(nombre).trim()) throw err(400, 'La organización necesita un nombre');
      set.nombre = String(nombre).trim();
    }
    if (tiendanubeStoreId !== undefined) set.tiendanubeStoreId = tiendanubeStoreId ? String(tiendanubeStoreId).trim() : null;
    if (activa !== undefined) set.activa = !!activa;
    normalizarDatosNegocio(req.body || {}, set);
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const actual = await db.collection('organizaciones').findOne({ _id: id });
      if (!actual) throw err(404, 'Organización no encontrada');
      await db.collection('organizaciones').updateOne({ _id: id }, { $set: set });
      return db.collection('organizaciones').findOne({ _id: id });
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.delete('/organizaciones/:id', authUsuario, requiereSuperAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    await conReintento(async () => {
      const db = await getDb();
      const org = await db.collection('organizaciones').findOne({ _id: id });
      if (!org) throw err(404, 'Organización no encontrada');
      const enUso = await db.collection('usuarios').countDocuments({ orgIds: id });
      if (enUso) throw err(400, `Hay ${enUso} usuario(s) en esta organización — reasignalos antes de borrarla.`);
      await db.collection('organizaciones').deleteOne({ _id: id });
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Valida un vendedorId contra visitas_vendedores y que ningún OTRO usuario
// activo ya esté vinculado a ese mismo vendedor (una cuenta por vendedor).
async function validarVendedorId(db, vendedorIdRaw, excluirUsuarioId) {
  if (vendedorIdRaw === undefined || vendedorIdRaw === null || vendedorIdRaw === '') return null;
  const vId = toObjectId(vendedorIdRaw);
  if (!vId) throw err(400, 'vendedorId inválido');
  const vendedor = await db.collection('visitas_vendedores').findOne({ _id: vId });
  if (!vendedor) throw err(400, 'Ese vendedor no existe');
  const filtroDuplicado = { vendedorId: vId };
  if (excluirUsuarioId) filtroDuplicado._id = { $ne: excluirUsuarioId };
  const yaVinculado = await db.collection('usuarios').findOne(filtroDuplicado);
  if (yaVinculado) throw err(400, `Ese vendedor ya tiene una cuenta (${yaVinculado.usuario})`);
  return vId;
}

const authAdmin = [authUsuario, requiereModulo('usuarios')];

// ---------------------------------------------------------------------
// ROLES
// ---------------------------------------------------------------------
router.get('/roles', authAdmin, async (req, res) => {
  try {
    const lista = await conReintento(async () => (await getDb()).collection('roles').find({}).sort({ nombre: 1 }).toArray());
    res.json(lista);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/roles', authAdmin, async (req, res) => {
  try {
    const { nombre, modulos } = req.body || {};
    if (!nombre || !String(nombre).trim()) throw err(400, 'El rol necesita un nombre');
    const modulosValidos = Array.isArray(modulos) ? modulos.filter(m => MODULOS_KEYS.includes(m)) : [];
    const doc = { nombre: String(nombre).trim(), modulos: modulosValidos, protegido: false, createdAt: new Date(), updatedAt: new Date() };
    const r = await conReintento(async () => (await getDb()).collection('roles').insertOne(doc));
    doc._id = r.insertedId;
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.put('/roles/:id', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const { nombre, modulos } = req.body || {};
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const actual = await db.collection('roles').findOne({ _id: id });
      if (!actual) throw err(404, 'Rol no encontrado');
      if (actual.protegido) throw err(400, 'El rol Administrador no se puede editar — siempre tiene acceso a todos los módulos.');

      const set = { updatedAt: new Date() };
      if (nombre !== undefined) {
        if (!String(nombre).trim()) throw err(400, 'El rol necesita un nombre');
        set.nombre = String(nombre).trim();
      }
      if (modulos !== undefined) {
        const modulosNuevos = Array.isArray(modulos) ? modulos.filter(m => MODULOS_KEYS.includes(m)) : [];
        // Salvaguarda: si este rol le daba acceso a "usuarios" y se lo van
        // a sacar, verificar que quede al menos otro usuario activo (de
        // otro rol) que lo tenga — si no, nadie va a poder volver a entrar
        // acá para arreglarlo.
        if ((actual.modulos || []).includes('usuarios') && !modulosNuevos.includes('usuarios')) {
          const rolesConAcceso = await db.collection('roles')
            .find({ _id: { $ne: id }, $or: [{ protegido: true }, { modulos: 'usuarios' }] }, { projection: { _id: 1 } })
            .toArray();
          const idsRoles = rolesConAcceso.map(r => r._id);
          const otrosConAcceso = await db.collection('usuarios').countDocuments({ activo: true, rolId: { $in: idsRoles } });
          if (!otrosConAcceso) {
            throw err(400, 'No se le puede sacar "Usuarios y roles" a este rol: ningún otro usuario activo lo tendría. Asignaselo a otro rol o usuario antes de sacárselo a este.');
          }
        }
        set.modulos = modulosNuevos;
      }
      await db.collection('roles').updateOne({ _id: id }, { $set: set });
      return db.collection('roles').findOne({ _id: id });
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.delete('/roles/:id', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    await conReintento(async () => {
      const db = await getDb();
      const rol = await db.collection('roles').findOne({ _id: id });
      if (!rol) throw err(404, 'Rol no encontrado');
      if (rol.protegido) throw err(400, 'El rol Administrador no se puede borrar.');
      const enUso = await db.collection('usuarios').countDocuments({ rolId: id });
      if (enUso) throw err(400, `Hay ${enUso} usuario(s) con este rol — reasignalos a otro rol antes de borrarlo.`);
      await db.collection('roles').deleteOne({ _id: id });
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ---------------------------------------------------------------------
// USUARIOS
// ---------------------------------------------------------------------

// Listado liviano (3/10/2026, pedido de Mato: en Ventas, el campo
// "Vendedor" era texto libre y solo mostraba el nombre de quien está
// logueado ("solo aparece administrador") — pidió poder elegir entre
// los usuarios ya cargados. Esta ruta NO pide el módulo 'usuarios'
// (sería pedirle demasiado a quien solo tiene Ventas) — cualquier
// usuario logueado puede pedirla, solo devuelve id + nombre de los
// usuarios activos, nada sensible (ni rol, ni organizaciones, ni mucho
// menos passwordHash).
router.get('/lite', authUsuario, async (req, res) => {
  try {
    const usuarios = await conReintento(async () => {
      const db = await getDb();
      return db.collection('usuarios').find({ activo: true }).sort({ nombre: 1 }).project({ nombre: 1 }).toArray();
    });
    res.json(usuarios);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/', authAdmin, async (req, res) => {
  try {
    const [usuarios, roles, vendedores, organizaciones] = await conReintento(async () => {
      const db = await getDb();
      return Promise.all([
        db.collection('usuarios').find({}).sort({ nombre: 1 }).project({ passwordHash: 0 }).toArray(),
        db.collection('roles').find({}).toArray(),
        db.collection('visitas_vendedores').find({}).project({ nombre: 1 }).toArray(),
        db.collection('organizaciones').find({}).project({ nombre: 1 }).toArray()
      ]);
    });
    const rolesPorId = {};
    roles.forEach(r => { rolesPorId[r._id.toString()] = r; });
    const vendedoresPorId = {};
    vendedores.forEach(v => { vendedoresPorId[v._id.toString()] = v; });
    const orgsPorId = {};
    organizaciones.forEach(o => { orgsPorId[o._id.toString()] = o; });
    const listaConRol = usuarios.map(u => Object.assign({}, u, {
      rolNombre: (rolesPorId[u.rolId && u.rolId.toString()] || {}).nombre || '(sin rol)',
      vendedorNombre: u.vendedorId ? ((vendedoresPorId[u.vendedorId.toString()] || {}).nombre || '(vendedor borrado)') : null,
      orgNombres: (u.orgIds || []).map(id => (orgsPorId[id.toString()] || {}).nombre || '(organización borrada)')
    }));
    res.json(listaConRol);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', authAdmin, async (req, res) => {
  try {
    const { nombre, usuario, password, rolId, vendedorId, orgIds } = req.body || {};
    if (!nombre || !usuario || !password || !rolId) throw err(400, 'Nombre, usuario, contraseña y rol son obligatorios');
    if (String(password).length < 6) throw err(400, 'La contraseña tiene que tener al menos 6 caracteres');
    const rId = toObjectId(rolId);
    if (!rId) throw err(400, 'Rol inválido');
    const usuarioNorm = String(usuario).trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,40}$/.test(usuarioNorm)) {
      throw err(400, 'El usuario solo puede tener letras, números, puntos, guiones y guiones bajos (mínimo 3 caracteres)');
    }

    const doc = await conReintento(async () => {
      const db = await getDb();
      const rol = await db.collection('roles').findOne({ _id: rId });
      if (!rol) throw err(400, 'Rol no encontrado');
      const existente = await db.collection('usuarios').findOne({ usuario: usuarioNorm });
      if (existente) throw err(400, 'Ya existe un usuario con ese nombre de usuario');
      const vId = await validarVendedorId(db, vendedorId, null);
      const orgIdsValidados = await validarOrgIds(db, orgIds, !!rol.protegido);
      const nuevo = {
        nombre: String(nombre).trim(),
        usuario: usuarioNorm,
        passwordHash: hashPassword(password),
        rolId: rId,
        vendedorId: vId,
        orgIds: orgIdsValidados,
        activo: true,
        createdAt: new Date(),
        updatedAt: new Date()
      };
      const r = await db.collection('usuarios').insertOne(nuevo);
      nuevo._id = r.insertedId;
      delete nuevo.passwordHash;
      return nuevo;
    });
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.put('/:id', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const { nombre, rolId, activo, password, vendedorId, orgIds } = req.body || {};
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const actual = await db.collection('usuarios').findOne({ _id: id });
      if (!actual) throw err(404, 'Usuario no encontrado');

      const set = { updatedAt: new Date() };
      if (nombre !== undefined) {
        if (!String(nombre).trim()) throw err(400, 'El nombre no puede quedar vacío');
        set.nombre = String(nombre).trim();
      }

      if (vendedorId !== undefined) {
        set.vendedorId = await validarVendedorId(db, vendedorId, id);
      }

      let nuevoRolId = actual.rolId;
      if (rolId !== undefined) {
        nuevoRolId = toObjectId(rolId);
        if (!nuevoRolId) throw err(400, 'Rol inválido');
        const rol = await db.collection('roles').findOne({ _id: nuevoRolId });
        if (!rol) throw err(400, 'Rol no encontrado');
        set.rolId = nuevoRolId;
      }

      if (orgIds !== undefined) {
        const rolParaValidar = await db.collection('roles').findOne({ _id: nuevoRolId });
        set.orgIds = await validarOrgIds(db, orgIds, !!(rolParaValidar && rolParaValidar.protegido));
      }

      const nuevoActivo = activo !== undefined ? !!activo : actual.activo;
      if (activo !== undefined) set.activo = nuevoActivo;

      if (password !== undefined && password !== '') {
        if (String(password).length < 6) throw err(400, 'La contraseña tiene que tener al menos 6 caracteres');
        set.passwordHash = hashPassword(password);
      }

      // Salvaguarda: no dejar la app sin nadie activo que pueda administrar
      // usuarios y roles (ej. desactivar o cambiarle el rol al último
      // usuario con el módulo "usuarios" habilitado).
      if (activo !== undefined || rolId !== undefined) {
        const rolFinal = await db.collection('roles').findOne({ _id: nuevoRolId });
        const tendriaAcceso = nuevoActivo && rolFinal && (rolFinal.protegido || (rolFinal.modulos || []).includes('usuarios'));
        if (!tendriaAcceso) {
          const quedanOtros = await usuariosConAccesoAUsuarios(db, id);
          if (!quedanOtros) throw err(400, 'No se puede dejar la app sin ningún usuario activo que administre usuarios y roles.');
        }
      }

      // Si se cambió la contraseña o se desactivó al usuario, se cierran todas sus sesiones abiertas.
      const cierraSesiones = (set.passwordHash !== undefined) || (activo !== undefined && !nuevoActivo);
      if (cierraSesiones) set.sesionesDesde = new Date();
      await db.collection('usuarios').updateOne({ _id: id }, { $set: set });
      if (cierraSesiones) await db.collection('sesiones').updateMany({ usuarioId: id, revocada: { $ne: true } }, { $set: { revocada: true, revocadaEn: new Date(), revocadaPor: (req.usuario && req.usuario.nombre) || '' } });
      return db.collection('usuarios').findOne({ _id: id }, { projection: { passwordHash: 0 } });
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Calendario propio del usuario (3/10/2026, pedido de Mato): cada usuario
// de oficina puede tener su propio calendario de Google, igual que ya
// pueden tener vendedores y colocadores (ver obras.js/visitas.js) — lo usa
// Presupuestos para guardar ahí el recordatorio de seguimiento de quien
// carga el presupuesto (ver presupuestos.js, POST /:id/estado).
router.post('/:id/calendario', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const email = (req.body && req.body.email || '').trim();
    if (!email) throw err(400, 'Falta el mail de la cuenta de Google del usuario');
    if (!googleCalendar.habilitado()) throw err(400, 'Google Calendar no está configurado en el servidor (falta GOOGLE_SERVICE_ACCOUNT_KEY)');
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const usuarioDoc = await db.collection('usuarios').findOne({ _id: id });
      if (!usuarioDoc) throw err(404, 'Usuario no encontrado');
      const calendarId = await googleCalendar.crearCalendarioParaPersona(`Piedra Negra — ${usuarioDoc.nombre}`, email);
      if (!calendarId) throw err(500, 'No se pudo crear el calendario en Google (revisá los logs del servidor)');
      await db.collection('usuarios').updateOne({ _id: id }, { $set: { googleCalendarId: calendarId, googleAccountEmail: email } });
      return db.collection('usuarios').findOne({ _id: id }, { projection: { passwordHash: 0 } });
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Da de baja el calendario propio de este usuario — no borra el calendario
// de Google en sí (se conserva el historial ya sincronizado), solo deja de
// usarlo para los próximos recordatorios de seguimiento.
router.delete('/:id/calendario', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const resultado = await conReintento(async () => {
      const db = await getDb();
      await db.collection('usuarios').updateOne({ _id: id }, { $set: { googleCalendarId: '', googleAccountEmail: '' } });
      return db.collection('usuarios').findOne({ _id: id }, { projection: { passwordHash: 0 } });
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.delete('/:id', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    await conReintento(async () => {
      const db = await getDb();
      const usuario = await db.collection('usuarios').findOne({ _id: id });
      if (!usuario) throw err(404, 'Usuario no encontrado');
      const rol = await db.collection('roles').findOne({ _id: usuario.rolId });
      const teniaAcceso = usuario.activo && rol && (rol.protegido || (rol.modulos || []).includes('usuarios'));
      if (teniaAcceso) {
        const quedanOtros = await usuariosConAccesoAUsuarios(db, id);
        if (!quedanOtros) throw err(400, 'No se puede borrar: es el único usuario activo que administra usuarios y roles.');
      }
      await db.collection('usuarios').deleteOne({ _id: id });
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;
module.exports.authUsuario = authUsuario;
module.exports.requiereModulo = requiereModulo;
module.exports.requiereAlgunModulo = requiereAlgunModulo;
module.exports.requiereVendedorPropio = requiereVendedorPropio;
module.exports.tieneModulo = tieneModulo;
module.exports.MODULOS = MODULOS;
module.exports.resolverOrg = resolverOrg;
module.exports.filtroOrg = filtroOrg;
module.exports.orgDelRegistro = orgDelRegistro;
module.exports.filtroOrgClientes = filtroOrgClientes;
// Cliente para operar en la sucursal actual: si es de la sucursal o ya está compartido con ella, se devuelve tal cual. Si es de OTRA sucursal
// a la que el usuario tiene acceso, se comparte con la actual (un mismo cliente que opera en varias sucursales es UNA sola ficha y un solo saldo).
module.exports.cargarClienteParaOperar = async function (db, req, clienteId) {
  const col = db.collection('clientes');
  let c = await col.findOne({ _id: clienteId }); // base única: se usa desde cualquier sucursal
  if (c || !req.orgId) return c;
  const otro = await col.findOne({ _id: clienteId });
  if (!otro) return null;
  const u = req.usuario || {};
  const acceso = (u.rol && u.rol.protegido) || [String(otro.orgId)].concat((otro.orgIdsCompartidas || []).map(String)).some(o => (u.orgIds || []).map(String).includes(o));
  if (!acceso) return null;
  await col.updateOne({ _id: clienteId }, { $addToSet: { orgIdsCompartidas: req.orgId } });
  return Object.assign(otro, { orgIdsCompartidas: (otro.orgIdsCompartidas || []).concat([req.orgId]) });
};
// Igual que con los clientes: un proveedor de OTRA sucursal (a la que el usuario tiene acceso) se comparte con la sucursal en la que se está
// operando al cargarle un gasto o una compra, así queda UNA sola ficha y una sola cuenta corriente (20/10/2026).
module.exports.cargarProveedorParaOperar = async function (db, req, proveedorId) {
  const col = db.collection('proveedores');
  const filtro = req.orgId ? { $or: [{ orgId: req.orgId }, { orgIdsCompartidas: req.orgId }] } : {};
  let p = await col.findOne({ _id: proveedorId }); // base única: se usa desde cualquier sucursal
  if (p || !req.orgId) return p;
  const otro = await col.findOne({ _id: proveedorId });
  if (!otro) return null;
  const u = req.usuario || {};
  const acceso = (u.rol && u.rol.protegido) || [String(otro.orgId)].concat((otro.orgIdsCompartidas || []).map(String)).some(o => (u.orgIds || []).map(String).includes(o));
  if (!acceso) return null;
  await col.updateOne({ _id: proveedorId }, { $addToSet: { orgIdsCompartidas: req.orgId } });
  return Object.assign(otro, { orgIdsCompartidas: (otro.orgIdsCompartidas || []).concat([req.orgId]) });
};
module.exports.backfillOrgId = backfillOrgId;
module.exports.asegurarOrgPorDefecto = asegurarOrgPorDefecto;
