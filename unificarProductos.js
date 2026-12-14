// ---------------------------------------------------------------------------
// Unificar productos duplicados (14/12/2026, pedido de Mato: "a veces tengo algunos artículos duplicados con distinto código,
// ¿podemos poner una herramienta para unificar como en clientes?"). Mismo criterio y pantalla que unificarClientes.js.
//
// Detecta productos activos que parecen el mismo (mismo nombre salvo mayúsculas/tildes/signos, mismo código del mismo proveedor,
// mismo código de barras) y deja juntarlos en uno. Al unificar, TODO lo del duplicado pasa al producto que se conserva:
//   - ventas, presupuestos, compras, remitos, pedidos, movimientos de stock, etc. (cualquier productoId / items.productoId /
//     precios.productoId en cualquier colección, y productosIds de las listas de precio "por selección");
//   - stock: se SUMA por depósito (cantidad y comprometido);
//   - códigos de proveedor (codigosProveedor), receta de costos (costoProductoId) y los datos que le falten al que queda;
//   - el SKU del duplicado queda como código alternativo (codigosAlternativos) y los buscadores lo siguen encontrando;
//   - Tiendanube: si el que queda no está publicado y el duplicado sí, el que queda toma la publicación del duplicado
//     (skuTiendanube) y la sincronización automática de stock le manda la suma. Si los DOS están publicados, el que queda
//     conserva la suya; la del duplicado deja de actualizarse y, si se pide (por defecto sí), se le pone stock 0 en la tienda
//     para que no se venda algo sin stock.
// El duplicado queda inactivo con la marca unificadoEn (no se borra). Cada unificación se guarda en productos_unificaciones.
// No se tocan: costos_* (usan ids de productos de Producción) ni el historial de edición masiva.
// Rutas: GET /grupos   GET /buscar?q=   GET /detalle?ids=a,b   POST /unificar { ganadorId, perdedorIds, tnStockCero }   POST /unificar-todos { incluirDudosos }
// ---------------------------------------------------------------------------
const express = require('express');
const { MongoClient, ObjectId } = require('mongodb');
const { authUsuario, requiereModulo, resolverOrg, filtroOrg } = require('./usuarios');

const router = express.Router();
const DB_NAME = 'calculadora_m2';
let mongoClient, mongoConectando = null;
async function getDb() {
  if (!mongoClient) {
    if (!mongoConectando) {
      const nuevo = new MongoClient(process.env.MONGODB_URI);
      mongoConectando = nuevo.connect().then(() => { mongoClient = nuevo; mongoConectando = null; }, (e) => { mongoConectando = null; throw e; });
    }
    await mongoConectando;
  }
  return mongoClient.db(DB_NAME);
}
async function conReintento(fn) { try { return await fn(); } catch (e) { if (!require('./reintento').reintentable(e)) throw e; mongoClient = null; return await fn(); } }
const err = (status, message) => Object.assign(new Error(message), { status });
const oid = (v) => { if (v instanceof ObjectId) return v; try { return /^[0-9a-f]{24}$/i.test(String(v)) ? new ObjectId(String(v)) : null; } catch (e) { return null; } };
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const K = s => String(s == null ? '' : s).trim().toUpperCase();
const normNombre = s => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
const vacio = (v) => v == null || v === '' || (typeof v === 'number' && !isFinite(v));
const usarSucursalOperar = (req, res, next) => {
  if (!req.orgId && req.orgOperar) req.orgId = req.orgOperar;
  if (!req.orgId) { const c = require('./compartido').estado; if (c.activo && c.matriz) req.orgId = c.matriz; }
  next();
};
const auth = [authUsuario, resolverOrg, usarSucursalOperar, requiereModulo('productos')];

const CAMPOS_COMPLETAR = ['rubro', 'subrubro', 'marca', 'unidad', 'tipoUnidad', 'disponiblePara', 'moneda', 'precio', 'costo', 'porcentajeIva', 'impuestoInterno',
  'codigoBarra', 'codigoExterno', 'proveedor', 'proveedorId', 'costoProveedorId', 'unidadesPorBulto', 'cantidadMinima', 'stockIdeal', 'embalaje', 'descripcion',
  'fechaVencimiento', 'costoProductoId', 'imagen', 'imagenes', 'fotos'];
