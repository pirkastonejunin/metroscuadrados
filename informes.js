// ---------------------------------------------------------------------------
// Informes detallados (7/10/2026, pedido de Mato) — menú "Reportes".
//
// Informe de ventas:  GET /api/informes/ventas
//   Filtros: desde, hasta (fecha de la venta), vendedor, clienteId, productoId,
//   rubro, estado (por defecto no se cuentan las anuladas), incluirAnuladas=1.
//   agrupar = cliente | vendedor | producto | rubro | comprobante (detalle,
//   una fila por comprobante). formato=xlsx descarga el mismo informe en Excel.
//
// Criterios (para poder auditar los números):
//   - Importe = total del comprobante (con IVA y descuentos) en pesos: las
//     ventas en USD se pasan con la cotización guardada en la venta; las notas
//     de crédito restan.
//   - Si se filtra o se agrupa por producto/rubro, el total del comprobante se
//     reparte entre sus ítems en proporción al subtotal de cada ítem.
//   - Cantidad de ventas: las notas de crédito (anulación o devolución) restan
//     importe y m2 pero NO cuentan como una venta; el ticket (venta promedio)
//     es el importe neto sobre esa cantidad.
//   - m2 = cantidad de ítems cuyo producto se vende en m2.
//   - Datos de la sucursal elegida arriba (igual que Ventas).
//
// Acceso: módulo 'informe_ventas' (el administrador lo ve siempre).
// Integración (server.js):  app.use('/api/informes', require('./informes'));
// ---------------------------------------------------------------------------

const express = require('express');
const { MongoClient, ObjectId } = require('mongodb');
const { authUsuario, resolverOrg, filtroOrg } = require('./usuarios');
const { exportarXlsx } = require('./importExport');
const SC = require('./saldosCuentas');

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
function r2(n) { return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100; }

function inicioDia(s) { return new Date(s + 'T00:00:00.000-03:00'); }
function finDia(s) { return new Date(s + 'T23:59:59.999-03:00'); }
function fechaAR(d) {
  const x = new Date(new Date(d).getTime() - 3 * 3600e3);
  return x.getUTCFullYear() + '-' + String(x.getUTCMonth() + 1).padStart(2, '0') + '-' + String(x.getUTCDate()).padStart(2, '0');
}
function validarFecha(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(inicioDia(s).getTime()); }

const authInforme = (modulo) => [authUsuario, resolverOrg, (req, res, next) => {
  const r = req.usuario.rol;
  if (!(r.protegido || (r.modulos || []).includes(modulo))) {
    return res.status(403).json({ error: 'Tu usuario no tiene acceso a este informe. Pedile a un administrador que te lo habilite.' });
  }
  next();
}];

const TIPOS = { comprobante_x: 'X', nota_credito: 'NC', nota_debito: 'ND', factura: 'Factura', presupuesto: 'Pres.' };
function etiquetaComprobante(v) {
  const t = TIPOS[v.tipoComprobante] || String(v.tipoComprobante || 'Venta').replace(/_/g, ' ');
  return [t, v.letra || '', v.numero != null ? String(v.numero) : ''].filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// Opciones para los filtros
// ---------------------------------------------------------------------------
// Un mismo vendedor puede estar escrito distinto en las ventas importadas de Dux ("VELAZQUEZ, CARLOS") y en las cargadas en el
// sistema ("Carlos Velázquez"): mismas palabras en cualquier orden, con o sin tildes/mayúsculas = mismo vendedor.
const claveVendedor = (s) => String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9ñ ]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
function mejorNombreVendedor(nombres) {
  const lindo = nombres.filter(n => !n.includes(',') && n !== n.toUpperCase());
  return (lindo[0] || nombres.find(n => !n.includes(',')) || nombres[0]);
}
function agruparVendedores(distintos) {
  const por = new Map();
  distintos.filter(Boolean).forEach(n => { const k = claveVendedor(n); if (!k) return; if (!por.has(k)) por.set(k, []); por.get(k).push(n); });
  return por; // clave -> [variantes]
}

router.get('/ventas/opciones', authInforme('informe_ventas'), async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      const org = filtroOrg(req);
      const [vendedores, clientes, productos, rubros] = await Promise.all([
        db.collection('ventas').distinct('vendedor', Object.assign({ vendedor: { $nin: [null, ''] } }, org)),
        db.collection('ventas').aggregate([{ $match: Object.assign({ clienteId: { $ne: null } }, org) }, { $group: { _id: '$clienteId', nombre: { $last: '$clienteNombre' } } }, { $sort: { nombre: 1 } }]).toArray(),
        db.collection('productos_catalogo').find(Object.assign({ activo: { $ne: false } }, org)).project({ nombre: 1, sku: 1 }).sort({ nombre: 1 }).toArray(),
        // Rubros Y subrubros del catálogo (17/12/2026): "Pisos flotantes" puede estar cargado como subrubro. Catálogo compartido: sin filtro de sucursal.
        Promise.all(['rubro', 'subrubro'].map(c => db.collection('productos_catalogo').distinct(c, { [c]: { $nin: [null, ''] } }))).then(([a, b]) => a.concat(b))
      ]);
      return {
        vendedores: [...agruparVendedores(vendedores).values()].map(v => mejorNombreVendedor(v)).sort((a, b) => a.localeCompare(b, 'es')),
        clientes: clientes.map(c => ({ _id: String(c._id), nombre: c.nombre || '(sin nombre)' })),
        productos: productos.map(p => ({ _id: String(p._id), nombre: p.nombre || '', sku: p.sku || '' })),
        rubros: [...new Map(rubros.map(r => [claveRubroInf(r), String(r).trim()]).reverse()).values()].sort((a, b) => a.localeCompare(b, 'es'))
      };
    });
    res.json(out);
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Informe de ventas
// ---------------------------------------------------------------------------
const AGRUPACIONES = ['cliente', 'vendedor', 'producto', 'rubro', 'comprobante'];
// Rubros comparados sin mayúsculas, tildes ni espacios de más ("Pisos" = "PISOS " = "pisos").
function claveRubroInf(t) { return String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim(); }

const LIMITE_VENTAS = 60000;
async function armarInformeVentas(req) {
  const hoy = fechaAR(new Date());
  const desdeS = req.query.desde || hoy.slice(0, 8) + '01';
  const hastaS = req.query.hasta || hoy;
  if (!validarFecha(desdeS) || !validarFecha(hastaS)) throw err(400, 'Las fechas tienen que tener el formato AAAA-MM-DD.');
  if (desdeS > hastaS) throw err(400, 'La fecha "desde" no puede ser posterior a "hasta".');
  const agrupar = req.query.agrupar || 'cliente';
  if (!AGRUPACIONES.includes(agrupar)) throw err(400, 'Agrupación inválida.');
  const clienteId = req.query.clienteId ? toObjectId(req.query.clienteId) : null;
  if (req.query.clienteId && !clienteId) throw err(400, 'clienteId inválido');
  const productoId = req.query.productoId ? toObjectId(req.query.productoId) : null;
  if (req.query.productoId && !productoId) throw err(400, 'productoId inválido');
  const vendedor = String(req.query.vendedor || '').trim();
  const rubro = String(req.query.rubro || '').trim();
  const incluirAnuladas = req.query.incluirAnuladas === '1';

  return conReintento(async () => {
    const db = await getDb();
    const match = Object.assign({}, filtroOrg(req), { fecha: { $gte: inicioDia(desdeS), $lte: finDia(hastaS) } });
    if (!incluirAnuladas) match.estado = { $ne: 'anulada' };
    if (clienteId) match.clienteId = clienteId;
    const porVend = agruparVendedores(await db.collection('ventas').distinct('vendedor', Object.assign({ vendedor: { $nin: [null, ''] } }, filtroOrg(req))));
    if (vendedor) match.vendedor = { $in: (porVend.get(claveVendedor(vendedor)) || [vendedor]).concat([vendedor]) };
    if (productoId) match['items.productoId'] = productoId;
    const ventas = await db.collection('ventas').find(match).sort({ fecha: 1, numero: 1 }).limit(LIMITE_VENTAS).toArray();

    // 17/12/2026 (pedido de Mato: "me subestima lo vendido por rubro, incluyendo lo migrado de Dux"): los ítems sin productoId (migrados de
    // Dux, cargados a mano o de Tiendanube) caían en "Sin rubro". Se vinculan en memoria por SKU o nombre, igual que el Estado de resultados.
    await vincularItemsLibres(db, ventas);
    const ids = new Set();
    ventas.forEach(v => (v.items || []).forEach(it => { if (it.productoId) ids.add(String(it.productoId)); }));
    const prods = ids.size ? await db.collection('productos_catalogo').find({ _id: { $in: [...ids].map(toObjectId) } }).project({ rubro: 1, subrubro: 1, unidad: 1, nombre: 1 }).toArray() : [];
    const pm = new Map(prods.map(p => [String(p._id), p]));
    // Nombre visible de cada rubro: la forma más usada en el catálogo para esa clave.
    const nombreRubro = new Map();
    prods.forEach(p => { const k = claveRubroInf(p.rubro); if (k && !nombreRubro.has(k)) nombreRubro.set(k, String(p.rubro).trim()); });
    const kFiltro = claveRubroInf(rubro);

    // Una "línea" = parte del total del comprobante que corresponde a un ítem.
    const lineas = [];
    ventas.forEach(v => {
      const signo = (v.tipoComprobante === 'nota_credito' ? -1 : 1) * (v.moneda === 'USD' ? (Number(v.cotizacionDolar) || 1) : 1);
      const items = v.items || [];
      const sub = items.reduce((a, it) => a + Number(it.subtotal || 0), 0);
      items.forEach(it => {
        const p = it.productoId ? pm.get(String(it.productoId)) : null;
        const rubCrudo = (p && p.rubro) || it.rubro || '';
        const rub = rubCrudo ? (nombreRubro.get(claveRubroInf(rubCrudo)) || String(rubCrudo).trim()) : 'Sin rubro';
        if (productoId && String(it.productoId) !== String(productoId)) return;
        // El filtro de rubro acepta el rubro O el subrubro del producto (p. ej. "Pisos flotantes" como subrubro de "Pisos").
        if (rubro && kFiltro !== claveRubroInf(rub) && kFiltro !== claveRubroInf((p && p.subrubro) || it.subrubro)) return;
        const parte = sub > 0 ? Number(it.subtotal || 0) / sub : (items.length ? 1 / items.length : 0);
        lineas.push({
          v, producto: it.nombre || (p && p.nombre) || 'Sin nombre', rubro: rub,
          importe: Number(v.total || 0) * parte * signo,
          cantidad: Number(it.cantidad || 0) * (v.tipoComprobante === 'nota_credito' ? -1 : 1), unidad: (p && p.unidad) || it.unidad || '',
          m2: p && p.unidad === 'm2' ? Number(it.cantidad || 0) * (v.tipoComprobante === 'nota_credito' ? -1 : 1) : 0
        });
      });
    });

    let filas;
    if (agrupar === 'comprobante') {
      const por = new Map();
      lineas.forEach(l => {
        const k = String(l.v._id);
        const f = por.get(k) || { fecha: fechaAR(l.v.fecha), comprobante: etiquetaComprobante(l.v), cliente: l.v.clienteNombre || '', vendedor: l.v.vendedor || '', estado: l.v.estado || '', moneda: l.v.moneda || 'ARS', m2: 0, importe: 0 };
        f.m2 += l.m2; f.importe += l.importe; por.set(k, f);
      });
      filas = [...por.values()].map(f => Object.assign(f, { m2: r2(f.m2), importe: r2(f.importe) }));
    } else {
      const clave = { cliente: l => l.v.clienteNombre || '(sin cliente)', vendedor: l => (l.v.vendedor ? mejorNombreVendedor(porVend.get(claveVendedor(l.v.vendedor)) || [l.v.vendedor]) : '(sin vendedor)'), producto: l => l.producto, rubro: l => l.rubro }[agrupar];
      const por = new Map();
      lineas.forEach(l => {
        const k = clave(l);
        const g = por.get(k) || { nombre: k, ids: new Set(), m2: 0, importe: 0, cantidad: 0, unidades: new Set() };
        if (l.v.tipoComprobante !== 'nota_credito') g.ids.add(String(l.v._id));
        g.m2 += l.m2; g.importe += l.importe; g.cantidad += l.cantidad; if (l.unidad) g.unidades.add(l.unidad); por.set(k, g);
      });
      const totalImp = [...por.values()].reduce((a, g) => a + g.importe, 0);
      filas = [...por.values()].map(g => ({
        nombre: g.nombre, ventas: g.ids.size, m2: r2(g.m2), importe: r2(g.importe),
        // Cantidad vendida (neta de notas de crédito); unidad solo si todas las líneas usan la misma (p. ej. el detalle por producto).
        cantidad: r2(g.cantidad), unidad: g.unidades.size === 1 ? [...g.unidades][0] : '',
        ticket: g.ids.size ? r2(g.importe / g.ids.size) : 0, participacion: totalImp ? r2(g.importe / totalImp * 100) : 0
      })).sort((a, b) => b.importe - a.importe);
    }
    // Las notas de crédito (anulación o devolución) restan importe y m2, pero no cuentan como una venta más.
    const cant = new Set(lineas.filter(l => l.v.tipoComprobante !== 'nota_credito').map(l => String(l.v._id))).size;
    const cantNC = new Set(lineas.filter(l => l.v.tipoComprobante === 'nota_credito').map(l => String(l.v._id))).size;
    const totalImporte = r2(lineas.reduce((a, l) => a + l.importe, 0));
    return {
      desde: desdeS, hasta: hastaS, agrupar, filas,
      totales: { ventas: cant, notasCredito: cantNC, m2: r2(lineas.reduce((a, l) => a + l.m2, 0)), importe: totalImporte, ticket: cant ? r2(totalImporte / cant) : 0 },
      truncado: ventas.length >= LIMITE_VENTAS
    };
  });
}

