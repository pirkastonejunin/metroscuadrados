// ---------------------------------------------------------------------------
// Sueldos — control de costo laboral (7/10/2026, pedido de Mato).
//
// Alcance (acordado con Mato): legajo de empleados con su sector, carga
// mensual de lo que cuesta cada empleado (sueldo, adicionales, aguinaldo,
// cargas sociales y descuentos), adelantos, y pago desde Tesorería (caja o
// banco). NO calcula la liquidación legal ni emite recibos de sueldo.
//
// Colecciones nuevas:
//   empleados : { nombre, cuil, vendedorId (opcional, vincula con Vendedores), sector (produccion|administracion|ventas|
//     logistica|obra|otro), sueldoBasico (referencia), fechaIngreso, notas, activo,
//     frecuencia (semanal|quincenal|mensual: cada cuánto cobra; la liquidación sigue siendo mensual),
//     comisionPago (fin_de_mes: comisiones todas juntas un día | con_sueldo: se suman a cada pago),
//     comisionTipo (porcentaje | por_visita), usuarioId, montoVisita, pctMostrador (esquema por visita),
//     orgId, createdAt, updatedAt }
//   sueldos_liquidaciones : { empleadoId, empleadoNombre, sector, periodo
//     ('AAAA-MM'), sueldo, adicionales, comisiones (+ comisionPct, comisionBase),
//     aguinaldo, cargasSociales, descuentos,
//     adelantosDescontados, observaciones, bruto, costoEmpresa, neto,
//     pagos: [{ monto, fecha, cuentaTipo, cuentaId, nota, usuarioNombre }],
//     totalPagado, estado (pendiente|parcial|pagada), orgId, ... }
//   sueldos_adelantos : { empleadoId, empleadoNombre, monto, fecha, nota,
//     cuentaTipo, cuentaId, estado (pendiente|descontado), liquidacionId, orgId }
//
// Comisiones por ventas (7/10/2026): cada vendedor (Configuración > Vendedores) tiene
// un % de comisión. Si el empleado está vinculado a un vendedor, la liquidación
// calcula la comisión del mes = % x ventas del vendedor en el mes (valor CON IVA,
// en pesos, las notas de crédito restan, sin anuladas; se atribuyen por el usuario
// vinculado al vendedor, igual que en el tablero). Es devengada: cuenta por fecha
// de venta, se cobre o no. El monto queda editable en la liquidación.
//
// Cuentas:
//   bruto = sueldo + adicionales + comisiones + aguinaldo
//   costo para la empresa = bruto + cargas sociales
//   neto a pagar al empleado = bruto - descuentos - adelantos descontados
//   (los descuentos son aportes y retenciones: ya están dentro del bruto, o sea
//   del costo; solo bajan lo que se le deposita al empleado).
// Los adelantos pendientes del empleado se descuentan solos al cargar su
// liquidación, del más viejo al más nuevo, mientras no hagan pasar el neto de 0.
//
// Pagos: salen de una caja/banco en pesos de Tesorería (egreso, origen
// 'sueldo'). El pago de cargas sociales y aportes a ARCA se sigue cargando en
// Gastos; ese concepto hay que marcarlo en el Estado de resultados como
// "ya contado" para que no se reste dos veces (el costo ya viene de acá).
//
// Estado de resultados (informes.js): el costo de empresa de cada liquidación
// entra por período; el sector Producción se muestra como "ya incluido en el
// costo de los productos" y el resto como gasto "Sueldos y cargas · <sector>".
//
// Módulo con clave propia ('sueldos'), datos por organización.
// Integración (server.js):  app.use('/api/sueldos', require('./sueldos'));
// ---------------------------------------------------------------------------

const express = require('express');
const { MongoClient, ObjectId } = require('mongodb');
const { authUsuario, requiereModulo, resolverOrg, filtroOrg } = require('./usuarios');
const { exportarXlsx } = require('./importExport');
const tesoreria = require('./tesoreria');

const router = express.Router();
const DB_NAME = 'calculadora_m2';

let mongoClient;
let mongoConectando = null;
async function getDb() {
  if (!mongoClient) {
    if (!mongoConectando) {
      const nuevo = new MongoClient(process.env.MONGODB_URI);
      mongoConectando = nuevo.connect().then(
        () => { mongoClient = nuevo; mongoConectando = null; },
        (e) => { mongoConectando = null; throw e; }
      );
    }
    await mongoConectando;
  }
  return mongoClient.db(DB_NAME);
}
async function conReintento(fn) {
  try { return await fn(); }
  catch (e) { if (!require('./reintento').reintentable(e)) throw e; mongoClient = null; return await fn(); }
}
// Operaciones que mueven plata o stock: todo o nada (ver transaccion.js).
async function enTransaccion(fn) { const db = await getDb(); return require('./transaccion').correr(mongoClient, db, fn); }
function toObjectId(id) { try { return id ? new ObjectId(String(id)) : null; } catch (e) { return null; } }
function err(status, message) { return Object.assign(new Error(message), { status }); }
function responder(res, e) { res.status(e.status || 500).json({ error: e.message || 'Error' }); }
function r2(n) { return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100; }
function texto(v) { return (v === undefined || v === null) ? '' : String(v).trim(); }

const authSueldos = [authUsuario, resolverOrg, requiereModulo('sueldos'), (req, res, next) => {
  if (!req.orgId) return res.status(400).json({ error: 'Elegí con qué sucursal estás trabajando.' });
  next();
}];

// Operaciones sobre algo que ya tiene sucursal (un empleado, una liquidación, un colocador): si no hay una sucursal elegida ("Ver: todas"),
// se toma la del propio empleado / liquidación / colocador. Así se puede liquidar y pagar desde una sola pantalla sin cambiar de organización.
async function derivarOrg(req, res, next) {
  try {
    const db = await getDb(); const b = req.body || {};
    let org = null;
    req.orgVista = req.orgId; // sucursal que se estaba mirando (antes de pasar a la propia del colocador/empleado)
    const empId = toObjectId(b.empleadoId || req.query.empleadoId);
    if (empId) { const e = await db.collection('empleados').findOne({ _id: empId }, { projection: { orgId: 1 } }); org = e && e.orgId; }
    if (!org && b.colocadorId) org = await orgDeColocador(db, toObjectId(b.colocadorId));
    const id = toObjectId(req.params && req.params.id);
    if (!org && id) {
      const p = req.path;
      const col = p.startsWith('/colocadores/anticipos') ? 'sueldos_anticipos_colocador' : p.startsWith('/colocadores/especiales') ? 'sueldos_tareas_especiales' : p.startsWith('/colocadores/liquidaciones') ? 'sueldos_colocadores' : p.startsWith('/liquidaciones') ? 'sueldos_liquidaciones' : p.startsWith('/adelantos') ? 'sueldos_adelantos' : p.startsWith('/empleados') ? 'empleados' : null;
      if (col) { const d = await db.collection(col).findOne({ _id: id }, { projection: { orgId: 1 } }); org = d && d.orgId; }
    }
    // Se opera siempre en la sucursal propia del empleado / liquidación / colocador (aunque se esté mirando otra), si el usuario tiene acceso a ella.
    if (org && (!req.orgId || String(org) !== String(req.orgId))) {
      const u = req.usuario || {};
      const acceso = (u.rol && u.rol.protegido) || (u.orgIds || []).some(o => String(o) === String(org));
      if (acceso || !req.orgId) req.orgId = org;
    }
    if (!req.orgId) return res.status(400).json({ error: 'Elegí con qué sucursal estás trabajando (o asignale una sucursal al empleado).' });
    next();
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}
async function orgDeColocador(db, id) {
  if (!id) return null;
  const c = await db.collection('obras_colocadores').findOne({ _id: id }, { projection: { orgId: 1, sucursalSueldoId: 1 } });
  return c ? (c.sucursalSueldoId || c.orgId || null) : null;
}
const authSueldosDoc = [authUsuario, resolverOrg, requiereModulo('sueldos'), derivarOrg];

// Lecturas que pueden verse con "Ver: todas las sucursales" (sin sucursal elegida): filtroOrg devuelve {} y suma todas.
const authSueldosLectura = [authUsuario, resolverOrg, requiereModulo('sueldos')];


// Ejecuta fn una vez por sucursal cuando se mira "Todas" (cada una con su propia sucursal en req); con una sucursal elegida, solo esa.
async function sucursalesConEmpleados(db) {
  const ids = await db.collection('empleados').distinct('orgId', { activo: { $ne: false } });
  return ids.filter(Boolean);
}
async function porOrganizacion(db, req, fn) {
  if (req.orgId) return [await fn(req)];
  const out = [];
  for (const o of await sucursalesConEmpleados(db)) out.push(await fn(Object.assign({}, req, { orgId: o })));
  return out;
}

const SECTORES = { obra: 'Obra', produccion: 'Producción', administracion: 'Administración', ventas: 'Ventas', logistica: 'Logística', otro: 'Otros' };
// Frecuencia de pago: el sueldo se liquida igual una vez por mes, pero se paga en cuotas.
const FRECUENCIAS = { semanal: 'Semanal', quincenal: 'Quincenal', mensual: 'Mensual' };
const CUOTAS = { semanal: 4, quincenal: 2, mensual: 1 };
// Cómo cobra las comisiones quien no cobra por mes: sumadas a cada pago o todas juntas al cierre del mes.
// Tipo de comisión: % de las ventas del vendedor vinculado, o esquema por visita (ver calcularComisionVisitas).
const COMISION_TIPO = { porcentaje: 'Porcentaje de ventas', por_visita: 'Por visita + ventas de mostrador', porcentaje_sucursal: '% sobre lo vendido por la sucursal' };
const COMISION_PAGO = { fin_de_mes: 'Todas juntas, un solo día', con_sueldo: 'Se suman a cada pago' };

function monto(v, etiqueta) {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw err(400, etiqueta + ' tiene que ser un número mayor o igual a 0.');
  return r2(n);
}
function validarPeriodo(p) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(p || ''))) throw err(400, 'El período tiene que ser AAAA-MM.');
  return p;
}
function periodoActual() {
  const x = new Date(Date.now() - 3 * 3600e3);
  return x.getUTCFullYear() + '-' + String(x.getUTCMonth() + 1).padStart(2, '0');
}
function finPeriodo(p) {
  const [y, m] = p.split('-').map(Number);
  const dia = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return new Date(p + '-' + String(dia).padStart(2, '0') + 'T23:59:59.999-03:00');
}
function fechaDe(s) {
  if (!s) return new Date();
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(s))) { const d = new Date(s + 'T12:00:00.000-03:00'); if (!isNaN(d.getTime())) return d; }
  throw err(400, 'La fecha tiene que ser AAAA-MM-DD.');
}
function estadoPago(l) {
  const neto = l.neto || 0, pagado = l.totalPagado || 0;
  if (pagado <= 0 && neto > 0) return 'pendiente';
  return pagado + 0.005 >= neto ? 'pagada' : 'parcial';
}
function calcular(l) {
  l.bruto = r2(l.sueldo + l.adicionales + (l.comisiones || 0) + l.aguinaldo);
  l.costoEmpresa = r2(l.bruto + l.cargasSociales);
  l.neto = r2(l.bruto - l.descuentos - (l.adelantosDescontados || 0));
  l.estado = estadoPago(l);
  return l;
}

// ---------------------------------------------------------------------------
// Cuentas de Tesorería habilitadas (para elegir de dónde sale el pago)
// ---------------------------------------------------------------------------
router.get('/cuentas', authSueldosLectura, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      const [cajas, bancos] = await Promise.all([db.collection('tesoreria_cajas').find({}).sort({ nombre: 1 }).toArray(), db.collection('tesoreria_bancos').find({}).sort({ nombre: 1 }).toArray()]);
      const ok = c => (c.moneda || 'ARS') === 'ARS' && cuentaHabilitadaParaSueldos(c, req);
      return {
        cajas: cajas.filter(ok).map(c => ({ _id: String(c._id), nombre: c.nombre })),
        bancos: bancos.filter(ok).map(c => ({ _id: String(c._id), nombre: c.nombre }))
      };
    });
    res.json(out);
  } catch (e) { responder(res, e); }
});

// Caja/banco usable para pagar sueldos: la que el usuario tiene habilitada en la sucursal que mira, en la del empleado o en cualquiera de las suyas.
function cuentaHabilitadaParaSueldos(cuenta, req) {
  if (tesoreria.cuentaHabilitada(cuenta, req)) return true;
  if (req.orgVista && tesoreria.cuentaHabilitada(cuenta, Object.assign({}, req, { orgId: req.orgVista }))) return true;
  const u = req.usuario || {};
  if (u.rol && u.rol.protegido) return tesoreria.cuentaHabilitada(cuenta, Object.assign({}, req, { orgId: null }));
  return (u.orgIds || []).some(o => tesoreria.cuentaHabilitada(cuenta, Object.assign({}, req, { orgId: o })));
}
async function egresoDeCuenta(db, req, { cuentaTipo, cuentaId, monto: m, motivo, observaciones, origen, fecha, tipo }) {
  const id = toObjectId(cuentaId);
  if (!['caja', 'banco'].includes(cuentaTipo) || !id) throw err(400, 'Elegí la caja o el banco de donde sale el pago.');
  const cuenta = await db.collection(cuentaTipo === 'caja' ? 'tesoreria_cajas' : 'tesoreria_bancos').findOne({ _id: id });
  if (!cuenta) throw err(404, 'No se encontró la caja o el banco elegido.');
  if ((cuenta.moneda || 'ARS') !== 'ARS') throw err(400, 'Los sueldos se pagan desde una caja o banco en pesos.');
  // 11/12/2026 (pedido de Mato): el sueldo se registra en la sucursal del empleado, pero se puede pagar desde cualquier caja o banco
  // que el usuario tenga habilitado en alguna de sus sucursales (p. ej. un empleado de Pirka pagado desde la caja de Piedra Negra).
  if (!cuentaHabilitadaParaSueldos(cuenta, req)) throw err(403, `No tenés habilitada esta ${cuentaTipo === 'caja' ? 'caja' : 'cuenta bancaria'} en ninguna de tus sucursales.`);
  return tesoreria.aplicarMovimientoCuenta(db, req, { cuentaTipo, cuentaId: id, tipo: tipo || 'egreso', monto: m, moneda: 'ARS', motivo, observaciones, origen, fecha, omitirPermiso: true });
}

// Usuarios del sistema (para vincular a la persona que carga visitas y ventas).
router.get('/usuarios', authSueldosLectura, async (req, res) => {
  try {
    const lista = await conReintento(async () => (await getDb()).collection('usuarios').find(Object.assign({ activo: { $ne: false } }, req.orgId ? { $or: [{ orgIds: req.orgId }, { orgIds: { $exists: false } }] } : {})).project({ nombre: 1 }).sort({ nombre: 1 }).toArray());
    res.json(lista.map(u => ({ _id: String(u._id), nombre: u.nombre })));
  } catch (e) { responder(res, e); }
});