// Colecciones que NO se recorren al pasar referencias (se tratan aparte o no corresponden).
const NO_TOCAR = new Set(['productos_catalogo', 'stock_actual', 'tn_stock_sync', 'productos_cambios_masivos', 'productos_unificaciones', 'auditoria', 'sesiones', 'system.indexes']);
const esCostos = n => n.startsWith('costos_');

const PROY = { sku: 1, nombre: 1, marca: 1, rubro: 1, unidad: 1, precio: 1, costo: 1, moneda: 1, proveedor: 1, proveedorId: 1, codigoExterno: 1, codigoBarra: 1,
  codigosProveedor: 1, codigosAlternativos: 1, skuTiendanube: 1, tiendanube: 1, orgId: 1 };

// Datos para mostrar de cada producto: stock total, ventas, si está en Tiendanube.
async function detalle(db, prods) {
  const ids = prods.map(p => p._id);
  if (!ids.length) return [];
  const [stock, ventas, tn] = await Promise.all([
    db.collection('stock_actual').aggregate([{ $match: { productoId: { $in: ids } } }, { $group: { _id: '$productoId', c: { $sum: { $ifNull: ['$cantidad', 0] } } } }]).toArray(),
    db.collection('ventas').aggregate([{ $match: { 'items.productoId': { $in: ids } } }, { $unwind: '$items' }, { $match: { 'items.productoId': { $in: ids } } }, { $group: { _id: '$items.productoId', n: { $sum: 1 } } }]).toArray(),
    db.collection('tn_stock_sync').find({ productoId: { $in: ids } }).project({ productoId: 1, sku: 1 }).toArray()
  ]);
  const st = new Map(stock.map(r => [String(r._id), r.c])), nv = new Map(ventas.map(r => [String(r._id), r.n])), tm = new Map(tn.map(r => [String(r.productoId), r.sku]));
  return prods.map(p => ({ _id: String(p._id), sku: p.sku || '', nombre: p.nombre || '', marca: p.marca || '', rubro: p.rubro || '', unidad: p.unidad || '', precio: p.precio == null ? null : p.precio,
    costo: p.costo == null ? null : p.costo, moneda: p.moneda || '', proveedor: p.proveedor || '', codigoExterno: p.codigoExterno || '', alternativos: p.codigosAlternativos || [],
    stock: round2(st.get(String(p._id)) || 0), ventas: nv.get(String(p._id)) || 0, tiendanube: tm.get(String(p._id)) || (p.skuTiendanube ? p.skuTiendanube : '') }))
    .sort((a, b) => b.ventas - a.ventas || (b.tiendanube ? 1 : 0) - (a.tiendanube ? 1 : 0) || b.stock - a.stock);
}