router.get('/ventas', authInforme('informe_ventas'), async (req, res) => {
  try {
    const d = await armarInformeVentas(req);
    if (req.query.formato !== 'xlsx') return res.json(d);
    const det = d.agrupar === 'comprobante';
    const titulo = { cliente: 'Cliente', vendedor: 'Vendedor', producto: 'Producto', rubro: 'Rubro' }[d.agrupar];
    const columnas = det ? [
      { clave: 'fecha', titulo: 'Fecha' }, { clave: 'comprobante', titulo: 'Comprobante' }, { clave: 'cliente', titulo: 'Cliente' },
      { clave: 'vendedor', titulo: 'Vendedor' }, { clave: 'estado', titulo: 'Estado' }, { clave: 'm2', titulo: 'm2', tipo: 'numero' }, { clave: 'importe', titulo: 'Importe ($)', tipo: 'numero' }
    ] : [
      { clave: 'nombre', titulo }, { clave: 'ventas', titulo: 'Ventas', tipo: 'numero' }, { clave: 'cantidad', titulo: 'Cantidad', tipo: 'numero' }, { clave: 'unidad', titulo: 'Unidad' }, { clave: 'm2', titulo: 'm2', tipo: 'numero' },
      { clave: 'importe', titulo: 'Importe ($)', tipo: 'numero' }, { clave: 'ticket', titulo: 'Ticket promedio ($)', tipo: 'numero' }, { clave: 'participacion', titulo: '% del total', tipo: 'numero' }
    ];
    const filas = d.filas.slice();
    filas.push(det ? { fecha: 'TOTAL', m2: d.totales.m2, importe: d.totales.importe } : { nombre: 'TOTAL', ventas: d.totales.ventas, m2: d.totales.m2, importe: d.totales.importe, ticket: d.totales.ticket, participacion: 100 });
    exportarXlsx(res, 'informe-ventas-' + d.agrupar + '-' + d.desde + '_' + d.hasta + '.xlsx', columnas, filas);
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Estado de resultados:  GET /api/informes/resultados  (módulo 'informe_resultados')
//   Filtros: desde, hasta, alcance = actual (sucursal elegida arriba) | todas
//   (suma las sucursales que el usuario tiene asignadas). formato=xlsx descarga.
//   Columnas = meses del período.
//
// Criterios (para poder auditar los números):
//   - Ventas netas: ventas no anuladas por fecha, SIN IVA (se descuenta el IVA
//     de los comprobantes fiscales), en pesos (USD con la cotización de la venta);
//     las notas de crédito restan.
//   - Costo de mercadería vendida: cantidad de cada ítem x costo ACTUAL del
//     producto en la ficha (USD con la cotización vigente de la sucursal; si
//     no hay, la de la venta); las notas de crédito restan. Es una aproximación:
//     si el costo cambió desde la venta, usa el de hoy. Lo vendido sin costo
//     cargado se informa aparte ("sin costo") y no entra en el costo.
//   - Gastos: gastos activos por fecha, sin IVA, por concepto (descuentos
//     aplicados; USD con la cotización del gasto). Las compras de mercadería
//     NO son gasto: ya están representadas por el costo de mercadería vendida.
//   - Doble conteo: los productos de producción ya llevan adentro mano de obra
//     (y los insumos entran por las compras, que no son gasto). Los conceptos de
//     gasto que el administrador marca como "incluidos en el costo de producción"
//     (p. ej. sueldos de operarios) NO se restan de nuevo: se muestran aparte,
//     como dato informativo. Se configura por sucursal (config_general).
//   - Sueldos: si se usa el módulo Sueldos, el costo de empresa de cada
//     liquidación entra por período (mes completo): sector Producción como "ya
//     incluido en el costo" y los demás sectores como gasto "Sueldos y cargas".
//     Los conceptos de Gastos con sueldos/cargas hay que marcarlos como "ya
//     contados" para no duplicar.
//   - Resultado = ventas netas - costo de mercadería - gastos. Es un resultado
//     operativo de gestión: no incluye impuestos a las ganancias ni intereses.
// ---------------------------------------------------------------------------
function mesDe(d) { return fechaAR(d).slice(0, 7); }
function mesesEntre(desdeS, hastaS) {
  const out = []; let [y, m] = desdeS.slice(0, 7).split('-').map(Number); const fin = hastaS.slice(0, 7);
  for (;;) { const k = y + '-' + String(m).padStart(2, '0'); out.push(k); if (k >= fin) break; m++; if (m > 12) { m = 1; y++; } if (out.length > 60) break; }
  return out;
}

async function conceptosEnCosto(db, orgId) {
  const d = await db.collection('config_general').findOne({ orgId, clave: 'resultadosConceptosEnCosto' });
  return (d && Array.isArray(d.valor)) ? d.valor : [];
}

async function sueldosProduccionGasto(db, orgId) {
  const d = await db.collection('config_general').findOne({ orgId, clave: 'resultadosSueldosProduccionGasto' });
  return !!(d && d.valor === true);
}

// Colocación de obras (Gestión de Obras): lo que se les paga a los colocadores, por tarea terminada
// (100 % de los m² x el costo por m² que quedó aplicado a esa tarea), en el mes en que se terminó.
// Es el mismo criterio del reporte de m² de Obras. Se muestra como gasto si se activa en la configuración.
async function colocacionComoGasto(db, orgId) {
  const d = await db.collection('config_general').findOne({ orgId, clave: 'resultadosColocacionGasto' });
  return d ? d.valor === true : true; // por defecto se muestra: los colocadores se liquidan desde Sueldos
}

// Precio de transferencia Fábrica -> sucursales (29/10/2026, pedido de Mato): lo que Fábrica produce y vende otra sucursal es,
// para esa sucursal, una compra a Fábrica al precio de la lista mayorista. Solo se refleja en el Estado de resultados (sin
// comprobantes nuevos): la sucursal que vende toma como costo el precio mayorista (sin IVA) y Fábrica lo muestra como venta
// interna, con su costo de producción. Sumando sucursales ("todas") se compensa y no se duplica.
// Config global: config_general { clave: 'resultadosTransferenciaFabrica', valor: { activo, fabricaOrgId, listaId } }.
async function transferenciaFabrica(db) {
  const d = await db.collection('config_general').findOne({ clave: 'resultadosTransferenciaFabrica', orgId: { $exists: false } });
  const v = d && d.valor;
  if (!v || !v.activo || !v.fabricaOrgId || !v.listaId) return null;
  const lista = await db.collection('productos_listas_precio').findOne({ _id: toObjectId(v.listaId) });
  if (!lista) return null;
  let incluyeIva = true;
  try { const cfg = await require('./fiscalEmision').getConfig(db, toObjectId(v.fabricaOrgId)); incluyeIva = typeof lista.incluyeIva === 'boolean' ? lista.incluyeIva : cfg.preciosIncluyenIvaDefecto !== false; } catch (e) { if (typeof lista.incluyeIva === 'boolean') incluyeIva = lista.incluyeIva; }
  let ivaDef = 21;
  try { const cfg = await require('./fiscalEmision').getConfig(db, toObjectId(v.fabricaOrgId)); if (cfg.ivaDefecto !== undefined) ivaDef = Number(cfg.ivaDefecto); } catch (e) { /* 21 */ }
  return { fabricaOrgId: String(v.fabricaOrgId), lista, incluyeIva, ivaDef, sinPrecio: new Map() };
}
// Por qué la transferencia Fábrica -> sucursales está o no aplicándose (se muestra en el informe para no quedarse sin saber por qué no se ve).
async function estadoTransferencia(db, tf) {
  if (tf) return { estado: 'activa' };
  const d = await db.collection('config_general').findOne({ clave: 'resultadosTransferenciaFabrica', orgId: { $exists: false } });
  const v = d && d.valor;
  if (!v) return { estado: 'sin_configurar', motivo: 'No está configurado el precio de transferencia (Configuración del informe).' };
  if (!v.activo) return { estado: 'inactiva', motivo: 'El precio de transferencia Fábrica → sucursales está desactivado en la configuración del informe.' };
  if (!v.fabricaOrgId || !v.listaId) return { estado: 'incompleta', motivo: 'Falta elegir la sucursal Fábrica o la lista mayorista en la configuración del informe.' };
  return { estado: 'sin_lista', motivo: 'La lista mayorista elegida ya no existe. Elegila de nuevo en la configuración del informe.' };
}

// Precio mayorista SIN IVA por unidad de venta de un producto de producción (null si no tiene precio en esa lista).
function precioMayoristaNeto(tf, p, cotizacion) {
  if (!tf || !p) return null;
  let precio;
  try { precio = require('./productos').precioResuelto(p, tf.lista, cotizacion).precio; } catch (e) { return null; }
  if (precio == null || !(Number(precio) > 0)) return null;
  const iva = (p.porcentajeIva !== undefined && p.porcentajeIva !== null && p.porcentajeIva !== '') ? Number(p.porcentajeIva) : tf.ivaDef;
  return tf.incluyeIva ? Number(precio) / (1 + (isFinite(iva) ? iva : 21) / 100) : Number(precio);
}


// Nombre vigente de un concepto de gasto: el del catálogo (por id o por nombre sin distinguir mayúsculas/acentos), para que
// "Alquiler" y "ALQUILER" (o un concepto renombrado/unificado después de cargar el gasto) no salgan como renglones separados.
const _ck = n => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
async function nombreConceptoFn(db) {
  const cat = await db.collection('gastos_conceptos').find({}).project({ nombre: 1, activo: 1, compartido: 1 }).toArray();
  const porId = new Map(cat.map(c => [String(c._id), c.nombre])), porClave = new Map();
  cat.sort((a, b) => ((b.activo !== false) - (a.activo !== false)) || ((b.compartido === true) - (a.compartido === true))).forEach(c => { const k = _ck(c.nombre); if (k && !porClave.has(k)) porClave.set(k, c.nombre); });
  const vistos = new Map();   // sin catálogo: el primer nombre que aparece representa a las variantes de mayúsculas/acentos
  return it => {
    const c = (it.conceptoId && porId.get(String(it.conceptoId))) || porClave.get(_ck(it.conceptoNombre)); if (c) return c;
    const n = it.conceptoNombre || 'Sin concepto', k = _ck(n); if (!vistos.has(k)) vistos.set(k, n); return vistos.get(k);
  };
}

async function resultadosOrg(db, orgId, d0, d1, tf, ovr) {
  const meses = {};
  const mes = k => meses[k] || (meses[k] = { ventas: 0, costo: 0, sinCosto: 0, enCosto: 0, manoObra: 0, sinReceta: 0, internoVenta: 0, internoCompra: 0, intPorOrg: {}, gastos: {} });
  const sueldosGasto = ovr && ovr.sueldosGasto != null ? ovr.sueldosGasto : await sueldosProduccionGasto(db, orgId);
  const colocacionGasto = ovr && ovr.colocacionGasto != null ? ovr.colocacionGasto : await colocacionComoGasto(db, orgId);
  const cotDoc = await db.collection('config_general').findOne({ orgId, clave: 'cotizacionDolar' });
  const cotVigente = cotDoc && Number(cotDoc.valor) > 0 ? Number(cotDoc.valor) : null;

  const ventas = await db.collection('ventas').find({ orgId, estado: { $ne: 'anulada' }, fecha: { $gte: d0, $lte: d1 } }).limit(50000).toArray();
  const esFabrica = !!tf && String(orgId) === tf.fabricaOrgId;
  const esCompradora = !!tf && !esFabrica;
  // Fábrica: además de lo suyo, ve como venta interna lo que las otras sucursales vendieron de sus productos de producción.
  let ventasOtras = [];
  if (esFabrica) {
    const otras = (await db.collection('organizaciones').find({}).project({ _id: 1 }).toArray()).map(o => o._id).filter(id => String(id) !== String(orgId));
    if (otras.length) ventasOtras = await db.collection('ventas').find({ orgId: { $in: otras }, estado: { $ne: 'anulada' }, fecha: { $gte: d0, $lte: d1 } }).limit(50000).toArray();
  }
  await vincularItemsLibres(db, ventas.concat(ventasOtras));
  const ids = new Set();
  ventas.concat(ventasOtras).forEach(v => (v.items || []).forEach(it => { if (it.productoId) ids.add(String(it.productoId)); }));
  const prods = ids.size ? await db.collection('productos_catalogo').find({ _id: { $in: [...ids].map(toObjectId) } }).project({ nombre: 1, sku: 1, costo: 1, moneda: 1, tipoProducto: 1, costoProductoId: 1, precio: 1, preciosPorLista: 1, unidadesPorBulto: 1, porcentajeIva: 1 }).toArray() : [];
  const pm = new Map(prods.map(p => [String(p._id), p]));
  // Mano de obra por unidad de cada producto con receta (jornales x costo del jornal), solo si los sueldos de
  // producción se muestran como gasto: hay que sacarla del costo de la mercadería para no contarla dos veces.
  const manoObraPorReceta = new Map();
  if (sueldosGasto) {
    const links = [...new Set(prods.map(p => p.costoProductoId).filter(Boolean).map(String))];
    if (links.length) {
      const recetas = await db.collection('costos_productos').find({ _id: { $in: links.map(toObjectId) } }).project({ receta: 1 }).toArray();
      const insIds = [...new Set(recetas.flatMap(r => (r.receta || []).map(f => String(f.insumoId))))];
      const ins = insIds.length ? await db.collection('costos_insumos').find({ _id: { $in: insIds.map(toObjectId) } }).project({ unidad: 1, costoActual: 1 }).toArray() : [];
      const im = new Map(ins.map(i => [String(i._id), i]));
      recetas.forEach(r => manoObraPorReceta.set(String(r._id), (r.receta || []).reduce((a, f) => { const i = im.get(String(f.insumoId)); return a + (i && i.unidad === 'jornal' ? Number(f.cantidad || 0) * Number(i.costoActual || 0) : 0); }, 0)));
    }
  }
  // Costo de una línea vendida (cantidad x costo del producto). `interna` = línea de otra sucursal que Fábrica le vendió a precio mayorista.
  const costoDeLinea = (m, v, it, p, nc, neto, sub, items, ventaInterna) => {
    // Línea sin producto del catálogo pero con costo propio (p. ej. importada de Dux): se usa ese costo.
    if (!p) { const cp = Number(it.costoTotal) > 0 ? Number(it.costoTotal) : (Number(it.costoUnitario) > 0 ? Number(it.costoUnitario) * Number(it.cantidad || 0) : 0); if (cp > 0 && ventaInterna == null) { m.costo += cp * nc * (v.moneda === 'USD' ? (Number(v.cotizacionDolar) || 1) : 1); return; } }
    let costoU = null;
    // Costo al momento de la venta (it.costoSnap) si la línea lo guardó; si es una venta anterior a ese registro, el costo actual del producto.
    const cC = (it.costoSnap != null && isFinite(Number(it.costoSnap))) ? Number(it.costoSnap) : (p && p.costo != null ? Number(p.costo) : null), cM = it.costoSnap != null ? (it.costoSnapMoneda || 'ARS') : (p && p.moneda);
    if (cC != null) costoU = cM === 'USD' ? ((cotVigente || (v.moneda === 'USD' ? Number(v.cotizacionDolar) : 0)) ? cC * (cotVigente || Number(v.cotizacionDolar)) : null) : cC;
    const cant = Number(it.cantidad || 0);
    if (costoU == null) { m.sinCosto += ventaInterna != null ? ventaInterna : neto * (sub > 0 ? Number(it.subtotal || 0) / sub : (items.length ? 1 / items.length : 0)); return; }
    let costoEf = costoU;
    if (sueldosGasto && p) {
      const mo = p.costoProductoId ? (manoObraPorReceta.get(String(p.costoProductoId)) || 0) : 0;
      if (mo > 0) { costoEf = Math.max(0, costoU - mo); m.manoObra += cant * (costoU - costoEf) * nc; }
      else if (p.tipoProducto === 'produccion' && !p.costoProductoId) m.sinReceta += cant * costoU * nc;
    }
    m.costo += cant * costoEf * nc;
  };
  ventas.forEach(v => {
    const nc = v.tipoComprobante === 'nota_credito' ? -1 : 1;
    const usd = v.moneda === 'USD' ? (Number(v.cotizacionDolar) || 1) : 1;
    // IVA en pesos de los comprobantes fiscales (mismo criterio que el Libro IVA Ventas).
    const iva = (v.esFiscal && v.cae && v.fiscal) ? Number(v.fiscal.iva || 0) * ((v.fiscalMoneda === 'DOL' && Number(v.fiscalCotiz) > 0) ? Number(v.fiscalCotiz) : 1) : 0;
    const neto = (Number(v.total || 0) * usd - iva) * nc;
    const m = mes(mesDe(v.fecha));
    m.ventas += neto;
    const items = v.items || [], sub = items.reduce((a, it) => a + Number(it.subtotal || 0), 0);
    items.forEach(it => {
      const p = it.productoId ? pm.get(String(it.productoId)) : null;
      // Sucursal que vende un producto de Fábrica: su costo es el precio mayorista al que se lo compra a Fábrica.
      if (esCompradora && p && p.tipoProducto === 'produccion') {
        const mn = precioMayoristaNeto(tf, p, cotVigente);
        if (mn != null) { const c = Number(it.cantidad || 0) * mn * nc; m.costo += c; m.internoCompra += c; return; }
        tf.sinPrecio.set(String(p._id), (p.sku ? p.sku + ' · ' : '') + (p.nombre || ''));
      }
      costoDeLinea(m, v, it, p, nc, neto, sub, items, null);
    });
  });
  // Fábrica: ventas internas (lo que vendieron las otras sucursales de sus productos de producción, a precio mayorista).
  ventasOtras.forEach(v => {
    const nc = v.tipoComprobante === 'nota_credito' ? -1 : 1;
    const m = mes(mesDe(v.fecha));
    (v.items || []).forEach(it => {
      const p = it.productoId ? pm.get(String(it.productoId)) : null;
      if (!p || p.tipoProducto !== 'produccion') return;
      const mn = precioMayoristaNeto(tf, p, cotVigente);
      if (mn == null) { tf.sinPrecio.set(String(p._id), (p.sku ? p.sku + ' · ' : '') + (p.nombre || '')); return; }
      const monto = Number(it.cantidad || 0) * mn * nc;
      m.ventas += monto; m.internoVenta += monto;
      const k = String(v.orgId); m.intPorOrg[k] = (m.intPorOrg[k] || 0) + monto;
      costoDeLinea(m, v, it, p, nc, monto, 0, [], monto);
    });
  });

  const excl = new Set(await conceptosEnCosto(db, orgId));
  const nomConcepto = await nombreConceptoFn(db);
  const gastos = await db.collection('gastos').find({ orgId, estado: { $ne: 'anulada' }, fecha: { $gte: d0, $lte: d1 } }).limit(50000).toArray();
  gastos.forEach(g => {
    const signo = /^nota_credito/.test(g.tipoComprobante) ? -1 : 1;
    const items = g.items || [], sub = items.reduce((a, it) => a + Number(it.subtotal || 0), 0);
    let conDesc = sub;
    if (g.descuentoPorcentaje) conDesc -= conDesc * (g.descuentoPorcentaje / 100);
    if (g.descuentoMonto) conDesc -= g.descuentoMonto;
    const factor = sub > 0 ? Math.max(0, conDesc) / sub : 1;
    const usd = g.moneda === 'USD' && Number(g.cotizacionDolar) > 0 ? Number(g.cotizacionDolar) : 1;
    const m = mes(mesDe(g.fecha));
    items.forEach(it => {
      const c = nomConcepto(it), monto = signo * Number(it.subtotal || 0) * factor * usd;
      if (excl.has(c) || excl.has(it.conceptoNombre)) m.enCosto += monto; else m.gastos[c] = (m.gastos[c] || 0) + monto;
    });
  });

  // Sueldos (módulo Sueldos): el costo de empresa de cada liquidación entra en su período.
  // Producción: ya está dentro del costo de los productos (solo informativo); el resto es gasto.
  const SECTORES = { obra: 'Obra', produccion: 'Producción', administracion: 'Administración', ventas: 'Ventas', logistica: 'Logística', otro: 'Otros' };
  const periodos = mesesEntre(fechaAR(d0), fechaAR(d1));
  const liqs = await db.collection('sueldos_liquidaciones').find({ orgId, periodo: { $in: periodos } }).project({ periodo: 1, sector: 1, costoEmpresa: 1, cargasSociales: 1 }).toArray();
  // Cargas sociales reales (F.931, 22/10/2026): para un período con F.931 cargado, la parte prorrateada de esta sucursal
  // REEMPLAZA a las cargas sociales estimadas de sus liquidaciones (no se cuentan dos veces).
  const f931 = await db.collection('sueldos_f931').find({ estado: { $ne: 'anulado' }, periodo: { $in: periodos }, 'reparto.orgId': orgId }).toArray();
  const conF931 = new Set(f931.map(f => f.periodo));
  liqs.forEach(l => {
    const m = mes(l.periodo);
    const costo = Number(l.costoEmpresa || 0) - (conF931.has(l.periodo) ? Number(l.cargasSociales || 0) : 0);
    if (l.sector === 'produccion' && !sueldosGasto) m.enCosto += costo;
    else { const c = 'Sueldos y cargas · ' + (SECTORES[l.sector] || 'Otros'); m.gastos[c] = (m.gastos[c] || 0) + costo; }
  });
  f931.forEach(f => {
    const r = (f.reparto || []).find(x => String(x.orgId) === String(orgId));
    if (!r) return;
    const c = 'Sueldos y cargas · Cargas sociales y aportes';
    mes(f.periodo).gastos[c] = (mes(f.periodo).gastos[c] || 0) + Number(r.monto || 0);
  });
  if (colocacionGasto) {
    const obras = await db.collection('obras').aggregate([
      { $match: { orgId, 'tareas.estado': 'terminada' } }, { $unwind: '$tareas' },
      { $match: { 'tareas.estado': 'terminada', 'tareas.colocadorId': { $ne: null }, 'tareas.fechaFinReal': { $gte: d0, $lte: d1 } } },
      { $project: { fin: '$tareas.fechaFinReal', monto: { $multiply: [{ $ifNull: ['$tareas.m2Presupuestados', 0] }, { $ifNull: ['$tareas.costoPorM2Aplicado', 0] }] } } }
    ]).toArray();
    obras.forEach(o => { const m = mes(mesDe(o.fin)); const c = 'Sueldos y cargas · Obra (colocadores)'; m.gastos[c] = (m.gastos[c] || 0) + Number(o.monto || 0); });
    // Trabajos especiales de colocadores (monto acordado por tarea, fuera del esquema por m²): cuentan en el mes en que se terminan.
    const esp = await db.collection('sueldos_tareas_especiales').find({ orgId, estado: 'terminada', fechaFin: { $gte: d0, $lte: d1 } }).project({ fechaFin: 1, monto: 1 }).toArray();
    esp.forEach(o => { const m = mes(mesDe(o.fechaFin)); const c = 'Sueldos y cargas · Obra (colocadores)'; m.gastos[c] = (m.gastos[c] || 0) + Number(o.monto || 0); });
  }
  // Costos financieros (13/10/2026): lo que descuentan las tarjetas al acreditar (según el plan elegido en el cobro) y las comisiones
  // e impuestos de Mercado Pago. Los recargos que se le cobraron al cliente por financiar se muestran restando, como "Recargos financieros cobrados".
  const finMes = (fecha, concepto, monto) => { if (!(monto > 0) && !(monto < 0)) return; const m = mes(mesDe(fecha)); m.gastos[concepto] = (m.gastos[concepto] || 0) + monto; };
  const C_TARJ = 'Costo financiero · Tarjetas', C_REC = 'Recargos financieros cobrados', C_MP = 'Costo financiero · Mercado Pago (comisión)', C_MPI = 'Costo financiero · Mercado Pago (impuestos y retenciones)';
  const enRango = f => { const t = new Date(f).getTime(); return t >= d0.getTime() && t <= d1.getTime(); };
  const ventasTarj = await db.collection('ventas').find({ orgId, estado: { $ne: 'anulada' }, 'pagos.tarjetaPlanId': { $exists: true } }).project({ pagos: 1 }).limit(50000).toArray();
  ventasTarj.forEach(v => (v.pagos || []).forEach(p => {
    if (p.anulado || !(p.tarjetaPlanId || p.tarjetaRecargo) || !enRango(p.fecha)) return;
    finMes(p.fecha, C_TARJ, Number(p.tarjetaCostoFinanciero) || 0); finMes(p.fecha, C_REC, p.tarjetaNotaDebitoId ? 0 : -(Number(p.tarjetaRecargo) || 0)); // con Nota de Débito el recargo ya está en ventas
  }));
  const ccTarj = await db.collection('cuenta_corriente_movimientos').find({ orgId, origen: 'cobro_cuenta', anulado: { $ne: true }, fecha: { $gte: d0, $lte: d1 }, $or: [{ tarjetaPlanId: { $exists: true } }, { 'valores.tarjetaPlanId': { $exists: true } }] }).limit(50000).toArray();
  ccTarj.forEach(c => {
    const lista = Array.isArray(c.valores) ? c.valores : [c];
    lista.forEach(x => { if (!(x.tarjetaPlanId || x.tarjetaRecargo)) return; finMes(c.fecha, C_TARJ, Number(x.tarjetaCostoFinanciero) || 0); finMes(c.fecha, C_REC, x.tarjetaNotaDebitoId ? 0 : -(Number(x.tarjetaRecargo) || 0)); });
  });
  const mpCobros = await db.collection('mp_cobros').find({ orgId, estado: 'acreditado', acreditadoEn: { $gte: d0, $lte: d1 } }).project({ comision: 1, impuestos: 1, acreditadoEn: 1 }).limit(50000).toArray();
  mpCobros.forEach(c => { finMes(c.acreditadoEn, C_MP, Number(c.comision) || 0); finMes(c.acreditadoEn, C_MPI, Number(c.impuestos) || 0); });
  // Ganancia financiera (14/10/2026): diferencia entre el nominal de los cheques que da la financiera y el efectivo pactado. Se muestra restando
  // (ingreso) en la fecha de la operación; si un cheque se devuelve a la financiera, se revierte su parte en la fecha del rechazo.
  const C_GF = 'Ganancia financiera';
  const opsFin = await db.collection('financiera_operaciones').find({ orgId, anulada: { $ne: true } }).project({ fecha: 1, ganancia: 1, rechazos: 1 }).limit(50000).toArray();
  opsFin.forEach(o => {
    if (enRango(o.fecha)) finMes(o.fecha, C_GF, -(Number(o.ganancia) || 0));
    (o.rechazos || []).forEach(x => { if (enRango(x.fecha)) finMes(x.fecha, C_GF, Number(x.ganancia) || 0); });
  });
  return meses;
}

// Los gastos de sueldos se agrupan bajo "Sueldos y cargas", abiertos por sector.
const PREF_SUELDOS = 'Sueldos y cargas · ';
const ORDEN_SUELDOS = ['Obra', 'Producción', 'Ventas', 'Administración', 'Logística', 'Otros'];
function agruparGastos(conceptos) {
  const pos = c => { const i = ORDEN_SUELDOS.findIndex(x => c.slice(PREF_SUELDOS.length).startsWith(x)); return i < 0 ? 99 : i; };
  return { otros: conceptos.filter(c => !c.startsWith(PREF_SUELDOS)), sueldos: conceptos.filter(c => c.startsWith(PREF_SUELDOS)).sort((a, b) => pos(a) - pos(b)) };
}

async function orgIdsDelUsuario(db, u) {
  const orgs = u.rol.protegido ? await db.collection('organizaciones').find({}).project({ _id: 1 }).toArray()
    : (u.orgIds || []).map(toObjectId).filter(Boolean).map(_id => ({ _id }));
  return orgs.map(o => o._id);
}

async function armarResultados(req) {
  const hoy = fechaAR(new Date());
  const desdeS = req.query.desde || hoy.slice(0, 4) + '-01-01';
  const hastaS = req.query.hasta || hoy;
  if (!validarFecha(desdeS) || !validarFecha(hastaS)) throw err(400, 'Las fechas tienen que tener el formato AAAA-MM-DD.');
  if (desdeS > hastaS) throw err(400, 'La fecha "desde" no puede ser posterior a "hasta".');
  // Con "Todas las organizaciones" elegido arriba no hay una sucursal puntual (req.orgId null): se suman todas las del usuario.
  const todas = req.query.alcance === 'todas' || !req.orgId;
  return conReintento(async () => {
    const db = await getDb();
    let orgIds;
    if (todas) {
      const u = req.usuario;
      const orgs = u.rol.protegido ? await db.collection('organizaciones').find({}).project({ _id: 1 }).toArray()
        : (u.orgIds || []).map(toObjectId).filter(Boolean).map(_id => ({ _id }));
      orgIds = orgs.map(o => o._id);
    } else {
      if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando.');
      orgIds = [req.orgId];
    }
    const tf = await transferenciaFabrica(db);
    // La opción de mostrar los sueldos de producción / la colocación como gasto se guarda por sucursal: al sumar varias, si alguna la tiene
    // activada rige para todas (si no, los sueldos de producción de unas sucursales quedaban como gasto y los de otras como "ya contados").
    let ovr = null;
    if (orgIds.length > 1) ovr = { sueldosGasto: (await Promise.all(orgIds.map(id => sueldosProduccionGasto(db, id)))).some(Boolean), colocacionGasto: (await Promise.all(orgIds.map(id => colocacionComoGasto(db, id)))).some(Boolean) };
    const partes = await Promise.all(orgIds.map(id => resultadosOrg(db, id, inicioDia(desdeS), finDia(hastaS), tf, ovr)));
    const claves = mesesEntre(desdeS, hastaS);
    const conceptos = new Set();
    const cols = claves.map(k => {
      const c = { mes: k, ventas: 0, costo: 0, sinCosto: 0, enCosto: 0, manoObra: 0, sinReceta: 0, internoVenta: 0, internoCompra: 0, gastos: {} };
      partes.forEach(p => { const m = p[k]; if (!m) return; c.ventas += m.ventas; c.costo += m.costo; c.sinCosto += m.sinCosto; c.enCosto += m.enCosto; c.manoObra += m.manoObra; c.sinReceta += m.sinReceta; c.internoVenta += m.internoVenta; c.internoCompra += m.internoCompra; Object.keys(m.gastos).forEach(g => { conceptos.add(g); c.gastos[g] = (c.gastos[g] || 0) + m.gastos[g]; }); });
      // Sumando Fábrica y las sucursales que le compran, la venta interna y la compra interna son lo mismo: se compensan (no se cuenta dos veces).
      if (tf) {
        const idxF = orgIds.findIndex(id => String(id) === tf.fabricaOrgId);
        if (idxF >= 0) {
          const mF = partes[idxF][k];
          orgIds.forEach((id, i) => {
            if (i === idxF) return;
            const ventaF = mF ? (mF.intPorOrg[String(id)] || 0) : 0, compraB = partes[i][k] ? partes[i][k].internoCompra : 0;
            c.ventas -= ventaF; c.internoVenta -= ventaF; c.costo -= compraB; c.internoCompra -= compraB;
          });
        }
      }
      return c;
    });
    const listaConceptos = [...conceptos].sort((a, b) => a.localeCompare(b, 'es'));
    const fin = c => {
      const gastosTotal = Object.values(c.gastos).reduce((a, x) => a + x, 0);
      const margen = c.ventas - c.costo;
      return { mes: c.mes, ventasNetas: r2(c.ventas), costo: r2(c.costo), margenBruto: r2(margen), margenPct: c.ventas ? r2(margen / c.ventas * 100) : null,
        gastos: Object.fromEntries(listaConceptos.map(g => [g, r2(c.gastos[g] || 0)])), gastosTotal: r2(gastosTotal),
        resultado: r2(margen - gastosTotal), resultadoPct: c.ventas ? r2((margen - gastosTotal) / c.ventas * 100) : null, sinCosto: r2(c.sinCosto), enCosto: r2(c.enCosto), manoObraDescontada: r2(c.manoObra), sinReceta: r2(c.sinReceta), ventasInternas: r2(c.internoVenta), comprasInternas: r2(c.internoCompra) };
    };
    const total = fin(cols.reduce((a, c) => {
      a.ventas += c.ventas; a.costo += c.costo; a.internoVenta += c.internoVenta; a.internoCompra += c.internoCompra; a.sinCosto += c.sinCosto; a.enCosto += c.enCosto; a.manoObra += c.manoObra; a.sinReceta += c.sinReceta;
      Object.keys(c.gastos).forEach(g => { a.gastos[g] = (a.gastos[g] || 0) + c.gastos[g]; }); return a;
    }, { mes: 'total', ventas: 0, costo: 0, sinCosto: 0, enCosto: 0, manoObra: 0, sinReceta: 0, internoVenta: 0, internoCompra: 0, gastos: {} }));
    return { desde: desdeS, hasta: hastaS, alcance: todas ? 'todas' : 'actual', sucursales: orgIds.length, conceptos: listaConceptos, conceptosOtros: agruparGastos(listaConceptos).otros, conceptosSueldos: agruparGastos(listaConceptos).sueldos, meses: cols.map(fin), total, transferencia: Object.assign(await estadoTransferencia(db, tf), tf ? { sinPrecio: [...tf.sinPrecio.values()].slice(0, 15), cantSinPrecio: tf.sinPrecio.size } : {}) };
  });
}

router.get('/resultados/config', authInforme('informe_resultados'), async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando.');
    const out = await conReintento(async () => {
      const db = await getDb();
      const [catalogo, usados, excluidos, spg, cog] = await Promise.all([
        db.collection('gastos_conceptos').find({ activo: { $ne: false }, $or: [{ orgId: req.orgId }, { compartido: true }] }).project({ nombre: 1 }).toArray(),
        db.collection('gastos').distinct('items.conceptoNombre', { orgId: req.orgId }),
        conceptosEnCosto(db, req.orgId),
        sueldosProduccionGasto(db, req.orgId),
        colocacionComoGasto(db, req.orgId)
      ]);
      const set = new Set([...catalogo.map(c => c.nombre), ...usados, ...excluidos].filter(Boolean));
      return { conceptos: [...set].sort((a, b) => a.localeCompare(b, 'es')), enCosto: excluidos, sueldosProduccionGasto: spg, colocacionGasto: cog };
    });
    res.json(Object.assign(out, { puedeEditar: !!req.usuario.rol.protegido }));
  } catch (e) { responder(res, e); }
});
router.put('/resultados/config', authInforme('informe_resultados'), async (req, res) => {
  try {
    if (!req.usuario.rol.protegido) throw err(403, 'Solo un administrador puede elegir qué gastos ya están incluidos en el costo.');
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando.');
    const lista = Array.isArray(req.body && req.body.enCosto) ? req.body.enCosto : null;
    const spg = req.body && typeof req.body.sueldosProduccionGasto === 'boolean' ? req.body.sueldosProduccionGasto : null;
    const cog = req.body && typeof req.body.colocacionGasto === 'boolean' ? req.body.colocacionGasto : null;
    if (!lista && spg === null && cog === null) throw err(400, 'Falta la lista de conceptos.');
    const valor = lista ? [...new Set(lista.map(x => String(x || '').trim()).filter(Boolean))].slice(0, 100) : null;
    await conReintento(async () => {
      const db = await getDb(); const ahora = new Date();
      const guardar = (clave, v) => db.collection('config_general').updateOne({ orgId: req.orgId, clave },
        { $set: { valor: v, updatedAt: ahora }, $setOnInsert: { orgId: req.orgId, clave, createdAt: ahora } }, { upsert: true });
      if (valor) await guardar('resultadosConceptosEnCosto', valor);
      if (spg !== null) await guardar('resultadosSueldosProduccionGasto', spg);
      if (cog !== null) await guardar('resultadosColocacionGasto', cog);
    });
    res.json({ enCosto: valor, sueldosProduccionGasto: spg, colocacionGasto: cog });
  } catch (e) { responder(res, e); }
});

// Configuración del precio de transferencia Fábrica -> sucursales (ver transferenciaFabrica).
router.get('/resultados/transferencia', authInforme('informe_resultados'), async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      const d = await db.collection('config_general').findOne({ clave: 'resultadosTransferenciaFabrica', orgId: { $exists: false } });
      const [orgs, listas] = await Promise.all([
        db.collection('organizaciones').find({}).project({ nombre: 1 }).toArray(),
        db.collection('productos_listas_precio').find({ activa: { $ne: false } }).project({ nombre: 1 }).toArray()
      ]);
      return { config: (d && d.valor) || { activo: false, fabricaOrgId: '', listaId: '' },
        organizaciones: orgs.map(o => ({ _id: String(o._id), nombre: o.nombre || String(o._id) })),
        listas: listas.map(l => ({ _id: String(l._id), nombre: l.nombre || String(l._id) })) };
    });
    res.json(out);
  } catch (e) { responder(res, e); }
});
router.put('/resultados/transferencia', authInforme('informe_resultados'), async (req, res) => {
  try {
    if (!req.usuario.rol.protegido) throw err(403, 'Solo un administrador puede cambiar esta configuración.');
    const b = req.body || {};
    const activo = b.activo === true;
    const fabricaOrgId = String(b.fabricaOrgId || ''), listaId = String(b.listaId || '');
    if (activo && (!toObjectId(fabricaOrgId) || !toObjectId(listaId))) throw err(400, 'Elegí la sucursal Fábrica y la lista mayorista.');
    await conReintento(async () => {
      const db = await getDb(); const ahora = new Date();
      await db.collection('config_general').updateOne({ clave: 'resultadosTransferenciaFabrica', orgId: { $exists: false } },
        { $set: { valor: { activo, fabricaOrgId, listaId }, updatedAt: ahora }, $setOnInsert: { clave: 'resultadosTransferenciaFabrica', createdAt: ahora } }, { upsert: true });
    });
    res.json({ ok: true });
  } catch (e) { responder(res, e); }
});