router.get('/vendedores', authSueldosLectura, async (req, res) => {
  try {
    const lista = await conReintento(async () => (await getDb()).collection('visitas_vendedores').find(Object.assign({ activo: { $ne: false } }, filtroOrg(req))).project({ nombre: 1, comisionPct: 1 }).sort({ nombre: 1 }).toArray());
    res.json(lista.map(v => ({ _id: String(v._id), nombre: v.nombre, comisionPct: v.comisionPct || 0 })));
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Empleados (legajo)
// ---------------------------------------------------------------------------
function datosEmpleado(b) {
  const nombre = texto(b.nombre);
  if (!nombre) throw err(400, 'El nombre es obligatorio.');
  const sector = texto(b.sector) || 'otro';
  if (!SECTORES[sector]) throw err(400, 'Sector inválido.');
  let fechaIngreso = null;
  if (b.fechaIngreso) fechaIngreso = fechaDe(b.fechaIngreso);
  const vendedorId = b.vendedorId ? toObjectId(b.vendedorId) : null;
  if (b.vendedorId && !vendedorId) throw err(400, 'vendedorId inválido');
  const comisionTipo = texto(b.comisionTipo) || 'porcentaje';
  if (!COMISION_TIPO[comisionTipo]) throw err(400, 'Tipo de comisión inválido.');
  const usuarioId = b.usuarioId ? toObjectId(b.usuarioId) : null;
  if (b.usuarioId && !usuarioId) throw err(400, 'usuarioId inválido');
  const montoVisita = monto(b.montoVisita, 'El monto por visita'), pctMostrador = monto(b.pctMostrador, 'El % de ventas de mostrador');
  if (pctMostrador > 100) throw err(400, 'El % de ventas de mostrador no puede pasar de 100.');
  if (comisionTipo === 'por_visita' && !usuarioId) throw err(400, 'Elegí el usuario que carga las visitas y las ventas de esta persona.');
  const pctSucursal = monto(b.pctSucursal, 'El % sobre lo vendido por la sucursal');
  if (pctSucursal > 100) throw err(400, 'El % no puede pasar de 100.');
  const sucursalComisionId = b.sucursalComisionId ? toObjectId(b.sucursalComisionId) : null;
  if (b.sucursalComisionId && !sucursalComisionId) throw err(400, 'Sucursal inválida.');
  const frecuencia = texto(b.frecuencia) || 'mensual';
  if (!FRECUENCIAS[frecuencia]) throw err(400, 'Frecuencia de pago inválida.');
  const comisionPago = texto(b.comisionPago) || 'fin_de_mes';
  if (!COMISION_PAGO[comisionPago]) throw err(400, 'Modo de pago de comisiones inválido.');
  return { nombre, cuil: texto(b.cuil), vendedorId, sector, sueldoBasico: monto(b.sueldoBasico, 'El sueldo básico'), fechaIngreso, notas: texto(b.notas), frecuencia, comisionPago, comisionTipo, usuarioId: comisionTipo === 'por_visita' ? usuarioId : null, montoVisita, pctMostrador, pctSucursal, sucursalComisionId: comisionTipo === 'porcentaje_sucursal' ? sucursalComisionId : null };
}
router.get('/empleados', authSueldosLectura, async (req, res) => {
  try {
    const match = Object.assign({}, filtroOrg(req));
    if (req.query.todos !== '1') match.activo = { $ne: false };
    const lista = await conReintento(async () => (await getDb()).collection('empleados').find(match).sort({ nombre: 1 }).toArray());
    res.json(lista);
  } catch (e) { responder(res, e); }
});
router.post('/empleados', authSueldosLectura, async (req, res) => {
  try {
    const orgId = toObjectId((req.body || {}).orgId) || req.orgId;
    if (!orgId) throw err(400, 'Elegí la sucursal del empleado.');
    const doc = Object.assign(datosEmpleado(req.body || {}), { activo: true, orgId, createdAt: new Date(), updatedAt: new Date() });
    const r = await conReintento(async () => (await getDb()).collection('empleados').insertOne(doc));
    res.json(Object.assign(doc, { _id: r.insertedId }));
  } catch (e) { responder(res, e); }
});
router.put('/empleados/:id', authSueldosDoc, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const set = Object.assign(datosEmpleado(req.body || {}), { updatedAt: new Date() });
    if (req.body && req.body.activo !== undefined) set.activo = !!req.body.activo;
    const r = await conReintento(async () => (await getDb()).collection('empleados').updateOne(Object.assign({ _id: id }, filtroOrg(req)), { $set: set }));
    if (!r.matchedCount) throw err(404, 'Empleado no encontrado.');
    res.json({ ok: true });
  } catch (e) { responder(res, e); }
});
router.delete('/empleados/:id', authSueldosDoc, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const r = await conReintento(async () => (await getDb()).collection('empleados').updateOne(Object.assign({ _id: id }, filtroOrg(req)), { $set: { activo: false, updatedAt: new Date() } }));
    if (!r.matchedCount) throw err(404, 'Empleado no encontrado.');
    res.json({ ok: true });
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Comisión por ventas del mes de un empleado vinculado a un vendedor
// ---------------------------------------------------------------------------
// Las comisiones se pagan a mes vencido: la liquidación de AAAA-MM lleva las ventas del mes anterior.
function mesAnterior(p) {
  const [y, m] = p.split('-').map(Number);
  return m === 1 ? (y - 1) + '-12' : y + '-' + String(m - 1).padStart(2, '0');
}
function inicioMes(p) { return new Date(p + '-01T00:00:00.000-03:00'); }
// Base de comisión: total de la venta CON IVA, en pesos (la nota de crédito resta).
// Sin recargos financieros (7/12/2026, pedido de Mato): las Notas de Débito de recargo de tarjeta no comisionan (SIN_RECARGO en
// cada búsqueda) y una venta cargada en "Precio Lista" (la lista de tarjeta) comisiona sobre su valor de contado. Ver recargoTarjeta.js.
const { factoresComision, totalSinRecargo } = require('./recargoTarjeta');
const SIN_RECARGO = { recargoFinanciero: { $ne: true } };
function netoVenta(v, factores) {
  const nc = v.tipoComprobante === 'nota_credito' ? -1 : 1;
  const usd = v.moneda === 'USD' ? (Number(v.cotizacionDolar) || 1) : 1;
  return totalSinRecargo(v, factores) * usd * nc;
}
// desde/hasta (opcionales): ventana de fechas distinta del mes completo (pagos semanales con comisión).
async function calcularComision(db, req, emp, periodo, desde, hasta, sueldoBase) {
  if (emp && emp.comisionTipo === 'por_visita') return calcularComisionVisitas(db, req, emp, periodo, hasta, sueldoBase === undefined ? emp.sueldoBasico : sueldoBase);
  if (emp && emp.comisionTipo === 'porcentaje_sucursal') return calcularComisionSucursal(db, req, emp, periodo);
  if (!emp || !emp.vendedorId) return { vinculado: false, pct: 0, base: 0, monto: 0, ventas: 0, notasCredito: 0, avisos: [] };
  const vend = await db.collection('visitas_vendedores').findOne({ _id: emp.vendedorId });
  const pct = vend && Number(vend.comisionPct) > 0 ? Number(vend.comisionPct) : 0;
  const avisos = [];
  if (!vend) avisos.push('El vendedor vinculado ya no existe.');
  else if (!pct) avisos.push('El vendedor ' + vend.nombre + ' no tiene un % de comisión cargado (Configuración > Vendedores).');
  const usuarios = await db.collection('usuarios').find({ vendedorId: emp.vendedorId }).project({ nombre: 1 }).toArray();
  if (!usuarios.length) avisos.push('El vendedor no tiene un usuario vinculado, así que no se le pueden atribuir ventas. Vinculalo en Configuración > Usuarios > Editar > "Vendedor vinculado".');
  let base = 0, ventas = 0, nc = 0;
  if (usuarios.length) {
    const pv = mesAnterior(periodo);
    const d0 = desde || inicioMes(pv), d1 = hasta || finPeriodo(pv);
    // Con ventana propia, "desde" es el corte del pago anterior: no se cuenta dos veces.
    // Las ventas migradas de Dux no traen usuario, solo el nombre del vendedor como texto: se atribuyen también por ese nombre
    // (sin distinguir mayúsculas) si coincide con el del usuario vinculado, el del vendedor o el del empleado.
    const nombres = [...new Set([...usuarios.map(u => u.nombre), vend && vend.nombre, emp.nombre].map(n => String(n || '').trim()).filter(Boolean))];
    const reNombre = nombres.map(n => new RegExp('^\\s*' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i'));
    const ventana = desde ? { $gt: d0, $lte: d1 } : { $gte: d0, $lte: d1 };
    const factores = await factoresComision(db);
    const lista = await db.collection('ventas').find({
      orgId: req.orgId, estado: { $ne: 'anulada' }, fecha: ventana, ...SIN_RECARGO,
      $or: [{ usuarioId: { $in: usuarios.map(u => u._id) } }, { usuarioId: { $exists: false }, usuarioNombre: { $in: usuarios.map(u => u.nombre) } }, { vendedor: { $in: reNombre } }]
    }).project({ total: 1, moneda: 1, cotizacionDolar: 1, tipoComprobante: 1, esFiscal: 1, cae: 1, fiscal: 1, fiscalMoneda: 1, fiscalCotiz: 1, listaPrecioId: 1 }).toArray();
    lista.forEach(v => { base += netoVenta(v, factores); if (v.tipoComprobante === 'nota_credito') nc++; else ventas++; });
    // Ventas del período con un vendedor de nombre parecido que NO se cuentan (ej. "Carlos Pérez" vs "Pérez, Carlos"): se avisa para corregirlo.
    try {
      const norm = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').trim();
      const palabras = new Set(nombres.flatMap(n => norm(n).split(' ')).filter(w => w.length >= 3));
      const otros = await db.collection('ventas').aggregate([{ $match: { orgId: req.orgId, estado: { $ne: 'anulada' }, fecha: ventana, vendedor: { $nin: [null, ''].concat(reNombre) } } }, { $group: { _id: '$vendedor', n: { $sum: 1 } } }]).toArray();
      for (const o of otros) if (norm(o._id).split(' ').some(w => palabras.has(w))) avisos.push('Hay ' + o.n + ' venta(s) del período con el vendedor «' + o._id + '» que no se cuentan porque el nombre no coincide exactamente con «' + nombres.join('» / «') + '». Corregí el vendedor en esas ventas (o el nombre del usuario) y se suman.');
    } catch (e) { /* el aviso es opcional */ }
  }
  base = Math.max(0, r2(base));
  return { vinculado: true, mesVentas: mesAnterior(periodo), vendedor: vend ? vend.nombre : '', pct, base, monto: r2(base * pct / 100), ventas, notasCredito: nc, avisos };
}
// % sobre TODO lo vendido por la sucursal (no solo sus ventas), a mes vencido. Total con IVA en pesos, las notas
// de crédito restan, sin anuladas. La sucursal es la elegida en la ficha o, si no, la del empleado.
async function calcularComisionSucursal(db, req, emp, periodo) {
  const avisos = [], pct = Number(emp.pctSucursal) || 0;
  if (!pct) avisos.push('No tiene cargado el % sobre lo vendido por la sucursal (solapa Empleados).');
  const orgId = emp.sucursalComisionId || emp.orgId || req.orgId;
  const org = orgId ? await db.collection('organizaciones').findOne({ _id: orgId }, { projection: { nombre: 1 } }) : null;
  const pv = mesAnterior(periodo);
  const factores = await factoresComision(db);
  const lista = await db.collection('ventas').find({ orgId, estado: { $ne: 'anulada' }, fecha: { $gte: inicioMes(pv), $lte: finPeriodo(pv) }, ...SIN_RECARGO })
    .project({ total: 1, moneda: 1, cotizacionDolar: 1, tipoComprobante: 1, listaPrecioId: 1 }).toArray();
  let base = 0, ventas = 0, nc = 0;
  lista.forEach(v => { base += netoVenta(v, factores); if (v.tipoComprobante === 'nota_credito') nc++; else ventas++; });
  base = Math.max(0, r2(base));
  return { vinculado: true, tipo: 'porcentaje_sucursal', mesVentas: pv, vendedor: org ? org.nombre : 'la sucursal', pct, base, monto: r2(base * pct / 100), ventas, notasCredito: nc, avisos };
}
// Esquema por visita (la VL de Pirka). Se liquida por MES CORRIENTE: las visitas y ventas de noviembre se pagan a fin de noviembre.
//   variable = visitas de la SUCURSAL x monto + visitas vendidas de la SUCURSAL x (2 x monto) + % x ventas de mostrador propias
// Las visitas son TODAS las de la sucursal del empleado (las haya cargado ella u otra persona); las ventas, solo las suyas.
//   cobra el mayor entre el variable y el básico: la liquidación lleva el básico como sueldo y la
//   comisión es solo lo que el variable pasa del básico.
// Visita hecha = estado presupuestada, vendido o instalado (vendida = vendido o instalado), por la fecha
// de la visita, cargada por su usuario (visitas.creadaPor). Ventas de mostrador = ventas del período cuyo
// "Vendedor" es ella (si carga una venta con otro vendedor, no suma; sin vendedor anotado cuenta quien la
// cargó). Total con IVA en pesos, las notas de crédito restan, sin anuladas.
async function calcularComisionVisitas(db, req, emp, periodo, hasta, sueldoBase) {
  const avisos = [], M = Number(emp.montoVisita) || 0, pct = Number(emp.pctMostrador) || 0;
  const usr = emp.usuarioId ? await db.collection('usuarios').findOne({ _id: emp.usuarioId }, { projection: { nombre: 1 } }) : null;
  if (!usr) avisos.push('El usuario vinculado ya no existe o no está elegido (solapa Empleados).');
  if (!M && !pct) avisos.push('No tiene cargado el monto por visita ni el % de ventas de mostrador (solapa Empleados).');
  const pv = periodo; // mes corriente
  const d0 = inicioMes(pv), d1 = hasta || finPeriodo(pv);
  const orgId = emp.orgId || req.orgId; // sucursal del empleado (en la vista "todas las sucursales" req.orgId puede ser otra)
  const org = orgId ? await db.collection('organizaciones').findOne({ _id: orgId }, { projection: { nombre: 1 } }) : null;
  let base = 0, ventas = 0, nc = 0;
  // Se traen TODAS las visitas del mes de la sucursal (también las que no cuentan) para poder mostrar el detalle y por qué no cuentan.
  const todas = await db.collection('visitas').find({ orgId, fechaHora: { $gte: d0, $lte: d1 } }).project({ estado: 1, creadaPor: 1, numero: 1, cliente: 1, fechaHora: 1, vendedorNombre: 1 }).sort({ fechaHora: 1 }).toArray();
  // El estado de la visita no se entera de lo que pasa con su presupuesto: una visita cuenta como VENDIDA si su estado es vendido/instalado
  // o si su presupuesto (enlazado a la visita) fue aprobado o ya se convirtió en venta. Se mira el presupuesto aunque la visita siga "presupuestada".
  const pres = todas.length ? await db.collection('presupuestos').find({ 'origenVisita.visitaId': { $in: todas.map(v => v._id) }, $or: [{ estado: 'aprobado' }, { convertidoEnVentaId: { $exists: true, $ne: null } }] }).project({ origenVisita: 1, numero: 1, convertidoEnVentaNumero: 1 }).toArray() : [];
  const presDeVisita = new Map(pres.map(x => [String(x.origenVisita.visitaId), x]));
  todas.forEach(v => { const pr = presDeVisita.get(String(v._id)); v.vendidaPorPresupuesto = !!pr && v.estado !== 'cancelada' && v.estado !== 'vendido' && v.estado !== 'instalado'; v.presupuestoAprobado = pr ? pr.numero : null; });
  const esVendida = v => v.estado === 'vendido' || v.estado === 'instalado' || v.vendidaPorPresupuesto;
  const cuentaVisita = v => ['presupuestada', 'vendido', 'instalado'].includes(v.estado) || v.vendidaPorPresupuesto;
  const vis = todas.filter(cuentaVisita);
  const hechas = vis.length, vendidas = vis.filter(esVendida).length;
  const porEstado = {}; todas.forEach(v => { porEstado[v.estado || 'sin estado'] = (porEstado[v.estado || 'sin estado'] || 0) + 1; });
  const detalleVisitas = todas.map(v => ({ numero: v.numero || null, fecha: v.fechaHora, cliente: (v.cliente && (v.cliente.nombre || v.cliente.apellidoRazonSocial)) || '', estado: v.estado || '', cargadaPor: (v.creadaPor && v.creadaPor.nombre) || '', cuenta: cuentaVisita(v), vendida: esVendida(v), porPresupuesto: v.vendidaPorPresupuesto ? v.presupuestoAprobado : null }));
  let detalleVentas = [];
  const propias = usr ? vis.filter(v => v.creadaPor && String(v.creadaPor.usuarioId) === String(usr._id)).length : 0;
  if (usr) {
    const factores = await factoresComision(db);
    const lista = await db.collection('ventas').find({
      orgId, estado: { $ne: 'anulada' }, fecha: { $gte: d0, $lte: d1 }, ...SIN_RECARGO,
      // Cuenta la venta cuyo "Vendedor" es ella. Una venta que ella carga con otro vendedor no suma;
      // una venta sin vendedor anotado se le atribuye a quien la cargó.
      $or: [{ vendedor: new RegExp('^\\s*' + usr.nombre.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i') },
        { $and: [{ $or: [{ vendedor: { $exists: false } }, { vendedor: '' }, { vendedor: null }] }, { $or: [{ usuarioId: usr._id }, { usuarioId: { $exists: false }, usuarioNombre: usr.nombre }] }] }]
    }).project({ total: 1, moneda: 1, cotizacionDolar: 1, tipoComprobante: 1, numero: 1, fecha: 1, clienteNombre: 1, cliente: 1, listaPrecioId: 1 }).sort({ fecha: 1 }).toArray();
    lista.forEach(v => { base += netoVenta(v, factores); if (v.tipoComprobante === 'nota_credito') nc++; else ventas++; });
    detalleVentas = lista.map(v => ({ numero: v.numero || null, fecha: v.fecha, tipo: v.tipoComprobante || '', cliente: v.clienteNombre || (v.cliente && v.cliente.nombre) || '', importe: r2(netoVenta(v, factores)) }));
  }
  base = Math.max(0, r2(base));
  const porVisitas = r2(hechas * M + vendidas * 2 * M), porMostrador = r2(base * pct / 100), variable = r2(porVisitas + porMostrador);
  const basico = r2(sueldoBase || 0);
  return { vinculado: true, mesVentas: pv, mesCorriente: true, tipo: 'por_visita', vendedor: usr ? usr.nombre : '', sucursal: org ? org.nombre : '', pct, base, monto: Math.max(0, r2(variable - basico)), variable, basico, montoVisita: M,
    visitas: hechas, visitasVendidas: vendidas, visitasPropias: propias, porEstado, detalleVisitas, detalleVentas, porVisitas, porMostrador, ventas, notasCredito: nc, avisos };
}
router.get('/comision', authSueldosDoc, async (req, res) => {
  try {
    const periodo = validarPeriodo(req.query.periodo);
    const empId = toObjectId(req.query.empleadoId); if (!empId) throw err(400, 'Elegí el empleado.');
    const out = await conReintento(async () => {
      const db = await getDb();
      const emp = await db.collection('empleados').findOne(Object.assign({ _id: empId }, filtroOrg(req)));
      if (!emp) throw err(404, 'Empleado no encontrado.');
      return calcularComision(db, req, emp, periodo);
    });
    res.json(out);
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Liquidaciones mensuales
// ---------------------------------------------------------------------------
async function liberarAdelantos(db, liquidacionId) {
  await db.collection('sueldos_adelantos').updateMany({ liquidacionId }, { $set: { estado: 'pendiente', liquidacionId: null } });
}
// Aplica adelantos pendientes del empleado (más viejos primero) sin pasar el neto de 0.
async function aplicarAdelantos(db, orgId, liq, piso) {
  const pend = await db.collection('sueldos_adelantos').find({ orgId, empleadoId: liq.empleadoId, estado: 'pendiente', fecha: { $lte: finPeriodo(liq.periodo) } }).sort({ fecha: 1 }).toArray();
  let disponible = liq.sueldo + liq.adicionales + (liq.comisiones || 0) + liq.aguinaldo - liq.descuentos - (piso || 0), total = 0;
  for (const a of pend) {
    if (a.monto > disponible + 0.005) break;
    disponible -= a.monto; total += a.monto;
    await db.collection('sueldos_adelantos').updateOne({ _id: a._id }, { $set: { estado: 'descontado', liquidacionId: liq._id } });
  }
  return r2(total);
}

async function guardarLiquidacion(db, req, b, emp) {
  const periodo = validarPeriodo(b.periodo);
  const datos = {
    sueldo: monto(b.sueldo, 'El sueldo'), adicionales: monto(b.adicionales, 'Los adicionales'), comisiones: monto(b.comisiones, 'Las comisiones'),
    comisionPct: monto(b.comisionPct, 'El % de comisión'), comisionBase: monto(b.comisionBase, 'La base de comisión'), aguinaldo: monto(b.aguinaldo, 'El aguinaldo'),
    cargasSociales: monto(b.cargasSociales, 'Las cargas sociales'), descuentos: monto(b.descuentos, 'Los descuentos'), observaciones: texto(b.observaciones)
  };
  if (datos.descuentos > datos.sueldo + datos.adicionales + datos.comisiones + datos.aguinaldo + 0.005) throw err(400, 'Los descuentos no pueden superar el bruto (sueldo + adicionales + comisiones + aguinaldo).');
  const col = db.collection('sueldos_liquidaciones');
  const existente = await col.findOne({ orgId: req.orgId, empleadoId: emp._id, periodo });
  const base = Object.assign({ empleadoId: emp._id, empleadoNombre: emp.nombre, sector: emp.sector, periodo, adelantosDescontados: 0 }, datos);
  if (existente) {
    const pagado = existente.totalPagado || 0;
    if (datos.sueldo + datos.adicionales + datos.comisiones + datos.aguinaldo - datos.descuentos + 0.005 < pagado) throw err(400, 'El neto no puede quedar por debajo de lo que ya se pagó (' + r2(pagado) + ').');
    await liberarAdelantos(db, existente._id);
    const liq = Object.assign({}, existente, base, { _id: existente._id });
    liq.adelantosDescontados = await aplicarAdelantos(db, req.orgId, liq, pagado);
    calcular(liq);
    liq.updatedAt = new Date();
    const { _id: _omitido, ...resto } = liq;
    await col.updateOne({ _id: existente._id }, { $set: resto });
    return liq;
  }
  const liq = Object.assign(base, { pagos: [], totalPagado: 0, orgId: req.orgId, createdAt: new Date(), updatedAt: new Date() });
  const ins = await col.insertOne(liq);
  liq._id = ins.insertedId;
  liq.adelantosDescontados = await aplicarAdelantos(db, req.orgId, liq);
  calcular(liq);
  await col.updateOne({ _id: liq._id }, { $set: { adelantosDescontados: liq.adelantosDescontados, bruto: liq.bruto, costoEmpresa: liq.costoEmpresa, neto: liq.neto, estado: liq.estado } });
  return liq;
}

function resumir(liqs) {
  const s = { empleados: liqs.length, bruto: 0, cargasSociales: 0, costoEmpresa: 0, neto: 0, pagado: 0, saldo: 0, porSector: {} };
  liqs.forEach(l => {
    s.bruto += l.bruto; s.cargasSociales += l.cargasSociales; s.costoEmpresa += l.costoEmpresa; s.neto += l.neto; s.pagado += l.totalPagado || 0;
    s.saldo += Math.max(0, l.neto - (l.totalPagado || 0));
    s.porSector[l.sector] = r2((s.porSector[l.sector] || 0) + l.costoEmpresa);
  });
  ['bruto', 'cargasSociales', 'costoEmpresa', 'neto', 'pagado', 'saldo'].forEach(k => { s[k] = r2(s[k]); });
  return s;
}

router.get('/liquidaciones', authSueldosLectura, async (req, res) => {
  try {
    const periodo = validarPeriodo(req.query.periodo || periodoActual());
    const out = await conReintento(async () => {
      const db = await getDb();
      const org = filtroOrg(req);
      const [empleados, liqs, pend] = await Promise.all([
        db.collection('empleados').find(Object.assign({ activo: { $ne: false } }, org)).sort({ nombre: 1 }).toArray(),
        db.collection('sueldos_liquidaciones').find(Object.assign({ periodo }, org)).sort({ empleadoNombre: 1 }).toArray(),
        db.collection('sueldos_adelantos').aggregate([{ $match: Object.assign({ estado: 'pendiente' }, org) }, { $group: { _id: '$empleadoId', total: { $sum: '$monto' } } }]).toArray()
      ]);
      const conLiq = new Set(liqs.map(l => String(l.empleadoId)));
      return {
        periodo, liquidaciones: liqs, resumen: resumir(liqs),
        sinCargar: empleados.filter(e => !conLiq.has(String(e._id))),
        adelantosPendientes: Object.fromEntries(pend.map(p => [String(p._id), r2(p.total)]))
      };
    });
    res.json(out);
  } catch (e) { responder(res, e); }
});

router.post('/liquidaciones', authSueldosDoc, async (req, res) => {
  try {
    const b = req.body || {};
    const empId = toObjectId(b.empleadoId); if (!empId) throw err(400, 'Elegí el empleado.');
    const liq = await conReintento(() => enTransaccion(async (db) => {
      const emp = await db.collection('empleados').findOne(Object.assign({ _id: empId }, filtroOrg(req)));
      if (!emp) throw err(404, 'Empleado no encontrado.');
      return guardarLiquidacion(db, req, b, emp);
    }));
    res.json(liq);
  } catch (e) { responder(res, e); }
});

// Copia el mes anterior para los empleados que todavía no tienen liquidación en este período.
router.post('/liquidaciones/copiar', authSueldosLectura, async (req, res) => {
  try {
    const periodo = validarPeriodo((req.body || {}).periodo);
    const n = await conReintento(async () => {
      const db = await getDb();
      const porOrg = await porOrganizacion(db, req, async (req) => {
      const org = filtroOrg(req);
      const [empleados, existentes] = await Promise.all([
        db.collection('empleados').find(Object.assign({ activo: { $ne: false } }, org)).toArray(),
        db.collection('sueldos_liquidaciones').find(Object.assign({ periodo }, org)).project({ empleadoId: 1 }).toArray()
      ]);
      const tiene = new Set(existentes.map(l => String(l.empleadoId)));
      let creadas = 0;
      for (const emp of empleados) {
        if (tiene.has(String(emp._id))) continue;
        const prev = await db.collection('sueldos_liquidaciones').find({ orgId: req.orgId, empleadoId: emp._id, periodo: { $lt: periodo } }).sort({ periodo: -1 }).limit(1).toArray();
        const p = prev[0];
        const com = await calcularComision(db, req, emp, periodo, undefined, undefined, p ? p.sueldo : emp.sueldoBasico); // la comisión no se copia: se recalcula con las ventas del mes anterior (mes vencido)
        // Quien cobra la comisión sumada a cada pago la va devengando con cada pago: arranca el mes en 0.
        const c = { comisiones: com.monto, comisionPct: com.pct, comisionBase: com.base };
        await guardarLiquidacion(db, req, p
          ? Object.assign({ periodo, sueldo: p.sueldo, adicionales: p.adicionales, aguinaldo: 0, cargasSociales: p.cargasSociales, descuentos: p.descuentos }, c)
          : Object.assign({ periodo, sueldo: emp.sueldoBasico }, c), emp);
        creadas++;
      }
      return creadas;
      });
      return porOrg.reduce((x, y) => x + y, 0);
    });
    res.json({ creadas: n });
  } catch (e) { responder(res, e); }
});

router.delete('/liquidaciones/:id', authSueldosDoc, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    await conReintento(() => enTransaccion(async (db) => {
      const liq = await db.collection('sueldos_liquidaciones').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!liq) throw err(404, 'Liquidación no encontrada.');
      if ((liq.totalPagado || 0) > 0) throw err(400, 'Esta liquidación ya tiene pagos registrados, no se puede borrar.');
      await liberarAdelantos(db, id);
      await db.collection('sueldos_liquidaciones').deleteOne({ _id: id });
    }));
    res.json({ ok: true });
  } catch (e) { responder(res, e); }
});

// Registra un pago (egreso de Tesorería + renglón en la liquidación). montoComision: la parte del pago
// que corresponde a comisiones (el resto es sueldo), para llevar por separado lo pagado de cada cosa.
async function registrarPago(db, req, l, { monto: m, montoComision, fecha, cuentaTipo, cuentaId, nota }) {
  const saldo = r2(l.neto - (l.totalPagado || 0));
  if (m > saldo + 0.005) throw err(400, 'El monto supera lo que falta pagar (' + saldo + ').');
  const dd = fecha.toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
  const mov = await egresoDeCuenta(db, req, { cuentaTipo, cuentaId, monto: m, motivo: 'Sueldo ' + l.empleadoNombre + ' ' + l.periodo + (l.frecuenciaPago && l.frecuenciaPago !== 'mensual' ? ' · pago del ' + dd : ''), observaciones: nota, origen: 'sueldo', fecha });
  const pago = { monto: m, fecha, cuentaTipo, cuentaId: toObjectId(cuentaId), nota, usuarioNombre: (req.usuario && req.usuario.nombre) || '', movimientoId: mov && mov._id };
  if (montoComision > 0) pago.montoComision = r2(montoComision);
  l.pagos = (l.pagos || []).concat([pago]);
  l.totalPagado = r2((l.totalPagado || 0) + m);
  l.estado = estadoPago(l);
  await db.collection('sueldos_liquidaciones').updateOne({ _id: l._id }, { $set: { pagos: l.pagos, totalPagado: l.totalPagado, estado: l.estado, updatedAt: new Date() } });
  return l;
}

// ---------------------------------------------------------------------------
// Pagos del período: qué le toca cobrar a cada uno en una fecha, según su frecuencia.
//  - Sueldo: la parte fija del neto se paga en cuotas (semanal 4, quincenal 2, mensual 1). En el último
//    pago del mes se paga todo lo que falte, así que una quinta semana o el redondeo no dejan saldo suelto.
//  - Comisiones (a mes vencido: la liquidación lleva las ventas del mes anterior): mensual -> todo junto con
//    el sueldo. Semanal/quincenal "en cada pago" -> en cuotas como el sueldo (el último pago lleva el resto).
//    "Todas juntas" -> se sugiere recién en el último pago del mes.
// ---------------------------------------------------------------------------
function ultimoPagoDelMes(freq, periodo, fecha) {
  const mes = fecha.slice(0, 7);
  if (mes > periodo) return true;
  if (mes < periodo) return false;
  const [y, m, d] = fecha.split('-').map(Number);
  const dias = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (freq === 'semanal') return d + 7 > dias;
  if (freq === 'quincenal') return d >= 16;
  return true;
}
function hoyAR() { return new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10); }

async function armarPagos(db, req, periodo, fechaISO) {
  fechaDe(fechaISO); // valida el formato
  const org = filtroOrg(req);
  const [empleados, liqs] = await Promise.all([
    db.collection('empleados').find(Object.assign({ activo: { $ne: false } }, org)).sort({ nombre: 1 }).toArray(),
    db.collection('sueldos_liquidaciones').find(Object.assign({ periodo }, org)).toArray()
  ]);
  const porEmp = new Map(liqs.map(l => [String(l.empleadoId), l]));
  const finDia = new Date(fechaISO + 'T23:59:59.999-03:00');
  const filas = [];
  for (const emp of empleados) {
    const freq = emp.frecuencia || 'mensual', modo = emp.comisionPago || 'fin_de_mes';
    const f = { empleadoId: String(emp._id), nombre: emp.nombre, sector: emp.sector, frecuencia: freq, comisionPago: modo, sinLiquidacion: false };
    const l = porEmp.get(String(emp._id));
    if (!l) { f.sinLiquidacion = true; filas.push(f); continue; }
    const saldo = Math.max(0, r2(l.neto - (l.totalPagado || 0)));
    const pagos = (l.pagos || []).filter(p => !p.anulado);
    const comPag = pagos.reduce((s, p) => s + (p.montoComision || 0), 0);
    const fijoPag = pagos.reduce((s, p) => s + p.monto - (p.montoComision || 0), 0);
    const fijoTotal = Math.max(0, r2(l.neto - (l.comisiones || 0)));
    const comTotal = r2(l.neto - fijoTotal);
    const fijoSaldo = Math.min(Math.max(0, r2(fijoTotal - fijoPag)), saldo);
    const comSaldo = Math.min(Math.max(0, r2(comTotal - comPag)), r2(saldo - fijoSaldo));
    const ultimo = ultimoPagoDelMes(freq, periodo, fechaISO);
    let comNueva = 0, comBase = 0, comHasta = null, avisos = [];
    const cuota = freq === 'mensual' || ultimo ? fijoSaldo : Math.min(fijoSaldo, r2(fijoTotal / CUOTAS[freq]));
    let comSug = 0;
    if (freq === 'mensual') comSug = comSaldo;
    else if (modo === 'con_sueldo') comSug = ultimo ? comSaldo : Math.min(comSaldo, r2(comTotal / CUOTAS[freq]));
    else comSug = ultimo ? comSaldo : 0;
    Object.assign(f, {
      liquidacionId: String(l._id), neto: l.neto, totalPagado: l.totalPagado || 0, saldo,
      fijoSaldo, sugeridoFijo: r2(cuota), comisionDisponible: comSaldo,
      sugeridaComision: r2(comSug), comisionNueva: comNueva, ultimoPago: ultimo, avisos,
      saldado: saldo <= 0.005
    });
    f._interno = { comBase, comHasta };
    filas.push(f);
  }
  return filas;
}

router.get('/pagos-periodo', authSueldosLectura, async (req, res) => {
  try {
    const periodo = validarPeriodo(req.query.periodo || periodoActual());
    const fecha = req.query.fecha || hoyAR();
    const filas = await conReintento(async () => {
      const db = await getDb();
      const nombres = Object.fromEntries((await db.collection('organizaciones').find({}).project({ nombre: 1 }).toArray()).map(o => [String(o._id), o.nombre]));
      const grupos = await porOrganizacion(db, req, async rq => (await armarPagos(db, rq, periodo, fecha)).map(f => Object.assign(f, { sucursal: nombres[String(rq.orgId)] || '' })));
      return [].concat(...grupos).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
    });
    filas.forEach(f => { delete f._interno; });
    res.json({ periodo, fecha, filas });
  } catch (e) { responder(res, e); }
});

// Paga a varios empleados juntos, desde la misma caja o banco. Cada uno es un egreso aparte.
router.post('/pagar-lote', authSueldosLectura, async (req, res) => {
  try {
    const b = req.body || {};
    const periodo = validarPeriodo(b.periodo);
    const fechaISO = b.fecha || hoyAR();
    const fecha = fechaDe(fechaISO);
    const items = Array.isArray(b.items) ? b.items : [];
    if (!items.length) throw err(400, 'No elegiste a nadie para pagar.');
    const out = await conReintento(async () => {
      const db = await getDb();
      // Con "Todas las sucursales", cada empleado se paga en la sucursal que tiene asignada (los movimientos de caja quedan en esa sucursal).
      // Viendo "todas las sucursales" el sistema pone como req.orgId la sucursal con la que se opera (para guardar), pero acá cada
      // empleado se paga en SU sucursal: se ignora esa y se usa la del empleado.
      const sucReq = req.vistaTodas ? null : req.orgId;
      const orgDe = new Map();
      if (!sucReq) (await db.collection('empleados').find({ _id: { $in: items.map(i => toObjectId(i.empleadoId)).filter(Boolean) } }).project({ orgId: 1 }).toArray()).forEach(e => orgDe.set(String(e._id), e.orgId));
      const grupos = new Map();
      for (const it of items) { const o = sucReq || orgDe.get(String(it.empleadoId)) || null; const k = String(o); if (!grupos.has(k)) grupos.set(k, { org: o, items: [] }); grupos.get(k).items.push(it); }
      const todos = [];
      for (const g of grupos.values()) {
      if (!g.org) { g.items.forEach(it => todos.push({ empleadoId: String(it.empleadoId), nombre: String(it.empleadoId), ok: false, error: 'El empleado no tiene sucursal asignada.' })); continue; }
      const req2 = Object.assign({}, req, { orgId: g.org });
      const filas = await armarPagos(db, req2, periodo, fechaISO);
      const resultados = [];
      for (const it of g.items) {
        const f = filas.find(x => x.empleadoId === String(it.empleadoId));
        const nombre = f ? f.nombre : String(it.empleadoId);
        try {
          if (!f || f.sinLiquidacion) throw err(400, 'No tiene liquidación en ' + periodo + '.');
          const fijo = monto(it.fijo, 'El sueldo'), com = monto(it.comision, 'La comisión');
          if (fijo > f.fijoSaldo + 0.005) throw err(400, 'El sueldo supera lo que falta pagar (' + f.fijoSaldo + ').');
          if (com > f.comisionDisponible + 0.005) throw err(400, 'La comisión supera lo disponible (' + f.comisionDisponible + ').');
          const total = r2(fijo + com);
          if (!(total > 0)) throw err(400, 'El monto tiene que ser mayor a 0.');
          await enTransaccion(async (dbt) => {
          const col = dbt.collection('sueldos_liquidaciones');
          let l = await col.findOne({ _id: toObjectId(f.liquidacionId) });
          // Comisión nueva (ventas desde el pago anterior): pasa a la liquidación aunque se pague de menos;
          // lo que no se pague queda como saldo de comisión para el próximo pago.
          if (f.comisionNueva > 0) {
            l.comisiones = r2((l.comisiones || 0) + f.comisionNueva);
            l.comisionBase = r2((l.comisionBase || 0) + f._interno.comBase);
            l.comisionHasta = f._interno.comHasta;
            calcular(l);
            await col.updateOne({ _id: l._id }, { $set: { comisiones: l.comisiones, comisionBase: l.comisionBase, comisionHasta: l.comisionHasta, bruto: l.bruto, costoEmpresa: l.costoEmpresa, neto: l.neto, estado: l.estado, updatedAt: new Date() } });
          } else if (f._interno && f._interno.comHasta && f.frecuencia !== 'mensual') {
            await col.updateOne({ _id: l._id }, { $set: { comisionHasta: f._interno.comHasta } });
          }
          l.frecuenciaPago = f.frecuencia;
          await registrarPago(dbt, req2, l, { monto: total, montoComision: com, fecha, cuentaTipo: b.cuentaTipo, cuentaId: b.cuentaId, nota: texto(b.nota) });
          });
          resultados.push({ empleadoId: f.empleadoId, nombre, ok: true, monto: total });
        } catch (e) {
          if (!e.status) throw e;
          resultados.push({ empleadoId: String(it.empleadoId), nombre, ok: false, error: e.message });
        }
      }
      todos.push(...resultados);
      }
      return todos;
    });
    res.json({ resultados: out, pagados: out.filter(r => r.ok).length, total: r2(out.filter(r => r.ok).reduce((s, r) => s + r.monto, 0)) });
  } catch (e) { responder(res, e); }
});


// Anular un pago de liquidación (sueldo o colocador): se revierte la caja/banco con un movimiento inverso, el pago queda marcado como anulado
// (no se borra) y la liquidación recalcula lo pagado y su estado, todo junto.
async function anularPagoLiquidacion(req, res, coleccion, origen, motivoDe, totalDe, campoEstado) {
  campoEstado = campoEstado || 'estado';
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const idx = Number(req.params.idx);
    const motivo = texto((req.body || {}).motivo);
    const out = await conReintento(() => enTransaccion(async (db) => {
      const l = await db.collection(coleccion).findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!l) throw err(404, 'Liquidación no encontrada.');
      const p = (l.pagos || [])[idx];
      if (!p) throw err(404, 'No se encontró ese pago.');
      if (p.anulado) throw err(400, 'Ese pago ya está anulado.');
      // Se marca primero (condicional) para que un doble clic no revierta la caja dos veces.
      const marca = await db.collection(coleccion).updateOne({ _id: id, ['pagos.' + idx + '.anulado']: { $ne: true } }, { $set: { ['pagos.' + idx + '.anulado']: true, ['pagos.' + idx + '.anuladoEn']: new Date(), ['pagos.' + idx + '.anuladoPor']: (req.usuario && req.usuario.nombre) || '', ['pagos.' + idx + '.anuladoMotivo']: motivo } });
      if (!marca.modifiedCount) throw err(409, 'Ese pago ya se estaba anulando.');
      // Todo en una transacción: si la reversa de caja falla, la marca de anulado también se deshace.
      await tesoreria.revertirEgresoPago(db, req, { movimientoId: p.movimientoId || null, cuentaTipo: p.cuentaTipo, cuentaId: p.cuentaId, monto: p.monto, origen, motivo: motivoDe(l), fecha: p.fecha, motivoAnulacion: motivo });
      if (p.anticipoId) await db.collection('sueldos_anticipos_colocador').updateOne({ _id: p.anticipoId }, { $set: { anulado: true, anuladoEn: new Date(), anuladoMotivo: motivo } });
      const pagos = (l.pagos || []).map((x, i) => i === idx ? Object.assign({}, x, { anulado: true }) : x);
      const totalPagado = r2(pagos.filter(x => !x.anulado).reduce((s, x) => s + x.monto, 0));
      const estado = estadoPago({ neto: totalDe(l), totalPagado });
      await db.collection(coleccion).updateOne({ _id: id }, { $set: { totalPagado, [campoEstado]: estado, updatedAt: new Date() } });
      return { ok: true, totalPagado, estado };
    }));
    res.json(out);
  } catch (e) { responder(res, e); }
}
router.post('/liquidaciones/:id/pagos/:idx/anular', authSueldosDoc, (req, res) => anularPagoLiquidacion(req, res, 'sueldos_liquidaciones', 'sueldo', l => null, l => l.neto));
router.post('/colocadores/liquidaciones/:id/pagos/:idx/anular', authSueldosDoc, (req, res) => anularPagoLiquidacion(req, res, 'sueldos_colocadores', 'sueldo_colocador', l => null, l => l.total));

router.post('/liquidaciones/:id/pagos', authSueldosDoc, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const b = req.body || {};
    const m = monto(b.monto, 'El monto');
    if (!(m > 0)) throw err(400, 'El monto tiene que ser mayor a 0.');
    const fecha = fechaDe(b.fecha), nota = texto(b.nota);
    const liq = await conReintento(() => enTransaccion(async (db) => {
      const l = await db.collection('sueldos_liquidaciones').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!l) throw err(404, 'Liquidación no encontrada.');
      return registrarPago(db, req, l, { monto: m, fecha, cuentaTipo: b.cuentaTipo, cuentaId: b.cuentaId, nota });
    }));
    res.json(liq);
  } catch (e) { responder(res, e); }
});