async function calcularGrupos(db, req) {
  const prods = await db.collection('productos_catalogo').find(Object.assign({ activo: { $ne: false } }, filtroOrg(req))).project(PROY).toArray();
  const padre = prods.map((_, i) => i); const raiz = (i) => { while (padre[i] !== i) { padre[i] = padre[padre[i]]; i = padre[i]; } return i; };
  const une = (a, b) => { a = raiz(a); b = raiz(b); if (a !== b) padre[b] = a; };
  const porClave = new Map(); const motivos = new Map();
  prods.forEach((p, i) => {
    const ks = [];
    const n = normNombre(p.nombre); if (n.length >= 4) ks.push(['nom:' + n, 'Mismo nombre']);
    if (p.proveedorId && K(p.codigoExterno)) ks.push(['prov:' + p.proveedorId + ':' + K(p.codigoExterno), 'Mismo código de proveedor']);
    for (const e of p.codigosProveedor || []) if (e && e.proveedorId && K(e.codigo)) ks.push(['prov:' + e.proveedorId + ':' + K(e.codigo), 'Mismo código de proveedor']);
    if (K(p.codigoBarra).length >= 6) ks.push(['bar:' + K(p.codigoBarra), 'Mismo código de barras']);
    const vistos = new Set();
    for (const [k, m] of ks) {
      if (vistos.has(k)) continue; vistos.add(k);
      if (porClave.has(k)) { une(porClave.get(k), i); motivos.set(k, m); } else porClave.set(k, i);
    }
  });
  const grupos = new Map(); prods.forEach((p, i) => { const r = raiz(i); if (!grupos.has(r)) grupos.set(r, []); grupos.get(r).push(p); });
  const multi = [...grupos.values()].filter(g => g.length > 1);
  // motivo de cada grupo: el más fuerte que se encontró entre sus miembros
  const motivoDe = (g) => {
    const ms = new Set();
    for (const p of g) {
      const n = normNombre(p.nombre); if (motivos.has('nom:' + n)) ms.add('Mismo nombre');
      if (p.proveedorId && motivos.has('prov:' + p.proveedorId + ':' + K(p.codigoExterno))) ms.add('Mismo código de proveedor');
      for (const e of p.codigosProveedor || []) if (e && motivos.has('prov:' + e.proveedorId + ':' + K(e.codigo))) ms.add('Mismo código de proveedor');
      if (motivos.has('bar:' + K(p.codigoBarra))) ms.add('Mismo código de barras');
    }
    return [...ms].join(' · ') || 'Parecidos';
  };
  const lista = [];
  for (let i = 0; i < multi.length; i += 200) {
    const lote = multi.slice(i, i + 200);
    const det = await detalle(db, lote.flat());
    const porId = new Map(det.map(d => [d._id, d]));
    for (const g of lote) {
      const miembros = g.map(p => porId.get(String(p._id))).sort((a, b) => b.ventas - a.ventas || (b.tiendanube ? 1 : 0) - (a.tiendanube ? 1 : 0) || b.stock - a.stock);
      // Dudoso: unidades distintas, precios muy distintos (más de 25%) o los dos publicados en Tiendanube.
      const unidades = new Set(miembros.map(m => m.unidad).filter(Boolean));
      const precios = miembros.map(m => Number(m.precio)).filter(x => x > 0);
      const difPrecio = precios.length > 1 && Math.max(...precios) > Math.min(...precios) * 1.25;
      const dosTn = miembros.filter(m => m.tiendanube).length > 1;
      const avisos = [];
      if (unidades.size > 1) avisos.push('unidades distintas');
      if (difPrecio) avisos.push('precios muy distintos');
      if (dosTn) avisos.push('hay más de uno publicado en Tiendanube');
      lista.push({ motivo: motivoDe(g), riesgo: avisos.length > 0, avisos, miembros });
    }
  }
  lista.sort((a, b) => (a.riesgo - b.riesgo) || b.miembros.length - a.miembros.length || a.miembros[0].nombre.localeCompare(b.miembros[0].nombre, 'es'));
  return lista;
}

