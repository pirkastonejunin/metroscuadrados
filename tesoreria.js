// ---------------------------------------------------------------------------
// Tesorería — cajas, bancos, sus movimientos (ingreso/egreso) y cheques (de
// terceros, recibidos como cobro de una venta, y propios, emitidos para
// pagarle a un proveedor). Pedido de Mato (2/10/2026): "siguiendo el
// esquema venta-entrega-cobro, deberiamos armar el modulo de tesoreria, en
// donde tenemos que armar cajas, bancos, cheques, etc."
//
// Campos de Dux relevados: "Organiza tu tesorería" dio 403 al intentar
// relevarlo directo. "¿Cómo crear y configurar cajas en Dux?" sí se pudo
// consultar — una caja en Dux puede ser "simple" (administrativa, recibe
// saldos de otras cajas) o "diaria" (con apertura/cierre). "¿Cómo gestionar
// cheques propios?" también se pudo consultar — un cheque propio tiene
// estados Emitido → Pagado / Anulado / Rechazado, y se paga desde Compras
// (Pagos a proveedor, forma de valor "Cuenta"). El artículo de cheques DE
// TERCEROS dio 403 — los estados usados acá para esos (en_cartera /
// depositado / rechazado / endosado / anulado) son razonamiento propio,
// mismo criterio honesto que ya se usó con Proveedores.
//
// DECISIONES DE ALCANCE v1 (confirmadas con Mato, 2/10/2026):
//   - Cajas y bancos, cheques de terceros Y propios, todo en la misma
//     vuelta (Mato lo pidió así explícitamente, no por partes).
//   - Cajas "simples" únicamente — SIN apertura/cierre diario (eso queda
//     para una vuelta aparte si hiciera falta más adelante).
//   - Se conecta YA con Ventas y Compras: el cobro de una venta (o el pago
//     de una compra) elige a qué caja/banco va, o si es un cheque. Ver
//     POST /:id/pagos en ventas.js y compras.js — la lógica de aplicar el
//     movimiento o crear el cheque está replicada ahí (mismo criterio que
//     ya usa el resto de la app: cada router mantiene su propia conexión y
//     repite la lógica mínima sobre las mismas colecciones, en vez de
//     requerir este archivo).
//   - Habilitación de cajas/bancos por SUCURSAL y por USUARIO (pedido
//     explícito de Mato) — una caja/banco puede estar habilitada para más
//     de una sucursal (ej: una cuenta bancaria que varias sucursales usan
//     para depositar) y, dentro de eso, restringida a ciertos usuarios
//     (vacío = cualquier usuario con el módulo Tesorería, en esa
//     sucursal). El saldo de cada cuenta es ÚNICO y global (no por
//     sucursal) — es la plata real de esa caja o cuenta bancaria, venga de
//     donde venga; los movimientos sí guardan `orgId` (desde qué sucursal
//     se hizo) para poder reportar por sucursal más adelante si hiciera
//     falta.
//   - El ALTA y la habilitación de cajas/bancos viven en un panel dentro
//     de Configuración (`admin-usuarios.html`, pestaña "Cajas y Bancos"),
//     gateado por el módulo 'usuarios' — no por 'tesoreria'. El día a día
//     (ver saldos, cargar movimientos, gestionar cheques) es la pantalla
//     `admin-tesoreria.html`, gateada por 'tesoreria'.
//   - Cheques propios: sin vínculo obligatorio a una Compra (se puede
//     emitir un cheque propio para cualquier pago, no solo a un
//     proveedor cargado en Compras) — si se asocia a una compra, se
//     resuelve igual que un pago común de Compras.
//   - Cuenta corriente por CLIENTE agregada el 2/10/2026 (pedido de
//     Mato) — ver POST /cobros-cuenta-cliente más abajo y
//     registrarMovimientoCuentaCorriente en clientes.js. Sigue sin haber
//     cuenta corriente de PROVEEDOR (no la pidió) ni conciliación
//     bancaria automática.
//
// Colecciones nuevas:
//   tesoreria_cajas: { nombre, moneda (ARS/USD), sucursalesHabilitadas:
//     [orgId], usuariosHabilitados: [usuarioId] (vacío = todos), activa,
//     notas, createdAt, updatedAt }
//   tesoreria_bancos: { nombre, banco (nombre real del banco), tipoCuenta
//     (cuenta_corriente/caja_ahorro), cbu, aliasCbu, numeroCuenta, moneda,
//     sucursalesHabilitadas, usuariosHabilitados, activo, notas,
//     createdAt, updatedAt }
//   tesoreria_movimientos: { cuentaTipo (caja/banco), cuentaId, tipo
//     (ingreso/egreso), monto, moneda, motivo, observaciones, origen
//     (manual/venta/compra/cheque), ventaId, compraId, chequeId,
//     usuarioNombre, fecha, orgId, createdAt } — libro inmutable, sin
//     PUT/DELETE, mismo criterio que `stock_movimientos`.
//   tesoreria_saldos: { cuentaTipo, cuentaId, saldo, actualizadoEn } —
//     caché por cuenta (GLOBAL, no por sucursal — ver arriba), actualizado
//     con $inc en cada movimiento.
//   cheques: { tipo (tercero/propio), numero, banco (texto libre, terceros),
//     cuentaId (propios — de qué banco propio sale), clienteId,
//     clienteNombre, proveedorId, proveedorNombre, ventaId, compraId,
//     librador, cuitLibrador (solo terceros, pedido de Mato 2/10/2026),
//     fechaEmision, fechaVencimiento, moneda, monto, estado
//     (terceros: en_cartera/depositado/rechazado/endosado/anulado —
//     propios: emitido/pagado/rechazado/anulado), depositadoEnCuentaId,
//     endosadoA, observaciones, usuarioNombre, fecha, orgId, createdAt,
//     updatedAt }.
//
// Módulos: 'tesoreria' (operación diaria) y, para el alta/habilitación,
// el ya existente 'usuarios' (vive dentro de Configuración).
//
// Integración (en server.js):
//   const tesoreriaRouter = require('./tesoreria');
//   app.use('/api/tesoreria', tesoreriaRouter);
// ---------------------------------------------------------------------------

const express = require('express');
const { fechaDeInput } = require('./fechaAR');
const { MongoClient, ObjectId } = require('mongodb');
const { authUsuario, requiereModulo, resolverOrg, filtroOrg, filtroOrgClientes } = require('./usuarios');
// Cuenta corriente del cliente (2/10/2026, pedido de Mato) — ver el
// comentario grande de registrarMovimientoCuentaCorriente en clientes.js.
const { registrarMovimientoCuentaCorriente } = require('./clientes');

// Retenciones sufridas en un cobro (5/10/2026, pedido de Mato: "en
// cobranzas, muchas veces tenemos retenciones") — ver impuestos.js. El
// monto cobrado (efectivo/cheque/transferencia) es lo que entra a la
// caja o banco; la retención cancela deuda del cliente sin que entre
// plata, así que lo aplicado a la venta/cuenta corriente es cobrado +
// retenciones.
const { normalizarLineasImpuesto, TIPOS_RETENCION, sumarMontos, registrarRetencionesSufridas, tiposImpuestosHandler } = require('./impuestos');
// Imprimibles (3/10/2026, pedido de Mato) — ver imprimibles.js.
const { paginaImprimible, escapeHtml: escHtml, money: moneyImp, fechaLarga } = require('./imprimibles');
const { armarRecibo, medioDeCobro } = require('./recibos');

const router = express.Router();
const DB_NAME = 'calculadora_m2';

let mongoClient;
let mongoConectando = null;
let indicesListos = false;
async function asegurarIndices(db) {
  if (indicesListos) return;
  indicesListos = true;
  try {
    await Promise.all([
      db.collection('tesoreria_saldos').createIndex({ cuentaTipo: 1, cuentaId: 1 }, { unique: true }),
      db.collection('tesoreria_movimientos').createIndex({ orgId: 1, fecha: -1, createdAt: -1 }),
      db.collection('tesoreria_movimientos').createIndex({ cuentaTipo: 1, cuentaId: 1, fecha: -1 }),
      db.collection('cheques').createIndex({ orgId: 1, tipo: 1, estado: 1, fechaVencimiento: 1 })
    ]);
  } catch (e) {
    indicesListos = false;
    console.error('No se pudieron crear los índices de tesorería:', e.message);
  }
}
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
  const db = mongoClient.db(DB_NAME);
  asegurarIndices(db).catch(() => {});
  return db;
}
async function conReintento(fn) {
  try {
    return await fn();
  } catch (e) { if (!require('./reintento').reintentable(e)) throw e;
        mongoClient = null;
    return await fn();
  }
}

function toObjectId(id) { try { return new ObjectId(id); } catch (e) { return null; } }
// Operaciones que mueven plata o stock: todo o nada (ver transaccion.js).
async function enTransaccion(fn) { const db = await getDb(); return require('./transaccion').correr(db.client, db, fn); }
function err(status, message) { return Object.assign(new Error(message), { status }); }
function normalizarTexto(v) { return (v === undefined || v === null) ? '' : String(v).trim(); }
function normalizarMontoPositivo(v, etiqueta) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw err(400, `${etiqueta} tiene que ser un número mayor a 0`);
  return n;
}

const MONEDAS_VALIDAS = ['ARS', 'USD'];
const TIPOS_CUENTA_BANCARIA_VALIDOS = ['cuenta_corriente', 'caja_ahorro'];
const TIPOS_MOVIMIENTO_VALIDOS = ['ingreso', 'egreso'];
const ESTADOS_CHEQUE_TERCERO = ['en_cartera', 'depositado', 'cobrado', 'rechazado', 'endosado', 'anulado'];
const ESTADOS_CHEQUE_PROPIO = ['emitido', 'pagado', 'rechazado', 'anulado'];
// Mismas formas de valor que un cobro de venta (ventas.js) — ver
// POST /cobros-cuenta-cliente más abajo.
const TIPOS_VALOR_COBRO_CUENTA_VALIDOS = ['efectivo', 'cheque', 'cuenta', 'tarjeta'];

const authConfig = [authUsuario, resolverOrg, requiereModulo('usuarios')];
const COL_POR_RUTA = { '/movimientos/:id': 'tesoreria_movimientos', '/cobranzas/:id': 'cuenta_corriente_movimientos', '/cheques/:id': 'cheques' };
const authOperar = [authUsuario, resolverOrg, requiereModulo('tesoreria'), require('./usuarios').orgDelRegistro(req => { const r = String((req.route && req.route.path) || ''); const k = Object.keys(COL_POR_RUTA).find(x => r.startsWith(x)); return k ? COL_POR_RUTA[k] : null; })];

// Una cuenta (caja o banco) está habilitada para este request si está
// activa, y si está habilitada para la sucursal actual (o no tiene
// restricción de sucursal) y para el usuario actual (o no tiene
// restricción de usuario). req.orgId === null (protegido, "todas") pasa
// siempre la parte de sucursal.
function cuentaHabilitada(cuenta, req) {
  if (!cuenta || cuenta.activa === false || cuenta.activo === false) return false;
  const sucursales = cuenta.sucursalesHabilitadas || [];
  if (sucursales.length && req.orgId && !sucursales.some(id => String(id) === String(req.orgId))) return false;
  const usuarios = cuenta.usuariosHabilitados || [];
  if (usuarios.length && req.usuario && !usuarios.some(id => String(id) === String(req.usuario._id))) return false;
  return true;
}

function normalizarIdsArray(raw) {
  return (Array.isArray(raw) ? raw : []).map(toObjectId).filter(Boolean);
}

// -----------------------------------------------------------------------
// Movimientos — aplica un ingreso/egreso a una cuenta (caja o banco):
// inserta el renglón inmutable y actualiza el saldo en caché con $inc.
// Exportada para que ventas.js/compras.js la puedan reusar en vez de
// reimplementar esta parte (a diferencia del resto de la app, acá sí
// conviene compartir: es lógica de negocio sensible al dinero, no una
// lectura liviana para armar un formulario).
// -----------------------------------------------------------------------
async function aplicarMovimientoCuenta(db, req, { cuentaTipo, cuentaId, tipo, monto, moneda, motivo, observaciones, origen, ventaId, compraId, chequeId, fecha, omitirPermiso }) {
  if (!['caja', 'banco'].includes(cuentaTipo)) throw err(400, 'cuentaTipo inválido (caja o banco)');
  if (!TIPOS_MOVIMIENTO_VALIDOS.includes(tipo)) throw err(400, 'Tipo de movimiento inválido');
  const coleccion = cuentaTipo === 'caja' ? 'tesoreria_cajas' : 'tesoreria_bancos';
  const cuenta = await db.collection(coleccion).findOne({ _id: cuentaId });
  if (!cuenta) throw err(404, `${cuentaTipo === 'caja' ? 'Caja' : 'Banco'} no encontrado`);
  // omitirPermiso: solo para el pase del cierre de caja a la caja central de administración (la cajera no necesariamente tiene habilitada esa caja).
  if (!omitirPermiso && !cuentaHabilitada(cuenta, req)) throw err(403, `No tenés habilitada esta ${cuentaTipo === 'caja' ? 'caja' : 'cuenta bancaria'} en esta sucursal.`);
  const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
  const movimiento = {
    cuentaTipo, cuentaId, tipo, monto, moneda: moneda || cuenta.moneda || 'ARS',
    motivo: motivo || '', observaciones: observaciones || '', origen: origen || 'manual',
    ventaId: ventaId || null, compraId: compraId || null, chequeId: chequeId || null,
    usuarioNombre, fecha: fecha || new Date(), orgId: req.orgId, createdAt: new Date()
  };
  const { insertedId } = await db.collection('tesoreria_movimientos').insertOne(movimiento);
  movimiento._id = insertedId; // 3/10/2026: lo necesita el recibo imprimible de un cobro a cuenta (ver /cobros-cuenta-cliente e imprimibles.js) — el driver no lo completa solo.
  const delta = tipo === 'ingreso' ? monto : -monto;
  await db.collection('tesoreria_saldos').updateOne(
    { cuentaTipo, cuentaId },
    { $inc: { saldo: delta }, $set: { actualizadoEn: new Date() }, $setOnInsert: { cuentaTipo, cuentaId } },
    { upsert: true }
  );
  return movimiento;
}
// Se cuelgan como propiedades de `router` (no de `module.exports`
// directamente) porque más abajo `module.exports = router` REEMPLAZA el
// objeto exports entero — si se dejaran en module.exports acá, esa
// reasignación las borraba sin avisar (bug real, 2/10/2026: ventas.js
// tiraba "aplicarMovimientoCuenta is not a function" en producción).
// Colgarlas de `router` en cambio sobrevive esa reasignación, porque es
// el mismo objeto al que apunta `module.exports` al final.
router.aplicarMovimientoCuenta = aplicarMovimientoCuenta;
router.cuentaHabilitada = cuentaHabilitada;

// Anular un pago hecho desde otro módulo (Sueldos, Compras, Gastos): deshace la salida de caja/banco con un movimiento inverso (nada se borra)
// y marca el original como anulado. Si el pago guardó el id del movimiento se usa ese; si es un pago viejo se busca por cuenta/monto/motivo.
async function revertirEgresoPago(db, req, { movimientoId, cuentaTipo, cuentaId, monto, origen, motivo, fecha, motivoAnulacion }) {
  let mov = null;
  if (movimientoId) mov = await db.collection('tesoreria_movimientos').findOne({ _id: movimientoId });
  if (!mov && cuentaId) {
    const q = { cuentaTipo, cuentaId, monto, tipo: 'egreso', origen, anulado: { $ne: true }, reversaDe: { $exists: false } };
    if (motivo) q.motivo = motivo;
    const cand = await db.collection('tesoreria_movimientos').find(q).sort({ createdAt: -1 }).limit(20).toArray();
    const t = fecha ? new Date(fecha).getTime() : null;
    mov = (t && cand.find(x => new Date(x.fecha).getTime() === t)) || cand[0] || null;
  }
  if (mov && mov.anulado) throw err(400, 'El movimiento de caja de este pago ya estaba anulado.');
  const reversa = await aplicarMovimientoCuenta(db, Object.assign({}, req, { orgId: (mov && mov.orgId) || req.orgId }), {
    cuentaTipo, cuentaId, tipo: 'ingreso', monto, moneda: mov ? mov.moneda : undefined,
    motivo: 'Anulación — ' + ((mov && mov.motivo) || motivo || 'pago'), observaciones: motivoAnulacion || '', origen: 'anulacion_pago', fecha: new Date(),
    // Revertir un movimiento que ya se hizo no pide de nuevo el permiso de la caja (p. ej. un sueldo pagado desde la caja de otra sucursal).
    omitirPermiso: !!mov
  });
  if (mov) {
    await db.collection('tesoreria_movimientos').updateOne({ _id: reversa._id }, { $set: { reversaDe: mov._id } });
    await db.collection('tesoreria_movimientos').updateOne({ _id: mov._id }, { $set: { anulado: true, anuladoEn: new Date(), anuladoPor: (req.usuario && req.usuario.nombre) || '', anuladoMotivo: motivoAnulacion || '', reversaId: reversa._id } });
  } else {
    await db.collection('tesoreria_movimientos').updateOne({ _id: reversa._id }, { $set: { reversaDe: 'pago_sin_vinculo' } });
  }
  return reversa;
}
router.revertirEgresoPago = revertirEgresoPago;