router.get('/liquidaciones/export', authSueldosLectura, async (req, res) => {
  try {
    const periodo = validarPeriodo(req.query.periodo || periodoActual());
    const liqs = await conReintento(async () => (await getDb()).collection('sueldos_liquidaciones').find(Object.assign({ periodo }, filtroOrg(req))).sort({ empleadoNombre: 1 }).toArray());
    const filas = liqs.map(l => ({ empleado: l.empleadoNombre, sector: SECTORES[l.sector] || l.sector, sueldo: l.sueldo, adicionales: l.adicionales, comisiones: l.comisiones || 0, aguinaldo: l.aguinaldo, cargas: l.cargasSociales,
      costo: l.costoEmpresa, descuentos: l.descuentos, adelantos: l.adelantosDescontados, neto: l.neto, pagado: l.totalPagado || 0, saldo: r2(l.neto - (l.totalPagado || 0)), estado: l.estado }));
    const t = resumir(liqs);
    filas.push({ empleado: 'TOTAL', costo: t.costoEmpresa, cargas: t.cargasSociales, neto: t.neto, pagado: t.pagado, saldo: t.saldo });
    exportarXlsx(res, 'sueldos-' + periodo + '.xlsx', [
      { clave: 'empleado', titulo: 'Empleado' }, { clave: 'sector', titulo: 'Sector' }, { clave: 'sueldo', titulo: 'Sueldo', tipo: 'numero' }, { clave: 'adicionales', titulo: 'Adicionales', tipo: 'numero' }, { clave: 'comisiones', titulo: 'Comisiones', tipo: 'numero' },
      { clave: 'aguinaldo', titulo: 'Aguinaldo', tipo: 'numero' }, { clave: 'cargas', titulo: 'Cargas sociales', tipo: 'numero' }, { clave: 'costo', titulo: 'Costo empresa', tipo: 'numero' },
      { clave: 'descuentos', titulo: 'Descuentos', tipo: 'numero' }, { clave: 'adelantos', titulo: 'Adelantos descontados', tipo: 'numero' }, { clave: 'neto', titulo: 'Neto a pagar', tipo: 'numero' },
      { clave: 'pagado', titulo: 'Pagado', tipo: 'numero' }, { clave: 'saldo', titulo: 'Saldo', tipo: 'numero' }, { clave: 'estado', titulo: 'Estado' }
    ], filas);
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Adelantos
// ---------------------------------------------------------------------------
router.get('/adelantos', authSueldosLectura, async (req, res) => {
  try {
    const match = Object.assign({}, filtroOrg(req));
    if (req.query.estado) match.estado = String(req.query.estado);
    if (req.query.empleadoId) { const e = toObjectId(req.query.empleadoId); if (!e) throw err(400, 'empleadoId inválido'); match.empleadoId = e; }
    const lista = await conReintento(async () => (await getDb()).collection('sueldos_adelantos').find(match).sort({ fecha: -1 }).limit(500).toArray());
    res.json(lista);
  } catch (e) { responder(res, e); }
});
router.post('/adelantos', authSueldosDoc, async (req, res) => {
  try {
    const b = req.body || {};
    const empId = toObjectId(b.empleadoId); if (!empId) throw err(400, 'Elegí el empleado.');
    const m = monto(b.monto, 'El monto'); if (!(m > 0)) throw err(400, 'El monto tiene que ser mayor a 0.');
    const fecha = fechaDe(b.fecha), nota = texto(b.nota);
    const doc = await conReintento(() => enTransaccion(async (db) => {
      const emp = await db.collection('empleados').findOne(Object.assign({ _id: empId }, filtroOrg(req)));
      if (!emp) throw err(404, 'Empleado no encontrado.');
      await egresoDeCuenta(db, req, { cuentaTipo: b.cuentaTipo, cuentaId: b.cuentaId, monto: m, motivo: 'Adelanto de sueldo ' + emp.nombre, observaciones: nota, origen: 'sueldo_adelanto', fecha });
      const d = { empleadoId: empId, empleadoNombre: emp.nombre, monto: m, fecha, nota, cuentaTipo: b.cuentaTipo, cuentaId: toObjectId(b.cuentaId), estado: 'pendiente', liquidacionId: null, usuarioNombre: (req.usuario && req.usuario.nombre) || '', orgId: req.orgId, createdAt: new Date() };
      const r = await db.collection('sueldos_adelantos').insertOne(d);
      return Object.assign(d, { _id: r.insertedId });
    }));
    res.json(doc);
  } catch (e) { responder(res, e); }
});
// Anular un adelanto que todavía no se descontó: se devuelve la plata a la misma caja o banco.
router.delete('/adelantos/:id', authSueldosDoc, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    await conReintento(() => enTransaccion(async (db) => {
      const a = await db.collection('sueldos_adelantos').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!a) throw err(404, 'Adelanto no encontrado.');
      if (a.estado !== 'pendiente') throw err(400, 'Este adelanto ya se descontó en una liquidación, no se puede anular.');
      await egresoDeCuenta(db, req, { cuentaTipo: a.cuentaTipo, cuentaId: a.cuentaId, monto: a.monto, motivo: 'Anulación adelanto de sueldo ' + a.empleadoNombre, origen: 'sueldo_adelanto_anulado', fecha: new Date(), tipo: 'ingreso' });
      await db.collection('sueldos_adelantos').deleteOne({ _id: id });
    }));
    res.json({ ok: true });
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Vacaciones (20/11/2026, pedido de Mato): panel para computar los días de cada empleado.
// Ley de Contrato de Trabajo, art. 150: días CORRIDOS según la antigüedad al 31/12 del año que se computa:
//   hasta 5 años: 14 · más de 5 y hasta 10: 21 · más de 10 y hasta 20: 28 · más de 20: 35.
// Art. 151: si no trabajó la mitad de los días del año (ingreso reciente), 1 día de descanso cada 20 de trabajo efectivo
// (acá se estima con los días corridos desde el ingreso, descontando los domingos: es una referencia, se corrige con un ajuste).
// Colección sueldos_vacaciones : { empleadoId, empleadoNombre, tipo ('goce'|'ajuste'), anio (año al que se imputan), desde, hasta,
//   dias (corridos; en un ajuste puede ser negativo), nota, usuarioNombre, orgId, createdAt }
// El saldo de años anteriores se arrastra solo desde el primer año en que el empleado tiene algún registro cargado.
// ---------------------------------------------------------------------------
function diasVacacionesCorresponden(fechaIngreso, anio) {
  if (!fechaIngreso) return { dias: 0, antiguedad: null, regla: 'Falta la fecha de ingreso' };
  const ing = new Date(fechaIngreso);
  const fin = new Date(Date.UTC(anio, 11, 31, 12));
  if (ing > fin) return { dias: 0, antiguedad: 0, regla: 'Todavía no había ingresado' };
  const diasTot = Math.floor((fin - ing) / 864e5) + 1;
  const antig = diasTot / 365.25;
  const inicioAnio = new Date(Date.UTC(anio, 0, 1, 12));
  const diasEnAnio = Math.floor((fin - (ing > inicioAnio ? ing : inicioAnio)) / 864e5) + 1;
  if (ing > inicioAnio && diasEnAnio < 183) {
    const domingos = Math.floor(diasEnAnio / 7);
    return { dias: Math.floor((diasEnAnio - domingos) / 20), antiguedad: r2(antig), regla: 'Menos de la mitad del año trabajado: 1 día cada 20 trabajados (estimado)' };
  }
  const dias = antig <= 5 ? 14 : antig <= 10 ? 21 : antig <= 20 ? 28 : 35;
  return { dias, antiguedad: r2(antig), regla: antig <= 5 ? 'Hasta 5 años: 14 días' : antig <= 10 ? 'Más de 5 y hasta 10 años: 21 días' : antig <= 20 ? 'Más de 10 y hasta 20 años: 28 días' : 'Más de 20 años: 35 días' };
}
router.get('/vacaciones', authSueldosLectura, async (req, res) => {
  try {
    const anio = parseInt(req.query.anio, 10) || new Date(Date.now() - 3 * 3600e3).getUTCFullYear();
    if (anio < 2000 || anio > 2100) throw err(400, 'Año inválido.');
    const out = await conReintento(async () => {
      const db = await getDb();
      const org = filtroOrg(req);
      const emps = await db.collection('empleados').find(Object.assign({ activo: { $ne: false } }, org)).sort({ nombre: 1 }).toArray();
      const regs = await db.collection('sueldos_vacaciones').find(Object.assign({}, org)).sort({ desde: -1, createdAt: -1 }).toArray();
      const filas = emps.map(e => {
        const propios = regs.filter(r => String(r.empleadoId) === String(e._id));
        const c = diasVacacionesCorresponden(e.fechaIngreso, anio);
        const sum = y => propios.filter(r => r.anio === y).reduce((s, r) => s + (r.dias || 0), 0);
        const tomados = propios.filter(r => r.anio === anio && r.tipo !== 'ajuste').reduce((s, r) => s + r.dias, 0);
        const ajuste = propios.filter(r => r.anio === anio && r.tipo === 'ajuste').reduce((s, r) => s + r.dias, 0);
        let anterior = 0;
        if (propios.length) {
          const primero = Math.min.apply(null, propios.map(r => r.anio));
          for (let y = Math.max(primero, e.fechaIngreso ? new Date(e.fechaIngreso).getUTCFullYear() : primero); y < anio; y++) {
            const cy = diasVacacionesCorresponden(e.fechaIngreso, y).dias;
            const tom = propios.filter(r => r.anio === y && r.tipo !== 'ajuste').reduce((s, r) => s + r.dias, 0);
            const aj = propios.filter(r => r.anio === y && r.tipo === 'ajuste').reduce((s, r) => s + r.dias, 0);
            anterior += cy + aj - tom;
          }
        }
        return { empleadoId: e._id, nombre: e.nombre, sector: e.sector, fechaIngreso: e.fechaIngreso || null, antiguedad: c.antiguedad, regla: c.regla,
          corresponden: c.dias, ajuste, tomados, saldoAnterior: anterior, saldo: c.dias + ajuste - tomados + anterior };
      });
      const idsAct = new Set(emps.map(e => String(e._id)));
      return { anio, empleados: filas, registros: regs.filter(r => r.anio === anio && idsAct.has(String(r.empleadoId))) };
    });
    res.json(out);
  } catch (e) { responder(res, e); }
});
router.post('/vacaciones', authSueldosDoc, async (req, res) => {
  try {
    const b = req.body || {};
    const empId = toObjectId(b.empleadoId); if (!empId) throw err(400, 'Elegí el empleado.');
    const tipo = b.tipo === 'ajuste' ? 'ajuste' : 'goce';
    let desde = null, hasta = null, dias;
    if (tipo === 'goce') {
      desde = fechaDe(b.desde); hasta = fechaDe(b.hasta || b.desde);
      if (hasta < desde) throw err(400, 'La fecha "hasta" no puede ser anterior a "desde".');
      dias = Math.round((hasta - desde) / 864e5) + 1;
      if (b.dias !== undefined && b.dias !== '' && b.dias !== null) { dias = Number(b.dias); if (!(dias > 0) || !Number.isFinite(dias)) throw err(400, 'Los días tienen que ser un número mayor a 0.'); }
    } else {
      dias = Number(b.dias); if (!Number.isFinite(dias) || dias === 0) throw err(400, 'Ingresá los días del ajuste (positivo suma, negativo resta).');
    }
    const anio = parseInt(b.anio, 10) || (desde ? new Date(desde.getTime() - 3 * 3600e3).getUTCFullYear() : new Date().getFullYear());
    const doc = await conReintento(async () => {
      const db = await getDb();
      const emp = await db.collection('empleados').findOne(Object.assign({ _id: empId }, filtroOrg(req)));
      if (!emp) throw err(404, 'Empleado no encontrado.');
      const d = { empleadoId: empId, empleadoNombre: emp.nombre, tipo, anio, desde, hasta, dias, nota: texto(b.nota), usuarioNombre: (req.usuario && req.usuario.nombre) || '', orgId: emp.orgId || req.orgId, createdAt: new Date() };
      const r = await db.collection('sueldos_vacaciones').insertOne(d);
      return Object.assign(d, { _id: r.insertedId });
    });
    res.json(doc);
  } catch (e) { responder(res, e); }
});
router.delete('/vacaciones/:id', authSueldosDoc, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const r = await conReintento(async () => (await getDb()).collection('sueldos_vacaciones').deleteOne(Object.assign({ _id: id }, filtroOrg(req))));
    if (!r.deletedCount) throw err(404, 'Registro no encontrado.');
    res.json({ ok: true });
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Colocadores (Gestión de Obras). Se les paga por m² de cada tarea terminada (100 % de los m² x el costo por m²
// que quedó aplicado a la tarea), en el mes en que se terminó la tarea (devengado). Acá se ven por mes, se
// liquidan (por colocador y mes, se puede ir completando a medida que se terminan tareas) y se pagan desde
// Tesorería, en pagos parciales (por ejemplo semanales).
//   sueldos_colocadores : { colocadorId, colocadorNombre, periodo, tipo (parcial = semana | final = cierre del mes),
//     desde, hasta, tareas: [{ obraId, tareaId, obra, tipoTrabajo, m2, costoPorM2, monto, fecha }], total,
//     pagos: [...], totalPagado, estado, orgId, ... }  (varias por colocador y mes: cada semana una parcial y al final el cierre)
// ---------------------------------------------------------------------------
function rangoPeriodo(p) { return { d0: new Date(p + '-01T00:00:00.000-03:00'), d1: finPeriodo(p) }; }

async function tareasTerminadasDelPeriodo(db, req, periodo, soloEspeciales) {
  const { d0, d1 } = rangoPeriodo(periodo);
  const filas = await db.collection('obras').aggregate([
    { $match: { 'tareas.estado': 'terminada' } }, { $unwind: '$tareas' },
    { $match: { 'tareas.estado': 'terminada', 'tareas.colocadorId': { $ne: null }, 'tareas.sinCostoM2': soloEspeciales ? true : { $ne: true }, 'tareas.fechaFinReal': { $gte: d0, $lte: d1 } } },
    { $project: { numero: 1, orgId: 1, cliente: '$cliente.nombre', t: '$tareas' } }
  ]).toArray();
  return filas.map(f => {
    const m2 = Number(f.t.m2Presupuestados || 0), costo = Number(f.t.costoPorM2Aplicado || 0);
    return { colocadorId: f.t.colocadorId, obraOrgId: f.orgId || null, obraId: f._id, tareaId: f.t._id, obra: ('#' + (f.numero || '') + ' ' + (f.cliente || '')).trim(), tipoTrabajo: f.t.tipoTrabajo || '', m2, costoPorM2: costo, monto: r2(m2 * costo), fecha: f.t.fechaFinReal };
  });
}

function isoAR(d) { return new Date(new Date(d).getTime() - 3 * 3600e3).toISOString().slice(0, 10); }

async function armarColocadores(db, req, periodo) {
  const org = filtroOrg(req);
  const todasTareas = await tareasTerminadasDelPeriodo(db, req, periodo);
  // Un colocador con sucursal asignada se liquida en esa sucursal (con todas sus tareas, sean de la obra que sean); sin asignar, en la sucursal de la obra.
  const colsInfo = await db.collection('obras_colocadores').find({}).project({ nombre: 1, orgId: 1, sucursalSueldoId: 1, activo: 1 }).toArray();
  const infoCol = new Map(colsInfo.map(c => [String(c._id), c]));
  const orgSel = req.orgId ? String(req.orgId) : null;
  const tareas = todasTareas.filter(t => {
    const c = infoCol.get(String(t.colocadorId));
    if (!orgSel) return true;
    if (c && c.sucursalSueldoId) return String(c.sucursalSueldoId) === orgSel;
    return String(t.obraOrgId) === orgSel;
  });
  const liqs = await db.collection('sueldos_colocadores').find(Object.assign({ periodo }, org)).sort({ createdAt: 1 }).toArray();
  const ids = tareas.map(t => t.tareaId);
  // tarea -> liquidación que la incluye (puede ser de otro mes si la fecha de fin se movió)
  const liqDe = new Map();
  if (ids.length) (await db.collection('sueldos_colocadores').find({ 'tareas.tareaId': { $in: ids } }).project({ 'tareas.tareaId': 1 }).toArray()).forEach(l => (l.tareas || []).forEach(t => liqDe.set(String(t.tareaId), String(l._id))));
  // También se listan los colocadores activos sin obras terminadas en el mes (en $ 0), para que se vean todos y se les
  // pueda cargar un trabajo especial. Con una sucursal elegida, solo los que se liquidan en ella (sucursalSueldoId o, si no, la suya).
  const activos = colsInfo.filter(c => c.activo !== false && (!orgSel || String(c.sucursalSueldoId || c.orgId || '') === orgSel)).map(c => String(c._id));
  const colIds = [...new Set([...tareas.map(t => String(t.colocadorId)), ...liqs.map(l => String(l.colocadorId)), ...activos])];
  // Obras asignadas que todavía no terminaron (no suman a pagar: solo para ver qué tiene cada colocador en curso).
  const asignadas = colIds.length ? await db.collection('obras').aggregate([
    { $match: { estado: { $nin: ['cancelada', 'terminada'] }, 'tareas.colocadorId': { $in: colIds.map(toObjectId) } } }, { $unwind: '$tareas' },
    { $match: { 'tareas.colocadorId': { $in: colIds.map(toObjectId) }, 'tareas.estado': { $ne: 'terminada' } } },
    { $project: { numero: 1, cliente: '$cliente.nombre', t: '$tareas' } }
  ]).toArray() : [];
  // Pagos a cuenta (anticipos) hechos sobre obras todavía sin liquidar: se descuentan solos al liquidar la tarea.
  const antsPend = colIds.length ? await db.collection('sueldos_anticipos_colocador').find({ colocadorId: { $in: colIds.map(toObjectId) }, anulado: { $ne: true }, descontadoEn: null }).sort({ fecha: 1 }).toArray() : [];
  const antDeTarea = new Map();
  antsPend.forEach(a => antDeTarea.set(String(a.tareaId), r2((antDeTarea.get(String(a.tareaId)) || 0) + a.monto)));
  const enCursoDe = new Map();
  asignadas.forEach(f => {
    const k = String(f.t.colocadorId), m2 = Number(f.t.m2Presupuestados || 0), costo = Number(f.t.costoPorM2Aplicado || 0);
    if (!enCursoDe.has(k)) enCursoDe.set(k, []);
    enCursoDe.get(k).push({ obraId: String(f._id), tareaId: String(f.t._id), m2Avance: f.t.m2Avance === undefined ? null : f.t.m2Avance, fechaAvance: f.t.fechaAvance || null, avances: f.t.avances || [], anticipado: antDeTarea.get(String(f.t._id)) || 0, obra: ('#' + (f.numero || '') + ' ' + (f.cliente || '')).trim(), tipoTrabajo: f.t.tipoTrabajo || '', m2, costoPorM2: costo, monto: f.t.sinCostoM2 ? null : r2(m2 * costo), estado: f.t.estado || 'asignada', fechaInicio: f.t.fechaInicio || null, fechaFinEstimada: f.t.fechaFinEstimada || null });
  });
  const cols = colIds.length ? await db.collection('obras_colocadores').find({ _id: { $in: colIds.map(toObjectId) } }).project({ nombre: 1 }).toArray() : [];
  const nombre = Object.fromEntries(cols.map(c => [String(c._id), c.nombre]));
  return colIds.map(cid => {
    const mias = tareas.filter(t => String(t.colocadorId) === cid).map(t => Object.assign({}, t, { liquidacionId: liqDe.get(String(t.tareaId)) || null, liquidada: liqDe.has(String(t.tareaId)), anticipo: liqDe.has(String(t.tareaId)) ? 0 : (antDeTarea.get(String(t.tareaId)) || 0) })).sort((a, b) => new Date(a.fecha) - new Date(b.fecha));
    const ls = liqs.filter(x => String(x.colocadorId) === cid).map(l => ({ _id: String(l._id), tipo: l.tipo || 'parcial', desde: l.desde || '', hasta: l.hasta || '', total: l.total, totalPagado: l.totalPagado || 0, saldo: r2(l.total - (l.totalPagado || 0)), estado: l.estado, pagos: l.pagos || [], cantTareas: (l.tareas || []).length }));
    return {
      colocadorId: cid, sucursalId: String(((infoCol.get(cid) || {}).sucursalSueldoId || (infoCol.get(cid) || {}).orgId || '')), asignado: !!(infoCol.get(cid) || {}).sucursalSueldoId,
      orgLiq: String(((infoCol.get(cid) || {}).sucursalSueldoId) || orgSel || ((mias.find(t => t.obraOrgId) || {}).obraOrgId) || (infoCol.get(cid) || {}).orgId || ''),
      nombre: nombre[cid] || (liqs.find(x => String(x.colocadorId) === cid) || {}).colocadorNombre || '(desconocido)',
      m2: r2(mias.reduce((s, t) => s + t.m2, 0)), devengado: r2(mias.reduce((s, t) => s + t.monto, 0)), pendienteLiquidar: r2(mias.filter(t => !t.liquidada).reduce((s, t) => s + Math.max(0, t.monto - t.anticipo), 0)),
      liquidado: r2(ls.reduce((s, l) => s + l.total, 0)), pagado: r2(ls.reduce((s, l) => s + l.totalPagado, 0) + antsPend.filter(a => String(a.colocadorId) === cid).reduce((s, a) => s + a.monto, 0)), saldo: r2(ls.reduce((s, l) => s + l.saldo, 0)),
      cerrado: ls.some(l => l.tipo === 'final'), tareas: mias, liquidaciones: ls, enCurso: enCursoDe.get(cid) || [],
      anticipos: antsPend.filter(a => String(a.colocadorId) === cid).map(a => ({ _id: String(a._id), obraId: String(a.obraId), tareaId: String(a.tareaId), obra: a.obra, tipoTrabajo: a.tipoTrabajo, monto: a.monto, fecha: a.fecha, nota: a.nota || '' }))
    };
  }).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
}

// Repara una tarea que quedó desfasada (obra terminada pero tarea sin terminar / sin fecha): la marca terminada.
router.post('/colocadores/tareas/reparar', authSueldosDoc, async (req, res) => {
  try {
    const obraId = toObjectId((req.body || {}).obraId), tareaId = toObjectId((req.body || {}).tareaId);
    if (!obraId || !tareaId) throw err(400, 'Datos inválidos.');
    const r = await conReintento(async () => {
      const db = await getDb();
      const obra = await db.collection('obras').findOne({ _id: obraId });
      if (!obra || obra.estado !== 'terminada') throw err(400, 'La obra no está terminada.');
      const t = (obra.tareas || []).find(x => String(x._id) === String(tareaId));
      if (!t) throw err(404, 'Tarea no encontrada.');
      const ahora = new Date();
      await db.collection('obras').updateOne({ _id: obraId, 'tareas._id': tareaId }, { $set: { 'tareas.$.estado': 'terminada', 'tareas.$.fechaFinReal': t.fechaFinReal || ahora, 'tareas.$.fechaInicio': t.fechaInicio || ahora, updatedAt: ahora } });
      return { ok: true };
    });
    res.json(r);
  } catch (e) { responder(res, e); }
});

router.get('/colocadores', authSueldosLectura, async (req, res) => {
  try {
    const periodo = validarPeriodo(req.query.periodo || periodoActual());
    const filas = await conReintento(async () => armarColocadores(await getDb(), req, periodo));
    const sum = k => r2(filas.reduce((s, f) => s + f[k], 0));
    // Tareas "a medida" (Otros, etc.) terminadas en el mes que no entran por m² y todavía no tienen su Trabajo especial cargado.
    const db2 = await getDb();
    const esp = await tareasTerminadasDelPeriodo(db2, req, periodo, true);
    const colsI = await db2.collection('obras_colocadores').find({}).project({ nombre: 1, sucursalSueldoId: 1 }).toArray();
    const infoC = new Map(colsI.map(c => [String(c._id), c]));
    const orgS = req.orgId ? String(req.orgId) : null;
    const cargados = await db2.collection('sueldos_tareas_especiales').find({ obraId: { $in: esp.map(t => t.obraId) } }).project({ obraId: 1, colocadorId: 1 }).toArray();
    const yaCargado = new Set(cargados.map(e => String(e.obraId) + '|' + String(e.colocadorId)));
    const especialesSinCargar = esp.filter(t => {
      const c = infoC.get(String(t.colocadorId));
      if (orgS && !(c && c.sucursalSueldoId ? String(c.sucursalSueldoId) === orgS : String(t.obraOrgId) === orgS)) return false;
      return !yaCargado.has(String(t.obraId) + '|' + String(t.colocadorId));
    }).map(t => ({ obra: t.obra, obraId: String(t.obraId), tipoTrabajo: t.tipoTrabajo, m2: t.m2, fecha: t.fecha, colocadorId: String(t.colocadorId), colocador: (infoC.get(String(t.colocadorId)) || {}).nombre || '' }));
    // Obras terminadas con colocador cuyas tareas no cuentan por estar incompletas (tarea sin terminar o sin fecha de fin).
    const incompletas = await db2.collection('obras').aggregate([
      { $match: { estado: 'terminada' } }, { $unwind: '$tareas' },
      { $match: { 'tareas.colocadorId': { $ne: null }, 'tareas.sinCostoM2': { $ne: true }, $or: [{ 'tareas.estado': { $ne: 'terminada' } }, { 'tareas.fechaFinReal': null }, { 'tareas.fechaFinReal': { $exists: false } }] } },
      { $project: { numero: 1, orgId: 1, cliente: '$cliente.nombre', updatedAt: 1, t: '$tareas' } }
    ]).toArray();
    const { d0: pd0, d1: pd1 } = rangoPeriodo(periodo);
    const tareasIncompletas = incompletas.filter(f => {
      const c = infoC.get(String(f.t.colocadorId));
      if (orgS && !(c && c.sucursalSueldoId ? String(c.sucursalSueldoId) === orgS : String(f.orgId) === orgS)) return false;
      return f.updatedAt && new Date(f.updatedAt) >= new Date(pd0.getTime() - 45 * 86400e3);
    }).map(f => ({ obraId: String(f._id), tareaId: String(f.t._id), obra: ('#' + (f.numero || '') + ' ' + (f.cliente || '')).trim(), tipoTrabajo: f.t.tipoTrabajo || '', colocador: (infoC.get(String(f.t.colocadorId)) || {}).nombre || '', motivo: f.t.estado !== 'terminada' ? 'tarea en estado ' + (f.t.estado || '-') : 'sin fecha de fin' }));
    res.json({ periodo, especialesSinCargar, tareasIncompletas, colocadores: filas, totales: { m2: sum('m2'), devengado: sum('devengado'), pendienteLiquidar: sum('pendienteLiquidar'), liquidado: sum('liquidado'), pagado: sum('pagado'), saldo: sum('saldo') } });
  } catch (e) { responder(res, e); }
});

// Liquidación parcial (semana): tareas terminadas del mes, todavía sin liquidar, hasta la fecha "hasta".
// Liquidación final (cierre del mes): todo lo que quede sin liquidar del mes. Cada una es un registro propio
// con sus pagos. Se puede hacer para un colocador o para todos.
router.post('/colocadores/liquidar', authSueldosLectura, async (req, res) => {
  try {
    const b = req.body || {};
    const periodo = validarPeriodo(b.periodo);
    const tipo = b.tipo === 'final' ? 'final' : 'parcial';
    const { d0, d1 } = rangoPeriodo(periodo);
    let corte = d1, hastaISO = isoAR(d1);
    if (tipo === 'parcial') {
      const h = fechaDe(b.hasta || hoyAR());
      if (h < d0) throw err(400, 'La fecha "hasta" tiene que estar dentro de ' + periodo + '.');
      hastaISO = isoAR(h) > isoAR(d1) ? isoAR(d1) : isoAR(h);
      corte = new Date(hastaISO + 'T23:59:59.999-03:00');
    }
    const soloCol = b.colocadorId ? String(b.colocadorId) : null;
    // Se lee FUERA de la transacción (igual que la pantalla): adentro, con los datos reales, la lectura devolvía 0 tareas.
    // En la vista "Todas las sucursales" resolverOrg pone, al guardar, la sucursal con la que se opera: eso filtraba las tareas de los
    // colocadores asignados a otra sucursal (0 tareas). Para leer se mira todo, y cada liquidación queda en la sucursal del colocador.
    const reqLectura = { orgId: req.vistaTodas ? null : req.orgId };
    const filas = await conReintento(async () => armarColocadores(await getDb(), reqLectura, periodo));
    const out = await conReintento(() => enTransaccion(async (db) => {
      let n = 0, tareasN = 0, total = 0, proxima = null;
      const liquidacionIds = [];
      const diag = { colocadores: filas.length, tareasMes: 0, liquidadas: 0, sinLiquidar: 0, fechasSinLiquidar: [], corte: hastaISO, soloCol: !!soloCol };
      for (const f of filas) {
        if (soloCol && f.colocadorId !== soloCol) continue;
        f.tareas.forEach(t => { diag.tareasMes++; if (t.liquidada) diag.liquidadas++; else { diag.sinLiquidar++; if (diag.fechasSinLiquidar.length < 6) diag.fechasSinLiquidar.push(isoAR(new Date(t.fecha))); } });
        let nuevas = f.tareas.filter(t => !t.liquidada && new Date(t.fecha) <= corte);
        if (nuevas.length) { // doble clic / otra pestaña: dentro de la transacción se confirma que ninguna ya esté liquidada
          const ya = await db.collection('sueldos_colocadores').find({ 'tareas.tareaId': { $in: nuevas.map(t => t.tareaId) } }).project({ 'tareas.tareaId': 1 }).toArray();
          const yaIds = new Set(); ya.forEach(l => (l.tareas || []).forEach(t => yaIds.add(String(t.tareaId))));
          nuevas = nuevas.filter(t => !yaIds.has(String(t.tareaId)));
        }
        f.tareas.filter(t => !t.liquidada && new Date(t.fecha) > corte).forEach(t => { const d = isoAR(new Date(t.fecha)); if (!proxima || d < proxima) proxima = d; });
        if (!nuevas.length) continue;
        const docs = nuevas.map(t => ({ obraId: t.obraId, tareaId: t.tareaId, obra: t.obra, tipoTrabajo: t.tipoTrabajo, m2: t.m2, costoPorM2: t.costoPorM2, monto: t.monto, fecha: t.fecha, especial: !!t.especial }));
        const suma = r2(docs.reduce((s, t) => s + t.monto, 0));
        const orgLiq = toObjectId(f.orgLiq) || req.orgId;
        if (!orgLiq) throw err(400, 'Asignale una sucursal a ' + f.nombre + ' (en la lista de colocadores) para poder liquidarlo.');
        // Los pagos a cuenta hechos mientras la obra estaba en curso entran como pagos ya hechos de esta liquidación (sin mover caja de nuevo).
        const ants = await db.collection('sueldos_anticipos_colocador').find({ tareaId: { $in: docs.map(t => t.tareaId) }, anulado: { $ne: true }, descontadoEn: null }).sort({ fecha: 1 }).toArray();
        const pagosAnt = ants.map(a => ({ monto: a.monto, fecha: a.fecha, cuentaTipo: a.cuentaTipo, cuentaId: a.cuentaId, nota: ('Pago a cuenta · ' + (a.obra || '') + (a.nota ? ' · ' + a.nota : '')).trim(), usuarioNombre: a.usuarioNombre || '', movimientoId: a.movimientoId || null, anticipoId: a._id }));
        const pagadoAnt = r2(pagosAnt.reduce((s, p) => s + p.monto, 0));
        const insLiq = await db.collection('sueldos_colocadores').insertOne({ colocadorId: toObjectId(f.colocadorId), colocadorNombre: f.nombre, periodo, tipo, desde: isoAR(nuevas[0].fecha), hasta: hastaISO, tareas: docs, total: suma, pagos: pagosAnt, totalPagado: pagadoAnt, estado: suma > 0 ? estadoPago({ neto: suma, totalPagado: pagadoAnt }) : 'pagada', orgId: orgLiq, createdAt: new Date(), updatedAt: new Date() });
        if (ants.length) await db.collection('sueldos_anticipos_colocador').updateMany({ _id: { $in: ants.map(a => a._id) } }, { $set: { descontadoEn: insLiq.insertedId, updatedAt: new Date() } });
        liquidacionIds.push({ id: String(insLiq.insertedId), colocadorId: String(f.colocadorId), total: suma, anticipos: pagadoAnt, saldo: r2(Math.max(0, suma - pagadoAnt)) });
        n++; tareasN += docs.length; total = r2(total + suma);
      }
      return { liquidados: n, tareas: tareasN, total, hasta: hastaISO, proximaFecha: tareasN ? null : proxima, diag, liquidaciones: liquidacionIds };
    }));
    res.json(out);
  } catch (e) { responder(res, e); }
});

router.post('/colocadores/liquidaciones/:id/pagos', authSueldosDoc, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const b = req.body || {};
    const m = monto(b.monto, 'El monto'); if (!(m > 0)) throw err(400, 'El monto tiene que ser mayor a 0.');
    const fecha = fechaDe(b.fecha), nota = texto(b.nota);
    const l = await conReintento(() => enTransaccion(async (db) => {
      const l = await db.collection('sueldos_colocadores').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!l) throw err(404, 'Liquidación no encontrada.');
      const saldo = r2(l.total - (l.totalPagado || 0));
      if (m > saldo + 0.005) throw err(400, 'El monto supera lo que falta pagar (' + saldo + ').');
      const mov = await egresoDeCuenta(db, req, { cuentaTipo: b.cuentaTipo, cuentaId: b.cuentaId, monto: m, motivo: 'Colocación ' + l.colocadorNombre + ' ' + l.periodo, observaciones: nota, origen: 'sueldo_colocador', fecha });
      l.pagos = (l.pagos || []).concat([{ monto: m, fecha, cuentaTipo: b.cuentaTipo, cuentaId: toObjectId(b.cuentaId), nota, usuarioNombre: (req.usuario && req.usuario.nombre) || '', movimientoId: mov && mov._id }]);
      l.totalPagado = r2((l.totalPagado || 0) + m);
      l.estado = estadoPago({ neto: l.total, totalPagado: l.totalPagado });
      await db.collection('sueldos_colocadores').updateOne({ _id: id }, { $set: { pagos: l.pagos, totalPagado: l.totalPagado, estado: l.estado, updatedAt: new Date() } });
      return l;
    }));
    res.json(l);
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Pagos a cuenta (anticipos) de obras en curso: en obras grandes se le va pagando al colocador antes de terminar.
// Sale de caja/banco en el momento; cuando la tarea se termina y se liquida, entra como pago ya hecho de esa liquidación.
// sueldos_anticipos_colocador: { colocadorId, colocadorNombre, obraId, tareaId, obra, tipoTrabajo, monto, fecha, cuentaTipo, cuentaId,
//   movimientoId, nota, usuarioNombre, orgId, descontadoEn (liquidación) | null, anulado }
// ---------------------------------------------------------------------------
router.post('/colocadores/anticipos', authSueldosDoc, async (req, res) => {
  try {
    const b = req.body || {};
    const colId = toObjectId(b.colocadorId), obraId = toObjectId(b.obraId), tareaId = toObjectId(b.tareaId);
    if (!colId || !obraId || !tareaId) throw err(400, 'Datos inválidos.');
    // Avance de obra (m² hechos hasta hoy): opcional. Se puede registrar solo el avance (monto 0) o avance + pago a cuenta.
    const m2Avance = b.m2Avance === '' || b.m2Avance === undefined || b.m2Avance === null ? null : Number(b.m2Avance);
    if (m2Avance !== null && !(m2Avance >= 0)) throw err(400, 'Los m² de avance no son válidos.');
    const m = b.monto === '' || b.monto === undefined || b.monto === null ? 0 : monto(b.monto, 'El monto');
    if (!(m > 0) && m2Avance === null) throw err(400, 'Poné el monto a pagar o los m² de avance.');
    const fecha = fechaDe(b.fecha), nota = texto(b.nota);
    const out = await conReintento(() => enTransaccion(async (db) => {
      const obra = await db.collection('obras').findOne({ _id: obraId });
      const t = obra && (obra.tareas || []).find(x => String(x._id) === String(tareaId));
      if (!t) throw err(404, 'No se encontró esa tarea de la obra.');
      if (String(t.colocadorId) !== String(colId)) throw err(400, 'Esa tarea no está asignada a este colocador.');
      const yaLiq = await db.collection('sueldos_colocadores').findOne({ 'tareas.tareaId': tareaId });
      if (yaLiq) throw err(400, 'Esa tarea ya está liquidada: pagá desde su liquidación.');
      const c = await db.collection('obras_colocadores').findOne({ _id: colId }, { projection: { nombre: 1 } });
      const etiqueta = ('#' + (obra.numero || '') + ' ' + ((obra.cliente && obra.cliente.nombre) || '')).trim();
      if (m2Avance !== null) {
        const tot = Number(t.m2Presupuestados || 0);
        if (tot > 0 && m2Avance > tot + 0.005) throw err(400, 'El avance (' + m2Avance + ' m²) supera los m² de la tarea (' + tot + ').');
        const av = { fecha, m2: m2Avance, nota, usuarioNombre: (req.usuario && req.usuario.nombre) || '', monto: m };
        await db.collection('obras').updateOne({ _id: obraId, 'tareas._id': tareaId }, { $set: { 'tareas.$.m2Avance': m2Avance, 'tareas.$.fechaAvance': fecha, updatedAt: new Date() }, $push: { 'tareas.$.avances': av } });
      }
      if (!(m > 0)) return { ok: true, soloAvance: true, m2Avance };
      const mov = await egresoDeCuenta(db, req, { cuentaTipo: b.cuentaTipo, cuentaId: b.cuentaId, monto: m, motivo: 'Pago a cuenta colocación ' + ((c && c.nombre) || '') + ' · ' + etiqueta, observaciones: nota, origen: 'sueldo_colocador', fecha });
      const doc = { colocadorId: colId, colocadorNombre: (c && c.nombre) || '', obraId, tareaId, obra: etiqueta, tipoTrabajo: t.tipoTrabajo || '', monto: m, m2Avance, fecha, cuentaTipo: b.cuentaTipo, cuentaId: toObjectId(b.cuentaId), movimientoId: (mov && mov._id) || null, nota, usuarioNombre: (req.usuario && req.usuario.nombre) || '', orgId: req.orgId, descontadoEn: null, anulado: false, createdAt: new Date(), updatedAt: new Date() };
      const r = await db.collection('sueldos_anticipos_colocador').insertOne(doc);
      return Object.assign(doc, { _id: r.insertedId });
    }));
    res.json(out);
  } catch (e) { responder(res, e); }
});

router.post('/colocadores/anticipos/:id/anular', authSueldosDoc, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const motivo = texto((req.body || {}).motivo);
    const out = await conReintento(() => enTransaccion(async (db) => {
      const a = await db.collection('sueldos_anticipos_colocador').findOne({ _id: id });
      if (!a) throw err(404, 'Pago a cuenta no encontrado.');
      if (a.anulado) throw err(400, 'Ese pago ya está anulado.');
      if (a.descontadoEn) throw err(400, 'Ese pago ya se descontó en una liquidación: anulalo desde ahí.');
      const marca = await db.collection('sueldos_anticipos_colocador').updateOne({ _id: id, anulado: { $ne: true } }, { $set: { anulado: true, anuladoEn: new Date(), anuladoPor: (req.usuario && req.usuario.nombre) || '', anuladoMotivo: motivo, updatedAt: new Date() } });
      if (!marca.modifiedCount) throw err(409, 'Ese pago ya se estaba anulando.');
      await tesoreria.revertirEgresoPago(db, req, { movimientoId: a.movimientoId || null, cuentaTipo: a.cuentaTipo, cuentaId: a.cuentaId, monto: a.monto, origen: 'sueldo_colocador', motivo: null, fecha: a.fecha, motivoAnulacion: motivo });
      return { ok: true };
    }));
    res.json(out);
  } catch (e) { responder(res, e); }
});

// Deshacer una liquidación sin pagos: las tareas vuelven a quedar pendientes de liquidar.
router.delete('/colocadores/liquidaciones/:id', authSueldosDoc, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    await conReintento(async () => {
      const db = await getDb();
      const l = await db.collection('sueldos_colocadores').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!l) throw err(404, 'Liquidación no encontrada.');
      // Los pagos a cuenta descontados no impiden deshacerla: vuelven a quedar como pagos a cuenta de la obra.
      if ((l.pagos || []).some(p => !p.anulado && !p.anticipoId)) throw err(400, 'Esta liquidación ya tiene pagos registrados, no se puede borrar.');
      await db.collection('sueldos_anticipos_colocador').updateMany({ descontadoEn: id, anulado: { $ne: true } }, { $set: { descontadoEn: null, updatedAt: new Date() } });
      await db.collection('sueldos_colocadores').deleteOne({ _id: id });
    });
    res.json({ ok: true });
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Sucursal de cada empleado y colocador (asignación y traslado del historial)
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Trabajos especiales: obras atípicas que se presupuestan una por una. Se carga el monto acordado de cada tarea, se marca terminada
// y entra a la liquidación del colocador como cualquier otra tarea (se liquida y se paga con el mismo circuito).
// sueldos_tareas_especiales: { colocadorId, colocadorNombre, obra, descripcion, monto, estado (pendiente|terminada), fechaFin, orgId }
// ---------------------------------------------------------------------------
router.get('/colocadores/lista', authSueldosLectura, async (req, res) => {
  try {
    const l = await conReintento(async () => (await getDb()).collection('obras_colocadores').find({ activo: { $ne: false } }).project({ nombre: 1 }).sort({ nombre: 1 }).toArray());
    res.json(l.map(c => ({ _id: String(c._id), nombre: c.nombre })));
  } catch (e) { responder(res, e); }
});
async function liquidadaLa(db, tareaId) { return !!(await db.collection('sueldos_colocadores').findOne({ 'tareas.tareaId': tareaId }, { projection: { _id: 1 } })); }
// Obras del sistema a las que se puede imputar un trabajo especial (para ver la rentabilidad de cada obra).
router.get('/colocadores/obras-lista', authSueldosLectura, async (req, res) => {
  try {
    const l = await conReintento(async () => (await getDb()).collection('obras').find(Object.assign({ estado: { $ne: 'cancelada' } }, filtroOrg(req)))
      .project({ numero: 1, 'cliente.nombre': 1, 'cliente.direccion': 1 }).sort({ numero: -1 }).limit(500).toArray());
    res.json(l.map(o => ({ _id: String(o._id), numero: o.numero, cliente: (o.cliente && o.cliente.nombre) || '', direccion: (o.cliente && o.cliente.direccion) || '' })));
  } catch (e) { responder(res, e); }
});
// Datos de la obra a guardar en el trabajo especial (obraId null = sin obra del sistema).
async function datosObraEspecial(db, req, obraIdRaw) {
  if (!obraIdRaw) return { obraId: null, obraNumero: null, obraTexto: '' };
  const oid = toObjectId(obraIdRaw); if (!oid) throw err(400, 'obraId inválido');
  // La obra se busca en la sucursal que se está mirando (no en la del colocador, a la que pasa req.orgId para liquidar): pueden ser distintas.
  const u = req.usuario || {};
  const orgObra = req.orgVista !== undefined ? req.orgVista : req.orgId;
  const filtro = orgObra ? { orgId: orgObra } : ((u.rol && u.rol.protegido) ? {} : { orgId: { $in: u.orgIds || [] } });
  const o = await db.collection('obras').findOne(Object.assign({ _id: oid }, filtro), { projection: { numero: 1, 'cliente.nombre': 1 } });
  if (!o) throw err(400, 'La obra no existe (o no pertenece a esta sucursal).');
  return { obraId: oid, obraNumero: o.numero, obraTexto: '#' + o.numero + ' ' + ((o.cliente && o.cliente.nombre) || '') };
}
router.get('/colocadores/especiales', authSueldosLectura, async (req, res) => {
  try {
    const lista = await conReintento(async () => {
      const db = await getDb();
      const l = await db.collection('sueldos_tareas_especiales').find(filtroOrg(req)).sort({ createdAt: -1 }).limit(500).toArray();
      const liq = new Set();
      if (l.length) (await db.collection('sueldos_colocadores').find({ 'tareas.tareaId': { $in: l.map(x => x._id) } }).project({ 'tareas.tareaId': 1 }).toArray()).forEach(d => (d.tareas || []).forEach(t => liq.add(String(t.tareaId))));
      return l.map(x => Object.assign(x, { liquidada: liq.has(String(x._id)) }));
    });
    res.json(lista);
  } catch (e) { responder(res, e); }
});
function datosEspecial(b) {
  const descripcion = texto(b.descripcion), obra = texto(b.obra);
  const m = monto(b.monto, 'El monto');
  if (!descripcion) throw err(400, 'Escribí qué trabajo es.');
  if (!(m > 0)) throw err(400, 'El monto tiene que ser mayor a 0.');
  return { descripcion, obra, monto: m };
}
router.post('/colocadores/especiales', authSueldosDoc, async (req, res) => {
  try {
    const b = req.body || {};
    const colId = toObjectId(b.colocadorId); if (!colId) throw err(400, 'Elegí el colocador.');
    const doc = await conReintento(async () => {
      const db = await getDb();
      const c = await db.collection('obras_colocadores').findOne({ _id: colId });
      if (!c) throw err(404, 'Colocador no encontrado.');
      const ob = await datosObraEspecial(db, req, b.obraId);
      const d = Object.assign(datosEspecial(b), { obraId: ob.obraId, obraNumero: ob.obraNumero, colocadorId: colId, colocadorNombre: c.nombre, estado: 'pendiente', fechaFin: null, pagos: [], totalPagado: 0, estadoPago: 'pendiente', orgId: c.sucursalSueldoId || req.orgId, usuarioNombre: (req.usuario && req.usuario.nombre) || '', createdAt: new Date(), updatedAt: new Date() });
      if (ob.obraId && !d.obra) d.obra = ob.obraTexto;
      if (b.terminada) { d.estado = 'terminada'; d.fechaFin = fechaDe(b.fechaFin); }
      const r = await db.collection('sueldos_tareas_especiales').insertOne(d);
      return Object.assign(d, { _id: r.insertedId });
    });
    res.json(doc);
  } catch (e) { responder(res, e); }
});
async function cambiarEspecial(req, res, fn) {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const out = await conReintento(async () => {
      const db = await getDb();
      const e = await db.collection('sueldos_tareas_especiales').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!e) throw err(404, 'Trabajo no encontrado.');
      if (await liquidadaLa(db, id)) throw err(400, 'Este trabajo ya está en una liquidación: para tocarlo primero hay que deshacer esa liquidación (si no tiene pagos).');
      return fn(db, e, id);
    });
    res.json(out);
  } catch (e) { responder(res, e); }
}
// Pagos parciales de un trabajo especial: se carga el monto acordado y se va pagando de a partes (anticipos, avance, saldo).
router.post('/colocadores/especiales/:id/pagos', authSueldosDoc, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const b = req.body || {};
    const m = monto(b.monto, 'El monto'); if (!(m > 0)) throw err(400, 'El monto tiene que ser mayor a 0.');
    const fecha = fechaDe(b.fecha), nota = texto(b.nota);
    const out = await conReintento(() => enTransaccion(async (db) => {
      const e = await db.collection('sueldos_tareas_especiales').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!e) throw err(404, 'Trabajo no encontrado.');
      const saldo = r2(e.monto - (e.totalPagado || 0));
      if (m > saldo + 0.005) throw err(400, 'El monto supera lo que falta pagar (' + saldo + ').');
      const mov = await egresoDeCuenta(db, req, { cuentaTipo: b.cuentaTipo, cuentaId: b.cuentaId, monto: m, motivo: 'Colocación ' + e.colocadorNombre + ' · ' + (e.obra || e.descripcion), observaciones: nota, origen: 'sueldo_colocador', fecha });
      const pago = { monto: m, fecha, cuentaTipo: b.cuentaTipo, cuentaId: toObjectId(b.cuentaId), nota, usuarioNombre: (req.usuario && req.usuario.nombre) || '', movimientoId: mov && mov._id };
      const totalPagado = r2((e.totalPagado || 0) + m);
      await db.collection('sueldos_tareas_especiales').updateOne({ _id: id }, { $push: { pagos: pago }, $set: { totalPagado, estadoPago: estadoPago({ neto: e.monto, totalPagado }), updatedAt: new Date() } });
      return db.collection('sueldos_tareas_especiales').findOne({ _id: id });
    }));
    res.json(out);
  } catch (e) { responder(res, e); }
});
router.post('/colocadores/especiales/:id/pagos/:idx/anular', authSueldosDoc, (req, res) => anularPagoLiquidacion(req, res, 'sueldos_tareas_especiales', 'sueldo_colocador', l => null, l => l.monto, 'estadoPago'));

