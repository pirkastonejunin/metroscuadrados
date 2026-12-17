// ---------------------------------------------------------------------------
// Tablero comercial (7/10/2026, pedido de Mato) — pantalla de inicio por rol.
//
// Muestra el embudo completo con % de efectividad entre etapas:
//   CRM (oportunidades cargadas) -> Visitas generadas -> Presupuestos
//   cargados -> Ventas realizadas.
// Cada etapa cuenta lo que se CARGÓ dentro del período elegido (fecha de
// alta), no una cohorte: es lo que cada persona ve que hizo en el rango.
//   - CRM:          oportunidades (cualquier estado), por createdAt.
//   - Visitas:      visitas no canceladas, por createdAt.
//   - Presupuestos: todos los presupuestos (también rechazados), por createdAt.
//   - Ventas:       ventas no anuladas, por createdAt.
//
// Quién ve qué:
//   - Administrador y cualquier rol con el módulo 'tablero': TODO el equipo
//     de la sucursal (organización) activa, con la opción de filtrar por
//     vendedor (CRM y visitas por el vendedor; presupuestos y ventas por el
//     usuario vinculado a ese vendedor).
//
// Integración (server.js):  app.use('/api/tablero', require('./tablero'));
// ---------------------------------------------------------------------------

const express = require('express');
const { MongoClient, ObjectId } = require('mongodb');
const { authUsuario, resolverOrg, filtroOrg } = require('./usuarios');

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

function toObjectId(id) { try { return id ? new ObjectId(String(id)) : null; } catch (e) { return null; } }
function err(status, message) { return Object.assign(new Error(message), { status }); }
function responder(res, e) { res.status(e.status || 500).json({ error: e.message || 'Error' }); }

const authTablero = [authUsuario, resolverOrg, (req, res, next) => {
  const r = req.usuario.rol;
  if (!(r.protegido || (r.modulos || []).includes('tablero'))) {
    return res.status(403).json({ error: 'Tu usuario no tiene acceso al tablero. Pedile a un administrador que te lo habilite.' });
  }
  next();
}];

// "YYYY-MM-DD" -> inicio/fin de ese día en Argentina (UTC-3, sin horario de verano).
function inicioDia(s) { return new Date(s + 'T00:00:00.000-03:00'); }
function finDia(s) { return new Date(s + 'T23:59:59.999-03:00'); }
function fechaAR(d) {
  const x = new Date(d.getTime() - 3 * 3600e3);
  return x.getUTCFullYear() + '-' + String(x.getUTCMonth() + 1).padStart(2, '0') + '-' + String(x.getUTCDate()).padStart(2, '0');
}
function validarFecha(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(inicioDia(s).getTime()); }

// Notas de crédito/débito: la nota de crédito RESTA (total y m2), la de débito SUMA; ninguna de las dos cuenta como "venta"
// en las cantidades (embudo, ticket promedio, cantidad de ventas).
const ES_NOTA = { $in: ['nota_credito', 'nota_debito'] };
const SIGNO_NC = { $cond: [{ $eq: ['$tipoComprobante', 'nota_credito'] }, -1, 1] };
const SIN_NOTAS = { tipoComprobante: { $nin: ['nota_credito', 'nota_debito'] } };

function pct(parte, total) {
  if (!total) return null;
  return Math.round((parte / total) * 1000) / 10; // un decimal
}

// A quién se atribuye lo que se cuenta, según el filtro de vendedor.
async function resolverAlcance(db, req) {
  const avisos = [];
  let vendedorId = null;      // ObjectId del vendedor (CRM y visitas)
  let usuarios = null;        // [{_id, nombre}] que cargaron presupuestos y ventas
  let alcance = 'todo';
  const vf = req.query.vendedorId ? toObjectId(req.query.vendedorId) : null;
  if (req.query.vendedorId && !vf) throw err(400, 'vendedorId inválido');
  if (vf) {
    alcance = 'vendedor';
    vendedorId = vf;
    usuarios = await db.collection('usuarios').find({ vendedorId: vf }).project({ nombre: 1 }).toArray();
    if (!usuarios.length) avisos.push('Ese vendedor no tiene un usuario vinculado: presupuestos y ventas figuran en 0.');
  }
  const filtroVend = vendedorId ? { vendedorId } : {};
  const filtroUsr = alcance === 'todo' ? {}
    : { $or: [{ usuarioId: { $in: (usuarios || []).map(u => u._id) } }, { usuarioId: { $exists: false }, usuarioNombre: { $in: (usuarios || []).map(u => u.nombre) } }] };
  if (alcance !== 'todo' && !(usuarios || []).length) filtroUsr.$or = [{ _id: null }];
  return { alcance, vendedorId, usuarios, filtroVend, filtroUsr, avisos };
}