// -----------------------------------------------------------------------
// Tarjetas y planes (13/10/2026, pedido de Mato): cada tarjeta tiene planes (contado, 3 cuotas, 6 cuotas…) con su costo (lo que
// descuenta el procesador/banco al acreditar, IVA incluido) y, si se quiere, un recargo para el cliente. Al cobrar con tarjeta se
// elige el plan: el cliente paga monto + recargo, al banco entra (monto + recargo) - costo, y el costo se informa como costo
// financiero (y el recargo como ingreso financiero) en el Estado de resultados.
// -----------------------------------------------------------------------
function redondear2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
// Con tarjeta el plan es obligatorio (así el recargo del plan nunca se olvida). Para cobrar sin recargo hay que elegirlo a
// propósito, y eso solo lo puede hacer el Administrador.
function exigirPlanTarjeta(tipoValor, planId) {
  if (tipoValor === 'tarjeta' && !planId) throw err(400, 'Elegí el plan de la tarjeta (cuotas): con tarjeta el plan es obligatorio.');
}
router.exigirPlanTarjeta = exigirPlanTarjeta;
function esAdministrador(req) { return !!(req && req.usuario && req.usuario.rol && req.usuario.rol.protegido); }

async function calcularPlanTarjeta(db, req, { planId, monto, aplicarRecargo, listaPrecioId, ajusteListaPct }) {
  const pid = planId ? toObjectId(planId) : null;
  if (!pid) return null;
  if (aplicarRecargo === false && !esAdministrador(req)) throw err(403, 'Solo el Administrador puede cobrar con tarjeta sin el recargo.');
  const plan = await db.collection('tarjetas_planes').findOne(Object.assign({ _id: pid }, req.orgId ? { orgId: req.orgId } : {}));
  if (!plan) throw err(400, 'El plan de tarjeta elegido no existe (o no es de esta sucursal).');
  if (planVencido(plan)) throw err(400, `El plan "${plan.tarjeta} — ${plan.nombre}" venció el ${plan.vigenteHasta.split('-').reverse().join('/')}.`);
  // Planes habilitados solo para ciertas listas de precio (vacío = todas). Solo se controla cuando se conoce la lista (cobro de una venta).
  if (listaPrecioId !== undefined && Array.isArray(plan.listasPrecioIds) && plan.listasPrecioIds.length && !plan.listasPrecioIds.map(String).includes(String(listaPrecioId || ''))) {
    throw err(400, `El plan "${plan.tarjeta} — ${plan.nombre}" no está habilitado para la lista de precios de esta venta.`);
  }
  const recargoPct = aplicarRecargo === false ? 0 : (Number(plan.recargoPorcentaje) || 0);
  // Primero se lleva el monto a precio de lista (si la venta era de una lista contado) y sobre eso va el recargo del plan.
  const ajustePct = aplicarRecargo === false ? 0 : (Number(ajusteListaPct) || 0);
  const ajuste = redondear2(monto * ajustePct / 100);
  const recargoPlan = redondear2((monto + ajuste) * recargoPct / 100);
  // tarjetaRecargo = TODO lo que el cliente paga de más (ajuste a lista + recargo del plan): es ingreso financiero y no cancela deuda.
  const recargo = redondear2(ajuste + recargoPlan);
  const cargoTotal = redondear2(monto + recargo);
  const costoPct = Number(plan.costoPorcentaje) || 0;
  const costo = redondear2(cargoTotal * costoPct / 100);
  return Object.assign({
    tarjetaPlanId: plan._id, tarjetaPlanNombre: `${plan.tarjeta} — ${plan.nombre}`, tarjetaPlanLeyenda: plan.leyenda || '', tarjetaCuotas: plan.cuotas || 1,
    tarjetaCostoPorcentaje: costoPct, tarjetaRecargoPorcentaje: recargoPct, tarjetaRecargo: recargo,
    tarjetaTotalCobrado: cargoTotal, tarjetaCostoFinanciero: costo, tarjetaIngresoNeto: redondear2(cargoTotal - costo)
  }, ajuste > 0 ? { tarjetaAjusteListaPorcentaje: ajustePct, tarjetaAjusteLista: ajuste, tarjetaRecargoPlan: recargoPlan } : {},
  aplicarRecargo === false ? { tarjetaSinRecargo: true, tarjetaSinRecargoPor: (req.usuario && req.usuario.nombre) || '' } : {});
}
router.calcularPlanTarjeta = calcularPlanTarjeta;


// Los planes de tarjeta son IGUALES para todas las sucursales (pedido de Mato, 17/10/2026): cada sucursal conserva su copia
// (así el cobro sigue leyendo los planes de su propia sucursal), pero el alta, edición y baja se aplican a todas las
// sucursales a las que tiene acceso el usuario, emparejando por tarjeta + cuotas.
async function orgsParaPlanes(db, req) {
  let ids;
  if (req.usuario && req.usuario.rol && req.usuario.rol.protegido) ids = (await db.collection('organizaciones').find({}, { projection: { _id: 1 } }).toArray()).map(o => o._id);
  else ids = ((req.usuario && req.usuario.orgIds) || []).map(toObjectId).filter(Boolean);
  if (req.orgId && !ids.some(i => String(i) === String(req.orgId))) ids.push(req.orgId);
  return ids;
}
router.orgsParaPlanes = orgsParaPlanes;

