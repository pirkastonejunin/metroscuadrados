// ---------------------------------------------------------------------------
// Presupuestos — 3/10/2026, pedido de Mato: "en el mismo menu comercial
// tenemos que dar de alta Presupuestos, que seria lo mismo que venta pero
// que no comprometa ningun stock ni cuenta, ademas debemos poder
// asignarle estados y seguimiento. otra cosa que podamos recuperar los
// presupuestos del cotizador".
//
// Es deliberadamente un primo liviano de Ventas (mismo cliente/ítems/
// descuento/total), pero:
//   - NO compromete stock (ver comprometerStockDeVenta en ventas.js —
//     acá no se llama nunca).
//   - NO genera movimiento de cuenta corriente (ver
//     registrarMovimientoCuentaCorriente en clientes.js — tampoco se
//     llama).
//   - Tiene su propio circuito de estados para seguimiento comercial:
//     presupuestado -> en_seguimiento -> aprobado | rechazado (confirmado
//     con Mato, 3/10/2026). Cada cambio de estado se guarda en
//     `seguimiento` (historial, con nota opcional).
//   - "En seguimiento" puede llevar una fecha de próximo contacto
//     (`proximoContactoFecha`) que se sincroniza como recordatorio en el
//     calendario de Google PROPIO del usuario que lo está cargando (ver
//     usuarios.js, POST /:id/calendario — mismo mecanismo que ya usan
//     vendedores/colocadores, ver google-calendar.js).
//   - Un presupuesto "aprobado" se puede convertir en una Venta real sin
//     volver a tipear todo (ver admin-presupuestos.html, botón "Convertir
//     en venta"): a propósito NO se duplica acá la lógica de alta de
//     venta (stock comprometido, letra fiscal, cuenta corriente, etc. —
//     ver POST / en ventas.js) por lo sensible que es esa lógica; en vez
//     de eso, el botón prellena el formulario de "Nueva venta" en
//     admin-ventas.html (vía sessionStorage) y, una vez que esa venta se
//     guarda de verdad con su propio circuito ya probado, se llama a
//     POST /:id/vincular-venta acá para dejar registrado a qué venta
//     terminó convirtiéndose este presupuesto.
//   - "Recuperar del cotizador" (ver GET /cotizador/historial y
//     GET /cotizador/:id más abajo): el cotizador ya existente
//     (cotizador.js) guarda su propio historial en la colección
//     "cotizaciones" de la tienda real de Tiendanube (store_id =
//     TIENDA_REAL_STORE_ID, mismo patrón que ya usa visitas.js para
//     vincular una cotización a una visita) — estas dos rutas solo LEEN
//     esa colección para que el formulario de "Nuevo presupuesto" pueda
//     ofrecer un botón "Importar del cotizador" que trae cliente/items/
//     total ya calculados, sin tocar nada de cotizador.js.
//
// Colección nueva: presupuestos : { numero (correlativo propio, por
//   organización), clienteId, clienteNombre, vendedor, fecha, moneda,
//   cotizacionDolar, items: [{ productoId, sku, nombre, cantidad,
//   precioUnitario, subtotal }], descuentoPorcentaje, descuentoMonto,
//   subtotal, total, observaciones, estado (presupuestado/en_seguimiento/
//   aprobado/rechazado), seguimiento: [{ fecha, estado, nota,
//   usuarioNombre }], proximoContactoFecha, googleEventId,
//   googleCalendarId, origenCotizador: { cotizacionId, storeId,
//   tipoObraNombre, direccion } | null, convertidoEnVentaId,
//   convertidoEnVentaNumero, usuarioId, usuarioNombre, orgId, createdAt,
//   updatedAt }
//
// Módulo SIN clave propia: reusa 'ventas' (vive en el mismo menú
// Comercial, lo carga el mismo personal que carga ventas — no tiene
// sentido pedir un módulo aparte, mismo criterio ya usado para el
// listado de Remitos).
//
// Integración (en server.js):
//   const presupuestosRouter = require('./presupuestos');
//   app.use('/api/presupuestos', presupuestosRouter);
// ---------------------------------------------------------------------------

const express = require('express');
const { fechaDeInput } = require('./fechaAR');
const { MongoClient, ObjectId } = require('mongodb');
const { authUsuario, requiereModulo, resolverOrg, filtroOrg, filtroOrgClientes, cargarClienteParaOperar } = require('./usuarios');
const googleCalendar = require('./google-calendar');
const {
  paginaImprimible, encabezadoComprobante, encabezadoRemito, recuadroClienteComprobante,
  escapeHtml: escHtml, money: moneyImp, numero: numImp, fechaCorta, fechaLarga,
  CATEGORIA_FISCAL_LABEL
} = require('./imprimibles');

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
      db.collection('presupuestos').createIndex({ orgId: 1, fecha: -1, numero: -1 }),
      db.collection('presupuestos').createIndex({ orgId: 1, estado: 1, fecha: -1 }),
      db.collection('presupuestos').createIndex({ orgId: 1, clienteId: 1, fecha: -1 })
    ]);
  } catch (e) {
    indicesListos = false;
    console.error('No se pudieron crear los índices de presupuestos:', e.message);
  }
}
// Nombre completo del cliente para mostrar/imprimir: "Apellido Nombre". Si el presupuesto se guardó antes con solo el apellido,
// al imprimir se vuelve a armar desde la ficha del cliente.
function nombreCompletoCliente(c) { return c ? [c.apellidoRazonSocial, c.nombre].filter(Boolean).join(' ').trim() : ''; }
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
  await asegurarIndices(db);
  return db;
}
// Operaciones que mueven plata o stock: todo o nada (ver transaccion.js).
async function enTransaccion(fn) { const db = await getDb(); return require('./transaccion').correr(mongoClient, db, fn); }
async function conReintento(fn) {
  try {
    return await fn();
  } catch (e) { if (!require('./reintento').reintentable(e)) throw e;
        mongoClient = null;
    return await fn();
  }
}

function toObjectId(id) { try { return new ObjectId(id); } catch (e) { return null; } }
// Lista de precios del presupuesto (17/10/2026): se guarda el id y el nombre; los precios de los ítems se cargan con esa lista.
async function datosListaPrecio(db, orgId, listaId) {
  const lid = listaId ? toObjectId(listaId) : null;
  if (!lid) return { listaPrecioId: null, listaPrecioNombre: '' };
  const l = await db.collection('productos_listas_precio').findOne({ _id: lid, orgId });
  return l ? { listaPrecioId: l._id, listaPrecioNombre: l.nombre || '' } : { listaPrecioId: null, listaPrecioNombre: '' };
}
function err(status, message) { return Object.assign(new Error(message), { status }); }
function normalizarTexto(v) { return (v === undefined || v === null) ? '' : String(v).trim(); }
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
function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

const MONEDAS_VALIDAS = ['ARS', 'USD'];
// Circuito confirmado con Mato (3/10/2026): "Presupuestado, en
// seguimiento, aprobado, rechazado".
const ESTADOS_VALIDOS = ['presupuestado', 'en_seguimiento', 'aprobado', 'rechazado'];
const ESTADO_LABEL = {
  presupuestado: 'Presupuestado',
  en_seguimiento: 'En seguimiento',
  aprobado: 'Aprobado',
  rechazado: 'Rechazado'
};

const authAdmin = [authUsuario, resolverOrg, requiereModulo('ventas'), require('./usuarios').orgDelRegistro(req => (req.route && String(req.route.path).startsWith('/:id')) ? 'presupuestos' : null)];

// -----------------------------------------------------------------------
// Ítems — versión liviana de normalizarItems (ventas.js): NO valida ni
// toca stock (un presupuesto no compromete mercadería), así que acepta
// tanto un producto real del catálogo (para sugerir precio/sku) como un
// ítem 100% a mano (cotizaciones del cotizador, o algo que todavía no
// está en Productos).
// -----------------------------------------------------------------------
async function normalizarItemsPresupuesto(db, req, itemsRaw) {
  if (!Array.isArray(itemsRaw) || !itemsRaw.length) throw err(400, 'El presupuesto necesita al menos un ítem');
  const items = [];
  let subtotal = 0;
  for (const it of itemsRaw) {
    const productoId = it.productoId ? toObjectId(it.productoId) : null;
    let nombre = normalizarTexto(it.nombre);
    let sku = normalizarTexto(it.sku) || null;
    let precioBase = it.precioUnitario;
    if (productoId) {
      const producto = await db.collection('productos_catalogo').findOne(Object.assign({ _id: productoId }, filtroOrg(req)));
      if (producto) {
        if (!nombre) nombre = producto.nombre;
        if (!sku) sku = producto.sku || null;
        if (precioBase === undefined || precioBase === null || precioBase === '') precioBase = producto.precio;
      }
    }
    if (!nombre) nombre = normalizarTexto(it.nombreRespaldo);
    if (!nombre) throw err(400, 'Falta el nombre de un ítem del presupuesto');
    const cantidad = normalizarCantidadPositiva(it.cantidad, `La cantidad de "${nombre}"`);
    const precioUnitario = normalizarMontoNoNegativo(precioBase, `El precio unitario de "${nombre}"`);
    const itemSubtotal = round2(cantidad * precioUnitario);
    subtotal += itemSubtotal;
    items.push({ productoId, sku, nombre, cantidad, precioUnitario, subtotal: itemSubtotal });
  }
  return { items, subtotal: round2(subtotal) };
}


