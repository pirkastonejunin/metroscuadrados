// ---------------------------------------------------------------------------
// Pedidos a proveedor (30/11/2026, pedido de Mato): cualquier usuario/vendedor que necesita pedir mercadería al proveedor lo anota acá
// (cliente, proveedor, producto y cantidad) y el que compra ve la lista de pendientes agrupada por proveedor para hacer el pedido de
// verdad. Es una "lista de pedidos pendientes", NO la orden de compra: no mueve stock ni saldos ni genera número fiscal.
//
// Colección pedidos_proveedor : { clienteId|null, clienteNombre (opcional: puede ser reposición sin cliente), proveedorId,
//   proveedorNombre, productoId|null, sku, productoNombre (si no está en el catálogo se escribe a mano), cantidad, unidad, nota,
//   estado (pendiente → pedido → recibido, o cancelado), creadoPorId, creadoPorNombre, pedidoEn, pedidoPorNombre, recibidoEn,
//   canceladoEn, orgId, createdAt, updatedAt }
// ---------------------------------------------------------------------------
const express = require('express');
const path = require('path');
const PDFDocument = require('pdfkit');
const { MongoClient, ObjectId } = require('mongodb');
const { authUsuario, requiereModulo, resolverOrg, filtroOrg, orgDelRegistro } = require('./usuarios');

const router = express.Router();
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
// OJO: new ObjectId(undefined) genera un id NUEVO al azar; por eso solo se acepta un id real (24 hex u ObjectId).
const toObjectId = (id) => { if (id instanceof ObjectId) return id; if (!/^[0-9a-f]{24}$/i.test(String(id || ''))) return null; try { return new ObjectId(String(id)); } catch (e) { return null; } };
const err = (status, message) => Object.assign(new Error(message), { status });
const txt = (v) => (v === undefined || v === null) ? '' : String(v).trim();
const escRe = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ESTADOS = ['pendiente', 'pedido', 'recibido', 'cancelado'];
// Vista "todas las sucursales" (solo usuarios administradores): las acciones sobre pedidos que YA existen tienen que alcanzar a los de cualquier
// sucursal, no solo a los de la sucursal con la que se opera (si no, el cambio no se aplicaba y el pedido volvía a "Por pedir").
const filtroExistentes = (req) => req.vistaTodas ? {} : filtroOrg(req);
const auth = [authUsuario, resolverOrg, requiereModulo('pedidos_proveedor'), orgDelRegistro('pedidos_proveedor')];

function filtroBusqueda(q, campos) {
  const palabras = txt(q).split(/\s+/).filter(Boolean).slice(0, 6);
  if (!palabras.length) return {};
  return { $and: palabras.map(p => { const re = new RegExp(escRe(p), 'i'); return { $or: campos.map(c => ({ [c]: re })) }; }) };
}
const nombreCliente = (c) => [c.apellidoRazonSocial, c.nombre].map(txt).filter(Boolean).join(' ');
const nombreProveedor = (p) => txt(p.razonSocial) || txt(p.nombreFantasia);