router.put('/colocadores/especiales/:id', authSueldosDoc, (req, res) => cambiarEspecial(req, res, async (db, e, id) => {
  const d = datosEspecial(req.body || {});
  if ((req.body || {}).obraId !== undefined) {
    const ob = await datosObraEspecial(db, req, req.body.obraId);
    d.obraId = ob.obraId; d.obraNumero = ob.obraNumero;
    if (ob.obraId && !d.obra) d.obra = ob.obraTexto;
  }
  if (d.monto + 0.005 < (e.totalPagado || 0)) throw err(400, 'El monto no puede quedar por debajo de lo ya pagado (' + r2(e.totalPagado) + '). Anulá algún pago primero.');
  await db.collection('sueldos_tareas_especiales').updateOne({ _id: id }, { $set: Object.assign(d, { estadoPago: estadoPago({ neto: d.monto, totalPagado: e.totalPagado || 0 }), updatedAt: new Date() }) }); return { ok: true };
}));
router.post('/colocadores/especiales/:id/terminar', authSueldosDoc, (req, res) => cambiarEspecial(req, res, async (db, e, id) => {
  const fecha = fechaDe((req.body || {}).fecha);
  await db.collection('sueldos_tareas_especiales').updateOne({ _id: id }, { $set: { estado: 'terminada', fechaFin: fecha, updatedAt: new Date() } }); return { ok: true };
}));
router.post('/colocadores/especiales/:id/reabrir', authSueldosDoc, (req, res) => cambiarEspecial(req, res, async (db, e, id) => {
  await db.collection('sueldos_tareas_especiales').updateOne({ _id: id }, { $set: { estado: 'pendiente', fechaFin: null, updatedAt: new Date() } }); return { ok: true };
}));
router.delete('/colocadores/especiales/:id', authSueldosDoc, (req, res) => cambiarEspecial(req, res, async (db, e, id) => {
  if ((e.totalPagado || 0) > 0) throw err(400, 'Ya tiene pagos: anulalos primero para poder borrarlo.');
  await db.collection('sueldos_tareas_especiales').deleteOne({ _id: id }); return { ok: true };
}));