// ---------------------------------------------------------------------------
// Opciones de pago con tarjeta (17/10/2026, pedido de Mato): el presupuesto muestra el precio contado (= total) y,
// por cada plan elegido, el precio con el recargo de la tarjeta. El recargo NO forma parte del total del presupuesto
// (ni de la venta, ni de las comisiones): es solo informativo. Al cobrar con ese plan, el recargo y el costo
// financiero se registran como resultado financiero (ver tesoreria.calcularPlanTarjeta / informes.js).
// ---------------------------------------------------------------------------
async function calcularPlanesTarjeta(db, orgId, total, ids) {
  const lista = (Array.isArray(ids) ? ids : []).map(String).filter(x => /^[0-9a-f]{24}$/i.test(x));
  if (!lista.length || !(total > 0)) return [];
  const tesoreria = require('./tesoreria');
  const out = [];
  for (const planId of lista) {
    try {
      const pl = await tesoreria.calcularPlanTarjeta(db, { orgId }, { planId, monto: total });
      if (!pl) continue;
      out.push({
        planId: pl.tarjetaPlanId, nombre: pl.tarjetaPlanNombre, cuotas: pl.tarjetaCuotas, leyenda: pl.tarjetaPlanLeyenda,
        recargoPorcentaje: pl.tarjetaRecargoPorcentaje, recargo: pl.tarjetaRecargo, total: pl.tarjetaTotalCobrado,
        valorCuota: round2(pl.tarjetaTotalCobrado / (pl.tarjetaCuotas || 1))
      });
    } catch (e) { /* plan inexistente o vencido: no se ofrece */ }
  }
  return out;
}
function idsPlanesDeBody(v) {
  return (Array.isArray(v) ? v : []).map(String).filter(x => /^[0-9a-f]{24}$/i.test(x));
}

function calcularTotal(subtotal, descuentoPorcentaje, descuentoMonto) {
  let total = subtotal;
  if (descuentoPorcentaje) total -= total * (descuentoPorcentaje / 100);
  if (descuentoMonto) total -= descuentoMonto;
  return round2(Math.max(total, 0));
}

async function proximoNumeroPresupuesto(db, orgId) {
  const r = await db.collection('presupuestos_contadores').findOneAndUpdate(
    { orgId },
    { $inc: { ultimo: 1 } },
    { upsert: true, returnDocument: 'after' }
  );
  const doc = r && r.value !== undefined ? r.value : r;
  return doc.ultimo;
}

// Calendario propio del usuario que está cargando/dando seguimiento al
// presupuesto (ver usuarios.js, POST /:id/calendario) — si todavía no
// tiene uno configurado, cae al calendario general de respaldo
// (GOOGLE_CALENDAR_ID) dentro de googleCalendar.upsertEvento, igual que
// vendedores/colocadores sin calendario propio.
async function calendarIdDeUsuario(db, usuarioId) {
  if (!usuarioId) return null;
  try {
    const usuarioDoc = await db.collection('usuarios').findOne({ _id: toObjectId(usuarioId) });
    return (usuarioDoc && usuarioDoc.googleCalendarId) || null;
  } catch (e) { return null; }
}

// Crea/actualiza/borra el evento de recordatorio de seguimiento en
// Google Calendar, según el estado y la fecha que tenga el presupuesto.
// Solo "en_seguimiento" con `proximoContactoFecha` cargada tiene evento;
// cualquier otro caso (otro estado, o se borró la fecha) elimina el que
// hubiera. Muta `presupuesto` in place (googleEventId/googleCalendarId);
// quien llama es responsable de persistir esos dos campos.
async function sincronizarEventoSeguimiento(db, presupuesto, usuarioId) {
  const corresponde = presupuesto.estado === 'en_seguimiento' && !!presupuesto.proximoContactoFecha;
  if (!corresponde) {
    if (presupuesto.googleEventId) {
      await googleCalendar.eliminarEvento(presupuesto.googleEventId, presupuesto.googleCalendarId);
    }
    presupuesto.googleEventId = null;
    presupuesto.googleCalendarId = null;
    return;
  }
  const calendarIdDestino = await calendarIdDeUsuario(db, usuarioId) || process.env.GOOGLE_CALENDAR_ID || null;
  if (!calendarIdDestino) return; // sin calendario propio ni general: no hay dónde sincronizar

  if (presupuesto.googleEventId && presupuesto.googleCalendarId && presupuesto.googleCalendarId !== calendarIdDestino) {
    await googleCalendar.eliminarEvento(presupuesto.googleEventId, presupuesto.googleCalendarId);
    presupuesto.googleEventId = null;
  }

  const inicio = new Date(presupuesto.proximoContactoFecha);
  const fin = new Date(inicio.getTime() + 60 * 60 * 1000); // 1 hora, solo para que tenga un bloque en el día
  presupuesto.googleEventId = await googleCalendar.upsertEvento(presupuesto.googleEventId, {
    titulo: `Seguimiento presupuesto Nº ${presupuesto.numero} — ${presupuesto.clienteNombre}`,
    descripcion: [
      `Cliente: ${presupuesto.clienteNombre}`,
      `Total: ${presupuesto.moneda} ${presupuesto.total}`,
      presupuesto.observaciones ? `Notas: ${presupuesto.observaciones}` : null
    ].filter(Boolean).join('\n'),
    inicio,
    fin
  }, calendarIdDestino);
  presupuesto.googleCalendarId = calendarIdDestino;
}

// -----------------------------------------------------------------------
// Listado y detalle
// -----------------------------------------------------------------------

// (21/10/2026) Si la venta a la que quedó atado un presupuesto se anula, el presupuesto
// vuelve a quedar libre (editable, con su seguimiento) en lugar de bloqueado para siempre.
async function liberarPresupuestosDeVentasAnuladas(db, filtro) {
  const atados = await db.collection('presupuestos').find(Object.assign({}, filtro, { convertidoEnVentaId: { $ne: null } })).project({ _id: 1, convertidoEnVentaId: 1, convertidoEnVentaNumero: 1, seguimiento: 1 }).toArray();
  if (!atados.length) return;
  const anuladas = await db.collection('ventas').find({ _id: { $in: atados.map(a => a.convertidoEnVentaId) }, estado: 'anulada' }).project({ _id: 1 }).toArray();
  const setAnuladas = new Set(anuladas.map(v => String(v._id)));
  const ahora = new Date();
  for (const a of atados) {
    if (!setAnuladas.has(String(a.convertidoEnVentaId))) continue;
    // vuelve al estado que tenía antes de aprobarse (el anterior en el seguimiento)
    const seg = a.seguimiento || [];
    const previo = seg.length >= 2 ? seg[seg.length - 2].estado : null;
    const estadoPrevio = ESTADOS_VALIDOS.includes(previo) && previo !== 'aprobado' ? previo : 'presupuestado';
    await db.collection('presupuestos').updateOne({ _id: a._id }, {
      $set: { convertidoEnVentaId: null, convertidoEnVentaNumero: null, estado: estadoPrevio, updatedAt: ahora },
      $push: { seguimiento: { fecha: ahora, estado: estadoPrevio, nota: `Se anuló la venta Nº ${a.convertidoEnVentaNumero || ''}: el presupuesto vuelve a estar disponible`, usuarioNombre: 'Sistema' } }
    });
  }
}


