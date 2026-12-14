// ---------------------------------------------------------------------------
// Compras — registro interno de compras a proveedores (SIN facturación
// electrónica AFIP, misma salvedad que Ventas). Es el espejo de Ventas:
// donde una venta descuenta stock y registra cobros, una compra lo
// ingresa y registra pagos.
//
// Campos de Dux relevados: "¿Cómo registrar una nueva compra?"
// (ayuda.duxsoftware.com.ar/es/articles/7861161 — dio 403 al intentar
// relevarlo directo) y, con más suerte, "¿Cómo utilizar las órdenes de
// compra?" (.../7883792) y "¿Cómo generar un pago a proveedor?"
// (.../7880364), que sí se pudieron consultar. El formulario real de una
// Orden de Compra en Dux tiene: Proveedor, Fecha, Sucursal, Depósito (para
// el ingreso posterior de mercadería), Personal, Moneda, Condición de
// pago, Lugar y condiciones de entrega, Fecha de entrega estimada, Fecha
// de vencimiento, Observaciones, Cotización, e ítems (código/SKU/nombre,
// cantidad, precio unitario). Las órdenes pueden facturarse (compra
// definitiva) y/o recepcionarse (genera ingreso de stock) por separado, y
// solo se pueden modificar/anular si no pasó ninguna de las dos cosas. El
// pago a proveedor (Dux) tiene: Proveedor, Fecha, Concepto, facturas
// pendientes del proveedor con saldo (elegís monto parcial o total por
// una), retenciones, y forma de pago (caja, tipo de valor, moneda, monto).
//
// DECISIONES DE ALCANCE v1 (a propósito afuera, ver roadmap — mismo
// criterio que Ventas):
//   - Sin AFIP ni numeración fiscal — comprobante interno únicamente.
//   - Sin el paso previo de "Orden de compra" separada de la compra
//     definitiva (Dux los separa: orden → factura/recepción). Acá una
//     compra es un único documento, igual que Ventas simplificó el
//     presupuesto/pedido de Dux — más adelante se puede sumar el estado
//     "orden" si hace falta.
//   - Sin retenciones.
//   - Pagos simplificados: se registran contra la compra con su saldo
//     pendiente, pero NO se construye un mayor de cuenta corriente por
//     proveedor (mismo motivo que en Ventas — es parte de la etapa
//     grande de Facturación electrónica/cuenta corriente).
//   - "Recepción" (ingreso a stock) funciona igual que "entrega" en
//     Ventas: inmediata (se descuenta — perdón, se INGRESA el stock en
//     el momento de crear la compra) o pendiente (se recibe después,
//     `POST /:id/recibir`, una sola vez — no se puede recibir dos veces).
//   - Anular una compra con stock ya ingresado reingresa — es decir,
//     EGRESA el stock que había entrado (reversión automática, mismo
//     criterio que anular una venta).
//   - Sin devoluciones parciales a proveedor todavía.
//
// Colección nueva: compras : { numero (correlativo interno, NO fiscal),
//   proveedorId, proveedorNombre, fecha, moneda (ARS/USD),
//   cotizacionDolar, condicionPago, tipoRecepcion (inmediata/pendiente),
//   depositoId, estado (pendiente/recibida/anulada), items: [{
//   productoId, sku, nombre, cantidad, precioUnitario, subtotal }],
//   descuentoPorcentaje, descuentoMonto, subtotal, total, pagos: [{
//   tipoValor, monto, fecha, nota, usuarioNombre }], totalPagado,
//   saldoPendiente, observaciones, stockIngresado, stockIngresadoEn,
//   recibidaEn, anuladaEn, anuladaPor, anuladaMotivo, usuarioNombre,
//   orgId, createdAt, updatedAt }
//
// Módulo con clave propia ('compras'), datos separados por organización
// (mismo mecanismo orgId/resolverOrg/filtroOrg que el resto de la app).
//
// Integración (en server.js):
//   const comprasRouter = require('./compras');
//   app.use('/api/compras', comprasRouter);
// ---------------------------------------------------------------------------

const express = require('express');
const { MongoClient, ObjectId } = require('mongodb');
const { authUsuario, requiereModulo, resolverOrg, filtroOrg, filtroOrgClientes, cargarProveedorParaOperar, asegurarOrgPorDefecto } = require('./usuarios');
const { exportarXlsx } = require('./importExport');
// Impuestos (5/10/2026): percepciones, retenciones, crédito/débito y otros
// — ver impuestos.js. Lectura de facturas con IA — ver facturaIA.js.
const { normalizarImpuestosComprobante, calcularTotalConImpuestos, registrarRetencionesSufridas, tiposImpuestosHandler } = require('./impuestos');
const { registrarRutasFacturaIA } = require('./facturaIA');
// Tesorería (2/10/2026): un pago en efectivo/cuenta/tarjeta sale YA de
// una caja/banco real; un pago en cheque propio crea el cheque
// "emitido" (sin mover plata hasta que se confirme el pago, desde
// Tesorería). Se reusa esta función de tesoreria.js en vez de
// reimplementarla — ver la nota en tesoreria.js.
const { aplicarMovimientoCuenta } = require('./tesoreria');

const router = express.Router();
const DB_NAME = 'calculadora_m2';

// 4/10/2026, bug real reportado por Mato ("al cargar una orden o una
// compra no trae proveedor ni producto" — el dato estaba bien en la
// base, el fetch manual a mano andaba, pero las 5 llamadas en paralelo
// de cargarListasBase() a veces no): el `if (!mongoClient)` de acá
// abajo no alcanza para evitar la carrera cuando llegan varios
// requests al mismo tiempo contra un proceso recién arrancado. Como
// `new MongoClient(...)` se asignaba de forma SÍNCRONA antes del
// `await connect()`, un segundo request que entraba mientras el
// primero todavía estaba conectando veía `mongoClient` ya asignado
// (verdadero) y seguía de largo usándolo SIN esperar a que
// `connect()` hubiera terminado — con mala suerte, ese segundo (o
// tercer, cuarto...) request podía fallar o devolver vacío. El fix:
// en vez de guardar el cliente, se guarda la PROMESA de conexión —
// así cualquier request que llegue mientras se está conectando espera
// esa misma promesa en vez de asumir que ya está lista.
let mongoClientPromise = null;
async function getDb() {
  if (!mongoClientPromise) {
    mongoClientPromise = new MongoClient(process.env.MONGODB_URI).connect()
      .catch(e => { mongoClientPromise = null; throw e; });
  }
  const cliente = await mongoClientPromise;
  return cliente.db(DB_NAME);
}
async function conReintento(fn) {
  try {
    return await fn();
  } catch (e) { if (!require('./reintento').reintentable(e)) throw e;
        mongoClientPromise = null;
    return await fn();
  }
}

function toObjectId(id) { try { return new ObjectId(id); } catch (e) { return null; } }
// Operaciones que mueven plata o stock: todo o nada (ver transaccion.js).
async function enTransaccion(fn) { const db = await getDb(); return require('./transaccion').correr(db.client, db, fn); }
function err(status, message) { return Object.assign(new Error(message), { status }); }
function normalizarTexto(v) { return (v === undefined || v === null) ? '' : String(v).trim(); }

const TIPOS_RECEPCION_VALIDOS = ['inmediata', 'pendiente'];
const ESTADOS_VALIDOS = ['pendiente', 'recibida', 'anulada'];
const MONEDAS_VALIDAS = ['ARS', 'USD'];
const TIPOS_VALOR_VALIDOS = ['efectivo', 'cheque', 'cheque_tercero', 'cuenta', 'tarjeta'];

// Comprobante fiscal (4/10/2026, pedido de Mato: "hay que agregar
// comprobantes con numeracion y fiscal o no para luego poder sacar
// libro iva compra y venta") — numeración real del comprobante que
// emitió el proveedor (punto de venta + número, tal cual figura en el
// papel) más el IVA discriminado, para poder armar más adelante el
// Libro IVA Compras. `esFiscal` se calcula solo a partir del tipo (no
// es un campo que se tipee aparte) — Recibo/Ticket/Otro no cuentan
// para el Libro IVA, el resto sí.
const TIPOS_COMPROBANTE_VALIDOS = [
  'factura_a', 'factura_b', 'factura_c', 'factura_m',
  'nota_credito_a', 'nota_credito_b', 'nota_credito_c', 'nota_credito_m',
  'nota_debito_a', 'nota_debito_b', 'nota_debito_c', 'nota_debito_m',
  'recibo', 'ticket', 'otro'
];
const TIPOS_COMPROBANTE_FISCALES = new Set([
  'factura_a', 'factura_b', 'factura_c', 'factura_m',
  'nota_credito_a', 'nota_credito_b', 'nota_credito_c', 'nota_credito_m',
  'nota_debito_a', 'nota_debito_b', 'nota_debito_c', 'nota_debito_m'
]);
const TIPO_COMPROBANTE_LABEL = {
  factura_a: 'Factura A', factura_b: 'Factura B', factura_c: 'Factura C', factura_m: 'Factura M',
  nota_credito_a: 'Nota de Crédito A', nota_credito_b: 'Nota de Crédito B', nota_credito_c: 'Nota de Crédito C', nota_credito_m: 'Nota de Crédito M',
  nota_debito_a: 'Nota de Débito A', nota_debito_b: 'Nota de Débito B', nota_debito_c: 'Nota de Débito C', nota_debito_m: 'Nota de Débito M',
  recibo: 'Recibo', ticket: 'Ticket', otro: 'Otro (no fiscal)'
};
// Alícuotas de IVA vigentes en Argentina (0 = exento/no gravado, para
// que el ítem se cargue en importeExento en vez de importeNeto).
const ALICUOTAS_IVA_VALIDAS = [0, 2.5, 5, 10.5, 21, 27];

// Valida los datos del comprobante que NO dependen de los ítems (el
// IVA, en cambio, se calcula por artículo — ver calcularComprobanteDesdeItems
// más abajo, 4/10/2026: "el tema del iva debe ir por articulo no por
// factura", corrección de Mato). Compartido entre Compras y Gastos
// (misma estructura, duplicado a propósito: cada router maneja su
// propia colección y no hay un módulo común de "comprobantes" todavía).
function normalizarComprobante(body) {
  const tipoComprobante = normalizarTexto(body.tipoComprobante).toLowerCase();
  if (!TIPOS_COMPROBANTE_VALIDOS.includes(tipoComprobante)) throw err(400, `Tipo de comprobante inválido (opciones: ${TIPOS_COMPROBANTE_VALIDOS.join(', ')})`);
  const puntoVenta = normalizarTexto(body.puntoVenta);
  if (!puntoVenta) throw err(400, 'Falta el punto de venta del comprobante');
  const comprobanteNumero = normalizarTexto(body.comprobanteNumero);
  if (!comprobanteNumero) throw err(400, 'Falta el número del comprobante');
  const esFiscal = TIPOS_COMPROBANTE_FISCALES.has(tipoComprobante);
  return { tipoComprobante, puntoVenta, comprobanteNumero, esFiscal };
}

// Columnas del Excel de export (30/9/2026, pedido de Mato: "todas las
// bases tengo que tener la posibilidad de importar y exportar") — ver
// importExport.js. Solo EXPORT, mismo motivo que en Ventas: una compra se
// genera operativamente (recepción/pagos ligados a movimientos reales de
// stock), no se carga masiva desde Excel.
const COLUMNAS_COMPRAS_EXPORT = [
  { clave: 'numero', titulo: 'Nº interno' },
  { clave: 'fecha', titulo: 'Fecha', tipo: 'fecha' },
  { clave: 'proveedorNombre', titulo: 'Proveedor' },
  { clave: 'tipoComprobanteLabel', titulo: 'Tipo comprobante' },
  { clave: 'puntoVenta', titulo: 'Punto de venta' },
  { clave: 'comprobanteNumero', titulo: 'Número comprobante' },
  { clave: 'esFiscal', titulo: 'Fiscal' },
  { clave: 'condicionPago', titulo: 'Condición de pago' },
  { clave: 'tipoRecepcion', titulo: 'Tipo de recepción' },
  { clave: 'estado', titulo: 'Estado' },
  { clave: 'moneda', titulo: 'Moneda' },
  { clave: 'importeNeto', titulo: 'Importe neto', tipo: 'numero' },
  { clave: 'importeIva', titulo: 'Importe IVA', tipo: 'numero' },
  { clave: 'importeExento', titulo: 'Importe exento', tipo: 'numero' },
  { clave: 'importeTotalComprobante', titulo: 'Total comprobante', tipo: 'numero' },
  { clave: 'totalPercepciones', titulo: 'Percepciones', tipo: 'numero' },
  { clave: 'totalRetenciones', titulo: 'Retenciones (a favor)', tipo: 'numero' },
  { clave: 'impuestoCredito', titulo: 'Impuesto al crédito', tipo: 'numero' },
  { clave: 'impuestoDebito', titulo: 'Impuesto al débito', tipo: 'numero' },
  { clave: 'otrosImpuestos', titulo: 'Otros impuestos', tipo: 'numero' },
  { clave: 'subtotal', titulo: 'Subtotal', tipo: 'numero' },
  { clave: 'descuentoPorcentaje', titulo: 'Descuento %', tipo: 'numero' },
  { clave: 'descuentoMonto', titulo: 'Descuento $', tipo: 'numero' },
  { clave: 'total', titulo: 'Total', tipo: 'numero' },
  { clave: 'totalPagado', titulo: 'Pagado', tipo: 'numero' },
  { clave: 'saldoPendiente', titulo: 'Saldo', tipo: 'numero' },
  { clave: 'observaciones', titulo: 'Observaciones' }
];

// Viendo "todas las sucursales", resolverOrg deja como orgId la sucursal con la que se opera (para guardar). Pero al actuar sobre UNA compra
// (recibir, anular, pagar, imputar a obra...) hay que trabajar en la sucursal de esa compra, si no sale "Compra no encontrada".
async function orgDeLaCompra(req, res, next) {
  try {
    if (!req.vistaTodas || req.method === 'GET' || /\/pagos$/.test(req.path) || !req.params || !/^[0-9a-f]{24}$/i.test(String(req.params.id || ''))) return next();
    const c = await (await getDb()).collection('compras').findOne({ _id: toObjectId(req.params.id) }, { projection: { orgId: 1 } });
    if (c && c.orgId) req.orgId = c.orgId;
    next();
  } catch (e) { next(e); }
}
const authAdmin = [authUsuario, resolverOrg, requiereModulo('compras'), orgDeLaCompra];

function normalizarCantidadPositiva(v, etiqueta) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw err(400, `${etiqueta} tiene que ser un número mayor a 0`);
  return n;
}
function normalizarMontoNoNegativo(v, etiqueta) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw err(400, `${etiqueta} tiene que ser un número mayor o igual a 0`);
  return n;
}

// -----------------------------------------------------------------------
// Listas livianas para armar el formulario — proveedores y productos
// activos de la organización, y depósitos (mismos que administra Stock,
// expuestos acá bajo el gate de Compras para no exigir también el módulo
// 'proveedores' o 'stock' a quien solo carga compras).
// -----------------------------------------------------------------------

router.get('/tipos-impuestos', authAdmin, tiposImpuestosHandler);
registrarRutasFacturaIA(router, { modo: 'compras', authAdmin, getDb, conReintento, filtroOrg });