function rangoDe(req) {
  const hoy = fechaAR(new Date());
  const desdeS = req.query.desde || hoy.slice(0, 8) + '01';
  const hastaS = req.query.hasta || hoy;
  if (!validarFecha(desdeS) || !validarFecha(hastaS)) throw err(400, 'Las fechas tienen que tener el formato AAAA-MM-DD.');
  if (desdeS > hastaS) throw err(400, 'La fecha "desde" no puede ser posterior a "hasta".');
  return { desdeS, hastaS, rango: { $gte: inicioDia(desdeS), $lte: finDia(hastaS) } };
}

router.get('/embudo', authTablero, async (req, res) => {
  try {
    const { desdeS, hastaS, rango } = rangoDe(req);
    const avisos = [];

    const out = await conReintento(async () => {
      const db = await getDb();
      const org = filtroOrg(req);
      const { alcance, vendedorId, usuarios, filtroVend, filtroUsr, avisos: av } = await resolverAlcance(db, req);
      avisos.push(...av);
      const sinVinculo = false;

      const [crm, visitas, presupuestos, ventas] = await Promise.all([
        sinVinculo ? 0 : db.collection('oportunidades').countDocuments(Object.assign({}, org, filtroVend, { createdAt: rango })),
        sinVinculo ? 0 : db.collection('visitas').countDocuments(Object.assign({}, org, filtroVend, { estado: { $ne: 'cancelada' }, createdAt: rango })),
        db.collection('presupuestos').countDocuments(Object.assign({}, org, filtroUsr, { createdAt: rango })),
        db.collection('ventas').countDocuments(Object.assign({}, org, filtroUsr, SIN_NOTAS, { estado: { $ne: 'anulada' }, createdAt: rango }))
      ]);
      return { crm, visitas, presupuestos, ventas, alcance, vendedorId: vendedorId ? String(vendedorId) : null };
    });

    const etapas = [
      { clave: 'crm', titulo: 'Datos en el CRM', cantidad: out.crm, pctAnterior: null },
      { clave: 'visitas', titulo: 'Visitas generadas', cantidad: out.visitas, pctAnterior: pct(out.visitas, out.crm) },
      { clave: 'presupuestos', titulo: 'Presupuestos cargados', cantidad: out.presupuestos, pctAnterior: pct(out.presupuestos, out.visitas) },
      { clave: 'ventas', titulo: 'Ventas realizadas', cantidad: out.ventas, pctAnterior: pct(out.ventas, out.presupuestos) }
    ];
    res.json({
      desde: desdeS, hasta: hastaS, alcance: out.alcance, vendedorId: out.vendedorId, avisos,
      etapas, efectividadTotal: pct(out.ventas, out.presupuestos),
      efectividadVisitas: pct(out.visitas, out.crm)
    });
  } catch (e) { responder(res, e); }
});