// (21/10/2026) Vincular un presupuesto a una visita desde el panel de presupuestos (al cargarlo o al editarlo).
// Lista de visitas para elegir: las más recientes (o las que coincidan con la búsqueda); marca las que ya tienen otro presupuesto comercial.
router.get('/visitas-disponibles', authAdmin, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const actualId = toObjectId(req.query.presupuestoId);
    const match = Object.assign({}, filtroOrg(req));
    if (q) {
      const rx = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
      const ors = [{ 'cliente.nombre': rx }, { 'cliente.telefono': rx }, { 'cliente.direccion': rx }];
      if (/^\d+$/.test(q)) ors.push({ numero: Number(q) });
      match.$or = ors;
    }
    const lista = await conReintento(async () => {
      const db = await getDb();
      return db.collection('visitas').find(match).project({ numero: 1, cliente: 1, fechaHora: 1, estado: 1, vendedorNombre: 1, presupuestoComercialId: 1, presupuestoComercialNumero: 1 }).sort({ fechaHora: -1 }).limit(40).toArray();
    });
    res.json(lista.map(v => ({
      _id: v._id, numero: v.numero, fechaHora: v.fechaHora, estado: v.estado,
      cliente: (v.cliente && v.cliente.nombre) || '', direccion: (v.cliente && v.cliente.direccion) || '',
      ocupada: !!(v.presupuestoComercialId && (!actualId || String(v.presupuestoComercialId) !== String(actualId))),
      presupuestoNumero: v.presupuestoComercialNumero || null
    })));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Deja libre una visita que estaba enlazada a este presupuesto.
async function desenlazarVisita(db, visitaId, presupuestoId) {
  const visita = await db.collection('visitas').findOne({ _id: visitaId });
  if (!visita || !visita.presupuestoComercialId || String(visita.presupuestoComercialId) !== String(presupuestoId)) return;
  await db.collection('visitas').updateOne({ _id: visitaId }, { $unset: { presupuestoComercialId: '', presupuestoComercialNumero: '', presupuestoComercialEstado: '', presupuestoComercialCongelado: '', presupuesto: '' }, $set: { updatedAt: new Date() } });
}

router.get('/', authAdmin, async (req, res) => {
  try {
    const match = Object.assign({}, filtroOrg(req));
    if (req.query.clienteId) {
      const cid = toObjectId(req.query.clienteId);
      if (!cid) throw err(400, 'clienteId inválido');
      match.clienteId = cid;
    }
    if (req.query.estado) {
      if (!ESTADOS_VALIDOS.includes(req.query.estado)) throw err(400, 'Estado inválido');
      match.estado = req.query.estado;
    }
    if (req.query.desde || req.query.hasta) {
      match.fecha = {};
      if (req.query.desde) match.fecha.$gte = new Date(req.query.desde);
      if (req.query.hasta) match.fecha.$lte = new Date(req.query.hasta + 'T23:59:59');
    }
    const limite = Math.min(Number(req.query.limite) || 1500, 3000); // (21/10/2026) sube por el historial de Dux importado
    const lista = await conReintento(async () => {
      const db = await getDb();
      await liberarPresupuestosDeVentasAnuladas(db, filtroOrg(req)).catch(() => {});
      return db.collection('presupuestos').find(match).sort({ fecha: -1, numero: -1 }).limit(limite).toArray();
    });
    res.json(lista);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});


// ---------------------------------------------------------------------------
// Visita <-> presupuesto comercial (9/10/2026): el botón "Cargar presupuesto a mano" de la visita abre
// directamente el formulario del presupuesto comercial. El presupuesto queda enlazado a la visita
// (origenVisita) y se "espeja" en visita.presupuesto con la forma de un presupuesto manual
// ({tipo:'manual', comercial:true, items:[{tipoTrabajo,descripcion,cantidad,valor,total}], total}), así el
// PDF, el resumen y la confirmación de la visita siguen funcionando sin cambios.
// ---------------------------------------------------------------------------
// El estado de la visita sigue al de su presupuesto: aprobado (o convertido en venta) => la visita pasa a "vendido"; si el presupuesto
// deja de estar aprobado y la visita había pasado a vendido por eso (y todavía no tiene obra), vuelve a "presupuestada".
async function sincronizarEstadoVisita(db, presupuesto) {
  if (!presupuesto || !presupuesto.origenVisita || !presupuesto.origenVisita.visitaId) return null;
  const visita = await db.collection('visitas').findOne({ _id: presupuesto.origenVisita.visitaId });
  if (!visita) return null;
  const aprobado = presupuesto.estado === 'aprobado' || !!presupuesto.convertidoEnVentaId;
  const ahora = new Date();
  if (aprobado && (visita.estado === 'sin_visita' || visita.estado === 'presupuestada')) {
    await db.collection('visitas').updateOne({ _id: visita._id }, { $set: { estado: 'vendido', vendidoPorPresupuesto: true, presupuestoComercialEstado: 'aprobado', updatedAt: ahora } });
    return 'vendido';
  }
  if (!aprobado && visita.vendidoPorPresupuesto && visita.estado === 'vendido' && !visita.obraId) {
    await db.collection('visitas').updateOne({ _id: visita._id }, { $set: { estado: 'presupuestada', updatedAt: ahora }, $unset: { vendidoPorPresupuesto: '' } });
    return 'presupuestada';
  }
  return null;
}
async function espejarEnVisita(db, presupuesto) {
  if (!presupuesto || !presupuesto.origenVisita || !presupuesto.origenVisita.visitaId) return;
  const visita = await db.collection('visitas').findOne({ _id: presupuesto.origenVisita.visitaId, orgId: presupuesto.orgId });
  if (!visita) return;
  const items = (presupuesto.items || []).map(it => ({
    tipoTrabajo: it.nombre, descripcion: '', cantidad: it.cantidad, valor: it.precioUnitario, total: it.subtotal
  }));
  const set = {
    presupuesto: {
      tipo: 'manual', comercial: true, presupuestoId: presupuesto._id, numero: presupuesto.numero,
      items, total: presupuesto.total,
      formasPago: (presupuesto.planesTarjeta || []).map(pt => ({ nombre: pt.nombre + (pt.cuotas > 1 ? ` (${pt.cuotas} cuotas de $${pt.valorCuota})` : ''), tipo: 'recargo', porcentaje: pt.recargoPorcentaje, total: pt.total })),
      notas: presupuesto.observaciones || '', fecha: new Date()
    },
    presupuestoComercialId: presupuesto._id,
    presupuestoComercialNumero: presupuesto.numero,
    presupuestoComercialEstado: presupuesto.estado,
    presupuestoComercialCongelado: false,
    updatedAt: new Date()
  };
  if (visita.estado === 'sin_visita') set.estado = 'presupuestada';
  await db.collection('visitas').updateOne({ _id: visita._id }, { $set: set, $unset: { presupuestoComercialError: '' } });
}

// Qué abrir para una visita: el presupuesto ya enlazado, o un prefill para uno nuevo (cliente = el de la visita).
router.get('/desde-visita/:visitaId', authAdmin, async (req, res) => {
  try {
    const vid = toObjectId(req.params.visitaId);
    if (!vid) throw err(400, 'id inválido');
    const out = await conReintento(async () => {
      const db = await getDb();
      const visita = await db.collection('visitas').findOne(Object.assign({ _id: vid }, filtroOrg(req)));
      if (!visita) throw err(404, 'Visita no encontrada');
      const info = { visitaId: String(visita._id), numero: visita.numero, direccion: (visita.cliente && visita.cliente.direccion) || '', clienteVisita: (visita.cliente && visita.cliente.nombre) || '' };
      if (visita.presupuestoComercialId) {
        const ex = await db.collection('presupuestos').findOne({ _id: visita.presupuestoComercialId });
        if (ex) return Object.assign(info, { presupuestoId: String(ex._id) });
      }
      const { clienteParaVisita } = require('./clienteVinculo');
      const cli = await clienteParaVisita(db, visita.orgId, visita.cliente || {});
      const items = (visita.presupuesto && visita.presupuesto.tipo === 'manual' && !visita.presupuesto.comercial)
        ? (visita.presupuesto.items || []).map(it => ({ nombre: [it.tipoTrabajo, it.descripcion].filter(Boolean).join(' — '), cantidad: it.cantidad, precioUnitario: it.valor }))
        : [];
      const obs = 'Visita #' + visita.numero + (info.direccion ? ' — ' + info.direccion : '');
      return Object.assign(info, { prefill: { clienteId: String(cli.clienteId), items, observaciones: obs } });
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Si el usuario ve "todas las sucursales" y no eligió una, la sucursal de la conversación manda (el presupuesto se arma desde ese chat).
async function orgDeConversacion(req, convId) {
  if (req.orgId || !convId) return;
  const id = toObjectId(convId); if (!id) return;
  const c = await (await getDb()).collection('wa_conversaciones').findOne({ _id: id }, { projection: { orgId: 1 } });
  if (c && c.orgId) req.orgId = c.orgId;
}
// Cliente para un presupuesto armado desde un contacto del CRM (WhatsApp): usa el cliente existente o lo crea con nombre y teléfono.
router.get('/desde-contacto', authAdmin, async (req, res) => {
  try {
    await orgDeConversacion(req, req.query.convId);
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando.');
    const db = await getDb(); const { clientesActivos, digitos } = require('./clienteVinculo');
    const t = digitos(req.query.telefono).slice(-10);
    const todos = await clientesActivos(db, req.orgId);
    // Se busca SOLO por teléfono: por nombre solo hay muchos homónimos (40 Martas).
    const hay = t.length >= 8 ? todos.filter(c => [c.telefono, c.celular].some(x => digitos(x).slice(-10) === t)) : [];
    if (hay.length === 1) return res.json({ prefill: { clienteId: String(hay[0]._id), items: [], observaciones: '' } });
    if (hay.length > 1) return res.json({ prefill: { clienteId: '', items: [], observaciones: '' }, varios: true });
    res.json({ nuevo: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// Cliente nuevo desde un contacto del CRM: exige nombre y apellido completos.
router.post('/desde-contacto', authAdmin, async (req, res) => {
  try {
    const body = req.body || {}; await orgDeConversacion(req, body.convId);
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando.');
    const nombre = normalizarTexto(body.nombre);
    if (nombre.split(/\s+/).filter(Boolean).length < 2) throw err(400, 'Escribí el nombre y apellido completos del cliente.');
    const ahora = new Date();
    const r = await (await getDb()).collection('clientes').insertOne({ apellidoRazonSocial: nombre, categoriaFiscal: 'consumidor_final', telefono: normalizarTexto(body.telefono), domicilio: '', localidad: '', origenCliente: 'WhatsApp', activo: true, orgId: req.orgId, createdAt: ahora, updatedAt: ahora });
    res.json({ prefill: { clienteId: String(r.insertedId), items: [], observaciones: '' } });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.get('/planes-tarjeta', authAdmin, async (req, res) => {
  try {
    const lista = await conReintento(async () => (await getDb()).collection('tarjetas_planes')
      .find(Object.assign({}, filtroOrg(req), { activo: { $ne: false } })).sort({ tarjeta: 1, cuotas: 1 }).toArray());
    const hoyAR = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
    res.json(lista.filter(p => !p.vigenteHasta || hoyAR <= p.vigenteHasta)
      .map(p => ({ _id: p._id, tarjeta: p.tarjeta, nombre: `${p.tarjeta} — ${p.nombre}`, cuotas: p.cuotas || 1, recargoPorcentaje: Number(p.recargoPorcentaje) || 0 })));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/:id', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const doc = await conReintento(async () => {
      const db = await getDb();
      return db.collection('presupuestos').findOne(Object.assign({ _id: id }, filtroOrg(req)));
    });
    if (!doc) throw err(404, 'Presupuesto no encontrado');
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Alta
// -----------------------------------------------------------------------
router.post('/', authAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    await orgDeConversacion(req, body.convId);
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando antes de cargar un presupuesto.');
    const clienteId = toObjectId(body.clienteId);
    if (!clienteId) throw err(400, 'Elegí un cliente');
    const moneda = normalizarTexto(body.moneda).toUpperCase() || 'ARS';
    if (!MONEDAS_VALIDAS.includes(moneda)) throw err(400, 'Moneda inválida (ARS o USD)');
    const vendedor = normalizarTexto(body.vendedor) || (req.usuario && req.usuario.nombre) || '';
    const descuentoPorcentaje = body.descuentoPorcentaje ? normalizarMontoNoNegativo(body.descuentoPorcentaje, 'El descuento (%)') : 0;
    const descuentoMonto = body.descuentoMonto ? normalizarMontoNoNegativo(body.descuentoMonto, 'El descuento ($)') : 0;
    const observaciones = normalizarTexto(body.observaciones);
    const fecha = fechaDeInput(body.fecha);

    // Si este presupuesto se armó importando una cotización del
    // cotizador (ver GET /cotizador/:id), el front manda este bloque solo
    // informativo — para poder mostrar "viene del cotizador" y, más
    // adelante, evitar importar la misma cotización dos veces.
    const origenCotizador = (body.origenCotizador && body.origenCotizador.cotizacionId)
      ? {
        cotizacionId: normalizarTexto(body.origenCotizador.cotizacionId),
        storeId: body.origenCotizador.storeId != null ? Number(body.origenCotizador.storeId) : null,
        tipoObraNombre: normalizarTexto(body.origenCotizador.tipoObraNombre),
        direccion: normalizarTexto(body.origenCotizador.direccion)
      }
      : null;

    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const cliente = await cargarClienteParaOperar(db, req, clienteId);
      if (!cliente) throw err(400, 'El cliente no existe (o no pertenece a esta organización)');
      let origenVisita = null;
      if (body.origenVisita && body.origenVisita.visitaId) {
        const vid = toObjectId(body.origenVisita.visitaId);
        const visita = vid ? await db.collection('visitas').findOne(Object.assign({ _id: vid }, filtroOrg(req))) : null;
        if (!visita) throw err(400, 'La visita no existe (o no pertenece a esta organización)');
        if (visita.presupuestoComercialId) {
          const ya = await db.collection('presupuestos').findOne({ _id: visita.presupuestoComercialId });
          if (ya) throw err(400, 'Esta visita ya tiene el presupuesto comercial Nº ' + ya.numero + ' — editalo en vez de crear otro.');
        }
        origenVisita = { visitaId: visita._id, numero: visita.numero, direccion: (visita.cliente && visita.cliente.direccion) || '' };
      }
      const { items, subtotal } = await normalizarItemsPresupuesto(db, req, body.items);
      const total = calcularTotal(subtotal, descuentoPorcentaje, descuentoMonto);
      const numero = await proximoNumeroPresupuesto(db, req.orgId);
      const planesTarjetaIds = idsPlanesDeBody(body.planesTarjetaIds);
      const planesTarjeta = await calcularPlanesTarjeta(db, req.orgId, total, planesTarjetaIds);
      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      const ahora = new Date();

      const presupuesto = {
        numero,
        clienteId,
        clienteNombre: nombreCompletoCliente(cliente) || cliente.apellidoRazonSocial || cliente.nombre || '',
        vendedor,
        fecha,
        moneda,
        cotizacionDolar: body.cotizacionDolar ? normalizarMontoNoNegativo(body.cotizacionDolar, 'La cotización del dólar') : null,
        items,
        descuentoPorcentaje,
        descuentoMonto,
        subtotal,
        total,
        planesTarjetaIds,
        planesTarjeta,
        ...(await datosListaPrecio(db, req.orgId, body.listaPrecioId)),
        observaciones,
        estado: 'presupuestado',
        seguimiento: [{ fecha: ahora, estado: 'presupuestado', nota: '', usuarioNombre }],
        proximoContactoFecha: null,
        googleEventId: null,
        googleCalendarId: null,
        origenCotizador,
        origenVisita,
        origenBot: body.convId && toObjectId(body.convId) ? { convId: toObjectId(body.convId) } : null,
        convertidoEnVentaId: null,
        convertidoEnVentaNumero: null,
        usuarioId: req.usuario && req.usuario._id ? req.usuario._id : null,
        usuarioNombre,
        orgId: req.orgId,
        createdAt: ahora,
        updatedAt: ahora
      };
      const r = await db.collection('presupuestos').insertOne(presupuesto);
      presupuesto._id = r.insertedId;
      if (origenVisita) { await espejarEnVisita(db, presupuesto); await sincronizarEstadoVisita(db, presupuesto); }
      return presupuesto;
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Edición (cliente/ítems/observaciones/etc.) — bloqueada una vez que el
// presupuesto ya se convirtió en una venta, para no desincronizar los
// dos documentos.
// -----------------------------------------------------------------------
router.put('/:id', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const body = req.body || {};
    const resultado = await conReintento(() => enTransaccion(async (db) => {
      await liberarPresupuestosDeVentasAnuladas(db, Object.assign({ _id: id }, filtroOrg(req))).catch(() => {});
      const actual = await db.collection('presupuestos').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!actual) throw err(404, 'Presupuesto no encontrado');
      if (actual.convertidoEnVentaId) throw err(400, 'Este presupuesto ya se convirtió en una venta — no se puede editar.');

      const set = { updatedAt: new Date() };
      // (21/10/2026) los importados de Dux se pueden editar; se marcan para que una reimportación no pise los cambios.
      if (actual.importado) set.editadoManual = true;

      if (body.clienteId !== undefined) {
        const clienteId = toObjectId(body.clienteId);
        if (!clienteId) throw err(400, 'Elegí un cliente');
        const cliente = await cargarClienteParaOperar(db, req, clienteId);
        if (!cliente) throw err(400, 'El cliente no existe (o no pertenece a esta organización)');
        set.clienteId = clienteId;
        set.clienteNombre = nombreCompletoCliente(cliente) || cliente.apellidoRazonSocial || cliente.nombre || '';
      }
      if (body.items !== undefined) {
        const { items, subtotal } = await normalizarItemsPresupuesto(db, req, body.items);
        set.items = items;
        set.subtotal = subtotal;
        const descuentoPorcentaje = body.descuentoPorcentaje !== undefined ? normalizarMontoNoNegativo(body.descuentoPorcentaje, 'El descuento (%)') : (actual.descuentoPorcentaje || 0);
        const descuentoMonto = body.descuentoMonto !== undefined ? normalizarMontoNoNegativo(body.descuentoMonto, 'El descuento ($)') : (actual.descuentoMonto || 0);
        set.descuentoPorcentaje = descuentoPorcentaje;
        set.descuentoMonto = descuentoMonto;
        set.total = calcularTotal(subtotal, descuentoPorcentaje, descuentoMonto);
      } else if (body.descuentoPorcentaje !== undefined || body.descuentoMonto !== undefined) {
        const descuentoPorcentaje = body.descuentoPorcentaje !== undefined ? normalizarMontoNoNegativo(body.descuentoPorcentaje, 'El descuento (%)') : (actual.descuentoPorcentaje || 0);
        const descuentoMonto = body.descuentoMonto !== undefined ? normalizarMontoNoNegativo(body.descuentoMonto, 'El descuento ($)') : (actual.descuentoMonto || 0);
        set.descuentoPorcentaje = descuentoPorcentaje;
        set.descuentoMonto = descuentoMonto;
        set.total = calcularTotal(actual.subtotal, descuentoPorcentaje, descuentoMonto);
      }
      let visitaNueva = null, desenlazar = null, quitarVisita = false;
      if (body.visitaId !== undefined) {
        const actualVid = actual.origenVisita && actual.origenVisita.visitaId ? String(actual.origenVisita.visitaId) : '';
        if (!body.visitaId) { if (actualVid) { desenlazar = actual.origenVisita.visitaId; quitarVisita = true; } }
        else if (String(body.visitaId) !== actualVid) {
          const vid = toObjectId(body.visitaId);
          visitaNueva = vid ? await db.collection('visitas').findOne(Object.assign({ _id: vid }, filtroOrg(req))) : null;
          if (!visitaNueva) throw err(400, 'La visita no existe (o no pertenece a esta organización)');
          if (visitaNueva.presupuestoComercialId && String(visitaNueva.presupuestoComercialId) !== String(id)) {
            const ya = await db.collection('presupuestos').findOne({ _id: visitaNueva.presupuestoComercialId });
            if (ya) throw err(400, 'Esa visita ya tiene el presupuesto Nº ' + ya.numero + '.');
          }
          if (actualVid) desenlazar = actual.origenVisita.visitaId;
          set.origenVisita = { visitaId: visitaNueva._id, numero: visitaNueva.numero, direccion: (visitaNueva.cliente && visitaNueva.cliente.direccion) || '' };
        }
      }
      if (body.vendedor !== undefined) set.vendedor = normalizarTexto(body.vendedor);
      if (body.observaciones !== undefined) set.observaciones = normalizarTexto(body.observaciones);
      if (body.fecha !== undefined) set.fecha = fechaDeInput(body.fecha);
      if (body.moneda !== undefined) {
        const moneda = normalizarTexto(body.moneda).toUpperCase();
        if (!MONEDAS_VALIDAS.includes(moneda)) throw err(400, 'Moneda inválida (ARS o USD)');
        set.moneda = moneda;
      }

      if (body.listaPrecioId !== undefined) Object.assign(set, await datosListaPrecio(db, actual.orgId, body.listaPrecioId));
      if (body.planesTarjetaIds !== undefined) set.planesTarjetaIds = idsPlanesDeBody(body.planesTarjetaIds);
      if (body.planesTarjetaIds !== undefined || set.total !== undefined) {
        set.planesTarjeta = await calcularPlanesTarjeta(db, actual.orgId, set.total !== undefined ? set.total : actual.total, set.planesTarjetaIds || actual.planesTarjetaIds);
      }
      const upd = { $set: set };
      if (quitarVisita) upd.$unset = { origenVisita: '' };
      await db.collection('presupuestos').updateOne({ _id: id }, upd);
      if (desenlazar) await desenlazarVisita(db, desenlazar, id);
      const nuevo = await db.collection('presupuestos').findOne({ _id: id });
      if (nuevo.origenVisita) { await espejarEnVisita(db, nuevo); await sincronizarEstadoVisita(db, nuevo); }
      // Si ya se convirtió en venta, la venta también recibe los planes sugeridos para el cobro.
      if (body.planesTarjetaIds !== undefined && nuevo.convertidoEnVentaId) await db.collection('ventas').updateOne({ _id: nuevo.convertidoEnVentaId }, { $set: { planesSugeridosIds: nuevo.planesTarjetaIds || [] } });
      return nuevo;
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Cambio de estado + seguimiento. body: { estado, nota, proximoContactoFecha }
// `proximoContactoFecha` solo tiene efecto real cuando estado ===
// 'en_seguimiento' (sincroniza/borra el recordatorio en el calendario del
// usuario que está haciendo el cambio — ver sincronizarEventoSeguimiento).
// -----------------------------------------------------------------------
router.post('/:id/estado', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const body = req.body || {};
    const estado = normalizarTexto(body.estado);
    if (!ESTADOS_VALIDOS.includes(estado)) throw err(400, `Estado inválido (opciones: ${ESTADOS_VALIDOS.join(', ')})`);
    if (estado === 'en_seguimiento' && body.proximoContactoFecha === undefined) {
      // No es obligatorio poner fecha para pasar a "en seguimiento" (puede
      // ser solo una nota de "lo llamé, todavía no decide"), pero si no
      // viene el campo en el body se mantiene el que ya tuviera.
    }
    const nota = normalizarTexto(body.nota);

    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const actual = await db.collection('presupuestos').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!actual) throw err(404, 'Presupuesto no encontrado');
      if (actual.convertidoEnVentaId) throw err(400, 'Este presupuesto ya se convirtió en una venta — no se puede cambiar su estado.');

      const ahora = new Date();
      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      const usuarioId = req.usuario && req.usuario._id ? req.usuario._id : null;

      const proximoContactoFecha = body.proximoContactoFecha !== undefined
        ? (body.proximoContactoFecha ? new Date(body.proximoContactoFecha) : null)
        : (estado === 'en_seguimiento' ? actual.proximoContactoFecha : null);

      const presupuesto = Object.assign({}, actual, {
        estado,
        proximoContactoFecha,
        googleEventId: actual.googleEventId,
        googleCalendarId: actual.googleCalendarId
      });
      await sincronizarEventoSeguimiento(db, presupuesto, usuarioId);

      const set = {
        estado,
        proximoContactoFecha,
        googleEventId: presupuesto.googleEventId,
        googleCalendarId: presupuesto.googleCalendarId,
        updatedAt: ahora
      };
      const seguimientoEntry = { fecha: ahora, estado, nota, usuarioNombre };
      await db.collection('presupuestos').updateOne(
        { _id: id },
        { $set: set, $push: { seguimiento: seguimientoEntry } }
      );
      if (actual.origenVisita && actual.origenVisita.visitaId) {
        await db.collection('visitas').updateOne({ _id: actual.origenVisita.visitaId }, { $set: { presupuestoComercialEstado: estado } });
        await sincronizarEstadoVisita(db, Object.assign({}, actual, { estado }));
      }
      return db.collection('presupuestos').findOne({ _id: id });
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Vincula este presupuesto a la venta en la que terminó convirtiéndose
// (ver admin-presupuestos.html / admin-ventas.html, botón "Convertir en
// venta"). No crea la venta acá — eso ya lo hizo POST /api/ventas con su
// propio circuito completo; esto solo deja la trazabilidad y pasa el
// presupuesto a "aprobado" si todavía no lo estaba.
// -----------------------------------------------------------------------
router.post('/:id/vincular-venta', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const ventaId = toObjectId(req.body && req.body.ventaId);
    if (!ventaId) throw err(400, 'Falta ventaId');
    const ventaNumero = req.body && req.body.ventaNumero ? Number(req.body.ventaNumero) : null;

    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const actual = await db.collection('presupuestos').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!actual) throw err(404, 'Presupuesto no encontrado');
      const venta = await db.collection('ventas').findOne(Object.assign({ _id: ventaId }, filtroOrg(req)));
      if (!venta) throw err(400, 'La venta indicada no existe (o no pertenece a esta organización)');

      const ahora = new Date();
      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      const set = {
        convertidoEnVentaId: ventaId,
        convertidoEnVentaNumero: ventaNumero || venta.numero,
        updatedAt: ahora
      };
      const push = {};
      if (actual.estado !== 'aprobado') {
        set.estado = 'aprobado';
        push.seguimiento = { fecha: ahora, estado: 'aprobado', nota: `Convertido en venta Nº ${ventaNumero || venta.numero}`, usuarioNombre };
      }
      const update = { $set: set };
      if (push.seguimiento) update.$push = { seguimiento: push.seguimiento };
      await db.collection('presupuestos').updateOne({ _id: id }, update);
      // La visita de origen se entera: su presupuesto quedó aprobado (antes quedaba con el estado viejo).
      if (actual.origenVisita && actual.origenVisita.visitaId) {
        await db.collection('visitas').updateOne({ _id: actual.origenVisita.visitaId }, { $set: { presupuestoComercialEstado: 'aprobado' } });
        await sincronizarEstadoVisita(db, Object.assign({}, actual, { estado: 'aprobado', convertidoEnVentaId: ventaId }));
      }
      // Los planes de tarjeta que se le ofrecieron al cliente quedan en la venta: al cobrar con Point / link se sugiere el que corresponda.
      if ((actual.planesTarjetaIds || []).length) await db.collection('ventas').updateOne({ _id: ventaId }, { $set: { planesSugeridosIds: actual.planesTarjetaIds } });
      return db.collection('presupuestos').findOne({ _id: id });
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.delete('/:id', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    await conReintento(async () => {
      const db = await getDb();
      const actual = await db.collection('presupuestos').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!actual) throw err(404, 'Presupuesto no encontrado');
      if (actual.convertidoEnVentaId) throw err(400, 'Este presupuesto ya se convirtió en una venta — no se puede borrar.');
      if (actual.googleEventId) {
        await googleCalendar.eliminarEvento(actual.googleEventId, actual.googleCalendarId);
      }
      await db.collection('presupuestos').deleteOne({ _id: id });
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Importar del cotizador (3/10/2026, pedido de Mato) — solo LEE la
// colección "cotizaciones" propia del cotizador (ver cotizador.js), de la
// tienda real de Tiendanube. No requiere el módulo 'cotizador' porque
// esto es de solo lectura y vive adentro de Presupuestos (módulo
// 'ventas').
// -----------------------------------------------------------------------
router.get('/cotizador/historial', authAdmin, async (req, res) => {
  try {
    const storeId = Number(process.env.TIENDA_REAL_STORE_ID);
    if (!storeId) throw err(500, 'TIENDA_REAL_STORE_ID no está configurada en el servidor');
    const lista = await conReintento(async () => {
      const db = await getDb();
      return db.collection('cotizaciones')
        .find({ store_id: storeId })
        .project({ cliente: 1, direccion: 1, fecha: 1, total: 1, tipoObraNombre: 1 })
        .sort({ fecha: -1 })
        .limit(200)
        .toArray();
    });
    res.json(lista);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/cotizador/:id', authAdmin, async (req, res) => {
  try {
    const storeId = Number(process.env.TIENDA_REAL_STORE_ID);
    if (!storeId) throw err(500, 'TIENDA_REAL_STORE_ID no está configurada en el servidor');
    const cotId = toObjectId(req.params.id);
    if (!cotId) throw err(400, 'id inválido');
    const doc = await conReintento(async () => {
      const db = await getDb();
      return db.collection('cotizaciones').findOne({ _id: cotId, store_id: storeId });
    });
    if (!doc) throw err(404, 'No se encontró esa cotización en el cotizador');
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Impresión / vista para compartir con el cliente — mismo estilo que el
// comprobante de venta, sin letra fiscal ni numeración AFIP (esto nunca
// es un comprobante fiscal).
// -----------------------------------------------------------------------
// Fotos de los productos en el presupuesto impreso (11/12/2026, pedido de Matias). Las fotos viven en Tiendanube (no en la base):
// se busca cada SKU en la tienda (skuTiendanube si está vinculado) y se usa la primera foto, en tamaño chico y embebida como
// data: URL para que salga también en el PDF de "Compartir"/"WhatsApp" (html2canvas no dibuja imágenes de otro dominio sin CORS).
// Caché en memoria 6 h por SKU (también los "sin foto"), y como mucho 5 s de espera en total: si Tiendanube tarda, sale sin fotos.
const cacheFotosTn = new Map();
const HORAS_CACHE_FOTO = 6;
function variantesChicasTn(src) {
  const out = [];
  const m = String(src).match(/^(.*)-(\d+)-(\d+)(\.\w+)(\?.*)?$/);
  if (m) out.push(m[1] + '-240-0' + m[4]);
  out.push(String(src));
  return out;
}
async function bajarComoDataUrl(url) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 3500);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) return null;
    const tipo = (r.headers.get('content-type') || '').split(';')[0];
    if (!/^image\//.test(tipo)) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 400 * 1024) return null;
    return 'data:' + tipo + ';base64,' + buf.toString('base64');
  } catch (e) { return null; } finally { clearTimeout(t); }
}
async function fotoDeSku(sku) {
  const k = String(sku).toLowerCase();
  const c = cacheFotosTn.get(k);
  if (c && Date.now() - c.t < HORAS_CACHE_FOTO * 3600e3) return c.foto;
  let foto = null;
  try {
    const info = await require('./cotizador').buscarProductoTiendanubePorSku(sku);
    const src = info && info.imagenes && info.imagenes[0];
    if (src) {
      for (const u of variantesChicasTn(src)) { foto = await bajarComoDataUrl(u); if (foto) break; }
      if (!foto) foto = src; // sin poder bajarla: al menos el link (se ve al imprimir)
    }
  } catch (e) { foto = null; }
  cacheFotosTn.set(k, { foto, t: Date.now() });
  return foto;
}
async function agregarFotosTiendanube(productos) {
  const lista = (productos || []).filter(p => p.skuTiendanube || p.sku);
  if (!lista.length) return;
  const trabajo = (async () => {
    for (let i = 0; i < lista.length; i += 5) {
      await Promise.all(lista.slice(i, i + 5).map(async p => { p.foto = await fotoDeSku(p.skuTiendanube || p.sku); }));
    }
  })();
  await Promise.race([trabajo, new Promise(r => setTimeout(r, 5000))]);
}

router.get('/:id/imprimir', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const presupuesto = await db.collection('presupuestos').findOne(Object.assign({ _id: id }, filtroOrg(req)));
      if (!presupuesto) throw err(404, 'Presupuesto no encontrado');
      const [org, cliente] = await Promise.all([
        db.collection('organizaciones').findOne({ _id: presupuesto.orgId }),
        presupuesto.clienteId ? db.collection('clientes').findOne({ _id: presupuesto.clienteId }) : null
      ]);
      const idsProd = (presupuesto.items || []).map(it => it.productoId).filter(Boolean);
      const productos = idsProd.length ? await db.collection('productos_catalogo').find({ _id: { $in: idsProd } }, { projection: { sku: 1, skuTiendanube: 1, unidad: 1, unidadesPorBulto: 1 } }).toArray() : [];
      return { presupuesto, org, cliente, productos };
    });
    if (req.query.fotos !== '0') await agregarFotosTiendanube(resultado.productos);
    const { presupuesto, org, cliente, productos } = resultado;
    const numeroDigitos = String(presupuesto.numero).padStart(5, '0');
    const mon = n => moneyImp(n, presupuesto.moneda);
    const UNIDAD_IMP = { m2: 'm²', ml: 'ml', kg: 'kg', litro: 'l', unidad: 'u.', paquete: 'paq.', jornal: 'jornal' };
    const prodPorId = {}; (productos || []).forEach(pr => { prodPorId[String(pr._id)] = pr; });
    const hayBultos = (presupuesto.items || []).some(it => { const pr = it.productoId && prodPorId[String(it.productoId)]; return pr && pr.unidadesPorBulto > 0; });
    const hayFotos = (productos || []).some(pr => pr.foto);
    const filas = (presupuesto.items || []).map(it => {
      const pr = it.productoId ? prodPorId[String(it.productoId)] : null;
      const unidad = pr && pr.unidad ? (UNIDAD_IMP[pr.unidad] || pr.unidad) : '';
      const bultos = pr && pr.unidadesPorBulto > 0 ? numImp(Math.round(it.cantidad / pr.unidadesPorBulto * 100) / 100) : '—';
      const subtotal = it.subtotal != null ? it.subtotal : (Number(it.cantidad) || 0) * (Number(it.precioUnitario) || 0);
      return `
      <tr>
        ${hayFotos ? `<td class="rm-foto">${pr && pr.foto ? `<img src="${escHtml(pr.foto)}" alt="" crossorigin="anonymous">` : ''}</td>` : ''}
        <td>${escHtml(it.sku || '—')}</td>
        <td>${escHtml(it.nombre)}${pr && pr.unidadesPorBulto > 0 ? `<br><span class="muted" style="font-size:11px">Rinde ${numImp(pr.unidadesPorBulto)} ${escHtml(unidad)} por bulto</span>` : ''}</td>
        <td class="num">${numImp(it.cantidad)}${unidad ? ' ' + escHtml(unidad) : ''}</td>
        ${hayBultos ? `<td class="num">${bultos}</td>` : ''}
        <td class="num">${mon(it.precioUnitario)}</td>
        <td class="num">${mon(subtotal)}</td>
      </tr>`;
    }).join('');
    // Descuento: primero el %, después el monto fijo (mismo orden que calcularTotal).
    const subtotalP = Number(presupuesto.subtotal) || 0;
    const descPorc = Number(presupuesto.descuentoPorcentaje) || 0;
    const descPorcMonto = descPorc ? round2(subtotalP * descPorc / 100) : 0;
    const descMonto = Number(presupuesto.descuentoMonto) || 0;
    const ivaClienteLabel = (cliente && cliente.categoriaFiscal && CATEGORIA_FISCAL_LABEL[cliente.categoriaFiscal]) || '';
    const planes = presupuesto.planesTarjeta || [];
    const headerHtml = encabezadoRemito(org, { numeroFmt: numeroDigitos, fecha: fechaLarga(presupuesto.fecha), titulo: 'PRESUPUESTO' });
    const bodyHtml = `
      <p class="rm-hola">Te acercamos el presupuesto que nos pediste. Cualquier consulta, estamos a disposición.</p>
      <div class="rm-tarjetas">
        <div class="rm-card">
          <h3>Cliente</h3>
          <div class="rm-cli">${escHtml(nombreCompletoCliente(cliente) || presupuesto.clienteNombre || '')}</div>
          <div class="rm-dato">
            ${cliente && cliente.cuit ? `<div><span>CUIT</span>${escHtml(cliente.cuit)}</div>` : ''}
            ${ivaClienteLabel ? `<div><span>IVA</span>${escHtml(ivaClienteLabel)}</div>` : ''}
            ${cliente && cliente.domicilio ? `<div><span>Domicilio</span>${escHtml(cliente.domicilio)}</div>` : ''}
            ${cliente && (cliente.localidad || cliente.provincia) ? `<div><span>Localidad</span>${escHtml([cliente.localidad, cliente.provincia].filter(Boolean).join(', '))}</div>` : ''}
            ${cliente && (cliente.celular || cliente.telefono) ? `<div><span>Teléfono</span>${escHtml([cliente.celular, cliente.telefono].filter(Boolean).join(' / '))}</div>` : ''}
            ${cliente && cliente.email ? `<div><span>Correo</span>${escHtml(cliente.email)}</div>` : ''}
          </div>
        </div>
        <div class="rm-card">
          <h3>Presupuesto</h3>
          <div class="rm-dato">
            <div><span>Fecha</span>${fechaLarga(presupuesto.fecha)}</div>
            ${presupuesto.vendedor ? `<div><span>Vendedor</span>${escHtml(presupuesto.vendedor)}</div>` : ''}
            <div><span>Moneda</span>${presupuesto.moneda === 'USD' ? 'Dólares' : 'Pesos'}</div>
            ${cliente && cliente.condicionPago ? `<div><span>Cond. de pago</span>${escHtml(cliente.condicionPago)}</div>` : ''}
          </div>
        </div>
      </div>
      <table class="rm-items">
        <thead><tr>${hayFotos ? '<th></th>' : ''}<th>Código</th><th>Producto</th><th class="num">Cantidad</th>${hayBultos ? '<th class="num">Bultos</th>' : ''}<th class="num">Precio unit.</th><th class="num">Subtotal</th></tr></thead>
        <tbody>${filas || `<tr><td colspan="${5 + (hayBultos ? 1 : 0) + (hayFotos ? 1 : 0)}" class="muted">Sin ítems</td></tr>`}</tbody>
      </table>
      <div class="rm-totales">
        ${descPorc || descMonto ? `<div><span>Subtotal</span><span>${mon(subtotalP)}</span></div>` : ''}
        ${descPorc ? `<div class="rm-desc"><span>Descuento ${numImp(descPorc)}%</span><span>-${mon(descPorcMonto)}</span></div>` : ''}
        ${descMonto ? `<div class="rm-desc"><span>Descuento</span><span>-${mon(descMonto)}</span></div>` : ''}
        <div class="rm-total"><span>Total${planes.length ? ' contado / transf.' : ''}</span><span>${mon(presupuesto.total)}</span></div>
      </div>
      ${planes.length ? `
      <div class="rm-sub-tit">Pagando con tarjeta</div>
      <table class="rm-items">
        <thead><tr><th>Plan</th><th class="num">Recargo</th><th class="num">Total con tarjeta</th><th class="num">Valor cuota</th></tr></thead>
        <tbody>${planes.map(pt => `<tr><td>${escHtml(pt.nombre)}${pt.cuotas > 1 ? ' · ' + pt.cuotas + ' cuotas' : ''}${pt.leyenda ? '<br><span class="muted">' + escHtml(pt.leyenda) + '</span>' : ''}</td><td class="num">${pt.recargoPorcentaje ? numImp(pt.recargoPorcentaje) + '% · ' + mon(pt.recargo) : '—'}</td><td class="num">${mon(pt.total)}</td><td class="num">${pt.cuotas > 1 ? mon(pt.valorCuota) : '—'}</td></tr>`).join('')}</tbody>
      </table>` : ''}
      ${presupuesto.observaciones ? `<div class="rm-obs"><strong>Observaciones:</strong> ${escHtml(presupuesto.observaciones).replace(/\n/g, '<br>')}</div>` : ''}
      ${org && org.condicionVenta ? `<div class="cmp-condicion-venta"><strong>Condición de venta:</strong><br>${escHtml(org.condicionVenta)}</div>` : ''}
      <p class="rm-nota">Este presupuesto no es un comprobante fiscal: es una propuesta comercial, sujeta a confirmación de stock y condiciones al momento de la venta.</p>
      <div class="rm-gracias">¡Gracias por elegirnos!</div>
    `;
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(paginaImprimible({
      titulo: `Presupuesto Nº ${numeroDigitos}`,
      org: org || { nombre: 'Organización' },
      headerHtml,
      bodyHtml,
      telefono: cliente ? (cliente.celular || cliente.telefono || '') : ''
    }));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ---------------------------------------------------------------------------
// Presupuesto de una VISITA (9/10/2026, pedido de Mato): cuando el vendedor arma el presupuesto a mano en la
// visita (sin cotizador), se crea acá UN solo presupuesto comercial enlazado a la visita, para no tener dos
// presupuestos distintos. Mientras esté "presupuestado" o "en seguimiento" y no se haya convertido en venta,
// cada cambio de la visita actualiza ESE mismo presupuesto; una vez aprobado/rechazado/convertido queda
// congelado y la visita solo muestra el vínculo.
// ---------------------------------------------------------------------------
async function sincronizarDesdeVisita(db, { visita, clienteId, clienteNombre, items, formasPago, notas, usuarioNombre }) {
  const orgId = visita.orgId;
  const itemsPres = items.map(it => {
    const nombre = [it.tipoTrabajo, it.descripcion].filter(Boolean).join(' — ');
    return { productoId: null, sku: null, nombre, cantidad: it.cantidad, precioUnitario: it.valor, subtotal: round2(it.cantidad * it.valor) };
  });
  const subtotal = round2(itemsPres.reduce((s, i) => s + i.subtotal, 0));
  const obs = [
    'Visita #' + visita.numero + (visita.cliente && visita.cliente.direccion ? ' — ' + visita.cliente.direccion : ''),
    notas ? 'Notas: ' + notas : '',
    (formasPago || []).length ? 'Formas de pago: ' + formasPago.map(f => `${f.nombre} (${f.tipo === 'recargo' ? '+' : '-'}${f.porcentaje}%) $${f.total}`).join(' · ') : ''
  ].filter(Boolean).join('\n');
  const ahora = new Date();
  const existente = visita.presupuestoComercialId ? await db.collection('presupuestos').findOne({ _id: visita.presupuestoComercialId }) : null;
  if (existente) {
    const abierto = ['presupuestado', 'en_seguimiento'].includes(existente.estado) && !existente.convertidoEnVentaId;
    if (!abierto) return { presupuestoId: existente._id, numero: existente.numero, estado: existente.estado, congelado: true };
    const totalNuevo = calcularTotal(subtotal, existente.descuentoPorcentaje || 0, existente.descuentoMonto || 0);
    const planesTarjeta = await calcularPlanesTarjeta(db, orgId, totalNuevo, existente.planesTarjetaIds);
    await db.collection('presupuestos').updateOne({ _id: existente._id }, { $set: { clienteId, clienteNombre, items: itemsPres, subtotal, total: totalNuevo, planesTarjeta, observaciones: obs, updatedAt: ahora } });
    return { presupuestoId: existente._id, numero: existente.numero, estado: existente.estado, actualizado: true };
  }
  const numero = await proximoNumeroPresupuesto(db, orgId);
  const doc = {
    numero, clienteId, clienteNombre, vendedor: visita.vendedorNombre || usuarioNombre || '', fecha: ahora, moneda: 'ARS', cotizacionDolar: null,
    items: itemsPres, descuentoPorcentaje: 0, descuentoMonto: 0, subtotal, total: subtotal, observaciones: obs,
    estado: 'presupuestado', seguimiento: [{ fecha: ahora, estado: 'presupuestado', nota: 'Creado desde la visita #' + visita.numero, usuarioNombre: usuarioNombre || '' }],
    proximoContactoFecha: null, googleEventId: null, googleCalendarId: null, origenCotizador: null,
    origenVisita: { visitaId: visita._id, numero: visita.numero, direccion: (visita.cliente && visita.cliente.direccion) || '' },
    convertidoEnVentaId: null, convertidoEnVentaNumero: null, usuarioId: null, usuarioNombre: usuarioNombre || '', orgId, createdAt: ahora, updatedAt: ahora
  };
  const r = await db.collection('presupuestos').insertOne(doc);
  return { presupuestoId: r.insertedId, numero, estado: 'presupuestado', creado: true };
}
router.sincronizarDesdeVisita = sincronizarDesdeVisita;

// Borrador generado por el bot de WhatsApp (Fase 2 del vendedor digital, 19/10/2026): presupuesto en estado "presupuestado" a nombre de un cliente
// que ya existe, con los precios de la lista de precios cargada en el catálogo. No compromete stock ni cuenta. Lo revisa y lo envía un asesor.
async function crearBorradorDesdeBot(db, { orgId, clienteId, items, observaciones, convId }) {
  const cliente = await db.collection('clientes').findOne({ _id: clienteId });
  if (!cliente) throw err(400, 'El cliente no existe.');
  const { items: itemsOk, subtotal } = await normalizarItemsPresupuesto(db, { orgId }, items);
  const numero = await proximoNumeroPresupuesto(db, orgId);
  const ahora = new Date();
  const doc = {
    numero, clienteId, clienteNombre: nombreCompletoCliente(cliente) || cliente.apellidoRazonSocial || cliente.nombre || '', vendedor: '', fecha: ahora, moneda: 'ARS', cotizacionDolar: null,
    items: itemsOk, descuentoPorcentaje: 0, descuentoMonto: 0, subtotal, total: subtotal, planesTarjetaIds: [], planesTarjeta: [], listaPrecioId: null, listaPrecioNombre: '',
    observaciones: normalizarTexto(observaciones), estado: 'presupuestado',
    seguimiento: [{ fecha: ahora, estado: 'presupuestado', nota: 'Borrador generado por el bot de WhatsApp: revisar antes de enviar', usuarioNombre: 'Bot de WhatsApp' }],
    proximoContactoFecha: null, googleEventId: null, googleCalendarId: null, origenCotizador: null, origenVisita: null, origenBot: { convId: convId || null },
    convertidoEnVentaId: null, convertidoEnVentaNumero: null, usuarioId: null, usuarioNombre: 'Bot de WhatsApp', orgId, createdAt: ahora, updatedAt: ahora
  };
  const r = await db.collection('presupuestos').insertOne(doc);
  doc._id = r.insertedId;
  return doc;
}
// Si el cliente cambia el pedido en el chat y nadie tocó todavía el borrador, se actualiza el mismo presupuesto (no se crea otro).
async function actualizarBorradorDesdeBot(db, presupuestoId, items) {
  const p = await db.collection('presupuestos').findOne({ _id: presupuestoId });
  if (!p || p.estado !== 'presupuestado' || p.convertidoEnVentaId || (p.seguimiento || []).length > 1 || !p.origenBot || p.usuarioNombre !== 'Bot de WhatsApp') return false;
  const { items: itemsOk, subtotal } = await normalizarItemsPresupuesto(db, { orgId: p.orgId }, items);
  const ahora = new Date();
  await db.collection('presupuestos').updateOne({ _id: presupuestoId }, { $set: { items: itemsOk, subtotal, total: subtotal, updatedAt: ahora } });
  return true;
}
router.crearBorradorDesdeBot = crearBorradorDesdeBot;
router.actualizarBorradorDesdeBot = actualizarBorradorDesdeBot;


// Sincroniza con el panel de Presupuestos el presupuesto de UNA visita, sea manual o armado con el cotizador (15/10/2026, pedido de
// Mato: "los presupuestos de visitas me deberían salir también en el panel de presupuestos"). Crea o actualiza el presupuesto enlazado
// y deja el vínculo en la visita. Devuelve null si la visita no tiene nada para presupuestar.
async function sincronizarVisitaCompleta(db, visita) {
  const p = visita && visita.presupuesto;
  if (!p) return null;
  let items = [];
  if (p.tipo === 'manual') {
    items = (p.items || []).slice();
  } else if (p.tipo === 'cotizador') {
    let cots = Array.isArray(p.cotizaciones) ? p.cotizaciones : (p.cotizacionId ? [{ cotizacionId: p.cotizacionId, storeId: p.storeId, tipoObraNombre: p.tipoObraNombre, baseTotal: p.baseTotal }] : []);
    for (const c of cots) {
      let base = Number(c.baseTotal) || 0;
      if (!(base > 0) && c.cotizacionId) {
        const cot = await db.collection('cotizaciones').findOne({ _id: c.cotizacionId, store_id: Number(c.storeId) }).catch(() => null);
        base = cot ? Number(cot.total) || 0 : 0;
      }
      items.push({ tipoTrabajo: 'Cotización ' + (c.tipoObraNombre || 'del cotizador'), descripcion: '', cantidad: 1, valor: base });
    }
    items = items.concat(Array.isArray(p.itemsExtra) ? p.itemsExtra : []);
  }
  items = items.filter(it => it && it.tipoTrabajo && Number(it.cantidad) > 0);
  if (!items.length) return null;
  const { clienteParaVisita } = require('./clienteVinculo');
  const cli = await clienteParaVisita(db, visita.orgId, visita.cliente);
  const cl = await db.collection('clientes').findOne({ _id: cli.clienteId }, { projection: { apellidoRazonSocial: 1, nombre: 1 } });
  const pc = await sincronizarDesdeVisita(db, {
    visita, clienteId: cli.clienteId,
    clienteNombre: (cl && [cl.apellidoRazonSocial, cl.nombre].filter(Boolean).join(' ').trim()) || String((visita.cliente && visita.cliente.nombre) || ''),
    items: items.map(it => ({ tipoTrabajo: it.tipoTrabajo, descripcion: it.descripcion || '', cantidad: Number(it.cantidad), valor: Number(it.valor) || 0 })),
    formasPago: p.formasPago || [], notas: p.notas || '', usuarioNombre: visita.vendedorNombre || ''
  });
  await db.collection('visitas').updateOne({ _id: visita._id }, { $set: {
    presupuestoComercialId: pc.presupuestoId, presupuestoComercialNumero: pc.numero, presupuestoComercialEstado: pc.estado, presupuestoComercialCongelado: !!pc.congelado
  }, $unset: { presupuestoComercialError: '' } });
  return pc;
}
router.sincronizarVisitaCompleta = sincronizarVisitaCompleta;
router.sincronizarEstadoVisita = sincronizarEstadoVisita;
// Una sola vez: pone al día el estado de las visitas ya existentes según su presupuesto (aprobado / convertido en venta => vendida).
router.ponerAlDiaEstadosVisitas = async function () {
  const db = await getDb();
  const marca = await db.collection('config_general').findOne({ clave: 'estadosVisitasPorPresupuesto' });
  if (marca) return { omitido: true };
  const lista = await db.collection('presupuestos').find({ 'origenVisita.visitaId': { $exists: true }, $or: [{ estado: 'aprobado' }, { convertidoEnVentaId: { $exists: true, $ne: null } }] }).toArray();
  let n = 0;
  for (const pr of lista) { try { if (await sincronizarEstadoVisita(db, pr)) n++; } catch (e) { console.log('estados visitas:', e.message); } }
  await db.collection('config_general').updateOne({ clave: 'estadosVisitasPorPresupuesto' }, { $set: { clave: 'estadosVisitasPorPresupuesto', hecho: new Date(), actualizadas: n } }, { upsert: true });
  console.log('Estados de visitas puestos al día según su presupuesto:', n);
  return { actualizadas: n };
};

// Trae al panel los presupuestos de visitas que todavía no tienen su presupuesto enlazado (los cargados antes de esta función).
router.post('/sincronizar-visitas', authAdmin, async (req, res) => {
  try {
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const visitas = await db.collection('visitas').find(Object.assign({
        presupuesto: { $ne: null }, estado: { $ne: 'cancelada' },
        $or: [{ presupuestoComercialId: { $exists: false } }, { presupuestoComercialId: null }]
      }, filtroOrg(req))).toArray();
      let creados = 0, sinItems = 0; const errores = [];
      for (const v of visitas) {
        try {
          const pc = await sincronizarVisitaCompleta(db, v);
          if (!pc) { sinItems++; continue; }
          if (pc.creado) {
            creados++;
            if (['vendido', 'instalado'].includes(v.estado)) {
              await db.collection('presupuestos').updateOne({ _id: pc.presupuestoId }, { $set: { estado: 'aprobado' }, $push: { seguimiento: { fecha: new Date(), estado: 'aprobado', nota: 'La visita figura como ' + v.estado, usuarioNombre: '' } } });
              await db.collection('visitas').updateOne({ _id: v._id }, { $set: { presupuestoComercialEstado: 'aprobado' } });
            }
          }
        } catch (e) { errores.push('Visita #' + v.numero + ': ' + e.message); }
      }
      // Pone al día el estado de TODAS las visitas según su presupuesto (aprobado / convertido en venta => vendida).
      let estadosActualizados = 0;
      const conPres = await db.collection('presupuestos').find(Object.assign({ 'origenVisita.visitaId': { $exists: true } }, filtroOrg(req))).toArray();
      for (const pr of conPres) { try { if (await sincronizarEstadoVisita(db, pr)) estadosActualizados++; } catch (e) { errores.push('Presupuesto #' + pr.numero + ': ' + e.message); } }
      return { revisadas: visitas.length, creados, sinItems, estadosActualizados, errores };
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;
