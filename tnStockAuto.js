// ---------------------------------------------------------------------------
// Stock automático hacia Tiendanube (9/12/2026, pedido de Mato: "lo ideal es que se actualice de manera automática, y no tener que
// ir a modificar de manera manual. Usamos ambos depósitos, y debería modificarse tanto cuando hacemos alguna venta como cuando
// realizamos ajustes de stock o movimientos").
//
// Mismo criterio que la sincronización manual (tiendanubeVinculo.js → /stock/enviar): stock de la tienda = suma de TODOS los
// depósitos (Junín + Colomé) menos lo comprometido, redondeado para abajo. Mismo cruce de productos (skuTiendanube o SKU).
//
// Cómo funciona, sin tocar cada lugar del sistema que mueve stock (ventas, remitos, compras, producción, ajustes, movimientos…):
//   1. Mapa: se lee la tienda (al arrancar y cada 6 h) y se guarda en `tn_stock_sync` qué variante corresponde a cada producto
//      y cuánto stock se le mandó por última vez (`enviado`). La primera vez se toma lo que tiene la tienda.
//   2. Ciclo: se calcula el disponible de todos los productos vinculados (una sola consulta a stock_actual) y se mandan a
//      Tiendanube solo los que cambiaron respecto de `enviado`. Corre cada minuto y, si la base lo permite (MongoDB Atlas),
//      unos segundos después de cada cambio en stock_actual (change stream), así que en la práctica es casi inmediato.
//   3. Si Tiendanube falla, NO se frena ninguna operación del sistema: el producto queda pendiente y se reintenta en el próximo
//      ciclo (con espera creciente si sigue fallando).
// Las variantes con stock ilimitado en la tienda no se tocan (igual que en la manual).
// Se apaga/prende desde Tiendanube → Stock (config_general { clave: 'tnStockAuto', activo }). Por defecto está prendida.
// ---------------------------------------------------------------------------
const { MongoClient } = require('mongodb');
const compartido = require('./compartido');

const DB_NAME = 'calculadora_m2';
const COL = 'tn_stock_sync';
const CADA_CICLO = 60 * 1000;
const CADA_MAPA = 6 * 60 * 60 * 1000;
const MAX_POR_CICLO = 300; // ~3 min a 0,6 s por producto; lo que sobre sigue en el próximo ciclo
const PAUSA = 600; // Tiendanube admite ~2 pedidos por segundo
const ESPERA_CAMBIO = 4000; // después de un cambio en stock_actual se espera un poco para juntar varios

