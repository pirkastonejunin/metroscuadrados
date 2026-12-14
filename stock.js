// ---------------------------------------------------------------------------
// Stock — depósitos, movimientos (ingresos/egresos/transferencias) y
// existencias actuales por producto y depósito. Se construye sobre el
// catálogo de Productos (`productos_catalogo`) — decisión ya cerrada, ver
// "Productos y Stock" en roadmap-modulos.md. Siguiente etapa después de
// Clientes y Proveedores, pedido de Mato el 29/9/2026 (saltando
// Atributos/variantes de producto, que Mato decidió no construir porque
// Piedra Negra no vende por talle/color).
//
// Campos de Dux relevados (a diferencia de Proveedores, este SÍ se pudo
// consultar): "Registrar ingresos y egresos de stock"
// (ayuda.duxsoftware.com.ar/es/articles/7860954) — un movimiento manual
// en Dux tiene: Fecha, Código Externo, Personal, Sucursal, Depósito,
// Observaciones, Producto, Tipo de Movimiento (INGRESO/EGRESO), Cantidad.
// Se sigue ese mismo esquema acá (`sucursal`, `codigoExterno`,
// `observaciones` como campos propios, aunque `sucursal` por ahora es
// texto libre — no hay módulo de Sucursales). Los artículos sobre
// "Consulta de stock" y "Transferencias entre depósitos" dieron 403 al
// intentar relevarlos (mismo problema que con Proveedores) — el diseño de
// depósitos/transferencias/stock-actual de acá es razonamiento propio
// sobre lo que hace falta, no una copia 1 a 1 de Dux.
//
// DECISIÓN DE ALCANCE v1 (a propósito afuera, para no intentar todo de
// una vez):
//   - `cantidadMinima`/`stockIdeal` quedan a nivel de PRODUCTO, no por
//     depósito (Dux los permite por depósito — acá se simplifica).
//   - El "stock en tránsito" y "reserva de stock" de Dux no se
//     construyen — son conceptos de Ventas/Compras, que todavía no
//     existen acá.
//   - Los movimientos son un LIBRO INMUTABLE: no hay edición ni borrado
//     de un movimiento ya cargado (igual que un libro contable) — un
//     error se corrige con otro movimiento en sentido contrario, nunca
//     editando el original. Por eso no hay PUT/DELETE de movimientos.
//   - Fábrica (`fabrica.js`) TODAVÍA sigue generando el archivo para
//     importar a mano en Dux — no se conectó (a propósito, en esta
//     vuelta) para que la carga diaria impacte acá directo. Es el
//     siguiente paso natural una vez que este módulo esté probado en uso
//     real (ver roadmap).
//
// Colecciones nuevas (en la misma base `calculadora_m2`):
//   depositos        : { nombre, direccion, notas, activo, orgId,
//                         createdAt, updatedAt }
//   stock_movimientos: { productoId, depositoId, tipo (ingreso/egreso),
//                         cantidad, motivo, sucursal, codigoExterno,
//                         observaciones, transferenciaId (si es una pata
//                         de una transferencia, liga ambos movimientos),
//                         usuarioNombre, fecha, orgId, createdAt }
//   stock_actual     : { productoId, depositoId, cantidad, orgId,
//                         actualizadoEn } — caché mantenido en cada
//                         movimiento (no se recalcula sumando el libro
//                         entero cada vez que se consulta).
//
// Módulo con clave propia ('stock'), datos separados por organización
// (mismo mecanismo orgId/resolverOrg/filtroOrg que el resto de la app).
//
// Integración (en server.js):
//   const stockRouter = require('./stock');
//   app.use('/api/stock', stockRouter);
// ---------------------------------------------------------------------------

const express = require('express');
const { MongoClient, ObjectId } = require('mongodb');
const { authUsuario, requiereModulo, resolverOrg, filtroOrg, asegurarOrgPorDefecto } = require('./usuarios');
const { exportarXlsx, exportarPlantillaXlsx, parsearXlsxBase64 } = require('./importExport');

const router = express.Router();
const DB_NAME = 'calculadora_m2';