router.get('/tarjetas-planes', authUsuario, resolverOrg, async (req, res) => {
  try {
    const todos = req.query.todos === '1';
    const lista = await conReintento(async () => (await getDb()).collection('tarjetas_planes')
      .find(Object.assign({}, req.orgId ? { orgId: req.orgId } : {}, todos ? {} : { activo: { $ne: false } })).sort({ tarjeta: 1, cuotas: 1 }).toArray());
    let out = todos ? lista : lista.filter(p => !planVencido(p));
    if (!req.orgId) { const vistos = new Set(); out = out.filter(p => { const k = [p.tarjeta, p.cuotas, p.nombre].join('|'); if (vistos.has(k)) return false; vistos.add(k); return true; }); }
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
function validarFechaPlan(v) {
  const t = normalizarTexto(v);
  if (!t) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t) || isNaN(new Date(t + 'T12:00:00Z').getTime())) throw err(400, 'La fecha de fin del plan no es válida.');
  return t;
}
// Un plan vence al final del día "vigenteHasta" (hora Argentina). Sin fecha = no vence.
function planVencido(plan, ref) {
  if (!plan.vigenteHasta) return false;
  const hoyAR = new Date((ref || new Date()).getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  return hoyAR > plan.vigenteHasta;
}
function leerPlanTarjeta(b) {
  const tarjeta = normalizarTexto(b.tarjeta), nombre = normalizarTexto(b.nombre);
  if (!tarjeta) throw err(400, 'Falta el nombre de la tarjeta (ej: Visa crédito).');
  if (!nombre) throw err(400, 'Falta el nombre del plan (ej: 3 cuotas).');
  const num = (v, et) => { const n = Number(v === '' || v == null ? 0 : v); if (!Number.isFinite(n) || n < 0 || n > 100) throw err(400, `${et} tiene que estar entre 0 y 100.`); return n; };
  const cuotas = Math.max(1, Math.floor(Number(b.cuotas) || 1));
  return { tarjeta, nombre, cuotas, costoPorcentaje: num(b.costoPorcentaje, 'El costo %'), recargoPorcentaje: num(b.recargoPorcentaje, 'El recargo %'), activo: b.activo !== false,
    leyenda: normalizarTexto(b.leyenda),
    vigenteHasta: validarFechaPlan(b.vigenteHasta),
    listasPrecioIds: (Array.isArray(b.listasPrecioIds) ? b.listasPrecioIds : []).map(String).filter(x => /^[0-9a-f]{24}$/i.test(x)) };
}
router.post('/config/tarjetas-planes', authConfig, async (req, res) => {
  try {
    const base = leerPlanTarjeta(req.body || {});
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const orgs = await orgsParaPlanes(db, req);
      if (!orgs.length) throw err(400, 'No hay sucursales para cargar el plan.');
      let propio = null;
      for (const orgId of orgs) {
        const ya = await db.collection('tarjetas_planes').findOne({ orgId, tarjeta: base.tarjeta, cuotas: base.cuotas, nombre: base.nombre });
        if (ya) { if (!propio || String(orgId) === String(req.orgId)) propio = ya; continue; }
        const doc = Object.assign({}, base, { listasPrecioIds: String(orgId) === String(req.orgId) ? base.listasPrecioIds : [], orgId, createdAt: new Date(), updatedAt: new Date() });
        const r = await db.collection('tarjetas_planes').insertOne(doc);
        if (!propio || String(orgId) === String(req.orgId)) propio = Object.assign(doc, { _id: r.insertedId });
      }
      return propio;
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.put('/config/tarjetas-planes/:id', authConfig, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const set = Object.assign(leerPlanTarjeta(req.body || {}), { updatedAt: new Date() });
    await conReintento(async () => {
      const db = await getDb();
      const col = db.collection('tarjetas_planes');
      const actual = await col.findOne(Object.assign({ _id: id }, req.orgId ? { orgId: req.orgId } : {}));
      if (!actual) throw err(404, 'Plan no encontrado');
      // Las listas de precio son de cada sucursal: solo se tocan en la copia que se está editando.
      await col.updateOne({ _id: id }, { $set: set });
      const { listasPrecioIds, ...comun } = set;
      const orgs = await orgsParaPlanes(db, req);
      await col.updateMany({ _id: { $ne: id }, orgId: { $in: orgs }, tarjeta: actual.tarjeta, cuotas: actual.cuotas }, { $set: comun });
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.delete('/config/tarjetas-planes/:id', authConfig, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    await conReintento(async () => {
      const db = await getDb();
      const col = db.collection('tarjetas_planes');
      const actual = await col.findOne(Object.assign({ _id: id }, req.orgId ? { orgId: req.orgId } : {}));
      if (!actual) throw err(404, 'Plan no encontrado');
      const orgs = await orgsParaPlanes(db, req);
      await col.updateMany({ orgId: { $in: orgs }, tarjeta: actual.tarjeta, cuotas: actual.cuotas }, { $set: { activo: false, updatedAt: new Date() } });
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Configuración — alta y habilitación de cajas/bancos. Vive dentro de
// Configuración (módulo 'usuarios'), no de Tesorería.
// -----------------------------------------------------------------------

router.get('/config/cajas', authConfig, async (req, res) => {
  try {
    const cajas = await conReintento(async () => (await getDb()).collection('tesoreria_cajas').find({}).sort({ nombre: 1 }).toArray());
    res.json(cajas);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.post('/config/cajas', authConfig, async (req, res) => {
  try {
    const body = req.body || {};
    const nombre = normalizarTexto(body.nombre);
    if (!nombre) throw err(400, 'El nombre es obligatorio');
    const moneda = normalizarTexto(body.moneda).toUpperCase() || 'ARS';
    if (!MONEDAS_VALIDAS.includes(moneda)) throw err(400, 'Moneda inválida (ARS o USD)');
    const doc = {
      nombre, moneda,
      sucursalesHabilitadas: normalizarIdsArray(body.sucursalesHabilitadas),
      usuariosHabilitados: normalizarIdsArray(body.usuariosHabilitados),
      activa: true, notas: normalizarTexto(body.notas),
      createdAt: new Date(), updatedAt: new Date()
    };
    const r = await conReintento(async () => (await getDb()).collection('tesoreria_cajas').insertOne(doc));
    doc._id = r.insertedId;
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.put('/config/cajas/:id', authConfig, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const body = req.body || {};
    const nombre = normalizarTexto(body.nombre);
    if (!nombre) throw err(400, 'El nombre es obligatorio');
    const moneda = normalizarTexto(body.moneda).toUpperCase() || 'ARS';
    if (!MONEDAS_VALIDAS.includes(moneda)) throw err(400, 'Moneda inválida (ARS o USD)');
    const set = {
      nombre, moneda,
      sucursalesHabilitadas: normalizarIdsArray(body.sucursalesHabilitadas),
      usuariosHabilitados: normalizarIdsArray(body.usuariosHabilitados),
      notas: normalizarTexto(body.notas),
      updatedAt: new Date()
    };
    if (body.activa !== undefined) set.activa = !!body.activa;
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const r = await db.collection('tesoreria_cajas').findOneAndUpdate({ _id: id }, { $set: set }, { returnDocument: 'after' });
      return (r && r.value !== undefined) ? r.value : r;
    });
    if (!resultado) throw err(404, 'Caja no encontrada');
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.delete('/config/cajas/:id', authConfig, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    await conReintento(async () => (await getDb()).collection('tesoreria_cajas').updateOne({ _id: id }, { $set: { activa: false, updatedAt: new Date() } }));
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/config/bancos', authConfig, async (req, res) => {
  try {
    const bancos = await conReintento(async () => (await getDb()).collection('tesoreria_bancos').find({}).sort({ nombre: 1 }).toArray());
    res.json(bancos);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.post('/config/bancos', authConfig, async (req, res) => {
  try {
    const body = req.body || {};
    const nombre = normalizarTexto(body.nombre);
    if (!nombre) throw err(400, 'El nombre es obligatorio');
    const tipoCuenta = normalizarTexto(body.tipoCuenta).toLowerCase() || 'cuenta_corriente';
    if (!TIPOS_CUENTA_BANCARIA_VALIDOS.includes(tipoCuenta)) throw err(400, 'Tipo de cuenta inválido');
    const moneda = normalizarTexto(body.moneda).toUpperCase() || 'ARS';
    if (!MONEDAS_VALIDAS.includes(moneda)) throw err(400, 'Moneda inválida (ARS o USD)');
    const doc = {
      nombre, banco: normalizarTexto(body.banco), tipoCuenta,
      cbu: normalizarTexto(body.cbu), aliasCbu: normalizarTexto(body.aliasCbu), numeroCuenta: normalizarTexto(body.numeroCuenta),
      moneda,
      sucursalesHabilitadas: normalizarIdsArray(body.sucursalesHabilitadas),
      usuariosHabilitados: normalizarIdsArray(body.usuariosHabilitados),
      activo: true, notas: normalizarTexto(body.notas),
      createdAt: new Date(), updatedAt: new Date()
    };
    const r = await conReintento(async () => (await getDb()).collection('tesoreria_bancos').insertOne(doc));
    doc._id = r.insertedId;
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.put('/config/bancos/:id', authConfig, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const body = req.body || {};
    const nombre = normalizarTexto(body.nombre);
    if (!nombre) throw err(400, 'El nombre es obligatorio');
    const tipoCuenta = normalizarTexto(body.tipoCuenta).toLowerCase() || 'cuenta_corriente';
    if (!TIPOS_CUENTA_BANCARIA_VALIDOS.includes(tipoCuenta)) throw err(400, 'Tipo de cuenta inválido');
    const moneda = normalizarTexto(body.moneda).toUpperCase() || 'ARS';
    if (!MONEDAS_VALIDAS.includes(moneda)) throw err(400, 'Moneda inválida (ARS o USD)');
    const set = {
      nombre, banco: normalizarTexto(body.banco), tipoCuenta,
      cbu: normalizarTexto(body.cbu), aliasCbu: normalizarTexto(body.aliasCbu), numeroCuenta: normalizarTexto(body.numeroCuenta),
      moneda,
      sucursalesHabilitadas: normalizarIdsArray(body.sucursalesHabilitadas),
      usuariosHabilitados: normalizarIdsArray(body.usuariosHabilitados),
      notas: normalizarTexto(body.notas),
      updatedAt: new Date()
    };
    if (body.activo !== undefined) set.activo = !!body.activo;
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const r = await db.collection('tesoreria_bancos').findOneAndUpdate({ _id: id }, { $set: set }, { returnDocument: 'after' });
      return (r && r.value !== undefined) ? r.value : r;
    });
    if (!resultado) throw err(404, 'Banco no encontrado');
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.delete('/config/bancos/:id', authConfig, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    await conReintento(async () => (await getDb()).collection('tesoreria_bancos').updateOne({ _id: id }, { $set: { activo: false, updatedAt: new Date() } }));
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Operación diaria (módulo 'tesoreria') — cajas/bancos habilitados para
// este usuario+sucursal, con su saldo actual.
// -----------------------------------------------------------------------

async function listarCuentasHabilitadas(db, req, coleccion, tipo) {
  const todas = await db.collection(coleccion).find({}).sort({ nombre: 1 }).toArray();
  const habilitadas = todas.filter(c => cuentaHabilitada(c, req));
  const saldos = await db.collection('tesoreria_saldos').find({ cuentaTipo: tipo, cuentaId: { $in: habilitadas.map(c => c._id) } }).toArray();
  const saldoPorId = new Map(saldos.map(s => [String(s.cuentaId), s.saldo]));
  return habilitadas.map(c => Object.assign({}, c, { saldo: saldoPorId.get(String(c._id)) || 0 }));
}

router.get('/tipos-impuestos', authOperar, tiposImpuestosHandler);

router.get('/cajas', authOperar, async (req, res) => {
  try {
    const cajas = await conReintento(async () => listarCuentasHabilitadas(await getDb(), req, 'tesoreria_cajas', 'caja'));
    res.json(cajas);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.get('/bancos', authOperar, async (req, res) => {
  try {
    const bancos = await conReintento(async () => listarCuentasHabilitadas(await getDb(), req, 'tesoreria_bancos', 'banco'));
    res.json(bancos);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Resumen de Tesorería (4/10/2026, pedido de Mato: "tesorería debería mostrarme
// un detalle de los saldos de banco, tarjeta y cheques todo en la misma
// pantalla"). Junta en una sola respuesta: saldos de cajas y bancos, cheques
// por estado (con vencimientos) y cobros con tarjeta. Los cobros con tarjeta
// se acreditan directo en el banco elegido (ya están dentro del saldo del
// banco); acá se muestran aparte solo como detalle de cuánto entró por tarjeta.
router.get('/resumen', authOperar, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
      const [cajas, bancos, cheques, ventasTarjeta, movTarjeta] = await Promise.all([
        listarCuentasHabilitadas(db, req, 'tesoreria_cajas', 'caja'),
        listarCuentasHabilitadas(db, req, 'tesoreria_bancos', 'banco'),
        db.collection('cheques').find(Object.assign({ estado: { $in: ['en_cartera', 'depositado', 'cobrado', 'emitido'] } }, filtroOrg(req)))
          .sort({ fechaVencimiento: 1 }).limit(1000).toArray(),
        db.collection('ventas').find(Object.assign({ estado: { $ne: 'anulada' }, 'pagos.tipoValor': 'tarjeta' }, filtroOrg(req)))
          .project({ numero: 1, clienteNombre: 1, moneda: 1, pagos: 1 }).sort({ createdAt: -1 }).limit(500).toArray(),
        db.collection('tesoreria_movimientos').find(Object.assign({ origen: 'cobro_cuenta', tipo: 'ingreso', anulado: { $ne: true }, observaciones: /Lote .* \/ Cup/ }, filtroOrg(req)))
          .sort({ fecha: -1 }).limit(200).toArray()
      ]);
      const nombreBanco = new Map(bancos.map(b => [String(b._id), b.nombre]));
      const sumar = (lista, campo) => {
        const t = {};
        lista.forEach(x => { const m = x.moneda || 'ARS'; t[m] = (t[m] || 0) + (Number(x[campo]) || 0); });
        return t;
      };
      // Cheques
      const grupos = { cartera: [], depositados: [], emitidos: [] };
      cheques.forEach(c => {
        if (c.tipo === 'tercero' && c.estado === 'en_cartera') grupos.cartera.push(c);
        else if (c.tipo === 'tercero' && !c.importado && (c.estado === 'depositado' || c.estado === 'cobrado')) grupos.depositados.push(c); // el historial importado de Dux ya está acreditado: no cuenta como pendiente
        else if (c.tipo === 'propio' && c.estado === 'emitido') grupos.emitidos.push(c);
      });
      const venc = (c) => c.fechaVencimiento ? new Date(c.fechaVencimiento) : null;
      const resumenGrupo = (lista) => ({
        cantidad: lista.length,
        total: sumar(lista, 'monto'),
        vencidos: sumar(lista.filter(c => venc(c) && venc(c) < hoy), 'monto'),
        cantidadVencidos: lista.filter(c => venc(c) && venc(c) < hoy).length,
        prox7: sumar(lista.filter(c => venc(c) && venc(c) >= hoy && venc(c) < new Date(hoy.getTime() + 7 * 86400000)), 'monto'),
        prox30: sumar(lista.filter(c => venc(c) && venc(c) >= hoy && venc(c) < new Date(hoy.getTime() + 30 * 86400000)), 'monto')
      });
      const proximos = grupos.cartera.concat(grupos.emitidos)
        .sort((a, b) => (venc(a) || 0) - (venc(b) || 0)).slice(0, 15)
        .map(c => ({ _id: c._id, tipo: c.tipo, numero: c.numero, banco: c.banco || '', fechaVencimiento: c.fechaVencimiento, monto: c.monto, moneda: c.moneda || 'ARS', estado: c.estado, contraparte: c.tipo === 'tercero' ? (c.clienteNombre || c.librador || '') : (c.proveedorNombre || '') }));
      // Tarjeta
      const cobrosTarjeta = [];
      ventasTarjeta.forEach(v => (v.pagos || []).filter(p => p.tipoValor === 'tarjeta' && !p.anulado).forEach(p => cobrosTarjeta.push({
        fecha: p.fecha, monto: p.monto, moneda: v.moneda || 'ARS',
        referencia: `Venta Nº ${v.numero}${v.clienteNombre ? ' — ' + v.clienteNombre : ''}`,
        entidad: p.tarjetaEntidad || '', tipoTarjeta: p.tarjetaTipo || '', cuotas: p.tarjetaCuotas || 1,
        lote: p.tarjetaLote || '', cupon: p.tarjetaCupon || '',
        banco: p.cuentaId ? (nombreBanco.get(String(p.cuentaId)) || '') : ''
      })));
      movTarjeta.forEach(m => {
        const mm = /Lote (.*?) \/ Cup[oó]n (.*)$/.exec(m.observaciones || '');
        cobrosTarjeta.push({
          fecha: m.fecha, monto: m.monto, moneda: m.moneda || 'ARS', referencia: m.motivo || 'Cobro a cuenta',
          entidad: '', tipoTarjeta: '', cuotas: 1, lote: mm ? mm[1] : '', cupon: mm ? mm[2] : '',
          banco: nombreBanco.get(String(m.cuentaId)) || ''
        });
      });
      cobrosTarjeta.sort((a, b) => new Date(b.fecha) - new Date(a.fecha));
      const hace30 = new Date(hoy.getTime() - 30 * 86400000);
      const porBanco = {};
      cobrosTarjeta.forEach(c => { const k = (c.banco || 'Sin banco') + '|' + c.moneda; porBanco[k] = (porBanco[k] || 0) + (Number(c.monto) || 0); });
      return {
        cajas: cajas.map(c => ({ _id: c._id, nombre: c.nombre, moneda: c.moneda || 'ARS', saldo: c.saldo })),
        bancos: bancos.map(b => ({ _id: b._id, nombre: b.nombre, banco: b.banco || '', moneda: b.moneda || 'ARS', saldo: b.saldo })),
        totalCajas: sumar(cajas.map(c => ({ moneda: c.moneda, saldo: c.saldo })), 'saldo'),
        totalBancos: sumar(bancos.map(b => ({ moneda: b.moneda, saldo: b.saldo })), 'saldo'),
        cheques: { cartera: resumenGrupo(grupos.cartera), depositados: resumenGrupo(grupos.depositados), emitidos: resumenGrupo(grupos.emitidos), proximos },
        tarjeta: {
          cantidad: cobrosTarjeta.length,
          total: sumar(cobrosTarjeta, 'monto'),
          ultimos30: sumar(cobrosTarjeta.filter(c => new Date(c.fecha) >= hace30), 'monto'),
          porBanco: Object.keys(porBanco).map(k => { const [banco, moneda] = k.split('|'); return { banco, moneda, monto: porBanco[k] }; }),
          ultimos: cobrosTarjeta.slice(0, 15)
        }
      };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Transferencia entre cajas y/o bancos (4/10/2026, pedido de Mato): una
// caja→banco (depósito de efectivo), banco→caja (extracción), caja→caja o
// banco→banco. Genera un egreso en el origen y un ingreso en el destino, en
// la misma moneda. Si el segundo falla, se revierte el primero.
router.post('/transferencias', authOperar, async (req, res) => {
  try {
    const b = req.body || {};
    const origenTipo = normalizarTexto(b.origenTipo), destinoTipo = normalizarTexto(b.destinoTipo);
    if (!['caja', 'banco'].includes(origenTipo) || !['caja', 'banco'].includes(destinoTipo)) throw err(400, 'Elegí origen y destino');
    const origenId = toObjectId(b.origenId), destinoId = toObjectId(b.destinoId);
    if (!origenId || !destinoId) throw err(400, 'Elegí origen y destino');
    if (origenTipo === destinoTipo && String(origenId) === String(destinoId)) throw err(400, 'El origen y el destino no pueden ser la misma cuenta');
    const monto = normalizarMontoPositivo(b.monto, 'El monto');
    const nota = normalizarTexto(b.observaciones);
    const fecha = fechaDeInput(b.fecha);
    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const col = (t) => t === 'caja' ? 'tesoreria_cajas' : 'tesoreria_bancos';
      // En secuencia (no Promise.all): dentro de una transacción no se mandan operaciones en paralelo.
      const orig = await db.collection(col(origenTipo)).findOne({ _id: origenId });
      const dest = await db.collection(col(destinoTipo)).findOne({ _id: destinoId });
      if (!orig || !dest) throw err(404, 'No se encontró la cuenta de origen o destino');
      const monedaO = orig.moneda || 'ARS', monedaD = dest.moneda || 'ARS';
      if (monedaO !== monedaD) throw err(400, `No se puede transferir entre monedas distintas (${monedaO} → ${monedaD}). Registrá la compra/venta de divisas como movimientos manuales.`);
      const nombreO = orig.nombre, nombreD = dest.nombre;
      const egreso = await aplicarMovimientoCuenta(db, req, {
        cuentaTipo: origenTipo, cuentaId: origenId, tipo: 'egreso', monto, moneda: monedaO,
        motivo: `Transferencia a ${destinoTipo === 'caja' ? 'caja' : 'banco'} ${nombreD}`, observaciones: nota, origen: 'transferencia', fecha
      });
      try {
        await aplicarMovimientoCuenta(db, req, {
          cuentaTipo: destinoTipo, cuentaId: destinoId, tipo: 'ingreso', monto, moneda: monedaD,
          motivo: `Transferencia desde ${origenTipo === 'caja' ? 'caja' : 'banco'} ${nombreO}`, observaciones: nota, origen: 'transferencia', fecha
        });
      } catch (e) {
        // Revierte el egreso para no perder plata en el camino.
        await aplicarMovimientoCuenta(db, req, {
          cuentaTipo: origenTipo, cuentaId: origenId, tipo: 'ingreso', monto, moneda: monedaO,
          motivo: 'Reversión de transferencia fallida', observaciones: e.message, origen: 'transferencia', fecha: new Date()
        });
        throw e;
      }
      return { ok: true };
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Planilla de caja diaria (4/10/2026, pedido de Mato: "una planilla de caja
// diaria para poder liquidar"). Para una caja (o banco) y un día: saldo
// inicial, ingresos y egresos por origen, saldo final según el sistema, el
// detalle de movimientos y el cierre del día (arqueo: efectivo contado vs
// sistema). Un movimiento cargado con solo fecha ("2026-10-04") se guarda a
// las 00:00 UTC, así que ese caso cuenta para ESE día; los movimientos con
// hora real se asignan al día según la hora argentina (UTC-3).
function diaDeMovimiento(f) {
  const d = new Date(f);
  const soloFecha = d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
  return soloFecha ? d.toISOString().slice(0, 10) : new Date(d.getTime() - 3 * 3600000).toISOString().slice(0, 10);
}
function validarDia(v) {
  const t = normalizarTexto(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) throw err(400, 'Fecha inválida (AAAA-MM-DD)');
  return t;
}
async function armarCajaDiaria(db, req, cuentaTipo, cuentaId, dia) {
  const coleccion = cuentaTipo === 'caja' ? 'tesoreria_cajas' : 'tesoreria_bancos';
  const cuenta = await db.collection(coleccion).findOne({ _id: cuentaId });
  if (!cuenta) throw err(404, 'Cuenta no encontrada');
  if (!cuentaHabilitada(cuenta, req)) throw err(403, 'No tenés habilitada esta cuenta en esta sucursal.');
  const saldoDoc = await db.collection('tesoreria_saldos').findOne({ cuentaTipo, cuentaId });
  const saldoActual = (saldoDoc && saldoDoc.saldo) || 0;
  const desde = new Date(new Date(dia + 'T00:00:00Z').getTime() - 86400000);
  const movs = await db.collection('tesoreria_movimientos').find({ cuentaTipo, cuentaId, fecha: { $gte: desde } }).sort({ fecha: 1, createdAt: 1 }).toArray();
  const delta = (m) => m.tipo === 'ingreso' ? m.monto : -m.monto;
  const desdeElDia = movs.filter(m => diaDeMovimiento(m.fecha) >= dia);
  const delDia = desdeElDia.filter(m => diaDeMovimiento(m.fecha) === dia);
  const netoDesdeElDia = desdeElDia.reduce((a, m) => a + delta(m), 0);
  const saldoInicial = saldoActual - netoDesdeElDia;
  const ingresos = delDia.filter(m => m.tipo === 'ingreso').reduce((a, m) => a + m.monto, 0);
  const egresos = delDia.filter(m => m.tipo === 'egreso').reduce((a, m) => a + m.monto, 0);
  const porOrigenMap = {};
  delDia.forEach(m => {
    const k = m.origen || 'manual';
    porOrigenMap[k] = porOrigenMap[k] || { origen: k, ingresos: 0, egresos: 0, cantidad: 0 };
    porOrigenMap[k][m.tipo === 'ingreso' ? 'ingresos' : 'egresos'] += m.monto;
    porOrigenMap[k].cantidad++;
  });
  const cierre = await db.collection('tesoreria_cierres').findOne({ cuentaTipo, cuentaId, dia });
  const cierres = await db.collection('tesoreria_cierres').find({ cuentaTipo, cuentaId }).sort({ dia: -1 }).limit(10).toArray();
  return {
    cuenta: { _id: cuenta._id, nombre: cuenta.nombre, moneda: cuenta.moneda || 'ARS', tipo: cuentaTipo, banco: cuenta.banco || '' },
    dia, saldoInicial, ingresos, egresos, saldoFinal: saldoInicial + ingresos - egresos,
    porOrigen: Object.keys(porOrigenMap).map(k => porOrigenMap[k]),
    movimientos: delDia.map(m => ({ _id: m._id, fecha: m.fecha, tipo: m.tipo, monto: m.monto, motivo: m.motivo, observaciones: m.observaciones, origen: m.origen, usuarioNombre: m.usuarioNombre })),
    cierre, cierres
  };
}
router.get('/caja-diaria', authOperar, async (req, res) => {
  try {
    const cuentaTipo = req.query.cuentaTipo === 'banco' ? 'banco' : 'caja';
    const cuentaId = toObjectId(req.query.cuentaId);
    if (!cuentaId) throw err(400, 'Elegí una cuenta');
    const dia = validarDia(req.query.dia);
    res.json(await conReintento(async () => armarCajaDiaria(await getDb(), req, cuentaTipo, cuentaId, dia)));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// Resumen del día de TODA la Tesorería (4/10/2026, pedido de Mato: "la caja
// diaria, más allá del efectivo, nos debería indicar si cobramos algún cheque,
// algo en cuenta y algo con tarjeta"). Junta los movimientos del día de todas
// las cajas y bancos habilitados y los clasifica por forma de pago:
//  - caja → efectivo; banco → transferencia, salvo que la observación tenga
//    "Lote … / Cupón …" (cobro con tarjeta); origen 'cheque' → cheque
//    depositado/pagado; origen 'transferencia' → pase entre cuentas propias.
//  - los cheques recibidos / emitidos del día salen de la colección cheques
//    (todavía no son plata hasta depositarlos o pagarlos).
router.get('/caja-diaria/resumen', authOperar, async (req, res) => {
  try {
    const dia = validarDia(req.query.dia);
    const out = await conReintento(async () => {
      const db = await getDb();
      const [cajas, bancos] = await Promise.all([
        listarCuentasHabilitadas(db, req, 'tesoreria_cajas', 'caja'),
        listarCuentasHabilitadas(db, req, 'tesoreria_bancos', 'banco')
      ]);
      const cuentas = cajas.map(c => ({ c, tipo: 'caja' })).concat(bancos.map(c => ({ c, tipo: 'banco' })));
      const planes = await Promise.all(cuentas.map(({ c, tipo }) => armarCajaDiaria(db, req, tipo, c._id, dia)));
      const formas = ['efectivo', 'transferencia', 'tarjeta', 'cheque', 'interna', 'otro'];
      const nuevo = () => { const o = {}; formas.forEach(f => { o[f] = { total: {}, cantidad: 0 }; }); return o; };
      const cobros = nuevo(), pagos = nuevo();
      const sumarEn = (grupo, forma, moneda, monto) => { const g = grupo[forma]; g.total[moneda] = (g.total[moneda] || 0) + monto; g.cantidad++; };
      const detalle = [];
      planes.forEach(pl => {
        pl.movimientos.forEach(m => {
          const esTarjeta = /Lote .* \/ Cup/.test(m.observaciones || '');
          let forma;
          if (m.origen === 'transferencia') forma = 'interna';
          else if (m.origen === 'cheque') forma = 'cheque';
          else if (pl.cuenta.tipo === 'caja') forma = 'efectivo';
          else if (m.origen === 'venta' || m.origen === 'cobro_cuenta') forma = esTarjeta ? 'tarjeta' : 'transferencia';
          else if (m.origen === 'manual') forma = 'otro';
          else forma = 'transferencia';
          sumarEn(m.tipo === 'ingreso' ? cobros : pagos, forma, pl.cuenta.moneda, m.monto);
          detalle.push({ fecha: m.fecha, tipo: m.tipo, forma, monto: m.monto, moneda: pl.cuenta.moneda, cuenta: pl.cuenta.nombre, cuentaTipo: pl.cuenta.tipo, motivo: m.motivo, observaciones: m.observaciones, origen: m.origen });
        });
      });
      const desde = new Date(new Date(dia + 'T00:00:00Z').getTime() - 86400000);
      const chs = await db.collection('cheques').find(Object.assign({ $or: [{ fecha: { $gte: desde } }, { createdAt: { $gte: desde } }] }, filtroOrg(req))).sort({ fechaVencimiento: 1 }).toArray();
      const delDia = chs.filter(c => diaDeMovimiento(c.fecha || c.createdAt) === dia).map(c => ({
        _id: c._id, tipo: c.tipo, numero: c.numero, banco: c.banco || '', estado: c.estado, monto: c.monto, moneda: c.moneda || 'ARS',
        fechaVencimiento: c.fechaVencimiento, contraparte: c.tipo === 'tercero' ? (c.clienteNombre || c.librador || '') : (c.proveedorNombre || '')
      }));
      const recibidos = delDia.filter(c => c.tipo === 'tercero'), emitidos = delDia.filter(c => c.tipo === 'propio');
      const sumaCh = (l) => { const t = {}; l.forEach(c => { t[c.moneda] = (t[c.moneda] || 0) + c.monto; }); return t; };
      const idsCuentas = planes.map(pl => pl.cuenta._id);
      const cierresDia = await db.collection('tesoreria_cierres').find({ dia, cuentaId: { $in: idsCuentas } }).sort({ createdAt: 1 }).toArray();
      return {
        dia,
        cierresDia: cierresDia.map(c => ({ _id: c._id, cuentaNombre: c.cuentaNombre, moneda: c.moneda, saldoSistema: c.saldoSistema, efectivoContado: c.efectivoContado, diferencia: c.diferencia, montoTransferido: c.montoTransferido || 0, cajaCentralNombre: c.cajaCentralNombre || '', usuarioNombre: c.usuarioNombre, createdAt: c.createdAt, observaciones: c.observaciones })),
        cobros, pagos,
        cheques: { recibidos, totalRecibidos: sumaCh(recibidos), emitidos, totalEmitidos: sumaCh(emitidos) },
        cuentas: planes.map(pl => ({ tipo: pl.cuenta.tipo, nombre: pl.cuenta.nombre, moneda: pl.cuenta.moneda, saldoInicial: pl.saldoInicial, ingresos: pl.ingresos, egresos: pl.egresos, saldoFinal: pl.saldoFinal, cierre: pl.cierre ? { diferencia: pl.cierre.diferencia, efectivoContado: pl.cierre.efectivoContado } : null })),
        detalle: detalle.sort((a, b) => new Date(a.fecha) - new Date(b.fecha))
      };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Caja central de administración (4/10/2026, pedido de Mato: al cerrar la caja
// se manda el cierre y se transfiere todo a una caja central). Se designa una
// vez (solo administradores) y queda guardada para toda la empresa.
async function obtenerCajaCentral(db) {
  const cfg = await db.collection('config_general').findOne({ clave: 'cajaCentralAdmin' });
  if (!cfg || !cfg.cuentaId) return null;
  const caja = await db.collection('tesoreria_cajas').findOne({ _id: cfg.cuentaId });
  return (caja && caja.activa !== false) ? caja : null;
}
router.get('/caja-central', authOperar, async (req, res) => {
  try {
    const caja = await conReintento(async () => obtenerCajaCentral(await getDb()));
    res.json(caja ? { _id: caja._id, nombre: caja.nombre, moneda: caja.moneda || 'ARS' } : { _id: null });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.put('/caja-central', authConfig, async (req, res) => {
  try {
    const cuentaId = (req.body && req.body.cajaId) ? toObjectId(req.body.cajaId) : null;
    await conReintento(async () => {
      const db = await getDb();
      if (cuentaId) {
        const caja = await db.collection('tesoreria_cajas').findOne({ _id: cuentaId });
        if (!caja) throw err(404, 'Caja no encontrada');
      }
      await db.collection('config_general').updateOne({ clave: 'cajaCentralAdmin' }, { $set: { clave: 'cajaCentralAdmin', cuentaId, updatedAt: new Date() } }, { upsert: true });
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/caja-diaria/cierre', authOperar, async (req, res) => {
  try {
    const b = req.body || {};
    const cuentaTipo = b.cuentaTipo === 'banco' ? 'banco' : 'caja';
    const cuentaId = toObjectId(b.cuentaId);
    if (!cuentaId) throw err(400, 'Elegí una cuenta');
    const dia = validarDia(b.dia);
    const contado = Number(b.efectivoContado);
    if (!isFinite(contado) || contado < 0 || b.efectivoContado === '' || b.efectivoContado == null) throw err(400, 'Cargá el efectivo contado (puede ser 0).');
    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const plan = await armarCajaDiaria(db, req, cuentaTipo, cuentaId, dia);
      if (plan.cierre) throw err(400, 'Este día ya está cerrado. Reabrilo si necesitás corregirlo.');
      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      // Pase a la caja central: todo el efectivo contado, si hay caja central
      // configurada, la caja que se cierra es una caja (no un banco) y no es la central misma.
      let central = null;
      if (cuentaTipo === 'caja' && b.transferirACentral !== false) {
        const c = await obtenerCajaCentral(db);
        if (c && String(c._id) !== String(cuentaId)) {
          if ((c.moneda || 'ARS') !== plan.cuenta.moneda) throw err(400, `La caja central es en ${c.moneda || 'ARS'} y esta caja en ${plan.cuenta.moneda}; no se puede transferir.`);
          central = c;
        }
      }
      const doc = {
        cuentaTipo, cuentaId, cuentaNombre: plan.cuenta.nombre, moneda: plan.cuenta.moneda, dia,
        saldoInicial: plan.saldoInicial, ingresos: plan.ingresos, egresos: plan.egresos, saldoSistema: plan.saldoFinal,
        efectivoContado: contado, diferencia: Math.round((contado - plan.saldoFinal) * 100) / 100,
        observaciones: normalizarTexto(b.observaciones), usuarioNombre,
        enviadoAAdministracion: true, cajaCentralId: central ? central._id : null, cajaCentralNombre: central ? central.nombre : '',
        montoTransferido: 0,
        orgId: req.orgId, createdAt: new Date()
      };
      const { insertedId } = await db.collection('tesoreria_cierres').insertOne(doc);
      doc._id = insertedId;
      if (central && contado > 0) {
        try {
          const fechaMov = new Date();
          await aplicarMovimientoCuenta(db, req, {
            cuentaTipo: 'caja', cuentaId, tipo: 'egreso', monto: contado, moneda: plan.cuenta.moneda,
            motivo: `Cierre de caja ${dia}: pase a ${central.nombre}`, observaciones: normalizarTexto(b.observaciones), origen: 'transferencia', fecha: fechaMov
          });
          try {
            await aplicarMovimientoCuenta(db, req, {
              cuentaTipo: 'caja', cuentaId: central._id, tipo: 'ingreso', monto: contado, moneda: plan.cuenta.moneda,
              motivo: `Cierre de caja ${dia}: recibido de ${plan.cuenta.nombre}`, observaciones: normalizarTexto(b.observaciones), origen: 'transferencia', fecha: fechaMov, omitirPermiso: true
            });
          } catch (e2) {
            await aplicarMovimientoCuenta(db, req, { cuentaTipo: 'caja', cuentaId, tipo: 'ingreso', monto: contado, moneda: plan.cuenta.moneda, motivo: 'Reversión de pase fallido', observaciones: e2.message, origen: 'transferencia', fecha: new Date() });
            throw e2;
          }
          doc.montoTransferido = contado;
          await db.collection('tesoreria_cierres').updateOne({ _id: insertedId }, { $set: { montoTransferido: contado } });
        } catch (e) {
          await db.collection('tesoreria_cierres').deleteOne({ _id: insertedId });
          throw e;
        }
      }
      return doc;
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.delete('/caja-diaria/cierre/:id', authOperar, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    await conReintento(async () => {
      const db = await getDb();
      const c = await db.collection('tesoreria_cierres').findOne({ _id: id });
      if (!c) throw err(404, 'Cierre no encontrado');
      const coleccion = c.cuentaTipo === 'caja' ? 'tesoreria_cajas' : 'tesoreria_bancos';
      const cuenta = await db.collection(coleccion).findOne({ _id: c.cuentaId });
      if (!cuentaHabilitada(cuenta, req)) throw err(403, 'No tenés habilitada esta cuenta en esta sucursal.');
      if (c.montoTransferido > 0) {
        if (req.query.revertirTransferencia !== '1') throw err(409, `Este cierre ya transfirió ${c.montoTransferido} a ${c.cajaCentralNombre || 'la caja central'}. Reabrirlo devuelve ese dinero a la caja.`);
        const ahora = new Date();
        await aplicarMovimientoCuenta(db, req, { cuentaTipo: 'caja', cuentaId: c.cajaCentralId, tipo: 'egreso', monto: c.montoTransferido, moneda: c.moneda, motivo: `Reapertura de cierre ${c.dia}: devolución a ${c.cuentaNombre}`, origen: 'transferencia', fecha: ahora, omitirPermiso: true });
        await aplicarMovimientoCuenta(db, req, { cuentaTipo: 'caja', cuentaId: c.cuentaId, tipo: 'ingreso', monto: c.montoTransferido, moneda: c.moneda, motivo: `Reapertura de cierre ${c.dia}: devuelto desde ${c.cajaCentralNombre || 'caja central'}`, origen: 'transferencia', fecha: ahora });
      }
      await db.collection('tesoreria_cierres').deleteOne({ _id: id });
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/movimientos', authOperar, async (req, res) => {
  try {
    const match = {};
    if (req.query.cuentaTipo) match.cuentaTipo = req.query.cuentaTipo;
    if (req.query.cuentaId) {
      const cid = toObjectId(req.query.cuentaId);
      if (!cid) throw err(400, 'cuentaId inválido');
      match.cuentaId = cid;
    }
    if (req.query.tipo) {
      if (!TIPOS_MOVIMIENTO_VALIDOS.includes(req.query.tipo)) throw err(400, 'Tipo inválido');
      match.tipo = req.query.tipo;
    }
    if (req.query.desde || req.query.hasta) {
      match.fecha = {};
      if (req.query.desde) match.fecha.$gte = new Date(req.query.desde);
      if (req.query.hasta) match.fecha.$lte = new Date(req.query.hasta + 'T23:59:59');
    }
    const limite = Math.min(Number(req.query.limite) || 200, 500);
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const [movimientos, cajas, bancos] = await Promise.all([
        db.collection('tesoreria_movimientos').find(match).sort({ fecha: -1, createdAt: -1 }).limit(limite).toArray(),
        db.collection('tesoreria_cajas').find({}).project({ nombre: 1 }).toArray(),
        db.collection('tesoreria_bancos').find({}).project({ nombre: 1 }).toArray()
      ]);
      const cajasPorId = new Map(cajas.map(c => [String(c._id), c.nombre]));
      const bancosPorId = new Map(bancos.map(b => [String(b._id), b.nombre]));
      // Saldo de la cuenta después de cada movimiento: se parte del saldo actual y se camina hacia atrás por los movimientos de esa cuenta.
      const saldoDe = new Map();
      const cuentasVistas = new Map();
      movimientos.forEach(m => { const k = m.cuentaTipo + ':' + m.cuentaId; const t = new Date(m.fecha).getTime(); if (!cuentasVistas.has(k) || t < cuentasVistas.get(k).min) cuentasVistas.set(k, { cuentaTipo: m.cuentaTipo, cuentaId: m.cuentaId, min: t }); });
      for (const [k, c] of cuentasVistas) {
        const sal = await db.collection('tesoreria_saldos').findOne({ cuentaTipo: c.cuentaTipo, cuentaId: c.cuentaId });
        const todos = await db.collection('tesoreria_movimientos').find({ cuentaTipo: c.cuentaTipo, cuentaId: c.cuentaId, fecha: { $gte: new Date(c.min) } }).project({ tipo: 1, monto: 1 }).sort({ fecha: -1, createdAt: -1 }).toArray();
        let s = (sal && sal.saldo) || 0;
        for (const x of todos) { saldoDe.set(String(x._id), Math.round(s * 100) / 100); s -= x.tipo === 'ingreso' ? x.monto : -x.monto; }
      }
      return movimientos.map(m => Object.assign({}, m, {
        saldo: saldoDe.has(String(m._id)) ? saldoDe.get(String(m._id)) : null,
        cuentaNombre: m.cuentaTipo === 'caja' ? (cajasPorId.get(String(m.cuentaId)) || '(caja eliminada)') : (bancosPorId.get(String(m.cuentaId)) || '(banco eliminado)')
      }));
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Movimientos de UNA caja/banco con el saldo parcial después de cada uno (16/10/2026, pedido de Mato: "poder entrar y ver los saldos
// parciales en cada caja para ir controlando"). El saldo se arma en orden de fecha (y de carga, si es el mismo día) y queda anclado al
// saldo actual de la cuenta: saldoPrevio = saldo actual − suma de todos los movimientos (normalmente 0; si no es 0 hay plata que no
// pasó por movimientos). También marca los movimientos que parecen repetidos (mismo tipo, monto y motivo en menos de 2 minutos).
router.get('/movimientos-cuenta', authOperar, async (req, res) => {
  try {
    const cuentaTipo = normalizarTexto(req.query.cuentaTipo).toLowerCase();
    if (!['caja', 'banco'].includes(cuentaTipo)) throw err(400, 'cuentaTipo inválido (caja o banco)');
    const cuentaId = toObjectId(req.query.cuentaId);
    if (!cuentaId) throw err(400, 'cuentaId inválido');
    if (req.query.tipo && !TIPOS_MOVIMIENTO_VALIDOS.includes(req.query.tipo)) throw err(400, 'Tipo inválido');
    const desde = req.query.desde ? new Date(req.query.desde + 'T00:00:00.000Z') : null;
    const hasta = req.query.hasta ? new Date(req.query.hasta + 'T23:59:59.999Z') : null;
    if ((desde && isNaN(desde)) || (hasta && isNaN(hasta))) throw err(400, 'Fecha inválida');
    const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
    const delta = m => (m.tipo === 'ingreso' ? m.monto : -m.monto);
    const out = await conReintento(async () => {
      const db = await getDb();
      const cuenta = await db.collection(cuentaTipo === 'caja' ? 'tesoreria_cajas' : 'tesoreria_bancos').findOne({ _id: cuentaId });
      if (!cuenta) throw err(404, 'Cuenta no encontrada');
      if (!cuentaHabilitada(cuenta, req)) throw err(403, 'No tenés habilitada esta cuenta.');
      const saldoDoc = await db.collection('tesoreria_saldos').findOne({ cuentaTipo, cuentaId });
      const todos = await db.collection('tesoreria_movimientos').find({ cuentaTipo, cuentaId }).sort({ fecha: 1, createdAt: 1, _id: 1 }).limit(100000).toArray();
      const suma = r2(todos.reduce((s, m) => s + delta(m), 0));
      const saldoActual = r2(saldoDoc ? saldoDoc.saldo : suma);
      const saldoPrevio = r2(saldoActual - suma);
      let acum = saldoPrevio;
      todos.forEach(m => { acum = r2(acum + delta(m)); m.saldo = acum; });
      // posibles repetidos
      const porClave = new Map();
      todos.filter(m => !m.anulado && !m.reversaDe).forEach(m => { const k = `${m.tipo}|${m.monto}|${m.motivo || ''}`; (porClave.get(k) || porClave.set(k, []).get(k)).push(m); });
      porClave.forEach(lista => lista.forEach(m => { m.posibleDuplicado = !m.anulado && !m.reversaDe && lista.some(o => o !== m && Math.abs(new Date(o.createdAt || o.fecha) - new Date(m.createdAt || m.fecha)) < 120000); }));
      const enRango = m => (!desde || m.fecha >= desde) && (!hasta || m.fecha <= hasta);
      const incluidos = todos.filter(enRango);
      const antes = desde ? todos.filter(m => m.fecha < desde) : [];
      const saldoInicial = antes.length ? antes[antes.length - 1].saldo : (desde ? saldoPrevio : saldoPrevio);
      const ingresos = r2(incluidos.filter(m => m.tipo === 'ingreso').reduce((s, m) => s + m.monto, 0));
      const egresos = r2(incluidos.filter(m => m.tipo === 'egreso').reduce((s, m) => s + m.monto, 0));
      const saldoFinal = incluidos.length ? incluidos[incluidos.length - 1].saldo : saldoInicial;
      let lista = incluidos.filter(m => !req.query.tipo || m.tipo === req.query.tipo).reverse();
      const total = lista.length, LIMITE = 2000;
      if (lista.length > LIMITE) lista = lista.slice(0, LIMITE);
      return {
        cuenta: { tipo: cuentaTipo, nombre: cuenta.nombre, moneda: cuenta.moneda || 'ARS', saldoActual },
        saldoPrevio, saldoInicial: r2(saldoInicial), ingresos, egresos, saldoFinal: r2(saldoFinal),
        cantidad: incluidos.length, truncado: total > LIMITE,
        duplicados: incluidos.filter(m => m.posibleDuplicado).length,
        movimientos: lista.map(m => Object.assign({}, m, { cuentaNombre: cuenta.nombre }))
      };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/movimientos', authOperar, async (req, res) => {
  try {
    const body = req.body || {};
    const cuentaTipo = normalizarTexto(body.cuentaTipo).toLowerCase();
    const cuentaId = toObjectId(body.cuentaId);
    if (!cuentaId) throw err(400, 'Elegí una cuenta');
    const tipo = normalizarTexto(body.tipo).toLowerCase();
    const monto = normalizarMontoPositivo(body.monto, 'El monto');
    const motivo = normalizarTexto(body.motivo);
    const observaciones = normalizarTexto(body.observaciones);
    const fecha = fechaDeInput(body.fecha);
    const resultado = await conReintento(() => enTransaccion(async (db) => {
      await aplicarMovimientoCuenta(db, req, { cuentaTipo, cuentaId, tipo, monto, motivo, observaciones, origen: 'manual', fecha });
      return { ok: true };
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Anular un movimiento de caja/banco cargado por error o repetido (16/10/2026, pedido de Mato). No se borra nada: el movimiento queda marcado
// como anulado y se registra el movimiento inverso, así el saldo vuelve a lo correcto y queda el rastro de qué pasó.
// SOLO los movimientos MANUALES se pueden anular desde acá (16/10/2026, pedido de Mato: "lo que no se pueda anular, que no me permita hacerlo,
// porque nos va a quedar inconsistente"). Cualquier movimiento que nació de otro comprobante (cobro, compra, gasto, sueldo, cheque, etc.)
// tiene su dato en otro lado (cuenta corriente, saldo de la venta, estado del cheque…): anularlo solo en la caja los dejaría desparejados,
// así que se bloquea y se indica desde dónde corresponde anularlo (GUIA_ANULACION_MOV, que usa también la pantalla).
const GUIA_ANULACION_MOV = {
  cobro_venta: 'Es el cobro de un cliente: anulalo desde Cobranza (así también se corrige la cuenta corriente y la venta).',
  cobro_cuenta: 'Es el cobro de un cliente: anulalo desde Cobranza (así también se corrige la cuenta corriente).',
  venta: 'Nació de una venta: se corrige desde la venta / Cobranza, no desde la caja.',
  cheque: 'Es un movimiento de un cheque: se deshace desde Cheques.',
  transferencia: 'Es una transferencia entre cuentas (tiene dos movimientos): corregila registrando la transferencia inversa, o reabriendo el cierre si vino de un cierre de caja.',
  compra: 'Es un pago de una compra: anulalo desde Compras (abrí la compra y usá "Anular pago"), así la compra vuelve a quedar con saldo pendiente.',
  gasto: 'Es un pago de un gasto: anulalo desde Gastos (abrí el gasto y usá "Anular pago"), así el gasto vuelve a quedar con saldo pendiente.',
  sueldo: 'Es un pago de sueldo: anulalo desde Sueldos → Liquidaciones (botón "Anular" en el pago), así la liquidación vuelve a quedar pendiente.',
  sueldos: 'Es un pago de sueldo: anulalo desde Sueldos → Liquidaciones (botón "Anular" en el pago), así la liquidación vuelve a quedar pendiente.',
  sueldo_colocador: 'Es un pago a un colocador: anulalo desde Sueldos → Colocadores (botón "Anular" en el pago).',
  sueldo_adelanto: 'Es un adelanto de sueldo: se anula desde Sueldos → Adelantos.',
  financiera: 'Nació de Financiera: se anula desde allí (anular el pago o la operación).',
  prestamo: 'Nació de un préstamo: se anula desde Financiera (anular la liquidación del préstamo).'
};
router.get('/guia-anulacion', authOperar, (req, res) => res.json(GUIA_ANULACION_MOV));
router.post('/movimientos/:id/anular', authOperar, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const motivo = normalizarTexto(req.body && req.body.motivo);
    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const mov = await db.collection('tesoreria_movimientos').findOne({ _id: id });
      if (!mov) throw err(404, 'Movimiento no encontrado');
      if (req.orgId && mov.orgId && String(req.orgId) !== String(mov.orgId)) throw err(404, 'Movimiento no encontrado');
      if (mov.anulado) throw err(400, 'Este movimiento ya está anulado.');
      if (mov.reversaDe) throw err(400, 'Este movimiento es una anulación de otro: no se puede anular.');
      if (mov.importado) throw err(400, 'Es un movimiento histórico importado de Dux: no se puede anular desde acá.');
      const origen = mov.origen || 'manual';
      if (origen !== 'manual') throw err(400, GUIA_ANULACION_MOV[origen] || 'Este movimiento nació en otro módulo: se anula desde allí, no desde la caja (quedaría inconsistente).');
      const reqOrg = Object.assign({}, req, { orgId: mov.orgId || req.orgId });
      const reversa = await aplicarMovimientoCuenta(db, reqOrg, {
        cuentaTipo: mov.cuentaTipo, cuentaId: mov.cuentaId, tipo: mov.tipo === 'ingreso' ? 'egreso' : 'ingreso', monto: mov.monto, moneda: mov.moneda,
        motivo: 'Anulación — ' + (mov.motivo || 'movimiento'), observaciones: motivo, origen: 'anulacion_movimiento', fecha: new Date()
      });
      await db.collection('tesoreria_movimientos').updateOne({ _id: reversa._id }, { $set: { reversaDe: mov._id } });
      await db.collection('tesoreria_movimientos').updateOne({ _id: mov._id }, { $set: { anulado: true, anuladoEn: new Date(), anuladoPor: (req.usuario && req.usuario.nombre) || '', anuladoMotivo: motivo, reversaId: reversa._id } });
      return { ok: true };
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Listado de cobranzas (7/10/2026, pedido de Mato: que Cobranza liste los
// cobros como Ventas lista las ventas). Sale de los créditos de cuenta
// corriente por cobro (de una venta o a cuenta). La forma de pago y el
// recibo se toman del propio movimiento (cobros nuevos) o, en los viejos,
// se infieren del cobro de la venta / del movimiento de caja o banco.
const FORMA_LABEL_COBRANZA = { mixto: 'Varios medios', efectivo: 'Efectivo', cheque: 'Cheque', cuenta: 'Transferencia', transferencia: 'Transferencia', tarjeta: 'Tarjeta' };
router.get('/cobranzas', authOperar, async (req, res) => {
  try {
    const match = Object.assign({ tipo: 'credito', origen: { $in: ['cobro_venta', 'cobro_cuenta'] } }, filtroOrg(req));
    if (req.query.clienteId) {
      const cid = toObjectId(req.query.clienteId);
      if (!cid) throw err(400, 'clienteId inválido');
      match.clienteId = cid;
    }
    if (req.query.origen && ['cobro_venta', 'cobro_cuenta'].includes(req.query.origen)) match.origen = req.query.origen;
    if (req.query.desde || req.query.hasta) {
      match.fecha = {};
      if (req.query.desde) match.fecha.$gte = new Date(req.query.desde + 'T00:00:00-03:00');
      if (req.query.hasta) match.fecha.$lte = new Date(req.query.hasta + 'T23:59:59-03:00');
    }
    const limite = Math.min(Number(req.query.limite) || 300, 1000);
    const forma = String(req.query.forma || '');
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const movs = await db.collection('cuenta_corriente_movimientos').find(match).sort({ fecha: -1, createdAt: -1 }).limit(limite).toArray();
      const ventaIds = [...new Set(movs.filter(m => m.ventaId).map(m => String(m.ventaId)))].map(toObjectId).filter(Boolean);
      const ventas = ventaIds.length ? await db.collection('ventas').find({ _id: { $in: ventaIds } }).project({ numero: 1, pagos: 1, tipoComprobante: 1, letra: 1 }).toArray() : [];
      const ventaPorId = {}; ventas.forEach(v => { ventaPorId[String(v._id)] = v; });
      const fechasCuenta = movs.filter(m => m.origen === 'cobro_cuenta' && !m.tipoValor && !m.chequeId).map(m => m.fecha);
      const tesoMovs = fechasCuenta.length
        ? await db.collection('tesoreria_movimientos').find(Object.assign({ origen: 'cobro_cuenta', fecha: { $in: fechasCuenta } }, filtroOrg(req))).toArray() : [];
      const items = movs.map(m => {
        let f = m.tipoValor || null, recibo = null;
        if (m.origen === 'cobro_venta') {
          const v = m.ventaId ? ventaPorId[String(m.ventaId)] : null;
          const idx = v ? (v.pagos || []).findIndex(p => new Date(p.fecha).getTime() === new Date(m.fecha).getTime() && (!m.chequeId || p.tipoValor === 'cheque')) : -1;
          if (idx >= 0) { f = f || v.pagos[idx].tipoValor; recibo = `/api/ventas/${m.ventaId}/pagos/${idx}/recibo`; }
        } else {
          if (m.reciboTipo && m.reciboId) recibo = `/api/tesoreria/recibo-cuenta/${m.reciboTipo}/${m.reciboId}`;
          else if (m.chequeId) { f = f || 'cheque'; recibo = `/api/tesoreria/recibo-cuenta/cheque/${m.chequeId}`; }
          else {
            const tm = tesoMovs.find(x => new Date(x.fecha).getTime() === new Date(m.fecha).getTime() && String(x.motivo || '').endsWith(m.clienteNombre || ''));
            if (tm) {
              f = f || (tm.cuentaTipo === 'caja' ? 'efectivo' : (/Lote .* \/ Cup/.test(tm.observaciones || '') ? 'tarjeta' : 'cuenta'));
              recibo = `/api/tesoreria/recibo-cuenta/movimiento/${tm._id}`;
            }
          }
        }
        const v = m.ventaId ? ventaPorId[String(m.ventaId)] : null;
        return { _id: m._id, fecha: m.fecha, clienteId: m.clienteId, clienteNombre: m.clienteNombre, origen: m.origen,
          concepto: m.concepto, ventaId: m.ventaId || null, ventaNumero: v ? v.numero : null, monto: m.monto, moneda: m.moneda || 'ARS',
          forma: f, formaLabel: f ? (FORMA_LABEL_COBRANZA[f] || f) : '—', observaciones: m.observaciones || '', usuarioNombre: m.usuarioNombre || '', reciboUrl: recibo, anulado: !!m.anulado, anuladoMotivo: m.anuladoMotivo || '' };
      });
      const lista = forma ? items.filter(i => i.forma === forma || (forma === 'cuenta' && i.forma === 'transferencia')) : items;

      // Resumen de hoy y del mes (sin filtros), horario de Argentina.
      const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
      const desdeDia = new Date(hoy + 'T00:00:00-03:00');
      const desdeMes = new Date(hoy.slice(0, 7) + '-01T00:00:00-03:00');
      const delMes = await db.collection('cuenta_corriente_movimientos')
        .find(Object.assign({ tipo: 'credito', origen: { $in: ['cobro_venta', 'cobro_cuenta'] }, anulado: { $ne: true }, fecha: { $gte: desdeMes } }, filtroOrg(req)))
        .project({ fecha: 1, monto: 1, moneda: 1 }).toArray();
      const resumen = { dia: { cantidad: 0, monto: {} }, mes: { cantidad: 0, monto: {} } };
      for (const m of delMes) {
        const mon = m.moneda || 'ARS';
        const bs = [resumen.mes]; if (new Date(m.fecha) >= desdeDia) bs.push(resumen.dia);
        bs.forEach(b => { b.cantidad++; b.monto[mon] = (b.monto[mon] || 0) + (Number(m.monto) || 0); });
      }
      return { cobranzas: lista, resumen };
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Cobro a cuenta de un cliente — un cobro que no está atado a una venta
// puntual. Pedido de Mato (2/10/2026): "tambien en tesoreria deberiamos
// poder realizar una cobranza en la cuenta del cliente". Reduce el saldo
// de la cuenta corriente del cliente (ver clientes.js,
// registrarMovimientoCuentaCorriente) y, si no es cheque, acredita de
// verdad una caja/banco (aplicarMovimientoCuenta) — mismas reglas que un
// cobro de venta: efectivo solo a caja, cuenta/tarjeta solo a banco; un
// cheque entra "en cartera" (no mueve plata todavía, igual que uno
// recibido por una venta).
// -----------------------------------------------------------------------
// Valida y normaliza UN medio de pago de un recibo con varios (efectivo / cheque / transferencia / tarjeta).
function normalizarValorRecibo(v, fechaDefecto) {
  const tipoValor = normalizarTexto(v.tipoValor).toLowerCase();
  if (!TIPOS_VALOR_COBRO_CUENTA_VALIDOS.includes(tipoValor)) throw err(400, `Tipo de valor inválido (opciones: ${TIPOS_VALOR_COBRO_CUENTA_VALIDOS.join(', ')})`);
  const monto = normalizarMontoPositivo(v.monto, 'El monto de cada medio de pago');
  const out = { tipoValor, monto, cuentaTipo: null, cuentaId: null, chequeDatos: null, tarjetaDatos: null, tarjetaPlanId: v.tarjetaPlanId || null, aplicarRecargo: v.aplicarRecargo };
  if (tipoValor !== 'cheque') {
    out.cuentaTipo = normalizarTexto(v.cuentaTipo).toLowerCase();
    if (!['caja', 'banco'].includes(out.cuentaTipo)) throw err(400, 'Elegí a qué caja o banco va cada cobro.');
    if (tipoValor === 'efectivo' && out.cuentaTipo !== 'caja') throw err(400, 'Un cobro en efectivo solo puede ir a una caja.');
    if ((tipoValor === 'cuenta' || tipoValor === 'tarjeta') && out.cuentaTipo !== 'banco') throw err(400, 'Un cobro por transferencia o tarjeta solo puede ir a un banco.');
    out.cuentaId = toObjectId(v.cuentaId);
    if (!out.cuentaId) throw err(400, 'Caja/banco inválido');
  } else {
    out.chequeDatos = {
      numero: normalizarTexto(v.chequeNumero), banco: normalizarTexto(v.chequeBanco), librador: normalizarTexto(v.chequeLibrador),
      cuitLibrador: normalizarTexto(v.chequeCuitLibrador),
      fechaEmision: v.chequeFechaEmision ? new Date(v.chequeFechaEmision) : fechaDefecto,
      fechaVencimiento: v.chequeFechaVencimiento ? new Date(v.chequeFechaVencimiento) : null,
      observaciones: normalizarTexto(v.chequeObservaciones)
    };
    if (!out.chequeDatos.numero) throw err(400, 'Falta el número de cheque.');
    if (!out.chequeDatos.fechaVencimiento) throw err(400, 'Falta la fecha de vencimiento del cheque.');
  }
  if (tipoValor === 'tarjeta') {
    out.tarjetaDatos = {
      tarjetaEntidad: normalizarTexto(v.tarjetaEntidad), tarjetaTipo: normalizarTexto(v.tarjetaTipo).toLowerCase(),
      tarjetaCuotas: v.tarjetaCuotas ? Number(v.tarjetaCuotas) : 1, tarjetaLote: normalizarTexto(v.tarjetaLote),
      tarjetaCupon: normalizarTexto(v.tarjetaCupon), tarjetaCodigoAutorizacion: normalizarTexto(v.tarjetaCodigoAutorizacion)
    };
    if (!out.tarjetaDatos.tarjetaLote) throw err(400, 'Falta el número de lote.');
    if (!out.tarjetaDatos.tarjetaCupon) throw err(400, 'Falta el número de cupón.');
    exigirPlanTarjeta(tipoValor, out.tarjetaPlanId);
  }
  return out;
}

// Recibo con VARIOS medios de pago (p. ej. parte en tarjeta, parte en cheques, parte en transferencia): un solo recibo y un solo
// movimiento de cuenta corriente por el total; cada medio genera su cheque en cartera o su ingreso en caja/banco.
async function cobroCuentaVariosMedios(req, res) {
  const body = req.body || {};
  const clienteId = toObjectId(body.clienteId);
  if (!clienteId) throw err(400, 'Elegí un cliente');
  const moneda = normalizarTexto(body.moneda).toUpperCase() || 'ARS';
  if (!MONEDAS_VALIDAS.includes(moneda)) throw err(400, 'Moneda inválida (ARS o USD)');
  const nota = normalizarTexto(body.nota);
  const fecha = fechaDeInput(body.fecha);
  const retenciones = normalizarLineasImpuesto(body.retenciones, TIPOS_RETENCION, 'Retenciones');
  const totalRetenciones = sumarMontos(retenciones);
  const valores = body.valores.map(v => normalizarValorRecibo(v || {}, fecha));
  const totalCobrado = valores.reduce((t, v) => t + v.monto, 0);

  return conReintento(async () => {
    const db = await getDb();
    const cliente = await db.collection('clientes').findOne(Object.assign({ _id: clienteId }, filtroOrgClientes(req)));
    if (!cliente) throw err(404, 'Cliente no encontrado');
    const clienteNombre = [cliente.apellidoRazonSocial, cliente.nombre].filter(Boolean).join(' ').trim();
    const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
    // Antes de escribir nada: que todas las cajas/bancos existan y estén habilitados (así no queda un recibo a medias).
    for (const v of valores) {
      if (!v.cuentaTipo) continue;
      const cuenta = await db.collection(v.cuentaTipo === 'caja' ? 'tesoreria_cajas' : 'tesoreria_bancos').findOne({ _id: v.cuentaId });
      if (!cuenta) throw err(404, `${v.cuentaTipo === 'caja' ? 'Caja' : 'Banco'} no encontrado`);
      if (!cuentaHabilitada(cuenta, req)) throw err(403, `No tenés habilitada ${v.cuentaTipo === 'caja' ? 'la caja' : 'la cuenta bancaria'} "${cuenta.nombre}" en esta sucursal.`);
    }
    // Diferencia a Precio Lista sobre las facturas elegidas en el recibo (7/12/2026): la tarjeta paga primero esa parte.
    const imp = valores.some(v => v.tipoValor === 'tarjeta') ? await require('./recargoTarjeta').ajustePorImputaciones(db, clienteId, body.imputaciones) : { pct: 0, base: 0 };
    let restanteImp = imp.base;
    const detalle = [];
    for (const v of valores) {
      const d = { tipoValor: v.tipoValor, monto: v.monto };
      if (v.tipoValor === 'cheque') {
        const cheque = Object.assign({
          tipo: 'tercero', moneda, monto: v.monto, estado: 'en_cartera', clienteId, clienteNombre,
          ventaId: null, compraId: null, cuentaId: null, depositadoEnCuentaId: null, endosadoA: null,
          usuarioNombre, fecha, orgId: req.orgId, createdAt: new Date(), updatedAt: new Date()
        }, v.chequeDatos);
        const { insertedId } = await db.collection('cheques').insertOne(cheque);
        Object.assign(d, { chequeId: insertedId, chequeNumero: v.chequeDatos.numero, chequeBanco: v.chequeDatos.banco, chequeVencimiento: v.chequeDatos.fechaVencimiento });
      } else {
        let ajusteListaPct = 0;
        if (v.tipoValor === 'tarjeta' && imp.pct > 0 && restanteImp > 0) { const aplica = Math.min(v.monto, restanteImp); restanteImp = redondear2(restanteImp - aplica); ajusteListaPct = imp.pct * aplica / v.monto; }
        const plan = (v.tipoValor === 'tarjeta' && v.tarjetaPlanId) ? await calcularPlanTarjeta(db, req, { planId: v.tarjetaPlanId, monto: v.monto, aplicarRecargo: v.aplicarRecargo, ajusteListaPct }) : null;
        const obs = v.tipoValor === 'tarjeta' ? [nota, `Lote ${v.tarjetaDatos.tarjetaLote} / Cupón ${v.tarjetaDatos.tarjetaCupon}`, plan ? `${plan.tarjetaPlanNombre} (costo ${plan.tarjetaCostoFinanciero})` : ''].filter(Boolean).join(' — ') : nota;
        const m = await aplicarMovimientoCuenta(db, req, {
          cuentaTipo: v.cuentaTipo, cuentaId: v.cuentaId, tipo: 'ingreso', monto: plan ? plan.tarjetaIngresoNeto : v.monto, moneda,
          motivo: `Cobro a cuenta — ${clienteNombre}`, observaciones: obs, origen: 'cobro_cuenta', fecha
        });
        Object.assign(d, { tesoId: m._id, cuentaTipo: v.cuentaTipo, cuentaId: v.cuentaId }, v.tarjetaDatos || {}, plan || {});
        // Recargo de tarjeta → Nota de Débito X ya cobrada (7/12/2026, ver recargoTarjeta.js).
        if (plan && plan.tarjetaRecargo > 0) {
          const nd = await require('./recargoTarjeta').emitirNotaDebitoRecargo(db, req, { clienteId, clienteNombre, monto: plan.tarjetaRecargo, moneda, fecha, detalle: plan.tarjetaPlanNombre, pagoBase: { cuentaTipo: v.cuentaTipo, cuentaId: v.cuentaId, tarjetaPlanNombre: plan.tarjetaPlanNombre } });
          if (nd) Object.assign(d, { tarjetaNotaDebitoId: nd._id, tarjetaNotaDebitoNumero: nd.numero });
        }
      }
      detalle.push(d);
    }
    const mov = await registrarMovimientoCuentaCorriente(db, req, {
      clienteId, clienteNombre, tipo: 'credito', monto: totalCobrado + totalRetenciones, moneda,
      concepto: 'Cobro a cuenta', origen: 'cobro_cuenta', chequeId: null,
      observaciones: [nota, retenciones.length ? 'Incluye retenciones: ' + retenciones.map(r => `${r.tipoNombre} $${r.monto}`).join(', ') : ''].filter(Boolean).join(' — '),
      fecha, extra: { tipoValor: 'mixto', reciboTipo: 'multi', valores: detalle, totalRetenciones }
    });
    await db.collection('cuenta_corriente_movimientos').updateOne({ _id: mov._id }, { $set: { reciboId: mov._id } });
    await registrarRetencionesSufridas(db, req, { origen: 'cobro_cuenta', retenciones, fecha, moneda,
      referencia: { clienteId, clienteNombre, reciboTipo: 'multi', reciboId: mov._id } });
    return { ok: true, reciboTipo: 'multi', reciboId: mov._id, movimientoCCId: mov._id };
  });
}

router.post('/cobros-cuenta-cliente', authOperar, async (req, res) => {
  try {
    if (Array.isArray(req.body && req.body.valores) && req.body.valores.length > 1) {
      const rMulti = await cobroCuentaVariosMedios(req, res);
      res.json(rMulti);
      // Mail de confirmación al cliente (si tiene email cargado).
      try { require('./correo').enviarCobroCuenta({ orgId: req.orgId, clienteId: toObjectId(req.body.clienteId), monto: req.body.valores.reduce((t, v) => t + (Number(v && v.monto) || 0), 0), moneda: String(req.body.moneda || 'ARS').toUpperCase(), fecha: req.body.fecha }); } catch (e) { /* el mail nunca frena el cobro */ }
      return;
    }
    const body = req.body || {};
    const clienteId = toObjectId(body.clienteId);
    if (!clienteId) throw err(400, 'Elegí un cliente');
    const tipoValor = normalizarTexto(body.tipoValor).toLowerCase();
    if (!TIPOS_VALOR_COBRO_CUENTA_VALIDOS.includes(tipoValor)) throw err(400, `Tipo de valor inválido (opciones: ${TIPOS_VALOR_COBRO_CUENTA_VALIDOS.join(', ')})`);
    const monto = normalizarMontoPositivo(body.monto, 'El monto');
    const moneda = normalizarTexto(body.moneda).toUpperCase() || 'ARS';
    if (!MONEDAS_VALIDAS.includes(moneda)) throw err(400, 'Moneda inválida (ARS o USD)');
    const nota = normalizarTexto(body.nota);
    const fecha = fechaDeInput(body.fecha);
    const retenciones = normalizarLineasImpuesto(body.retenciones, TIPOS_RETENCION, 'Retenciones');
    const totalRetenciones = sumarMontos(retenciones);

    let cuentaTipo = null, cuentaId = null;
    if (tipoValor !== 'cheque') {
      cuentaTipo = normalizarTexto(body.cuentaTipo).toLowerCase();
      if (!['caja', 'banco'].includes(cuentaTipo)) throw err(400, 'Elegí a qué caja o banco va el cobro.');
      if (tipoValor === 'efectivo' && cuentaTipo !== 'caja') throw err(400, 'Un cobro en efectivo solo puede ir a una caja.');
      if ((tipoValor === 'cuenta' || tipoValor === 'tarjeta') && cuentaTipo !== 'banco') throw err(400, 'Un cobro por transferencia o tarjeta solo puede ir a un banco.');
      cuentaId = toObjectId(body.cuentaId);
      if (!cuentaId) throw err(400, 'Caja/banco inválido');
    }

    let chequeDatos = null;
    if (tipoValor === 'cheque') {
      chequeDatos = {
        numero: normalizarTexto(body.chequeNumero),
        banco: normalizarTexto(body.chequeBanco),
        librador: normalizarTexto(body.chequeLibrador),
        cuitLibrador: normalizarTexto(body.chequeCuitLibrador),
        fechaEmision: body.chequeFechaEmision ? new Date(body.chequeFechaEmision) : fecha,
        fechaVencimiento: body.chequeFechaVencimiento ? new Date(body.chequeFechaVencimiento) : null,
        observaciones: normalizarTexto(body.chequeObservaciones)
      };
      if (!chequeDatos.numero) throw err(400, 'Falta el número de cheque.');
      if (!chequeDatos.fechaVencimiento) throw err(400, 'Falta la fecha de vencimiento del cheque.');
    }

    let tarjetaDatos = null;
    if (tipoValor === 'tarjeta') {
      tarjetaDatos = {
        tarjetaEntidad: normalizarTexto(body.tarjetaEntidad),
        tarjetaTipo: normalizarTexto(body.tarjetaTipo).toLowerCase(),
        tarjetaCuotas: body.tarjetaCuotas ? Number(body.tarjetaCuotas) : 1,
        tarjetaLote: normalizarTexto(body.tarjetaLote),
        tarjetaCupon: normalizarTexto(body.tarjetaCupon),
        tarjetaCodigoAutorizacion: normalizarTexto(body.tarjetaCodigoAutorizacion)
      };
      if (!tarjetaDatos.tarjetaLote) throw err(400, 'Falta el número de lote.');
      if (!tarjetaDatos.tarjetaCupon) throw err(400, 'Falta el número de cupón.');
      exigirPlanTarjeta(tipoValor, body.tarjetaPlanId);
    }

    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const cliente = await db.collection('clientes').findOne(Object.assign({ _id: clienteId }, filtroOrgClientes(req)));
      if (!cliente) throw err(404, 'Cliente no encontrado');
      const clienteNombre = [cliente.apellidoRazonSocial, cliente.nombre].filter(Boolean).join(' ').trim();
      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      let chequeId = null;
      let movimientoId = null; // 3/10/2026: para poder imprimir el recibo de este cobro recién hecho.
      let planTarjeta = null;

      if (tipoValor === 'cheque') {
        const cheque = Object.assign({
          tipo: 'tercero', moneda, monto, estado: 'en_cartera',
          clienteId, clienteNombre,
          ventaId: null, compraId: null, cuentaId: null, depositadoEnCuentaId: null, endosadoA: null,
          usuarioNombre, fecha, orgId: req.orgId, createdAt: new Date(), updatedAt: new Date()
        }, chequeDatos);
        const { insertedId } = await db.collection('cheques').insertOne(cheque);
        chequeId = insertedId;
      } else {
        if (tipoValor === 'tarjeta' && body.tarjetaPlanId) {
          // Diferencia a Precio Lista sobre las facturas elegidas en el recibo (7/12/2026).
          const imp = await require('./recargoTarjeta').ajustePorImputaciones(db, clienteId, body.imputaciones);
          const ajusteListaPct = imp.pct > 0 ? imp.pct * Math.min(monto, imp.base) / monto : 0;
          planTarjeta = await calcularPlanTarjeta(db, req, { planId: body.tarjetaPlanId, monto, aplicarRecargo: body.aplicarRecargo, ajusteListaPct });
        }
        const observacionesMovimiento = tipoValor === 'tarjeta'
          ? [nota, `Lote ${tarjetaDatos.tarjetaLote || '—'} / Cupón ${tarjetaDatos.tarjetaCupon || '—'}`, planTarjeta ? `${planTarjeta.tarjetaPlanNombre} (costo ${planTarjeta.tarjetaCostoFinanciero})` : ''].filter(Boolean).join(' — ')
          : nota;
        const movimiento = await aplicarMovimientoCuenta(db, req, {
          cuentaTipo, cuentaId, tipo: 'ingreso', monto: planTarjeta ? planTarjeta.tarjetaIngresoNeto : monto, moneda,
          motivo: `Cobro a cuenta — ${clienteNombre}`, observaciones: observacionesMovimiento,
          origen: 'cobro_cuenta', fecha
        });
        movimientoId = movimiento._id;
      }

      let notaDebito = null;
      if (planTarjeta && planTarjeta.tarjetaRecargo > 0) {
        notaDebito = await require('./recargoTarjeta').emitirNotaDebitoRecargo(db, req, { clienteId, clienteNombre, monto: planTarjeta.tarjetaRecargo, moneda, fecha, detalle: planTarjeta.tarjetaPlanNombre, pagoBase: { cuentaTipo, cuentaId, tarjetaPlanNombre: planTarjeta.tarjetaPlanNombre } });
      }
      const movCC = await registrarMovimientoCuentaCorriente(db, req, {
        clienteId, clienteNombre, tipo: 'credito', monto: monto + totalRetenciones, moneda,
        concepto: 'Cobro a cuenta', origen: 'cobro_cuenta', chequeId,
        observaciones: [nota, retenciones.length ? 'Incluye retenciones: ' + retenciones.map(r => `${r.tipoNombre} $${r.monto}`).join(', ') : ''].filter(Boolean).join(' — '),
        fecha, extra: Object.assign({ tipoValor, reciboTipo: chequeId ? 'cheque' : 'movimiento', reciboId: chequeId || movimientoId }, planTarjeta || {}, notaDebito ? { tarjetaNotaDebitoId: notaDebito._id, tarjetaNotaDebitoNumero: notaDebito.numero } : {})
      });
      // Las retenciones quedan indexadas con la referencia del recibo (para
      // poder mostrarlas al imprimirlo) — ver GET /recibo-cuenta/:tipo/:id.
      await registrarRetencionesSufridas(db, req, { origen: 'cobro_cuenta', retenciones, fecha, moneda,
        referencia: { clienteId, clienteNombre, reciboTipo: chequeId ? 'cheque' : 'movimiento', reciboId: chequeId || movimientoId } });

      // Para el botón "Imprimir recibo" (ver imprimibles.js y
      // GET /recibo-cuenta/:tipo/:id más abajo) — el tipo le dice al
      // frontend cuál de las dos rutas de recibo usar.
      return { ok: true, reciboTipo: chequeId ? 'cheque' : 'movimiento', reciboId: chequeId || movimientoId, movimientoCCId: movCC._id };
    }));
    res.json(resultado);
    try { require('./correo').enviarCobroCuenta({ orgId: req.orgId, clienteId, monto: monto + totalRetenciones, moneda, fecha }); } catch (e) { /* el mail nunca frena el cobro */ }
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Anular una cobranza (cobro de una venta o cobro a cuenta) cargada por error, p. ej. a otro cliente. No se borra nada: queda
// marcada como anulada y se registran los movimientos inversos (cuenta corriente del cliente, caja/banco o cheque, saldo de la venta).
// Un cheque solo se puede anular mientras siga en cartera (si ya se depositó o endosó, primero hay que deshacer eso).
router.post('/cobranzas/:id/anular', authOperar, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const motivo = normalizarTexto(req.body && req.body.motivo);
    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const mov = await db.collection('cuenta_corriente_movimientos').findOne({ _id: id });
      if (!mov || mov.tipo !== 'credito' || !['cobro_venta', 'cobro_cuenta'].includes(mov.origen)) throw err(404, 'Cobranza no encontrada');
      if (req.orgId && mov.orgId && String(req.orgId) !== String(mov.orgId)) throw err(404, 'Cobranza no encontrada');
      const u = req.usuario || {};
      if (!(u.rol && u.rol.protegido) && Array.isArray(u.orgIds) && u.orgIds.length && mov.orgId && !u.orgIds.map(String).includes(String(mov.orgId))) throw err(403, 'No tenés acceso a la sucursal de esta cobranza.');
      if (mov.anulado) throw err(400, 'Esta cobranza ya está anulada.');
      if (mov.importado) throw err(400, 'Es una cobranza histórica importada de Dux: no se puede anular desde acá.');
      const reqOrg = Object.assign({}, req, { orgId: mov.orgId || req.orgId });
      const ahora = new Date();
      const usuarioNombre = (u && u.nombre) || '';
      const montoCC = mov.monto;

      // --- 1) El valor cobrado: cheque en cartera, o plata en caja/banco.
      let cuentaRev = null;   // { cuentaTipo, cuentaId, monto, moneda }
      let pagoIdx = -1, venta = null;
      if (Array.isArray(mov.valores)) {
        // Recibo con varios medios: primero se comprueba que TODOS los cheques sigan en cartera, y recién después se revierte cada medio.
        for (const v of mov.valores) {
          if (!v.chequeId) continue;
          const ch = await db.collection('cheques').findOne({ _id: v.chequeId });
          if (!ch) throw err(404, 'No encuentro uno de los cheques de este recibo.');
          if (ch.estado !== 'en_cartera') throw err(400, `El cheque Nº ${ch.numero} ya está "${ch.estado}": no se puede anular el recibo mientras no vuelva a cartera.`);
        }
        for (const v of mov.valores) {
          if (v.chequeId) {
            const ch = await db.collection('cheques').findOne({ _id: v.chequeId });
            await db.collection('cheques').updateOne({ _id: v.chequeId }, { $set: { estado: 'anulado', observaciones: ((ch.observaciones ? ch.observaciones + ' — ' : '') + 'Cobranza anulada' + (motivo ? ': ' + motivo : '')), updatedAt: ahora } });
          } else if (v.cuentaTipo && v.cuentaId) {
            await aplicarMovimientoCuenta(db, reqOrg, {
              cuentaTipo: v.cuentaTipo, cuentaId: v.cuentaId, tipo: 'egreso', monto: v.tarjetaIngresoNeto != null ? v.tarjetaIngresoNeto : v.monto, moneda: mov.moneda || 'ARS',
              motivo: `Anulación de cobranza — ${mov.clienteNombre || ''}`, observaciones: motivo, origen: 'anulacion_cobro', fecha: ahora, omitirPermiso: true
            });
            if (v.tesoId) await db.collection('tesoreria_movimientos').updateOne({ _id: v.tesoId }, { $set: { anulado: true } });
          }
        }
        await db.collection('retenciones_sufridas').deleteMany({ origen: 'cobro_cuenta', reciboId: mov._id });
      } else if (mov.origen === 'cobro_venta') {
        venta = mov.ventaId ? await db.collection('ventas').findOne({ _id: mov.ventaId }) : null;
        if (!venta) throw err(404, 'No encuentro la venta de este cobro.');
        pagoIdx = (venta.pagos || []).findIndex(p => !p.anulado && new Date(p.fecha).getTime() === new Date(mov.fecha).getTime() && (!mov.chequeId || p.tipoValor === 'cheque'));
        if (pagoIdx < 0) throw err(400, 'No pude identificar el cobro dentro de la venta, así que no lo anulo (para no dejar los saldos desparejos).');
        const pago = venta.pagos[pagoIdx];
        if (pago.cuentaTipo && pago.cuentaId) cuentaRev = { cuentaTipo: pago.cuentaTipo, cuentaId: pago.cuentaId, monto: pago.tarjetaIngresoNeto != null ? pago.tarjetaIngresoNeto : pago.monto, moneda: venta.moneda || 'ARS' };
      } else if (!mov.chequeId) {
        let tm = null;
        if (mov.reciboTipo === 'movimiento' && mov.reciboId) tm = await db.collection('tesoreria_movimientos').findOne({ _id: mov.reciboId });
        if (!tm) tm = await db.collection('tesoreria_movimientos').findOne({ origen: 'cobro_cuenta', tipo: 'ingreso', orgId: mov.orgId, fecha: mov.fecha, motivo: new RegExp((mov.clienteNombre || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') });
        if (!tm) throw err(400, 'No pude identificar el ingreso en caja/banco de este cobro, así que no lo anulo (para no dejar los saldos desparejos).');
        cuentaRev = { cuentaTipo: tm.cuentaTipo, cuentaId: tm.cuentaId, monto: tm.monto, moneda: tm.moneda || mov.moneda || 'ARS', tesoId: tm._id };
      }
      if (mov.chequeId) {
        const ch = await db.collection('cheques').findOne({ _id: mov.chequeId });
        if (!ch) throw err(404, 'No encuentro el cheque de este cobro.');
        if (ch.estado !== 'en_cartera') throw err(400, `El cheque Nº ${ch.numero} ya está "${ch.estado}": no se puede anular el cobro mientras no vuelva a cartera.`);
        await db.collection('cheques').updateOne({ _id: ch._id }, { $set: { estado: 'anulado', observaciones: ((ch.observaciones ? ch.observaciones + ' — ' : '') + 'Cobranza anulada' + (motivo ? ': ' + motivo : '')), updatedAt: ahora } });
      }
      if (cuentaRev) {
        await aplicarMovimientoCuenta(db, reqOrg, {
          cuentaTipo: cuentaRev.cuentaTipo, cuentaId: cuentaRev.cuentaId, tipo: 'egreso', monto: cuentaRev.monto, moneda: cuentaRev.moneda,
          motivo: `Anulación de cobranza — ${mov.clienteNombre || ''}`, observaciones: motivo, origen: 'anulacion_cobro', ventaId: mov.ventaId || null, fecha: ahora, omitirPermiso: true
        });
        if (cuentaRev.tesoId) await db.collection('tesoreria_movimientos').updateOne({ _id: cuentaRev.tesoId }, { $set: { anulado: true } });
      }

      // --- 1b) La Nota de Débito del recargo de tarjeta (si hubo) se anula junto con el cobro (7/12/2026).
      {
        const rt = require('./recargoTarjeta');
        const nds = [];
        if (venta && pagoIdx >= 0 && venta.pagos[pagoIdx].tarjetaNotaDebitoId) nds.push(venta.pagos[pagoIdx].tarjetaNotaDebitoId);
        if (mov.tarjetaNotaDebitoId) nds.push(mov.tarjetaNotaDebitoId);
        (Array.isArray(mov.valores) ? mov.valores : []).forEach(v => { if (v.tarjetaNotaDebitoId) nds.push(v.tarjetaNotaDebitoId); });
        for (const ndId of nds) await rt.anularNotaDebitoRecargo(db, reqOrg, ndId, motivo);
      }
      // --- 2) La venta: el cobro queda marcado como anulado y se recalcula lo cobrado / el saldo.
      if (venta) {
        const pagos = venta.pagos.map((p, i) => i === pagoIdx ? Object.assign({}, p, { anulado: true, anuladoEn: ahora, anuladoMotivo: motivo }) : p);
        const totalCobrado = pagos.filter(p => !p.anulado).reduce((t, p) => t + (p.monto || 0) + (p.totalRetenciones || 0), 0) + (venta.imputaciones || []).filter(i => !i.anulada).reduce((t, i) => t + (i.monto || 0), 0);
        await db.collection('ventas').updateOne({ _id: venta._id }, { $set: { pagos, totalCobrado, saldoPendiente: Math.max(0, Math.round((venta.total - totalCobrado - (venta.totalAcreditado || 0)) * 100) / 100), updatedAt: ahora } });
        await db.collection('retenciones_sufridas').deleteMany({ origen: 'cobro_venta', ventaId: venta._id, fecha: mov.fecha });
      } else if (mov.reciboId) {
        await db.collection('retenciones_sufridas').deleteMany({ origen: 'cobro_cuenta', reciboId: mov.reciboId });
      }

      // Si el cobro estaba imputado a facturas, esas facturas vuelven a quedar con su saldo (20/10/2026).
      for (const imp of (mov.imputaciones || [])) { if (!imp.anulada) await require('./clientes').revertirImputacionEnVenta(db, imp); }
      // --- 3) Cuenta corriente: el cobro queda anulado y un débito lo compensa (el saldo vuelve a como estaba).
      await db.collection('cuenta_corriente_movimientos').updateOne({ _id: id }, { $set: { anulado: true, anuladoEn: ahora, anuladoPor: usuarioNombre, anuladoMotivo: motivo } });
      await registrarMovimientoCuentaCorriente(db, reqOrg, {
        clienteId: mov.clienteId, clienteNombre: mov.clienteNombre, tipo: 'debito', monto: montoCC, moneda: mov.moneda || 'ARS',
        concepto: `Anulación de cobranza (${mov.concepto || 'cobro'})`, origen: 'anulacion_cobro', ventaId: mov.ventaId || null, chequeId: mov.chequeId || null,
        observaciones: motivo, fecha: ahora, extra: { anulaMovimientoId: id }
      });
      return { ok: true };
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Agregar retenciones a una cobranza ya cargada (27/11/2026, pedido de Mato: "ya cargué el pago, agregame un botón editar"). Las retenciones se
// suman AL MISMO cobro (no son una cobranza aparte): cancelan más deuda del cliente, quedan indexadas como retención sufrida con la misma
// referencia que usa el recibo, y si después se anula la cobranza se revierten junto con ella. La plata cobrada (caja/banco/cheque) no cambia.
router.post('/cobranzas/:id/retenciones', authOperar, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const retenciones = normalizarLineasImpuesto((req.body || {}).retenciones, TIPOS_RETENCION, 'Retenciones');
    const total = sumarMontos(retenciones);
    if (!retenciones.length || !(total > 0)) throw err(400, 'Cargá al menos una retención con monto.');
    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const mov = await db.collection('cuenta_corriente_movimientos').findOne({ _id: id });
      if (!mov || mov.tipo !== 'credito' || !['cobro_venta', 'cobro_cuenta'].includes(mov.origen)) throw err(404, 'Cobranza no encontrada');
      if (req.orgId && mov.orgId && String(req.orgId) !== String(mov.orgId)) throw err(404, 'Cobranza no encontrada');
      const u = req.usuario || {};
      if (!(u.rol && u.rol.protegido) && Array.isArray(u.orgIds) && u.orgIds.length && mov.orgId && !u.orgIds.map(String).includes(String(mov.orgId))) throw err(403, 'No tenés acceso a la sucursal de esta cobranza.');
      if (mov.anulado) throw err(400, 'Esta cobranza está anulada.');
      if (mov.importado) throw err(400, 'Es una cobranza histórica importada de Dux: no se puede editar desde acá.');
      const reqOrg = Object.assign({}, req, { orgId: mov.orgId || req.orgId });
      const moneda = mov.moneda || 'ARS';
      if (mov.origen === 'cobro_venta') {
        const venta = mov.ventaId ? await db.collection('ventas').findOne({ _id: mov.ventaId }) : null;
        if (!venta) throw err(404, 'No encuentro la venta de este cobro.');
        const idx = (venta.pagos || []).findIndex(p => !p.anulado && new Date(p.fecha).getTime() === new Date(mov.fecha).getTime() && (!mov.chequeId || p.tipoValor === 'cheque'));
        if (idx < 0) throw err(400, 'No pude identificar el cobro dentro de la venta, así que no lo toco (para no dejar los saldos desparejos).');
        const pagos = venta.pagos.map((p, i) => i === idx ? Object.assign({}, p, { retenciones: (p.retenciones || []).concat(retenciones), totalRetenciones: sumarMontos((p.retenciones || []).concat(retenciones)) }) : p);
        const totalCobrado = Math.round(((venta.totalCobrado || 0) + total) * 100) / 100;
        await db.collection('ventas').updateOne({ _id: venta._id }, { $set: { pagos, totalCobrado, saldoPendiente: Math.max(0, Math.round((venta.total - totalCobrado - (venta.totalAcreditado || 0)) * 100) / 100), updatedAt: new Date() } });
        await registrarRetencionesSufridas(db, reqOrg, { origen: 'cobro_venta', retenciones, fecha: mov.fecha, moneda,
          referencia: { ventaId: venta._id, ventaNumero: venta.numero, clienteId: venta.clienteId || null, clienteNombre: venta.clienteNombre || '' } });
      } else {
        const reciboId = Array.isArray(mov.valores) ? mov._id : mov.reciboId;
        if (!reciboId) throw err(400, 'No pude identificar el recibo de este cobro, así que no lo toco.');
        await registrarRetencionesSufridas(db, reqOrg, { origen: 'cobro_cuenta', retenciones, fecha: mov.fecha, moneda,
          referencia: { clienteId: mov.clienteId, clienteNombre: mov.clienteNombre, reciboTipo: Array.isArray(mov.valores) ? 'multi' : (mov.chequeId ? 'cheque' : 'movimiento'), reciboId } });
      }
      // Cuenta corriente: el mismo movimiento sube por el total de retenciones (así anular la cobranza lo revierte todo) y el saldo del cliente baja.
      const detalle = 'Retenciones agregadas: ' + retenciones.map(r => `${r.tipoNombre} $${r.monto}`).join(', ');
      await db.collection('cuenta_corriente_movimientos').updateOne({ _id: id }, { $inc: { monto: total }, $set: { observaciones: [mov.observaciones, detalle].filter(Boolean).join(' — ') } });
      await db.collection('cuenta_corriente_saldos').updateOne({ clienteId: mov.clienteId }, { $inc: { saldo: -total }, $set: { actualizadoEn: new Date() }, $setOnInsert: { clienteId: mov.clienteId } }, { upsert: true });
      return { ok: true, totalRetenciones: total };
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Recibo imprimible de un cobro "a cuenta" (sin venta puntual) — ver
// `reciboTipo`/`reciboId` que devuelve el POST de arriba. `tipo` es
// 'movimiento' (efectivo/cuenta/tarjeta, ya acreditado) o 'cheque'
// (en cartera). Mismo criterio de ruta con fetch() + document.write en
// el frontend que el resto de los imprimibles (ver ventas.js).
router.get('/recibo-cuenta/:tipo/:id', authOperar, async (req, res) => {
  try {
    const tipo = req.params.tipo;
    if (!['movimiento', 'cheque', 'multi'].includes(tipo)) throw err(400, 'tipo inválido');
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    // Formato detallado (5/11/2026, pedido de Mato): datos del cliente, cada medio con su detalle (cheque: número, banco, librador,
    // CUIT, emisión y vencimiento), retenciones, importe en letras y saldo de la cuenta corriente. Ver recibos.js.
    const r = await conReintento(async () => {
      const db = await getDb();
      let doc, cc = null, medios = [], clienteId = null, clienteNombre = '', fecha, moneda, anulado = false, usuario = '', nota = '', orgId;
      if (tipo === 'multi') {
        doc = await db.collection('cuenta_corriente_movimientos').findOne(Object.assign({ _id: id }, filtroOrg(req)));
        if (!doc || !Array.isArray(doc.valores)) throw err(404, 'No se encontró ese recibo');
        for (const v of doc.valores) medios.push(await medioDeCobro(db, v));
        clienteId = doc.clienteId; clienteNombre = doc.clienteNombre; fecha = doc.fecha; moneda = doc.moneda; anulado = !!doc.anulado; usuario = doc.usuarioNombre; nota = doc.observaciones; orgId = doc.orgId;
      } else if (tipo === 'cheque') {
        doc = await db.collection('cheques').findOne(Object.assign({ _id: id }, filtroOrg(req)));
        if (!doc) throw err(404, 'No se encontró ese cobro');
        medios.push(await medioDeCobro(db, { tipoValor: 'cheque', monto: doc.monto, chequeId: doc._id }));
        clienteId = doc.clienteId; clienteNombre = doc.clienteNombre; fecha = doc.fecha; moneda = doc.moneda; anulado = doc.estado === 'anulado'; usuario = doc.usuarioNombre; nota = doc.observaciones; orgId = doc.orgId;
      } else {
        doc = await db.collection('tesoreria_movimientos').findOne(Object.assign({ _id: id }, filtroOrg(req)));
        if (!doc) throw err(404, 'No se encontró ese cobro');
        cc = await db.collection('cuenta_corriente_movimientos').findOne({ reciboTipo: 'movimiento', reciboId: id });
        clienteId = cc ? cc.clienteId : null; clienteNombre = (cc && cc.clienteNombre) || (doc.motivo || '').replace('Cobro a cuenta — ', '');
        fecha = (cc && cc.fecha) || doc.fecha; moneda = doc.moneda; anulado = !!(cc && cc.anulado) || !!doc.anulado; usuario = (cc && cc.usuarioNombre) || doc.usuarioNombre || ''; nota = cc ? cc.observaciones : doc.observaciones; orgId = doc.orgId;
      }
      const org = await db.collection('organizaciones').findOne({ _id: orgId });
      const retenciones = await db.collection('retenciones_sufridas').find(Object.assign({ origen: 'cobro_cuenta', reciboId: id }, filtroOrg(req))).toArray();
      if (tipo === 'movimiento') { // el movimiento guarda lo neto (en tarjeta, descontado el costo): lo cobrado es el total menos las retenciones
        const totalRet = retenciones.reduce((a, x) => a + (Number(x.monto) || 0), 0);
        const mDoc = await medioDeCobro(db, Object.assign({ tipoValor: (cc && cc.tipoValor) || 'efectivo', cuentaTipo: doc.cuentaTipo, cuentaId: doc.cuentaId }, cc || {}, { monto: cc ? Math.max(0, cc.monto - totalRet) : doc.monto }));
        if (mDoc.tipo === 'tarjeta' && doc.observaciones) mDoc.detalle.push(['Datos del cupón', doc.observaciones]); // lote, cupón y plan quedaron anotados en el movimiento
        medios.push(mDoc);
      }
      let saldo = null;
      if (clienteId) { const sd = await db.collection('cuenta_corriente_saldos').findOne({ clienteId }); saldo = sd ? Number(sd.saldo) || 0 : 0; }
      return { org, retenciones, medios, clienteId, clienteNombre, fecha, moneda, anulado, usuario, nota, saldo, doc };
    });
    // La observación del movimiento mezcla la nota con "Incluye retenciones: …": se muestra solo la nota.
    const nota = String(r.nota || '').replace(/(^|\s*—\s*)Incluye retenciones:.*$/, '').trim();
    const rec = await armarRecibo(await getDb(), {
      org: r.org || { nombre: 'Organización' }, clienteId: r.clienteId, clienteNombre: r.clienteNombre, numeroFmt: 'CC-' + String(id).slice(-6).toUpperCase(),
      fecha: r.fecha, moneda: r.moneda, medios: r.medios, retenciones: r.retenciones, concepto: 'cobro a cuenta corriente, sin venta puntual asociada',
      nota, usuario: r.usuario, anulado: r.anulado,
      resumen: r.saldo === null ? [] : [[r.saldo > 0 ? 'Saldo adeudado en cuenta corriente (a hoy)' : 'Saldo a favor del cliente en cuenta corriente (a hoy)', moneyImp(Math.abs(r.saldo), r.moneda)]]
    });
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(paginaImprimible({ titulo: 'Recibo — Cobro a cuenta', org: r.org || { nombre: 'Organización' }, headerHtml: rec.headerHtml, bodyHtml: rec.bodyHtml, telefono: rec.telefono }));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Cheques — de terceros (recibidos como cobro de una venta) y propios
// (emitidos para pagar). Se crean normalmente desde Ventas/Compras (ver
// POST /:id/pagos ahí), pero también se pueden cargar sueltos acá.
// -----------------------------------------------------------------------

router.get('/cheques', authOperar, async (req, res) => {
  try {
    const match = {};
    if (req.query.tipo) match.tipo = req.query.tipo;
    if (req.query.estado) match.estado = req.query.estado;
    if (req.query.desde || req.query.hasta) {
      match.fechaVencimiento = {};
      if (req.query.desde) match.fechaVencimiento.$gte = new Date(req.query.desde);
      if (req.query.hasta) match.fechaVencimiento.$lte = new Date(req.query.hasta + 'T23:59:59');
    }
    const cheques = await conReintento(async () => (await getDb()).collection('cheques').find(match).sort({ fechaVencimiento: 1 }).limit(3000).toArray());
    res.json(cheques);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/cheques', authOperar, async (req, res) => {
  try {
    const body = req.body || {};
    const tipo = normalizarTexto(body.tipo).toLowerCase();
    if (!['tercero', 'propio'].includes(tipo)) throw err(400, 'Tipo de cheque inválido (tercero o propio)');
    const monto = normalizarMontoPositivo(body.monto, 'El monto');
    const fechaVencimiento = body.fechaVencimiento ? new Date(body.fechaVencimiento) : null;
    if (!fechaVencimiento) throw err(400, 'La fecha de vencimiento es obligatoria');
    const moneda = normalizarTexto(body.moneda).toUpperCase() || 'ARS';
    if (!MONEDAS_VALIDAS.includes(moneda)) throw err(400, 'Moneda inválida (ARS o USD)');
    const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
    const ahora = new Date();
    const doc = {
      tipo, numero: normalizarTexto(body.numero),
      banco: normalizarTexto(body.banco),
      cuentaId: body.cuentaId ? toObjectId(body.cuentaId) : null,
      clienteId: body.clienteId ? toObjectId(body.clienteId) : null,
      clienteNombre: normalizarTexto(body.clienteNombre),
      proveedorId: body.proveedorId ? toObjectId(body.proveedorId) : null,
      proveedorNombre: normalizarTexto(body.proveedorNombre),
      ventaId: body.ventaId ? toObjectId(body.ventaId) : null,
      compraId: body.compraId ? toObjectId(body.compraId) : null,
      librador: normalizarTexto(body.librador),
      // CUIT del librador (2/10/2026, pedido de Mato: un cheque de tercero
      // tiene que poder guardar el CUIT de quien lo libró) — solo tiene
      // sentido para cheques de tercero; en uno propio el librador es
      // Piedra Negra mismo, no hace falta.
      cuitLibrador: tipo === 'tercero' ? normalizarTexto(body.cuitLibrador) : '',
      fechaEmision: body.fechaEmision ? new Date(body.fechaEmision) : ahora,
      fechaVencimiento, moneda, monto,
      estado: tipo === 'tercero' ? 'en_cartera' : 'emitido',
      depositadoEnCuentaId: null, endosadoA: '',
      observaciones: normalizarTexto(body.observaciones),
      usuarioNombre, fecha: ahora, orgId: req.orgId, createdAt: ahora, updatedAt: ahora
    };
    const r = await conReintento(async () => (await getDb()).collection('cheques').insertOne(doc));
    doc._id = r.insertedId;
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

async function buscarCheque(db, id) {
  const cheque = await db.collection('cheques').findOne({ _id: id });
  if (!cheque) throw err(404, 'Cheque no encontrado');
  return cheque;
}

// Depositar un cheque de tercero: pasa a "depositado" y genera el ingreso
// en el banco elegido (recién ahí es plata disponible de verdad).
router.post('/cheques/:id/depositar', authOperar, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const cuentaId = toObjectId(req.body && req.body.cuentaId);
    // cuentaTipo 'banco' = depositar; 'caja' = cobrarlo en efectivo y mandarlo a una caja.
    const cuentaTipo = (req.body && req.body.cuentaTipo) === 'caja' ? 'caja' : 'banco';
    if (!cuentaId) throw err(400, cuentaTipo === 'caja' ? 'Elegí en qué caja lo cobrás' : 'Elegí en qué banco lo depositás');
    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const cheque = await buscarCheque(db, id);
      if (cheque.tipo !== 'tercero') throw err(400, 'Solo se depositan cheques de terceros');
      if (cheque.estado !== 'en_cartera') throw err(400, `Este cheque ya está "${cheque.estado}", no se puede ${cuentaTipo === 'caja' ? 'cobrar' : 'depositar'}.`);
      await aplicarMovimientoCuenta(db, req, {
        cuentaTipo, cuentaId, tipo: 'ingreso', monto: cheque.monto, moneda: cheque.moneda,
        motivo: cuentaTipo === 'caja' ? 'Cobro de cheque de tercero en caja' : 'Depósito de cheque de tercero', observaciones: `Cheque ${cheque.numero || ''} — ${cheque.clienteNombre || ''}`.trim(),
        origen: 'cheque', ventaId: cheque.ventaId, chequeId: cheque._id
      });
      const ahora = new Date();
      await db.collection('cheques').updateOne({ _id: id }, { $set: { estado: cuentaTipo === 'caja' ? 'cobrado' : 'depositado', depositadoEnCuentaId: cuentaId, depositadoEnCuentaTipo: cuentaTipo, updatedAt: ahora } });
      return buscarCheque(db, id);
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Rechazar un cheque. Si era de tercero y ya estaba depositado, revierte
// el ingreso bancario (egreso). Si era propio y ya estaba pagado, revierte
// el egreso (ingreso). En cualquier otro estado previo, solo cambia el
// estado (todavía no había movido plata).
router.post('/cheques/:id/rechazar', authOperar, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const motivo = normalizarTexto(req.body && req.body.motivo);
    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const cheque = await buscarCheque(db, id);
      if (cheque.estado === 'rechazado' || cheque.estado === 'anulado') throw err(400, `Este cheque ya está "${cheque.estado}".`);
      if (cheque.tipo === 'tercero' && (cheque.estado === 'depositado' || cheque.estado === 'cobrado')) {
        await aplicarMovimientoCuenta(db, req, {
          cuentaTipo: cheque.depositadoEnCuentaTipo || 'banco', cuentaId: cheque.depositadoEnCuentaId, tipo: 'egreso', monto: cheque.monto, moneda: cheque.moneda,
          motivo: 'Rechazo de cheque de tercero depositado', observaciones: `Cheque ${cheque.numero || ''}`.trim(),
          origen: 'cheque', ventaId: cheque.ventaId, chequeId: cheque._id
        });
      }
      if (cheque.tipo === 'propio' && cheque.estado === 'pagado') {
        await aplicarMovimientoCuenta(db, req, {
          cuentaTipo: 'banco', cuentaId: cheque.cuentaId, tipo: 'ingreso', monto: cheque.monto, moneda: cheque.moneda,
          motivo: 'Rechazo de cheque propio ya pagado', observaciones: `Cheque ${cheque.numero || ''}`.trim(),
          origen: 'cheque', compraId: cheque.compraId, chequeId: cheque._id
        });
      }
      const ahora = new Date();
      await db.collection('cheques').updateOne({ _id: id }, { $set: { estado: 'rechazado', observaciones: (cheque.observaciones ? cheque.observaciones + ' — ' : '') + 'Rechazado: ' + motivo, updatedAt: ahora } });
      return buscarCheque(db, id);
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Endosar un cheque de tercero (entregarlo para pagarle a alguien, sin
// pasar por banco) — no mueve caja/banco, solo cambia el estado.
router.post('/cheques/:id/endosar', authOperar, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const endosadoA = normalizarTexto(req.body && req.body.endosadoA);
    if (!endosadoA) throw err(400, 'Decí a quién se lo entregaste');
    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const cheque = await buscarCheque(db, id);
      if (cheque.tipo !== 'tercero') throw err(400, 'Solo se endosan cheques de terceros');
      if (cheque.estado !== 'en_cartera') throw err(400, `Este cheque ya está "${cheque.estado}", no se puede endosar.`);
      await db.collection('cheques').updateOne({ _id: id }, { $set: { estado: 'endosado', endosadoA, updatedAt: new Date() } });
      return buscarCheque(db, id);
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Confirmar el pago de un cheque propio (el banco lo debitó de verdad) —
// recién acá genera el egreso real.
router.post('/cheques/:id/confirmar-pago', authOperar, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const cheque = await buscarCheque(db, id);
      if (cheque.tipo !== 'propio') throw err(400, 'Esta acción es solo para cheques propios');
      if (cheque.estado !== 'emitido') throw err(400, `Este cheque ya está "${cheque.estado}".`);
      if (!cheque.cuentaId) throw err(400, 'Este cheque no tiene un banco propio asignado — no se puede confirmar.');
      await aplicarMovimientoCuenta(db, req, {
        cuentaTipo: 'banco', cuentaId: cheque.cuentaId, tipo: 'egreso', monto: cheque.monto, moneda: cheque.moneda,
        motivo: 'Pago de cheque propio', observaciones: `Cheque ${cheque.numero || ''} — ${cheque.proveedorNombre || ''}`.trim(),
        origen: 'cheque', compraId: cheque.compraId, chequeId: cheque._id
      });
      const ahora = new Date();
      await db.collection('cheques').updateOne({ _id: id }, { $set: { estado: 'pagado', updatedAt: ahora } });
      return buscarCheque(db, id);
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Anular un cheque antes de que haya movido plata (en_cartera/emitido).
router.post('/cheques/:id/anular', authOperar, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const cheque = await buscarCheque(db, id);
      if (!['en_cartera', 'emitido'].includes(cheque.estado)) throw err(400, `Este cheque ya está "${cheque.estado}", no se puede anular directamente — usá "Rechazar" si ya movió plata.`);
      await db.collection('cheques').updateOne({ _id: id }, { $set: { estado: 'anulado', updatedAt: new Date() } });
      return buscarCheque(db, id);
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;
