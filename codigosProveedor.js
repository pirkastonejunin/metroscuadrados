// ---------------------------------------------------------------------------
// Códigos por proveedor y comparador (12/12/2026, pedido de Mato: "tengo un proveedor nuevo que vende los mismos productos que
// Colomé, con otros códigos y muchas veces mejores precios y condiciones: ¿cómo mantengo el mismo producto con ambos códigos
// comparando ambos proveedores?").
//
// Cada producto guarda, además de su proveedor principal (proveedorId / codigoExterno / costo), una lista con lo que ofrece
// cada proveedor:
//   productos_catalogo.codigosProveedor: [{ proveedorId, proveedor, codigo, costo, moneda, precioLista, stock, actualizadoEn }]
// La llena la importación de listas (archivo o portal) de cada proveedor. Un proveedor marcado "solo para comparar" en su
// regla de importación NO toca el costo, los precios ni el stock del producto: solo guarda su código y su costo acá.
// El emparejamiento por descripción (equivalencias) de ese proveedor también guarda el código acá, sin pisar el de Colomé.
//
// Costo más bajo: con config_general { clave: 'costoMasBajo', activo, conStock } prendido, cada importación deja en el producto el costo
// del proveedor más barato (ver calcular en proveedoresImport.js) y sus precios con los márgenes de la regla de ese proveedor.
//
// Comparador: GET /api/comparador-proveedores → productos con 2 o más proveedores, costo de cada uno en pesos (con el
// descuento por condición de pago de cada proveedor) y cuál conviene. PUT /api/comparador-proveedores/condiciones/:id guarda
// ese descuento (proveedores.descuentoCondicionPct).
// ---------------------------------------------------------------------------
const express = require('express');
const { MongoClient, ObjectId } = require('mongodb');
const { authUsuario, requiereModulo, resolverOrg, filtroOrg } = require('./usuarios');

const DB_NAME = 'calculadora_m2';
let mongoClient; let mongoConectando = null;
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
async function conReintento(fn) {
  try { return await fn(); } catch (e) { if (!require('./reintento').reintentable(e)) throw e; mongoClient = null; return await fn(); }
}
const err = (status, message) => Object.assign(new Error(message), { status });
const oid = v => { if (v instanceof ObjectId) return v; if (!/^[0-9a-f]{24}$/i.test(String(v || ''))) return null; try { return new ObjectId(String(v)); } catch (e) { return null; } };
const r2 = n => Math.round(n * 100) / 100;

// Entrada del proveedor en el producto
function entradaDe(prod, proveedorId) {
  return (prod && Array.isArray(prod.codigosProveedor) ? prod.codigosProveedor : []).find(e => e && String(e.proveedorId) === String(proveedorId)) || null;
}
// Código que usa ESE proveedor para el producto (para pedidos): su entrada, o el código externo si es el proveedor principal.
function codigoDe(prod, proveedorId) {
  const e = entradaDe(prod, proveedorId);
  if (e && e.codigo) return String(e.codigo);
  if (prod && prod.codigoExterno && prod.proveedorId && String(prod.proveedorId) === String(proveedorId)) return String(prod.codigoExterno);
  return '';
}
// Operaciones de bulkWrite (ordered) que crean o actualizan la entrada de un proveedor en un producto. Solo se escriben los
// campos que vienen en `datos` (así emparejar un código no borra el costo que ya estaba).
function opsEntrada(productoId, proveedorId, datos) {
  const set = {};
  for (const [k, v] of Object.entries(datos)) set['codigosProveedor.$[e].' + k] = v;
  return [
    { updateOne: { filter: { _id: productoId, codigosProveedor: { $not: { $type: 'array' } } }, update: { $set: { codigosProveedor: [] } } } },
    { updateOne: { filter: { _id: productoId }, update: { $set: set }, arrayFilters: [{ 'e.proveedorId': proveedorId }] } },
    { updateOne: { filter: { _id: productoId, 'codigosProveedor.proveedorId': { $ne: proveedorId } }, update: { $push: { codigosProveedor: Object.assign({ proveedorId }, datos) } } } }
  ];
}