router.get('/proveedores', authAdmin, async (req, res) => {
  try {
    const match = Object.assign({ activo: { $ne: false } }, filtroOrgClientes(req));
    const lista = await conReintento(async () => {
      const db = await getDb();
      return db.collection('proveedores')
        .find(match, { projection: { razonSocial: 1, nombreFantasia: 1, condicionPago: 1, diasPago: 1 } })
        .sort({ razonSocial: 1 }).toArray();
    });
    res.json(lista);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Búsqueda de productos en el servidor (4/10/2026): con +25.000 productos
// bajar el catálogo entero tardaba ~7 segundos en cada carga. Ahora el
// buscador pide solo lo que se está tipeando: ?q=texto (cada palabra
// tiene que aparecer en el SKU o en el nombre, en cualquier orden), o
// ?ids=a,b,c para traer productos puntuales (ej. los de una orden).
function escaparRegex(t) { return String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
router.get('/productos', authAdmin, async (req, res) => {
  try {
    const match = Object.assign({ activo: { $ne: false } }, filtroOrg(req));
    const limite = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
    if (req.query.ids) {
      const ids = String(req.query.ids).split(',').map(toObjectId).filter(Boolean).slice(0, 200);
      match._id = { $in: ids };
    } else {
      const palabras = String(req.query.q || '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
      if (palabras.length) {
        match.$and = palabras.map(p => {
          const re = new RegExp(escaparRegex(p), 'i');
          return { $or: [{ sku: re }, { nombre: re }, { codigosAlternativos: re }] };
        });
      }
    }
    const lista = await conReintento(async () => {
      const db = await getDb();
      const prods = await db.collection('productos_catalogo')
        .find(match, { projection: { sku: 1, nombre: 1, costo: 1, moneda: 1, unidad: 1, unidadesPorBulto: 1, proveedorId: 1 } })
        .sort({ nombre: 1 }).limit(limite).toArray();
      // ?insumos=1 (comprobante de compra): suma la materia prima de Producción para poder comprarla como ítem.
      if (req.query.insumos && !req.query.ids) {
        const palabras = String(req.query.q || '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
        // Insumos compartidos entre sucursales (10/12/2026, pedido de Mato): se busca en la base de todas.
        const mi = { activo: { $ne: false }, unidad: { $ne: 'jornal' } };
        if (palabras.length) mi.$and = palabras.map(p => ({ nombre: new RegExp(escaparRegex(p), 'i') }));
        const orgProd = await asegurarOrgPorDefecto(db);
        try { await require('./costos').unificarInsumosEntreSucursales(db, orgProd); } catch (e) { console.error('unificarInsumosEntreSucursales:', e.message); }
        const insTodos = await db.collection('costos_insumos').find(mi).sort({ nombre: 1 }).limit(60).toArray();
        // Si el mismo insumo quedó repetido en varias sucursales, se ofrece uno solo (el de Producción, que es el que usan las recetas).
        insTodos.sort((a, b) => (String(b.orgId) === String(orgProd)) - (String(a.orgId) === String(orgProd)));
        const vistos = new Set();
        const ins = insTodos.filter(i => { const k = String(i.nombre || '').toLowerCase().trim(); if (vistos.has(k)) return false; vistos.add(k); return true; })
          .sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es')).slice(0, 15);
        const comoItems = ins.map(i => ({ _id: i._id, esInsumo: true, sku: 'INSUMO', nombre: i.nombre, costo: i.costoActual || 0, moneda: 'ARS', unidad: i.unidad }));
        return comoItems.concat(prods);
      }
      return prods;
    });
    res.json(lista);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/cotizacion-dolar', authAdmin, async (req, res) => {
  try {
    const valor = await conReintento(async () => {
      const db = await getDb();
      return obtenerCotizacionOrg(db, req);
    });
    res.json({ valor });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/depositos', authAdmin, async (req, res) => {
  try {
    const match = Object.assign({ activo: { $ne: false } }, filtroOrg(req));
    const lista = await conReintento(async () => {
      const db = await getDb();
      return db.collection('depositos').find(match).sort({ nombre: 1 }).toArray();
    });
    res.json(lista);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Helpers de stock — mismo mecanismo que stock.js/ventas.js (movimiento +
// $inc sobre stock_actual). Cada router maneja su propia conexión a
// Mongo, así que se replica acá la lógica mínima sobre las mismas
// colecciones (`stock_movimientos`, `stock_actual`).
// -----------------------------------------------------------------------

async function aplicarMovimientoStock(db, req, { productoId, depositoId, tipo, cantidad, motivo, observaciones, compraId, ordenId, usuarioNombre, fecha }) {
  const movimiento = {
    productoId, depositoId, tipo, cantidad, motivo,
    sucursal: '', codigoExterno: '', observaciones: observaciones || '',
    compraId: compraId || null, ordenId: ordenId || null, usuarioNombre, fecha: fecha || new Date(), orgId: req.orgId, createdAt: new Date()
  };
  await db.collection('stock_movimientos').insertOne(movimiento);
  const delta = tipo === 'ingreso' ? cantidad : -cantidad;
  await db.collection('stock_actual').findOneAndUpdate(
    Object.assign({ productoId, depositoId }, filtroOrg(req)),
    {
      $inc: { cantidad: delta },
      $set: { actualizadoEn: new Date() },
      $setOnInsert: Object.assign({ productoId, depositoId }, filtroOrg(req))
    },
    { upsert: true }
  );
}

// Materia prima comprada (ítem con insumoId): suma al stock del insumo, deja el movimiento ligado a la compra y
// actualiza el costo del insumo con lo pagado (neto de descuento, en pesos). Al anular se revierte (signo -1).
async function moverInsumoDeCompra(db, req, compra, item, cantidad, signo) {
  signo = signo || 1;
  const insumo = await db.collection('costos_insumos').findOne({ _id: item.insumoId });
  if (!insumo) return;
  const precioNeto = (item.precioUnitario || 0) * (1 - (Number(item.descuentoPorcentaje) || 0) / 100);
  const costoPesos = Math.round(precioNeto * (compra.moneda === 'USD' ? (compra.cotizacionDolar || 0) : 1) * 10000) / 10000;
  const fecha = compra.fecha ? new Date(compra.fecha) : new Date();
  const mes = new Date(fecha.getTime() - 3 * 3600e3).toISOString().slice(0, 7);
  await db.collection('costos_insumos_movimientos').insertOne({
    insumoId: insumo._id, tipo: signo > 0 ? 'compra' : 'anulacion', cantidad: signo * cantidad, fecha, mes,
    costoUnitario: costoPesos || insumo.costoActual || 0, proveedor: compra.proveedorNombre || '',
    nota: `${signo > 0 ? 'Compra' : 'Anulación de compra'} ${compra.numero ? '#' + compra.numero : ''}`.trim(),
    compraId: compra._id, usuario: compra.usuarioNombre || '', orgId: insumo.orgId || req.orgId, createdAt: new Date()
  });
  const upd = { $inc: { stockActual: signo * cantidad }, $set: { updatedAt: new Date() } };
  if (signo > 0 && costoPesos > 0 && costoPesos !== insumo.costoActual) {
    upd.$set.costoActual = costoPesos;
    upd.$push = { historial: { costo: costoPesos, fecha: new Date(), nota: `Compra ${compra.numero ? '#' + compra.numero : ''} a ${compra.proveedorNombre || 'proveedor'}`.trim(), usuario: compra.usuarioNombre || '' } };
  }
  await db.collection('costos_insumos').updateOne({ _id: insumo._id }, upd);
}

// Ingresa a stock cada ítem de la compra (sin validación de stock
// negativo — un ingreso nunca deja el stock en negativo). Los ítems sin
// `productoId` (cargados a mano, sin vínculo al catálogo) no generan
// movimiento.
async function ingresarStockDeCompra(db, req, compra, depositoId) {
  const deposito = await db.collection('depositos').findOne(Object.assign({ _id: depositoId }, filtroOrg(req)));
  if (!deposito) throw err(404, 'Depósito no encontrado');
  for (const item of compra.items) {
    // `cantidadYaRecibida` (si está presente) es lo que de este ítem ya
    // había entrado a stock antes, por una recepción directa contra la
    // orden de compra (ver POST /ordenes/:id/recibir) — eso no se
    // vuelve a ingresar. `cantidadIngresoStock` queda registrado en el
    // ítem para que una anulación posterior revierta exactamente esto
    // (ver egresarStockDeCompra), no el total facturado.
    const aIngresar = Math.round((item.cantidad - (item.cantidadYaRecibida || 0)) * 1000) / 1000;
    item.cantidadIngresoStock = aIngresar;
    if (item.insumoId && aIngresar > 0) { await moverInsumoDeCompra(db, req, compra, item, aIngresar); continue; }
    if (!item.productoId || aIngresar <= 0) continue;
    await aplicarMovimientoStock(db, req, {
      productoId: item.productoId, depositoId, tipo: 'ingreso', cantidad: aIngresar,
      motivo: 'Compra', observaciones: `Compra ${compra.numero ? '#' + compra.numero : ''}`.trim(),
      compraId: compra._id, usuarioNombre: compra.usuarioNombre, fecha: compra.fecha
    });
  }
  await db.collection('compras').updateOne({ _id: compra._id }, { $set: { items: compra.items } });
}

// Reversa el stock de una compra ya recibida (usado al anular) — un
// egreso por cada ítem, con la misma validación de stock negativo que
// cualquier egreso (si ya se vendió parte de lo que entró, no se puede
// sacar de nuevo sin dejarlo en negativo, salvo `aceptaStockNegativo`).
async function egresarStockDeCompra(db, req, compra) {
  if (!compra.depositoId) return;
  const deposito = await db.collection('depositos').findOne(Object.assign({ _id: compra.depositoId }, filtroOrg(req)));
  // `cantidadIngresoStock` (si está presente) es lo que ESTA compra
  // realmente empujó a stock — puede ser menos que `cantidad` cuando la
  // compra viene de convertir una orden que ya tenía parte recibida de
  // antes (ver POST /ordenes/:id/convertir). Si no está, es una compra
  // "normal" (no por orden) y se ingresó el total, como siempre.
  for (const item of compra.items) {
    if (!item.insumoId) continue;
    const aRev = item.cantidadIngresoStock != null ? item.cantidadIngresoStock : item.cantidad;
    if (aRev > 0) await moverInsumoDeCompra(db, req, compra, item, aRev, -1); // puede dejar el stock del insumo en negativo: se avisa en rojo
  }
  for (const item of compra.items) {
    if (!item.productoId) continue;
    const aRevertir = item.cantidadIngresoStock != null ? item.cantidadIngresoStock : item.cantidad;
    if (aRevertir <= 0) continue;
    const producto = await db.collection('productos_catalogo').findOne(Object.assign({ _id: item.productoId }, filtroOrg(req)));
    if (!producto) continue;
    if (!producto.aceptaStockNegativo) {
      const actual = await db.collection('stock_actual').findOne(Object.assign({ productoId: item.productoId, depositoId: compra.depositoId }, filtroOrg(req)));
      const cantidadActual = actual ? actual.cantidad : 0;
      if (aRevertir > cantidadActual) {
        throw err(400, `No se puede anular: ya no hay suficiente stock de "${item.nombre}" en ${deposito ? deposito.nombre : 'el depósito'} para revertir el ingreso (disponible: ${cantidadActual}, probablemente ya se vendió). Corregilo con un movimiento de ajuste a mano en Stock.`);
      }
    }
  }
  for (const item of compra.items) {
    if (!item.productoId) continue;
    const aRevertir = item.cantidadIngresoStock != null ? item.cantidadIngresoStock : item.cantidad;
    if (aRevertir <= 0) continue;
    await aplicarMovimientoStock(db, req, {
      productoId: item.productoId, depositoId: compra.depositoId, tipo: 'egreso', cantidad: aRevertir,
      motivo: 'Anulación de compra', observaciones: `Anulación de compra ${compra.numero ? '#' + compra.numero : ''}`.trim(),
      compraId: compra._id, usuarioNombre: compra.usuarioNombre, fecha: new Date()
    });
  }
}

// -----------------------------------------------------------------------
// Numeración interna — correlativo simple por organización, NO fiscal,
// en su propio contador (no se mezcla con el de Ventas).
// -----------------------------------------------------------------------

// Cotización del dólar de la organización (la misma que usa Productos
// para las listas de precio — colección config_general). null si no hay.
async function obtenerCotizacionOrg(db, req) {
  const doc = await db.collection('config_general').findOne({ orgId: req.orgId, clave: 'cotizacionDolar' });
  return doc && doc.valor > 0 ? Number(doc.valor) : null;
}

// Cotización a usar en un documento: la que se cargó a mano o, si no,
// la vigente de la organización. En USD, si `requerida` y no hay
// ninguna, se rechaza (sin cotización no se puede pasar a pesos para
// el Libro IVA ni comparar contra costos en pesos).
async function resolverCotizacion(db, req, moneda, cotizacionCargada, requerida) {
  if (moneda !== 'USD') return cotizacionCargada || null;
  if (cotizacionCargada > 0) return cotizacionCargada;
  const org = await obtenerCotizacionOrg(db, req);
  if (org) return org;
  if (requerida) throw err(400, 'Un documento en dólares necesita la cotización del dólar: cargala en el formulario o configurala en Productos.');
  return null;
}

// Actualiza el costo del producto con lo que se pagó (pedido de Mato:
// "que la compra actualice el costo del producto") respetando monedas
// (4/10/2026: "que pase a dolares"): una compra en USD deja el costo
// en USD y pasa el producto a moneda USD. Una compra en ARS de un
// producto en USD se convierte a USD con la cotización del documento
// (si no hay, no se toca el costo).
async function actualizarCostoProductoDesdeCompra(db, req, item, moneda, cotizacion) {
  if (!item.productoId) return;
  const producto = await db.collection('productos_catalogo').findOne(Object.assign({ _id: item.productoId }, filtroOrg(req)));
  if (!producto) return;
  const set = { updatedAt: new Date() };
  // el costo real es el precio con el descuento del artículo aplicado
  const precioNeto = Math.round(item.precioUnitario * (1 - (Number(item.descuentoPorcentaje) || 0) / 100) * 10000) / 10000;
  if (moneda === 'USD') {
    set.costo = precioNeto;
    set.moneda = 'USD';
  } else if ((producto.moneda || 'ARS') === 'USD') {
    if (!(cotizacion > 0)) return;
    set.costo = Math.round((precioNeto / cotizacion) * 100) / 100;
  } else {
    set.costo = precioNeto;
  }
  await db.collection('productos_catalogo').updateOne({ _id: producto._id }, { $set: set });
}

async function proximoNumero(db, orgId) {
  const r = await db.collection('compras_contadores').findOneAndUpdate(
    { orgId },
    { $inc: { ultimo: 1 } },
    { upsert: true, returnDocument: 'after' }
  );
  const doc = r && r.value !== undefined ? r.value : r;
  return doc ? doc.ultimo : 1;
}

// Valida y normaliza los ítems de una compra contra el catálogo de
// Productos — el precio unitario se autocompleta con `producto.costo`
// (es lo que se está pagando, no el precio de venta) pero se puede pisar.
async function normalizarItems(db, req, itemsRaw) {
  if (!Array.isArray(itemsRaw) || !itemsRaw.length) throw err(400, 'La compra necesita al menos un ítem');
  const items = [];
  let subtotal = 0;
  for (const it of itemsRaw) {
    const productoId = it.productoId ? toObjectId(it.productoId) : null;
    const insumoId = it.insumoId ? toObjectId(it.insumoId) : null;
    let nombre = normalizarTexto(it.nombre);
    let sku = normalizarTexto(it.sku) || null;
    let precioBase = it.precioUnitario;
    if (insumoId) {
      // Insumos compartidos entre sucursales: vale cualquier insumo de la base, sea de la sucursal que sea.
      const insumo = await db.collection('costos_insumos').findOne({ _id: insumoId });
      if (!insumo) throw err(400, 'Uno de los insumos de la compra ya no existe en la base de insumos');
      nombre = insumo.nombre; sku = null;
      if (precioBase === undefined || precioBase === null || precioBase === '') precioBase = insumo.costoActual;
    } else if (productoId) {
      const producto = await db.collection('productos_catalogo').findOne(Object.assign({ _id: productoId }, filtroOrg(req)));
      if (!producto) throw err(400, 'Uno de los productos de la compra no existe (o no pertenece a esta organización)');
      nombre = producto.nombre;
      sku = producto.sku || null;
      if (precioBase === undefined || precioBase === null || precioBase === '') precioBase = producto.costo;
    }
    if (!nombre) throw err(400, 'Falta el nombre de un ítem de la compra');
    const cantidad = normalizarCantidadPositiva(it.cantidad, `La cantidad de "${nombre}"`);
    const precioUnitario = normalizarMontoNoNegativo(precioBase, `El precio unitario de "${nombre}"`);
    // IVA por artículo (4/10/2026, corrección de Mato: "el tema del iva
    // debe ir por articulo no por factura" — cada ítem puede tener su
    // propia alícuota, no una sola para todo el comprobante).
    const alicuotaIva = Number(it.alicuotaIva);
    if (!ALICUOTAS_IVA_VALIDAS.includes(alicuotaIva)) throw err(400, `Alícuota de IVA inválida para "${nombre}" (opciones: ${ALICUOTAS_IVA_VALIDAS.join(', ')})`);
    // Descuento por artículo (14/10/2026, pedido de Mato): % sobre el precio de lista de esa línea; el IVA se calcula sobre el neto ya descontado.
    const descuentoPorcentaje = it.descuentoPorcentaje ? Number(it.descuentoPorcentaje) : 0;
    if (!Number.isFinite(descuentoPorcentaje) || descuentoPorcentaje < 0 || descuentoPorcentaje > 100) throw err(400, `El descuento (%) de "${nombre}" tiene que estar entre 0 y 100`);
    const itemSubtotal = Math.round(cantidad * precioUnitario * (1 - descuentoPorcentaje / 100) * 100) / 100;
    const itemIva = Math.round(itemSubtotal * alicuotaIva) / 100;
    subtotal += itemSubtotal;
    items.push(Object.assign({ productoId, sku, nombre, cantidad, precioUnitario, descuentoPorcentaje, subtotal: itemSubtotal, alicuotaIva, importeIva: itemIva }, insumoId ? { insumoId } : {}));
  }
  return { items, subtotal };
}

// Arma el desglose fiscal del comprobante A PARTIR de los ítems (cada
// uno con su propia alícuota) — no es un dato que se tipee aparte a
// nivel comprobante. Los ítems con alícuota 0 se consideran exentos/no
// gravados; el resto suma a neto gravado + su IVA correspondiente.
function calcularComprobanteDesdeItems(items) {
  let importeNeto = 0, importeExento = 0, importeIva = 0;
  for (const it of items) {
    if (it.alicuotaIva === 0) importeExento += it.subtotal;
    else importeNeto += it.subtotal;
    importeIva += it.importeIva;
  }
  importeNeto = Math.round(importeNeto * 100) / 100;
  importeExento = Math.round(importeExento * 100) / 100;
  importeIva = Math.round(importeIva * 100) / 100;
  const importeTotalComprobante = Math.round((importeNeto + importeIva + importeExento) * 100) / 100;
  return { importeNeto, importeExento, importeIva, importeTotalComprobante };
}

function calcularTotal(subtotal, descuentoPorcentaje, descuentoMonto) {
  let total = subtotal;
  if (descuentoPorcentaje) total -= total * (descuentoPorcentaje / 100);
  if (descuentoMonto) total -= descuentoMonto;
  return Math.max(0, total);
}

// -----------------------------------------------------------------------
// Órdenes de compra (4/10/2026, pedido de Mato: "para cerrar el ciclo
// debemos armar ordenes de compra... es para cuando hago un pedido y
// aun no llega la factura. no mueve stock, ni saldos. es un comprobante
// de orden para mapear que es lo que falta ingresar") — es el pedido
// que se le hace a un proveedor ANTES de que llegue la factura real:
// no toca stock (sin recepción) ni Tesorería (sin pagos). Cuando llega
// la factura, se "convierte" (total o parcialmente — un pedido puede
// llegar en varias entregas/facturas) en una Compra de verdad, que ahí
// sí es la que mueve stock y saldos — ver POST /ordenes/:id/convertir.
//
// Colección nueva: ordenes_compra : { numero (correlativo propio, NO
//   fiscal, NO se mezcla con el de compras), proveedorId,
//   proveedorNombre, fecha, moneda, cotizacionDolar, condicionPago,
//   estado (pendiente/parcial/convertida/anulada), items: [{
//   productoId, sku, nombre, cantidad, precioUnitario (estimado),
//   subtotal, cantidadConvertida }], subtotal, observaciones,
//   anuladaEn, anuladaPor, anuladaMotivo, usuarioNombre, orgId,
//   createdAt, updatedAt } — y su propio contador,
//   ordenes_compra_contadores.
// -----------------------------------------------------------------------

const ESTADOS_ORDEN_VALIDOS = ['pendiente', 'parcial', 'convertida', 'anulada'];

async function proximoNumeroOrden(db, orgId) {
  const r = await db.collection('ordenes_compra_contadores').findOneAndUpdate(
    { orgId },
    { $inc: { ultimo: 1 } },
    { upsert: true, returnDocument: 'after' }
  );
  const doc = r && r.value !== undefined ? r.value : r;
  return doc ? doc.ultimo : 1;
}

// Ítems de una orden — a diferencia de normalizarItems (la compra real),
// acá NO hay IVA por artículo: es un pedido previo a la factura, el IVA
// discriminado recién se carga cuando se convierte (con los datos reales
// del comprobante que mandó el proveedor). El precio unitario es
// estimado (se autocompleta con el costo del producto, pero no es
// obligatorio que sea exacto).
async function normalizarItemsOrden(db, req, itemsRaw) {
  if (!Array.isArray(itemsRaw) || !itemsRaw.length) throw err(400, 'La orden de compra necesita al menos un ítem');
  const items = [];
  let subtotal = 0;
  for (const it of itemsRaw) {
    const productoId = it.productoId ? toObjectId(it.productoId) : null;
    let nombre = normalizarTexto(it.nombre);
    let sku = normalizarTexto(it.sku) || null;
    let precioBase = it.precioUnitario;
    if (productoId) {
      const producto = await db.collection('productos_catalogo').findOne(Object.assign({ _id: productoId }, filtroOrg(req)));
      if (!producto) throw err(400, 'Uno de los productos de la orden no existe (o no pertenece a esta organización)');
      nombre = producto.nombre;
      sku = producto.sku || null;
      if (precioBase === undefined || precioBase === null || precioBase === '') precioBase = producto.costo;
    }
    if (!nombre) throw err(400, 'Falta el nombre de un ítem de la orden');
    const cantidad = normalizarCantidadPositiva(it.cantidad, `La cantidad de "${nombre}"`);
    const precioUnitario = normalizarMontoNoNegativo(precioBase || 0, `El precio unitario estimado de "${nombre}"`);
    const itemSubtotal = Math.round(cantidad * precioUnitario * 100) / 100;
    subtotal += itemSubtotal;
    items.push({ productoId, sku, nombre, cantidad, precioUnitario, subtotal: itemSubtotal, cantidadConvertida: 0, cantidadRecibida: 0 });
  }
  return { items, subtotal: Math.round(subtotal * 100) / 100 };
}

// -----------------------------------------------------------------------
// Compras — CRUD + acciones
// -----------------------------------------------------------------------


// Proveedores COMPARTIDOS con esta sucursal (unificados entre sucursales): sus compras, pagos y saldos se ven completos, de todas las
// sucursales que lo usan, no solo las de la sucursal actual. Devuelve el filtro de organización: la sucursal propia + esos proveedores.
async function filtroOrgConCompartidos(db, req) {
  const base = filtroOrg(req);
  if (!req.orgId) return base;
  const ids = (await db.collection('proveedores').find({ orgIdsCompartidas: req.orgId }).project({ _id: 1 }).toArray()).map(p => p._id)
    .concat((await db.collection('proveedores').find({ orgId: req.orgId, 'orgIdsCompartidas.0': { $exists: true } }).project({ _id: 1 }).toArray()).map(p => p._id));
  return ids.length ? { $or: [base, { proveedorId: { $in: ids } }] } : base;
}

// Obras de la sucursal para imputarles facturas (solo lo mínimo para el selector).
router.get('/obras-lista', authAdmin, async (req, res) => {
  try {
    const lista = await conReintento(async () => {
      const db = await getDb();
      return db.collection('obras').find(Object.assign({ estado: { $ne: 'cancelada' } }, filtroOrg(req)),
        { projection: { numero: 1, estado: 1, 'cliente.nombre': 1, 'cliente.direccion': 1, precioVentaCliente: 1 } }).sort({ numero: -1 }).limit(500).toArray();
    });
    res.json(lista.map(o => ({ _id: o._id, numero: o.numero, estado: o.estado, cliente: (o.cliente && o.cliente.nombre) || '', direccion: (o.cliente && o.cliente.direccion) || '' })));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Datos de la obra a guardar dentro de la compra (id + número y cliente, para listar sin cruzar colecciones).
async function datosObraParaCompra(db, req, obraIdRaw) {
  if (!obraIdRaw) return { obraId: null, obraNumero: null, obraCliente: null };
  const oid = toObjectId(obraIdRaw);
  if (!oid) throw err(400, 'obraId inválido');
  const obra = await db.collection('obras').findOne(Object.assign({ _id: oid }, filtroOrg(req)), { projection: { numero: 1, 'cliente.nombre': 1 } });
  if (!obra) throw err(400, 'La obra no existe (o no pertenece a esta sucursal).');
  return { obraId: oid, obraNumero: obra.numero, obraCliente: (obra.cliente && obra.cliente.nombre) || '' };
}

// Imputar (o desimputar con obraId: null) una factura de compra a una obra.
router.post('/:id/obra', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const r = await conReintento(async () => {
      const db = await getDb();
      const c = await db.collection('compras').findOne(Object.assign({ _id: id }, filtroOrg(req)), { projection: { _id: 1, estado: 1 } });
      if (!c) throw err(404, 'Compra no encontrada');
      if (c.estado === 'anulada' && (req.body || {}).obraId) throw err(400, 'Una compra anulada no se puede imputar a una obra.');
      const datos = await datosObraParaCompra(db, req, (req.body || {}).obraId);
      await db.collection('compras').updateOne({ _id: id }, { $set: Object.assign({ updatedAt: new Date() }, datos) });
      return datos;
    });
    res.json({ ok: true, obraId: r.obraId, obraNumero: r.obraNumero, obraCliente: r.obraCliente });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/', authAdmin, async (req, res) => {
  try {
    const match = {};
    if (req.query.proveedorId) {
      const pid = toObjectId(req.query.proveedorId);
      if (!pid) throw err(400, 'proveedorId inválido');
      match.proveedorId = pid;
    }
    if (req.query.estado) {
      if (!ESTADOS_VALIDOS.includes(req.query.estado)) throw err(400, 'Estado inválido');
      match.estado = req.query.estado;
    }
    // Imputación a obras: ?obraId=<id> (las de esa obra), ?conObra=1 (solo imputadas), ?sinObra=1 (sin imputar)
    if (req.query.obraId) {
      const oid = toObjectId(req.query.obraId);
      if (!oid) throw err(400, 'obraId inválido');
      match.obraId = oid;
    } else if (req.query.conObra === '1') match.obraId = { $ne: null, $exists: true };
    else if (req.query.sinObra === '1') match.obraId = null;
    if (req.query.desde || req.query.hasta) {
      match.fecha = {};
      if (req.query.desde) match.fecha.$gte = new Date(req.query.desde);
      if (req.query.hasta) match.fecha.$lte = new Date(req.query.hasta + 'T23:59:59');
    }
    const limite = Math.min(Number(req.query.limite) || 200, 500);
    const lista = await conReintento(async () => {
      const db = await getDb();
      // ?sucursal=1: solo las compras de la sucursal (sin las de otras sucursales de un proveedor compartido) — lo usa el pago, que se hace en UNA sucursal.
      Object.assign(match, req.query.sucursal === '1' ? filtroOrg(req) : (req.query.todas === '1' && req.query.proveedorId ? {} : await filtroOrgConCompartidos(db, req))); // todas=1: todas las sucursales de ese proveedor (base única)
      // limpieza única por proceso: las facturas anuladas antes de este arreglo seguían imputadas a su obra
      if (!global.__comprasAnuladasDesimputadas) {
        global.__comprasAnuladasDesimputadas = true;
        await db.collection('compras').updateMany({ estado: 'anulada', obraId: { $ne: null, $exists: true } }, [{ $set: { obraAnteriorNumero: '$obraNumero', obraId: null, obraNumero: null, obraCliente: null } }]);
      }
      return db.collection('compras').find(match).sort({ fecha: -1, numero: -1 }).limit(limite).toArray();
    });
    res.json(lista);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Export en Excel (.xlsx) — mismos filtros que GET /, hasta 2000 filas
// (una fila por compra, no por ítem — ver comentario de COLUMNAS_COMPRAS_EXPORT).
router.get('/export', authAdmin, async (req, res) => {
  try {
    const match = {};
    if (req.query.proveedorId) {
      const pid = toObjectId(req.query.proveedorId);
      if (pid) match.proveedorId = pid;
    }
    if (req.query.estado && ESTADOS_VALIDOS.includes(req.query.estado)) match.estado = req.query.estado;
    if (req.query.desde || req.query.hasta) {
      match.fecha = {};
      if (req.query.desde) match.fecha.$gte = new Date(req.query.desde);
      if (req.query.hasta) match.fecha.$lte = new Date(req.query.hasta + 'T23:59:59');
    }
    const lista = await conReintento(async () => {
      const db = await getDb();
      Object.assign(match, await filtroOrgConCompartidos(db, req));
      return db.collection('compras').find(match).sort({ fecha: -1, numero: -1 }).limit(2000).toArray();
    });
    const listaExport = lista.map(c => Object.assign({}, c, {
      tipoComprobanteLabel: c.tipoComprobante ? (TIPO_COMPROBANTE_LABEL[c.tipoComprobante] || c.tipoComprobante) : '',
      esFiscal: c.tipoComprobante ? (c.esFiscal ? 'Sí' : 'No') : ''
    }));
    exportarXlsx(res, 'compras.xlsx', COLUMNAS_COMPRAS_EXPORT, listaExport);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Lista de pagos a proveedores (4/10/2026) — pestaña "Pagos" en
// Compras: junta tanto los pagos a cuenta como los que se registran
// desde el detalle de una compra puntual (ambos caen en esta misma
// colección, ver aplicarPagoProveedor).
router.get('/pagos', authAdmin, async (req, res) => {
  try {
    const match = {};
    if (req.query.proveedorId) {
      const pid = toObjectId(req.query.proveedorId);
      if (!pid) throw err(400, 'proveedorId inválido');
      match.proveedorId = pid;
    }
    if (req.query.desde || req.query.hasta) {
      match.fecha = {};
      if (req.query.desde) match.fecha.$gte = new Date(req.query.desde);
      if (req.query.hasta) match.fecha.$lte = new Date(req.query.hasta + 'T23:59:59');
    }
    const limite = Math.min(Number(req.query.limite) || 200, 500);
    const lista = await conReintento(async () => {
      const db = await getDb();
      Object.assign(match, await filtroOrgConCompartidos(db, req));
      return db.collection('compras_pagos').find(match).sort({ fecha: -1, createdAt: -1 }).limit(limite).toArray();
    });
    res.json(lista);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Cheques de terceros en cartera (para pagarle a un proveedor endosándolos) de esta sucursal.
router.get('/cheques-tercero', authAdmin, async (req, res) => {
  try {
    const lista = await conReintento(async () => (await getDb()).collection('cheques')
      .find({ tipo: 'tercero', estado: 'en_cartera' }).sort({ fechaVencimiento: 1 }).limit(500).toArray());
    res.json(lista.map(c => ({ _id: c._id, numero: c.numero, banco: c.banco, librador: c.librador, clienteNombre: c.clienteNombre, monto: c.monto, moneda: c.moneda || 'ARS', fechaVencimiento: c.fechaVencimiento })));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Saldo total adeudado por proveedor (4/10/2026, pedido de Mato) — suma
// el saldoPendiente de todas las compras y gastos activos (9/10/2026: los gastos también, y se descuentan los pagos a cuenta del historial de Dux) (no anuladas) de cada
// proveedor, para la pestaña "Pagos".
router.get('/saldos-proveedores', authAdmin, async (req, res) => {
  try {
    const match = { estado: { $ne: 'anulada' }, saldoPendiente: { $gt: 0 } };
    const { lista, aCuenta } = await conReintento(async () => {
      const db = await getDb();
      const fo = await filtroOrgConCompartidos(db, req);
      Object.assign(match, fo);
      const lista = await db.collection('compras').aggregate([
        { $match: match },
        { $group: { _id: '$proveedorId', proveedorNombre: { $first: '$proveedorNombre' }, saldoPendiente: { $sum: '$saldoPendiente' }, cantidadCompras: { $sum: 1 } } },
        { $sort: { saldoPendiente: -1 } }
      ]).toArray();
      // Gastos con saldo (Dux los pagaba contra el mismo proveedor): se suman al saldo con el proveedor.
      const gastos = await db.collection('gastos').aggregate([
        { $match: match },
        { $group: { _id: '$proveedorId', proveedorNombre: { $first: '$proveedorNombre' }, saldoPendiente: { $sum: '$saldoPendiente' }, cantidadCompras: { $sum: 1 } } }
      ]).toArray();
      gastos.forEach(g => lista.push(g));
      // Pagos a cuenta del historial de Dux que todavía no se imputaron a una factura (se descuentan del saldo).
      const aCuenta = await db.collection('compras_pagos').aggregate([
        { $match: Object.assign({ montoSinAplicar: { $gt: 0 }, anulado: { $ne: true } }, fo) },
        { $group: { _id: '$proveedorId', proveedorNombre: { $first: '$proveedorNombre' }, aCuenta: { $sum: '$montoSinAplicar' } } }
      ]).toArray();
      // Ajustes manuales de saldo: el neto por proveedor suma a lo que debemos (si es +) o cuenta como pago a cuenta (si es −).
      const ajustes = await db.collection('proveedores_ajustes').aggregate([
        { $match: fo },
        { $group: { _id: '$proveedorId', proveedorNombre: { $first: '$proveedorNombre' }, neto: { $sum: { $cond: [{ $eq: ['$tipo', 'debito'] }, '$monto', { $multiply: ['$monto', -1] }] } } } }
      ]).toArray();
      ajustes.forEach(a => { if (a.neto > 0) lista.push({ _id: a._id, proveedorNombre: a.proveedorNombre, saldoPendiente: a.neto, cantidadCompras: 0 }); else if (a.neto < 0) aCuenta.push({ _id: a._id, proveedorNombre: a.proveedorNombre, aCuenta: -a.neto }); });
      return { lista, aCuenta };
    });
    const mapa = new Map();
    lista.forEach(x => {
      const k = String(x._id), e = mapa.get(k);
      if (e) { e.saldoPendiente += x.saldoPendiente; e.cantidadCompras += x.cantidadCompras; }
      else mapa.set(k, { proveedorId: x._id, proveedorNombre: x.proveedorNombre, saldoPendiente: x.saldoPendiente, cantidadCompras: x.cantidadCompras, aCuenta: 0 });
    });
    aCuenta.forEach(a => {
      const k = String(a._id);
      if (mapa.has(k)) mapa.get(k).aCuenta = (mapa.get(k).aCuenta || 0) + a.aCuenta;
      else mapa.set(k, { proveedorId: a._id, proveedorNombre: a.proveedorNombre, saldoPendiente: 0, cantidadCompras: 0, aCuenta: a.aCuenta });
    });
    const r2 = (n) => Math.round(n * 100) / 100;
    res.json([...mapa.values()].map(x => Object.assign(x, { saldoPendiente: r2(x.saldoPendiente), aCuenta: r2(x.aCuenta), neto: r2(x.saldoPendiente - x.aCuenta) }))
      .filter(x => x.saldoPendiente > 0 || x.aCuenta > 0.99).sort((a, b) => b.neto - a.neto));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Alta rápida de producto (4/10/2026, pedido de Mato: "la posibilidad de
// dar de alta la mercadería desde ahí") — pensada para cargar un
// producto al vuelo mientras se arma una orden de compra, sin tener que
// salir a Productos (que además exige su propio módulo). Crea un
// producto mínimo (sku + nombre, costo opcional); el resto de la ficha
// se completa después, en Productos, si hace falta. Mismo patrón que
// la alta rápida de "conceptos" en Gastos.
// -----------------------------------------------------------------------

router.post('/productos-rapido', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando antes de crear un producto.');
    const body = req.body || {};
    const sku = normalizarTexto(body.sku).toUpperCase();
    if (!sku) throw err(400, 'El SKU (código) es obligatorio');
    const nombre = normalizarTexto(body.nombre);
    if (!nombre) throw err(400, 'El nombre es obligatorio');
    const costo = (body.costo !== undefined && body.costo !== null && body.costo !== '') ? normalizarMontoNoNegativo(body.costo, 'El costo') : null;
    const unidad = normalizarTexto(body.unidad).toLowerCase() || 'unidad';

    const doc = await conReintento(async () => {
      const db = await getDb();
      const match = Object.assign({ sku, activo: { $ne: false } }, filtroOrg(req));
      const existente = await db.collection('productos_catalogo').findOne(match);
      if (existente) throw err(400, `Ya hay otro producto activo con el SKU "${sku}" (${existente.nombre}).`);
      const ahora = new Date();
      const nuevo = {
        sku, nombre, unidad, costo, precio: null, activo: true,
        tipoProducto: 'simple', disponiblePara: 'todos', moneda: 'ARS',
        stockeable: true, aceptaStockNegativo: false, trazable: false,
        orgId: req.orgId, createdAt: ahora, updatedAt: ahora
      };
      const r = await db.collection('productos_catalogo').insertOne(nuevo);
      return Object.assign({ _id: r.insertedId }, nuevo);
    });
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Órdenes de compra — CRUD + conversión a Compra real.
// -----------------------------------------------------------------------

// Pagos hechos sobre una orden de compra (27/11/2026, pedido de Mato: "en órdenes de compra quiero poder hacer un pago sobre la orden y que
// cuando entre la factura y se convierta en compra ese pago quede imputado a ese comprobante"). Son pagos a cuenta del proveedor (salen YA de
// la caja/banco) marcados con la orden (ordenId): mientras no hay factura quedan "sin aplicar" y, al convertir la orden en compra, se imputan
// solos a esa compra (ver aplicarPagosDeOrden). Se agregan a cada orden (sin guardarlos en ella) para que la pantalla los muestre.
async function adjuntarPagosOrdenes(db, ordenes) {
  if (!ordenes.length) return;
  const pagos = await db.collection('compras_pagos').find({ ordenId: { $in: ordenes.map(o => o._id) }, anulado: { $ne: true } }).sort({ fecha: 1, createdAt: 1 }).toArray();
  const r2 = n => Math.round(n * 100) / 100;
  for (const o of ordenes) {
    const mios = pagos.filter(p => String(p.ordenId) === String(o._id));
    o.pagos = mios.map(p => ({ _id: p._id, fecha: p.fecha, tipoValor: p.tipoValor, monto: p.monto, montoSinAplicar: p.montoSinAplicar || 0, nota: p.nota || '', moneda: p.moneda || o.moneda || 'ARS', aplicaciones: p.aplicaciones || [] }));
    o.totalPagado = r2(mios.reduce((a, p) => a + (p.monto || 0), 0));
    o.pagadoSinAplicar = r2(mios.reduce((a, p) => a + (p.montoSinAplicar || 0), 0));
  }
}

// Al convertir una orden: lo que se pagó sobre la orden y todavía no está aplicado se imputa a la compra nueva, hasta su saldo. Lo que sobre (o lo
// que esté en otra moneda que la compra) queda como pago a cuenta de la orden, para aplicarse en la próxima factura de la misma orden.
// Una factura cargada a mano puede asociarse a una o varias órdenes de compra, pero la información real es la de la factura: acá solo se
// descuenta de lo pendiente de las órdenes lo que coincide por producto (lo que sobra o no está en las órdenes se ignora). `cerrar` = ids de
// órdenes que el usuario da por cumplidas aunque no se haya facturado todo.
async function descontarEnOrdenes(db, ordenes, items, cerrar) {
  const restante = items.map(it => ({ clave: String(it.productoId || it.insumoId || ''), cant: Number(it.cantidad) || 0 })).filter(x => x.clave && x.cant > 0);
  for (const o of ordenes) {
    const nuevos = o.items.map(oi => {
      const clave = String(oi.productoId || '');
      if (!clave) return oi;
      const pendiente = Math.round(((oi.cantidad || 0) - (oi.cantidadConvertida || 0)) * 1000) / 1000;
      let aDescontar = 0;
      for (const r of restante) {
        if (r.clave !== clave || r.cant <= 0 || aDescontar >= pendiente) continue;
        const t = Math.min(r.cant, pendiente - aDescontar);
        r.cant = Math.round((r.cant - t) * 1000) / 1000; aDescontar += t;
      }
      return aDescontar > 0 ? Object.assign({}, oi, { cantidadConvertida: Math.round(((oi.cantidadConvertida || 0) + aDescontar) * 1000) / 1000 }) : oi;
    });
    const completa = nuevos.every(it => (it.cantidadConvertida || 0) >= it.cantidad - 0.0001);
    const algo = nuevos.some(it => (it.cantidadConvertida || 0) > 0);
    const estado = (completa || cerrar.has(String(o._id))) ? 'convertida' : (algo ? 'parcial' : 'pendiente');
    await db.collection('ordenes_compra').updateOne({ _id: o._id }, { $set: { items: nuevos, estado, updatedAt: new Date() } });
  }
}

async function aplicarPagosDeOrden(db, req, orden, compraId) {
  const pagos = await db.collection('compras_pagos').find({ ordenId: orden._id, anulado: { $ne: true }, montoSinAplicar: { $gt: 0.009 } }).sort({ fecha: 1, createdAt: 1 }).toArray();
  const imputados = [];
  for (const pc of pagos) {
    const compra = await db.collection('compras').findOne({ _id: compraId });
    const libreCompra = Math.round((compra.saldoPendiente || 0) * 100) / 100;
    if (!(libreCompra > 0.009)) break;
    if ((pc.moneda || orden.moneda || 'ARS') !== (compra.moneda || 'ARS')) continue;
    const monto = Math.min(Math.round(pc.montoSinAplicar * 100) / 100, libreCompra);
    if (!(monto > 0.009)) continue;
    await aplicarPagoPendiente(db, req, pc._id, [{ compraId, gastoId: null, monto }]);
    imputados.push({ pagoId: pc._id, monto });
  }
  return imputados;
}

router.get('/ordenes', authAdmin, async (req, res) => {
  try {
    const match = Object.assign({}, filtroOrg(req));
    if (req.query.proveedorId) {
      const pid = toObjectId(req.query.proveedorId);
      if (!pid) throw err(400, 'proveedorId inválido');
      match.proveedorId = pid;
    }
    if (req.query.estado) {
      if (!ESTADOS_ORDEN_VALIDOS.includes(req.query.estado)) throw err(400, 'Estado inválido');
      match.estado = req.query.estado;
    }
    if (req.query.desde || req.query.hasta) {
      match.fecha = {};
      if (req.query.desde) match.fecha.$gte = new Date(req.query.desde);
      if (req.query.hasta) match.fecha.$lte = new Date(req.query.hasta + 'T23:59:59');
    }
    const limite = Math.min(Number(req.query.limite) || 200, 500);
    const lista = await conReintento(async () => {
      const db = await getDb();
      const ordenes = await db.collection('ordenes_compra').find(match).sort({ fecha: -1, numero: -1 }).limit(limite).toArray();
      await adjuntarPagosOrdenes(db, ordenes);
      return ordenes;
    });
    res.json(lista);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/ordenes/:id', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const orden = await conReintento(async () => {
      const db = await getDb();
      const o = await db.collection('ordenes_compra').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (o) await adjuntarPagosOrdenes(db, [o]);
      return o;
    });
    if (!orden) throw err(404, 'Orden de compra no encontrada');
    res.json(orden);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/ordenes', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando antes de cargar una orden de compra.');
    const body = req.body || {};
    const proveedorId = toObjectId(body.proveedorId);
    if (!proveedorId) throw err(400, 'Elegí un proveedor');
    const moneda = normalizarTexto(body.moneda).toUpperCase() || 'ARS';
    if (!MONEDAS_VALIDAS.includes(moneda)) throw err(400, 'Moneda inválida (ARS o USD)');
    const condicionPago = normalizarTexto(body.condicionPago);
    const observaciones = normalizarTexto(body.observaciones);
    const fecha = fechaPago(body.fecha);
    let cotizacionDolar = body.cotizacionDolar ? normalizarMontoNoNegativo(body.cotizacionDolar, 'La cotización del dólar') : null;

    const resultado = await conReintento(async () => {
      const db = await getDb();
      const proveedor = await cargarProveedorParaOperar(db, req, proveedorId);
      if (!proveedor) throw err(400, 'El proveedor no existe (o no pertenece a esta organización)');
      cotizacionDolar = await resolverCotizacion(db, req, moneda, cotizacionDolar, false);
      const { items, subtotal } = await normalizarItemsOrden(db, req, body.items);
      const numero = await proximoNumeroOrden(db, req.orgId);
      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      const ahora = new Date();
      const orden = {
        numero,
        proveedorId,
        proveedorNombre: proveedor.razonSocial || proveedor.nombreFantasia || '',
        fecha,
        moneda,
        cotizacionDolar,
        condicionPago: condicionPago || proveedor.condicionPago || '',
        estado: 'pendiente',
        // Recepción física de la mercadería — independiente de
        // convertir la orden en compra (eso es cuando llega la
        // factura). 4/10/2026, pedido de Mato: "la orden de compra
        // ademas de poder convertirla en compra nos deberia de
        // permitir recibir la mercaderia, impactando en el stock".
        estadoRecepcion: 'pendiente',
        items,
        subtotal,
        observaciones,
        anuladaEn: null,
        anuladaPor: null,
        anuladaMotivo: null,
        usuarioNombre,
        orgId: req.orgId,
        createdAt: ahora,
        updatedAt: ahora
      };
      const r = await db.collection('ordenes_compra').insertOne(orden);
      orden._id = r.insertedId;
      return orden;
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Recibe mercadería contra una orden de compra ANTES de que llegue la
// factura — a diferencia de "convertir en compra" (que exige los datos
// del comprobante fiscal), esto solo ingresa stock, sin tocar saldos ni
// Tesorería. Se puede recibir de a partes (varias entregas) y después,
// cuando llegue la factura, "convertir" la orden la va a tomar en
// cuenta para no volver a sumar el mismo stock dos veces.
router.post('/ordenes/:id/recibir', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando.');
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const body = req.body || {};
    const depositoId = toObjectId(body.depositoId);
    if (!depositoId) throw err(400, 'Elegí a qué depósito le vas a ingresar el stock.');
    if (!Array.isArray(body.items) || !body.items.length) throw err(400, 'Elegí al menos un ítem para recibir');

    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const orden = await db.collection('ordenes_compra').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!orden) throw err(404, 'Orden de compra no encontrada');
      if (orden.estado === 'anulada') throw err(400, 'Esa orden está anulada, no se puede recibir mercadería.');

      const deposito = await db.collection('depositos').findOne(Object.assign({ _id: depositoId }, filtroOrg(req)));
      if (!deposito) throw err(404, 'Depósito no encontrado');

      const usados = new Set();
      const porIndice = new Map();
      for (const it of body.items) {
        const idx = Number(it.ordenItemIndex);
        if (!Number.isInteger(idx) || idx < 0 || idx >= orden.items.length) throw err(400, 'Ítem de la orden inválido');
        if (usados.has(idx)) throw err(400, 'No se puede recibir el mismo ítem de la orden dos veces en la misma recepción');
        usados.add(idx);
        const ordenItem = orden.items[idx];
        const cantidad = normalizarCantidadPositiva(it.cantidad, `La cantidad a recibir de "${ordenItem.nombre}"`);
        const pendienteRecibir = Math.round((ordenItem.cantidad - (ordenItem.cantidadRecibida || 0)) * 1000) / 1000;
        if (cantidad > pendienteRecibir + 0.0001) throw err(400, `No se puede recibir más de lo pendiente de "${ordenItem.nombre}" (pendiente de recibir: ${pendienteRecibir})`);
        porIndice.set(idx, cantidad);
      }
      if (!porIndice.size) throw err(400, 'Elegí al menos un ítem para recibir');

      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      const ahora = new Date();
      for (const [idx, cantidad] of porIndice) {
        const ordenItem = orden.items[idx];
        if (!ordenItem.productoId) continue; // ítems manuales sin vínculo al catálogo no mueven stock
        await aplicarMovimientoStock(db, req, {
          productoId: ordenItem.productoId, depositoId, tipo: 'ingreso', cantidad,
          motivo: 'Recepción de orden de compra', observaciones: `Orden de compra #${orden.numero}`.trim(),
          ordenId: orden._id, usuarioNombre, fecha: ahora
        });
      }

      const itemsActualizados = orden.items.map((oi, i) => {
        if (!porIndice.has(i)) return oi;
        const nuevaCantidadRecibida = Math.round(((oi.cantidadRecibida || 0) + porIndice.get(i)) * 1000) / 1000;
        return Object.assign({}, oi, { cantidadRecibida: nuevaCantidadRecibida });
      });
      const totalmenteRecibida = itemsActualizados.every(it => (it.cantidadRecibida || 0) >= it.cantidad - 0.0001);
      const algoRecibido = itemsActualizados.some(it => (it.cantidadRecibida || 0) > 0);
      const nuevoEstadoRecepcion = totalmenteRecibida ? 'recibida' : (algoRecibido ? 'parcial' : 'pendiente');

      await db.collection('ordenes_compra').updateOne({ _id: id }, { $set: {
        items: itemsActualizados, estadoRecepcion: nuevoEstadoRecepcion, updatedAt: new Date()
      } });
      return db.collection('ordenes_compra').findOne({ _id: id });
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Pago sobre una orden de compra (todavía sin factura): sale YA de la caja/banco (o emite el cheque), queda a cuenta del proveedor marcado con la
// orden y, cuando la orden se convierte en compra, se imputa solo a esa factura. Si se anula antes de convertir, se anula como cualquier pago a cuenta.
router.post('/ordenes/:id/pagos', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando.');
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const body = req.body || {};
    const monto = normalizarMontoNoNegativo(body.monto, 'El monto');
    if (monto <= 0) throw err(400, 'El monto del pago tiene que ser mayor a 0.');
    const nota = normalizarTexto(body.nota);
    const fecha = fechaPago(body.fecha);
    const datosPago = normalizarDatosPago(body, fecha);
    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const orden = await db.collection('ordenes_compra').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!orden) throw err(404, 'Orden de compra no encontrada');
      if (orden.estado === 'anulada') throw err(400, 'Esa orden está anulada, no se le pueden registrar pagos.');
      if (orden.estado === 'convertida') throw err(400, 'Esa orden ya se convirtió por completo en compra: el pago se registra sobre la compra.');
      await aplicarPagoProveedor(db, req, Object.assign({
        proveedorId: orden.proveedorId, proveedorNombre: orden.proveedorNombre, moneda: orden.moneda || 'ARS',
        montoTotal: monto, fecha, nota, aplicaciones: [],
        motivoMovimiento: `Pago orden de compra Nº ${orden.numero} — ${orden.proveedorNombre || ''}`.trim(),
        extra: { ordenId: orden._id, ordenNumero: orden.numero, moneda: orden.moneda || 'ARS' }
      }, datosPago));
      const o = await db.collection('ordenes_compra').findOne({ _id: id });
      await adjuntarPagosOrdenes(db, [o]);
      return o;
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/ordenes/:id/anular', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const motivo = normalizarTexto((req.body || {}).motivo);
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const orden = await db.collection('ordenes_compra').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!orden) throw err(404, 'Orden de compra no encontrada');
      if (orden.estado === 'anulada') throw err(400, 'Esa orden ya está anulada');
      if (orden.estado === 'convertida') throw err(400, 'Esa orden ya se convirtió por completo en una compra, no se puede anular');
      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      await db.collection('ordenes_compra').updateOne({ _id: id }, { $set: {
        estado: 'anulada', anuladaEn: new Date(), anuladaPor: usuarioNombre, anuladaMotivo: motivo, updatedAt: new Date()
      } });
      return db.collection('ordenes_compra').findOne({ _id: id });
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Convierte (total o parcialmente) una orden de compra en una Compra
// real — recién acá se cargan los datos del comprobante fiscal (tipo,
// punto de venta, número, IVA por artículo) porque recién acá existe la
// factura de verdad. Es la ÚNICA de las rutas de órdenes que mueve stock
// (si tipoRecepcion es inmediata) o deja saldo pendiente de pago — la
// orden en sí nunca toca ninguno de los dos.
async function convertirOrdenesEnCompra(req, ordenIds, body) {
  {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando.');
    if (!ordenIds.length) throw err(400, 'Elegí al menos una orden de compra');
    const tipoRecepcion = normalizarTexto(body.tipoRecepcion).toLowerCase();
    if (!TIPOS_RECEPCION_VALIDOS.includes(tipoRecepcion)) throw err(400, `Tipo de recepción inválido (opciones: ${TIPOS_RECEPCION_VALIDOS.join(', ')})`);
    const moneda = normalizarTexto(body.moneda).toUpperCase() || 'ARS';
    if (!MONEDAS_VALIDAS.includes(moneda)) throw err(400, 'Moneda inválida (ARS o USD)');
    const depositoId = body.depositoId ? toObjectId(body.depositoId) : null;
    if (tipoRecepcion === 'inmediata' && !depositoId) throw err(400, 'Elegí a qué depósito le vas a ingresar el stock.');
    const condicionPago = normalizarTexto(body.condicionPago);
    const descuentoPorcentaje = body.descuentoPorcentaje ? normalizarMontoNoNegativo(body.descuentoPorcentaje, 'El descuento (%)') : 0;
    const descuentoMonto = body.descuentoMonto ? normalizarMontoNoNegativo(body.descuentoMonto, 'El descuento ($)') : 0;
    const observaciones = normalizarTexto(body.observaciones);
    const fecha = fechaPago(body.fecha);
    let cotizacionDolar = body.cotizacionDolar ? normalizarMontoNoNegativo(body.cotizacionDolar, 'La cotización del dólar') : null;
    const comprobante = normalizarComprobante(body);
    const impuestosCbte = normalizarImpuestosComprobante(body);
    if (!Array.isArray(body.items) || !body.items.length) throw err(400, 'Elegí al menos un ítem de la orden para convertir');

    return await conReintento(() => enTransaccion(async (db) => {
      // Una o VARIAS órdenes del mismo proveedor se convierten en UNA sola compra (la factura del proveedor suele cubrir varias órdenes).
      const ordenes = [];
      for (const oid of ordenIds) {
        // Una factura puede venir de una orden hecha desde cualquier sucursal (11/12/2026, pedido de Mato): se busca la orden solo por id.
        const o = await db.collection('ordenes_compra').findOne({ _id: oid });
        if (!o) throw err(404, 'Orden de compra no encontrada');
        if (o.estado === 'anulada') throw err(400, `La orden #${o.numero} está anulada, no se puede convertir`);
        if (o.estado === 'convertida') throw err(400, `La orden #${o.numero} ya se convirtió por completo en una compra`);
        ordenes.push(o);
      }
      if (new Set(ordenes.map(o => String(o.proveedorId))).size > 1) throw err(400, 'Las órdenes tienen que ser del mismo proveedor para armar una sola factura.');
      const orden = ordenes[0];

      const proveedor = await db.collection('proveedores').findOne(Object.assign({ _id: orden.proveedorId }, filtroOrgClientes(req)));
      if (!proveedor) throw err(400, 'El proveedor de la orden no existe (o no pertenece a esta organización)');

      cotizacionDolar = await resolverCotizacion(db, req, moneda, cotizacionDolar, true);

      // Mismo chequeo de comprobante duplicado que en POST / de compras.
      const dupe = await db.collection('compras').findOne(Object.assign({
        proveedorId: orden.proveedorId, tipoComprobante: comprobante.tipoComprobante,
        puntoVenta: comprobante.puntoVenta, comprobanteNumero: comprobante.comprobanteNumero,
        estado: { $ne: 'anulada' }
      }, filtroOrg(req)));
      if (dupe) throw err(400, `Ya hay una compra cargada con ese comprobante (${TIPO_COMPROBANTE_LABEL[comprobante.tipoComprobante]} ${comprobante.puntoVenta}-${comprobante.comprobanteNumero}) para este proveedor — es la compra #${dupe.numero}.`);

      // Valida cada ítem a convertir contra lo que todavía está
      // pendiente en la orden (permite convertir de a partes).
      const usados = new Set();
      const itemsRaw = [];
      const refs = []; // por cada ítem de la compra: de qué orden e índice viene y cuánto se convierte
      for (const it of body.items) {
        const ordenDelItem = it.ordenId ? ordenes.find(o => String(o._id) === String(it.ordenId)) : (ordenes.length === 1 ? ordenes[0] : null);
        if (!ordenDelItem) throw err(400, 'Un ítem no pertenece a ninguna de las órdenes elegidas');
        const idx = Number(it.ordenItemIndex);
        if (!Number.isInteger(idx) || idx < 0 || idx >= ordenDelItem.items.length) throw err(400, 'Ítem de la orden inválido');
        const clave = String(ordenDelItem._id) + ':' + idx;
        if (usados.has(clave)) throw err(400, 'No se puede convertir el mismo ítem de la orden dos veces en la misma compra');
        usados.add(clave);
        const ordenItem = ordenDelItem.items[idx];
        const pendiente = Math.round((ordenItem.cantidad - (ordenItem.cantidadConvertida || 0)) * 1000) / 1000;
        const cantidad = normalizarCantidadPositiva(it.cantidad, `La cantidad a convertir de "${ordenItem.nombre}"`);
        if (cantidad > pendiente + 0.0001) throw err(400, `No se puede convertir más de lo pendiente de "${ordenItem.nombre}" (pendiente: ${pendiente})`);
        itemsRaw.push({
          productoId: ordenItem.productoId,
          sku: ordenItem.sku,
          nombre: ordenItem.nombre,
          cantidad,
          precioUnitario: (it.precioUnitario !== undefined && it.precioUnitario !== null && it.precioUnitario !== '') ? it.precioUnitario : ordenItem.precioUnitario,
          alicuotaIva: it.alicuotaIva,
          descuentoPorcentaje: it.descuentoPorcentaje
        });
        refs.push({ orden: ordenDelItem, idx, cantidad });
      }

      const { items, subtotal } = await normalizarItems(db, req, itemsRaw);
      // Cuánto de lo que se está convirtiendo ya había entrado a stock
      // por una recepción directa contra la orden (y todavía no se
      // había facturado) — eso NO se vuelve a ingresar acá (ver más
      // abajo, donde se calcula cantidadIngresoStock de cada ítem).
      items.forEach((item, i) => {
        const { orden: ordenDelItem, idx, cantidad: cantidadConv } = refs[i];
        const ordenItem = ordenDelItem.items[idx];
        const recibidoSinFacturar = Math.max(0, Math.round(((ordenItem.cantidadRecibida || 0) - (ordenItem.cantidadConvertida || 0)) * 1000) / 1000);
        item.cantidadYaRecibida = Math.min(recibidoSinFacturar, cantidadConv);
      });
      const fiscalItems = calcularComprobanteDesdeItems(items);
      // 5/10/2026: el total guardado incluye el IVA de los ítems (antes
      // quedaba sin IVA, distinto de lo que se ve en pantalla) y los
      // cargos de impuestos (percepciones, crédito/débito y otros). Las
      // retenciones se registran pero no tocan el total ni el saldo.
      const total = calcularTotalConImpuestos(subtotal, fiscalItems.importeIva, descuentoPorcentaje, descuentoMonto, impuestosCbte.cargosSobreTotal);
      const numero = await proximoNumero(db, req.orgId);
      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      const ahora = new Date();

      const compra = {
        numero,
        tipoComprobante: comprobante.tipoComprobante,
        puntoVenta: comprobante.puntoVenta,
        comprobanteNumero: comprobante.comprobanteNumero,
        esFiscal: comprobante.esFiscal,
        importeNeto: fiscalItems.importeNeto,
        importeIva: fiscalItems.importeIva,
        importeExento: fiscalItems.importeExento,
        importeTotalComprobante: fiscalItems.importeTotalComprobante,
        percepciones: impuestosCbte.percepciones,
        retenciones: impuestosCbte.retenciones,
        impuestoCredito: impuestosCbte.impuestoCredito,
        impuestoDebito: impuestosCbte.impuestoDebito,
        otrosImpuestos: impuestosCbte.otrosImpuestos,
        totalPercepciones: impuestosCbte.totalPercepciones,
        totalRetenciones: impuestosCbte.totalRetenciones,
        proveedorId: orden.proveedorId,
        proveedorNombre: proveedor.razonSocial || proveedor.nombreFantasia || '',
        fecha,
        moneda,
        cotizacionDolar,
        condicionPago: condicionPago || proveedor.condicionPago || '',
        tipoRecepcion,
        depositoId,
        estado: tipoRecepcion === 'inmediata' ? 'recibida' : 'pendiente',
        items,
        descuentoPorcentaje,
        descuentoMonto,
        subtotal,
        total,
        pagos: [],
        totalPagado: 0,
        saldoPendiente: total,
        observaciones,
        stockIngresado: false,
        stockIngresadoEn: null,
        recibidaEn: null,
        anuladaEn: null,
        anuladaPor: null,
        anuladaMotivo: null,
        ordenCompraId: orden._id,
        ordenCompraNumero: orden.numero,
        ordenesCompra: ordenes.map(o => ({ _id: o._id, numero: o.numero })),
        usuarioNombre,
        orgId: req.orgId,
        createdAt: ahora,
        updatedAt: ahora
      };

      const r = await db.collection('compras').insertOne(compra);
      compra._id = r.insertedId;
      await registrarRetencionesSufridas(db, req, { origen: 'compra', retenciones: impuestosCbte.retenciones, fecha, moneda,
        referencia: { compraId: compra._id, compraNumero: compra.numero, proveedorId: compra.proveedorId, proveedorNombre: compra.proveedorNombre } });

      for (const item of items) {
        await actualizarCostoProductoDesdeCompra(db, req, item, moneda, cotizacionDolar);
      }

      if (tipoRecepcion === 'inmediata') {
        await ingresarStockDeCompra(db, req, compra, depositoId);
        await db.collection('compras').updateOne({ _id: compra._id }, { $set: { stockIngresado: true, stockIngresadoEn: ahora, recibidaEn: ahora } });
        compra.stockIngresado = true;
        compra.stockIngresadoEn = ahora;
        compra.recibidaEn = ahora;
      } else {
        // Igual que una compra pendiente normal: no se ingresa nada
        // ahora. Lo que ya se había recibido antes de la orden se deja
        // registrado en cantidadIngresoStock=0 para que, si más
        // adelante se usa "Recibir (ingresar stock)" sobre esta compra,
        // ingresarStockDeCompra vuelva a descontarlo correctamente.
        for (const item of compra.items) item.cantidadIngresoStock = 0;
        await db.collection('compras').updateOne({ _id: compra._id }, { $set: { items: compra.items } });
      }

      // Actualiza cuánto se convirtió de cada ítem de cada orden, y recalcula su estado — esto NO toca stock ni saldos, solo lo que
      // ya se actualizó arriba en la compra recién creada.
      for (const o of ordenes) {
        const porIndice = new Map(refs.filter(x => x.orden === o).map(x => [x.idx, x.cantidad]));
        const itemsActualizados = o.items.map((oi, i) => {
          if (!porIndice.has(i)) return oi;
          const nuevaCantidadConvertida = Math.round(((oi.cantidadConvertida || 0) + porIndice.get(i)) * 1000) / 1000;
          return Object.assign({}, oi, { cantidadConvertida: nuevaCantidadConvertida });
        });
        const totalmenteConvertida = itemsActualizados.every(it => (it.cantidadConvertida || 0) >= it.cantidad - 0.0001);
        const algoConvertido = itemsActualizados.some(it => (it.cantidadConvertida || 0) > 0);
        const nuevoEstadoOrden = totalmenteConvertida ? 'convertida' : (algoConvertido ? 'parcial' : 'pendiente');
        await db.collection('ordenes_compra').updateOne({ _id: o._id }, { $set: {
          items: itemsActualizados, estado: nuevoEstadoOrden, updatedAt: new Date()
        } });
      }

      // Los pagos hechos sobre la orden quedan imputados a esta factura (hasta su saldo).
      let pagosImputados = [];
      for (const o of ordenes) pagosImputados = pagosImputados.concat(await aplicarPagosDeOrden(db, req, o, compra._id));
      if (pagosImputados.length) {
        const actualizada = await db.collection('compras').findOne({ _id: compra._id });
        actualizada.pagosDeOrdenImputados = pagosImputados.reduce((a, x) => a + x.monto, 0);
        return actualizada;
      }
      return compra;
    }));
  }
}

router.post('/ordenes/:id/convertir', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    res.json(await convertirOrdenesEnCompra(req, [id], req.body || {}));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Varias órdenes del mismo proveedor → UNA factura. body: igual que /ordenes/:id/convertir + { ordenIds: [...] } y cada ítem con su ordenId.
router.post('/ordenes/convertir-varias', authAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const ids = [...new Set((Array.isArray(body.ordenIds) ? body.ordenIds : []).map(x => String(x)))].map(toObjectId);
    if (!ids.length || ids.some(x => !x)) throw err(400, 'Elegí las órdenes de compra a convertir');
    if (ids.length > 30) throw err(400, 'Máximo 30 órdenes por factura');
    // Viendo "todas las sucursales" no hay :id que oriente a orgDeLaCompra: se trabaja en la sucursal de las órdenes (tienen que ser todas de la misma).
    if (req.vistaTodas) {
      const docs = await (await getDb()).collection('ordenes_compra').find({ _id: { $in: ids } }, { projection: { orgId: 1 } }).toArray();
      const orgs = new Set(docs.map(d => String(d.orgId || '')));
      if (orgs.size > 1) req.ordenesDeVariasSucursales = true; // una misma factura puede cubrir órdenes de ambas sucursales: la compra queda en la de la primera
      if (docs[0] && docs[0].orgId) req.orgId = docs[0].orgId;
    }
    res.json(await convertirOrdenesEnCompra(req, ids, body));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/:id', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const compra = await conReintento(async () => {
      const db = await getDb();
      return db.collection('compras').findOne(Object.assign({ _id: id }, filtroOrg(req)));
    });
    if (!compra) throw err(404, 'Compra no encontrada');
    res.json(compra);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando antes de cargar una compra.');
    const body = req.body || {};
    // Viendo "todas las sucursales" las órdenes pueden ser de cualquier sucursal: se buscan por id sin filtrar por sucursal.
    // La compra se guarda en la sucursal con la que se opera (la de los productos y el proveedor del formulario).
    if (req.vistaTodas) req.ordenesDeVariasSucursales = true;
    const proveedorId = toObjectId(body.proveedorId);
    if (!proveedorId) throw err(400, 'Elegí un proveedor');
    const tipoRecepcion = normalizarTexto(body.tipoRecepcion).toLowerCase();
    if (!TIPOS_RECEPCION_VALIDOS.includes(tipoRecepcion)) throw err(400, `Tipo de recepción inválido (opciones: ${TIPOS_RECEPCION_VALIDOS.join(', ')})`);
    const moneda = normalizarTexto(body.moneda).toUpperCase() || 'ARS';
    if (!MONEDAS_VALIDAS.includes(moneda)) throw err(400, 'Moneda inválida (ARS o USD)');
    const depositoId = body.depositoId ? toObjectId(body.depositoId) : null;
    if (tipoRecepcion === 'inmediata' && !depositoId) throw err(400, 'Elegí a qué depósito le vas a ingresar el stock.');
    const condicionPago = normalizarTexto(body.condicionPago);
    const descuentoPorcentaje = body.descuentoPorcentaje ? normalizarMontoNoNegativo(body.descuentoPorcentaje, 'El descuento (%)') : 0;
    const descuentoMonto = body.descuentoMonto ? normalizarMontoNoNegativo(body.descuentoMonto, 'El descuento ($)') : 0;
    const observaciones = normalizarTexto(body.observaciones);
    const fecha = fechaPago(body.fecha);
    // Comprobante fiscal (4/10/2026) — numeración real del proveedor +
    // IVA discriminado, para el Libro IVA Compras.
    const comprobante = normalizarComprobante(body);
    const impuestosCbte = normalizarImpuestosComprobante(body);

    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const proveedor = await cargarProveedorParaOperar(db, req, proveedorId);
      if (!proveedor) throw err(400, 'El proveedor no existe (o no pertenece a esta organización)');
      // Evita cargar el mismo comprobante dos veces para el mismo
      // proveedor (mismo tipo + punto de venta + número) — no bloquea
      // comprobantes anulados, por si hay que corregir y volver a cargar.
      const dupe = await db.collection('compras').findOne(Object.assign({
        proveedorId, tipoComprobante: comprobante.tipoComprobante,
        puntoVenta: comprobante.puntoVenta, comprobanteNumero: comprobante.comprobanteNumero,
        estado: { $ne: 'anulada' }
      }, filtroOrg(req)));
      if (dupe) throw err(400, `Ya hay una compra cargada con ese comprobante (${TIPO_COMPROBANTE_LABEL[comprobante.tipoComprobante]} ${comprobante.puntoVenta}-${comprobante.comprobanteNumero}) para este proveedor — es la compra #${dupe.numero}.`);
      const cotizacionDolar = await resolverCotizacion(db, req, moneda, body.cotizacionDolar ? normalizarMontoNoNegativo(body.cotizacionDolar, 'La cotización del dólar') : null, true);
      const datosObra = await datosObraParaCompra(db, req, body.obraId);
      const { items, subtotal } = await normalizarItems(db, req, body.items);
      // Órdenes de compra asociadas (opcional): manda la factura; las órdenes solo se descuentan por lo que coincide.
      const ordenesAsoc = [];
      const idsAsoc = [...new Set((Array.isArray(body.ordenesCompraIds) ? body.ordenesCompraIds : []).map(String))].map(toObjectId);
      if (idsAsoc.some(x => !x)) throw err(400, 'Orden de compra inválida');
      for (const oid of idsAsoc) {
        // Una factura puede venir de una orden hecha desde cualquier sucursal (11/12/2026, pedido de Mato): se busca la orden solo por id.
        const o = await db.collection('ordenes_compra').findOne({ _id: oid });
        if (!o) throw err(404, 'Orden de compra no encontrada');
        if (o.estado === 'anulada') throw err(400, `La orden #${o.numero} está anulada`);
        if (String(o.proveedorId) !== String(proveedorId)) throw err(400, `La orden #${o.numero} es de otro proveedor`);
        ordenesAsoc.push(o);
      }
      const fiscalItems = calcularComprobanteDesdeItems(items);
      // 5/10/2026: el total guardado incluye el IVA de los ítems (antes
      // quedaba sin IVA, distinto de lo que se ve en pantalla) y los
      // cargos de impuestos (percepciones, crédito/débito y otros). Las
      // retenciones se registran pero no tocan el total ni el saldo.
      const total = calcularTotalConImpuestos(subtotal, fiscalItems.importeIva, descuentoPorcentaje, descuentoMonto, impuestosCbte.cargosSobreTotal);
      const numero = await proximoNumero(db, req.orgId);
      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      const ahora = new Date();

      const compra = {
        numero,
        tipoComprobante: comprobante.tipoComprobante,
        puntoVenta: comprobante.puntoVenta,
        comprobanteNumero: comprobante.comprobanteNumero,
        esFiscal: comprobante.esFiscal,
        importeNeto: fiscalItems.importeNeto,
        importeIva: fiscalItems.importeIva,
        importeExento: fiscalItems.importeExento,
        importeTotalComprobante: fiscalItems.importeTotalComprobante,
        percepciones: impuestosCbte.percepciones,
        retenciones: impuestosCbte.retenciones,
        impuestoCredito: impuestosCbte.impuestoCredito,
        impuestoDebito: impuestosCbte.impuestoDebito,
        otrosImpuestos: impuestosCbte.otrosImpuestos,
        totalPercepciones: impuestosCbte.totalPercepciones,
        totalRetenciones: impuestosCbte.totalRetenciones,
        proveedorId,
        proveedorNombre: proveedor.razonSocial || proveedor.nombreFantasia || '',
        fecha,
        moneda,
        cotizacionDolar,
        condicionPago: condicionPago || proveedor.condicionPago || '',
        tipoRecepcion,
        depositoId,
        estado: tipoRecepcion === 'inmediata' ? 'recibida' : 'pendiente',
        items,
        descuentoPorcentaje,
        descuentoMonto,
        subtotal,
        total,
        pagos: [],
        totalPagado: 0,
        saldoPendiente: total,
        observaciones,
        stockIngresado: false,
        stockIngresadoEn: null,
        recibidaEn: null,
        anuladaEn: null,
        anuladaPor: null,
        anuladaMotivo: null,
        usuarioNombre,
        obraId: datosObra.obraId, obraNumero: datosObra.obraNumero, obraCliente: datosObra.obraCliente, // imputación a obra (opcional)
        orgId: req.orgId,
        createdAt: ahora,
        updatedAt: ahora
      };
      if (ordenesAsoc.length) {
        compra.ordenCompraId = ordenesAsoc[0]._id;
        compra.ordenCompraNumero = ordenesAsoc[0].numero;
        compra.ordenesCompra = ordenesAsoc.map(o => ({ _id: o._id, numero: o.numero }));
      }

      const r = await db.collection('compras').insertOne(compra);
      compra._id = r.insertedId;
      if (ordenesAsoc.length) {
        const cerrar = new Set((Array.isArray(body.cerrarOrdenesIds) ? body.cerrarOrdenesIds : []).map(String));
        await descontarEnOrdenes(db, ordenesAsoc, items, cerrar);
        for (const o of ordenesAsoc) await aplicarPagosDeOrden(db, req, o, compra._id);
      }
      await registrarRetencionesSufridas(db, req, { origen: 'compra', retenciones: impuestosCbte.retenciones, fecha, moneda,
        referencia: { compraId: compra._id, compraNumero: compra.numero, proveedorId: compra.proveedorId, proveedorNombre: compra.proveedorNombre } });

      // Actualiza el costo del producto con lo que efectivamente se
      // pagó en esta compra (3/10/2026, pedido de Mato: "que la compra
      // actualice el costo del producto") — se pisa con el precio
      // unitario de CADA ítem comprado, en el orden en que vienen (si
      // el mismo producto aparece dos veces en la misma compra, gana el
      // último). Los ítems cargados a mano (sin productoId) no tocan
      // ningún costo.
      for (const item of items) {
        await actualizarCostoProductoDesdeCompra(db, req, item, moneda, cotizacionDolar);
      }

      if (tipoRecepcion === 'inmediata') {
        await ingresarStockDeCompra(db, req, compra, depositoId);
        await db.collection('compras').updateOne({ _id: compra._id }, { $set: { stockIngresado: true, stockIngresadoEn: ahora, recibidaEn: ahora } });
        compra.stockIngresado = true;
        compra.stockIngresadoEn = ahora;
        compra.recibidaEn = ahora;
      }
      return compra;
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Recibe una compra que había quedado "pendiente" — recién acá se
// elige/confirma el depósito y se ingresa el stock, una sola vez.
router.post('/:id/recibir', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const depositoId = toObjectId(req.body && req.body.depositoId);
    if (!depositoId) throw err(400, 'Elegí a qué depósito le vas a ingresar el stock.');

    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const compra = await db.collection('compras').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!compra) throw err(404, 'Compra no encontrada');
      if (compra.estado === 'anulada') throw err(400, 'Esta compra está anulada.');
      if (compra.importado) throw err(400, 'Es una compra histórica importada de Dux (sin artículos): no se puede recibir.');
      if (compra.estado === 'recibida') throw err(400, 'Esta compra ya fue recibida.');

      await ingresarStockDeCompra(db, req, compra, depositoId);
      const ahora = new Date();
      await db.collection('compras').updateOne(
        { _id: id },
        { $set: { estado: 'recibida', depositoId, stockIngresado: true, stockIngresadoEn: ahora, recibidaEn: ahora, updatedAt: ahora } }
      );
      return db.collection('compras').findOne({ _id: id });
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Anula una compra. Si ya tenía el stock ingresado, lo revierte
// automáticamente (egreso) — se bloquea si ya no hay stock suficiente
// para revertir (por ejemplo, si ya se vendió parte de lo comprado).
router.post('/:id/anular', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const motivo = normalizarTexto(req.body && req.body.motivo);

    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const compra = await db.collection('compras').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!compra) throw err(404, 'Compra no encontrada');
      if (compra.estado === 'anulada') throw err(400, 'Esta compra ya está anulada.');
      if (compra.importado) throw err(400, 'Es una compra histórica importada de Dux: no se puede anular desde acá.');

      if (compra.stockIngresado) await egresarStockDeCompra(db, req, compra);

      const ahora = new Date();
      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      await db.collection('compras').updateOne(
        { _id: id },
        { $set: { estado: 'anulada', anuladaEn: ahora, anuladaPor: usuarioNombre, anuladaMotivo: motivo, updatedAt: ahora,
          // una factura anulada deja de estar imputada a la obra (queda anotado de cuál venía)
          obraId: null, obraNumero: null, obraCliente: null, obraAnteriorNumero: compra.obraNumero || null } }
      );
      return db.collection('compras').findOne({ _id: id });
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Registra un pago contra la compra (parcial o total) — append-only,
// mismo criterio que los cobros de Ventas y el libro de Stock.
// Valida los datos del "valor" de un pago (tipo + de dónde sale, o
// datos del cheque/tarjeta) — compartido entre el pago de una compra
// puntual y el pago a cuenta (4/10/2026, pedido de Mato: "agreguemos
// pagos... para poder hacer pago a un proveedor a cuenta").
// Fecha del pago: un "2026-10-12" suelto se guarda a las 12:00 de Argentina (si no, queda a medianoche UTC y se ve como el día anterior).
function fechaPago(v) {
  if (!v) return new Date();
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(v))) return new Date(v + 'T12:00:00-03:00');
  return new Date(v);
}
function normalizarDatosPago(body, fecha) {
  const tipoValor = normalizarTexto(body.tipoValor).toLowerCase();
  if (!TIPOS_VALOR_VALIDOS.includes(tipoValor)) throw err(400, `Tipo de valor inválido (opciones: ${TIPOS_VALOR_VALIDOS.join(', ')})`);

  // Tesorería (2/10/2026): efectivo/cuenta/tarjeta sale ya de una caja
  // o banco; cheque crea un cheque propio "emitido" (no mueve plata
  // todavía — eso pasa al confirmar el pago, desde Tesorería). Pedido
  // de Mato: efectivo SOLO puede salir de una caja; cuenta
  // (transferencia) y tarjeta solo pueden salir de un banco.
  let cuentaTipo = null, cuentaId = null;
  if (tipoValor !== 'cheque' && tipoValor !== 'cheque_tercero') {
    cuentaTipo = normalizarTexto(body.cuentaTipo).toLowerCase();
    if (!['caja', 'banco'].includes(cuentaTipo)) throw err(400, 'Elegí de qué caja o banco sale el pago.');
    if (tipoValor === 'efectivo' && cuentaTipo !== 'caja') throw err(400, 'Un pago en efectivo solo puede salir de una caja.');
    if ((tipoValor === 'cuenta' || tipoValor === 'tarjeta') && cuentaTipo !== 'banco') throw err(400, 'Un pago por transferencia o tarjeta solo puede salir de un banco.');
    cuentaId = toObjectId(body.cuentaId);
    if (!cuentaId) throw err(400, 'Caja/banco inválido');
  }

  // Cheques de terceros en cartera que se endosan al proveedor para pagarle (no mueven caja ni banco).
  let chequesTerceroIds = null;
  if (tipoValor === 'cheque_tercero') {
    chequesTerceroIds = (Array.isArray(body.chequesTerceroIds) ? body.chequesTerceroIds : []).map(toObjectId);
    if (!chequesTerceroIds.length || chequesTerceroIds.some(x => !x)) throw err(400, 'Elegí al menos un cheque de tercero de la cartera.');
    if (new Set(chequesTerceroIds.map(String)).size !== chequesTerceroIds.length) throw err(400, 'Hay un cheque repetido.');
  }

  let chequeDatos = null;
  if (tipoValor === 'cheque') {
    chequeDatos = {
      numero: normalizarTexto(body.chequeNumero),
      cuentaId: toObjectId(body.chequeCuentaId),
      fechaEmision: body.chequeFechaEmision ? new Date(body.chequeFechaEmision) : fecha,
      fechaVencimiento: body.chequeFechaVencimiento ? new Date(body.chequeFechaVencimiento) : null,
      observaciones: normalizarTexto(body.chequeObservaciones)
    };
    if (!chequeDatos.numero) throw err(400, 'Falta el número de cheque.');
    if (!chequeDatos.cuentaId) throw err(400, 'Elegí de qué banco propio sale el cheque.');
    if (!chequeDatos.fechaVencimiento) throw err(400, 'Falta la fecha de vencimiento del cheque.');
  }

  // Tarjeta (2/10/2026, mismo pedido de Mato que en Ventas): lote y
  // cupón son los que pide Dux; entidad/tipo/cuotas/código de
  // autorización se suman por los datos habituales de un cupón real
  // (razonamiento propio, Dux no los enumera).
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
  }
  return { tipoValor, cuentaTipo, cuentaId, chequeDatos, tarjetaDatos, chequesTerceroIds };
}

// Registra UN pago real (una salida de caja/banco, o un cheque emitido)
// y lo reparte entre una o más compras del mismo proveedor, elegidas a
// mano (4/10/2026, pedido de Mato: "que podamos elegir a qué factura
// aplicarlo" — nada de reparto automático). Queda además un registro
// único en `compras_pagos` para que se pueda ver el pago completo en la
// pestaña "Pagos", más allá de cómo haya quedado repartido.
async function aplicarPagoProveedor(db, req, { proveedorId, proveedorNombre, moneda, tipoValor, montoTotal, fecha, nota, cuentaTipo, cuentaId, chequeDatos, tarjetaDatos, chequesTerceroIds, aplicaciones, motivoMovimiento, extra }) {
  const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
  let chequeId = null;
  let movimientoId = null;
  const pagoCuentaId = new ObjectId();
  let chequesTercero = [];
  if (tipoValor === 'cheque_tercero') {
    chequesTercero = await db.collection('cheques').find({ _id: { $in: chequesTerceroIds }, tipo: 'tercero', estado: 'en_cartera' }).toArray();
    if (chequesTercero.length !== chequesTerceroIds.length) throw err(400, 'Algún cheque ya no está en cartera (se usó, depositó o anuló). Refrescá la lista y elegí de nuevo.');
    if (chequesTercero.some(c => (c.moneda || 'ARS') !== (moneda || 'ARS'))) throw err(400, 'Hay cheques en otra moneda que la del pago.');
    const sumaCheques = Math.round(chequesTercero.reduce((a, c) => a + (c.monto || 0), 0) * 100) / 100;
    if (Math.abs(sumaCheques - montoTotal) > 0.01) throw err(400, `Los cheques elegidos suman ${sumaCheques} y el pago es de ${montoTotal}. Tienen que coincidir.`);
  }

  // Se valida TODO antes de mover plata (16/10/2026): antes la salida de caja se registraba primero y recién después se controlaban las
  // compras; si algo fallaba (por ejemplo un doble clic: la compra ya no tenía saldo), el movimiento de caja quedaba sin pago.
  for (const aplic of aplicaciones) {
    const compra = await db.collection('compras').findOne({ _id: aplic.compraId }); // base única: se puede pagar una compra de otra sucursal
    if (!compra) throw err(404, 'Una de las compras elegidas no existe o es de otra sucursal. Si es de otra sucursal, cambiá "Opero en" (barra de arriba) a esa sucursal para pagarla.');
    if (compra.estado === 'anulada') throw err(400, `La compra #${compra.numero} está anulada, no se le pueden registrar pagos.`);
    if (String(compra.proveedorId) !== String(proveedorId)) throw err(400, `La compra #${compra.numero} no es de este proveedor.`);
    if (aplic.monto > compra.saldoPendiente + 0.01) throw err(400, `El monto aplicado a la compra #${compra.numero} (${aplic.monto}) es mayor que su saldo pendiente (${compra.saldoPendiente}).`);
  }
  // Doble clic: el mismo pago (mismo proveedor, monto, forma, caja y compras) en los últimos 20 segundos se rechaza.
  const repetido = await db.collection('compras_pagos').findOne(Object.assign({
    proveedorId, monto: montoTotal, tipoValor, createdAt: { $gte: new Date(Date.now() - 20000) }, anulado: { $ne: true },
    aplicaciones: { $size: aplicaciones.length }
  }, aplicaciones.length ? { 'aplicaciones.compraId': { $all: aplicaciones.map(a => a.compraId) } } : {}, cuentaId ? { cuentaId } : {}, filtroOrg(req)));
  if (repetido) throw err(409, 'Este pago ya se registró hace unos segundos (¿doble clic?). Revisá la pestaña Pagos antes de cargarlo de nuevo.');

  if (tipoValor === 'cheque') {
    const cheque = Object.assign({
      tipo: 'propio', moneda: moneda || 'ARS', monto: montoTotal, estado: 'emitido',
      proveedorId: proveedorId || null, proveedorNombre: proveedorNombre || '',
      ventaId: null, compraId: aplicaciones.length === 1 ? aplicaciones[0].compraId : null, clienteId: null, clienteNombre: '', librador: '',
      banco: '', depositadoEnCuentaId: null, endosadoA: null,
      usuarioNombre, fecha, orgId: req.orgId, createdAt: new Date(), updatedAt: new Date()
    }, chequeDatos);
    const { insertedId } = await db.collection('cheques').insertOne(cheque);
    chequeId = insertedId;
  } else if (tipoValor !== 'cheque_tercero') {
    const observacionesMovimiento = tipoValor === 'tarjeta'
      ? [nota, `Lote ${tarjetaDatos.tarjetaLote || '—'} / Cupón ${tarjetaDatos.tarjetaCupon || '—'}`].filter(Boolean).join(' — ')
      : nota;
    const movPago = await aplicarMovimientoCuenta(db, req, {
      cuentaTipo, cuentaId, tipo: 'egreso', monto: montoTotal, moneda: moneda || 'ARS',
      motivo: motivoMovimiento, observaciones: observacionesMovimiento, origen: 'compra', fecha
    });
    movimientoId = movPago && movPago._id || null;
  }

  const compras = [];
  const aplicacionesGuardadas = [];
  for (const aplic of aplicaciones) {
    const compra = await db.collection('compras').findOne({ _id: aplic.compraId }); // base única: se puede pagar una compra de otra sucursal
    if (!compra) throw err(404, 'Una de las compras elegidas no existe o es de otra sucursal. Si es de otra sucursal, cambiá "Opero en" (barra de arriba) a esa sucursal para pagarla.');
    if (compra.estado === 'anulada') throw err(400, `La compra #${compra.numero} está anulada, no se le pueden registrar pagos.`);
    if (String(compra.proveedorId) !== String(proveedorId)) throw err(400, `La compra #${compra.numero} no es de este proveedor.`);
    if (aplic.monto > compra.saldoPendiente + 0.01) throw err(400, `El monto aplicado a la compra #${compra.numero} (${aplic.monto}) es mayor que su saldo pendiente (${compra.saldoPendiente}).`);

    const pago = Object.assign(
      { tipoValor, monto: aplic.monto, fecha, nota, usuarioNombre, pagoCuentaId },
      cuentaTipo ? { cuentaTipo, cuentaId } : {},
      movimientoId ? { movimientoId } : {},
      chequeId ? { chequeId } : {},
      chequesTercero.length ? { chequeIds: chequesTercero.map(c => c._id), chequesNumeros: chequesTercero.map(c => c.numero || '') } : {},
      tarjetaDatos || {}
    );
    const totalPagado = (compra.totalPagado || 0) + aplic.monto;
    const saldoPendiente = Math.max(0, compra.total - totalPagado);
    await db.collection('compras').updateOne(
      { _id: aplic.compraId },
      { $push: { pagos: pago }, $set: { totalPagado, saldoPendiente, updatedAt: new Date() } }
    );
    const compraActualizada = await db.collection('compras').findOne({ _id: aplic.compraId });
    compras.push(compraActualizada);
    aplicacionesGuardadas.push({ compraId: aplic.compraId, compraNumero: compra.numero, monto: aplic.monto });
  }

  // Recién acá (ya validadas las compras) los cheques de terceros salen de la cartera: quedan endosados al proveedor.
  const ahora = new Date();
  if (chequesTercero.length) {
    await db.collection('cheques').updateMany({ _id: { $in: chequesTercero.map(c => c._id) }, estado: 'en_cartera' },
      { $set: { estado: 'endosado', endosadoA: proveedorNombre || 'Proveedor', endosadoProveedorId: proveedorId || null, endosadoFecha: fecha, updatedAt: ahora } });
  }
  const pagoCuenta = Object.assign({
    _id: pagoCuentaId, proveedorId, proveedorNombre, fecha, tipoValor, monto: montoTotal, nota, usuarioNombre,
    aplicaciones: aplicacionesGuardadas, montoSinAplicar: Math.max(0, Math.round((montoTotal - aplicacionesGuardadas.reduce((a, x) => a + x.monto, 0)) * 100) / 100), orgId: req.orgId || (compras[0] && compras[0].orgId) || null, createdAt: ahora
  }, cuentaTipo ? { cuentaTipo, cuentaId } : {}, movimientoId ? { movimientoId } : {}, chequeId ? { chequeId } : {}, chequesTercero.length ? { chequeIds: chequesTercero.map(c => c._id), chequesNumeros: chequesTercero.map(c => c.numero || '') } : {}, tarjetaDatos || {}, extra || {});
  const r = await db.collection('compras_pagos').insertOne(pagoCuenta);
  pagoCuenta._id = r.insertedId;

  return { pagoCuenta, compras };
}


// Anular un pago (16/10/2026, pedido de Mato): revierte TODO junto — la salida de caja/banco (movimiento inverso, nada se borra), el cheque
// emitido o el endoso del cheque de tercero, y el saldo de cada compra a la que se había aplicado. Si el pago estaba repartido entre varias
// compras, se anula completo (es una sola salida de plata).
router.post('/:id/pagos/:idx/anular', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    const idx = Number(req.params.idx);
    if (!id || !Number.isInteger(idx) || idx < 0) throw err(400, 'Pago inválido');
    const motivo = normalizarTexto(req.body && req.body.motivo);
    const usuarioNombre = (req.usuario && req.usuario.nombre) || '';
    const out = await conReintento(() => enTransaccion(async (db) => {
      const compra = await db.collection('compras').findOne({ _id: id }); // base única: se puede anular un pago desde cualquier sucursal
      if (!compra) throw err(404, 'Compra no encontrada');
      const p = (compra.pagos || [])[idx];
      if (!p) throw err(404, 'No se encontró ese pago.');
      if (p.anulado) throw err(400, 'Ese pago ya está anulado.');
      // Pago completo (registro en compras_pagos): por id si es nuevo, o buscándolo si es anterior a este cambio.
      let pc = null;
      if (p.pagoCuentaId) pc = await db.collection('compras_pagos').findOne({ _id: p.pagoCuentaId });
      else pc = await db.collection('compras_pagos').findOne({ 'aplicaciones.compraId': id, tipoValor: p.tipoValor, monto: p.monto, fecha: p.fecha, anulado: { $ne: true } });
      if (pc && pc.anulado) throw err(400, 'Ese pago ya está anulado.');
      const aplicaciones = pc ? pc.aplicaciones : [{ compraId: id, monto: p.monto }];
      if (aplicaciones.some(a => a.gastoId)) throw err(400, 'Este pago también está aplicado a un gasto: desvinculá esa parte desde la cuenta corriente del proveedor y después anulalo.');
      // Se ubica la línea de pago dentro de cada compra afectada antes de tocar nada.
      const afectadas = [];
      for (const a of aplicaciones) {
        const c = String(a.compraId) === String(id) ? compra : await db.collection('compras').findOne({ _id: a.compraId });
        if (!c) throw err(400, 'Una de las compras del pago ya no existe: no se puede anular sin dejar datos inconsistentes.');
        const i = String(c._id) === String(id) ? idx : (c.pagos || []).findIndex(x => !x.anulado && ((pc && x.pagoCuentaId && String(x.pagoCuentaId) === String(pc._id)) || (!x.pagoCuentaId && x.tipoValor === p.tipoValor && x.fecha && p.fecha && new Date(x.fecha).getTime() === new Date(p.fecha).getTime() && Math.abs(x.monto - a.monto) < 0.01)));
        if (i < 0 || (c.pagos[i] && c.pagos[i].anulado)) throw err(400, `No se pudo ubicar el pago dentro de la compra #${c.numero}: no se puede anular sin dejar datos inconsistentes.`);
        afectadas.push({ compra: c, i });
      }
      // Cheques: solo se deshace si todavía no siguieron su camino.
      let cheques = [];
      if (p.tipoValor === 'cheque') {
        const ch = p.chequeId ? await db.collection('cheques').findOne({ _id: p.chequeId }) : null;
        if (ch && ch.estado !== 'emitido') throw err(400, `El cheque Nº ${ch.numero || ''} ya está "${ch.estado}": no se puede anular el pago. Resolvelo primero desde Cheques.`);
        if (ch) cheques = [ch];
      } else if (p.tipoValor === 'cheque_tercero') {
        const ids = (pc && pc.chequeIds) || p.chequeIds || [];
        cheques = await db.collection('cheques').find({ _id: { $in: ids } }).toArray();
        const mal = cheques.find(c => c.estado !== 'endosado');
        if (mal) throw err(400, `El cheque Nº ${mal.numero || ''} está "${mal.estado}" (no sigue endosado al proveedor): no se puede anular el pago.`);
      }
      // Marca de “anulando” para que un doble clic no revierta dos veces.
      if (pc) {
        const m = await db.collection('compras_pagos').updateOne({ _id: pc._id, anulado: { $ne: true } }, { $set: { anulado: true, anuladoEn: new Date(), anuladoPor: usuarioNombre, anuladoMotivo: motivo } });
        if (!m.modifiedCount) throw err(409, 'Ese pago ya se estaba anulando.');
      }
      const ahora = new Date();
      try {
        const cuentaTipo = (pc && pc.cuentaTipo) || p.cuentaTipo, cuentaId = (pc && pc.cuentaId) || p.cuentaId;
        const monto = pc ? pc.monto : p.monto;
        if (p.tipoValor !== 'cheque' && p.tipoValor !== 'cheque_tercero') {
          await require('./tesoreria').revertirEgresoPago(db, req, { movimientoId: (pc && pc.movimientoId) || p.movimientoId || null, cuentaTipo, cuentaId, monto, origen: 'compra', motivo: aplicaciones.length === 1 && !(pc && pc.movimientoId) && !p.movimientoId ? `Pago compra Nº ${compra.numero}` : null, fecha: (pc && pc.fecha) || p.fecha, motivoAnulacion: motivo });
        }
        if (p.tipoValor === 'cheque' && cheques.length) await db.collection('cheques').updateOne({ _id: cheques[0]._id }, { $set: { estado: 'anulado', anuladoEn: ahora, anuladoMotivo: motivo || 'Pago anulado', updatedAt: ahora } });
        if (p.tipoValor === 'cheque_tercero' && cheques.length) await db.collection('cheques').updateMany({ _id: { $in: cheques.map(c => c._id) }, estado: 'endosado' }, { $set: { estado: 'en_cartera', endosadoA: null, endosadoProveedorId: null, endosadoFecha: null, updatedAt: ahora } });
      } catch (e) {
        if (pc) await db.collection('compras_pagos').updateOne({ _id: pc._id }, { $unset: { anulado: '', anuladoEn: '', anuladoPor: '', anuladoMotivo: '' } });
        throw e;
      }
      for (const { compra: c, i } of afectadas) {
        const pagos = c.pagos.map((x, k) => k === i ? Object.assign({}, x, { anulado: true, anuladoEn: ahora, anuladoPor: usuarioNombre, anuladoMotivo: motivo }) : x);
        const totalPagado = Math.round(pagos.filter(x => !x.anulado).reduce((a, x) => a + x.monto, 0) * 100) / 100;
        await db.collection('compras').updateOne({ _id: c._id }, { $set: { pagos, totalPagado, saldoPendiente: Math.max(0, Math.round((c.total - totalPagado) * 100) / 100), updatedAt: ahora } });
      }
      return db.collection('compras').findOne({ _id: id });
    }));
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/:id/pagos', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const body = req.body || {};
    const monto = normalizarMontoNoNegativo(body.monto, 'El monto');
    if (monto <= 0) throw err(400, 'El monto del pago tiene que ser mayor a 0.');
    const nota = normalizarTexto(body.nota);
    // Fecha del pago editable (2/10/2026, mismo pedido de Mato que en
    // Ventas: por si se carga más tarde con la fecha real en que pasó).
    const fecha = fechaPago(body.fecha);
    const datosPago = normalizarDatosPago(body, fecha);

    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const compra = await db.collection('compras').findOne({ _id: id });
      if (!compra) throw err(404, 'Compra no encontrada');
      if (compra.estado === 'anulada') throw err(400, 'Esta compra está anulada, no se le pueden registrar pagos.');
      if (monto > compra.saldoPendiente + 0.01) throw err(400, `El monto no puede ser mayor que el saldo pendiente (${compra.saldoPendiente}).`);

      const { compras } = await aplicarPagoProveedor(db, req, Object.assign({
        proveedorId: compra.proveedorId, proveedorNombre: compra.proveedorNombre, moneda: compra.moneda,
        montoTotal: monto, fecha, nota, aplicaciones: [{ compraId: id, monto }],
        motivoMovimiento: `Pago compra Nº ${compra.numero}`
      }, datosPago));
      return compras[0];
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Pago a cuenta de un proveedor (4/10/2026, pedido de Mato) — una sola
// salida real de caja/banco (o un solo cheque) que se reparte a mano
// entre una o más compras pendientes de ese proveedor, elegidas desde
// la pestaña "Pagos".
router.post('/pagos-cuenta', authAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const proveedorId = toObjectId(body.proveedorId);
    if (!proveedorId) throw err(400, 'Elegí un proveedor');
    const monto = normalizarMontoNoNegativo(body.monto, 'El monto');
    if (monto <= 0) throw err(400, 'El monto del pago tiene que ser mayor a 0.');
    const nota = normalizarTexto(body.nota);
    const fecha = fechaPago(body.fecha);
    const datosPago = normalizarDatosPago(body, fecha);

    const aplicacionesRaw = Array.isArray(body.aplicaciones) ? body.aplicaciones : [];
    // Se puede guardar sin elegir compra (o aplicando solo una parte): lo que no se aplica queda "a cuenta" del proveedor y se aplica después.
    const aplicaciones = aplicacionesRaw.map(a => {
      const compraId = toObjectId(a.compraId);
      const montoAplicado = normalizarMontoNoNegativo(a.monto, 'El monto aplicado a una compra');
      if (!compraId) throw err(400, 'Una de las compras elegidas es inválida');
      if (montoAplicado <= 0) throw err(400, 'El monto aplicado a cada compra tiene que ser mayor a 0');
      return { compraId, monto: montoAplicado };
    });
    const sumaAplicaciones = Math.round(aplicaciones.reduce((a, x) => a + x.monto, 0) * 100) / 100;
    if (sumaAplicaciones > monto + 0.01) throw err(400, `Lo repartido entre las compras (${sumaAplicaciones}) supera el monto del pago (${monto}).`);

    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const proveedor = await cargarProveedorParaOperar(db, req, proveedorId);
      if (!proveedor) throw err(400, 'El proveedor no existe (o no pertenece a esta organización)');
      const proveedorNombre = proveedor.razonSocial || proveedor.nombreFantasia || '';

      const { pagoCuenta } = await aplicarPagoProveedor(db, req, Object.assign({
        proveedorId, proveedorNombre, moneda: 'ARS',
        montoTotal: monto, fecha, nota, aplicaciones,
        motivoMovimiento: `Pago a cuenta — ${proveedorNombre}`
      }, datosPago));
      return pagoCuenta;
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Reparte lo que quedó sin aplicar de un pago a cuenta entre facturas (compras o gastos) del mismo proveedor. Se usa desde la ruta y desde
// la conversión de una orden de compra (los pagos hechos sobre la orden se imputan solos a la factura). Tiene que correr dentro de una transacción.
async function aplicarPagoPendiente(db, req, pid, aplicaciones) {
  const pc = await db.collection('compras_pagos').findOne({ _id: pid });
  if (!pc) throw err(404, 'Pago no encontrado');
  if (pc.anulado) throw err(400, 'Ese pago está anulado.');
  const libre = Math.round((pc.montoSinAplicar || 0) * 100) / 100;
  if (!(libre > 0.009)) throw err(400, 'Ese pago ya está aplicado por completo.');
  const suma = Math.round(aplicaciones.reduce((a, x) => a + x.monto, 0) * 100) / 100;
  if (suma > libre + 0.01) throw err(400, `Lo que querés aplicar (${suma}) supera lo que queda sin aplicar de este pago (${libre}).`);
  const docs = [];
  for (const a of aplicaciones) {
    const esG = !!a.gastoId, col = esG ? 'gastos' : 'compras', et = esG ? 'gasto' : 'compra';
    const c = await db.collection(col).findOne({ _id: esG ? a.gastoId : a.compraId });
    if (!c) throw err(404, esG ? 'Uno de los gastos elegidos no existe.' : 'Una de las compras elegidas no existe.');
    if (c.estado === 'anulada') throw err(400, `El ${et} #${c.numero} está anulado.`);
    if (String(c.proveedorId) !== String(pc.proveedorId)) throw err(400, `El ${et} #${c.numero} no es de este proveedor.`);
    if (a.monto > c.saldoPendiente + 0.01) throw err(400, `El monto aplicado al ${et} #${c.numero} (${a.monto}) es mayor que su saldo pendiente (${c.saldoPendiente}).`);
    docs.push({ c, esG, col });
  }
  // Se reserva primero lo que se va a aplicar (si dos personas aplican a la vez, el segundo falla en vez de aplicar de más).
  const reserva = await db.collection('compras_pagos').updateOne({ _id: pid, anulado: { $ne: true }, montoSinAplicar: { $gte: suma - 0.005 } }, { $inc: { montoSinAplicar: -suma } });
  if (!reserva.modifiedCount) throw err(409, 'Ese pago cambió mientras lo aplicabas. Refrescá y probá de nuevo.');
  const usuarioNombre = (req.usuario && req.usuario.nombre) || '';
  const guardadas = [];
  for (let i = 0; i < aplicaciones.length; i++) {
    const a = aplicaciones[i], { c, esG, col } = docs[i];
    const base = { tipoValor: pc.tipoValor || 'efectivo', monto: a.monto, fecha: pc.fecha, nota: pc.nota || '', usuarioNombre, pagoCuentaId: pc._id, aplicadoDespues: true };
    // En un gasto la línea no lleva caja/cheque: la plata ya salió con el pago a cuenta y se deshace desde ahí (Desvincular).
    const linea = esG ? base : Object.assign(base,
      pc.cuentaTipo ? { cuentaTipo: pc.cuentaTipo, cuentaId: pc.cuentaId } : {}, pc.movimientoId ? { movimientoId: pc.movimientoId } : {}, pc.chequeId ? { chequeId: pc.chequeId } : {},
      pc.chequeIds ? { chequeIds: pc.chequeIds, chequesNumeros: pc.chequesNumeros || [] } : {});
    const totalPagado = (c.totalPagado || 0) + a.monto;
    await db.collection(col).updateOne({ _id: c._id }, { $push: { pagos: linea }, $set: { totalPagado, saldoPendiente: Math.max(0, c.total - totalPagado), updatedAt: new Date() } });
    guardadas.push(esG ? { gastoId: c._id, gastoNumero: c.numero, monto: a.monto } : { compraId: c._id, compraNumero: c.numero, monto: a.monto });
  }
  await db.collection('compras_pagos').updateOne({ _id: pid }, { $push: { aplicaciones: { $each: guardadas } } });
  return db.collection('compras_pagos').findOne({ _id: pid });
}

// Aplicar DESPUÉS un pago que quedó "a cuenta" (sin compra elegida, o aplicado solo en parte): se reparte entre compras con saldo del mismo proveedor.
router.post('/pagos-cuenta/:id/aplicar', authAdmin, async (req, res) => {
  try {
    const pid = toObjectId(req.params.id);
    if (!pid) throw err(400, 'Pago inválido');
    const raw = Array.isArray((req.body || {}).aplicaciones) ? req.body.aplicaciones : [];
    if (!raw.length) throw err(400, 'Elegí a qué factura(s) aplicar el pago.');
    // Cada renglón va a una compra (compraId) o a un gasto (gastoId) del mismo proveedor.
    const aplicaciones = raw.map(a => {
      const compraId = a.compraId ? toObjectId(a.compraId) : null, gastoId = a.gastoId ? toObjectId(a.gastoId) : null; const monto = normalizarMontoNoNegativo(a.monto, 'El monto aplicado a una factura');
      if (!compraId && !gastoId) throw err(400, 'Una de las facturas elegidas es inválida');
      if (monto <= 0) throw err(400, 'El monto aplicado a cada factura tiene que ser mayor a 0');
      return { compraId, gastoId, monto };
    });
    const resultado = await conReintento(() => enTransaccion((db) => aplicarPagoPendiente(db, req, pid, aplicaciones)));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Desvincular (23/11/2026): saca un pago de la factura a la que se aplicó por error y lo deja otra vez "a cuenta" para volver a vincularlo.
// No toca la caja/banco/cheque: el dinero sigue pagado al proveedor, solo cambia a qué factura se imputa.
router.post('/pagos-cuenta/:id/desvincular', authAdmin, async (req, res) => {
  try {
    const pid = toObjectId(req.params.id);
    const bd = req.body || {}, compraId = bd.compraId ? toObjectId(bd.compraId) : null, gastoId = bd.gastoId ? toObjectId(bd.gastoId) : null;
    if (!pid || (!compraId && !gastoId)) throw err(400, 'Indicá el pago y la factura.');
    const esG = !!gastoId, col = esG ? 'gastos' : 'compras', did = esG ? gastoId : compraId, clave = esG ? 'gastoId' : 'compraId';
    const out = await conReintento(() => enTransaccion(async (db) => {
      const pc = await db.collection('compras_pagos').findOne({ _id: pid });
      if (!pc) throw err(404, 'Pago no encontrado');
      if (pc.anulado) throw err(400, 'Ese pago está anulado.');
      const ap = (pc.aplicaciones || []).find(a => String(a[clave]) === String(did));
      if (!ap) throw err(400, 'Ese pago no está aplicado a esa factura.');
      const doc = await db.collection(col).findOne({ _id: did });
      if (!doc) throw err(400, 'La factura ya no existe.');
      const i = (doc.pagos || []).findIndex(x => !x.anulado && x.pagoCuentaId && String(x.pagoCuentaId) === String(pid));
      if (i < 0) throw err(400, 'No se encontró la línea de este pago dentro de la factura: no se puede desvincular sin dejar datos inconsistentes.');
      const monto = Number(doc.pagos[i].monto) || 0;
      const nuevoPagado = Math.max(0, Math.round(((doc.totalPagado || 0) - monto) * 100) / 100);
      await db.collection(col).updateOne({ _id: did }, { $pull: { pagos: { pagoCuentaId: pid } }, $set: { totalPagado: nuevoPagado, saldoPendiente: Math.max(0, Math.round((doc.total - nuevoPagado) * 100) / 100), updatedAt: new Date() } });
      await db.collection('compras_pagos').updateOne({ _id: pid }, { $pull: { aplicaciones: { [clave]: did } }, $inc: { montoSinAplicar: monto } });
      return db.collection('compras_pagos').findOne({ _id: pid });
    }));
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Anular un pago desde la cuenta corriente del proveedor (18/11/2026): se identifica por el id del pago y se deriva a la anulación que corresponda
// (pago a cuenta sin aplicar, o pago aplicado a compras, que se anula completo con todas sus compras).
router.post('/pagos/:pagoId/anular', authAdmin, async (req, res, next) => {
  try {
    const pid = toObjectId(req.params.pagoId);
    if (!pid) throw err(400, 'Pago inválido');
    const db = await getDb();
    const pc = await db.collection('compras_pagos').findOne({ _id: pid });
    if (!pc) throw err(404, 'Pago no encontrado');
    if (pc.anulado) throw err(400, 'Ese pago ya está anulado.');
    if (pc.importado) throw err(400, 'Es un pago histórico importado de Dux: no se puede anular desde acá.');
    if (!(pc.aplicaciones || []).length) { req.url = '/pagos-cuenta/' + pid + '/anular'; return router.handle(req, res, next); }
    if (pc.aplicaciones.some(a => a.gastoId)) throw err(400, 'Este pago está aplicado a un gasto: primero desvinculalo (Ver pago → Desvincular) y después anulalo.');
    for (const a of pc.aplicaciones) {
      const c = await db.collection('compras').findOne({ _id: a.compraId });
      if (!c) continue;
      let i = (c.pagos || []).findIndex(x => x.pagoCuentaId && String(x.pagoCuentaId) === String(pc._id) && !x.anulado);
      if (i < 0) i = (c.pagos || []).findIndex(x => !x.anulado && x.tipoValor === pc.tipoValor && x.monto === a.monto && String(x.fecha) === String(pc.fecha));
      if (i >= 0) { req.url = '/' + c._id + '/pagos/' + i + '/anular'; return router.handle(req, res, next); }
    }
    throw err(400, 'No se pudo ubicar este pago dentro de sus compras: anulalo desde la compra.');
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Anular un pago a cuenta que todavía no se aplicó a ninguna compra (si ya se aplicó, se anula desde la compra, como siempre).
router.post('/pagos-cuenta/:id/anular', authAdmin, async (req, res) => {
  try {
    const pid = toObjectId(req.params.id);
    if (!pid) throw err(400, 'Pago inválido');
    const motivo = normalizarTexto(req.body && req.body.motivo);
    const usuarioNombre = (req.usuario && req.usuario.nombre) || '';
    const out = await conReintento(() => enTransaccion(async (db) => {
      const pc = await db.collection('compras_pagos').findOne({ _id: pid });
      if (!pc) throw err(404, 'Pago no encontrado');
      if (pc.anulado) throw err(400, 'Ese pago ya está anulado.');
      if ((pc.aplicaciones || []).length) throw err(400, 'Ese pago ya se aplicó a una compra: anulalo desde esa compra.');
      let cheques = [];
      if (pc.tipoValor === 'cheque') {
        const ch = pc.chequeId ? await db.collection('cheques').findOne({ _id: pc.chequeId }) : null;
        if (ch && ch.estado !== 'emitido') throw err(400, `El cheque Nº ${ch.numero || ''} ya está "${ch.estado}": no se puede anular el pago. Resolvelo primero desde Cheques.`);
        if (ch) cheques = [ch];
      } else if (pc.tipoValor === 'cheque_tercero') {
        cheques = await db.collection('cheques').find({ _id: { $in: pc.chequeIds || [] } }).toArray();
        const mal = cheques.find(c => c.estado !== 'endosado');
        if (mal) throw err(400, `El cheque Nº ${mal.numero || ''} está "${mal.estado}" (no sigue endosado al proveedor): no se puede anular el pago.`);
      }
      const m = await db.collection('compras_pagos').updateOne({ _id: pid, anulado: { $ne: true } }, { $set: { anulado: true, anuladoEn: new Date(), anuladoPor: usuarioNombre, anuladoMotivo: motivo } });
      if (!m.modifiedCount) throw err(409, 'Ese pago ya se estaba anulando.');
      const ahora = new Date();
      try {
        if (pc.tipoValor !== 'cheque' && pc.tipoValor !== 'cheque_tercero') {
          await require('./tesoreria').revertirEgresoPago(db, req, { movimientoId: pc.movimientoId || null, cuentaTipo: pc.cuentaTipo, cuentaId: pc.cuentaId, monto: pc.monto, origen: 'compra', motivo: `Pago a cuenta — ${pc.proveedorNombre || ''}`, fecha: pc.fecha, motivoAnulacion: motivo });
        }
        if (pc.tipoValor === 'cheque' && cheques.length) await db.collection('cheques').updateOne({ _id: cheques[0]._id }, { $set: { estado: 'anulado', anuladoEn: ahora, anuladoMotivo: motivo || 'Pago anulado', updatedAt: ahora } });
        if (pc.tipoValor === 'cheque_tercero' && cheques.length) await db.collection('cheques').updateMany({ _id: { $in: cheques.map(c => c._id) }, estado: 'endosado' }, { $set: { estado: 'en_cartera', endosadoA: null, endosadoProveedorId: null, endosadoFecha: null, updatedAt: ahora } });
      } catch (e) {
        await db.collection('compras_pagos').updateOne({ _id: pid }, { $unset: { anulado: '', anuladoEn: '', anuladoPor: '', anuladoMotivo: '' } });
        throw e;
      }
      return db.collection('compras_pagos').findOne({ _id: pid });
    }));
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router._interno = { aplicarPagosDeOrden, aplicarPagoPendiente, adjuntarPagosOrdenes };
module.exports = router;