router.get('/sucursales', authSueldosLectura, async (req, res) => {
  try {
    const db = await getDb();
    const protegido = req.usuario && req.usuario.rol && req.usuario.rol.protegido;
    const q = protegido ? {} : { _id: { $in: ((req.usuario && req.usuario.orgIds) || []).map(toObjectId).filter(Boolean) } };
    const lista = await conReintento(async () => db.collection('organizaciones').find(q).project({ nombre: 1 }).sort({ nombre: 1 }).toArray());
    res.json(lista.map(o => ({ _id: String(o._id), nombre: o.nombre })));
  } catch (e) { responder(res, e); }
});
function regexNombre(n) { return String(n || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
// Asigna la sucursal de un empleado o colocador y, si se pide, mueve con él lo ya registrado: liquidaciones, adelantos y los movimientos de caja/banco de esos pagos.
router.post('/mover-sucursal', authSueldosLectura, async (req, res) => {
  try {
    const b = req.body || {};
    const tipo = b.tipo === 'colocador' ? 'colocador' : 'empleado';
    const id = toObjectId(b.id), nuevo = toObjectId(b.orgId);
    if (!id || !nuevo) throw err(400, 'Faltan datos.');
    const protegido = req.usuario && req.usuario.rol && req.usuario.rol.protegido;
    if (!protegido && !((req.usuario && req.usuario.orgIds) || []).some(o => String(o) === String(nuevo))) throw err(403, 'No tenés acceso a esa sucursal.');
    const mover = b.moverHistorial !== false;
    const out = await conReintento(() => enTransaccion(async (db) => {
      if (!(await db.collection('organizaciones').findOne({ _id: nuevo }))) throw err(404, 'Sucursal no encontrada.');
      const ahora = new Date();
      const extraMov = [];
      let nombre, anteriores = new Set(), liqCol, r = { liquidaciones: 0, adelantos: 0, movimientos: 0 };
      if (tipo === 'empleado') {
        const e = await db.collection('empleados').findOne({ _id: id });
        if (!e) throw err(404, 'Empleado no encontrado.');
        nombre = e.nombre; liqCol = 'sueldos_liquidaciones'; if (e.orgId) anteriores.add(String(e.orgId));
        await db.collection('empleados').updateOne({ _id: id }, { $set: { orgId: nuevo, updatedAt: ahora } });
      } else {
        const c = await db.collection('obras_colocadores').findOne({ _id: id });
        if (!c) throw err(404, 'Colocador no encontrado.');
        nombre = c.nombre; liqCol = 'sueldos_colocadores';
        await db.collection('obras_colocadores').updateOne({ _id: id }, { $set: { sucursalSueldoId: nuevo, updatedAt: ahora } });
      }
      if (!mover) return r;
      const campo = tipo === 'empleado' ? 'empleadoId' : 'colocadorId';
      if (tipo === 'colocador') { const es = await db.collection('sueldos_tareas_especiales').find({ colocadorId: id }).project({ pagos: 1 }).toArray(); es.forEach(x => (x.pagos || []).forEach(p => p.movimientoId && extraMov.push(p.movimientoId))); await db.collection('sueldos_tareas_especiales').updateMany({ colocadorId: id }, { $set: { orgId: nuevo } }); }
      const liqs = await db.collection(liqCol).find({ [campo]: id }).project({ orgId: 1, pagos: 1 }).toArray();
      liqs.forEach(l => l.orgId && anteriores.add(String(l.orgId)));
      const movIds = extraMov;
      liqs.forEach(l => (l.pagos || []).forEach(p => p.movimientoId && movIds.push(p.movimientoId)));
      r.liquidaciones = (await db.collection(liqCol).updateMany({ [campo]: id, orgId: { $ne: nuevo } }, { $set: { orgId: nuevo, updatedAt: ahora } })).modifiedCount;
      const ors = [];
      if (movIds.length) ors.push({ _id: { $in: movIds } }, { reversaDe: { $in: movIds } });
      const n = regexNombre(nombre);
      const orgsViejas = [...anteriores].map(toObjectId).filter(Boolean);
      if (tipo === 'empleado') {
        r.adelantos = (await db.collection('sueldos_adelantos').updateMany({ empleadoId: id, orgId: { $ne: nuevo } }, { $set: { orgId: nuevo } })).modifiedCount;
        if (orgsViejas.length) ors.push({ orgId: { $in: orgsViejas }, origen: { $in: ['sueldo', 'sueldos', 'sueldo_adelanto', 'sueldo_adelanto_anulado', 'anulacion_pago'] }, motivo: { $regex: '^(Anulación — )?(Sueldo|Adelanto de sueldo|Anulación adelanto de sueldo) ' + n + '( |$)' } });
      } else if (orgsViejas.length) {
        ors.push({ orgId: { $in: orgsViejas }, origen: { $in: ['sueldo_colocador', 'anulacion_pago'] }, motivo: { $regex: '^(Anulación — )?Colocación ' + n + ' ' } });
      }
      if (ors.length) r.movimientos = (await db.collection('tesoreria_movimientos').updateMany({ $or: ors, orgId: { $ne: nuevo } }, { $set: { orgId: nuevo } })).modifiedCount;
      return r;
    }));
    res.json(out);
  } catch (e) { responder(res, e); }
});


// ---------------------------------------------------------------------------
// Cargas sociales (F.931) — 22/10/2026, pedido de Mato: el pago del F.931 (VEP) se carga acá, desde Sueldos, y se
// prorratea entre las sucursales con porcentajes fijos. La plata sale UNA sola vez, del banco/caja elegido (egreso de
// Tesorería); cada sucursal ve su parte como costo en el Estado de resultados (sin deudas entre sucursales).
// Para el período del F.931, ese monto REEMPLAZA a las cargas sociales estimadas de las liquidaciones (informes.js);
// mientras no esté cargado, el resultado sigue usando lo liquidado.
// Colecciones: sueldos_f931 { periodo, fecha, vep, transaccion, conceptos:[{codigo,nombre,monto}], total,
//   reparto:[{orgId, orgNombre, pct, monto}], cuentaTipo, cuentaId, movimientoId, orgPagadoraId, estado
//   (activo|anulado), usuarioNombre, createdAt }; sueldos_f931_config { clave:'reparto', reparto:[{orgId, pct}] }.
// ---------------------------------------------------------------------------
const CONCEPTOS_F931 = [
  { codigo: '351', nombre: 'Contribuciones Seg. Social' }, { codigo: '301', nombre: 'Empleador - Aportes Seg. Social' },
  { codigo: '352', nombre: 'Contribuciones Obra Social' }, { codigo: '302', nombre: 'Aportes Obras Sociales' },
  { codigo: '312', nombre: 'Aseg. Riesgo de Trabajo (Ley 24557)' }, { codigo: '28', nombre: 'Seguro de Vida Colectivo' }
];
async function repartoConfig(db) {
  const c = await db.collection('sueldos_f931_config').findOne({ clave: 'reparto' });
  return (c && c.reparto) || [];
}
// Reparte `total` según los % (el último absorbe el redondeo). Devuelve [{orgId, pct, monto}].
function repartirPorPct(total, reparto) {
  const out = []; let acum = 0;
  reparto.forEach((r, i) => {
    const m = i === reparto.length - 1 ? r2(total - acum) : r2(total * Number(r.pct) / 100);
    acum = r2(acum + m); out.push({ orgId: r.orgId, pct: Number(r.pct), monto: m });
  });
  return out;
}
router.post('/f931/leer', authSueldosLectura, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.archivoBase64) return res.status(400).json({ error: 'Falta el archivo.' });
    res.json(await require('./facturaIA').leerF931ConIA({ base64: b.archivoBase64, mimeType: b.mimeType, nombreArchivo: b.nombreArchivo }));
  } catch (e) { res.status(e.status || 500).json({ error: e.message || 'No se pudo leer el comprobante.' }); }
});
router.get('/f931/config', authSueldosLectura, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      const orgs = await db.collection('organizaciones').find({}).project({ nombre: 1 }).sort({ nombre: 1 }).toArray();
      const reparto = await repartoConfig(db);
      const pct = new Map(reparto.map(r => [String(r.orgId), Number(r.pct)]));
      return { conceptos: CONCEPTOS_F931, sucursales: orgs.map(o => ({ _id: String(o._id), nombre: o.nombre, pct: pct.has(String(o._id)) ? pct.get(String(o._id)) : 0 })), configurado: reparto.length > 0 };
    });
    res.json(out);
  } catch (e) { responder(res, e); }
});
router.put('/f931/config', authSueldosLectura, async (req, res) => {
  try {
    const lista = Array.isArray((req.body || {}).reparto) ? req.body.reparto : [];
    const reparto = lista.map(r => ({ orgId: toObjectId(r.orgId), pct: r2(Number(r.pct) || 0) })).filter(r => r.orgId && r.pct > 0);
    if (!reparto.length) throw err(400, 'Cargá el porcentaje de al menos una sucursal.');
    const suma = r2(reparto.reduce((s, r) => s + r.pct, 0));
    if (Math.abs(suma - 100) > 0.01) throw err(400, 'Los porcentajes tienen que sumar 100 (ahora suman ' + suma + ').');
    await conReintento(async () => {
      const db = await getDb();
      await db.collection('sueldos_f931_config').updateOne({ clave: 'reparto' }, { $set: { clave: 'reparto', reparto, updatedAt: new Date(), por: (req.usuario && req.usuario.nombre) || '' } }, { upsert: true });
    });
    res.json({ ok: true });
  } catch (e) { responder(res, e); }
});
// Lista de F.931 de un período + control contra las cargas sociales liquidadas (por sucursal).
router.get('/f931', authSueldosLectura, async (req, res) => {
  try {
    const periodo = validarPeriodo(req.query.periodo || periodoActual());
    const out = await conReintento(async () => {
      const db = await getDb();
      const lista = await db.collection('sueldos_f931').find({ periodo }).sort({ fecha: -1, createdAt: -1 }).toArray();
      const liq = await db.collection('sueldos_liquidaciones').aggregate([{ $match: { periodo } }, { $group: { _id: '$orgId', cargas: { $sum: '$cargasSociales' } } }]).toArray();
      const orgs = Object.fromEntries((await db.collection('organizaciones').find({}).project({ nombre: 1 }).toArray()).map(o => [String(o._id), o.nombre]));
      const activos = lista.filter(f => f.estado !== 'anulado');
      const pagadoPorOrg = {};
      activos.forEach(f => (f.reparto || []).forEach(r => { pagadoPorOrg[String(r.orgId)] = r2((pagadoPorOrg[String(r.orgId)] || 0) + r.monto); }));
      const control = {};
      liq.forEach(l => { control[String(l._id)] = { liquidado: r2(l.cargas), pagado: 0 }; });
      Object.keys(pagadoPorOrg).forEach(k => { control[k] = Object.assign(control[k] || { liquidado: 0 }, { pagado: pagadoPorOrg[k] }); });
      return {
        periodo,
        f931: lista.map(f => Object.assign({}, f, { _id: String(f._id), cuentaId: f.cuentaId ? String(f.cuentaId) : null, reparto: (f.reparto || []).map(r => Object.assign({}, r, { orgId: String(r.orgId) })) })),
        control: Object.keys(control).map(k => ({ orgId: k, sucursal: orgs[k] || '', liquidado: control[k].liquidado || 0, pagado: control[k].pagado || 0, diferencia: r2((control[k].pagado || 0) - (control[k].liquidado || 0)) })).sort((a, b) => a.sucursal.localeCompare(b.sucursal, 'es'))
      };
    });
    res.json(out);
  } catch (e) { responder(res, e); }
});
router.post('/f931', authSueldosLectura, async (req, res) => {
  try {
    const b = req.body || {};
    if (!req.orgId) throw err(400, 'Elegí con qué sucursal estás trabajando: es la que paga (de ahí sale el egreso de Tesorería).');
    const periodo = validarPeriodo(b.periodo);
    const fechaISO = b.fecha || hoyAR();
    const fecha = fechaDe(fechaISO);
    const conceptos = (Array.isArray(b.conceptos) ? b.conceptos : []).map(c => ({ codigo: texto(c.codigo), nombre: texto(c.nombre), monto: monto(c.monto, 'El importe de ' + (texto(c.nombre) || texto(c.codigo) || 'un concepto')) })).filter(c => c.monto > 0);
    if (!conceptos.length) throw err(400, 'Cargá al menos un concepto con importe.');
    conceptos.forEach(c => { if (!c.nombre) { const k = CONCEPTOS_F931.find(x => x.codigo === c.codigo); c.nombre = k ? k.nombre : (c.codigo || 'Concepto'); } });
    const total = r2(conceptos.reduce((s, c) => s + c.monto, 0));
    const vep = texto(b.vep), transaccion = texto(b.transaccion);
    const out = await conReintento(() => enTransaccion(async (db) => {
      if (vep && await db.collection('sueldos_f931').findOne({ vep, estado: { $ne: 'anulado' } })) throw err(409, 'Ya cargaste un F.931 con ese número de VEP.');
      // Reparto: si vino editado se valida que sume el total; si no, se calcula con los porcentajes fijos.
      let reparto;
      if (Array.isArray(b.reparto) && b.reparto.length) {
        reparto = b.reparto.map(r => ({ orgId: toObjectId(r.orgId), pct: null, monto: monto(r.monto, 'El importe de una sucursal') })).filter(r => r.orgId && r.monto > 0);
        const suma = r2(reparto.reduce((s, r) => s + r.monto, 0));
        if (Math.abs(suma - total) > 0.01) throw err(400, 'El reparto entre sucursales suma ' + suma + ' y el F.931 es ' + total + '.');
        reparto.forEach(r => { r.pct = total ? r2(r.monto / total * 100) : 0; });
      } else {
        const cfg = await repartoConfig(db);
        if (!cfg.length) throw err(400, 'Primero configurá los porcentajes de reparto entre sucursales.');
        reparto = repartirPorPct(total, cfg);
      }
      const orgs = Object.fromEntries((await db.collection('organizaciones').find({}).project({ nombre: 1 }).toArray()).map(o => [String(o._id), o.nombre]));
      reparto.forEach(r => { r.orgNombre = orgs[String(r.orgId)] || ''; });
      const dd = fecha.toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
      const mov = await egresoDeCuenta(db, req, { cuentaTipo: b.cuentaTipo, cuentaId: b.cuentaId, monto: total, motivo: 'Cargas sociales F.931 ' + periodo + (vep ? ' · VEP ' + vep : ''), observaciones: transaccion ? 'Transacción ' + transaccion : '', origen: 'f931', fecha });
      const doc = { periodo, fecha, vep, transaccion, conceptos, total, reparto, cuentaTipo: b.cuentaTipo, cuentaId: toObjectId(b.cuentaId), movimientoId: mov && mov._id, orgPagadoraId: req.orgId, estado: 'activo', nota: texto(b.nota), usuarioNombre: (req.usuario && req.usuario.nombre) || '', createdAt: new Date() };
      const ins = await db.collection('sueldos_f931').insertOne(doc);
      return { _id: String(ins.insertedId), total, reparto: reparto.map(r => Object.assign({}, r, { orgId: String(r.orgId) })), fecha: dd };
    }));
    res.json(out);
  } catch (e) { responder(res, e); }
});
router.post('/f931/:id/anular', authSueldosLectura, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const motivo = texto((req.body || {}).motivo);
    const out = await conReintento(() => enTransaccion(async (db) => {
      const f = await db.collection('sueldos_f931').findOne({ _id: id });
      if (!f) throw err(404, 'F.931 no encontrado.');
      if (f.estado === 'anulado') throw err(400, 'Ese F.931 ya está anulado.');
      const marca = await db.collection('sueldos_f931').updateOne({ _id: id, estado: { $ne: 'anulado' } }, { $set: { estado: 'anulado', anuladoEn: new Date(), anuladoPor: (req.usuario && req.usuario.nombre) || '', anuladoMotivo: motivo } });
      if (!marca.modifiedCount) throw err(409, 'Ese F.931 ya se estaba anulando.');
      await tesoreria.revertirEgresoPago(db, Object.assign({}, req, { orgId: f.orgPagadoraId || req.orgId }), { movimientoId: f.movimientoId || null, cuentaTipo: f.cuentaTipo, cuentaId: f.cuentaId, monto: f.total, origen: 'f931', motivo: 'Cargas sociales F.931 ' + f.periodo, fecha: f.fecha, motivoAnulacion: motivo });
      return { ok: true };
    }));
    res.json(out);
  } catch (e) { responder(res, e); }
});

module.exports = router;
module.exports.SECTORES = SECTORES;