// ---- comparador
const router = express.Router();
const usarSucursalOperar = (req, res, next) => {
  if (!req.orgId && req.orgOperar) req.orgId = req.orgOperar;
  if (!req.orgId) { const c = require('./compartido').estado; if (c.activo && c.matriz) req.orgId = c.matriz; }
  next();
};
const auth = [authUsuario, resolverOrg, usarSucursalOperar, requiereModulo('proveedores')];

function nombreProv(p) { return (p && (p.nombreFantasia || p.razonSocial)) || ''; }

router.get('/', auth, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      const cot = await db.collection('config_general').findOne({ orgId: req.orgId, clave: 'cotizacionDolar' }).then(d => d && Number(d.valor));
      const prods = await db.collection('productos_catalogo').find(Object.assign({ activo: { $ne: false }, 'codigosProveedor.0': { $exists: true } }, filtroOrg(req)))
        .project({ sku: 1, nombre: 1, unidad: 1, costo: 1, moneda: 1, proveedorId: 1, costoProveedorId: 1, codigoExterno: 1, codigosProveedor: 1, rubro: 1 }).toArray();
      const provIds = new Set();
      for (const p of prods) { if (p.proveedorId) provIds.add(String(p.proveedorId)); for (const e of p.codigosProveedor || []) if (e && e.proveedorId) provIds.add(String(e.proveedorId)); }
      const provs = await db.collection('proveedores').find({ _id: { $in: [...provIds].map(oid).filter(Boolean) } })
        .project({ razonSocial: 1, nombreFantasia: 1, condicionPago: 1, diasPago: 1, descuentoCondicionPct: 1, reglaImport: 1 }).toArray();
      const provMap = new Map(provs.map(p => [String(p._id), p]));
      const enPesos = (costo, moneda) => costo == null || !(costo > 0) ? null : (moneda === 'USD' ? (cot ? costo * cot : null) : costo);
      const filtroProv = oid(req.query.proveedorId);
      const filas = [];
      for (const p of prods) {
        const ofertas = new Map();
        for (const e of p.codigosProveedor || []) {
          if (!e || !e.proveedorId) continue;
          ofertas.set(String(e.proveedorId), { proveedorId: String(e.proveedorId), codigo: e.codigo || '', costo: e.costo != null ? e.costo : null, moneda: e.moneda || 'ARS', stock: e.stock != null ? e.stock : null, actualizadoEn: e.actualizadoEn || null });
        }
        // Proveedor principal sin entrada todavía (nunca se importó su lista desde que existe esto): se usa el costo del producto
        const princ = p.costoProveedorId || p.proveedorId;
        if (princ && !ofertas.has(String(princ)) && p.costo != null) ofertas.set(String(princ), { proveedorId: String(princ), codigo: String(p.proveedorId) === String(princ) ? (p.codigoExterno || '') : '', costo: p.costo, moneda: p.moneda || 'ARS', stock: null, actualizadoEn: null });
        const lista = [...ofertas.values()].map(o => {
          const pv = provMap.get(o.proveedorId) || {};
          const desc = Number(pv.descuentoCondicionPct) || 0;
          const pesos = enPesos(o.costo, o.moneda);
          return Object.assign(o, { proveedor: nombreProv(pv) || '(proveedor borrado)', principal: !!princ && String(princ) === o.proveedorId, soloComparar: !!(pv.reglaImport && pv.reglaImport.soloComparar), condicionPago: pv.condicionPago || '', diasPago: pv.diasPago != null ? pv.diasPago : null, descuentoCondicionPct: desc, costoPesos: pesos == null ? null : r2(pesos), costoEfectivo: pesos == null ? null : r2(pesos * (1 - desc / 100)) });
        });
        const conCosto = lista.filter(o => o.costoEfectivo != null);
        if (lista.length < 2) continue;
        if (filtroProv && !lista.some(o => o.proveedorId === String(filtroProv))) continue;
        conCosto.sort((a, b) => a.costoEfectivo - b.costoEfectivo);
        const mejor = conCosto[0] || null;
        const principal = lista.find(o => o.principal) || null;
        let ahorroPct = null;
        if (mejor && principal && principal.costoEfectivo != null && mejor.proveedorId !== principal.proveedorId) ahorroPct = r2((1 - mejor.costoEfectivo / principal.costoEfectivo) * 100);
        lista.sort((a, b) => (a.costoEfectivo == null) - (b.costoEfectivo == null) || (a.costoEfectivo || 0) - (b.costoEfectivo || 0));
        filas.push({ productoId: String(p._id), sku: p.sku || '', nombre: p.nombre || '', unidad: p.unidad || 'unidad', rubro: p.rubro || '', ofertas: lista, mejorProveedorId: mejor ? mejor.proveedorId : null, principalProveedorId: principal ? principal.proveedorId : null, ahorroPct });
      }
      filas.sort((a, b) => (b.ahorroPct || -1e9) - (a.ahorroPct || -1e9) || a.nombre.localeCompare(b.nombre));
      const proveedores = provs.map(p => ({ _id: String(p._id), nombre: nombreProv(p), condicionPago: p.condicionPago || '', diasPago: p.diasPago != null ? p.diasPago : null, descuentoCondicionPct: Number(p.descuentoCondicionPct) || 0, soloComparar: !!(p.reglaImport && p.reglaImport.soloComparar), productos: filas.filter(f => f.ofertas.some(o => o.proveedorId === String(p._id))).length, gana: filas.filter(f => f.mejorProveedorId === String(p._id)).length })).sort((a, b) => b.productos - a.productos);
      return { cotizacionDolar: cot || null, proveedores, total: filas.length, conAhorro: filas.filter(f => f.ahorroPct > 0).length, filas: filas.slice(0, 3000) };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// "Usar el costo más bajo" (12/12/2026, Mato): al importar la lista de cualquier proveedor, el costo del producto (y sus precios)
// queda en el del proveedor más barato; con conStock, el más barato que tenga stock disponible (si ninguno tiene, el más barato igual).
router.get('/config', auth, async (req, res) => {
  try {
    const d = await conReintento(async () => (await getDb()).collection('config_general').findOne({ clave: 'costoMasBajo' }));
    res.json({ activo: !!(d && d.activo), conStock: !(d && d.conStock === false) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.put('/config', auth, async (req, res) => {
  try {
    const b = req.body || {};
    await conReintento(async () => (await getDb()).collection('config_general').updateOne({ clave: 'costoMasBajo' }, { $set: { clave: 'costoMasBajo', activo: !!b.activo, conStock: b.conStock !== false, updatedAt: new Date() } }, { upsert: true }));
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Descuento por condición de pago (contado, pronto pago...) que se resta al comparar costos de ese proveedor.
router.put('/condiciones/:id', auth, async (req, res) => {
  try {
    const id = oid(req.params.id);
    if (!id) throw err(400, 'Proveedor inválido');
    const n = Number(String((req.body || {}).descuentoCondicionPct == null ? '' : req.body.descuentoCondicionPct).replace(',', '.'));
    if (!Number.isFinite(n) || n < 0 || n > 50) throw err(400, 'El descuento tiene que estar entre 0 y 50 %.');
    await conReintento(async () => {
      const r = await (await getDb()).collection('proveedores').updateOne({ _id: id }, { $set: { descuentoCondicionPct: n, updatedAt: new Date() } });
      if (!r.matchedCount) throw err(404, 'Proveedor no encontrado');
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Quitar el código de un proveedor de un producto (si se emparejó mal)
router.delete('/producto/:productoId/:proveedorId', auth, async (req, res) => {
  try {
    const pid = oid(req.params.productoId), prv = oid(req.params.proveedorId);
    if (!pid || !prv) throw err(400, 'Datos inválidos');
    await conReintento(async () => {
      await (await getDb()).collection('productos_catalogo').updateOne(Object.assign({ _id: pid }, filtroOrg(req)), { $pull: { codigosProveedor: { proveedorId: prv } }, $set: { updatedAt: new Date() } });
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;
module.exports.entradaDe = entradaDe;
module.exports.codigoDe = codigoDe;
module.exports.opsEntrada = opsEntrada;