const NOMBRES_MES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
// Productos vendidos sin costo cargado en el período (los que hacen subir "ventas sin costo" del Estado de resultados),
// con lo vendido de cada uno, para poder cargarles el costo desde el propio informe.

// Líneas de venta que quedaron sin vínculo con el catálogo (p. ej. importadas de Dux con un código que no coincidía):
// se buscan por SKU y, si no, por nombre normalizado, para poder calcular su costo. Solo en memoria, no toca la venta.
const _nz = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
async function vincularItemsLibres(db, ventas) {
  const libres = [];
  ventas.forEach(v => (v.items || []).forEach(it => { if (!it.productoId) libres.push(it); }));
  if (!libres.length) return;
  const cat = await db.collection('productos_catalogo').find({}).project({ sku: 1, nombre: 1, activo: 1 }).toArray();
  const porSku = new Map(), porNombre = new Map();
  cat.sort((a, b) => (a.activo === false) - (b.activo === false)).forEach(p => {
    const k = String(p.sku || '').trim().toLowerCase(); if (k && !porSku.has(k)) porSku.set(k, p._id);
    const n = _nz(p.nombre); if (n && !porNombre.has(n)) porNombre.set(n, p._id);
  });
  libres.forEach(it => {
    let id = null;
    const k = String(it.sku || '').trim().toLowerCase();
    if (k) id = porSku.get(k) || null;
    if (!id) for (const t of [it.nombre, it.nombreDux, it.descripcion, it.producto]) { const n = _nz(t); if (n && porNombre.has(n)) { id = porNombre.get(n); break; } }
    if (id) it.productoId = id;
  });
}