let client, conectando;
async function getDb() {
  if (!client) {
    if (!conectando) conectando = new MongoClient(process.env.MONGODB_URI).connect().then(c => { client = c; return c; }).catch(e => { conectando = null; throw e; });
    await conectando;
  }
  return client.db(DB_NAME);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const vinculo = () => require('./tiendanubeVinculo').helpers;

const estado = { corriendo: false, otraVez: false, ultimoCiclo: null, ultimoMapa: null, ultimoError: null, enviadosUltimo: 0, fallidosUltimo: 0, tiempoReal: false, temporizador: null, stream: null, pendienteCambio: null };

async function activo(db) {
  const d = await db.collection('config_general').findOne({ clave: 'tnStockAuto' });
  return !(d && d.activo === false);
}
async function setActivo(db, on, usuario) {
  await db.collection('config_general').updateOne({ clave: 'tnStockAuto' }, { $set: { activo: !!on, actualizadoEn: new Date(), actualizadoPor: usuario || null } }, { upsert: true });
  if (on) programarPronto(500);
}

// Lee la tienda y arma/actualiza el mapa producto ↔ variante.
async function mapear(db) {
  const { productosTienda, K } = vinculo();
  const filas = await productosTienda();
  const filtro = { activo: { $ne: false } };
  if (compartido.estado.activo && compartido.estado.matriz) filtro.orgId = compartido.estado.matriz;
  const prods = await db.collection('productos_catalogo').find(filtro).project({ sku: 1, skuTiendanube: 1 }).toArray();
  const porSku = new Map(), porTn = new Map();
  for (const p of prods) { if (p.sku) porSku.set(K(p.sku), p); if (p.skuTiendanube) porTn.set(K(p.skuTiendanube), p); }
  const ahora = new Date(); const ops = []; const vistos = new Set();
  for (const f of filas) {
    const k = K(f.sku); const p = k && (porTn.get(k) || porSku.get(k));
    if (!p) continue;
    const id = String(p._id); if (vistos.has(id)) continue; // un producto con dos variantes del mismo SKU: se toma la primera
    vistos.add(id);
    const ilimitado = f.stock == null;
    ops.push({ updateOne: { filter: { _id: id }, upsert: true,
      update: { $set: { productoId: p._id, sku: f.sku, productId: f.productId, variantId: f.variantId, ilimitado, tnStock: ilimitado ? null : f.stock, mapeadoEn: ahora },
        $setOnInsert: { enviado: ilimitado ? null : f.stock } } } });
  }
  for (let i = 0; i < ops.length; i += 500) await db.collection(COL).bulkWrite(ops.slice(i, i + 500), { ordered: false });
  await db.collection(COL).deleteMany({ _id: { $nin: [...vistos] } });
  estado.ultimoMapa = ahora;
  return vistos.size;
}

async function ciclo() {
  if (estado.corriendo) { estado.otraVez = true; return; }
  estado.corriendo = true;
  try {
    do {
      estado.otraVez = false;
      const antes = estado.ultimoError;
      await unaVuelta();
      if (estado.ultimoError === antes) estado.ultimoError = null;
    } while (estado.otraVez);
  } catch (e) {
    estado.ultimoError = { cuando: new Date(), mensaje: e.message };
  } finally { estado.corriendo = false; }
}

async function unaVuelta() {
  const db = await getDb();
  if (!(await activo(db))) return;
  if (!estado.ultimoMapa || Date.now() - estado.ultimoMapa.getTime() > CADA_MAPA) {
    try { await mapear(db); }
    catch (e) {
      estado.ultimoMapa = new Date(Date.now() - CADA_MAPA + 10 * 60 * 1000); // no leer la tienda entera cada minuto: reintenta en 10 min
      if (!(await db.collection(COL).estimatedDocumentCount())) throw e; // sin mapa previo no hay nada que hacer
      estado.ultimoError = { cuando: new Date(), mensaje: 'No se pudo leer la tienda: ' + e.message };
    }
  }
  const { stockDisponible, tiendaConfig, tnFetch } = vinculo();
  const filas = await db.collection(COL).find({ ilimitado: { $ne: true } }).toArray();
  if (!filas.length) { estado.ultimoCiclo = new Date(); return; }
  const disp = await stockDisponible(db, filas.map(f => f.productoId));
  const ahora = Date.now();
  const cambiar = filas.map(f => ({ f, cantidad: Math.floor(disp.get(String(f.productoId)) || 0) }))
    .filter(x => x.cantidad !== x.f.enviado && !(x.f.proximoIntento && x.f.proximoIntento.getTime() > ahora));
  let ok = 0, mal = 0, remapear = false;
  if (cambiar.length) {
    const store = await tiendaConfig();
    for (const { f, cantidad } of cambiar.slice(0, MAX_POR_CICLO)) {
      if (!(await activo(db))) break;
      try {
        const r = await tnFetch(store, '/products/' + Number(f.productId) + '/variants/' + Number(f.variantId), { method: 'PUT', body: JSON.stringify({ stock: cantidad, stock_management: true }) });
        if (r.ok) {
          ok++;
          await db.collection(COL).updateOne({ _id: f._id }, { $set: { enviado: cantidad, tnStock: cantidad, enviadoEn: new Date() }, $unset: { error: '', intentos: '', proximoIntento: '' } });
        } else {
          mal++; if (r.status === 404) remapear = true;
          await marcarFallo(db, f, 'Tiendanube respondió ' + r.status);
          if (r.status === 429) await sleep(5000);
        }
      } catch (e) { mal++; await marcarFallo(db, f, e.message); }
      await sleep(PAUSA);
    }
    if (cambiar.length > MAX_POR_CICLO) estado.otraVez = true;
  }
  if (remapear) estado.ultimoMapa = null;
  estado.enviadosUltimo = ok; estado.fallidosUltimo = mal; estado.ultimoCiclo = new Date();
  if (ok || mal) console.log(`[tn-stock] ${ok} actualizados en Tiendanube${mal ? ', ' + mal + ' con error (se reintentan)' : ''}`);
}

async function marcarFallo(db, f, mensaje) {
  const intentos = (f.intentos || 0) + 1;
  const espera = Math.min(60, Math.pow(2, intentos - 1)) * 60 * 1000; // 1, 2, 4… hasta 60 minutos
  await db.collection(COL).updateOne({ _id: f._id }, { $set: { error: mensaje, intentos, proximoIntento: new Date(Date.now() + espera), errorEn: new Date() } });
}

// Lo que mandó la sincronización manual también cuenta como enviado.
async function registrarEnvioManual(db, productoId, cantidad) {
  try { await db.collection(COL).updateOne({ _id: String(productoId) }, { $set: { enviado: cantidad, tnStock: cantidad, enviadoEn: new Date() }, $unset: { error: '', intentos: '', proximoIntento: '' } }); } catch (e) { /* no frena */ }
}

function programarPronto(ms) {
  if (estado.pendienteCambio) return;
  estado.pendienteCambio = setTimeout(() => { estado.pendienteCambio = null; ciclo(); }, ms);
  if (estado.pendienteCambio.unref) estado.pendienteCambio.unref();
}

// Aviso inmediato de cambios en stock_actual (solo si la base lo soporta; si no, alcanza con el ciclo de cada minuto).
async function escucharCambios() {
  try {
    const db = await getDb();
    const s = db.collection('stock_actual').watch([{ $match: { operationType: { $in: ['insert', 'update', 'replace', 'delete'] } } }]);
    estado.stream = s;
    s.on('change', () => { estado.tiempoReal = true; programarPronto(ESPERA_CAMBIO); });
    s.on('error', () => { estado.tiempoReal = false; try { s.close(); } catch (e) { /* nada */ } estado.stream = null; setTimeout(escucharCambios, 5 * 60 * 1000).unref(); });
    estado.tiempoReal = true;
  } catch (e) {
    estado.tiempoReal = false;
    setTimeout(escucharCambios, 15 * 60 * 1000).unref();
  }
}

function iniciar() {
  if (estado.temporizador || !process.env.MONGODB_URI || !process.env.TIENDA_REAL_STORE_ID || process.env.NODE_ENV === 'test') return;
  estado.temporizador = setInterval(ciclo, CADA_CICLO);
  estado.temporizador.unref();
  setTimeout(() => { escucharCambios(); ciclo(); }, 20 * 1000).unref(); // deja arrancar el servidor primero
}

async function resumen(db) {
  const col = db.collection(COL);
  const [vinculados, ilimitados, conError, errores] = await Promise.all([
    col.countDocuments({}), col.countDocuments({ ilimitado: true }), col.countDocuments({ error: { $exists: true } }),
    col.find({ error: { $exists: true } }).sort({ errorEn: -1 }).limit(10).project({ sku: 1, error: 1, intentos: 1, proximoIntento: 1 }).toArray()
  ]);
  const ultimos = await col.find({ enviadoEn: { $exists: true } }).sort({ enviadoEn: -1 }).limit(10).project({ sku: 1, enviado: 1, enviadoEn: 1 }).toArray();
  return { activo: await activo(db), funcionando: !!estado.temporizador, tiempoReal: estado.tiempoReal, corriendo: estado.corriendo, ultimoCiclo: estado.ultimoCiclo, ultimoMapa: estado.ultimoMapa,
    ultimoError: estado.ultimoError, vinculados, ilimitados, conError, errores, ultimos };
}

async function ahora() {
  estado.ultimoMapa = null; // vuelve a leer la tienda (por si se agregaron o vincularon productos)
  const db = await getDb();
  await db.collection(COL).updateMany({ proximoIntento: { $exists: true } }, { $unset: { proximoIntento: '' } });
  ciclo();
}

module.exports = { iniciar, ciclo, ahora, resumen, setActivo, registrarEnvioManual, mapear, estado, _unaVuelta: unaVuelta };