// Vendedores de la sucursal activa, para el filtro.
router.get('/vendedores', authTablero, async (req, res) => {
  try {
    const lista = await conReintento(async () => (await getDb()).collection('visitas_vendedores').find(filtroOrg(req)).project({ nombre: 1 }).sort({ nombre: 1 }).toArray());
    res.json(lista.map(v => ({ _id: String(v._id), nombre: v.nombre })));
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Unidades vendidas por rubro (7/10/2026, pedido de Mato): el tablero muestra
// SOLO los rubros que el administrador dejó preseteados para la sucursal
// (colección tablero_config, clave 'rubros'). Suma la cantidad de los ítems de
// ventas no anuladas del período (cantidad en la unidad de cada producto: m2,
// unidades, etc.), con el mismo filtro de vendedor que el embudo.
// ---------------------------------------------------------------------------
async function rubrosConfigurados(db, req) {
  const doc = await db.collection('tablero_config').findOne(Object.assign({ clave: 'rubros' }, filtroOrg(req)));
  return (doc && Array.isArray(doc.rubros)) ? doc.rubros : [];
}

// Rubro/subrubro de cada ítem vendido (27/11/2026, pedido de Mato: "pisos me figura en cero y se vendieron bastantes"). Antes solo se
// miraba el producto vinculado por productoId y se comparaba el texto exacto del rubro: los ítems sin vínculo (cargados a mano, de Tiendanube
// o migrados) y los rubros escritos distinto ("Pisos" / "PISOS " / "Pisos vinílicos") quedaban en 0. Ahora: 1) producto por productoId,
// 2) si no hay, producto de la misma sucursal con el mismo SKU, 3) se compara sin mayúsculas, tildes ni espacios de más, y un producto
// cuenta para el rubro elegido si coincide su rubro O su subrubro.
// 17/12/2026: el catálogo es compartido entre sucursales, así que el SKU se busca en todo el catálogo (antes solo en la misma sucursal
// de la venta, y las ventas de Pirka/Factory sin vínculo quedaban afuera).
function etapasRubroItem() {
  return [
    { $lookup: { from: 'productos_catalogo', localField: 'items.productoId', foreignField: '_id', as: 'prod' } },
    { $lookup: { from: 'productos_catalogo', let: { s: { $ifNull: ['$items.sku', ''] }, o: '$orgId' },
      pipeline: [{ $match: { $expr: { $and: [{ $gt: [{ $strLenCP: '$$s' }, 0] }, { $eq: ['$sku', '$$s'] }] } } }, { $project: { rubro: 1, subrubro: 1 } }, { $limit: 1 }], as: 'prodSku' } },
    { $addFields: { pr: { $ifNull: [{ $arrayElemAt: ['$prod', 0] }, { $arrayElemAt: ['$prodSku', 0] }] } } },
    { $addFields: { rubro: { $ifNull: ['$pr.rubro', ''] }, subrubro: { $ifNull: ['$pr.subrubro', ''] } } }
  ];
}
function claveRubro(t) { return String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim(); }

// Todas las formas en que está escrito un rubro/subrubro en el catálogo que equivalen a la clave dada (para filtrar en el detalle).
async function variantesRubro(db, clave, campo) {
  const usados = await db.collection('productos_catalogo').distinct(campo, { [campo]: { $nin: [null, ''] } });
  return usados.filter(x => claveRubro(x) === clave);
}
router.get('/rubros', authTablero, async (req, res) => {
  try {
    const { desdeS, hastaS, rango } = rangoDe(req);
    const out = await conReintento(async () => {
      const db = await getDb();
      const elegidos = await rubrosConfigurados(db, req);
      if (!elegidos.length) return [];
      const { filtroUsr } = await resolverAlcance(db, req);
      const filas = await db.collection('ventas').aggregate([
        { $match: Object.assign({}, filtroOrg(req), filtroUsr, { estado: { $ne: 'anulada' }, createdAt: rango }) },
        { $unwind: '$items' },
        ...etapasRubroItem(),
        { $group: { _id: { rubro: '$rubro', subrubro: '$subrubro' }, unidades: { $sum: { $multiply: ['$items.cantidad', SIGNO_NC] } } } }
      ]).toArray();
      const mapa = {};
      for (const f of filas) {
        const kr = claveRubro(f._id.rubro), ks = claveRubro(f._id.subrubro);
        for (const e of elegidos) { const ke = claveRubro(e); if (ke && (ke === kr || ke === ks)) mapa[e] = (mapa[e] || 0) + f.unidades; }
      }
      return elegidos.map(r => ({ rubro: r, unidades: Math.round((mapa[r] || 0) * 100) / 100 }));
    });
    res.json({ desde: desdeS, hasta: hastaS, rubros: out });
  } catch (e) { responder(res, e); }
});

// Rubros disponibles + los elegidos. Editar: solo administrador (rol protegido).
router.get('/rubros-config', authTablero, async (req, res) => {
  try {
    const r = await conReintento(async () => {
      const db = await getDb();
      const org = filtroOrg(req);
      const [base, usados, elegidos] = await Promise.all([
        db.collection('productos_rubros_base').find(org).project({ nombre: 1 }).toArray(),
        db.collection('productos_catalogo').distinct('rubro', Object.assign({ activo: { $ne: false }, rubro: { $nin: [null, ''] } }, org)),
        rubrosConfigurados(db, req)
      ]);
      const set = new Set([...base.map(b => b.nombre), ...usados, ...elegidos].filter(Boolean));
      return { elegidos, disponibles: [...set].sort((a, b) => a.localeCompare(b, 'es')) };
    });
    res.json(Object.assign(r, { puedeEditar: !!req.usuario.rol.protegido }));
  } catch (e) { responder(res, e); }
});

router.put('/rubros-config', authTablero, async (req, res) => {
  try {
    if (!req.usuario.rol.protegido) throw err(403, 'Solo un administrador puede elegir los rubros del tablero.');
    const lista = Array.isArray(req.body && req.body.rubros) ? req.body.rubros : null;
    if (!lista) throw err(400, 'Falta la lista de rubros.');
    const rubros = [...new Set(lista.map(x => String(x || '').trim()).filter(Boolean))].slice(0, 30);
    await conReintento(async () => {
      const db = await getDb();
      await db.collection('tablero_config').updateOne(
        Object.assign({ clave: 'rubros' }, filtroOrg(req)),
        { $set: { rubros, updatedAt: new Date(), updatedBy: req.usuario._id } },
        { upsert: true }
      );
    });
    res.json({ elegidos: rubros });
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Informes del tablero (7/10/2026, pedido de Mato): el administrador elige qué
// informes se muestran en la pantalla de inicio de cada sucursal. Por defecto
// están todos activos; se guarda solo la lista de los desactivados.
// "facturacion" además exige el módulo tablero_facturacion en el rol del
// usuario (compara todas sus sucursales): 'permitido' lo informa al frontend.
// ---------------------------------------------------------------------------
const WIDGETS = [
  { clave: 'embudo', titulo: 'Embudo comercial' },
  { clave: 'ventas', titulo: 'Ventas del período' },
  { clave: 'rubros', titulo: 'Unidades vendidas por rubro' },
  { clave: 'produccion', titulo: 'Producción' },
  { clave: 'facturacion', titulo: 'Facturación por sucursal' }
];
async function widgetsDesactivados(db, req) {
  const c = await db.collection('tablero_config').findOne(Object.assign({ clave: 'widgets' }, filtroOrg(req)));
  return (c && Array.isArray(c.desactivados)) ? c.desactivados : [];
}
router.get('/widgets', authTablero, async (req, res) => {
  try {
    const off = await conReintento(async () => widgetsDesactivados(await getDb(), req));
    const r = req.usuario.rol;
    const puedeFact = !!(r.protegido || (r.modulos || []).includes('tablero_facturacion'));
    res.json({
      puedeEditar: !!r.protegido,
      widgets: WIDGETS.map(w => ({ clave: w.clave, titulo: w.titulo, activo: !off.includes(w.clave), permitido: w.clave === 'facturacion' ? puedeFact : true }))
    });
  } catch (e) { responder(res, e); }
});
router.put('/widgets', authTablero, async (req, res) => {
  try {
    if (!req.usuario.rol.protegido) throw err(403, 'Solo un administrador puede elegir los informes del tablero.');
    const activos = Array.isArray(req.body && req.body.activos) ? req.body.activos.map(String) : null;
    if (!activos) throw err(400, 'Falta la lista de informes activos.');
    const desactivados = WIDGETS.map(w => w.clave).filter(k => !activos.includes(k));
    await conReintento(async () => {
      const db = await getDb();
      await db.collection('tablero_config').updateOne(
        Object.assign({ clave: 'widgets' }, filtroOrg(req)),
        { $set: { desactivados: desactivados, updatedAt: new Date(), updatedBy: req.usuario._id } },
        { upsert: true }
      );
    });
    res.json({ desactivados });
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Promedios de venta (7/10/2026, pedido de Mato): ticket promedio en $ y m2
// promedio por venta, del mismo período/vendedor que el embudo.
//   - Ticket promedio: total de las ventas no anuladas / cantidad de ventas.
//     Es el total tal como figura en la venta (con IVA y descuentos); las
//     ventas en USD se pasan a pesos con la cotización guardada en la venta.
//   - m2 promedio: m2 vendidos (ítems de productos con unidad m2) / ventas
//     que tienen al menos un ítem en m2 (las ventas sin m2 no diluyen el dato).
// ---------------------------------------------------------------------------
router.get('/promedios', authTablero, async (req, res) => {
  try {
    const { desdeS, hastaS, rango } = rangoDe(req);
    const out = await conReintento(async () => {
      const db = await getDb();
      const { filtroUsr } = await resolverAlcance(db, req);
      const match = Object.assign({}, filtroOrg(req), filtroUsr, { estado: { $ne: 'anulada' }, createdAt: rango });
      const [tk, m2] = await Promise.all([
        db.collection('ventas').aggregate([
          { $match: match },
          { $group: { _id: null, ventas: { $sum: { $cond: [{ $in: ['$tipoComprobante', ['nota_credito', 'nota_debito']] }, 0, 1] } },
              total: { $sum: { $multiply: [{ $ifNull: ['$total', 0] }, { $cond: [{ $eq: ['$moneda', 'USD'] }, { $ifNull: ['$cotizacionDolar', 1] }, 1] }, SIGNO_NC] } } } }
        ]).toArray(),
        db.collection('ventas').aggregate([
          { $match: match },
          { $unwind: '$items' },
          { $lookup: { from: 'productos_catalogo', localField: 'items.productoId', foreignField: '_id', as: 'prod' } },
          { $match: { 'prod.0.unidad': 'm2' } },
          { $group: { _id: '$_id', nota: { $first: '$tipoComprobante' }, m2: { $sum: { $multiply: ['$items.cantidad', SIGNO_NC] } } } },
          { $group: { _id: null, ventas: { $sum: { $cond: [{ $in: ['$nota', ['nota_credito', 'nota_debito']] }, 0, 1] } }, m2: { $sum: '$m2' } } }
        ]).toArray()
      ]);
      const t = tk[0] || { ventas: 0, total: 0 }, m = m2[0] || { ventas: 0, m2: 0 };
      return {
        ventas: t.ventas, totalVendido: Math.round(t.total * 100) / 100,
        ticketPromedio: t.ventas ? Math.round(t.total / t.ventas * 100) / 100 : null,
        ventasConM2: m.ventas, m2Total: Math.round(m.m2 * 100) / 100,
        m2Promedio: m.ventas ? Math.round(m.m2 / m.ventas * 100) / 100 : null
      };
    });
    res.json(Object.assign({ desde: desdeS, hasta: hastaS }, out));
  } catch (e) { responder(res, e); }
});

// Serie diaria de ventas (gráfico del tablero): por día argentino, cantidad y
// total en $ (USD pasado a pesos), mismo período/vendedor que el embudo.
router.get('/serie', authTablero, async (req, res) => {
  try {
    const { desdeS, hastaS, rango } = rangoDe(req);
    const filas = await conReintento(async () => {
      const db = await getDb();
      const { filtroUsr } = await resolverAlcance(db, req);
      return db.collection('ventas').aggregate([
        { $match: Object.assign({}, filtroOrg(req), filtroUsr, { estado: { $ne: 'anulada' }, createdAt: rango }) },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '-03:00' } }, ventas: { $sum: { $cond: [{ $in: ['$tipoComprobante', ['nota_credito', 'nota_debito']] }, 0, 1] } },
            total: { $sum: { $multiply: [{ $ifNull: ['$total', 0] }, { $cond: [{ $eq: ['$moneda', 'USD'] }, { $ifNull: ['$cotizacionDolar', 1] }, 1] }, SIGNO_NC] } } } }
      ]).toArray();
    });
    const mapa = {}; filas.forEach(f => { mapa[f._id] = { ventas: f.ventas, total: Math.round(f.total) }; });
    const dias = [];
    for (let d = inicioDia(desdeS), n = 0; fechaAR(d) <= hastaS && n < 400; d = new Date(d.getTime() + 864e5), n++) {
      const k = fechaAR(d); dias.push({ dia: k, ventas: (mapa[k] || {}).ventas || 0, total: (mapa[k] || {}).total || 0 });
    }
    res.json({ desde: desdeS, hasta: hastaS, dias });
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Producción (7/10/2026, pedido de Mato): m2 producidos y productos más
// producidos en el período, de la carga diaria de fábrica
// (costos_produccion_diaria, ver costos.js). No depende del filtro de
// vendedor (la producción es de la sucursal). m2 = ítems cuya cantidad
// convertida está en m2; los productos por unidad/paquete se cuentan aparte.
// El ranking de más producidos es solo de productos en m2, ordenado por m2
// (pedido de Mato: "quiero por m2"); lo que se mide por unidad no entra.
// ---------------------------------------------------------------------------
router.get('/produccion', authTablero, async (req, res) => {
  try {
    const { desdeS, hastaS } = rangoDe(req);
    const out = await conReintento(async () => {
      const db = await getDb();
      const match = Object.assign({}, filtroOrg(req), { fecha: { $gte: desdeS, $lte: hastaS } });
      const docs = await db.collection('costos_produccion_diaria').find(match).project({ fecha: 1, items: 1 }).toArray();
      const porDia = {}, porProd = {};
      let m2Total = 0, paquetes = 0, unidadesTotal = 0, paquetesSueltos = 0;
      for (const d of docs) {
        for (const it of (d.items || [])) {
          const paq = Number(it.paquetes) || 0, cant = Number(it.cantidadConvertida) || 0, u = it.unidadConvertida || 'paquete';
          if (!paq && !cant) continue;
          paquetes += paq;
          if (u === 'm2') { m2Total += cant; porDia[d.fecha] = (porDia[d.fecha] || 0) + cant; }
          else if (u === 'unidad') unidadesTotal += cant;
          else paquetesSueltos += paq; // sin rendimiento configurado: queda en paquetes (antes no figuraba en la tarjeta)
          const k = String(it.productoId || it.sku || it.nombre);
          const p = porProd[k] || (porProd[k] = { nombre: it.nombre || it.sku || 'Sin nombre', sku: it.sku || null, unidad: u, paquetes: 0, cantidad: 0 });
          p.paquetes += paq; p.cantidad += cant;
        }
      }
      const dias = [];
      for (let d = inicioDia(desdeS), n = 0; fechaAR(d) <= hastaS && n < 400; d = new Date(d.getTime() + 864e5), n++) {
        const k = fechaAR(d); dias.push({ dia: k, m2: Math.round((porDia[k] || 0) * 100) / 100 });
      }
      const top = Object.values(porProd).filter(p => p.unidad === 'm2').sort((a, b) => b.cantidad - a.cantidad).slice(0, 6)
        .map(p => ({ nombre: p.nombre, sku: p.sku, unidad: p.unidad, paquetes: Math.round(p.paquetes * 100) / 100, cantidad: Math.round(p.cantidad * 100) / 100 }));
      // Lo que no se mide en m² (por unidad o en paquetes) también es producción real: se muestra aparte, no entra en m² ni en el gráfico diario.
      const otros = Object.values(porProd).filter(p => p.unidad !== 'm2').sort((a, b) => b.cantidad - a.cantidad).slice(0, 6)
        .map(p => ({ nombre: p.nombre, sku: p.sku, unidad: p.unidad, paquetes: Math.round(p.paquetes * 100) / 100, cantidad: Math.round(p.cantidad * 100) / 100 }));
      return { m2Total: Math.round(m2Total * 100) / 100, unidadesTotal: Math.round(unidadesTotal * 100) / 100, paquetesSueltos: Math.round(paquetesSueltos * 100) / 100, paquetes: Math.round(paquetes * 100) / 100, diasConProduccion: docs.length, dias, top, otros };
    });
    res.json(Object.assign({ desde: desdeS, hasta: hastaS }, out));
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Detalle de un dato del tablero (10/2026, pedido de Mato: "si clickeo en algún dato que me traiga el
// detalle"). Devuelve la lista de registros que componen el número, con el mismo período, sucursal y
// vendedor que el tablero.  GET /detalle?tipo=crm|visitas|presupuestos|ventas|ventas_m2|rubro|produccion
//   opcionales: dia=AAAA-MM-DD (acota a un día), rubro=..., producto=... (producción)
// ---------------------------------------------------------------------------
const LIMITE_DETALLE = 300;
router.get('/detalle', authTablero, async (req, res) => {
  try {
    const { desdeS, hastaS, rango: rangoBase } = rangoDe(req);
    const tipo = String(req.query.tipo || '');
    const dia = req.query.dia;
    if (dia && !validarFecha(dia)) throw err(400, 'Día inválido.');
    const rango = dia ? { $gte: inicioDia(dia), $lte: finDia(dia) } : rangoBase;
    const out = await conReintento(async () => {
      const db = await getDb(); const org = filtroOrg(req);
      const { filtroVend, filtroUsr } = await resolverAlcance(db, req);
      const nombreCli = c => (c && (c.nombre || c.apellidoRazonSocial || c.razonSocial)) || (typeof c === 'string' ? c : '');
      const ars = v => Math.round((v.total || 0) * (v.moneda === 'USD' ? (v.cotizacionDolar || 1) : 1) * (v.tipoComprobante === 'nota_credito' ? -1 : 1)); // la nota de crédito resta
      if (tipo === 'crm') {
        const docs = await db.collection('oportunidades').find(Object.assign({}, org, filtroVend, { createdAt: rango })).sort({ createdAt: -1 }).limit(LIMITE_DETALLE + 1).toArray();
        return { titulo: 'Datos en el CRM', columnas: ['Fecha', 'N°', 'Cliente', 'Vendedor', 'Estado'], filas: docs.map(d => ({ id: String(d._id), href: '/admin-visitas.html?abrir=crm-' + d._id, celdas: [fechaAR(d.createdAt), '#' + d.numero, nombreCli(d.cliente), d.vendedorNombre || '', d.estado || ''] })) };
      }
      if (tipo === 'visitas') {
        const docs = await db.collection('visitas').find(Object.assign({}, org, filtroVend, { estado: { $ne: 'cancelada' }, createdAt: rango })).sort({ createdAt: -1 }).limit(LIMITE_DETALLE + 1).toArray();
        return { titulo: 'Visitas generadas', columnas: ['Fecha', 'N°', 'Cliente', 'Vendedor', 'Estado'], filas: docs.map(d => ({ id: String(d._id), href: '/admin-visitas.html?abrir=visita-' + d._id, celdas: [fechaAR(d.createdAt), '#' + d.numero, nombreCli(d.cliente), d.vendedorNombre || '', d.estado || ''] })) };
      }
      if (tipo === 'presupuestos') {
        const docs = await db.collection('presupuestos').find(Object.assign({}, org, filtroUsr, { createdAt: rango })).sort({ createdAt: -1 }).limit(LIMITE_DETALLE + 1).toArray();
        return { titulo: 'Presupuestos cargados', columnas: ['Fecha', 'N°', 'Cliente', 'Vendedor', 'Estado', 'Total'], numericas: [5], filas: docs.map(d => ({ id: String(d._id), href: '/admin-presupuestos.html?abrir=' + d._id, celdas: [fechaAR(d.createdAt), '#' + d.numero, d.clienteNombre || '', d.vendedor || d.usuarioNombre || '', d.estado || '', ars(d)] })), monto: true };
      }
      if (tipo === 'ventas' || tipo === 'ventas_m2' || tipo === 'rubro') {
        const match = Object.assign({}, org, filtroUsr, { estado: { $ne: 'anulada' }, createdAt: rango });
        if (tipo === 'rubro') {
          const rubro = String(req.query.rubro || ''); if (!rubro) throw err(400, 'Falta el rubro.');
          const kBuscado = claveRubro(rubro);
          const filas = await db.collection('ventas').aggregate([
            { $match: match }, { $unwind: '$items' },
            ...etapasRubroItem(),
            { $match: { $or: [{ rubro: { $in: await variantesRubro(db, kBuscado, 'rubro') } }, { subrubro: { $in: await variantesRubro(db, kBuscado, 'subrubro') } }] } }, { $sort: { createdAt: -1 } }, { $limit: LIMITE_DETALLE + 1 },
            { $addFields: { signo: SIGNO_NC } }, { $project: { signo: 1, createdAt: 1, numero: 1, tipoComprobante: 1, clienteNombre: 1, 'items.nombre': 1, 'items.sku': 1, 'items.cantidad': 1, 'items.subtotal': 1 } }
          ]).toArray();
          return { titulo: 'Unidades vendidas: ' + rubro, columnas: ['Fecha', 'Venta', 'Cliente', 'Producto', 'Cantidad', 'Subtotal'], numericas: [4, 5],
            filas: filas.map(v => ({ id: String(v._id), href: '/admin-ventas.html?abrir=' + v._id, celdas: [fechaAR(v.createdAt), '#' + (v.numero || ''), v.clienteNombre || '', (v.items.sku ? v.items.sku + ' - ' : '') + (v.items.nombre || ''), v.items.cantidad * v.signo, Math.round((v.items.subtotal || 0) * v.signo)] })) };
        }
        let ids = null;
        if (tipo === 'ventas_m2') {
          const f = await db.collection('ventas').aggregate([{ $match: match }, { $unwind: '$items' },
            { $lookup: { from: 'productos_catalogo', localField: 'items.productoId', foreignField: '_id', as: 'prod' } },
            { $match: { 'prod.0.unidad': 'm2' } }, { $group: { _id: '$_id', m2: { $sum: '$items.cantidad' } } }]).toArray();
          ids = new Map(f.map(x => [String(x._id), x.m2])); match._id = { $in: f.map(x => x._id) };
        }
        const docs = await db.collection('ventas').find(match).sort({ createdAt: -1 }).limit(LIMITE_DETALLE + 1).toArray();
        const cols = ['Fecha', 'Comprobante', 'Cliente', 'Vendedor', 'Estado'].concat(ids ? ['m2'] : []).concat(['Total']);
        return { titulo: tipo === 'ventas_m2' ? 'Ventas con m2' : 'Ventas del período (las notas de crédito restan y las de débito suman)', columnas: cols, numericas: ids ? [5, 6] : [5], monto: true,
          filas: docs.map(v => ({ id: String(v._id), href: '/admin-ventas.html?abrir=' + v._id, celdas: [fechaAR(v.createdAt), (v.numeroOriginal || (({ nota_credito: 'NC #', nota_debito: 'ND #' })[v.tipoComprobante] || '#') + (v.numero || '')), v.clienteNombre || '', v.vendedorNombre || v.usuarioNombre || '', v.estado || ''].concat(ids ? [Math.round((ids.get(String(v._id)) || 0) * 100) / 100] : []).concat([ars(v)]) })) };
      }
      if (tipo === 'produccion') {
        const match = Object.assign({}, org, { fecha: dia ? dia : { $gte: desdeS, $lte: hastaS } });
        const producto = String(req.query.producto || '');
        const docs = await db.collection('costos_produccion_diaria').find(match).sort({ fecha: -1 }).toArray();
        const filas = [];
        for (const d of docs) for (const it of (d.items || [])) {
          const paq = Number(it.paquetes) || 0, cant = Number(it.cantidadConvertida) || 0; if (!paq && !cant) continue;
          if (producto && String(it.productoId || it.sku || it.nombre) !== producto && (it.nombre || it.sku) !== producto) continue;
          filas.push({ id: String(d._id), href: null, celdas: [d.fecha, (it.sku ? it.sku + ' - ' : '') + (it.nombre || ''), paq, Math.round(cant * 100) / 100, it.unidadConvertida || 'paquete'] });
        }
        return { titulo: 'Producción' + (producto ? ': ' + producto : ''), columnas: ['Fecha', 'Producto', 'Paquetes', 'Cantidad', 'Unidad'], numericas: [2, 3], filas: filas.slice(0, LIMITE_DETALLE + 1) };
      }
      throw err(400, 'Tipo de detalle desconocido.');
    });
    const truncado = out.filas.length > LIMITE_DETALLE; if (truncado) out.filas = out.filas.slice(0, LIMITE_DETALLE);
    let total = null; if (out.monto) { const i = out.columnas.length - 1; total = out.filas.reduce((a, f) => a + (Number(f.celdas[i]) || 0), 0); }
    res.json(Object.assign(out, { desde: dia || desdeS, hasta: dia || hastaS, truncado, total, limite: LIMITE_DETALLE }));
  } catch (e) { responder(res, e); }
});

module.exports = router;