router.get('/grupos', auth, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb(); const lista = await calcularGrupos(db, req);
      return { total: lista.length, sinRiesgo: lista.filter(g => !g.riesgo).length, grupos: lista.slice(0, 500) };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Búsqueda manual (nombre, SKU, código de proveedor o alternativo) para juntar productos que no se detectan solos.
router.get('/buscar', auth, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim(); if (q.length < 2) throw err(400, 'Escribí al menos 2 letras.');
    const out = await conReintento(async () => {
      const db = await getDb();
      const palabras = q.split(/\s+/).filter(Boolean).slice(0, 6);
      const match = Object.assign({ activo: { $ne: false } }, filtroOrg(req), {
        $and: palabras.map(w => { const re = new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); return { $or: [{ nombre: re }, { sku: re }, { codigoExterno: re }, { codigosAlternativos: re }, { 'codigosProveedor.codigo': re }] }; })
      });
      const prods = await db.collection('productos_catalogo').find(match).project(PROY).limit(60).toArray();
      return { miembros: await detalle(db, prods) };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Productos puntuales (los tildados en la grilla de Productos) para armar un grupo a mano.
router.get('/detalle', auth, async (req, res) => {
  try {
    const ids = String(req.query.ids || '').split(',').map(x => oid(x.trim())).filter(Boolean).slice(0, 30);
    if (ids.length < 2) throw err(400, 'Tildá al menos 2 productos.');
    const out = await conReintento(async () => {
      const db = await getDb();
      const prods = await db.collection('productos_catalogo').find(Object.assign({ _id: { $in: ids }, activo: { $ne: false } }, filtroOrg(req))).project(PROY).toArray();
      return { miembros: await detalle(db, prods) };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Une las listas de códigos de proveedor: lo del que queda manda; del duplicado se agregan los proveedores que no tenga.
function unirCodigosProveedor(gan, pers) {
  const lst = (gan.codigosProveedor || []).slice();
  const tiene = new Set(lst.map(e => e && String(e.proveedorId)));
  for (const p of pers) for (const e of p.codigosProveedor || []) {
    if (!e || !e.proveedorId || tiene.has(String(e.proveedorId))) continue;
    lst.push(e); tiene.add(String(e.proveedorId));
  }
  // el código del proveedor principal del duplicado, si es de otro proveedor y no está, también
  for (const p of pers) {
    if (p.proveedorId && K(p.codigoExterno) && !tiene.has(String(p.proveedorId)) && !(gan.proveedorId && String(gan.proveedorId) === String(p.proveedorId))) {
      lst.push({ proveedorId: p.proveedorId, proveedor: p.proveedor || '', codigo: p.codigoExterno, costo: p.costo == null ? null : p.costo, moneda: p.moneda || 'ARS', actualizadoEn: new Date() });
      tiene.add(String(p.proveedorId));
    }
  }
  return lst;
}

// Pasa al ganador las referencias de los duplicados en todas las colecciones.
async function moverReferencias(db, gan, per) {
  const perStr = per.map(String);
  const enIds = per.concat(perStr); // por si alguna quedó guardada como texto
  const cols = (await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name).filter(n => !NO_TOCAR.has(n) && !esCostos(n) && !n.startsWith('system.'));
  const movidos = {};
  const suma = (n, k) => { if (k) movidos[n] = (movidos[n] || 0) + k; };
  for (const nombre of cols) {
    const col = db.collection(nombre);
    let n = 0;
    try {
      n += (await col.updateMany({ productoId: { $in: enIds } }, { $set: { productoId: gan } })).modifiedCount;
      for (const arr of ['items', 'precios', 'productos', 'lineas']) {
        const campo = arr + '.productoId';
        if (!(await col.findOne({ [campo]: { $in: enIds } }, { projection: { _id: 1 } }))) continue;
        n += (await col.updateMany({ [campo]: { $in: enIds } }, { $set: { [arr + '.$[x].productoId']: gan } }, { arrayFilters: [{ 'x.productoId': { $in: enIds } }] })).modifiedCount;
      }
      if (nombre === 'productos_listas_precio') {
        const r = await col.updateMany({ productosIds: { $in: enIds } }, { $addToSet: { productosIds: gan } });
        await col.updateMany({ productosIds: { $in: enIds } }, { $pull: { productosIds: { $in: enIds } } });
        n += r.modifiedCount;
      }
    } catch (e) { /* una colección rara (vista, etc.) no frena la unificación */ }
    suma(nombre, n);
  }
  return movidos;
}

// Stock: suma por depósito. Si el que queda ya tiene fila en ese depósito se suma; si no, la fila del duplicado pasa a él.
async function sumarStock(db, gan, per) {
  const col = db.collection('stock_actual');
  const filas = await col.find({ productoId: { $in: per } }).toArray();
  let sumadas = 0;
  for (const f of filas) {
    const destino = await col.findOne({ productoId: gan, depositoId: f.depositoId, orgId: f.orgId });
    if (destino) {
      await col.updateOne({ _id: destino._id }, { $inc: { cantidad: Number(f.cantidad) || 0, cantidadComprometida: Number(f.cantidadComprometida) || 0 }, $set: { actualizadoEn: new Date() } });
      await col.deleteOne({ _id: f._id });
    } else {
      await col.updateOne({ _id: f._id }, { $set: { productoId: gan, actualizadoEn: new Date() } });
    }
    sumadas++;
  }
  return sumadas;
}

async function unificarUno(db, req, ganId, perIds, opciones) {
  const ahora = new Date();
  const docs = await db.collection('productos_catalogo').find(Object.assign({ _id: { $in: [ganId].concat(perIds) } }, filtroOrg(req))).toArray();
  const ganador = docs.find(d => d._id.equals(ganId)); const perdedores = perIds.map(id => docs.find(d => d._id.equals(id)));
  if (!ganador || perdedores.some(p => !p)) throw err(400, 'No encontré alguno de los productos (¿son de esta sucursal?).');
  if (ganador.activo === false) throw err(400, 'El producto que se conserva está inactivo. Elegí uno activo.');

  // Tiendanube: quién está publicado
  const tnDocs = await db.collection('tn_stock_sync').find({ productoId: { $in: [ganId].concat(perIds) } }).toArray();
  const tnDe = id => tnDocs.find(t => String(t.productoId) === String(id));
  const ganTn = !!(tnDe(ganId) || ganador.skuTiendanube);
  const set = {};
  for (const p of perdedores) CAMPOS_COMPLETAR.forEach(k => { if (vacio(ganador[k]) && vacio(set[k]) && !vacio(p[k])) set[k] = p[k]; });
  // si el que queda toma el código de proveedor del duplicado, que sea con su proveedor
  if (set.codigoExterno && !set.proveedorId && ganador.proveedorId && perdedores.every(p => String(p.proveedorId || '') !== String(ganador.proveedorId))) delete set.codigoExterno;
  // precios por lista que le falten
  const listasGan = new Set((ganador.preciosPorLista || []).map(x => String(x.listaId)));
  const preciosExtra = [];
  for (const p of perdedores) for (const x of p.preciosPorLista || []) if (x && x.listaId && !listasGan.has(String(x.listaId))) { preciosExtra.push(x); listasGan.add(String(x.listaId)); }
  if (preciosExtra.length) set.preciosPorLista = (ganador.preciosPorLista || []).concat(preciosExtra);
  // códigos de proveedor
  const cp = unirCodigosProveedor(Object.assign({}, ganador, set), perdedores);
  if (cp.length !== (ganador.codigosProveedor || []).length) set.codigosProveedor = cp;
  // códigos alternativos: SKU de los duplicados (y los alternativos que ya tuvieran)
  const alt = []; const vistosAlt = new Set([K(ganador.sku)]);
  for (const c of (ganador.codigosAlternativos || []).concat(...perdedores.map(p => [p.sku].concat(p.codigosAlternativos || [])))) {
    const k = K(c); if (!k || vistosAlt.has(k)) continue; vistosAlt.add(k); alt.push(String(c).trim());
  }
  if (alt.length) set.codigosAlternativos = alt;
  // Tiendanube: si el que queda no está publicado, toma la publicación del primer duplicado que sí lo esté
  let tnTomado = null; const tnHuerfanos = [];
  for (const p of perdedores) {
    const t = tnDe(p._id); const pubSku = (t && t.sku) || p.skuTiendanube;
    if (!pubSku) continue;
    if (!ganTn && !tnTomado) {
      tnTomado = pubSku; set.skuTiendanube = pubSku;
      set.tiendanube = Object.assign({}, p.tiendanube || {}, t ? { productId: t.productId, variantId: t.variantId } : {}, { vinculadoEn: ahora, desdeUnificacion: true });
    } else if (t && !t.ilimitado) tnHuerfanos.push(t);
  }

  const stockFilas = await sumarStock(db, ganId, perIds);
  const movidos = await moverReferencias(db, ganId, perIds);
  if (Object.keys(set).length) await db.collection('productos_catalogo').updateOne({ _id: ganId }, { $set: Object.assign(set, { updatedAt: ahora }) });
  await db.collection('productos_catalogo').updateMany({ _id: { $in: perIds } }, { $set: { activo: false, unificadoEn: ganId, unificadoFecha: ahora, updatedAt: ahora } });
  // el mapa de Tiendanube: los duplicados salen; el que queda se vuelve a mapear (si tomó la publicación) en la próxima lectura de la tienda
  await db.collection('tn_stock_sync').deleteMany({ productoId: { $in: perIds } });

  // publicaciones de Tiendanube que quedan sin producto: stock 0 (si se pidió)
  const tnCero = [];
  if (opciones.tnStockCero && tnHuerfanos.length) {
    try {
      const { tiendaConfig, tnFetch } = require('./tiendanubeVinculo').helpers;
      const store = await tiendaConfig();
      for (const t of tnHuerfanos) {
        const r = await tnFetch(store, '/products/' + Number(t.productId) + '/variants/' + Number(t.variantId), { method: 'PUT', body: JSON.stringify({ stock: 0, stock_management: true }) });
        tnCero.push({ sku: t.sku, ok: r.ok });
      }
    } catch (e) { tnHuerfanos.forEach(t => tnCero.push({ sku: t.sku, ok: false, error: e.message })); }
  }
  await db.collection('productos_unificaciones').insertOne({ fecha: ahora, orgId: ganador.orgId, ganadorId: ganId, ganadorSku: ganador.sku, ganadorNombre: ganador.nombre,
    perdedores: perdedores.map(p => ({ _id: p._id, sku: p.sku, nombre: p.nombre })), set: Object.keys(set), movidos, stockFilas, tnTomado, tnHuerfanos: tnHuerfanos.map(t => t.sku), tnCero,
    usuario: (req.usuario && (req.usuario.nombre || req.usuario.email)) || '' });
  return { conservado: (ganador.sku ? ganador.sku + ' · ' : '') + (ganador.nombre || ''), unificados: perIds.length, movidos, stockFilas, codigosAlternativos: alt, tnTomado, tnHuerfanos: tnHuerfanos.map(t => t.sku), tnCero };
}

// Vuelve a leer la tienda para que el producto que quedó tome su publicación y se le mande el stock sumado.
function despuesDeUnificar() {
  try { require('./tnStockAuto').ahora().catch(() => {}); } catch (e) { /* sin Tiendanube configurada */ }
}

router.post('/unificar', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const gan = oid(b.ganadorId); const per = (Array.isArray(b.perdedorIds) ? b.perdedorIds : []).map(oid);
    if (!gan || !per.length || per.some(x => !x)) throw err(400, 'Elegí el producto que se conserva y al menos un duplicado.');
    if (per.some(x => x.equals(gan))) throw err(400, 'El producto que se conserva no puede ser también un duplicado.');
    const out = await conReintento(async () => unificarUno(await getDb(), req, gan, per, { tnStockCero: b.tnStockCero !== false }));
    despuesDeUnificar();
    res.json(Object.assign({ ok: true }, out));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Todos los grupos de una vez (se conserva el de más ventas). Por defecto deja afuera los dudosos.
router.post('/unificar-todos', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const out = await conReintento(async () => {
      const db = await getDb();
      const lista = (await calcularGrupos(db, req)).filter(g => b.incluirDudosos || !g.riesgo);
      const r = { ok: true, grupos: 0, unificados: 0, errores: [] };
      for (const g of lista) {
        try {
          const x = await unificarUno(db, req, new ObjectId(g.miembros[0]._id), g.miembros.slice(1).map(m => new ObjectId(m._id)), { tnStockCero: b.tnStockCero !== false });
          r.grupos++; r.unificados += x.unificados;
        } catch (e) { r.errores.push(g.miembros[0].nombre + ': ' + e.message); }
      }
      return r;
    });
    despuesDeUnificar();
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;
module.exports._test = { normNombre, unirCodigosProveedor };