// ---- Buscadores para el formulario (el catálogo es enorme: siempre por texto y con tope)
router.get('/clientes', auth, async (req, res) => {
  try {
    const match = Object.assign({ activo: { $ne: false } }, filtroBusqueda(req.query.q, ['apellidoRazonSocial', 'nombre']));
    const lista = await conReintento(async () => (await getDb()).collection('clientes').find(match, { projection: { apellidoRazonSocial: 1, nombre: 1, telefono: 1, celular: 1 } }).sort({ apellidoRazonSocial: 1 }).limit(30).toArray());
    res.json(lista.map(c => ({ _id: c._id, nombre: nombreCliente(c), telefono: c.celular || c.telefono || '' })));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.get('/proveedores', auth, async (req, res) => {
  try {
    const match = Object.assign({ activo: { $ne: false } }, filtroBusqueda(req.query.q, ['razonSocial', 'nombreFantasia']));
    const lista = await conReintento(async () => (await getDb()).collection('proveedores').find(match, { projection: { razonSocial: 1, nombreFantasia: 1 } }).sort({ razonSocial: 1 }).limit(50).toArray());
    res.json(lista.map(p => ({ _id: p._id, nombre: nombreProveedor(p) })));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// Datos de contacto del proveedor para enviarle el listado (mail / WhatsApp).
router.get('/proveedor/:id', auth, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'Proveedor inválido');
    const p = await conReintento(async () => (await getDb()).collection('proveedores').findOne({ _id: id }, { projection: { razonSocial: 1, nombreFantasia: 1, email: 1, celular: 1, telefono: 1, personaContacto: 1 } }));
    if (!p) throw err(404, 'Proveedor no encontrado');
    res.json({ _id: p._id, nombre: nombreProveedor(p), email: p.email || '', celular: p.celular || '', telefono: p.telefono || '', personaContacto: p.personaContacto || '' });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/productos', auth, async (req, res) => {
  try {
    const match = Object.assign({ activo: { $ne: false } }, filtroOrg(req), filtroBusqueda(req.query.q, ['sku', 'nombre']));
    // ?proveedorId= trae primero los productos de ese proveedor (si el catálogo lo tiene cargado).
    const lista = await conReintento(async () => (await getDb()).collection('productos_catalogo').find(match, { projection: { sku: 1, nombre: 1, unidad: 1, proveedorId: 1 } }).sort({ nombre: 1 }).limit(30).toArray());
    const pid = txt(req.query.proveedorId);
    if (pid) lista.sort((a, b) => (String(b.proveedorId) === pid) - (String(a.proveedorId) === pid));
    const provIds = [...new Set(lista.map(p => p.proveedorId).filter(Boolean).map(String))].map(toObjectId).filter(Boolean);
    const provs = provIds.length ? await conReintento(async () => (await getDb()).collection('proveedores').find({ _id: { $in: provIds } }, { projection: { razonSocial: 1, nombreFantasia: 1 } }).toArray()) : [];
    const provN = Object.fromEntries(provs.map(p => [String(p._id), nombreProveedor(p)]));
    res.json(lista.map(p => ({ _id: p._id, sku: p.sku || '', nombre: p.nombre, unidad: p.unidad || 'unidad', proveedorId: p.proveedorId || null, proveedorNombre: p.proveedorId ? (provN[String(p.proveedorId)] || '') : '' })));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Productos de un cliente (para no volver a tipearlos): lo que figura en sus ventas y presupuestos más recientes, sin repetir.
router.get('/productos-cliente', auth, async (req, res) => {
  try {
    const cid = toObjectId(req.query.clienteId);
    if (!cid) throw err(400, 'clienteId inválido');
    const out = await conReintento(async () => {
      const db = await getDb();
      const base = Object.assign({ clienteId: cid, estado: { $nin: ['anulada', 'anulado', 'rechazada', 'rechazado'] } }, filtroOrg(req));
      const [ventas, presus] = await Promise.all([
        db.collection('ventas').find(base, { projection: { numero: 1, fecha: 1, items: 1 } }).sort({ fecha: -1 }).limit(30).toArray(),
        db.collection('presupuestos').find(base, { projection: { numero: 1, fecha: 1, items: 1 } }).sort({ fecha: -1 }).limit(30).toArray()
      ]);
      const docs = [...ventas.map(d => ({ d, tipo: 'Venta' })), ...presus.map(d => ({ d, tipo: 'Presupuesto' }))].sort((a, b) => new Date(b.d.fecha) - new Date(a.d.fecha));
      const vistos = new Map();
      for (const { d, tipo } of docs) for (const it of (d.items || [])) {
        const k = it.productoId && String(it.productoId); if (!k || vistos.has(k)) continue;
        vistos.set(k, { productoId: it.productoId, sku: it.sku || '', nombre: it.nombre || '', cantidad: it.cantidad || 0, origen: `${tipo} Nº ${d.numero}`, fecha: d.fecha });
      }
      const lista = [...vistos.values()].slice(0, 60);
      const prods = await db.collection('productos_catalogo').find({ _id: { $in: lista.map(x => x.productoId) } }, { projection: { sku: 1, nombre: 1, unidad: 1, proveedorId: 1 } }).toArray();
      const pm = Object.fromEntries(prods.map(p => [String(p._id), p]));
      const provIds = [...new Set(prods.map(p => p.proveedorId).filter(Boolean).map(String))].map(toObjectId).filter(Boolean);
      const provs = provIds.length ? await db.collection('proveedores').find({ _id: { $in: provIds } }, { projection: { razonSocial: 1, nombreFantasia: 1 } }).toArray() : [];
      const provN = Object.fromEntries(provs.map(p => [String(p._id), nombreProveedor(p)]));
      return lista.filter(x => pm[String(x.productoId)]).map(x => {
        const p = pm[String(x.productoId)];
        return Object.assign(x, { sku: p.sku || x.sku, nombre: p.nombre || x.nombre, unidad: /m2|m²/i.test(p.unidad || '') ? 'm2' : 'unidad', proveedorId: p.proveedorId || null, proveedorNombre: p.proveedorId ? (provN[String(p.proveedorId)] || '') : '' });
      });
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ---- Lista. ?estado=pendiente (por defecto) | pedido | recibido | cancelado | todos, ?proveedorId=, ?q=
router.get('/', auth, async (req, res) => {
  try {
    const match = Object.assign({}, filtroOrg(req));
    const estado = txt(req.query.estado) || 'pendiente';
    if (estado !== 'todos') { if (!ESTADOS.includes(estado)) throw err(400, 'Estado inválido'); match.estado = estado; }
    if (req.query.proveedorId) { const pid = toObjectId(req.query.proveedorId); if (!pid) throw err(400, 'Proveedor inválido'); match.proveedorId = pid; }
    if (req.query.q) Object.assign(match, filtroBusqueda(req.query.q, ['clienteNombre', 'proveedorNombre', 'productoNombre', 'sku']));
    const out = await conReintento(async () => {
      const db = await getDb();
      const lista = await db.collection('pedidos_proveedor').find(match).sort({ createdAt: 1 }).limit(1000).toArray();
      const orgs = await db.collection('organizaciones').find({ _id: { $in: [...new Set(lista.map(p => String(p.orgId)))].map(toObjectId).filter(Boolean) } }, { projection: { nombre: 1 } }).toArray();
      const nombres = Object.fromEntries(orgs.map(o => [String(o._id), o.nombre]));
      return lista.map(p => Object.assign(p, { sucursal: nombres[String(p.orgId)] || '' }, p.ordenCompraNumero ? {} : { ordenCompraId: null }));
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// La cantidad se pide en unidades o en m²: lo elige quien anota; si no lo manda, se toma la unidad del producto.
function unidadPedido(u, producto) {
  const x = txt(u).toLowerCase().replace('²', '2');
  if (x === 'm2' || x === 'unidad') return x;
  return producto && /^m2$|m²/i.test(producto.unidad || '') ? 'm2' : 'unidad';
}

// Valida y arma los datos de un pedido (alta y edición).
async function armarDatos(db, req, b) {
  const proveedor = toObjectId(b.proveedorId) && await db.collection('proveedores').findOne({ _id: toObjectId(b.proveedorId) });
  if (!proveedor) throw err(400, 'Elegí el proveedor de la lista');
  const cantidad = Number(b.cantidad);
  if (!Number.isFinite(cantidad) || cantidad <= 0) throw err(400, 'La cantidad tiene que ser un número mayor a 0');
  let cliente = null;
  if (txt(b.clienteId)) {
    cliente = toObjectId(b.clienteId) && await db.collection('clientes').findOne({ _id: toObjectId(b.clienteId) });
    if (!cliente) throw err(400, 'El cliente elegido no existe');
  }
  let producto = null;
  if (txt(b.productoId)) {
    producto = toObjectId(b.productoId) && await db.collection('productos_catalogo').findOne(Object.assign({ _id: toObjectId(b.productoId) }, filtroOrg(req)));
    if (!producto) throw err(400, 'El producto elegido no existe');
  }
  const productoNombre = producto ? producto.nombre : txt(b.productoNombre);
  if (!productoNombre) throw err(400, 'Falta el producto');
  return {
    clienteId: cliente ? cliente._id : null,
    clienteNombre: cliente ? nombreCliente(cliente) : txt(b.clienteNombre),
    proveedorId: proveedor._id, proveedorNombre: nombreProveedor(proveedor),
    productoId: producto ? producto._id : null, sku: producto ? (producto.sku || '') : '', productoNombre,
    cantidad, unidad: unidadPedido(b.unidad, producto),
    nota: txt(b.nota).slice(0, 500)
  };
}

router.post('/', auth, async (req, res) => {
  try {
    const doc = await conReintento(async () => {
      const db = await getDb();
      const datos = await armarDatos(db, req, req.body || {});
      const ahora = new Date();
      const d = Object.assign(datos, {
        estado: 'pendiente', creadoPorId: req.usuario._id, creadoPorNombre: req.usuario.nombre || '', orgId: req.orgId, createdAt: ahora, updatedAt: ahora
      });
      d._id = (await db.collection('pedidos_proveedor').insertOne(d)).insertedId;
      return d;
    });
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Varios productos de una vez para el mismo cliente: { clienteId?, clienteNombre?, items: [{ proveedorId, productoId?, productoNombre?, cantidad, unidad, nota }] }. Todo o nada.
router.post('/lote', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const items = Array.isArray(b.items) ? b.items : [];
    if (!items.length) throw err(400, 'Agregá al menos un producto');
    if (items.length > 100) throw err(400, 'Máximo 100 productos por vez');
    const docs = await conReintento(async () => {
      const db = await getDb();
      const ahora = new Date();
      const armados = [];
      for (let i = 0; i < items.length; i++) {
        try { armados.push(await armarDatos(db, req, Object.assign({}, items[i], { clienteId: b.clienteId, clienteNombre: b.clienteNombre }))); }
        catch (e) { throw err(e.status || 400, `Producto ${i + 1}: ${e.message}`); }
      }
      // Agregar productos a un pedido que YA se le hizo al proveedor: entran directo como "pedido" (con la fecha de ese pedido). Solo administradores / Compras.
      const yaPedido = b.estado === 'pedido';
      if (yaPedido && !(req.usuario.rol.protegido || (req.usuario.rol.modulos || []).includes('compras'))) throw err(403, 'Agregar productos a un pedido ya hecho lo puede hacer un administrador o quien tiene el módulo Compras');
      let pedidoEn = ahora;
      if (yaPedido && txt(b.fechaPedido)) { const f = new Date(txt(b.fechaPedido) + 'T12:00:00-03:00'); if (!/^\d{4}-\d{2}-\d{2}$/.test(txt(b.fechaPedido)) || isNaN(f)) throw err(400, 'La fecha del pedido no es válida'); pedidoEn = f; }
      const docs = armados.map(d => Object.assign(d, { estado: yaPedido ? 'pedido' : 'pendiente', creadoPorId: req.usuario._id, creadoPorNombre: req.usuario.nombre || '', orgId: req.orgId, createdAt: ahora, updatedAt: ahora }, yaPedido ? { pedidoEn, pedidoPorNombre: req.usuario.nombre || '', agregadoAlPedido: true } : {}));
      await db.collection('pedidos_proveedor').insertMany(docs);
      return docs;
    });
    res.json({ ok: true, cantidad: docs.length });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// PDF del listado para mandarle al proveedor: { ids, mensaje, conCliente }. Los ids tienen que ser del mismo proveedor.
const LOGO_PNG_PATH = path.join(__dirname, 'public', 'assets', 'logo-piedra-negra.png');
router.post('/listado-pdf', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const oids = (Array.isArray(b.ids) ? b.ids : []).map(toObjectId).filter(Boolean).slice(0, 300);
    if (!oids.length) throw err(400, 'No elegiste ningún producto');
    const { items, prov } = await conReintento(async () => {
      const db = await getDb();
      const items = await db.collection('pedidos_proveedor').find(Object.assign({ _id: { $in: oids }, estado: { $ne: 'cancelado' } }, filtroExistentes(req))).sort({ productoNombre: 1 }).toArray();
      if (!items.length) throw err(404, 'No se encontraron los pedidos');
      if (new Set(items.map(i => String(i.proveedorId))).size > 1) throw err(400, 'El listado tiene que ser de un solo proveedor');
      const prov = await db.collection('proveedores').findOne({ _id: items[0].proveedorId }, { projection: { razonSocial: 1, nombreFantasia: 1, personaContacto: 1 } }) || {};
      // (12/12/2026) En el PDF va el código de ESE proveedor (cada uno tiene los suyos: Colomé, Ventamat...); si no lo tiene, el SKU.
      const pids = items.map(i => i.productoId).filter(Boolean);
      if (pids.length) {
        const { codigoDe } = require('./codigosProveedor');
        const prods = await db.collection('productos_catalogo').find({ _id: { $in: pids } }, { projection: { codigoExterno: 1, proveedorId: 1, codigosProveedor: 1 } }).toArray();
        const m = new Map(prods.map(p => [String(p._id), p]));
        for (const it of items) { const p = it.productoId && m.get(String(it.productoId)); const c = p ? codigoDe(p, it.proveedorId) : ''; if (c) it.codigoProveedor = c; }
      }
      return { items, prov };
    });
    const conCliente = !!b.conCliente;
    const pdf = new PDFDocument({ margin: 40, size: 'A4', bufferPages: true });
    const chunks = []; pdf.on('data', c => chunks.push(c));
    const fin = new Promise(r => pdf.on('end', r));
    const L = 40, R = pdf.page.width - 40;
    let logo = true; try { pdf.image(LOGO_PNG_PATH, L, 34, { height: 38 }); } catch (e) { logo = false; }
    if (!logo) pdf.font('Helvetica-Bold').fontSize(18).fillColor('#1f2937').text('PIEDRA NEGRA', L, 42, { lineBreak: false });
    pdf.font('Helvetica-Bold').fontSize(12).fillColor('#1f2937').text('PEDIDO A PROVEEDOR', L, 36, { width: R - L, align: 'right' });
    pdf.font('Helvetica').fontSize(10).fillColor('#555').text(new Date().toLocaleDateString('es-AR'), L, 52, { width: R - L, align: 'right' });
    pdf.y = 90;
    pdf.moveTo(L, pdf.y).lineTo(R, pdf.y).strokeColor('#1f2937').lineWidth(1.2).stroke();
    pdf.y += 12;
    pdf.font('Helvetica-Bold').fontSize(15).fillColor('#000').text(nombreProveedor(prov) || items[0].proveedorNombre, L, pdf.y);
    if (prov.personaContacto) pdf.font('Helvetica').fontSize(10).fillColor('#555').text('Atención: ' + prov.personaContacto);
    const msg = txt(b.mensaje).slice(0, 1000);
    if (msg) { pdf.moveDown(0.5); pdf.font('Helvetica').fontSize(11).fillColor('#000').text(msg, L, pdf.y, { width: R - L }); }
    pdf.moveDown(0.8);
    const wCant = 90, wCod = 90, wCli = conCliente ? 130 : 0, wProd = R - L - wCant - wCod - wCli;
    const xCod = L, xProd = L + wCod, xCant = xProd + wProd, xCli = xCant + wCant;
    const cab = () => {
      const y = pdf.y; pdf.rect(L, y - 3, R - L, 18).fill('#f3f4f6');
      pdf.font('Helvetica-Bold').fontSize(9).fillColor('#374151');
      pdf.text('CÓDIGO', xCod + 4, y + 2, { width: wCod - 6, lineBreak: false }); pdf.text('PRODUCTO', xProd, y + 2, { width: wProd - 6, lineBreak: false });
      pdf.text('CANTIDAD', xCant, y + 2, { width: wCant - 6, align: 'right', lineBreak: false }); if (conCliente) pdf.text('CLIENTE', xCli + 8, y + 2, { width: wCli - 8, lineBreak: false });
      pdf.y = y + 20;
    };
    cab();
    for (const it of items) {
      const nombre = it.productoNombre + (it.nota ? '\n' + it.nota : '');
      pdf.font('Helvetica').fontSize(10);
      const alto = Math.max(pdf.heightOfString(nombre, { width: wProd - 6 }), 12) + 8;
      if (pdf.y + alto > pdf.page.height - 60) { pdf.addPage(); pdf.y = 40; cab(); }
      const y = pdf.y;
      pdf.fillColor('#000').text(it.codigoProveedor || it.sku || '', xCod + 4, y, { width: wCod - 6, lineBreak: false });
      pdf.text(nombre, xProd, y, { width: wProd - 6 });
      pdf.font('Helvetica-Bold').text(`${Number(it.cantidad).toLocaleString('es-AR', { maximumFractionDigits: 2 })} ${it.unidad === 'm2' ? 'm²' : 'u.'}`, xCant, y, { width: wCant - 6, align: 'right', lineBreak: false });
      if (conCliente) pdf.font('Helvetica').text(it.clienteNombre || '', xCli + 8, y, { width: wCli - 8, lineBreak: false });
      pdf.moveTo(L, y + alto - 3).lineTo(R, y + alto - 3).strokeColor('#e5e7eb').lineWidth(0.7).stroke();
      pdf.y = y + alto;
    }
    pdf.end(); await fin;
    const nombreArchivo = 'pedido-' + (nombreProveedor(prov) || 'proveedor').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '.pdf';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${nombreArchivo}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.send(Buffer.concat(chunks));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Editar / cancelar. Por pedir: quien lo cargó o un administrador. Ya pedido al proveedor: un administrador o quien tiene el módulo Compras (el que hace los pedidos).
function puedeTocar(req, p) { return req.usuario.rol.protegido || String(p.creadoPorId) === String(req.usuario._id); }
router.put('/:id', auth, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      const p = await db.collection('pedidos_proveedor').findOne(Object.assign({ _id: toObjectId(req.params.id) }, filtroExistentes(req)));
      if (!p) throw err(404, 'Pedido no encontrado');
      if (p.estado === 'pendiente') { if (!puedeTocar(req, p)) throw err(403, 'Solo puede editarlo quien lo cargó o un administrador'); }
      else if (p.estado === 'pedido') { if (!(req.usuario.rol.protegido || (req.usuario.rol.modulos || []).includes('compras'))) throw err(403, 'Un pedido ya hecho al proveedor lo puede modificar un administrador o quien tiene el módulo Compras'); }
      else throw err(400, 'Un pedido recibido o cancelado no se puede editar');
      const datos = await armarDatos(db, req, req.body || {});
      const ahora = new Date();
      // Si ya estaba pedido, se deja constancia de qué cambió (cantidad, producto, proveedor…) para que se pueda avisar al proveedor.
      const cambios = [];
      if (p.estado === 'pedido') {
        if (Number(p.cantidad) !== datos.cantidad || p.unidad !== datos.unidad) cambios.push(`cantidad ${p.cantidad} ${p.unidad} → ${datos.cantidad} ${datos.unidad}`);
        if (String(p.productoId || '') !== String(datos.productoId || '') || p.productoNombre !== datos.productoNombre) cambios.push(`producto "${p.productoNombre}" → "${datos.productoNombre}"`);
        if (String(p.proveedorId) !== String(datos.proveedorId)) cambios.push(`proveedor ${p.proveedorNombre} → ${datos.proveedorNombre}`);
      }
      const set = Object.assign(datos, { updatedAt: ahora });
      // Fecha en que se le hizo el pedido al proveedor (se puede corregir si se hizo otro día).
      const fp = txt((req.body || {}).fechaPedido);
      if (fp) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(fp) || isNaN(new Date(fp + 'T12:00:00-03:00'))) throw err(400, 'La fecha del pedido no es válida');
        if (p.estado === 'pedido') set.pedidoEn = new Date(fp + 'T12:00:00-03:00');
      }
      if (p.estado === 'pedido') { set.modificadoEn = ahora; set.modificadoPorNombre = req.usuario.nombre || ''; set.ultimoCambio = cambios.join('; ') || 'sin cambios de cantidad ni producto'; }
      await db.collection('pedidos_proveedor').updateOne({ _id: p._id }, { $set: set });
      return { ok: true };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Cambio de estado de uno o varios: { ids: [...], estado: 'pedido' | 'recibido' | 'cancelado' | 'pendiente' (deshacer) }
router.post('/estado', auth, async (req, res) => {
  try {
    const { ids, estado, ordenCompraId, ordenCompraNumero } = req.body || {};
    if (!ESTADOS.includes(estado)) throw err(400, 'Estado inválido');
    const oids = (Array.isArray(ids) ? ids : []).map(toObjectId).filter(Boolean).slice(0, 500);
    if (!oids.length) throw err(400, 'No elegiste ningún pedido');
    const out = await conReintento(async () => {
      const db = await getDb();
      const col = db.collection('pedidos_proveedor');
      const ps = await col.find(Object.assign({ _id: { $in: oids } }, filtroExistentes(req))).toArray();
      if (estado === 'cancelado' && ps.some(p => !puedeTocar(req, p))) throw err(403, 'Solo puede cancelar quien lo cargó o un administrador');
      const ahora = new Date();
      const set = { estado, updatedAt: ahora };
      if (estado === 'pendiente') set.ordenCompraId = null, set.ordenCompraNumero = null;
      if (estado === 'pedido') Object.assign(set, { pedidoEn: ahora, pedidoPorNombre: req.usuario.nombre || '' }, toObjectId(ordenCompraId) ? { ordenCompraId: toObjectId(ordenCompraId), ordenCompraNumero: Number(ordenCompraNumero) || null } : {});
      if (estado === 'recibido') set.recibidoEn = ahora;
      if (estado === 'cancelado') set.canceladoEn = ahora;
      // Un pedido que YA estaba como "pedido" y ahora solo se vincula a una orden de compra conserva su fecha de pedido.
      let r;
      if (estado === 'pedido') {
        const yaPedidos = ps.filter(p => p.estado === 'pedido').map(p => p._id);
        const resto = ps.filter(p => p.estado !== 'pedido').map(p => p._id);
        const soloOrden = { updatedAt: ahora }; if (set.ordenCompraId) { soloOrden.ordenCompraId = set.ordenCompraId; soloOrden.ordenCompraNumero = set.ordenCompraNumero; }
        const a = yaPedidos.length ? await col.updateMany({ _id: { $in: yaPedidos } }, { $set: soloOrden }) : { modifiedCount: 0 };
        const c = resto.length ? await col.updateMany({ _id: { $in: resto } }, { $set: set }) : { modifiedCount: 0 };
        r = { modifiedCount: a.modifiedCount + c.modifiedCount };
      } else r = await col.updateMany({ _id: { $in: ps.map(p => p._id) } }, { $set: set });
      return { ok: true, modificados: r.modifiedCount, encontrados: ps.length, pedidos: oids.length };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;