let mongoClient;
let mongoConectando = null;
// Índices (1/10/2026, mismo motivo que en productos.js: "que ande más
// fluido" — depósitos y stock también se cargan seguido desde Nueva
// Venta/Stock sin índices).
let indicesListos = false;
async function asegurarIndices(db) {
  if (indicesListos) return;
  indicesListos = true;
  try {
    await Promise.all([
      db.collection('depositos').createIndex({ orgId: 1, activo: 1, nombre: 1 }),
      db.collection('stock_actual').createIndex({ orgId: 1, productoId: 1, depositoId: 1 }),
      db.collection('stock_movimientos').createIndex({ orgId: 1, fecha: -1, createdAt: -1 })
    ]);
  } catch (e) {
    indicesListos = false;
    console.error('No se pudieron crear los índices de stock:', e.message);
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
function err(status, message) { return Object.assign(new Error(message), { status }); }

const authAdmin = [authUsuario, resolverOrg, requiereModulo('stock')];

const TIPOS_MOVIMIENTO_VALIDOS = ['ingreso', 'egreso'];

// Columnas del Excel de import/export (30/9/2026, pedido de Mato: "todas
// las bases tengo que tener la posibilidad de importar y exportar") — ver
// importExport.js. Stock tiene TRES planillas distintas: depósitos
// (import/export), stock actual (solo export, es un caché calculado) y
// movimientos (export de historial + import para carga inicial de stock,
// que arma un movimiento de ingreso por cada fila con SKU+Depósito+Cantidad).
const COLUMNAS_DEPOSITOS = [
  { clave: 'nombre', titulo: 'Nombre' },
  { clave: 'direccion', titulo: 'Dirección' },
  { clave: 'notas', titulo: 'Notas' }
];
const COLUMNAS_STOCK_ACTUAL = [
  { clave: 'sku', titulo: 'SKU' },
  { clave: 'nombre', titulo: 'Producto' },
  { clave: 'deposito', titulo: 'Depósito' },
  { clave: 'cantidad', titulo: 'Cantidad', tipo: 'numero' },
  { clave: 'cantidadComprometida', titulo: 'Comprometido', tipo: 'numero' },
  { clave: 'disponible', titulo: 'Disponible', tipo: 'numero' },
  { clave: 'unidad', titulo: 'Unidad' },
  { clave: 'cantidadMinima', titulo: 'Cantidad mínima', tipo: 'numero' },
  { clave: 'stockIdeal', titulo: 'Stock ideal', tipo: 'numero' }
];
const COLUMNAS_MOVIMIENTOS_EXPORT = [
  { clave: 'fecha', titulo: 'Fecha', tipo: 'fecha' },
  { clave: 'tipo', titulo: 'Tipo' },
  { clave: 'sku', titulo: 'SKU' },
  { clave: 'producto', titulo: 'Producto' },
  { clave: 'deposito', titulo: 'Depósito' },
  { clave: 'cantidad', titulo: 'Cantidad', tipo: 'numero' },
  { clave: 'motivo', titulo: 'Motivo' },
  { clave: 'sucursal', titulo: 'Sucursal' },
  { clave: 'codigoExterno', titulo: 'Código externo' },
  { clave: 'observaciones', titulo: 'Observaciones' },
  { clave: 'usuarioNombre', titulo: 'Usuario' }
];
// Para el import (carga inicial de stock): mismas columnas mínimas que
// pide el form manual de "Nuevo movimiento".
const COLUMNAS_MOVIMIENTOS_IMPORT = [
  { clave: 'sku', titulo: 'SKU' },
  { clave: 'deposito', titulo: 'Depósito' },
  { clave: 'tipo', titulo: 'Tipo (ingreso/egreso)' },
  { clave: 'cantidad', titulo: 'Cantidad', tipo: 'numero' },
  { clave: 'motivo', titulo: 'Motivo' },
  { clave: 'observaciones', titulo: 'Observaciones' }
];

function normalizarTexto(v) { return (v === undefined || v === null) ? '' : String(v).trim(); }

function normalizarCantidad(v, etiqueta) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw err(400, `${etiqueta} tiene que ser un número mayor a 0`);
  return n;
}

function normalizarFecha(v) {
  if (!v) return new Date();
  const d = new Date(v);
  if (isNaN(d.getTime())) throw err(400, 'La fecha es inválida');
  return d;
}

// -----------------------------------------------------------------------
// Depósitos
// -----------------------------------------------------------------------

router.get('/depositos', authAdmin, async (req, res) => {
  try {
    const soloActivos = req.query.incluirInactivos !== '1';
    const match = Object.assign({}, filtroOrg(req));
    if (soloActivos) match.activo = { $ne: false };
    const depositos = await conReintento(async () => {
      const db = await getDb();
      return db.collection('depositos').find(match).sort({ nombre: 1 }).toArray();
    });
    res.json(depositos);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/depositos', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando antes de crear un depósito.');
    const nombre = normalizarTexto(req.body && req.body.nombre);
    if (!nombre) throw err(400, 'El nombre del depósito es obligatorio');
    const direccion = normalizarTexto(req.body && req.body.direccion);
    const notas = normalizarTexto(req.body && req.body.notas);
    const doc = await conReintento(async () => {
      const db = await getDb();
      const match = Object.assign({ nombre, activo: { $ne: false } }, filtroOrg(req));
      const existente = await db.collection('depositos').findOne(match);
      if (existente) throw err(400, `Ya hay un depósito activo llamado "${nombre}".`);
      const ahora = new Date();
      const nuevo = { nombre, direccion, notas, activo: true, orgId: req.orgId, createdAt: ahora, updatedAt: ahora };
      const r = await db.collection('depositos').insertOne(nuevo);
      return Object.assign({ _id: r.insertedId }, nuevo);
    });
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.put('/depositos/:id', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const nombre = normalizarTexto(req.body && req.body.nombre);
    if (!nombre) throw err(400, 'El nombre del depósito es obligatorio');
    const direccion = normalizarTexto(req.body && req.body.direccion);
    const notas = normalizarTexto(req.body && req.body.notas);
    const doc = await conReintento(async () => {
      const db = await getDb();
      const matchDup = Object.assign({ nombre, activo: { $ne: false }, _id: { $ne: id } }, filtroOrg(req));
      const existente = await db.collection('depositos').findOne(matchDup);
      if (existente) throw err(400, `Ya hay otro depósito activo llamado "${nombre}".`);
      const match = Object.assign({ _id: id }, filtroOrg(req));
      const update = { nombre, direccion, notas, updatedAt: new Date() };
      // Permite reactivar un depósito desactivado desde la misma pantalla
      // de edición (1/10/2026, pedido de Mato: alta de depósitos en Bases
      // y catálogos, mismo criterio que rubros/subrubros).
      if (req.body && req.body.activo !== undefined) update.activo = !!req.body.activo;
      const r = await db.collection('depositos').findOneAndUpdate(
        match,
        { $set: update },
        { returnDocument: 'after' }
      );
      return r && r.value !== undefined ? r.value : r;
    });
    if (!doc) throw err(404, 'Depósito no encontrado');
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.delete('/depositos/:id', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    await conReintento(async () => {
      const db = await getDb();
      const match = Object.assign({ _id: id }, filtroOrg(req));
      const r = await db.collection('depositos').updateOne(match, { $set: { activo: false, updatedAt: new Date() } });
      if (!r.matchedCount) throw err(404, 'Depósito no encontrado');
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Import / export de depósitos en Excel (.xlsx) — ver importExport.js.
router.get('/depositos/export', authAdmin, async (req, res) => {
  try {
    const match = Object.assign({ activo: { $ne: false } }, filtroOrg(req));
    const depositos = await conReintento(async () => {
      const db = await getDb();
      return db.collection('depositos').find(match).sort({ nombre: 1 }).toArray();
    });
    exportarXlsx(res, 'depositos.xlsx', COLUMNAS_DEPOSITOS, depositos);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/depositos/plantilla-import', authAdmin, (req, res) => {
  exportarPlantillaXlsx(res, 'plantilla-depositos.xlsx', COLUMNAS_DEPOSITOS);
});

router.post('/depositos/import', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando antes de importar.');
    const filas = parsearXlsxBase64((req.body || {}).archivoBase64, COLUMNAS_DEPOSITOS);
    if (!filas.length) throw err(400, 'El Excel no tiene filas de datos');
    const resultado = await conReintento(async () => {
      const db = await getDb();
      let creados = 0, actualizados = 0;
      const errores = [];
      for (const fila of filas) {
        try {
          const nombre = normalizarTexto(fila.nombre);
          if (!nombre) throw err(400, 'Falta el nombre del depósito');
          const direccion = normalizarTexto(fila.direccion);
          const notas = normalizarTexto(fila.notas);
          const match = Object.assign({ nombre, activo: { $ne: false } }, filtroOrg(req));
          const existente = await db.collection('depositos').findOne(match);
          const ahora = new Date();
          if (existente) {
            await db.collection('depositos').updateOne({ _id: existente._id }, { $set: { direccion, notas, updatedAt: ahora } });
            actualizados++;
          } else {
            await db.collection('depositos').insertOne({ nombre, direccion, notas, activo: true, orgId: req.orgId, createdAt: ahora, updatedAt: ahora });
            creados++;
          }
        } catch (e) {
          errores.push({ fila: fila.__fila, motivo: e.message });
        }
      }
      return { creados, actualizados, errores };
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Stock actual (caché por producto + depósito)
// -----------------------------------------------------------------------

// Aplica un movimiento al caché de stock_actual — suma si es ingreso,
// resta si es egreso. Devuelve la cantidad resultante.
async function aplicarAlStockActual(db, req, productoId, depositoId, tipo, cantidad) {
  const delta = tipo === 'ingreso' ? cantidad : -cantidad;
  const match = Object.assign({ productoId, depositoId }, filtroOrg(req));
  const r = await db.collection('stock_actual').findOneAndUpdate(
    match,
    { $inc: { cantidad: delta }, $set: { actualizadoEn: new Date() }, $setOnInsert: Object.assign({ productoId, depositoId }, filtroOrg(req)) },
    { upsert: true, returnDocument: 'after' }
  );
  const doc = r && r.value !== undefined ? r.value : r;
  return doc ? doc.cantidad : delta;
}

// Detalle de qué ventas componen el "comprometido" de un producto en un
// depósito (2/10/2026, pedido de Mato: poder ver a qué cliente y cuánta
// cantidad corresponde ese número antes de hacer click). Lee directo de
// la colección `ventas` — mismo criterio ya usado en este archivo para
// replicar la mínima lógica necesaria de otro módulo sin importarlo.
router.get('/comprometido', authAdmin, async (req, res) => {
  try {
    const productoId = toObjectId(req.query.productoId);
    // (3/10/2026) la fila "Sin depósito asignado" de Stock manda
    // depositoId='null' (texto) para pedir el detalle de ESE grupo — no
    // es un id real, así que no se intenta convertir a ObjectId.
    const sinDeposito = req.query.depositoId === 'null';
    const depositoId = sinDeposito ? null : toObjectId(req.query.depositoId);
    if (!productoId || (!sinDeposito && !depositoId)) throw err(400, 'Falta productoId o depositoId');
    const resultado = await conReintento(async () => {
      const db = await getDb();
      // (3/10/2026, pedido de Mato: "una venta puede tener varios
      // remitos... el cliente puede retirar parcialmente") una venta
      // "parcialmente_entregada" también tiene parte comprometida (lo
      // que todavía no se entregó), así que entra en este listado igual
      // que "pendiente" — y la cantidad que aporta es la PENDIENTE del
      // ítem, no el total original (lo ya entregado dejó de estar
      // comprometido al generarse su remito).
      // Las ventas sin depósito asignado (típico de lo importado de Dux) cuentan contra el depósito Junín de su sucursal, igual que en "Recalcular comprometido" (10/11/2026)
      let filtroDep = { depositoId };
      if (depositoId) {
        const dep = await db.collection('depositos').findOne({ _id: depositoId });
        if (dep && dep.orgId && /jun[ií]n/i.test(dep.nombre || '')) filtroDep = { $or: [{ depositoId }, { depositoId: null, orgId: dep.orgId }] };
      }
      const ventas = await db.collection('ventas').find(Object.assign({
        estado: { $in: ['pendiente', 'parcialmente_entregada'] }, canceladaPorNota: { $ne: true }, tipoComprobante: { $nin: ['nota_credito', 'nota_debito'] }, 'items.productoId': productoId
      }, filtroDep)).sort({ fecha: 1 }).toArray(); // sin filtro de sucursal: el depósito es compartido y el comprometido suma las ventas de TODAS (16/10/2026, pedido de Mato)
      const orgs = await db.collection('organizaciones').find({ _id: { $in: [...new Set(ventas.map(v => String(v.orgId || '')).filter(Boolean))].map(toObjectId).filter(Boolean) } }).project({ nombre: 1 }).toArray();
      const nombreOrg = new Map(orgs.map(o => [String(o._id), o.nombre]));
      return ventas.map(v => {
        const item = (v.items || []).find(it => String(it.productoId) === String(productoId));
        const cantidad = item ? Math.max(0, item.cantidad - (item.cantidadEntregada || 0) - (item.cantidadAcreditada || 0) - (item.cantidadCerrada || 0)) : 0;
        return {
          ventaId: v._id,
          clienteId: v.clienteId || null,
          letra: v.letra || null,
          numero: v.numero,
          numeroOriginal: v.numeroOriginal || null,
          tipoComprobante: v.tipoComprobante,
          clienteNombre: v.clienteNombre,
          cantidad,
          fecha: v.fecha,
          sucursal: nombreOrg.get(String(v.orgId || '')) || '',
          propia: !req.orgId || String(v.orgId) === String(req.orgId)
        };
      }).filter(v => v.cantidad > 0);
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Recalcula el "comprometido" desde las ventas (14/10/2026, pedido de Mato: había comprometido sin venta que lo explique en
// lo migrado de Dux). Comprometido = lo pendiente de entrega de las ventas no anuladas que reservaron stock (stockComprometido).
// body: { aplicar?: bool, productoId? } — sin aplicar solo informa las diferencias.
router.post('/recalcular-comprometido', authAdmin, async (req, res) => {
  try {
    const aplicar = !!(req.body && req.body.aplicar);
    const productoId = req.body && req.body.productoId ? toObjectId(req.body.productoId) : null;
    const todas = !!req.vistaTodas; // vista "todas las sucursales": se recalculan todas juntas, cada venta contra el stock de su propia sucursal
    const fOrg = todas ? {} : filtroOrg(req);
    const resultado = await conReintento(async () => {
      const db = await getDb();
      // Incluye todas las ventas pendientes de entrega, tengan o no la marca de "reservada" y sean cargadas acá o importadas de Dux.
    const filtroV = Object.assign({ estado: { $in: ['pendiente', 'parcialmente_entregada'] }, canceladaPorNota: { $ne: true }, tipoComprobante: { $nin: ['nota_credito', 'nota_debito'] } }, fOrg);
      if (productoId) filtroV['items.productoId'] = productoId;
      // El depósito es compartido entre sucursales y en Stock cada fila suma lo comprometido por TODAS (ver aplicarComprometidoVivo), así
      // que el recálculo compara contra las ventas y filas de todas las sucursales (9/12/2026, pedido de Mato: LAJA mostraba 74,2 con ventas
      // por 37,1 y "Recalcular" no lo corregía porque el sobrante estaba en una fila de otra sucursal o sin sucursal). Vincular productos,
      // reasignar depósitos y marcar reservas sigue siendo solo para las ventas de la sucursal actual.
      const filtroTodas = Object.assign({}, filtroV); delete filtroTodas.orgId;
      const ventasTodas = await db.collection('ventas').find(filtroTodas).project({ items: 1, depositoId: 1, orgId: 1, stockComprometido: 1, numero: 1, numeroOriginal: 1, clienteNombre: 1, estado: 1 }).toArray();
      const esPropia = v => todas || !fOrg.orgId || String(v.orgId) === String(fOrg.orgId);
      const ventas = ventasTodas.filter(esPropia);
      // Ítems sin producto vinculado (típico de Dux): se vinculan por SKU/código, o por nombre exacto si es único (10/11/2026)
      const norm = t => String(t == null ? '' : t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
      let vinculados = 0; const ventasVinculadas = new Set();
      const hayHuerfanos = ventas.some(v => (v.items || []).some(it => !it.productoId));
      if (hayHuerfanos) {
        const cat = await db.collection('productos_catalogo').find(Object.assign({ activo: { $ne: false } }, fOrg)).project({ sku: 1, nombre: 1, codigoExterno: 1, orgId: 1 }).toArray();
        const porSku = new Map(), porNombre = new Map(); // por sucursal: un SKU igual en otra sucursal no es el mismo producto
        for (const c of cat) { if (c.sku) porSku.set(String(c.orgId) + '|' + norm(c.sku), c._id); const n = String(c.orgId) + '|' + norm(c.nombre); if (norm(c.nombre)) porNombre.set(n, porNombre.has(n) ? false : c._id); }
        for (const v of ventas) for (const it of (v.items || [])) {
          if (it.productoId) continue;
          const ok = String(v.orgId) + '|'; const id = porSku.get(ok + norm(it.sku || it.codigo)) || porNombre.get(ok + norm(it.nombre || it.descripcion || it.producto)) || null;
          if (id) { it.productoId = id; it._vinculadoAhora = true; vinculados++; ventasVinculadas.add(String(v._id)); }
        }
      }
      const conPendiente = v => (v.items || []).some(it => it.productoId && (it.cantidad || 0) - (it.cantidadEntregada || 0) - (it.cantidadAcreditada || 0) - (it.cantidadCerrada || 0) > 0);
      const ventasSinReserva = ventasTodas.filter(v => !v.stockComprometido && conPendiente(v)).length;
      // Lo comprometido sin depósito va contra el depósito Junín de su sucursal (15/10/2026, pedido de Mato).
      // Se calcula siempre (igual que el detalle de "comprometido"), pero el depósito de la venta se guarda solo en el recálculo general
      // de la sucursal propia: cambiar el depósito de una venta afecta a todos sus productos.
      const juninPorOrg = new Map();
      for (const v of ventasTodas) {
        const k0 = String(v.orgId);
        if (!v.depositoId && !juninPorOrg.has(k0)) {
          const d = await db.collection('depositos').findOne({ orgId: v.orgId, activo: { $ne: false }, nombre: /jun[ií]n/i });
          juninPorOrg.set(k0, d ? d._id : null);
        }
        if (!v.depositoId && juninPorOrg.get(k0)) v.depositoId = juninPorOrg.get(k0), v._reasignada = !productoId && esPropia(v);
      }
      const esperado = new Map();
      const k = (o, p, d) => `${o}|${p}|${d == null ? 'null' : d}`;
      for (const v of ventasTodas) for (const it of (v.items || [])) {
        if (!it.productoId) continue;
        if (productoId && String(it.productoId) !== String(productoId)) continue;
        const pend = Math.max(0, (it.cantidad || 0) - (it.cantidadEntregada || 0) - (it.cantidadAcreditada || 0) - (it.cantidadCerrada || 0));
        if (pend <= 0) continue;
        const key = k(v.orgId, it.productoId, v.depositoId);
        const e = esperado.get(key) || { orgId: v.orgId, productoId: it.productoId, depositoId: v.depositoId || null, cantidad: 0 };
        e.cantidad += pend; esperado.set(key, e);
      }
      // Filas de todas las sucursales (y las que quedaron sin sucursal) que tengan algo comprometido o alguna venta que las explique.
      const filtroS = productoId ? { productoId } : {};
      const filas = await db.collection('stock_actual').find(filtroS).project({ orgId: 1, productoId: 1, depositoId: 1, cantidadComprometida: 1 }).toArray();
      const cambios = [];
      for (const f of filas) {
        const key = k(f.orgId, f.productoId, f.depositoId);
        const exp = esperado.get(key); esperado.delete(key); // si hay filas repetidas, la primera lleva lo esperado y las demás quedan en 0
        const nuevo = Math.round(((exp ? exp.cantidad : 0)) * 100) / 100;
        const actual = Math.round((f.cantidadComprometida || 0) * 100) / 100;
        if (Math.abs(nuevo - actual) > 1e-9) cambios.push({ _id: f._id, productoId: f.productoId, depositoId: f.depositoId || null, antes: actual, despues: nuevo });
      }
      const nuevas = [...esperado.values()];
      if (aplicar) {
        for (const v of ventas) if (ventasVinculadas.has(String(v._id))) await db.collection('ventas').updateOne({ _id: v._id }, { $set: { items: v.items.map(it => { const n = Object.assign({}, it); delete n._vinculadoAhora; return n; }) } });
        const sinMarca = ventasTodas.filter(v => !v.stockComprometido && (esPropia(v) || conPendiente(v))).map(v => v._id); // quedan reservadas: si no, al hacer el remito se reservarían otra vez
        if (sinMarca.length) await db.collection('ventas').updateMany({ _id: { $in: sinMarca } }, { $set: { stockComprometido: true } });
        for (const v of ventas) if (v._reasignada) await db.collection('ventas').updateOne({ _id: v._id, depositoId: null }, { $set: { depositoId: v.depositoId } });
        for (const c of cambios) await db.collection('stock_actual').updateOne({ _id: c._id }, { $set: { cantidadComprometida: c.despues, actualizadoEn: new Date() } });
        for (const e of nuevas) await db.collection('stock_actual').updateOne({ orgId: e.orgId, productoId: e.productoId, depositoId: e.depositoId }, { $set: { cantidadComprometida: Math.round(e.cantidad * 100) / 100 }, $setOnInsert: { cantidad: 0 } }, { upsert: true });
      }
      // Ventas pendientes con productos que no están vinculados al catálogo (típico de lo importado de Dux): por eso no suman al comprometido.
      const sinVincular = ventas.filter(v => (v.items || []).some(it => !it.productoId && (it.cantidad || 0) - (it.cantidadEntregada || 0) - (it.cantidadAcreditada || 0) - (it.cantidadCerrada || 0) > 0)).slice(0, 30).map(v => ({
        ventaId: v._id, comprobante: v.numeroOriginal || ('Nº ' + v.numero), cliente: v.clienteNombre || '', estado: v.estado,
        items: (v.items || []).filter(it => !it.productoId).slice(0, 4).map(it => [it.sku || it.codigo || '', it.nombre || it.descripcion || it.producto || ''].filter(Boolean).join(' · ') || '(sin descripción)') }));
      const lista = vs => vs.slice(0, 60).map(v => ({ comprobante: v.numeroOriginal || ('Nº ' + v.numero), cliente: v.clienteNombre || '', productos: (v.items || []).filter(it => (it.cantidad || 0) - (it.cantidadEntregada || 0) - (it.cantidadAcreditada || 0) - (it.cantidadCerrada || 0) > 0).slice(0, 3).map(it => (it.sku || it.nombre || '') + (it.productoId ? '' : ' (sin vincular)')).join(' | ') }));
      return { aplicado: aplicar, ventasPendientes: ventasTodas.filter(conPendiente).length, ventasReservadas: lista(ventasTodas.filter(v => !v.stockComprometido && conPendiente(v))), itemsVinculados: vinculados, sinVincular, ventasSinReserva, filasCorregidas: cambios.length + nuevas.length, unidadesQuitadas: Math.round(cambios.reduce((s, c) => s + Math.max(0, c.antes - c.despues), 0) * 100) / 100 };
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Rubro/marca para los filtros de "Stock actual" (2/10/2026, pedido de
// Mato) — mismo patrón que ya tiene Productos (GET /rubros, GET /marcas),
// replicado acá en vez de importar ese router porque un usuario con solo
// el módulo 'stock' habilitado no necesariamente tiene acceso a
// 'productos' (mismo criterio que ya se usa en el resto de este archivo
// para clientes/productos/depósitos de Ventas).
router.get('/rubros', authAdmin, async (req, res) => {
  try {
    const match = Object.assign({ activo: { $ne: false }, rubro: { $nin: [null, ''] } }, filtroOrg(req));
    const rubros = await conReintento(async () => {
      const db = await getDb();
      return db.collection('productos_catalogo').distinct('rubro', match);
    });
    res.json(rubros.sort((a, b) => a.localeCompare(b, 'es')));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.get('/marcas', authAdmin, async (req, res) => {
  try {
    const match = Object.assign({ activo: { $ne: false }, marca: { $nin: [null, ''] } }, filtroOrg(req));
    const marcas = await conReintento(async () => {
      const db = await getDb();
      return db.collection('productos_catalogo').distinct('marca', match);
    });
    res.json(marcas.sort((a, b) => a.localeCompare(b, 'es')));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Resumen por depósito (7/10/2026, pedido de Mato): unidades y valor (a costo)
// de lo que hay en cada depósito, para las tarjetas de Stock actual. El valor
// es cantidad física × costo del producto, por moneda; los productos sin costo
// cargado no suman al valor y se cuentan aparte (`sinCosto`).
router.get('/resumen-depositos', authAdmin, async (req, res) => {
  try {
    const resultado = await conReintento(async () => {
      const db = await getDb();
      // Tarjetas dinámicas (13/10/2026): respetan la búsqueda, el rubro y la marca de la pantalla. Las tarjetas de depósito ignoran el
      // depósito elegido (para poder cambiar de uno a otro); comprometido y faltante sí lo respetan.
      const depSel = req.query.depositoId ? toObjectId(req.query.depositoId) : null;
      let idsPermitidos = null;
      if (req.query.q || req.query.rubro || req.query.marca) {
        const mp = Object.assign({ activo: { $ne: false } }, filtroOrg(req));
        if (req.query.rubro) mp.rubro = req.query.rubro;
        if (req.query.marca) mp.marca = req.query.marca;
        const palabras = String(req.query.q || '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
        if (palabras.length) mp.$and = palabras.map(w => { const re = new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); return { $or: [{ nombre: re }, { sku: re }, { codigosAlternativos: re }] }; });
        idsPermitidos = new Set((await db.collection('productos_catalogo').find(mp).project({ _id: 1 }).toArray()).map(p => String(p._id)));
      }
      const permitido = (e) => !idsPermitidos || idsPermitidos.has(String(e.productoId));
      const [todasBrutas, depositos] = await Promise.all([
        db.collection('stock_actual').find(filtroOrg(req)).toArray(),
        db.collection('depositos').find(Object.assign({ activo: { $ne: false } }, filtroOrg(req))).toArray()
      ]);
      const conFila = new Set(todasBrutas.map(e => String(e.productoId)));
      const todas = (await aplicarComprometidoVivo(db, req, todasBrutas, p => !req.orgId || conFila.has(String(p)))).filter(permitido);
      const existencias = todas.filter(e => e.depositoId != null);
      const ids = Array.from(new Set(existencias.map(e => String(e.productoId)))).map(toObjectId).filter(Boolean);
      const prods = ids.length ? await db.collection('productos_catalogo').find({ _id: { $in: ids } }).project({ costo: 1, moneda: 1 }).toArray() : [];
      const porProd = new Map(prods.map(p => [String(p._id), p]));
      const mapa = new Map(depositos.map(d => [String(d._id), { depositoId: d._id, nombre: d.nombre, unidades: 0, productos: 0, comprometido: 0, valor: {}, sinCosto: 0 }]));
      // Comprometido y faltante (acceso rápido): incluye la demanda sin depósito asignado. Faltante = lo comprometido que supera el stock físico.
      const comprometidoTotal = { unidades: 0, filas: 0 }, faltante = { unidades: 0, filas: 0 };
      for (const e of todas) {
        if (depSel && String(e.depositoId) !== String(depSel)) continue;
        const comp = Number(e.cantidadComprometida) || 0;
        if (comp > 0) { comprometidoTotal.unidades += comp; comprometidoTotal.filas += 1; }
        const disp = (Number(e.cantidad) || 0) - comp;
        if (disp < 0) { faltante.unidades += -disp; faltante.filas += 1; }
      }
      const total = { unidades: 0, productos: 0, comprometido: 0, valor: {}, sinCosto: 0 };
      for (const e of existencias) {
        const d = mapa.get(String(e.depositoId));
        if (!d) continue;
        const cant = Number(e.cantidad) || 0;
        const p = porProd.get(String(e.productoId));
        const costo = p && Number(p.costo) > 0 ? Number(p.costo) : 0;
        const mon = (p && p.moneda) || 'ARS';
        for (const b of [d, total]) {
          b.unidades += cant;
          b.comprometido += Number(e.cantidadComprometida) || 0;
          if (cant > 0) b.productos += 1;
          if (cant > 0 && !costo) b.sinCosto += 1;
          if (cant > 0 && costo) b.valor[mon] = (b.valor[mon] || 0) + cant * costo;
        }
      }
      return { depositos: [...mapa.values()].sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es')), total, comprometidoTotal, faltante };
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Comprometido calculado EN VIVO desde las ventas pendientes (10/12/2026, pedido de Mato: PRISMA mostraba 25,41 y el detalle sumaba 33,66).
// Antes la pantalla mostraba un acumulado guardado en stock_actual que se desfasaba (reservas que se perdían o se duplicaban entre
// sucursales). Ahora el número sale del mismo cálculo que el detalle: lo pendiente de entrega de las ventas no anuladas de TODAS las
// sucursales (el depósito es compartido); las ventas sin depósito cuentan contra el depósito Junín de su sucursal.
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
async function comprometidoVivo(db) {
  const ventas = await db.collection('ventas').find({
    estado: { $in: ['pendiente', 'parcialmente_entregada'] }, canceladaPorNota: { $ne: true }, tipoComprobante: { $nin: ['nota_credito', 'nota_debito'] }, 'items.productoId': { $exists: true, $ne: null }
  }).project({ items: 1, depositoId: 1, orgId: 1 }).toArray();
  const juninPorOrg = new Map();
  const mapa = new Map();
  for (const v of ventas) {
    let dep = v.depositoId || null;
    if (!dep) {
      const k0 = String(v.orgId);
      if (!juninPorOrg.has(k0)) {
        const d = v.orgId ? await db.collection('depositos').findOne({ orgId: v.orgId, activo: { $ne: false }, nombre: /jun[ií]n/i }) : null;
        juninPorOrg.set(k0, d ? d._id : null);
      }
      dep = juninPorOrg.get(k0);
    }
    for (const it of (v.items || [])) {
      if (!it.productoId) continue;
      const pend = Math.max(0, (it.cantidad || 0) - (it.cantidadEntregada || 0) - (it.cantidadAcreditada || 0) - (it.cantidadCerrada || 0));
      if (pend <= 0) continue;
      const k = String(it.productoId) + '|' + (dep ? String(dep) : 'null');
      const e = mapa.get(k) || { productoId: it.productoId, depositoId: dep || null, cantidad: 0 };
      e.cantidad += pend; mapa.set(k, e);
    }
  }
  return mapa;
}
// Une las filas repetidas del mismo producto y depósito (en "Todas" vienen una por sucursal) y les pone el comprometido en vivo.
// Con `incluir(productoId, depositoId)` agrega filas para lo comprometido que todavía no tiene registro de stock.
async function aplicarComprometidoVivo(db, req, docs, incluir) {
  const mapa = await comprometidoVivo(db);
  const porClave = new Map();
  for (const e of docs) {
    const k = String(e.productoId) + '|' + (e.depositoId ? String(e.depositoId) : 'null');
    const ya = porClave.get(k);
    if (ya) { ya.cantidad = r2((Number(ya.cantidad) || 0) + (Number(e.cantidad) || 0)); continue; }
    porClave.set(k, Object.assign({}, e, { cantidad: r2(e.cantidad) }));
  }
  for (const [k, e] of porClave) e.cantidadComprometida = r2(mapa.has(k) ? mapa.get(k).cantidad : 0);
  if (incluir) for (const [k, m] of mapa) if (!porClave.has(k) && incluir(m.productoId, m.depositoId)) porClave.set(k, { productoId: m.productoId, depositoId: m.depositoId, orgId: req.orgId || null, cantidad: 0, cantidadComprometida: r2(m.cantidad) });
  return [...porClave.values()];
}

router.get('/actual', authAdmin, async (req, res) => {
  try {
    const match = Object.assign({}, filtroOrg(req));
    if (req.query.depositoId) {
      const depId = toObjectId(req.query.depositoId);
      if (!depId) throw err(400, 'depositoId inválido');
      match.depositoId = depId;
    }
    if (req.query.productoId) {
      const prodId = toObjectId(req.query.productoId);
      if (!prodId) throw err(400, 'productoId inválido');
      match.productoId = prodId;
    }
    const resultado = await conReintento(async () => {
      const db = await getDb();
      // (3/10/2026, "inventario tarda") antes se bajaba TODO el catálogo
      // (25.000+ productos) en cada carga. Ahora solo se piden los productos
      // que tienen existencias, y rubro/marca/búsqueda se filtran en Mongo.
      const [brutas, depositos] = await Promise.all([
        db.collection('stock_actual').find(match).toArray(),
        db.collection('depositos').find(filtroOrg(req)).toArray()
      ]);
      const existencias = await aplicarComprometidoVivo(db, req, brutas, (p, d) => (!match.productoId || String(p) === String(match.productoId)) && (!match.depositoId || String(d) === String(match.depositoId)));
      const idsProd = Array.from(new Set(existencias.map(e => String(e.productoId)))).map(toObjectId).filter(Boolean);
      const matchProd = Object.assign({ activo: { $ne: false }, _id: { $in: idsProd } }, filtroOrg(req));
      if (req.query.rubro) matchProd.rubro = req.query.rubro;
      if (req.query.marca) matchProd.marca = req.query.marca;
      if (req.query.q) {
        const palabras = String(req.query.q).trim().split(/\s+/).filter(Boolean).slice(0, 6);
        if (palabras.length) matchProd.$and = palabras.map(w => {
          const re = new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
          return { $or: [{ nombre: re }, { sku: re }, { codigosAlternativos: re }] };
        });
      }
      const productos = idsProd.length
        ? await db.collection('productos_catalogo').find(matchProd)
            .project({ sku: 1, nombre: 1, unidad: 1, cantidadMinima: 1, stockIdeal: 1, rubro: 1, marca: 1 }).toArray()
        : [];
      const productosPorId = new Map(productos.map(p => [String(p._id), p]));
      const depositosPorId = new Map(depositos.map(d => [String(d._id), d]));
      let filas = existencias
        .filter(e => productosPorId.has(String(e.productoId)))
        // Filtros por rubro/marca (2/10/2026, pedido de Mato) — van sobre
        // el producto, no sobre stock_actual, así que se resuelven acá
        // contra el mismo mapa que ya se armó para el join.
        .filter(e => {
          const p = productosPorId.get(String(e.productoId));
          if (req.query.rubro && p.rubro !== req.query.rubro) return false;
          if (req.query.marca && p.marca !== req.query.marca) return false;
          return true;
        })
        .map(e => {
          const p = productosPorId.get(String(e.productoId));
          const d = depositosPorId.get(String(e.depositoId));
          // cantidadComprometida (2/10/2026): reservada por ventas que
          // todavía no generaron remito — ver ventas.js. "Disponible" es
          // lo que realmente se puede vender de nuevo.
          //
          // (3/10/2026, pedido de Mato: "quiero que comprometas la
          // mercaderia igual independientemente si hay deposito o no")
          // un depositoId `null` es la fila de lo comprometido por
          // ventas pendientes que todavía NO tienen depósito asignado
          // — no es un depósito real eliminado, así que se distingue
          // con su propia etiqueta, y no cuenta para "bajo mínimo" (no
          // hay stock físico ahí, nunca lo va a haber: es solo demanda
          // sin asignar todavía).
          const sinDeposito = e.depositoId == null;
          const comprometida = e.cantidadComprometida || 0;
          const disponible = r2(e.cantidad - comprometida);
          return {
            productoId: e.productoId,
            depositoId: e.depositoId,
            sku: p.sku,
            nombre: p.nombre,
            deposito: sinDeposito ? 'Sin depósito asignado' : (d ? d.nombre : '(depósito eliminado)'),
            cantidad: e.cantidad,
            cantidadComprometida: comprometida,
            disponible,
            cantidadMinima: p.cantidadMinima != null ? p.cantidadMinima : null,
            stockIdeal: p.stockIdeal != null ? p.stockIdeal : null,
            bajoMinimo: !sinDeposito && p.cantidadMinima != null && e.cantidad < p.cantidadMinima,
            unidad: p.unidad,
            actualizadoEn: e.actualizadoEn
          };
        });
      if (req.query.soloBajoMinimo === '1') filas = filas.filter(f => f.bajoMinimo);
      if (req.query.soloComprometido === '1') filas = filas.filter(f => f.cantidadComprometida > 0);
      if (req.query.soloFaltante === '1') filas = filas.filter(f => f.disponible < 0);
      filas.sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
      return filas;
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Export de stock actual en Excel (.xlsx) — ver importExport.js. Es un
// caché calculado, no tiene sentido importarlo (se "importa" cargando
// movimientos, ver /movimientos/import más abajo).
router.get('/actual/export', authAdmin, async (req, res) => {
  try {
    const match = Object.assign({}, filtroOrg(req));
    if (req.query.depositoId) {
      const depId = toObjectId(req.query.depositoId);
      if (depId) match.depositoId = depId;
    }
    const filas = await conReintento(async () => {
      const db = await getDb();
      const [brutas, productos, depositos] = await Promise.all([
        db.collection('stock_actual').find(match).toArray(),
        db.collection('productos_catalogo').find(Object.assign({ activo: { $ne: false } }, filtroOrg(req)))
          .project({ sku: 1, nombre: 1, unidad: 1, cantidadMinima: 1, stockIdeal: 1 }).toArray(),
        db.collection('depositos').find(filtroOrg(req)).toArray()
      ]);
      const existencias = await aplicarComprometidoVivo(db, req, brutas, (p, d) => !match.depositoId || String(d) === String(match.depositoId));
      const productosPorId = new Map(productos.map(p => [String(p._id), p]));
      const depositosPorId = new Map(depositos.map(d => [String(d._id), d]));
      return existencias
        .filter(e => productosPorId.has(String(e.productoId)))
        .map(e => {
          const p = productosPorId.get(String(e.productoId));
          const d = depositosPorId.get(String(e.depositoId));
          const comprometida = e.cantidadComprometida || 0;
          return {
            sku: p.sku, nombre: p.nombre, deposito: d ? d.nombre : '(depósito eliminado)',
            cantidad: e.cantidad, cantidadComprometida: comprometida, disponible: r2(e.cantidad - comprometida),
            unidad: p.unidad,
            cantidadMinima: p.cantidadMinima != null ? p.cantidadMinima : null,
            stockIdeal: p.stockIdeal != null ? p.stockIdeal : null
          };
        })
        .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
    });
    exportarXlsx(res, 'stock-actual.xlsx', COLUMNAS_STOCK_ACTUAL, filas);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Movimientos (ingreso / egreso) — libro inmutable, sin PUT ni DELETE.
// -----------------------------------------------------------------------

router.get('/movimientos', authAdmin, async (req, res) => {
  try {
    const match = Object.assign({}, filtroOrg(req));
    // La producción siempre se carga en la organización de la planta: sus movimientos se ven desde cualquier sucursal (15/10/2026).
    if (req.orgId) {
      const orgPlanta = await asegurarOrgPorDefecto(await getDb());
      if (orgPlanta && String(orgPlanta) !== String(req.orgId)) {
        delete match.orgId;
        match.$or = [{ orgId: req.orgId }, { orgId: orgPlanta, motivo: 'Producción de fábrica' }];
      }
    }
    if (req.query.productoId) {
      const pid = toObjectId(req.query.productoId);
      if (!pid) throw err(400, 'productoId inválido');
      match.productoId = pid;
    }
    if (req.query.depositoId) {
      const did = toObjectId(req.query.depositoId);
      if (!did) throw err(400, 'depositoId inválido');
      match.depositoId = did;
    }
    if (req.query.tipo) {
      if (!TIPOS_MOVIMIENTO_VALIDOS.includes(req.query.tipo)) throw err(400, 'Tipo de movimiento inválido');
      match.tipo = req.query.tipo;
    }
    // Filtro por origen (15/10/2026): venta, compra, producción, transferencia, ajuste u otros.
    const ORIGENES = {
      venta: { ventaId: { $exists: true, $ne: null } },
      compra: { compraId: { $exists: true, $ne: null } },
      produccion: { motivo: 'Producción de fábrica' },
      transferencia: { transferenciaId: { $exists: true, $ne: null } },
      ajuste: { $or: [{ origen: 'ajuste' }, { motivo: /^Ajuste/i }] }
    };
    if (req.query.origen) {
      const cond = req.query.origen === 'otro'
        ? { $nor: Object.values(ORIGENES) }
        : ORIGENES[req.query.origen];
      if (cond) match.$and = (match.$and || []).concat([cond]);
    }
    if (req.query.desde || req.query.hasta) {
      match.fecha = {};
      if (req.query.desde) match.fecha.$gte = new Date(req.query.desde);
      if (req.query.hasta) match.fecha.$lte = new Date(req.query.hasta + 'T23:59:59');
    }
    const limite = Math.min(Number(req.query.limite) || 200, 500);
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const [movimientos, depositos] = await Promise.all([
        db.collection('stock_movimientos').find(match).sort({ fecha: -1, createdAt: -1 }).limit(limite).toArray(),
        db.collection('depositos').find({}).project({ nombre: 1 }).toArray()
      ]);
      // Solo los productos de esas filas (antes se bajaba todo el catálogo).
      const idsProd = Array.from(new Set(movimientos.map(m => String(m.productoId)))).map(toObjectId).filter(Boolean);
      const productos = idsProd.length
        ? await db.collection('productos_catalogo').find({ _id: { $in: idsProd } }).project({ sku: 1, nombre: 1 }).toArray()
        : [];
      const productosPorId = new Map(productos.map(p => [String(p._id), p]));
      const depositosPorId = new Map(depositos.map(d => [String(d._id), d]));
      // Paquetes (15/10/2026): cantidad / rendimiento por paquete del producto (Costos de Producción), por SKU.
      const skus = Array.from(new Set(productos.map(p => p.sku).filter(Boolean)));
      const rindePorSku = new Map();
      if (skus.length) {
        const cps = await db.collection('costos_productos').find({ sku: { $in: skus }, rendimientoPorPaquete: { $gt: 0 } }).project({ sku: 1, rendimientoPorPaquete: 1 }).toArray();
        cps.forEach(c => { if (!rindePorSku.has(c.sku)) rindePorSku.set(c.sku, c.rendimientoPorPaquete); });
      }
      // Comprobante y cliente/proveedor de origen (15/10/2026, pedido de Mato): se resuelven desde la venta o la compra del movimiento.
      const idsVenta = Array.from(new Set(movimientos.filter(m => m.ventaId).map(m => String(m.ventaId)))).map(toObjectId).filter(Boolean);
      const idsCompra = Array.from(new Set(movimientos.filter(m => m.compraId).map(m => String(m.compraId)))).map(toObjectId).filter(Boolean);
      const [ventasDocs, comprasDocs] = await Promise.all([
        idsVenta.length ? db.collection('ventas').find({ _id: { $in: idsVenta } }).project({ numero: 1, numeroOriginal: 1, letra: 1, tipoComprobante: 1, clienteNombre: 1 }).toArray() : [],
        idsCompra.length ? db.collection('compras').find({ _id: { $in: idsCompra } }).project({ numero: 1, proveedorNombre: 1, comprobanteNumero: 1 }).toArray() : []
      ]);
      const ventasPorId = new Map(ventasDocs.map(v => [String(v._id), v]));
      const comprasPorId = new Map(comprasDocs.map(c => [String(c._id), c]));
      const ETQ = { fiscal: 'FACT', nota_credito: 'NC', nota_debito: 'ND', comprobante_x: 'COMP X' };
      return movimientos.map(m => {
        const p = productosPorId.get(String(m.productoId));
        const d = depositosPorId.get(String(m.depositoId));
        let documento = '', tercero = '';
        const v = m.ventaId ? ventasPorId.get(String(m.ventaId)) : null;
        const c = m.compraId ? comprasPorId.get(String(m.compraId)) : null;
        if (v) {
          documento = (ETQ[v.tipoComprobante] || 'COMP X') + ' ' + (v.numeroOriginal || ((v.tipoComprobante === 'comprobante_x' ? '' : (v.letra || '') + '-') + String(v.numero).padStart(5, '0')));
          tercero = v.clienteNombre || '';
        } else if (c) {
          documento = 'Compra #' + c.numero + (c.comprobanteNumero ? ' (' + c.comprobanteNumero + ')' : '');
          tercero = c.proveedorNombre || '';
        }
        const rinde = p && p.sku ? rindePorSku.get(p.sku) : null;
        return Object.assign({}, m, {
          documento, tercero,
          paquetes: rinde ? Math.round(m.cantidad / rinde * 100) / 100 : null,
          sku: p ? p.sku : null,
          producto: p ? p.nombre : '(producto eliminado)',
          deposito: d ? d.nombre : '(depósito eliminado)'
        });
      });
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Un movimiento manual (ingreso o egreso) — campos alineados con el
// formulario de Dux: producto, depósito, tipo, cantidad, fecha, personal
// (usuarioNombre — se toma del usuario logueado, no se pide en el form),
// sucursal, código externo, observaciones/motivo.
router.post('/movimientos', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando antes de cargar un movimiento.');
    const body = req.body || {};
    const productoId = toObjectId(body.productoId);
    if (!productoId) throw err(400, 'Elegí un producto');
    const depositoId = toObjectId(body.depositoId);
    if (!depositoId) throw err(400, 'Elegí un depósito');
    const tipo = normalizarTexto(body.tipo).toLowerCase();
    if (!TIPOS_MOVIMIENTO_VALIDOS.includes(tipo)) throw err(400, `Tipo de movimiento inválido (opciones: ${TIPOS_MOVIMIENTO_VALIDOS.join(', ')})`);
    const cantidad = normalizarCantidad(body.cantidad, 'La cantidad');
    const motivo = normalizarTexto(body.motivo);
    const sucursal = normalizarTexto(body.sucursal);
    const codigoExterno = normalizarTexto(body.codigoExterno);
    const observaciones = normalizarTexto(body.observaciones);
    const fecha = normalizarFecha(body.fecha);

    const doc = await conReintento(() => enTransaccion(async (db) => {
      const producto = await db.collection('productos_catalogo').findOne(Object.assign({ _id: productoId }, filtroOrg(req)));
      if (!producto) throw err(404, 'Producto no encontrado');
      const deposito = await db.collection('depositos').findOne(Object.assign({ _id: depositoId }, filtroOrg(req)));
      if (!deposito) throw err(404, 'Depósito no encontrado');

      if (tipo === 'egreso' && !producto.aceptaStockNegativo) {
        const actual = await db.collection('stock_actual').findOne(Object.assign({ productoId, depositoId }, filtroOrg(req)));
        const cantidadActual = actual ? actual.cantidad : 0;
        if (cantidad > cantidadActual) {
          throw err(400, `No hay stock suficiente en ${deposito.nombre} (disponible: ${cantidadActual}, este producto no acepta stock negativo).`);
        }
      }

      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      const nuevo = {
        productoId, depositoId, tipo, cantidad, motivo, sucursal, codigoExterno, observaciones,
        usuarioNombre, fecha, orgId: req.orgId, createdAt: new Date()
      };
      const r = await db.collection('stock_movimientos').insertOne(nuevo);
      await aplicarAlStockActual(db, req, productoId, depositoId, tipo, cantidad);
      return Object.assign({ _id: r.insertedId }, nuevo);
    }));
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Ajuste de inventario (2/10/2026, pedido de Mato) — en vez de que Mato
// tenga que calcular a mano la diferencia y cargar un ingreso o un
// egreso, acá dice directamente "lo que conté fue tal cantidad" y el
// sistema calcula la diferencia contra `stock_actual` y carga el
// ingreso/egreso correspondiente — mismo libro `stock_movimientos` de
// siempre (un ajuste es, al final, una corrección más, con su propio
// motivo para que quede trazado como tal).
router.post('/ajustar', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando antes de ajustar stock.');
    const body = req.body || {};
    const productoId = toObjectId(body.productoId);
    if (!productoId) throw err(400, 'Elegí un producto');
    const depositoId = toObjectId(body.depositoId);
    if (!depositoId) throw err(400, 'Elegí un depósito');
    // Dos formas de ajustar (20/10/2026, pedido de Mato): "cantidadReal" = lo que se contó (el sistema calcula la diferencia), o
    // "diferencia" = cuánto sumar (positivo) o restar (negativo) al stock actual, por unidad.
    const porDiferencia = body.cantidadReal === undefined && body.diferencia !== undefined && body.diferencia !== '';
    const diferenciaPedida = Number(body.diferencia);
    if (porDiferencia && !Number.isFinite(diferenciaPedida)) throw err(400, 'La cantidad a sumar o restar tiene que ser un número');
    let cantidadReal = Number(body.cantidadReal);
    if (!porDiferencia && (!Number.isFinite(cantidadReal) || cantidadReal < 0)) throw err(400, 'La cantidad contada tiene que ser un número mayor o igual a 0');
    const motivo = normalizarTexto(body.motivo) || 'Ajuste de inventario';
    const observaciones = normalizarTexto(body.observaciones);
    const fecha = normalizarFecha(body.fecha);

    const doc = await conReintento(() => enTransaccion(async (db) => {
      const producto = await db.collection('productos_catalogo').findOne(Object.assign({ _id: productoId }, filtroOrg(req)));
      if (!producto) throw err(404, 'Producto no encontrado');
      const deposito = await db.collection('depositos').findOne(Object.assign({ _id: depositoId }, filtroOrg(req)));
      if (!deposito) throw err(404, 'Depósito no encontrado');

      const actualDoc = await db.collection('stock_actual').findOne(Object.assign({ productoId, depositoId }, filtroOrg(req)));
      const cantidadAnterior = actualDoc ? actualDoc.cantidad : 0;
      if (porDiferencia) {
        cantidadReal = Math.round((cantidadAnterior + diferenciaPedida) * 10000) / 10000;
        if (cantidadReal < 0 && !producto.aceptaStockNegativo) throw err(400, `No se puede restar ${Math.abs(diferenciaPedida)}: "${producto.nombre}" tiene ${cantidadAnterior} en ${deposito.nombre} y quedaría en negativo.`);
      }
      const diferencia = Math.round((cantidadReal - cantidadAnterior) * 10000) / 10000;
      if (diferencia === 0) throw err(400, `El stock de "${producto.nombre}" en ${deposito.nombre} ya es ${cantidadAnterior} — no hay diferencia para ajustar.`);
      const tipo = diferencia > 0 ? 'ingreso' : 'egreso';
      const cantidadMovimiento = Math.abs(diferencia);

      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      const nuevo = {
        productoId, depositoId, tipo, cantidad: cantidadMovimiento,
        motivo: `${motivo} (${cantidadAnterior} → ${cantidadReal})`, origen: 'ajuste',
        sucursal: '', codigoExterno: '', observaciones,
        usuarioNombre, fecha, orgId: req.orgId, createdAt: new Date()
      };
      const r = await db.collection('stock_movimientos').insertOne(nuevo);
      await aplicarAlStockActual(db, req, productoId, depositoId, tipo, cantidadMovimiento);
      return Object.assign({ _id: r.insertedId }, nuevo, { cantidadAnterior, cantidadNueva: cantidadReal });
    }));
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Poner el stock de uno o más depósitos en CERO (13/10/2026, pedido de Mato: error de importación). Respeta el libro: por cada
// producto con stock distinto de 0 carga un movimiento de ajuste que lo lleva a 0 (queda el rastro de qué había) y deja el
// caché en 0. Lo comprometido por pedidos no se toca. GET /poner-en-cero/preview cuenta antes; POST exige escribir CERO.
router.get('/poner-en-cero/preview', authAdmin, async (req, res) => {
  try {
    const org = req.orgId || req.orgOperar; // en la vista "todas" se usa la sucursal de operación de la barra de arriba
    if (!org) throw err(400, 'Elegí en la barra de arriba con qué sucursal operás.');
    const db = await getDb();
    const deps = await db.collection('depositos').find(Object.assign({ activo: { $ne: false } }, { orgId: org })).sort({ nombre: 1 }).toArray();
    const filas = [];
    for (const d of deps) {
      const r = await db.collection('stock_actual').aggregate([{ $match: Object.assign({ depositoId: d._id, cantidad: { $ne: 0 } }, { orgId: org }) }, { $group: { _id: null, n: { $sum: 1 }, u: { $sum: '$cantidad' } } }]).toArray();
      filas.push({ depositoId: String(d._id), nombre: d.nombre, productos: r[0] ? r[0].n : 0, unidades: r[0] ? r[0].u : 0 });
    }
    res.json({ depositos: filas });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.post('/poner-en-cero', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando.');
    const body = req.body || {};
    if (body.confirmar !== 'CERO') throw err(400, 'Escribí CERO para confirmar.');
    const ids = (Array.isArray(body.depositoIds) ? body.depositoIds : []).map(toObjectId).filter(Boolean);
    if (!ids.length) throw err(400, 'Elegí al menos un depósito.');
    const db = await getDb(); const ahora = new Date();
    const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
    const motivoBase = normalizarTexto(body.motivo) || 'Puesta en cero por error de importación';
    const deps = await db.collection('depositos').find(Object.assign({ _id: { $in: ids } }, filtroOrg(req))).toArray();
    const resumen = [];
    for (const d of deps) {
      const filas = await db.collection('stock_actual').find(Object.assign({ depositoId: d._id, cantidad: { $ne: 0 } }, filtroOrg(req))).toArray();
      let hechos = 0;
      for (let i = 0; i < filas.length; i += 500) {
        const tanda = filas.slice(i, i + 500);
        const movs = tanda.map(f => ({ productoId: f.productoId, depositoId: d._id, tipo: f.cantidad > 0 ? 'egreso' : 'ingreso', cantidad: Math.abs(f.cantidad), motivo: `${motivoBase} (${f.cantidad} → 0)`, sucursal: '', codigoExterno: '', observaciones: '', usuarioNombre, fecha: ahora, orgId: req.orgId, createdAt: ahora }));
        await db.collection('stock_movimientos').insertMany(movs, { ordered: false });
        await db.collection('stock_actual').bulkWrite(tanda.map(f => ({ updateOne: { filter: { _id: f._id }, update: { $set: { cantidad: 0, actualizadoEn: ahora } } } })), { ordered: false });
        hechos += tanda.length;
      }
      resumen.push({ deposito: d.nombre, productos: hechos });
    }
    res.json({ ok: true, resumen });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Transferencia entre depósitos = un egreso del depósito origen + un
// ingreso al depósito destino, ligados por transferenciaId. No pasa por
// la validación de "no acepta stock negativo" de una forma distinta al
// egreso normal — es exactamente eso, un egreso, más un ingreso.
router.post('/transferencias', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando antes de transferir stock.');
    const body = req.body || {};
    const productoId = toObjectId(body.productoId);
    if (!productoId) throw err(400, 'Elegí un producto');
    const depositoOrigenId = toObjectId(body.depositoOrigenId);
    if (!depositoOrigenId) throw err(400, 'Elegí el depósito de origen');
    const depositoDestinoId = toObjectId(body.depositoDestinoId);
    if (!depositoDestinoId) throw err(400, 'Elegí el depósito de destino');
    if (String(depositoOrigenId) === String(depositoDestinoId)) throw err(400, 'El depósito de origen y destino no pueden ser el mismo');
    const cantidad = normalizarCantidad(body.cantidad, 'La cantidad');
    const motivo = normalizarTexto(body.motivo) || 'Transferencia entre depósitos';
    const observaciones = normalizarTexto(body.observaciones);
    const fecha = normalizarFecha(body.fecha);

    const resultado = await conReintento(() => enTransaccion(async (db) => {
      const producto = await db.collection('productos_catalogo').findOne(Object.assign({ _id: productoId }, filtroOrg(req)));
      if (!producto) throw err(404, 'Producto no encontrado');
      const origen = await db.collection('depositos').findOne(Object.assign({ _id: depositoOrigenId }, filtroOrg(req)));
      const destino = await db.collection('depositos').findOne(Object.assign({ _id: depositoDestinoId }, filtroOrg(req)));
      if (!origen) throw err(404, 'Depósito de origen no encontrado');
      if (!destino) throw err(404, 'Depósito de destino no encontrado');

      if (!producto.aceptaStockNegativo) {
        const actual = await db.collection('stock_actual').findOne(Object.assign({ productoId, depositoId: depositoOrigenId }, filtroOrg(req)));
        const cantidadActual = actual ? actual.cantidad : 0;
        if (cantidad > cantidadActual) {
          throw err(400, `No hay stock suficiente en ${origen.nombre} para transferir (disponible: ${cantidadActual}).`);
        }
      }

      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      const transferenciaId = new ObjectId();
      const base = { productoId, cantidad, motivo, observaciones, usuarioNombre, fecha, transferenciaId, orgId: req.orgId, createdAt: new Date() };
      const egreso = Object.assign({}, base, { depositoId: depositoOrigenId, tipo: 'egreso' });
      const ingreso = Object.assign({}, base, { depositoId: depositoDestinoId, tipo: 'ingreso' });
      const rEgreso = await db.collection('stock_movimientos').insertOne(egreso);
      const rIngreso = await db.collection('stock_movimientos').insertOne(ingreso);
      await aplicarAlStockActual(db, req, productoId, depositoOrigenId, 'egreso', cantidad);
      await aplicarAlStockActual(db, req, productoId, depositoDestinoId, 'ingreso', cantidad);
      return {
        transferenciaId,
        egreso: Object.assign({ _id: rEgreso.insertedId }, egreso),
        ingreso: Object.assign({ _id: rIngreso.insertedId }, ingreso)
      };
    }));
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Export del historial de movimientos en Excel (.xlsx) — mismo filtro que
// GET /movimientos, hasta 2000 filas (más que el límite de 500 de la
// vista en pantalla, para que el export sirva como respaldo real).
router.get('/movimientos/export', authAdmin, async (req, res) => {
  try {
    const match = Object.assign({}, filtroOrg(req));
    if (req.query.depositoId) {
      const did = toObjectId(req.query.depositoId);
      if (did) match.depositoId = did;
    }
    if (req.query.desde || req.query.hasta) {
      match.fecha = {};
      if (req.query.desde) match.fecha.$gte = new Date(req.query.desde);
      if (req.query.hasta) match.fecha.$lte = new Date(req.query.hasta + 'T23:59:59');
    }
    const filas = await conReintento(async () => {
      const db = await getDb();
      const [movimientos, productos, depositos] = await Promise.all([
        db.collection('stock_movimientos').find(match).sort({ fecha: -1, createdAt: -1 }).limit(2000).toArray(),
        db.collection('productos_catalogo').find({}).project({ sku: 1, nombre: 1 }).toArray(),
        db.collection('depositos').find({}).project({ nombre: 1 }).toArray()
      ]);
      const productosPorId = new Map(productos.map(p => [String(p._id), p]));
      const depositosPorId = new Map(depositos.map(d => [String(d._id), d]));
      return movimientos.map(m => {
        const p = productosPorId.get(String(m.productoId));
        const d = depositosPorId.get(String(m.depositoId));
        return Object.assign({}, m, {
          sku: p ? p.sku : null,
          producto: p ? p.nombre : '(producto eliminado)',
          deposito: d ? d.nombre : '(depósito eliminado)'
        });
      });
    });
    exportarXlsx(res, 'movimientos-stock.xlsx', COLUMNAS_MOVIMIENTOS_EXPORT, filas);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/movimientos/plantilla-import', authAdmin, (req, res) => {
  exportarPlantillaXlsx(res, 'plantilla-carga-inicial-stock.xlsx', COLUMNAS_MOVIMIENTOS_IMPORT);
});

// Importa una carga inicial (o masiva) de stock: cada fila con SKU +
// Depósito + Cantidad genera un movimiento real (ingreso por defecto,
// egreso si se indica) — pasa por la MISMA validación de stock negativo
// que un movimiento manual. Pensado sobre todo para cargar el stock
// inicial al migrar un depósito completo desde Dux.
router.post('/movimientos/import', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando antes de importar.');
    const filas = parsearXlsxBase64((req.body || {}).archivoBase64, COLUMNAS_MOVIMIENTOS_IMPORT);
    if (!filas.length) throw err(400, 'El Excel no tiene filas de datos');

    const resultado = await conReintento(async () => {
      const db = await getDb();
      const [productos, depositos] = await Promise.all([
        db.collection('productos_catalogo').find(Object.assign({ activo: { $ne: false } }, filtroOrg(req))).toArray(),
        db.collection('depositos').find(Object.assign({ activo: { $ne: false } }, filtroOrg(req))).toArray()
      ]);
      const productoPorSku = new Map(productos.filter(p => p.sku).map(p => [p.sku.trim().toLowerCase(), p]));
      const depositoPorNombre = new Map(depositos.map(d => [d.nombre.trim().toLowerCase(), d]));
      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';

      let creados = 0;
      const errores = [];
      for (const fila of filas) {
        try {
          if (!fila.sku) throw err(400, 'Falta el SKU');
          if (!fila.deposito) throw err(400, 'Falta el depósito');
          const producto = productoPorSku.get(String(fila.sku).trim().toLowerCase());
          if (!producto) throw err(400, `No existe ningún producto activo con SKU "${fila.sku}"`);
          const deposito = depositoPorNombre.get(String(fila.deposito).trim().toLowerCase());
          if (!deposito) throw err(400, `No existe ningún depósito activo llamado "${fila.deposito}"`);
          const tipo = (normalizarTexto(fila.tipo).toLowerCase() || 'ingreso');
          if (!TIPOS_MOVIMIENTO_VALIDOS.includes(tipo)) throw err(400, `Tipo inválido (opciones: ${TIPOS_MOVIMIENTO_VALIDOS.join(', ')})`);
          const cantidad = normalizarCantidad(fila.cantidad, 'La cantidad');

          if (tipo === 'egreso' && !producto.aceptaStockNegativo) {
            const actual = await db.collection('stock_actual').findOne(Object.assign({ productoId: producto._id, depositoId: deposito._id }, filtroOrg(req)));
            const cantidadActual = actual ? actual.cantidad : 0;
            if (cantidad > cantidadActual) throw err(400, `No hay stock suficiente en ${deposito.nombre} (disponible: ${cantidadActual}).`);
          }

          const nuevo = {
            productoId: producto._id, depositoId: deposito._id, tipo, cantidad,
            motivo: normalizarTexto(fila.motivo) || 'Carga por importación de Excel',
            sucursal: '', codigoExterno: '', observaciones: normalizarTexto(fila.observaciones),
            usuarioNombre, fecha: new Date(), orgId: req.orgId, createdAt: new Date()
          };
          await db.collection('stock_movimientos').insertOne(nuevo);
          await aplicarAlStockActual(db, req, producto._id, deposito._id, tipo, cantidad);
          creados++;
        } catch (e) {
          errores.push({ fila: fila.__fila, motivo: e.message });
        }
      }
      return { creados, errores };
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;