router.get('/resultados/sin-costo', authInforme('informe_resultados'), async (req, res) => {
  try {
    const hoy = fechaAR(new Date());
    const desdeS = req.query.desde || hoy.slice(0, 4) + '-01-01';
    const hastaS = req.query.hasta || hoy;
    if (!validarFecha(desdeS) || !validarFecha(hastaS)) throw err(400, 'Las fechas tienen que tener el formato AAAA-MM-DD.');
    const out = await conReintento(async () => {
      const db = await getDb();
      const orgIds = (req.query.alcance === 'todas' || !req.orgId) ? await orgIdsDelUsuario(db, req.usuario) : [req.orgId];
      const cotDoc = await db.collection('config_general').findOne({ orgId: req.orgId || orgIds[0], clave: 'cotizacionDolar' });
      const cotVigente = cotDoc && Number(cotDoc.valor) > 0 ? Number(cotDoc.valor) : null;
      const ventas = await db.collection('ventas').find({ orgId: { $in: orgIds }, estado: { $ne: 'anulada' }, fecha: { $gte: inicioDia(desdeS), $lte: finDia(hastaS) } }).limit(50000).toArray();
      await vincularItemsLibres(db, ventas);
      const ids = new Set();
      ventas.forEach(v => (v.items || []).forEach(it => { if (it.productoId) ids.add(String(it.productoId)); }));
      const prods = ids.size ? await db.collection('productos_catalogo').find({ _id: { $in: [...ids].map(toObjectId) } }).project({ sku: 1, nombre: 1, costo: 1, moneda: 1, rubro: 1 }).toArray() : [];
      const pm = new Map(prods.map(p => [String(p._id), p]));
      const grupos = new Map();
      ventas.forEach(v => {
        const nc = v.tipoComprobante === 'nota_credito' ? -1 : 1;
        const usd = v.moneda === 'USD' ? (Number(v.cotizacionDolar) || 1) : 1;
        (v.items || []).forEach(it => {
          const p = it.productoId ? pm.get(String(it.productoId)) : null;
          if (!p && (Number(it.costoTotal) > 0 || Number(it.costoUnitario) > 0)) return; // trae su propio costo
          if (p && p.costo != null && !(p.moneda === 'USD' && !(cotVigente || (v.moneda === 'USD' && Number(v.cotizacionDolar))))) return; // tiene costo
          const clave = p ? String(p._id) : 'libre:' + String(it.sku || it.descripcion || it.nombre || it.producto || '').toLowerCase();
          let g = grupos.get(clave);
          if (!g) {
            g = { productoId: p ? String(p._id) : null, sku: (p && p.sku) || it.sku || '', nombre: (p && p.nombre) || it.descripcion || it.nombre || it.producto || '(sin descripción)', rubro: (p && p.rubro) || '', moneda: (p && p.moneda) || 'ARS', vendido: 0, cantidad: 0 };
            grupos.set(clave, g);
          }
          g.vendido += Number(it.subtotal || 0) * usd * nc;
          g.cantidad += Number(it.cantidad || 0) * nc;
        });
      });
      const lista = [...grupos.values()].map(g => Object.assign(g, { vendido: Math.round(g.vendido * 100) / 100 })).sort((a, b) => b.vendido - a.vendido);
      return { desde: desdeS, hasta: hastaS, productos: lista.filter(g => g.productoId), libres: lista.filter(g => !g.productoId) };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Carga el costo de un producto desde el informe (solo toca costo y, si se manda, moneda).
router.put('/resultados/sin-costo/:productoId', authInforme('informe_resultados'), async (req, res) => {
  try {
    const id = toObjectId(req.params.productoId);
    if (!id) throw err(400, 'id inválido');
    const costo = Number(req.body && req.body.costo);
    if (req.body == null || req.body.costo === '' || !Number.isFinite(costo) || costo < 0) throw err(400, 'El costo tiene que ser un número mayor o igual a 0.');
    const set = { costo: Math.round(costo * 100) / 100, updatedAt: new Date() };
    if (req.body.moneda === 'USD' || req.body.moneda === 'ARS') set.moneda = req.body.moneda;
    const r = await conReintento(async () => { const db = await getDb(); const orgIds = req.orgId ? [req.orgId] : await orgIdsDelUsuario(db, req.usuario); return db.collection('productos_catalogo').updateOne({ _id: id, orgId: { $in: orgIds } }, { $set: set }); });
    if (!r.matchedCount) throw err(404, 'Producto no encontrado');
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Detalle de un renglón del Estado de resultados (tipo: ventas | costo | gasto) para un mes o el total del período.
const SECTORES_DET = { 'Obra': 'obra', 'Producción': 'produccion', 'Administración': 'administracion', 'Ventas': 'ventas', 'Logística': 'logistica', 'Otros': 'otro' };
async function detalleResultados(req) {
  const hoy = fechaAR(new Date());
  const desdeS = req.query.desde || hoy.slice(0, 4) + '-01-01', hastaS = req.query.hasta || hoy;
  if (!validarFecha(desdeS) || !validarFecha(hastaS)) throw err(400, 'Las fechas tienen que tener el formato AAAA-MM-DD.');
  const tipo = String(req.query.tipo || ''), concepto = String(req.query.concepto || ''), mesQ = String(req.query.mes || 'total');
  let dS = desdeS, hS = hastaS;
  if (/^\d{4}-\d{2}$/.test(mesQ)) {
    const ult = new Date(Number(mesQ.slice(0, 4)), Number(mesQ.slice(5, 7)), 0).getDate();
    if (mesQ + '-01' > dS) dS = mesQ + '-01';
    if (mesQ + '-' + String(ult).padStart(2, '0') < hS) hS = mesQ + '-' + String(ult).padStart(2, '0');
  }
  const d0 = inicioDia(dS), d1 = finDia(hS);
  const todas = req.query.alcance === 'todas' || !req.orgId;
  return conReintento(async () => {
    const db = await getDb();
    let orgIds;
    if (todas) orgIds = await orgIdsDelUsuario(db, req.usuario); else orgIds = [req.orgId];
    const orgs = await db.collection('organizaciones').find({ _id: { $in: orgIds } }).project({ nombre: 1 }).toArray();
    const orgNom = new Map(orgs.map(o => [String(o._id), o.nombre || '']));
    const filas = [];
    const push = (fecha, orgId, detalle, ref, monto, extra) => filas.push(Object.assign({ fecha: fecha instanceof Date ? fechaAR(fecha) : String(fecha || '').slice(0, 10), sucursal: orgNom.get(String(orgId)) || '', detalle, ref: ref || '', monto: r2(monto) }, extra || {}));
    const num = x => (x.numero != null ? '#' + x.numero : '');
    let nota = '';
    if (tipo === 'ventas' || tipo === 'costo') {
      const ventas = await db.collection('ventas').find({ orgId: { $in: orgIds }, estado: { $ne: 'anulada' }, fecha: { $gte: d0, $lte: d1 } }).limit(50000).toArray();
      if (tipo === 'ventas') {
        ventas.forEach(v => {
          const nc = v.tipoComprobante === 'nota_credito' ? -1 : 1, usd = v.moneda === 'USD' ? (Number(v.cotizacionDolar) || 1) : 1;
          const iva = (v.esFiscal && v.cae && v.fiscal) ? Number(v.fiscal.iva || 0) * ((v.fiscalMoneda === 'DOL' && Number(v.fiscalCotiz) > 0) ? Number(v.fiscalCotiz) : 1) : 0;
          push(v.fecha, v.orgId, v.clienteNombre || 'Consumidor final', (String(v.tipoComprobante || 'venta').replace(/_/g, ' ')) + ' ' + num(v), (Number(v.total || 0) * usd - iva) * nc);
        });
        nota = 'Ventas netas de IVA. Las ventas internas de Fábrica a otras sucursales se compensan en el informe.';
        // Fábrica: lo que las otras sucursales vendieron de sus productos de producción es, para Fábrica, una venta interna a precio mayorista
        // (igual que en el informe). Si esas sucursales están en la misma consulta ("todas") se compensan y no se listan.
        const tf = await transferenciaFabrica(db);
        if (tf && orgIds.some(o => String(o) === tf.fabricaOrgId)) {
          const todasOrgs = await db.collection('organizaciones').find({}).project({ nombre: 1 }).toArray();
          const nomTodas = new Map(todasOrgs.map(o => [String(o._id), o.nombre || '']));
          const otras = todasOrgs.map(o => o._id).filter(id => String(id) !== tf.fabricaOrgId && !orgIds.some(o => String(o) === String(id)));
          if (otras.length) {
            const vo = await db.collection('ventas').find({ orgId: { $in: otras }, estado: { $ne: 'anulada' }, fecha: { $gte: d0, $lte: d1 } }).limit(50000).toArray();
            await vincularItemsLibres(db, vo);
            const pids = new Set(); vo.forEach(v => (v.items || []).forEach(it => { if (it.productoId) pids.add(String(it.productoId)); }));
            const prodsO = pids.size ? await db.collection('productos_catalogo').find({ _id: { $in: [...pids].map(toObjectId) } }).project({ tipoProducto: 1, costo: 1, moneda: 1, precio: 1, preciosPorLista: 1, unidadesPorBulto: 1, porcentajeIva: 1 }).toArray() : [];
            const pmO = new Map(prodsO.map(p => [String(p._id), p]));
            const cotDocO = await db.collection('config_general').findOne({ orgId: tf.fabricaOrgId ? toObjectId(tf.fabricaOrgId) : null, clave: 'cotizacionDolar' });
            const cotO = cotDocO && Number(cotDocO.valor) > 0 ? Number(cotDocO.valor) : null;
            let nInt = 0;
            vo.forEach(v => {
              const nc = v.tipoComprobante === 'nota_credito' ? -1 : 1; let monto = 0; const sinContar = [], cuentas = [];
              (v.items || []).forEach(it => {
                const p = it.productoId ? pmO.get(String(it.productoId)) : null;
                if (!p || p.tipoProducto !== 'produccion') { sinContar.push((it.nombre || it.sku || 'ítem') + ' [no figura como producto de producción]'); return; }
                const mn = precioMayoristaNeto(tf, p, cotO);
                if (mn == null) { sinContar.push((it.nombre || it.sku || 'ítem') + ' [sin precio en la lista mayorista]'); return; }
                monto += Number(it.cantidad || 0) * mn * nc; cuentas.push((it.nombre || it.sku || 'ítem') + ': ' + Number(it.cantidad || 0) + ' × $' + r2(mn) + ' (precio de venta de la línea: $' + r2(Number(it.precioUnitario || 0)) + ')');
              });
              if (!monto) return;
              nInt++;
              push(v.fecha, tf.fabricaOrgId, 'Venta interna a ' + (nomTodas.get(String(v.orgId)) || 'otra sucursal') + (v.clienteNombre ? ' (cliente: ' + v.clienteNombre + ')' : '') + (cuentas.length ? ' — Precio de transferencia: ' + cuentas.slice(0, 4).join('; ') + (cuentas.length > 4 ? '…' : '') : '') + (sinContar.length ? ' — NO incluye: ' + sinContar.slice(0, 3).join('; ') + (sinContar.length > 3 ? '…' : '') : ''), 'venta interna ' + num(v), monto);
            });
            if (nInt) nota += ' Incluye ' + nInt + ' venta(s) internas a otras sucursales, valuadas al precio de transferencia (lista "' + (tf.lista.nombre || '') + '", ' + (tf.incluyeIva ? 'precios con IVA: se descuenta el IVA' : 'precios sin IVA') + '), no al precio al que vendió la sucursal. Solo productos de producción.';
          }
        }
      } else {
        await vincularItemsLibres(db, ventas);
        const ids = new Set(); ventas.forEach(v => (v.items || []).forEach(it => { if (it.productoId) ids.add(String(it.productoId)); }));
        const prods = ids.size ? await db.collection('productos_catalogo').find({ _id: { $in: [...ids].map(toObjectId) } }).project({ sku: 1, nombre: 1, costo: 1, moneda: 1, costoProductoId: 1, unidad: 1, updatedAt: 1 }).toArray() : [];
        const pm = new Map(prods.map(p => [String(p._id), p]));
        const cotDoc = await db.collection('config_general').findOne({ orgId: orgIds[0], clave: 'cotizacionDolar' });
        const cot = cotDoc && Number(cotDoc.valor) > 0 ? Number(cotDoc.valor) : null;
        const grupos = new Map();
        ventas.forEach(v => {
          const nc = v.tipoComprobante === 'nota_credito' ? -1 : 1;
          (v.items || []).forEach(it => {
            const p = it.productoId ? pm.get(String(it.productoId)) : null, cant = Number(it.cantidad || 0);
            let costo = null, fuente = '';
            const snapOk = it.costoSnap != null && isFinite(Number(it.costoSnap));
            if (snapOk || (p && p.costo != null)) { const cC = snapOk ? Number(it.costoSnap) : Number(p.costo), cM = snapOk ? (it.costoSnapMoneda || 'ARS') : p.moneda; costo = cM === 'USD' ? ((cot || Number(v.cotizacionDolar)) ? cC * (cot || Number(v.cotizacionDolar)) * cant : null) : cC * cant; fuente = snapOk ? 'costo al momento de la venta' : 'costo actual del producto (venta anterior al registro del costo)'; }
            else if (Number(it.costoTotal) > 0 || Number(it.costoUnitario) > 0) { costo = Number(it.costoTotal) > 0 ? Number(it.costoTotal) : Number(it.costoUnitario) * cant; fuente = 'costo de la venta (Dux)'; }
            const k = (p ? String(p._id) : 'l:' + String(it.sku || it.nombre || '').toLowerCase()) + '|' + String(v.orgId) + '|' + fuente;
            let g = grupos.get(k);
            if (!g) { g = { sucursal: orgNom.get(String(v.orgId)) || '', detalle: (p && p.nombre) || it.nombre || it.descripcion || '(sin descripción)', ref: (p && p.sku) || it.sku || '', cantidad: 0, monto: 0, venta: 0, fuente, sinCosto: false, prod: p || null }; grupos.set(k, g); }
            g.cantidad += cant * nc; g.venta += Number(it.subtotal || 0) * nc;
            if (costo == null) g.sinCosto = true; else g.monto += costo * nc;
          });
        });
        [...grupos.values()].forEach(g => filas.push({ fecha: '', sucursal: g.sucursal, detalle: g.detalle, ref: g.ref, cantidad: Math.round(g.cantidad * 100) / 100, monto: r2(g.monto), fuente: g.sinCosto ? 'sin costo cargado' : g.fuente,
          costoUnit: g.cantidad ? r2(g.monto / g.cantidad) : null, ventaUnit: g.cantidad ? r2(g.venta / g.cantidad) : null,
          origen: g.prod && g.fuente === 'costo al momento de la venta' ? 'El costo se guardó en la línea de la venta el día que se hizo (ficha del producto en ese momento: ' + (g.prod.moneda === 'USD' ? 'US$ ' : '$ ') + g.prod.costo + ' hoy). No cambia si después se modifica el costo del producto.' : g.prod ? ('Ficha del producto: costo cargado ' + (g.prod.moneda === 'USD' ? 'US$ ' : '$ ') + g.prod.costo + (g.prod.unidad ? ' por ' + g.prod.unidad : '') + (g.prod.costoProductoId ? '. Está vinculado a una receta de Costos de Producción (el costo se actualiza desde ahí).' : '. No está vinculado a ninguna receta: es un valor cargado a mano en Productos.') + (g.prod.updatedAt ? ' Última modificación de la ficha: ' + fechaAR(g.prod.updatedAt) + '.' : '')) : '' }));
        nota = 'Costo = cantidad vendida × costo del producto. El informe además descuenta la mano de obra de recetas (si los sueldos de producción están como gasto) y usa precio mayorista en las compras internas a Fábrica: esos ajustes figuran aparte.';
      }
    } else if (tipo === 'gasto') {
      const periodos = mesesEntre(dS, hS);
      const PREF = 'Sueldos y cargas · ';
      if (concepto.startsWith(PREF)) {
        const sect = concepto.slice(PREF.length);
        if (sect === 'Cargas sociales y aportes') {
          const f931 = await db.collection('sueldos_f931').find({ estado: { $ne: 'anulado' }, periodo: { $in: periodos }, 'reparto.orgId': { $in: orgIds } }).toArray();
          f931.forEach(f => (f.reparto || []).filter(r => orgIds.some(o => String(o) === String(r.orgId))).forEach(r => push(f.periodo, r.orgId, 'F.931 ' + f.periodo, '', Number(r.monto || 0))));
        } else if (sect === 'Obra (colocadores)') {
          const obras = await db.collection('obras').aggregate([
            { $match: { orgId: { $in: orgIds }, 'tareas.estado': 'terminada' } }, { $unwind: '$tareas' },
            { $match: { 'tareas.estado': 'terminada', 'tareas.colocadorId': { $ne: null }, 'tareas.fechaFinReal': { $gte: d0, $lte: d1 } } },
            { $project: { orgId: 1, nombre: 1, cliente: 1, fin: '$tareas.fechaFinReal', colocador: '$tareas.colocadorNombre', monto: { $multiply: [{ $ifNull: ['$tareas.m2Presupuestados', 0] }, { $ifNull: ['$tareas.costoPorM2Aplicado', 0] }] } } }
          ]).toArray();
          obras.forEach(o => push(o.fin, o.orgId, (o.colocador || 'Colocador') + ' · ' + (o.nombre || o.cliente || 'Obra'), '', Number(o.monto || 0)));
          const esp = await db.collection('sueldos_tareas_especiales').find({ orgId: { $in: orgIds }, estado: 'terminada', fechaFin: { $gte: d0, $lte: d1 } }).toArray();
          esp.forEach(o => push(o.fechaFin, o.orgId, 'Trabajo especial · ' + (o.colocadorNombre || o.descripcion || ''), '', Number(o.monto || 0)));
        } else {
          const sec = SECTORES_DET[sect.split(' ')[0]] || SECTORES_DET[sect];
          const liqs = await db.collection('sueldos_liquidaciones').find({ orgId: { $in: orgIds }, periodo: { $in: periodos }, sector: sec }).toArray();
          const f931 = await db.collection('sueldos_f931').find({ estado: { $ne: 'anulado' }, periodo: { $in: periodos } }).project({ periodo: 1, 'reparto.orgId': 1 }).toArray();
          const conF = new Set(f931.filter(f => (f.reparto || []).some(r => orgIds.some(o => String(o) === String(r.orgId)))).map(f => f.periodo));
          liqs.forEach(l => push(l.periodo, l.orgId, l.empleadoNombre || 'Empleado', 'liquidación ' + l.periodo, Number(l.costoEmpresa || 0) - (conF.has(l.periodo) ? Number(l.cargasSociales || 0) : 0)));
        }
      } else if (concepto === 'Costo financiero · Tarjetas' || concepto === 'Recargos financieros cobrados') {
        const rec = concepto === 'Recargos financieros cobrados';
        const enR = f => { const t = new Date(f).getTime(); return t >= d0.getTime() && t <= d1.getTime(); };
        const vs = await db.collection('ventas').find({ orgId: { $in: orgIds }, estado: { $ne: 'anulada' }, 'pagos.tarjetaPlanId': { $exists: true } }).project({ pagos: 1, numero: 1, orgId: 1, clienteNombre: 1 }).limit(50000).toArray();
        vs.forEach(v => (v.pagos || []).forEach(p => { if (p.anulado || !(p.tarjetaPlanId || p.tarjetaRecargo) || !enR(p.fecha)) return; const m = rec ? (p.tarjetaNotaDebitoId ? 0 : -(Number(p.tarjetaRecargo) || 0)) : (Number(p.tarjetaCostoFinanciero) || 0); if (m) push(p.fecha, v.orgId, (v.clienteNombre || 'Venta') + ' · tarjeta', 'venta ' + num(v), m); }));
        const cc = await db.collection('cuenta_corriente_movimientos').find({ orgId: { $in: orgIds }, origen: 'cobro_cuenta', anulado: { $ne: true }, fecha: { $gte: d0, $lte: d1 }, $or: [{ tarjetaPlanId: { $exists: true } }, { 'valores.tarjetaPlanId': { $exists: true } }] }).limit(50000).toArray();
        cc.forEach(c => (Array.isArray(c.valores) ? c.valores : [c]).forEach(x => { if (!(x.tarjetaPlanId || x.tarjetaRecargo)) return; const m = rec ? (x.tarjetaNotaDebitoId ? 0 : -(Number(x.tarjetaRecargo) || 0)) : (Number(x.tarjetaCostoFinanciero) || 0); if (m) push(c.fecha, c.orgId, (c.clienteNombre || 'Cobro de cuenta') + ' · tarjeta', 'cobro cta. cte.', m); }));
      } else if (concepto.startsWith('Costo financiero · Mercado Pago')) {
        const imp = /impuestos/.test(concepto);
        const mp = await db.collection('mp_cobros').find({ orgId: { $in: orgIds }, estado: 'acreditado', acreditadoEn: { $gte: d0, $lte: d1 } }).limit(50000).toArray();
        mp.forEach(c => { const m = Number(imp ? c.impuestos : c.comision) || 0; if (m) push(c.acreditadoEn, c.orgId, 'Cobro Mercado Pago', String(c.paymentId || c.referencia || ''), m); });
      } else if (concepto === 'Ganancia financiera') {
        const enR = f => { const t = new Date(f).getTime(); return t >= d0.getTime() && t <= d1.getTime(); };
        const ops = await db.collection('financiera_operaciones').find({ orgId: { $in: orgIds }, anulada: { $ne: true } }).limit(50000).toArray();
        ops.forEach(o => { if (enR(o.fecha)) push(o.fecha, o.orgId, 'Operación con financiera', num(o), -(Number(o.ganancia) || 0)); (o.rechazos || []).forEach(x => { if (enR(x.fecha)) push(x.fecha, o.orgId, 'Cheque devuelto a la financiera', num(o), Number(x.ganancia) || 0); }); });
      } else {
        const excl = new Set((await Promise.all(orgIds.map(o => conceptosEnCosto(db, o)))).flat());
        const nomConcepto = await nombreConceptoFn(db);
        const gastos = await db.collection('gastos').find({ orgId: { $in: orgIds }, estado: { $ne: 'anulada' }, fecha: { $gte: d0, $lte: d1 } }).limit(50000).toArray();
        gastos.forEach(g => {
          const signo = /^nota_credito/.test(g.tipoComprobante) ? -1 : 1, items = g.items || [], sub = items.reduce((a, it) => a + Number(it.subtotal || 0), 0);
          let conDesc = sub; if (g.descuentoPorcentaje) conDesc -= conDesc * (g.descuentoPorcentaje / 100); if (g.descuentoMonto) conDesc -= g.descuentoMonto;
          const factor = sub > 0 ? Math.max(0, conDesc) / sub : 1, usd = g.moneda === 'USD' && Number(g.cotizacionDolar) > 0 ? Number(g.cotizacionDolar) : 1;
          items.forEach(it => { if (nomConcepto(it) !== concepto) return; push(g.fecha, g.orgId, (g.proveedorNombre || 'Sin proveedor') + (it.descripcion ? ' · ' + it.descripcion : ''), String(g.tipoComprobante || 'gasto').replace(/_/g, ' ') + ' ' + (g.comprobanteNumero ? (g.puntoVenta ? g.puntoVenta + '-' : '') + g.comprobanteNumero : (g.numeroOriginal || 'sin nº')) + ' · gasto ' + num(g), signo * Number(it.subtotal || 0) * factor * usd, { gastoId: String(g._id), proveedorId: g.proveedorId ? String(g.proveedorId) : '' }); });
        });
      }
    } else throw err(400, 'Tipo de detalle no válido.');
    filas.sort((a, b) => Math.abs(b.monto) - Math.abs(a.monto));
    const total = r2(filas.reduce((a, f) => a + f.monto, 0));
    return { tipo, concepto, mes: mesQ, desde: dS, hasta: hS, total, cantidad: filas.length, filas: filas.slice(0, 1000), truncado: filas.length > 1000, nota };
  });
}
router.get('/resultados/detalle', authInforme('informe_resultados'), async (req, res) => {
  try { res.json(await detalleResultados(req)); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/resultados', authInforme('informe_resultados'), async (req, res) => {
  try {
    const d = await armarResultados(req);
    if (req.query.formato !== 'xlsx') return res.json(d);
    const XLSX = require('xlsx');
    const enc = ['Concepto'].concat(d.meses.map(m => NOMBRES_MES[+m.mes.slice(5) - 1] + ' ' + m.mes.slice(0, 4)), ['Total']);
    const fila = (n, f) => [n].concat(d.meses.map(f), [f(d.total)]);
    const aoa = [enc,
      fila('Ventas netas (sin IVA)', m => m.ventasNetas), fila('Costo de mercadería vendida', m => -m.costo), fila('Margen bruto', m => m.margenBruto),
      fila('Margen bruto %', m => m.margenPct == null ? '' : m.margenPct), [], ['Gastos']
    ].concat(d.conceptosOtros.map(c => fila('  ' + c, m => -m.gastos[c])), d.conceptosSueldos.length ? [fila('  Sueldos y cargas', m => -d.conceptosSueldos.reduce((a, c) => a + (m.gastos[c] || 0), 0))].concat(d.conceptosSueldos.map(c => fila('      ' + c.slice(PREF_SUELDOS.length), m => -m.gastos[c]))) : [], [fila('Total gastos', m => -m.gastosTotal), [], fila('RESULTADO', m => m.resultado), fila('Resultado %', m => m.resultadoPct == null ? '' : m.resultadoPct), [], fila('Informativo: gastos ya contados de producción (no se restan de nuevo)', m => -m.enCosto), fila('Informativo: ventas sin costo cargado', m => m.sinCosto)], (d.total.ventasInternas || d.total.comprasInternas) ? [fila('Informativo: ventas internas de Fábrica a otras sucursales (incluidas en ventas netas)', m => m.ventasInternas), fila('Informativo: compras internas a Fábrica (incluidas en el costo)', m => m.comprasInternas)] : [], (d.total.manoObraDescontada || d.total.sinReceta) ? [fila('Informativo: mano de obra de receta descontada del costo de lo vendido', m => -m.manoObraDescontada), fila('Informativo: costo de productos de producción sin receta vinculada (no se les descontó mano de obra)', m => m.sinReceta)] : []);
    const ws = XLSX.utils.aoa_to_sheet(aoa); ws['!cols'] = [{ wch: 38 }].concat(enc.slice(1).map(() => ({ wch: 15 })));
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Estado de resultados');
    res.setHeader('Content-Disposition', 'attachment; filename="estado-de-resultados-' + d.desde + '_' + d.hasta + '.xlsx"');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  } catch (e) { responder(res, e); }
});

// ---------------------------------------------------------------------------
// Deudores y Proveedores (7/10/2026, pedido de Mato) — saldos al día de hoy.
//
// Deudores:    GET /api/informes/deudores   (módulo 'informe_deudores')
//   Qué te deben los clientes: saldo pendiente de cobro de cada comprobante de
//   venta (sin anuladas, sin notas de crédito), en pesos (las ventas en USD van
//   con la cotización guardada en la venta). Es el mismo criterio de "por
//   cobrar" del tablero de facturación.
// Proveedores: GET /api/informes/proveedores (módulo 'informe_proveedores')
//   Qué les debés a los proveedores: saldo pendiente de pago de Compras y de
//   Gastos (sin anuladas), en pesos. Mismo criterio de "por pagar" del tablero.
//
// Antigüedad = días desde la fecha del comprobante hasta hoy (no hay fecha de
// vencimiento cargada): 0-30, 31-60, 61-90 y más de 90 días.
//   agrupar = cliente|proveedor (una fila por cuenta) | comprobante (detalle).
//   formato=xlsx descarga lo mismo en Excel. Datos de la sucursal elegida arriba.
// ---------------------------------------------------------------------------
const TRAMOS = [{ k: 't0', t: '0-30 días', max: 30 }, { k: 't1', t: '31-60 días', max: 60 }, { k: 't2', t: '61-90 días', max: 90 }, { k: 't3', t: 'Más de 90 días', max: Infinity }];
function diasDesde(fecha) {
  const a = inicioDia(fechaAR(new Date())).getTime(), b = inicioDia(fechaAR(fecha)).getTime();
  return Math.max(0, Math.round((a - b) / 86400e3));
}
function tramoDe(dias) { return TRAMOS.find(t => dias <= t.max).k; }
function formaFechaCorta(s) { if (!s) return ''; const [y, m, d] = s.split('-'); return d + '/' + m + '/' + y; }

// Junta comprobantes ({cuenta, cuentaId, fecha, comprobante, tipo, saldo, ...}) en filas por cuenta o por comprobante.
function armarSaldos(comps, agrupar, minDias) {
  comps.forEach(c => { c.dias = c.diasFijos != null ? c.diasFijos : diasDesde(c.fecha); c.tramo = tramoDe(c.dias); c.fechaS = c.diasFijos != null ? '' : fechaAR(c.fecha); });
  const lista = comps.filter(c => c.dias >= minDias && c.saldo > 0.005);
  const tot = { saldo: 0, comprobantes: lista.length, cuentas: new Set(), t0: 0, t1: 0, t2: 0, t3: 0 };
  lista.forEach(c => { tot.saldo += c.saldo; tot[c.tramo] += c.saldo; tot.cuentas.add(c.cuenta); });
  let filas;
  if (agrupar === 'comprobante') {
    filas = lista.sort((a, b) => b.dias - a.dias || b.saldo - a.saldo).map(c => ({
      fecha: c.fechaS, comprobante: c.comprobante, cuenta: c.cuenta, tipo: c.tipo || '', vendedor: c.vendedor || '', dias: c.dias, saldo: r2(c.saldo)
    }));
  } else {
    const por = new Map();
    lista.forEach(c => {
      const g = por.get(c.cuenta) || { nombre: c.cuenta, cuentaId: c.cuentaId ? String(c.cuentaId) : '', comprobantes: 0, saldo: 0, t0: 0, t1: 0, t2: 0, t3: 0, masAntiguo: 0, saldoCompras: 0, saldoGastos: 0 };
      g.comprobantes++; g.saldo += c.saldo; g[c.tramo] += c.saldo; g.masAntiguo = Math.max(g.masAntiguo, c.dias);
      if (c.tipo === 'Compra') g.saldoCompras += c.saldo; else if (c.tipo === 'Gasto') g.saldoGastos += c.saldo;
      por.set(c.cuenta, g);
    });
    filas = [...por.values()].sort((a, b) => b.saldo - a.saldo).map(g => ({
      nombre: g.nombre, cuentaId: g.cuentaId, comprobantes: g.comprobantes, saldo: r2(g.saldo), t0: r2(g.t0), t1: r2(g.t1), t2: r2(g.t2), t3: r2(g.t3),
      masAntiguo: g.masAntiguo, saldoCompras: r2(g.saldoCompras), saldoGastos: r2(g.saldoGastos), participacion: tot.saldo ? r2(g.saldo / tot.saldo * 100) : 0
    }));
  }
  return { agrupar, filas, totales: { saldo: r2(tot.saldo), comprobantes: tot.comprobantes, cuentas: tot.cuentas.size, t0: r2(tot.t0), t1: r2(tot.t1), t2: r2(tot.t2), t3: r2(tot.t3) } };
}
function minDiasQuery(req) {
  const n = Number(req.query.minDias || 0);
  if (!Number.isFinite(n) || n < 0) throw err(400, 'Los días mínimos tienen que ser un número positivo.');
  return n;
}
function agruparQuery(req) {
  const a = req.query.agrupar === 'comprobante' ? 'comprobante' : 'cuenta';
  if (req.query.agrupar && !['cliente', 'proveedor', 'cuenta', 'comprobante'].includes(req.query.agrupar)) throw err(400, 'Agrupación inválida.');
  return a;
}
function columnasSaldos(det, tituloCuenta, esProv) {
  const tr = TRAMOS.map(t => ({ clave: t.k, titulo: t.t + ' ($)', tipo: 'numero' }));
  return det
    ? [{ clave: 'fecha', titulo: 'Fecha' }, { clave: 'comprobante', titulo: 'Comprobante' }, { clave: 'cuenta', titulo: tituloCuenta }].concat(esProv ? [{ clave: 'tipo', titulo: 'Tipo' }] : [{ clave: 'vendedor', titulo: 'Vendedor' }], [{ clave: 'dias', titulo: 'Días de antigüedad', tipo: 'numero' }, { clave: 'saldo', titulo: 'Saldo ($)', tipo: 'numero' }])
    : [{ clave: 'nombre', titulo: tituloCuenta }, { clave: 'comprobantes', titulo: 'Comprobantes', tipo: 'numero' }].concat(esProv ? [{ clave: 'saldoCompras', titulo: 'Compras ($)', tipo: 'numero' }, { clave: 'saldoGastos', titulo: 'Gastos ($)', tipo: 'numero' }] : [], tr, [{ clave: 'masAntiguo', titulo: 'Más antiguo (días)', tipo: 'numero' }, { clave: 'saldo', titulo: 'Saldo total ($)', tipo: 'numero' }, { clave: 'participacion', titulo: '% del total', tipo: 'numero' }]);
}
function totalXlsx(d, det, esProv) {
  const T = d.totales;
  return det ? { fecha: 'TOTAL', saldo: T.saldo } : Object.assign({ nombre: 'TOTAL', comprobantes: T.comprobantes, t0: T.t0, t1: T.t1, t2: T.t2, t3: T.t3, saldo: T.saldo, participacion: 100 });
}

router.get('/deudores/opciones', authInforme('informe_deudores'), async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      if (await SC.usaSaldosClientes(db, filtroOrg(req))) {
        const sal = await SC.saldosClientes(db, filtroOrg(req));
        const vend = await db.collection('ventas').distinct('vendedor', Object.assign({ vendedor: { $nin: [null, ''] } }, filtroOrg(req)));
        return { vendedores: vend.sort((a, b) => a.localeCompare(b, 'es')), clientes: sal.map(c => ({ _id: String(c.clienteId), nombre: c.nombre })).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')) };
      }
      const base = Object.assign({ estado: { $ne: 'anulada' }, tipoComprobante: { $ne: 'nota_credito' }, saldoPendiente: { $gt: 0 } }, filtroOrg(req));
      const [vendedores, clientes] = await Promise.all([
        db.collection('ventas').distinct('vendedor', Object.assign({ vendedor: { $nin: [null, ''] } }, base)),
        db.collection('ventas').aggregate([{ $match: Object.assign({ clienteId: { $ne: null } }, base) }, { $group: { _id: '$clienteId', nombre: { $last: '$clienteNombre' } } }, { $sort: { nombre: 1 } }]).toArray()
      ]);
      return { vendedores: vendedores.sort((a, b) => a.localeCompare(b, 'es')), clientes: clientes.map(c => ({ _id: String(c._id), nombre: c.nombre || '(sin nombre)' })) };
    });
    res.json(out);
  } catch (e) { responder(res, e); }
});

async function armarDeudores(req) {
  const agrupar = agruparQuery(req), minDias = minDiasQuery(req);
  const clienteId = req.query.clienteId ? toObjectId(req.query.clienteId) : null;
  if (req.query.clienteId && !clienteId) throw err(400, 'clienteId inválido');
  const vendedor = String(req.query.vendedor || '').trim();
  return conReintento(async () => {
    const db = await getDb();
    if (await SC.usaSaldosClientes(db, filtroOrg(req))) {
      let sal = await SC.saldosClientes(db, filtroOrg(req));
      if (clienteId) sal = sal.filter(s => String(s.clienteId) === String(clienteId));
      const ids = sal.map(s => s.clienteId);
      const vs = ids.length ? await db.collection('ventas').find({ clienteId: { $in: ids }, estado: { $ne: 'anulada' }, tipoComprobante: { $nin: ['nota_credito', 'presupuesto', 'remito'] } })
        .project({ fecha: 1, numero: 1, tipoComprobante: 1, letra: 1, clienteId: 1, vendedor: 1, moneda: 1, cotizacionDolar: 1, total: 1 }).sort({ fecha: -1 }).limit(200000).toArray() : [];
      const porC = new Map(); vs.forEach(v => { const k = String(v.clienteId); if (!porC.has(k)) porC.set(k, []); porC.get(k).push(v); });
      let comps = [];
      sal.forEach(s => {
        const lista = (porC.get(String(s.clienteId)) || []).map(v => ({ fecha: v.fecha, comprobante: etiquetaComprobante(v), vendedor: v.vendedor || '', cap: Number(v.total || 0) * (v.moneda === 'USD' ? (Number(v.cotizacionDolar) || 1) : 1) }));
        const ult = (porC.get(String(s.clienteId)) || [])[0];
        comps = comps.concat(SC.repartir(s.saldo, lista, { cuenta: s.nombre, cuentaId: s.clienteId, vendedor: ult ? (ult.vendedor || '') : '' }).map(c => Object.assign(c, { cuenta: s.nombre, cuentaId: s.clienteId })));
      });
      if (vendedor) comps = comps.filter(c => c.vendedor === vendedor);
      return Object.assign(armarSaldos(comps, agrupar, minDias), { hoy: fechaAR(new Date()), truncado: false, base: 'cuenta_corriente' });
    }
    const match = Object.assign({ estado: { $ne: 'anulada' }, tipoComprobante: { $ne: 'nota_credito' }, saldoPendiente: { $gt: 0 } }, filtroOrg(req));
    if (clienteId) match.clienteId = clienteId;
    if (vendedor) match.vendedor = vendedor;
    const ventas = await db.collection('ventas').find(match).project({ fecha: 1, numero: 1, tipoComprobante: 1, letra: 1, clienteId: 1, clienteNombre: 1, vendedor: 1, moneda: 1, cotizacionDolar: 1, saldoPendiente: 1 }).limit(20000).toArray();
    const comps = ventas.map(v => ({
      cuenta: v.clienteNombre || '(sin cliente)', cuentaId: v.clienteId, fecha: v.fecha, comprobante: etiquetaComprobante(v), vendedor: v.vendedor || '',
      saldo: Number(v.saldoPendiente || 0) * (v.moneda === 'USD' ? (Number(v.cotizacionDolar) || 1) : 1)
    }));
    return Object.assign(armarSaldos(comps, agrupar, minDias), { hoy: fechaAR(new Date()), truncado: ventas.length >= 20000 });
  });
}
router.get('/deudores', authInforme('informe_deudores'), async (req, res) => {
  try {
    const d = await armarDeudores(req);
    if (req.query.formato !== 'xlsx') return res.json(d);
    const det = d.agrupar === 'comprobante';
    const filas = d.filas.map(f => det ? Object.assign({}, f, { fecha: formaFechaCorta(f.fecha) }) : f).concat([totalXlsx(d, det, false)]);
    exportarXlsx(res, 'deudores-' + (det ? 'comprobantes-' : 'clientes-') + d.hoy + '.xlsx', columnasSaldos(det, 'Cliente', false), filas);
  } catch (e) { responder(res, e); }
});

router.get('/proveedores/opciones', authInforme('informe_proveedores'), async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      if (await SC.usaSaldosProveedores(db, filtroOrg(req))) {
        const sal = await SC.saldosProveedores(db, filtroOrg(req));
        return { proveedores: sal.map(p => ({ _id: String(p.proveedorId), nombre: p.nombre })).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')) };
      }
      const base = Object.assign({ estado: { $ne: 'anulada' }, saldoPendiente: { $gt: 0 } }, filtroOrg(req));
      const grp = [{ $match: Object.assign({ proveedorId: { $ne: null } }, base) }, { $group: { _id: '$proveedorId', nombre: { $last: '$proveedorNombre' } } }];
      const [a, b] = await Promise.all([db.collection('compras').aggregate(grp).toArray(), db.collection('gastos').aggregate(grp).toArray()]);
      const m = new Map(); a.concat(b).forEach(p => m.set(String(p._id), p.nombre || '(sin nombre)'));
      return { proveedores: [...m.entries()].map(([_id, nombre]) => ({ _id, nombre })).sort((x, y) => x.nombre.localeCompare(y.nombre, 'es')) };
    });
    res.json(out);
  } catch (e) { responder(res, e); }
});

async function armarProveedores(req) {
  const agrupar = agruparQuery(req), minDias = minDiasQuery(req);
  const proveedorId = req.query.proveedorId ? toObjectId(req.query.proveedorId) : null;
  if (req.query.proveedorId && !proveedorId) throw err(400, 'proveedorId inválido');
  const tipo = ['compras', 'gastos'].includes(req.query.tipo) ? req.query.tipo : 'todos';
  return conReintento(async () => {
    const db = await getDb();
    if (await SC.usaSaldosProveedores(db, filtroOrg(req))) {
      let sal = await SC.saldosProveedores(db, filtroOrg(req));
      if (proveedorId) sal = sal.filter(s => String(s.proveedorId) === String(proveedorId));
      const ids = sal.map(s => s.proveedorId);
      const q = { proveedorId: { $in: ids }, estado: { $ne: 'anulada' }, tipoComprobante: { $not: /^nota_credito/ } };
      const proj = { fecha: 1, numero: 1, comprobanteNumero: 1, proveedorId: 1, moneda: 1, cotizacionDolar: 1, total: 1 };
      const [cs, gs] = ids.length ? await Promise.all([
        db.collection('compras').find(q).project(proj).sort({ fecha: -1 }).limit(100000).toArray(),
        db.collection('gastos').find(q).project(proj).sort({ fecha: -1 }).limit(100000).toArray()
      ]) : [[], []];
      const porP = new Map(); const add = (x, t) => { const k = String(x.proveedorId); if (!porP.has(k)) porP.set(k, []); porP.get(k).push({ fecha: x.fecha, tipo: t,
        comprobante: (t === 'Compra' ? 'Compra #' : 'Gasto #') + (x.numero != null ? x.numero : '') + (x.comprobanteNumero ? ' · ' + x.comprobanteNumero : ''),
        cap: Number(x.total || 0) * (x.moneda === 'USD' ? (Number(x.cotizacionDolar) || 1) : 1) }); };
      cs.forEach(x => add(x, 'Compra')); gs.forEach(x => add(x, 'Gasto'));
      let comps = [];
      sal.forEach(s => {
        const lista = (porP.get(String(s.proveedorId)) || []).filter(c => tipo === 'todos' || c.tipo === (tipo === 'compras' ? 'Compra' : 'Gasto')).sort((a, b) => new Date(b.fecha) - new Date(a.fecha));
        comps = comps.concat(SC.repartir(s.saldo, lista, { tipo: 'Compra' }).map(c => Object.assign(c, { cuenta: s.nombre, cuentaId: s.proveedorId })));
      });
      return Object.assign(armarSaldos(comps, agrupar, minDias), { hoy: fechaAR(new Date()), tipo, truncado: false, base: 'cuenta_corriente' });
    }
    const match = Object.assign({ estado: { $ne: 'anulada' }, saldoPendiente: { $gt: 0 } }, filtroOrg(req));
    if (proveedorId) match.proveedorId = proveedorId;
    const proj = { fecha: 1, numero: 1, comprobanteNumero: 1, proveedorId: 1, proveedorNombre: 1, moneda: 1, cotizacionDolar: 1, saldoPendiente: 1 };
    const [compras, gastos] = await Promise.all([
      tipo === 'gastos' ? [] : db.collection('compras').find(match).project(proj).limit(20000).toArray(),
      tipo === 'compras' ? [] : db.collection('gastos').find(match).project(proj).limit(20000).toArray()
    ]);
    const conv = (x, t) => ({
      cuenta: x.proveedorNombre || '(sin proveedor)', cuentaId: x.proveedorId, fecha: x.fecha, tipo: t,
      comprobante: (t === 'Compra' ? 'Compra #' : 'Gasto #') + (x.numero != null ? x.numero : '') + (x.comprobanteNumero ? ' · ' + x.comprobanteNumero : ''),
      saldo: Number(x.saldoPendiente || 0) * (x.moneda === 'USD' ? (Number(x.cotizacionDolar) || 1) : 1)
    });
    const comps = compras.map(c => conv(c, 'Compra')).concat(gastos.map(g => conv(g, 'Gasto')));
    return Object.assign(armarSaldos(comps, agrupar, minDias), { hoy: fechaAR(new Date()), tipo, truncado: compras.length >= 20000 || gastos.length >= 20000 });
  });
}
router.get('/proveedores', authInforme('informe_proveedores'), async (req, res) => {
  try {
    const d = await armarProveedores(req);
    if (req.query.formato !== 'xlsx') return res.json(d);
    const det = d.agrupar === 'comprobante';
    const T = d.totales;
    const filas = d.filas.map(f => det ? Object.assign({}, f, { fecha: formaFechaCorta(f.fecha) }) : f);
    filas.push(det ? { fecha: 'TOTAL', saldo: T.saldo } : { nombre: 'TOTAL', comprobantes: T.comprobantes, saldoCompras: r2(d.filas.reduce((a, f) => a + f.saldoCompras, 0)), saldoGastos: r2(d.filas.reduce((a, f) => a + f.saldoGastos, 0)), t0: T.t0, t1: T.t1, t2: T.t2, t3: T.t3, saldo: T.saldo, participacion: 100 });
    exportarXlsx(res, 'deuda-proveedores-' + (det ? 'comprobantes-' : 'proveedores-') + d.hoy + '.xlsx', columnasSaldos(det, 'Proveedor', true), filas);
  } catch (e) { responder(res, e); }
});

module.exports = router;
