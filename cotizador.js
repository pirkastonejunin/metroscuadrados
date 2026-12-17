// ---------------------------------------------------------------------------
// Cotizador de obra — módulo adicional para la app "Calculadora m2".
//
// Se monta como router Express dentro del server.js existente. Lee la MISMA
// base Mongo Atlas (db "calculadora_m2") y las mismas colecciones "stores" y
// "rendimientos" que ya usa la app (no las toca, solo lee), y agrega
// colecciones nuevas propias de este módulo:
//   - tipos_obra        : tipos de obra configurados (Piso flotante, Deck...)
//                         con el rubro real de Tiendanube para piso y zócalo
//   - tipo_obra_items   : catálogos por SKU propios de cada tipo de obra
//                         (categoria: 'puerta' | 'nivelacion' | 'manta' |
//                         'pegamento') — productos que no tienen rubro propio
//                         en Tiendanube, precargados una vez y reutilizados
//                         en cada cotización de ESE tipo de obra puntual
//   - formas_pago       : formas de pago con % de descuento o recargo
//   - tarifas_mano_obra : tarifa de mano de obra, propia de cada tipo de obra
//                         (store_id + tipoObraId) — cada tipo de obra cotiza
//                         su propia mano de obra, con un mínimo de m²
//                         cotizables (minimoM2Cotizable)
//   - cotizaciones      : historial de presupuestos armados
//
// Integración (ver INTEGRACION.md): en server.js
//   const cotizadorRouter = require('./cotizador');
//   app.use('/api/cotizador', cotizadorRouter);
// ---------------------------------------------------------------------------

const express = require('express');
const path = require('path');
const fs = require('fs');
const { MongoClient, ObjectId } = require('mongodb');
const PDFDocument = require('pdfkit');
const sharp = require('sharp');
const { authUsuario, requiereModulo } = require('./usuarios');

const router = express.Router();

// Este router es infraestructura multi-tenant: lo usan otras tiendas de
// Tiendanube, no solo Piedra Negra (cada request llega con su propio
// store_id en query o body). Por eso NO podemos exigir login para todas
// las tiendas — solo para la tienda real de Piedra Negra, que es la única
// que pasó a requerir que Visitas/Obras/Cotizador entren por Usuarios y
// roles. Para cualquier otra tienda (o si todavía no llegó store_id, cosa
// que ya validan las rutas más abajo) seguimos exactamente igual que antes:
// sin login.
const authCotizadorSiEsTiendaReal = (req, res, next) => {
  const storeId = req.query.store_id || (req.body && req.body.store_id);
  const storeReal = process.env.TIENDA_REAL_STORE_ID;
  // Se compara el número ya convertido igual que lo convierte getStoreById (parseInt): antes "1234x" o "01234" pasaban
  // la comparación de texto sin login y después parseInt los llevaba a la tienda real (auditoría 3/11/2026).
  const nro = parseInt(Array.isArray(storeId) ? storeId[0] : storeId, 10);
  if (storeId && storeReal && nro === parseInt(storeReal, 10)) {
    return authUsuario(req, res, (authErr) => {
      if (authErr) return next(authErr);
      requiereModulo('cotizador')(req, res, next);
    });
  }
  next();
};
if (!process.env.TIENDA_REAL_STORE_ID) console.error('[seguridad] Falta TIENDA_REAL_STORE_ID: el cotizador no pide login para ninguna tienda.');
router.use(authCotizadorSiEsTiendaReal);

// Logo de Piedra Negra (PNG con fondo transparente), para el encabezado del
// PDF y para el header de las páginas HTML (servido como estático en
// /assets/logo-piedra-negra.png). El PNG no se sube como archivo binario
// aparte: se guarda acá en base64 y se escribe a disco una sola vez al
// arrancar el servidor, si todavía no existe.
const LOGO_PNG_PATH = path.join(__dirname, 'public', 'assets', 'logo-piedra-negra.png');
const LOGO_PNG_BASE64 = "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";
try {
  if (!fs.existsSync(LOGO_PNG_PATH)) {
    fs.mkdirSync(path.dirname(LOGO_PNG_PATH), { recursive: true });
    fs.writeFileSync(LOGO_PNG_PATH, Buffer.from(LOGO_PNG_BASE64, 'base64'));
  }
} catch (e) {
  // Si falla (por ejemplo, filesystem de solo lectura), dibujarMarca() más
  // abajo cae al wordmark en texto como respaldo.
}

const API_BASE = 'https://api.tiendanube.com/v1';
// pegamentoPiedra y laca son categorías propias de tipos de obra "piedra"
// (revestimientos), separadas de "pegamento" (que es específico de zócalo
// en tipos de obra "piso") para no mezclar etiquetas/catálogos entre los
// dos flujos aunque ambos se guarden en la misma colección tipo_obra_items
// (ya vienen scopeados por tipoObraId, así que no hay choque de datos).
const CATEGORIAS_ITEM = ['puerta', 'nivelacion', 'manta', 'pegamento', 'pegamentoPiedra', 'laca', 'pegamentoPlacas', 'masilla',
  'tablaCielo', 'perimetralCielo', 'soleraCielo', 'montanteCielo', 'tarugoCielo', 'tornilloN8Cielo', 'tornilloT1Cielo', 'unionHCielo'];
const ETIQUETA_CATEGORIA = {
  puerta: 'Niveladores de puerta',
  nivelacion: 'Nivelantes de piso',
  manta: 'Manta',
  pegamento: 'Silicona/pegamento para zócalo',
  pegamentoPiedra: 'Pegamento para piedra',
  laca: 'Laca',
  pegamentoPlacas: 'Pegamento para placas',
  masilla: 'Masilla',
  tablaCielo: 'Tablas de cielorraso',
  perimetralCielo: 'Perimetral',
  soleraCielo: 'Solera',
  montanteCielo: 'Montante',
  tarugoCielo: 'Tarugos',
  tornilloN8Cielo: 'Tornillos N8',
  tornilloT1Cielo: 'Tornillos T1',
  unionHCielo: 'Unión H'
};

// Descripción corta y legible del alcance de la obra, en base a los datos
// cargados en el paso 2 (sin precios ni productos puntuales). La usan tanto
// la vista detallada como la vista "llave en mano" del PDF.
function descripcionObra(o) {
  o = o || {};
  const datos = [];
  if (o.m2Pisos) datos.push(o.m2Pisos + ' m2 de piso');
  if (o.mlZocalos) datos.push(o.mlZocalos + ' ml de zócalo');
  if (o.cantidadPuertas) datos.push(o.cantidadPuertas + ' puerta(s)');
  if (o.requiereNivelacion) datos.push('con nivelación');
  if (o.utilizaManta) datos.push('con manta');
  // Piedra y Placas: la obra se mide en superficies sueltas (largo x alto
  // cada una), no en un único m2Pisos, así que se suman acá para la
  // descripción corta. Ambas comparten la misma forma de "obra"
  // ({superficies, manoObra, ...}) — o.categoria (guardado desde el
  // frontend, ver leerObra()) es lo único que distingue cuál de las dos es.
  if (Array.isArray(o.superficies) && o.superficies.length) {
    const m2Total = o.superficies.reduce((s, x) => s + (o.categoria === 'placas' ? m2PlacasDeSuperficie(x) : (Number(x.largo) || 0) * (Number(x.alto) || 0)), 0);
    const etiqueta = o.categoria === 'placas' ? 'placas' : 'piedra';
    if (m2Total > 0) datos.push(round2(m2Total) + ' m2 de ' + etiqueta + ' (' + o.superficies.length + ' superficie' + (o.superficies.length === 1 ? '' : 's') + ')');
  }
  if (Array.isArray(o.ambientes) && o.ambientes.length) {
    const m2 = o.ambientes.reduce((acc, a) => acc + (Number(a.largo) || 0) * (Number(a.ancho) || 0), 0);
    if (m2 > 0) datos.push(round2(m2) + ' m2 de cielorraso (' + o.ambientes.length + ' ambiente' + (o.ambientes.length === 1 ? '' : 's') + ')' + (o.conEstructura ? ' con estructura' : ' sin estructura'));
  }
  if (o.manoObra) datos.push('con mano de obra');
  return datos.join(' · ');
}

// ---------- Mongo (misma base que server.js) ----------

let mongoClient;
let mongoConectando = null;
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
  return mongoClient.db('calculadora_m2');
}

async function conReintento(fn) {
  try {
    return await fn();
  } catch (err) { if (!require('./reintento').reintentable(err)) throw err;
    mongoClient = null; // fuerza reconexion, igual que en server.js
    return await fn();
  }
}

async function getStoresCollection() { return (await getDb()).collection('stores'); }
async function getRendimientosCollection() { return (await getDb()).collection('rendimientos'); }
async function getTarifasCollection() { return (await getDb()).collection('tarifas_mano_obra'); }
async function getCotizacionesCollection() { return (await getDb()).collection('cotizaciones'); }
async function getTiposObraCollection() { return (await getDb()).collection('tipos_obra'); }
async function getTipoObraItemsCollection() { return (await getDb()).collection('tipo_obra_items'); }
async function getFormasPagoCollection() { return (await getDb()).collection('formas_pago'); }

async function getStoreById(storeId) {
  return conReintento(async () => {
    const col = await getStoresCollection();
    return col.findOne({ _id: parseInt(storeId, 10) });
  });
}

async function getStoreFromQuery(req) {
  const storeId = req.query.store_id || (req.body && req.body.store_id);
  if (!storeId) {
    const err = new Error('Falta el parametro store_id.');
    err.status = 400;
    throw err;
  }
  const store = await getStoreById(storeId);
  if (!store) {
    const err = new Error('Esa tienda no esta instalada todavia.');
    err.status = 404;
    throw err;
  }
  return store;
}

async function getRendimientosDeTienda(storeId) {
  return conReintento(async () => {
    const col = await getRendimientosCollection();
    return col.find({ store_id: storeId }).toArray();
  });
}

// ---------- Tarifas de mano de obra ----------

const TARIFA_DEFAULT = {
  pisos_m2: 0,
  zocalos_ml: 0,
  puertas_unidad: 0,
  nivelacion_m2: 0,
  piedra_m2: 0,
  // Valor llave en mano por m2 de Piedra (materiales + mano de obra en un
  // solo numero, cargado aparte de piedra_m2): se usa en vez de sumar el
  // precio de cada material cuando la obra tiene "Incluir mano de obra"
  // tildado. Independiente de piedra_m2 (que queda sin uso para Piedra,
  // pero no se borra por si Mato vuelve a necesitarlo).
  piedra_m2_completo: 0,
  placas_m2: 0,
  cielorraso_m2: 0,
  cielorraso_estructura_m2: 0,
  // Placas genérico (sin productos): precio por m² total (llave en mano), cuántos m² cubre 1 envase de pegamento y cómo se llama el envase.
  placas_m2_completo: 0,
  pegamento_rinde_m2: 0,
  pegamento_envase: 'envase',
  minimoM2Cotizable: 0
};

// Las tarifas de mano de obra son propias de cada tipo de obra (cada obra
// tiene su propia cotización de mano de obra), por eso se buscan/guardan por
// store_id + tipoObraId en vez de una única tarifa por tienda.
// minimoM2Cotizable: aunque la obra tenga menos m2, la mano de obra ligada a
// m2 (piso y nivelación) se cobra como mínimo sobre esta cantidad.
async function getTarifas(storeId, tipoObraId) {
  return conReintento(async () => {
    const col = await getTarifasCollection();
    const doc = await col.findOne({ store_id: storeId, tipoObraId: String(tipoObraId) });
    return Object.assign({}, TARIFA_DEFAULT, doc || {});
  });
}

async function setTarifas(storeId, tipoObraId, tarifas) {
  const datos = {
    pisos_m2: Number(tarifas.pisos_m2) || 0,
    zocalos_ml: Number(tarifas.zocalos_ml) || 0,
    puertas_unidad: Number(tarifas.puertas_unidad) || 0,
    nivelacion_m2: Number(tarifas.nivelacion_m2) || 0,
    piedra_m2: Number(tarifas.piedra_m2) || 0,
    piedra_m2_completo: Number(tarifas.piedra_m2_completo) || 0,
    placas_m2: Number(tarifas.placas_m2) || 0,
    cielorraso_m2: Number(tarifas.cielorraso_m2) || 0,
    cielorraso_estructura_m2: Number(tarifas.cielorraso_estructura_m2) || 0,
    placas_m2_completo: Number(tarifas.placas_m2_completo) || 0,
    pegamento_rinde_m2: Number(tarifas.pegamento_rinde_m2) || 0,
    pegamento_envase: String(tarifas.pegamento_envase || '').trim().slice(0, 30) || 'envase',
    minimoM2Cotizable: Number(tarifas.minimoM2Cotizable) || 0
  };
  await conReintento(async () => {
    const col = await getTarifasCollection();
    await col.updateOne(
      { store_id: storeId, tipoObraId: String(tipoObraId) },
      { $set: Object.assign({ store_id: storeId, tipoObraId: String(tipoObraId) }, datos) },
      { upsert: true }
    );
  });
  return datos;
}

// ---------- Tiendanube: productos configurados (con rendimiento + precio) ----------

function apiHeaders(token) {
  return {
    Authorization: 'Bearer ' + token,
    'Content-Type': 'application/json',
    'User-Agent': process.env.USER_AGENT
  };
}

function nombreLocalizado(campo) {
  if (!campo) return '';
  return campo.es || Object.values(campo)[0] || '';
}

// El campo "brand" de Tiendanube es texto simple (no multi-idioma como
// "name"), pero por las dudas soporta también el formato localizado.
function marcaProducto(p) {
  if (!p.brand) return '';
  if (typeof p.brand === 'string') return p.brand.trim();
  return nombreLocalizado(p.brand);
}

// Si el producto tiene precio promocional activo en Tiendanube (oferta), ese
// es el que hay que cotizar — promotional_price viene vacío/nulo cuando no
// hay oferta vigente, y en ese caso se usa el precio de lista normal.
function precioVigente(variante) {
  if (!variante) return null;
  const promo = parseFloat(variante.promotional_price);
  if (!isNaN(promo) && promo > 0) return promo;
  const precio = parseFloat(variante.price);
  return isNaN(precio) ? null : precio;
}

async function fetchAllProducts(storeId, accessToken, campos) {
  let todos = [];
  let page = 1;
  while (true) {
    const response = await fetch(
      API_BASE + '/' + storeId + '/products?per_page=200&page=' + page +
        '&fields=' + (campos || 'id,name,variants,handle,categories,images,brand,visibility,published,canonical_url'),
      { headers: apiHeaders(accessToken) }
    );
    const pagina = await response.json();
    if (!Array.isArray(pagina) || pagina.length === 0) break;
    todos = todos.concat(pagina);
    if (pagina.length < 200) break;
    page++;
  }
  return todos;
}

// Devuelve solo los productos que Mato ya configuro con rendimiento (misma
// info que carga en el admin de la calculadora m2), sumando precio actual e
// imagen desde Tiendanube para poder armar el presupuesto.
async function productosConfigurados(store) {
  const [productos, rendimientos] = await Promise.all([
    fetchAllProducts(store.store_id, store.access_token),
    getRendimientosDeTienda(store.store_id)
  ]);

  const porProductId = {};
  rendimientos.forEach((r) => { porProductId[r.product_id] = r; });

  return productos
    .filter((p) => porProductId[p.id])
    .map((p) => {
      const cache = porProductId[p.id];
      const variante = p.variants && p.variants[0];
      // categorias: cada categoría de Tiendanube por separado (un producto
      // puede estar en varias a la vez, ej. "Accesorios" Y "Zocalos"). Se
      // guarda además de "categoria" (todas juntas, para mostrar) porque el
      // rubro configurado en un tipo de obra tiene que poder matchear con
      // CUALQUIERA de las categorías del producto, no con la combinación
      // exacta — si no, un producto que además de "Zocalos" está etiquetado
      // en "Accesorios" queda afuera del rubro "Zocalos" aunque sí pertenece.
      const categorias = (p.categories && p.categories.length)
        ? p.categories.map((c) => nombreLocalizado(c.name)).filter(Boolean)
        : [];
      return {
        id: p.id,
        nombre: nombreLocalizado(p.name),
        handle: nombreLocalizado(p.handle),
        categoria: categorias.join(' / '),
        categorias,
        marca: marcaProducto(p),
        // No se filtra acá: se manda el dato y el vendedor elige con un
        // tilde en la pantalla de elegir producto si quiere verlos o no
        // (por defecto quedan ocultos). "unlisted" (no aparece en la
        // grilla de la tienda pero es accesible por link directo) no
        // cuenta como oculto.
        oculto: p.visibility === 'hidden',
        tipo: cache.tipo,
        cobertura: parseFloat(cache.cobertura),
        envase: cache.envase || 'caja',
        precio: precioVigente(variante),
        imagen: p.images && p.images[0] ? p.images[0].src : null
      };
    })
    .filter((p) => p.cobertura > 0 && p.precio !== null);
}

// Busca UN producto puntual por SKU exacto en Tiendanube (para niveladores de
// puerta, nivelantes de piso, manta y silicona/pegamento, que no tienen rubro
// propio). No usa cache: el precio que trae siempre es el vigente.
async function productoPorSku(store, sku) {
  const response = await fetch(
    API_BASE + '/' + store.store_id + '/products?q=' + encodeURIComponent(sku) +
      '&fields=id,name,handle,variants,images&per_page=10',
    { headers: apiHeaders(store.access_token) }
  );
  const productos = await response.json();
  if (!Array.isArray(productos)) return null;

  for (const p of productos) {
    if (!p.variants) continue;
    for (const v of p.variants) {
      if (v.sku && String(v.sku).toLowerCase() === String(sku).toLowerCase()) {
        return {
          nombre: nombreLocalizado(p.name),
          precio: precioVigente(v),
          imagen: p.images && p.images[0] ? p.images[0].src : null,
          variant_id: v.id
        };
      }
    }
  }
  return null;
}

// Cielorraso: los artículos están en el catálogo del sistema (productos_catalogo), no en Tiendanube. Se busca por SKU exacto
// (sin distinguir mayúsculas) y el precio sale de la lista predeterminada (Consumidor Final) de la organización del producto.
const CATEGORIAS_CIELO = ['tablaCielo', 'perimetralCielo', 'soleraCielo', 'montanteCielo', 'tarugoCielo', 'tornilloN8Cielo', 'tornilloT1Cielo', 'unionHCielo'];
async function productoPorSkuSistema(sku) {
  const db = await getDb();
  const limpio = String(sku || '').trim();
  if (!limpio) return null;
  const rx = new RegExp('^' + limpio.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i');
  const col = db.collection('productos_catalogo');
  let p = await col.findOne({ sku: rx, activo: { $ne: false } });
  if (!p) {
    // Sin coincidencia exacta: se busca por parte del SKU o del nombre; si hay uno solo se usa, si hay varios se avisa cuáles son.
    const rxParte = new RegExp(limpio.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const cand = await col.find({ activo: { $ne: false }, $or: [{ sku: rxParte }, { nombre: rxParte }] }).project({ sku: 1, nombre: 1 }).limit(6).toArray();
    if (cand.length === 1) p = await col.findOne({ _id: cand[0]._id });
    else if (cand.length > 1) { const e = new Error('Hay varios productos que coinciden: ' + cand.slice(0, 5).map((c) => c.sku + ' (' + c.nombre + ')').join(' · ') + '. Escribí el SKU completo.'); e.status = 400; throw e; }
  }
  if (!p) return null;
  let precio = p.precio != null ? Number(p.precio) : null;
  try {
    const lista = await db.collection('productos_listas_precio').findOne({ predeterminada: true, orgId: p.orgId });
    if (lista) {
      const cotDoc = await db.collection('config_general').findOne({ orgId: p.orgId, clave: 'cotizacionDolar' });
      const r = require('./productos').precioResuelto(p, lista, cotDoc ? cotDoc.valor : null);
      if (r && r.precio != null) precio = Number(r.precio);
    }
  } catch (e) { /* si falla, queda el precio simple del producto */ }
  return { sku: p.sku || limpio, nombre: p.nombre || ('SKU ' + limpio), precio: (precio != null && !isNaN(precio)) ? precio : null, imagen: null };
}
const buscarArticulo = (store, categoria, sku) => (CATEGORIAS_CIELO.indexOf(categoria) >= 0 ? productoPorSkuSistema(sku) : productoPorSku(store, sku));

// Helper exportado para otros módulos (30/9/2026, pedido de Mato: en la
// ficha de Productos, si ese producto está publicado en Tiendanube, mostrar
// un link a su página pública y sus fotos). Busca por SKU exacto en la
// tienda real de Piedra Negra (TIENDA_REAL_STORE_ID) — si esa tienda no
// está configurada, no tiene token, o el SKU no se encuentra, devuelve
// `null` sin tirar error: el que llama simplemente no muestra esa sección.
async function buscarProductoTiendanubePorSku(sku) {
  const storeId = process.env.TIENDA_REAL_STORE_ID;
  if (!storeId || !sku) return null;
  try {
    const store = await getStoreById(storeId);
    if (!store || !store.access_token) return null;
    const response = await fetch(
      API_BASE + '/' + store.store_id + '/products?q=' + encodeURIComponent(sku) +
        '&fields=id,name,handle,variants,images,canonical_url&per_page=10',
      { headers: apiHeaders(store.access_token) }
    );
    if (!response.ok) return null;
    const productos = await response.json();
    if (!Array.isArray(productos)) return null;
    for (const p of productos) {
      if (!p.variants) continue;
      const coincide = p.variants.some(v => v.sku && String(v.sku).toLowerCase() === String(sku).toLowerCase());
      if (!coincide) continue;
      return {
        nombre: nombreLocalizado(p.name),
        url: p.canonical_url || ((store.domain && nombreLocalizado(p.handle)) ? `https://${store.domain}/productos/${nombreLocalizado(p.handle)}` : null),
        imagenes: (p.images || []).map(img => img.src).filter(Boolean),
        productId: p.id,
        variantId: (p.variants.find(v => v.sku && String(v.sku).toLowerCase() === String(sku).toLowerCase()) || {}).id,
        precio: parseFloat((p.variants.find(v => v.sku && String(v.sku).toLowerCase() === String(sku).toLowerCase()) || {}).price),
        promo: (() => { const v = p.variants.find(x => x.sku && String(x.sku).toLowerCase() === String(sku).toLowerCase()) || {}; return v.promotional_price != null && v.promotional_price !== '' ? parseFloat(v.promotional_price) : null; })()
      };
    }
    return null;
  } catch (e) {
    return null; // cualquier falla de red/API: simplemente "no encontrado"
  }
}

// Busca UN producto puntual por id (para piso/zócalo en /calcular, cuando el
// usuario ya eligió el producto en el paso 3). Antes /calcular volvía a traer
// TODO el catálogo de la tienda página por página (lo mismo que ya se hizo
// para pintar el paso 3) nada más que para sacar el precio de uno o dos
// productos — eso hacía que pasar de pantalla se sintiera lento, sobre todo
// en tiendas con muchos productos. Pedir el producto puntual por id es una
// sola llamada a Tiendanube en vez de N páginas.
async function productoPorId(store, productId, rendimientoInfo) {
  const response = await fetch(
    API_BASE + '/' + store.store_id + '/products/' + productId + '?fields=id,name,variants,images',
    { headers: apiHeaders(store.access_token) }
  );
  if (!response.ok) return null;
  const p = await response.json();
  if (!p || !p.id) return null;
  const variante = p.variants && p.variants[0];
  return {
    id: p.id,
    nombre: nombreLocalizado(p.name),
    tipo: rendimientoInfo.tipo,
    cobertura: parseFloat(rendimientoInfo.cobertura),
    envase: rendimientoInfo.envase || 'caja',
    precio: precioVigente(variante),
    imagen: p.images && p.images[0] ? p.images[0].src : null
  };
}

// ---------- Calculo de la cotizacion (funcion pura, sin red ni DB) ----------

// producto: { id, nombre, tipo, cobertura, envase, precio, categoria }
function calcularItem({ rubro, unidadObra, cantidadObra, producto, desperdicioPct }) {
  const pct = Number(desperdicioPct) || 0;
  const factor = 1 + pct / 100;
  const cantidadConDesperdicio = cantidadObra * factor;
  const necesarios = cantidadConDesperdicio / producto.cobertura;
  const paquetes = Math.ceil(necesarios - 1e-9); // tolerancia de redondeo
  const subtotal = round2(paquetes * producto.precio);
  return {
    rubro,
    productoId: producto.id,
    producto: producto.nombre,
    categoria: producto.categoria || '',
    imagen: producto.imagen || null,
    unidadObra,
    cantidadObra: round2(cantidadObra),
    desperdicioPct: pct,
    cantidadConDesperdicio: round2(cantidadConDesperdicio),
    rendimiento: producto.cobertura,
    envase: producto.envase,
    paquetesNecesarios: paquetes,
    precioUnitario: producto.precio,
    subtotal
  };
}

function categoriaTipoObra(c) { return (c === 'piedra' || c === 'placas' || c === 'cielorraso') ? c : 'piso'; }
function round2(n) { return Math.round((n + Number.EPSILON) * 100) / 100; }
// Placas de 0,60 x 0,60 m: cada lado de la pared se mide en módulos enteros de 0,60 (se redondea para arriba), así
// la superficie a cubrir es la que realmente se compra y el desperdicio queda incluido en el redondeo.
const MODULO_PLACA_M = 0.6;
function modulosPlaca(medida) { const n = Number(medida) || 0; return n > 0 ? Math.ceil(n / MODULO_PLACA_M - 1e-9) : 0; }
function m2PlacasDeSuperficie(x) { return modulosPlaca(x && x.largo) * modulosPlaca(x && x.alto) * MODULO_PLACA_M * MODULO_PLACA_M; }

// productos: { piso, zocalo, puerta, nivelacion, manta, pegamento, piedra, pegamentoPiedra, laca, placas, pegamentoPlacas, masilla } -> cada uno (si aplica)
// obra (piso): { m2Pisos, mlZocalos, cantidadPuertas, requiereNivelacion, utilizaManta, manoObra, desperdicioPctPiso }
// obra (piedra): { superficies: [{largo, alto}, ...], desperdicioPctPiedra, manoObra }
// obra (placas): { superficies: [{largo, alto}, ...], desperdicioPctPlacas, manoObra }
// tarifas: { pisos_m2, zocalos_ml, puertas_unidad, nivelacion_m2, piedra_m2, placas_m2, minimoM2Cotizable }
// formasPago: [{ nombre, tipo: 'descuento'|'recargo', porcentaje }]
// categoria: 'piso' (default, retrocompatible con tipos de obra viejos sin
// el campo) | 'piedra' | 'placas' — determina qué rama de cálculo correr.
// Se resuelve server-side a partir del tipo de obra (no se confía en lo que
// mande el front), ver router.post('/calcular').
function calcularCotizacion({ categoria, obra, productos, tarifas, formasPago }) {
  const t = Object.assign({}, TARIFA_DEFAULT, tarifas || {});
  const calcularItems = categoria === 'piedra' ? calcularItemsPiedra
    : categoria === 'placas' ? calcularItemsPlacas
    : categoria === 'cielorraso' ? calcularItemsCielo
    : calcularItemsPiso;
  const { items, faltantes, totalProductos: tp, totalManoObra: tm, avisos, detalle } = calcularItems({ obra, productos, tarifas: t });

  const totalProductos = round2(tp);
  const totalManoObra = round2(tm);
  const total = round2(totalProductos + totalManoObra);

  const formasPagoCalculadas = (formasPago || []).map((fp) => {
    const pct = Number(fp.porcentaje) || 0;
    const factor = fp.tipo === 'recargo' ? (1 + pct / 100) : (1 - pct / 100);
    return {
      nombre: fp.nombre,
      tipo: fp.tipo,
      porcentaje: pct,
      total: round2(total * factor)
    };
  });

  // llaveEnMano: Piedra con mano de obra tildada cotiza con un único valor
  // por m2 (ver calcularItemsPiedra) en vez de precio por artículo — el
  // front usa este flag para no mostrar columnas de precio por ítem.
  const llaveEnMano = categoria === 'piedra' && !!(obra && obra.manoObra);
  const soloCantidades = categoria === 'placas' && !!(obra && obra.generico);

  return { items, faltantes, totalProductos, totalManoObra, total, formasPago: formasPagoCalculadas, llaveEnMano, soloCantidades, avisos: avisos || [], detalle: detalle || [] };
}

// ---- Piso (lógica original, sin cambios de comportamiento) ----
function calcularItemsPiso({ obra, productos, tarifas: t }) {
  const items = [];
  const faltantes = [];
  let totalProductos = 0;
  let totalManoObra = 0;

  const m2Pisos = Number(obra.m2Pisos) || 0;
  const mlZocalos = Number(obra.mlZocalos) || 0;
  const cantidadPuertas = Number(obra.cantidadPuertas) || 0;
  const requiereNivelacion = !!obra.requiereNivelacion;
  const utilizaManta = !!obra.utilizaManta;
  const manoObra = !!obra.manoObra;
  const desperdicioPctPiso = Number(obra.desperdicioPctPiso) || 0;

  // La mano de obra ligada a m2 (piso y nivelación) se cobra como mínimo
  // sobre minimoM2Cotizable, aunque la obra real tenga menos metros.
  const minimoM2 = obra.aplicarMinimo === false ? 0 : (Number(t.minimoM2Cotizable) || 0); // tilde "Aplicar mínimo cotizable" (por defecto sí)
  const m2CotizableManoObra = m2Pisos > 0 ? Math.max(m2Pisos, minimoM2) : 0;

  if (m2Pisos > 0) {
    if (!productos.piso) faltantes.push('piso');
    else {
      const it = calcularItem({
        rubro: 'Piso', unidadObra: 'm2', cantidadObra: m2Pisos,
        producto: productos.piso, desperdicioPct: desperdicioPctPiso
      });
      items.push(it);
      totalProductos += it.subtotal;
      if (manoObra) totalManoObra += round2(m2CotizableManoObra * t.pisos_m2);
    }
  }

  if (mlZocalos > 0) {
    if (!productos.zocalo) faltantes.push('zocalo');
    else {
      const it = calcularItem({ rubro: 'Zócalo', unidadObra: 'ml', cantidadObra: mlZocalos, producto: productos.zocalo });
      items.push(it);
      totalProductos += it.subtotal;
      if (manoObra) totalManoObra += round2(mlZocalos * t.zocalos_ml);
    }

    // Silicona/pegamento para pegar el zócalo: catálogo por SKU propio del
    // tipo de obra (como niveladores de puerta), sin check aparte porque se
    // necesita siempre que se cotiza zócalo. Sin tarifa propia de mano de
    // obra: su colocación va incluida en la tarifa de zócalo (zocalos_ml).
    if (!productos.pegamento) faltantes.push('pegamento');
    else {
      const it = calcularItem({ rubro: 'Silicona/pegamento', unidadObra: 'ml', cantidadObra: mlZocalos, producto: productos.pegamento });
      items.push(it);
      totalProductos += it.subtotal;
    }
  }

  if (cantidadPuertas > 0) {
    if (!productos.puerta) faltantes.push('puerta');
    else {
      const it = calcularItem({ rubro: 'Nivelador de puerta', unidadObra: 'unidad', cantidadObra: cantidadPuertas, producto: productos.puerta });
      items.push(it);
      totalProductos += it.subtotal;
      if (manoObra) totalManoObra += round2(cantidadPuertas * t.puertas_unidad);
    }
  }

  if (requiereNivelacion) {
    if (!productos.nivelacion) faltantes.push('nivelacion');
    else if (m2Pisos > 0) {
      const it = calcularItem({ rubro: 'Nivelación de piso', unidadObra: 'm2', cantidadObra: m2Pisos, producto: productos.nivelacion });
      items.push(it);
      totalProductos += it.subtotal;
      if (manoObra) totalManoObra += round2(m2CotizableManoObra * t.nivelacion_m2);
    }
  }

  if (utilizaManta) {
    if (!productos.manta) faltantes.push('manta');
    else if (m2Pisos > 0) {
      const it = calcularItem({ rubro: 'Manta', unidadObra: 'm2', cantidadObra: m2Pisos, producto: productos.manta });
      items.push(it);
      totalProductos += it.subtotal;
      // Sin tarifa propia: la mano de obra de colocar la manta va incluida
      // en la tarifa de piso (pisos_m2).
    }
  }

  return { items, faltantes, totalProductos, totalManoObra };
}

// ---- Piedra: superficies sueltas (largo x alto cada una) en vez de un
// único m2Pisos, más pegamento y laca (ambos de catálogo, como el pegamento
// de zócalo en piso: se necesitan siempre que hay piedra, sin check aparte).
// Con mano de obra tildada, Mato cotiza "llave en mano": un único valor por
// m2 (tarifas.piedra_m2) que ya cubre TODOS los materiales (piedra,
// pegamento, laca) más la colocación, sin discriminar precio por artículo
// — por eso cuando manoObra está tildado se apagan precioUnitario/subtotal
// de cada item (quedan en 0, items.push sigue mostrando la cantidad que
// hace falta de cada material) y el total sale todo de totalManoObra. Sin
// mano de obra tildada sigue itemizado (solo materiales, cada uno con su
// precio), como antes. ----
function calcularItemsPiedra({ obra, productos, tarifas: t }) {
  const items = [];
  const faltantes = [];
  let totalProductos = 0;
  let totalManoObra = 0;

  const manoObra = !!obra.manoObra;
  const desperdicioPctPiedra = Number(obra.desperdicioPctPiedra) || 0;
  const superficies = Array.isArray(obra.superficies) ? obra.superficies : [];
  const m2Piedra = superficies.reduce((s, x) => {
    const largo = Number(x && x.largo) || 0;
    const alto = Number(x && x.alto) || 0;
    return s + (largo > 0 && alto > 0 ? largo * alto : 0);
  }, 0);

  // El valor llave en mano se cobra sobre los m2 CON desperdicio (igual que
  // la cantidad de material: si cotiza 10m2 con 10% de desperdicio, cobra
  // sobre 11m2), no sobre los m2 "limpios" de la obra.
  const factorDesperdicioPiedra = 1 + desperdicioPctPiedra / 100;
  const m2PiedraConDesperdicio = m2Piedra * factorDesperdicioPiedra;
  const minimoM2 = obra.aplicarMinimo === false ? 0 : (Number(t.minimoM2Cotizable) || 0); // tilde "Aplicar mínimo cotizable" (por defecto sí)
  const m2CotizableManoObra = m2Piedra > 0 ? Math.max(m2PiedraConDesperdicio, minimoM2) : 0;

  if (m2Piedra > 0) {
    if (!productos.piedra) faltantes.push('piedra');
    else {
      const it = calcularItem({
        rubro: 'Piedra', unidadObra: 'm2', cantidadObra: m2Piedra,
        producto: productos.piedra, desperdicioPct: desperdicioPctPiedra
      });
      if (manoObra) { it.precioUnitario = 0; it.subtotal = 0; }
      items.push(it);
      if (!manoObra) totalProductos += it.subtotal;
    }

    if (!productos.pegamentoPiedra) faltantes.push('pegamentoPiedra');
    else {
      const it = calcularItem({ rubro: 'Pegamento para piedra', unidadObra: 'm2', cantidadObra: m2Piedra, producto: productos.pegamentoPiedra });
      if (manoObra) { it.precioUnitario = 0; it.subtotal = 0; }
      items.push(it);
      if (!manoObra) totalProductos += it.subtotal;
    }

    if (!productos.laca) faltantes.push('laca');
    else {
      const it = calcularItem({ rubro: 'Laca', unidadObra: 'm2', cantidadObra: m2Piedra, producto: productos.laca });
      if (manoObra) { it.precioUnitario = 0; it.subtotal = 0; }
      items.push(it);
      if (!manoObra) totalProductos += it.subtotal;
    }

    // Precio por m² total cargado a mano en la cotización; si no, el de la configuración.
    const precioM2Piedra = Number(obra.precioM2) > 0 ? Number(obra.precioM2) : (Number(t.piedra_m2_completo) || 0);
    if (manoObra) totalManoObra += round2(m2CotizableManoObra * precioM2Piedra);
  }

  return { items, faltantes, totalProductos, totalManoObra };
}

// ---- Placas: igual que Piedra (superficies sueltas largo x alto, pegamento
// de catálogo) pero con masilla en vez de laca — Mato no quiere hidrolaca
// acá, usa masilla para las juntas entre placas. Misma estructura de
// cálculo, tarifa propia (placas_m2). ----
function calcularItemsPlacas({ obra, productos, tarifas: t }) {
  const items = [];
  const faltantes = [];
  let totalProductos = 0;
  let totalManoObra = 0;

  const manoObra = !!obra.manoObra;
  const desperdicioPctPlacas = Number(obra.desperdicioPctPlacas) || 0;
  const superficies = Array.isArray(obra.superficies) ? obra.superficies : [];
  // Cada superficie se mide en módulos de 0,60 m (la placa es de 0,60 x 0,60): m² = módulos de largo x módulos de alto x 0,36.
  const m2Placas = Math.round(superficies.reduce((s, x) => s + m2PlacasDeSuperficie(x), 0) * 10000) / 10000 || 0;

  const minimoM2 = obra.aplicarMinimo === false ? 0 : (Number(t.minimoM2Cotizable) || 0); // tilde "Aplicar mínimo cotizable" (por defecto sí)
  const m2CotizableManoObra = m2Placas > 0 ? Math.max(m2Placas, minimoM2) : 0;

  // Cotizador genérico de placas (sin productos del catálogo): un precio por m² total (llave en mano, el de la cotización o el
  // de la configuración), y se informa cuántas placas de 0,60 x 0,60 (por módulos) y cuánto pegamento hacen falta.
  if (obra.generico) {
    const avisos = [];
    if (m2Placas > 0) {
      const cantPlacas = Math.round(m2Placas / (MODULO_PLACA_M * MODULO_PLACA_M));
      const pct = Number(obra.desperdicioPctPlacas) || 0;
      const conExtra = pct > 0 ? Math.ceil(cantPlacas * (1 + pct / 100) - 1e-9) : cantPlacas;
      items.push({
        rubro: 'Placas', productoId: null, producto: 'Placas de 0,60 x 0,60 m', categoria: '', imagen: null,
        unidadObra: 'm2', cantidadObra: round2(m2Placas), desperdicioPct: pct, cantidadConDesperdicio: round2(conExtra * MODULO_PLACA_M * MODULO_PLACA_M),
        rendimiento: MODULO_PLACA_M * MODULO_PLACA_M, envase: 'placa', paquetesNecesarios: conExtra, precioUnitario: 0, subtotal: 0
      });
      const rinde = Number(t.pegamento_rinde_m2) || 0;
      if (rinde > 0) {
        const envases = Math.ceil(m2Placas / rinde - 1e-9);
        items.push({
          rubro: 'Pegamento para placas', productoId: null, producto: 'Pegamento para placas', categoria: '', imagen: null,
          unidadObra: 'm2', cantidadObra: round2(m2Placas), desperdicioPct: 0, cantidadConDesperdicio: round2(m2Placas),
          rendimiento: rinde, envase: t.pegamento_envase || 'envase', paquetesNecesarios: envases, precioUnitario: 0, subtotal: 0
        });
      } else {
        avisos.push('No está cargado cuántos m² cubre un envase de pegamento (Configuración → tipo de obra → Mano de obra y precio), por eso no se calcula el pegamento.');
      }
      const precioM2 = Number(obra.precioM2) > 0 ? Number(obra.precioM2) : (Number(t.placas_m2_completo) || 0);
      if (precioM2 > 0) totalManoObra += round2(m2CotizableManoObra * precioM2); // va en este total (el que se guarda con la cotización)
      else avisos.push('Falta el precio por m²: cargalo en la cotización o en la configuración del tipo de obra.');
    }
    return { items, faltantes, totalProductos, totalManoObra, avisos };
  }

  if (m2Placas > 0) {
    if (!productos.placas) faltantes.push('placas');
    else {
      const it = calcularItem({
        rubro: 'Placas', unidadObra: 'm2', cantidadObra: m2Placas,
        producto: productos.placas, desperdicioPct: desperdicioPctPlacas
      });
      items.push(it);
      totalProductos += it.subtotal;
      if (manoObra) totalManoObra += round2(m2CotizableManoObra * t.placas_m2);
    }

    if (!productos.pegamentoPlacas) faltantes.push('pegamentoPlacas');
    else {
      const it = calcularItem({ rubro: 'Pegamento para placas', unidadObra: 'm2', cantidadObra: m2Placas, producto: productos.pegamentoPlacas });
      items.push(it);
      totalProductos += it.subtotal;
    }

    if (!productos.masilla) faltantes.push('masilla');
    else {
      const it = calcularItem({ rubro: 'Masilla', unidadObra: 'm2', cantidadObra: m2Placas, producto: productos.masilla });
      items.push(it);
      totalProductos += it.subtotal;
    }
  }

  return { items, faltantes, totalProductos, totalManoObra };
}

// ---- Cielorraso: tablas (lado por lado, en el sentido que se elija) + perimetral + estructura opcional ----
// obra: { ambientes: [{ largo, ancho, sentido: 'largo'|'ancho' }], conEstructura, desperdicioPctCielo, manoObra }
//   sentido = a qué lado del ambiente van PARALELAS las tablas.
// productos: tablaCielo (ARRAY de items con largo/ancho), perimetralCielo, soleraCielo, montanteCielo, tarugoCielo,
//   tornilloN8Cielo, tornilloT1Cielo (cada uno con "cobertura": ml por pieza en perfiles/perimetral, unidades por envase en tornillería).
// Reglas de Mato: tablas de 4/5/6 m que se pueden cortar al medio (2/2,5/3 m); perimetral de 3 m alrededor; soleras en los dos
// laterales paralelos a las tablas y montantes perpendiculares cada 0,60 m (ambos de 2,6 m); soleras y perimetral fijados a la
// pared cada 0,40 m con tarugo + tornillo N8; T1: 2 por extremo de montante, 4 por empalme y 2 por cada cruce tabla-montante.
const SEPARACION_CIELO_M = 0.4; // fijaciones a la pared (tarugo + N8)
const SEPARACION_MONTANTES_M = 0.6;
const GRILLA_CIELO = 20; // 1 unidad = 5 cm

// ---- Corte de tablas ----
// Cada fila de tablas (de largo L, el lado paralelo al que van) se arma con una o varias piezas, cortadas de tablas enteras de 4/5/6 m (las que haya).
// Una tabla se puede cortar en varias piezas (ej. de 6 m salen 3 de 2 m; de 4 m salen 2 de 2 m; con L = 3,5 m se usa la de 4 m y sobran 0,5 m).
// Si L es mayor que la tabla más larga, la fila se arma con 2 o más piezas unidas con unión H. Las sobras se reaprovechan entre filas.
const UCIELO = 20; // 1 unidad = 5 cm
const PIEZA_MIN_U = 10; // pieza mínima: 50 cm
const uCielo = (m) => Math.round(m * UCIELO);
const mCielo = (u) => u / UCIELO;

// Cómo repartir el largo L (en unidades) en piezas: 1 pieza si entra en la tabla más larga; si no, n piezas (n mínimo) con distintos largos candidatos.
function descomposicionesCielo(Lu, smaxU, stocksU, libres) {
  const n = Math.ceil(Lu / smaxU - 1e-9);
  if (n <= 1) return [[Lu]];
  // Por defecto las uniones H van repartidas en partes iguales (con 2 piezas, en el medio). Con "libres" se prueban otros largos para desperdiciar menos.
  if (!libres) { const x = Math.ceil(Lu / n); return [new Array(n - 1).fill(x).concat([Lu - (n - 1) * x])]; }
  const cand = new Set([Math.ceil(Lu / n)]);
  stocksU.forEach((S) => { for (let m = 1; m <= 4; m++) cand.add(Math.floor(S / m)); });
  const out = []; const vistos = new Set();
  cand.forEach((x) => {
    if (x <= 0 || x > smaxU) return;
    const r = Lu - (n - 1) * x;
    if (r < PIEZA_MIN_U || x < PIEZA_MIN_U || r > smaxU) return; // no se arman piezas de menos de 50 cm
    const arr = new Array(n - 1).fill(x).concat([r]);
    const k = arr.slice().sort((a, b) => a - b).join(',');
    if (!vistos.has(k)) { vistos.add(k); out.push(arr); }
  });
  if (!out.length) { const x = Math.ceil(Lu / n); out.push(new Array(n - 1).fill(x).concat([Lu - (n - 1) * x])); }
  return out;
}

// Empaqueta piezas {largoU: cantidad} en tablas enteras (stocksU): en cada tabla nueva se prueba cada largo y se llena con el mejor subconjunto de
// piezas pendientes (menor sobrante). Devuelve { comprado (unidades), barras: {S: cantidad}, patrones: [{ S, piezas: [u...], cantidad }] }.
function empaquetarConStocks(conteo, stocksU) {
  const resto = {}; Object.keys(conteo).forEach((k) => { if (conteo[k] > 0) resto[k] = conteo[k]; });
  const barras = {}; const patrones = {}; let comprado = 0;
  const pendientes = () => Object.keys(resto).filter((k) => resto[k] > 0).map(Number).sort((a, b) => b - a);
  let guarda = 0;
  while (pendientes().length && guarda++ < 5000) {
    const ls = pendientes();
    let mejor = null;
    stocksU.forEach((S) => {
      const items = [];
      ls.forEach((l) => { if (l > S) return; const n = Math.min(resto[l], Math.floor(S / l)); for (let i = 0; i < n; i++) items.push(l); });
      if (!items.length) return;
      const via = new Array(S + 1).fill(-1); const alcanzable = new Array(S + 1).fill(false); alcanzable[0] = true;
      items.forEach((l, i) => { for (let s = S; s >= l; s--) if (!alcanzable[s] && alcanzable[s - l]) { alcanzable[s] = true; via[s] = i; } });
      let usado = S; while (usado > 0 && !alcanzable[usado]) usado--;
      const sobra = S - usado;
      if (!mejor || sobra < mejor.sobra || (sobra === mejor.sobra && usado > mejor.usado) || (sobra === mejor.sobra && usado === mejor.usado && S < mejor.S)) {
        const piezas = []; let s = usado; while (s > 0) { const l = items[via[s]]; piezas.push(l); s -= l; }
        mejor = { S, usado, sobra, piezas };
      }
    });
    if (!mejor) break;
    mejor.piezas.forEach((l) => { resto[l] -= 1; });
    barras[mejor.S] = (barras[mejor.S] || 0) + 1; comprado += mejor.S;
    const key = mejor.S + ':' + mejor.piezas.slice().sort((a, b) => b - a).join(',');
    if (!patrones[key]) patrones[key] = { S: mejor.S, piezas: mejor.piezas.slice().sort((a, b) => b - a), cantidad: 0 };
    patrones[key].cantidad += 1;
  }
  if (pendientes().length) return null; // hay una pieza más larga que cualquier tabla disponible
  return { comprado, barras, patrones: Object.keys(patrones).map((k) => patrones[k]) };
}

// Prueba también cada subconjunto de los largos disponibles y se queda con el que menos tabla compra (a igualdad, menos tablas):
// el armado "tabla por tabla" no siempre es el mejor (ej.: 10 piezas de 2 m salen mejor de 5 tablas de 4 m que de 3 de 6 m + 1 de 4 m).
function empaquetarCielo(conteo, stocksU) {
  const unicos = Array.from(new Set(stocksU)).sort((a, b) => a - b);
  let mejor = null;
  for (let mask = 1; mask < (1 << unicos.length); mask++) {
    const sub = unicos.filter((_, i) => mask & (1 << i));
    const r = empaquetarConStocks(conteo, sub);
    if (!r) continue;
    const n = Object.keys(r.barras).reduce((acc, k) => acc + r.barras[k], 0);
    if (!mejor || r.comprado < mejor.comprado || (r.comprado === mejor.comprado && n < mejor.n)) mejor = Object.assign(r, { n });
  }
  return mejor;
}

function sumarConteo(a, b) { Object.keys(b).forEach((k) => { a[k] = (a[k] || 0) + b[k]; }); return a; }

// Una orientación de un ambiente: Lt = lado paralelo a las tablas, Wt = lado en el que se van sucediendo las filas.
function calcularAmbienteCielo(Lt, Wt, anchoTabla, largosStock, conEstructura, largoPerfil, unionesLibres) {
  const filas = Math.ceil(Wt / anchoTabla - 1e-9);
  const stocksU = largosStock.map(uCielo).sort((a, b) => a - b);
  const smaxU = stocksU[stocksU.length - 1];
  const Lu = uCielo(Lt);
  let mejor = null;
  descomposicionesCielo(Lu, smaxU, stocksU, unionesLibres).forEach((piezasFila) => {
    const conteo = {}; piezasFila.forEach((l) => { conteo[l] = (conteo[l] || 0) + filas; });
    const emp = empaquetarCielo(conteo, stocksU);
    if (!emp) return;
    const nBarras = Object.keys(emp.barras).reduce((acc, k) => acc + emp.barras[k], 0);
    if (!mejor || emp.comprado < mejor.emp.comprado || (emp.comprado === mejor.emp.comprado && nBarras < mejor.nBarras)) mejor = { piezasFila, conteo, emp, nBarras };
  });
  if (!mejor) return null;
  const montantes = Math.ceil(Lt / SEPARACION_MONTANTES_M - 1e-9) + 1;
  const piezasPorMontante = Math.max(1, Math.ceil(Wt / largoPerfil - 1e-9));
  const juntasPorFila = mejor.piezasFila.length - 1;
  const r = {
    Lt, Wt, filas, piezasFila: mejor.piezasFila.map(mCielo), conteo: mejor.conteo, juntasPorFila,
    compradoM: mCielo(mejor.emp.comprado),
    m2Tablas: round2(mCielo(mejor.emp.comprado) * anchoTabla),
    perimetroMl: 2 * (Lt + Wt),
    montantes, piezasPorMontante,
    // La solera corre por todo el perímetro, pegada al perimetral: una sola fijación (tarugo + N8) cada 0,40 m para las dos.
    solerasMl: 2 * (Lt + Wt),
    unionHMl: juntasPorFila * Wt,
    montantesMl: montantes * Wt,
    empalmes: montantes * (piezasPorMontante - 1),
    fijacionesPerimetral: Math.ceil(2 * (Lt + Wt) / SEPARACION_CIELO_M - 1e-9)
  };
  r.t1Montantes = 4 * montantes + 4 * r.empalmes;
  r.t1Tablas = 2 * filas * montantes;
  return r;
}

const fmCielo = (n) => String(round2(n)).replace('.', ',');
function ambienteTxtCielo(i, a, r) {
  const piezas = r.piezasFila.length === 1 ? 'una pieza de ' + fmCielo(r.piezasFila[0]) + ' m' : r.piezasFila.length + ' piezas (' + r.piezasFila.map((p) => fmCielo(p) + ' m').join(' + ') + ', unidas con unión H)';
  return 'Ambiente ' + (i + 1) + ' (' + fmCielo(a.largo) + ' x ' + fmCielo(a.ancho) + ' m): tablas paralelas al lado de ' + fmCielo(r.Lt) + ' m → ' + r.filas + ' filas, cada una con ' + piezas +
    (r.montantes ? ' · ' + r.montantes + ' montantes de ' + fmCielo(r.Wt) + ' m' : '');
}
function patronesTxtCielo(patrones) {
  return patrones.slice().sort((a, b) => a.S - b.S || b.cantidad - a.cantidad).map((p) => {
    const cortes = p.piezas.map(mCielo);
    const agrup = {}; cortes.forEach((c) => { agrup[c] = (agrup[c] || 0) + 1; });
    const txt = Object.keys(agrup).map(Number).sort((x, y) => y - x).map((c) => (agrup[c] > 1 ? agrup[c] + ' de ' : '1 de ') + fmCielo(c) + ' m').join(' + ');
    const sobra = mCielo(p.S) - cortes.reduce((acc, c) => acc + c, 0);
    return p.cantidad + ' tabla' + (p.cantidad === 1 ? '' : 's') + ' de ' + fmCielo(mCielo(p.S)) + ' m → ' + txt + (sobra > 0.001 ? ' (sobran ' + fmCielo(sobra) + ' m)' : '');
  });
}

// Recomendación de qué tablas usar para desperdiciar menos: prueba todas las combinaciones de largos disponibles (mismo ancho) con el sentido elegido
// en cada ambiente. tablas: [{ id, largo, ancho }], seleccionIds: ids elegidos hoy (opcional).
function recomendarTablasCielo(ambientes, tablas, seleccionIds, unionesLibres) {
  ambientes = (ambientes || []).map((a) => ({ largo: Number(a.largo) || 0, ancho: Number(a.ancho) || 0, sentido: a.sentido === 'ancho' ? 'ancho' : 'largo' })).filter((a) => a.largo > 0 && a.ancho > 0);
  tablas = (tablas || []).filter((t) => Number(t.largo) > 0 && Number(t.ancho) > 0);
  if (!ambientes.length || !tablas.length) return null;
  const anchoTabla = Number(tablas[0].ancho);
  tablas = tablas.filter((t) => Math.abs(Number(t.ancho) - anchoTabla) < 1e-9);
  const largos = Array.from(new Set(tablas.map((t) => Number(t.largo)))).sort((a, b) => a - b);
  const m2Obra = ambientes.reduce((acc, a) => acc + a.largo * a.ancho, 0);
  const evaluar = (set, usarMejorSentido) => {
    const total = {}; const sentidos = []; const stocksU = set.map(uCielo); let hayUniones = false;
    for (const a of ambientes) {
      const op = { largo: calcularAmbienteCielo(a.largo, a.ancho, anchoTabla, set, false, 2.6, !!unionesLibres), ancho: calcularAmbienteCielo(a.ancho, a.largo, anchoTabla, set, false, 2.6, !!unionesLibres) };
      const elegido = usarMejorSentido
        ? (op.largo && op.ancho ? (op.largo.m2Tablas < op.ancho.m2Tablas - 1e-9 ? 'largo' : (op.ancho.m2Tablas < op.largo.m2Tablas - 1e-9 ? 'ancho' : a.sentido)) : (op.largo ? 'largo' : 'ancho'))
        : a.sentido;
      if (!op[elegido]) return null;
      sumarConteo(total, op[elegido].conteo); sentidos.push(elegido); if (op[elegido].juntasPorFila > 0) hayUniones = true;
    }
    const emp = empaquetarCielo(total, stocksU.sort((x, y) => x - y));
    if (!emp) return null;
    const comprados = round2(mCielo(emp.comprado) * anchoTabla);
    return { largos: set, comprados, sobrante: round2(comprados - m2Obra), pct: round2((comprados - m2Obra) / m2Obra * 100), sentidos, conUniones: hayUniones, cortes: patronesTxtCielo(emp.patrones) };
  };
  // Si con todas las tablas disponibles se pueden armar las filas sin uniones, no se recomiendan combinaciones que obliguen a empalmar.
  const todas = evaluar(largos, false);
  const permitirUniones = !!(todas && todas.conUniones);
  let mejor = null;
  for (let mask = 1; mask < (1 << largos.length); mask++) {
    const set = largos.filter((_, i) => mask & (1 << i));
    const r = evaluar(set, false);
    if (!r || (r.conUniones && !permitirUniones)) continue;
    if (!mejor || r.comprados < mejor.comprados - 1e-9 || (Math.abs(r.comprados - mejor.comprados) < 1e-9 && set.length < mejor.largos.length)) mejor = r;
  }
  if (!mejor) return null;
  const alternativas = [];
  for (let mask = 1; mask < (1 << largos.length); mask++) {
    const set = largos.filter((_, i) => mask & (1 << i));
    if (set.join() === mejor.largos.join()) continue;
    const r = evaluar(set, false);
    if (r && (permitirUniones || !r.conUniones) && Math.abs(r.comprados - mejor.comprados) < 0.01 && r.cortes.join('|') !== mejor.cortes.join('|')) alternativas.push(set);
  }
  mejor.alternativas = alternativas;
  const mejorConSentido = evaluar(mejor.largos, true);
  let actual = null;
  const sel = Array.from(new Set(tablas.filter((t) => (seleccionIds || []).map(String).indexOf(String(t.id)) >= 0).map((t) => Number(t.largo)))).sort((a, b) => a - b);
  if (sel.length) actual = evaluar(sel, false);
  return { anchoTabla, m2Obra: round2(m2Obra), mejor, mejorConSentido, actual, sentidosElegidos: ambientes.map((a) => a.sentido) };
}

function calcularItemsCielo({ obra, productos, tarifas: t }) {
  const items = []; const faltantes = []; const avisos = [];
  let totalProductos = 0; let totalManoObra = 0;
  const ambientes = (Array.isArray(obra.ambientes) ? obra.ambientes : [])
    .map((a) => ({ largo: Number(a.largo) || 0, ancho: Number(a.ancho) || 0, sentido: a.sentido === 'ancho' ? 'ancho' : 'largo' }))
    .filter((a) => a.largo > 0 && a.ancho > 0);
  if (!ambientes.length) return { items, faltantes, totalProductos, totalManoObra, avisos, detalle: [] };
  const conEstructura = !!obra.conEstructura;
  const pct = Number(obra.desperdicioPctCielo) || 0;
  const manoObra = !!obra.manoObra;

  // Tablas: se usa el ancho de la primera tabla elegida; las de otro ancho se ignoran (con aviso).
  let tablas = (Array.isArray(productos.tablaCielo) ? productos.tablaCielo : []).filter((x) => x && Number(x.largo) > 0 && Number(x.ancho) > 0);
  if (!tablas.length) faltantes.push('tablaCielo');
  const anchoTabla = tablas.length ? Number(tablas[0].ancho) : 0;
  if (tablas.some((x) => Math.abs(Number(x.ancho) - anchoTabla) > 1e-9)) {
    avisos.push('Las tablas elegidas tienen anchos distintos: se calculó solo con las de ' + anchoTabla + ' m de ancho.');
    tablas = tablas.filter((x) => Math.abs(Number(x.ancho) - anchoTabla) <= 1e-9);
  }
  const stockPorLargo = {};
  tablas.forEach((x) => { stockPorLargo[String(Number(x.largo))] = x; });
  const largosStock = Object.keys(stockPorLargo).map(Number).sort((a, b) => a - b);
  const requeridos = ['perimetralCielo', 'tarugoCielo', 'tornilloN8Cielo'].concat(conEstructura ? ['soleraCielo', 'montanteCielo', 'tornilloT1Cielo'] : []);
  requeridos.forEach((k) => { if (!productos[k]) faltantes.push(k); });
  if (faltantes.length) return { items, faltantes, totalProductos, totalManoObra, avisos, detalle: [] };

  const largoPerfil = conEstructura ? Math.min(Number(productos.soleraCielo.cobertura) || 2.6, Number(productos.montanteCielo.cobertura) || 2.6) : 2.6;
  const tot = { conteo: {}, perimetroMl: 0, solerasMl: 0, montantesMl: 0, empalmes: 0, montantes: 0, fijaciones: 0, t1: 0, m2: 0, unionHMl: 0 };
  const detalle = [];
  ambientes.forEach((a, i) => {
    const op = {
      largo: calcularAmbienteCielo(a.largo, a.ancho, anchoTabla, largosStock, conEstructura, largoPerfil, !!obra.unionesLibres),
      ancho: calcularAmbienteCielo(a.ancho, a.largo, anchoTabla, largosStock, conEstructura, largoPerfil, !!obra.unionesLibres)
    };
    const elegido = op[a.sentido]; const otro = op[a.sentido === 'largo' ? 'ancho' : 'largo'];
    if (!elegido) { avisos.push('Ambiente ' + (i + 1) + ': no se pudo armar el plan de tablas.'); return; }
    detalle.push(ambienteTxtCielo(i, a, elegido));
    if (otro && Math.abs(otro.m2Tablas - elegido.m2Tablas) > 0.01) {
      const dif = round2(otro.m2Tablas - elegido.m2Tablas);
      detalle.push('   Con las tablas paralelas al lado de ' + fmCielo(otro.Lt) + ' m se compran ' + fmCielo(otro.m2Tablas) + ' m² de tablas (' + (dif > 0 ? '+' : '') + fmCielo(dif) + ' m² vs. la opción elegida).');
    }
    sumarConteo(tot.conteo, elegido.conteo);
    tot.perimetroMl += elegido.perimetroMl;
    tot.m2 += a.largo * a.ancho;
    tot.unionHMl += elegido.unionHMl;
    tot.fijaciones += elegido.fijacionesPerimetral;
    if (conEstructura) {
      tot.solerasMl += elegido.solerasMl; tot.montantesMl += elegido.montantesMl; tot.empalmes += elegido.empalmes; tot.montantes += elegido.montantes;
      tot.t1 += elegido.t1Montantes + elegido.t1Tablas;
    }
  });

  if (tot.unionHMl > 0 && !productos.unionHCielo) { faltantes.push('unionHCielo'); return { items, faltantes, totalProductos, totalManoObra, avisos, detalle }; }
  const agregar = (it) => { items.push(it); totalProductos += it.subtotal; };
  // Se arman las tablas a comprar con todas las piezas de todos los ambientes juntas (las sobras se reaprovechan entre ambientes).
  const emp = empaquetarCielo(tot.conteo, largosStock.map(uCielo).sort((x, y) => x - y));
  if (emp) {
    largosStock.forEach((S) => {
      const barras = emp.barras[uCielo(S)] || 0;
      if (!barras) return;
      const p = stockPorLargo[String(S)];
      agregar(calcularItem({ rubro: 'Tablas de cielorraso ' + fmCielo(S) + ' m', unidadObra: 'u', cantidadObra: barras, producto: Object.assign({}, p, { cobertura: Number(p.porCaja) > 1 ? Number(p.porCaja) : 1, envase: Number(p.porCaja) > 1 ? 'caja' : 'unidad', categoria: 'Tablas de cielorraso' }), desperdicioPct: pct }));
    });
    detalle.push('Cortes de tablas: ' + patronesTxtCielo(emp.patrones).join(' · ') + '.');
  } else {
    avisos.push('No se pudo armar el plan de tablas con los largos elegidos.');
  }
  if (tot.unionHMl > 0) {
    agregar(calcularItem({ rubro: 'Unión H', unidadObra: 'ml', cantidadObra: tot.unionHMl, producto: productos.unionHCielo, desperdicioPct: pct }));
    detalle.push('Unión H: ' + fmCielo(tot.unionHMl) + ' m en total (una por cada empalme de tablas en el recorrido).');
  }
  agregar(calcularItem({ rubro: 'Perimetral', unidadObra: 'ml', cantidadObra: tot.perimetroMl, producto: productos.perimetralCielo, desperdicioPct: pct }));
  if (conEstructura) {
    agregar(calcularItem({ rubro: 'Soleras', unidadObra: 'ml', cantidadObra: tot.solerasMl, producto: productos.soleraCielo, desperdicioPct: pct }));
    agregar(calcularItem({ rubro: 'Montantes', unidadObra: 'ml', cantidadObra: tot.montantesMl, producto: productos.montanteCielo, desperdicioPct: pct }));
    agregar(calcularItem({ rubro: 'Tornillos T1', unidadObra: 'u', cantidadObra: tot.t1, producto: productos.tornilloT1Cielo, desperdicioPct: pct }));
  } else {
    avisos.push('Sin estructura: no se calculan soleras, montantes ni tornillos T1 de fijación de tablas.');
  }
  agregar(calcularItem({ rubro: 'Tarugos', unidadObra: 'u', cantidadObra: tot.fijaciones, producto: productos.tarugoCielo, desperdicioPct: pct }));
  agregar(calcularItem({ rubro: 'Tornillos N8', unidadObra: 'u', cantidadObra: tot.fijaciones, producto: productos.tornilloN8Cielo, desperdicioPct: pct }));

  if (manoObra) {
    const minimoM2 = obra.aplicarMinimo === false ? 0 : (Number(t.minimoM2Cotizable) || 0);
    const m2Cot = tot.m2 > 0 ? Math.max(tot.m2, minimoM2) : 0;
    totalManoObra += round2(m2Cot * ((Number(t.cielorraso_m2) || 0) + (conEstructura ? (Number(t.cielorraso_estructura_m2) || 0) : 0)));
  }
  return { items, faltantes, totalProductos, totalManoObra, avisos, detalle };
}

// ---------- Helper: resuelve un item de catálogo por SKU (puerta/nivelacion/manta/pegamento/pegamentoPiedra/laca/pegamentoPlacas/masilla) ----------

async function resolverItemCatalogo(store, tipoObraId, categoria, itemId) {
  const col = await getTipoObraItemsCollection();
  let item = null;
  try {
    item = await col.findOne({
      _id: new ObjectId(itemId),
      store_id: store.store_id,
      tipoObraId: String(tipoObraId),
      categoria
    });
  } catch (e) { item = null; }
  if (!item) return null;

  const info = await buscarArticulo(store, categoria, item.sku);
  if (!info || info.precio === null) return null;

  return {
    id: item._id,
    nombre: info.nombre,
    categoria: ETIQUETA_CATEGORIA[categoria] || categoria,
    imagen: info.imagen || null,
    tipo: 'unidad',
    cobertura: Number(item.cobertura) || 1,
    largo: Number(item.cobertura) || 1,
    ancho: Number(item.ancho) || 0,
    porCaja: Number(item.porCaja) > 1 ? Number(item.porCaja) : 1,
    envase: 'unidad',
    precio: info.precio
  };
}

// ---------- Helper: arma el detalle de "productos" para calcularCotizacion
// a partir de los ids elegidos en el front ----------

async function resolverProductosElegidos(store, seleccion, tipoObraId) {
  seleccion = seleccion || {};
  const resultado = {};

  // Piso y zócalo: se piden por id, uno por uno EN PARALELO, en vez de traer
  // el catálogo entero de la tienda (eso ya se hizo una vez para pintar el
  // paso 3 y volver a hacerlo acá era puro tiempo perdido).
  const claves = ['piso', 'zocalo', 'piedra', 'placas'].filter((k) => seleccion[k]);
  if (claves.length) {
    const rendimientos = await getRendimientosDeTienda(store.store_id);
    const porProductId = {};
    rendimientos.forEach((r) => { porProductId[r.product_id] = r; });
    await Promise.all(claves.map(async (clave) => {
      const idNum = parseInt(seleccion[clave], 10);
      const rInfo = porProductId[idNum] != null ? porProductId[idNum] : porProductId[seleccion[clave]];
      if (!rInfo) return;
      const prod = await productoPorId(store, idNum, rInfo);
      if (prod && prod.cobertura > 0 && prod.precio !== null) resultado[clave] = prod;
    }));
  }

  // Puerta/nivelación/manta/pegamento: idem, en paralelo en vez de uno por uno.
  // Tablas de cielorraso: se eligen varias a la vez (4, 5 y 6 m), llegan como lista de ids.
  if (Array.isArray(seleccion.tablaCielo) && seleccion.tablaCielo.length) {
    const tablas = await Promise.all(seleccion.tablaCielo.map((id) => resolverItemCatalogo(store, tipoObraId, 'tablaCielo', id)));
    resultado.tablaCielo = tablas.filter(Boolean);
  }
  const categoriasElegidas = CATEGORIAS_ITEM.filter((categoria) => categoria !== 'tablaCielo' && seleccion[categoria]);
  await Promise.all(categoriasElegidas.map(async (categoria) => {
    const prod = await resolverItemCatalogo(store, tipoObraId, categoria, seleccion[categoria]);
    if (prod) resultado[categoria] = prod;
  }));

  return resultado;
}

// =====================================================================
// Rutas: catálogo / rubros
// =====================================================================

// Catalogo completo de productos ya configurados (con rendimiento y precio).
router.get('/productos', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const productos = await productosConfigurados(store);
    res.json(productos);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Rubros (categorías reales de Tiendanube) agrupados por tipo de unidad,
// para usar como ayuda al configurar un tipo de obra (piso y zócalo).
router.get('/rubros-disponibles', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const productos = await productosConfigurados(store);
    const grupos = { m2: new Set(), ml: new Set(), unidad: new Set(), litro: new Set() };
    productos.forEach((p) => {
      if (!grupos[p.tipo]) return;
      // Se ofrecen tanto las categorías individuales ("Zocalos") como la
      // combinación completa ("Accesorios / Zocalos"), así el rubro elegido
      // para un tipo de obra puede ser tan específico o tan amplio como haga
      // falta, y no depende de que algún producto tenga esa combinación
      // exacta y ninguna categoría de más.
      (p.categorias || []).forEach((c) => grupos[p.tipo].add(c));
      if (p.categoria) grupos[p.tipo].add(p.categoria);
    });
    const ordenar = (set) => Array.from(set).sort((a, b) => a.localeCompare(b, 'es'));
    res.json({ m2: ordenar(grupos.m2), ml: ordenar(grupos.ml), unidad: ordenar(grupos.unidad), litro: ordenar(grupos.litro) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// =====================================================================
// Simulador de piso con IA
// =====================================================================
// Pedido por Mato (2026-09-14): sacarle una foto al ambiente y que la IA
// "ponga" ahí el piso elegido. Se probaron dos enfoques (ver
// claude/simulador-piso-ia.md en el Proyecto): pegar la textura real del
// producto con homografía (Método A) quedó descartado por calidad tras
// probarlo con una foto real; se sigue con edición por IA generativa
// (Método B), pasándole al modelo tanto la foto del ambiente como la foto
// REAL del producto (no una descripción de texto), para que el resultado
// sea fiel al SKU que se va a vender, no una aproximación inventada.
//
// Requiere la variable de entorno GEMINI_API_KEY (alta gratuita en
// aistudio.google.com/apikey). El modelo se llama server-side, nunca desde
// el frontend, para no exponer la key.
const GEMINI_MODEL = 'gemini-3.1-flash-image';
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models/' + GEMINI_MODEL + ':generateContent';

function dataUrlAPartes(dataUrl) {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  return { mimeType: m[1], data: m[2] };
}

// Igual que dataUrlAPartes pero devuelve directamente el Buffer, listo para
// pdf.image() — usado para dibujar las fotos antes/después del simulador de
// piso en el PDF (ya vienen como PNG/JPEG de Gemini y del canvas del
// navegador, pdfkit las dibuja sin conversión).
function dataUrlABuffer(dataUrl) {
  const partes = dataUrlAPartes(dataUrl);
  if (!partes) return null;
  try {
    return Buffer.from(partes.data, 'base64');
  } catch (e) {
    return null;
  }
}

// Descarga la foto real del producto (la misma que ya se usa en las
// tarjetas del selector y en el PDF) para pasarla como referencia visual —
// no como descripción de texto — y así el color/veta que la IA dibuja sea
// el del SKU real, no una aproximación.
async function descargarImagenComoParte(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error('No se pudo descargar la imagen del producto.');
  const buf = Buffer.from(await resp.arrayBuffer());
  const mimeType = resp.headers.get('content-type') || 'image/jpeg';
  return { mimeType, data: buf.toString('base64') };
}

router.post('/simular-piso', async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      throw Object.assign(new Error('Falta configurar GEMINI_API_KEY en el servidor.'), { status: 500 });
    }
    const store = await getStoreFromQuery(req);
    const { productId, foto } = req.body || {};
    if (!productId) throw Object.assign(new Error('Falta productId.'), { status: 400 });
    const fotoParte = dataUrlAPartes(foto);
    if (!fotoParte) throw Object.assign(new Error('Falta la foto del ambiente (o no es una imagen valida).'), { status: 400 });
    // Limite generoso pero no ilimitado, para no pagar de mas por una foto
    // gigante subida sin comprimir (el frontend ya la comprime antes de
    // mandarla, esto es un resguardo extra).
    if (fotoParte.data.length > 8_000_000) {
      throw Object.assign(new Error('La foto es demasiado pesada.'), { status: 400 });
    }

    const productos = await productosConfigurados(store);
    const producto = productos.find((p) => String(p.id) === String(productId));
    if (!producto) throw Object.assign(new Error('Producto no encontrado.'), { status: 404 });
    if (!producto.imagen) throw Object.assign(new Error('Ese producto no tiene foto cargada en Tiendanube.'), { status: 400 });

    const productoParte = await descargarImagenComoParte(producto.imagen);

    const prompt = 'Reemplaza SOLO el piso de la primera imagen (una foto real de un ambiente) por el material de piso de la segunda imagen (foto real de un producto). Conserva la perspectiva, la iluminacion, las sombras de los muebles y objetos, y el resto del ambiente sin cambios. El resultado debe verse fotorrealista, como si ese piso estuviera realmente instalado ahi.';

    const geminiResp = await fetch(GEMINI_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: prompt },
            { inlineData: fotoParte },
            { inlineData: productoParte }
          ]
        }],
        generationConfig: { responseModalities: ['IMAGE'] }
      })
    });
    if (!geminiResp.ok) {
      const detalle = await geminiResp.text();
      throw Object.assign(new Error('La IA de imagenes no pudo procesar la foto (' + geminiResp.status + ').'), { status: 502, detalle });
    }
    const geminiData = await geminiResp.json();
    const partes = (geminiData.candidates && geminiData.candidates[0] && geminiData.candidates[0].content && geminiData.candidates[0].content.parts) || [];
    const parteImagen = partes.find((p) => p.inlineData && p.inlineData.data);
    if (!parteImagen) throw Object.assign(new Error('La IA no devolvio una imagen.'), { status: 502 });

    res.json({
      imagen: 'data:' + (parteImagen.inlineData.mimeType || 'image/png') + ';base64,' + parteImagen.inlineData.data,
      productId: producto.id,
      producto: producto.nombre
    });
  } catch (err) {
    if (err.detalle) console.error('Gemini error:', err.detalle);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Compone, sobre una copia de fotoBuffer, un marcador rojo (relleno +
// borde) por cada área de la lista — rectángulo o polígono a mano alzada,
// mismo estilo para que la IA los trate igual — y devuelve esa copia lista
// para mandar a Gemini más cuántas zonas se marcaron (para el prompt).
// Comparten esto /simular-piedra y /simular-placas: la única diferencia
// entre ambas es el material que se le pide a la IA, no cómo se marca el
// área sobre la foto.
async function marcarAreasSobreFoto(fotoBuffer, areas) {
  const metadata = await sharp(fotoBuffer).metadata();
  const anchoImg = metadata.width || 0;
  const altoImg = metadata.height || 0;
  if (!anchoImg || !altoImg) throw Object.assign(new Error('No se pudo leer la foto.'), { status: 400 });

  // Clamp de cada forma a los límites reales de la imagen, por si el dibujo
  // en el navegador se pasó un poco del borde.
  const grosorBorde = Math.max(3, Math.round(anchoImg * 0.006));
  const estiloForma = 'fill="rgba(255,0,0,0.16)" stroke="#ff0000" stroke-width="' + grosorBorde + '" stroke-linejoin="round"';
  const formasSvg = [];
  (areas || []).forEach((area) => {
    if (!area) return;
    if (area.type === 'mano' && Array.isArray(area.puntosPct) && area.puntosPct.length >= 3) {
      const puntos = area.puntosPct
        .filter((p) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
        .map((p) => {
          const px = Math.max(0, Math.min(anchoImg, Math.round((Number(p.x) / 100) * anchoImg)));
          const py = Math.max(0, Math.min(altoImg, Math.round((Number(p.y) / 100) * altoImg)));
          return px + ',' + py;
        })
        .join(' ');
      if (puntos) formasSvg.push('<polygon points="' + puntos + '" ' + estiloForma + ' />');
      return;
    }
    const xPct = Number(area.xPct), yPct = Number(area.yPct), wPct = Number(area.wPct), hPct = Number(area.hPct);
    if (![xPct, yPct, wPct, hPct].every((n) => Number.isFinite(n)) || wPct <= 0 || hPct <= 0) return;
    const rx = Math.max(0, Math.min(anchoImg, Math.round((xPct / 100) * anchoImg)));
    const ry = Math.max(0, Math.min(altoImg, Math.round((yPct / 100) * altoImg)));
    const rw = Math.max(1, Math.min(anchoImg - rx, Math.round((wPct / 100) * anchoImg)));
    const rh = Math.max(1, Math.min(altoImg - ry, Math.round((hPct / 100) * altoImg)));
    formasSvg.push('<rect x="' + rx + '" y="' + ry + '" width="' + rw + '" height="' + rh + '" ' + estiloForma + ' />');
  });
  if (!formasSvg.length) {
    throw Object.assign(new Error('Falta marcar el área (o áreas) de la pared a revestir.'), { status: 400 });
  }

  const svgMarca = '<svg width="' + anchoImg + '" height="' + altoImg + '" xmlns="http://www.w3.org/2000/svg">' + formasSvg.join('') + '</svg>';
  const fotoMarcadaBuffer = await sharp(fotoBuffer)
    .composite([{ input: Buffer.from(svgMarca), top: 0, left: 0 }])
    .png()
    .toBuffer();

  return {
    fotoMarcadaParte: { mimeType: 'image/png', data: fotoMarcadaBuffer.toString('base64') },
    cuantasZonas: formasSvg.length
  };
}

// El prompt de marcado-de-área insiste varias veces en cubrir el área
// COMPLETA (Mato reportó que con zonas grandes la IA a veces dejaba un
// margen de pared original sin revestir cerca de los bordes) y, si hay más
// de una zona marcada, en tratarlas todas por igual sin tocar el resto de
// la pared. "material" es la descripción del revestimiento (p.ej. "material
// de revestimiento de piedra" o "placa de revestimiento"), y se arma igual
// para /simular-piedra y /simular-placas.
function promptMarcarArea(cuantasZonas, material) {
  return 'La primera imagen es una foto real de una pared, con ' +
    (cuantasZonas === 1 ? 'una zona marcada en rojo' : cuantasZonas + ' zonas separadas marcadas en rojo') +
    ' indicando el área EXACTA a revestir. Reemplazá SOLO lo que está dentro de esa marca (o esas marcas) por el ' + material + ' de la segunda imagen (foto real de un producto), como si estuviera realmente instalado ahí. ' +
    'IMPORTANTE: cubrí el 100% de cada zona marcada, de borde a borde y hasta las esquinas, sin dejar ninguna franja ni parte de esa zona con la pared original visible, sin importar qué tan grande sea el área marcada — no reduzcas ni centres el revestimiento dentro del contorno, tiene que llenarlo por completo. ' +
    (cuantasZonas > 1 ? 'Tratá cada una de las ' + cuantasZonas + ' zonas marcadas por separado, revistiendo todas con el mismo material, y no revistas nada fuera de las zonas marcadas. ' : '') +
    'La marca roja (relleno y borde) es solo una guía: NO debe aparecer en el resultado final, ni ningún resto de color o línea roja — el revestimiento tiene que cubrir esa zona de forma natural y prolija, con un borde limpio contra el resto de la pared. Conservá la perspectiva, la iluminación, las sombras y el resto de la imagen (fuera de las zonas marcadas) sin cambios. El resultado debe verse fotorrealista.';
}

async function llamarGeminiMarcado(prompt, fotoMarcadaParte, productoParte) {
  const geminiResp = await fetch(GEMINI_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{
        parts: [
          { text: prompt },
          { inlineData: fotoMarcadaParte },
          { inlineData: productoParte }
        ]
      }],
      generationConfig: { responseModalities: ['IMAGE'] }
    })
  });
  if (!geminiResp.ok) {
    const detalle = await geminiResp.text();
    throw Object.assign(new Error('La IA de imagenes no pudo procesar la foto (' + geminiResp.status + ').'), { status: 502, detalle });
  }
  const geminiData = await geminiResp.json();
  const partes = (geminiData.candidates && geminiData.candidates[0] && geminiData.candidates[0].content && geminiData.candidates[0].content.parts) || [];
  const parteImagen = partes.find((p) => p.inlineData && p.inlineData.data);
  if (!parteImagen) throw Object.assign(new Error('La IA no devolvio una imagen.'), { status: 502 });
  return parteImagen;
}

// Body común a /simular-piedra y /simular-placas: valida productId/foto/areas,
// resuelve el producto, marca la foto y llama a Gemini con el prompt armado
// para "material". Devuelve la respuesta ya en el formato que espera el
// frontend, o lanza con .status para que el caller la mande al catch.
async function simularRevestimiento(req, material) {
  if (!process.env.GEMINI_API_KEY) {
    throw Object.assign(new Error('Falta configurar GEMINI_API_KEY en el servidor.'), { status: 500 });
  }
  const store = await getStoreFromQuery(req);
  const { productId, foto, areas } = req.body || {};
  if (!productId) throw Object.assign(new Error('Falta productId.'), { status: 400 });
  const fotoParte = dataUrlAPartes(foto);
  if (!fotoParte) throw Object.assign(new Error('Falta la foto de la pared (o no es una imagen valida).'), { status: 400 });
  if (fotoParte.data.length > 8_000_000) {
    throw Object.assign(new Error('La foto es demasiado pesada.'), { status: 400 });
  }
  if (!Array.isArray(areas) || !areas.length) {
    throw Object.assign(new Error('Falta marcar el área (o áreas) de la pared a revestir.'), { status: 400 });
  }

  const productos = await productosConfigurados(store);
  const producto = productos.find((p) => String(p.id) === String(productId));
  if (!producto) throw Object.assign(new Error('Producto no encontrado.'), { status: 404 });
  if (!producto.imagen) throw Object.assign(new Error('Ese producto no tiene foto cargada en Tiendanube.'), { status: 400 });

  const fotoBuffer = Buffer.from(fotoParte.data, 'base64');
  const { fotoMarcadaParte, cuantasZonas } = await marcarAreasSobreFoto(fotoBuffer, areas);
  const productoParte = await descargarImagenComoParte(producto.imagen);
  const prompt = promptMarcarArea(cuantasZonas, material);
  const parteImagen = await llamarGeminiMarcado(prompt, fotoMarcadaParte, productoParte);

  return {
    imagen: 'data:' + (parteImagen.inlineData.mimeType || 'image/png') + ';base64,' + parteImagen.inlineData.data,
    productId: producto.id,
    producto: producto.nombre
  };
}

// Igual que /simular-piso pero para revestimientos de piedra: acá SÍ hay que
// decirle a la IA qué parte de la pared revestir (con piso alcanza con
// "reemplazá el piso", pero una pared puede tener zonas que no van
// revestidas). El frontend manda una lista de áreas (podés marcar varias
// zonas separadas, por ejemplo columnas o zócalos, y cada una puede ser un
// rectángulo o una forma libre dibujada a mano alzada), todo en % (0-100)
// relativo al ancho/alto de la foto elegida por el vendedor. La foto
// original (sin marcar) es la que el frontend ya guarda como "antes".
router.post('/simular-piedra', async (req, res) => {
  try {
    res.json(await simularRevestimiento(req, 'material de revestimiento de piedra'));
  } catch (err) {
    if (err.detalle) console.error('Gemini error:', err.detalle);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Igual que /simular-piedra pero para Placas (mismo flujo de marcado de
// área — ver arriba). El material se describe distinto en el prompt para
// que la IA no confunda una placa con una veta de piedra.
router.post('/simular-placas', async (req, res) => {
  try {
    res.json(await simularRevestimiento(req, 'material de revestimiento en placas'));
  } catch (err) {
    if (err.detalle) console.error('Gemini error:', err.detalle);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// =====================================================================
// Rutas: tipos de obra
// =====================================================================

function normalizarTipoObra(doc) {
  return {
    id: doc._id,
    nombre: doc.nombre,
    // 'piso' por defecto: los tipos de obra creados antes de que existieran
    // Piedra/Placas no tienen este campo guardado en Mongo y siguen siendo Piso.
    categoria: categoriaTipoObra(doc.categoria),
    rubroPiso: doc.rubroPiso || '',
    rubroZocalo: doc.rubroZocalo || '',
    rubroPiedra: doc.rubroPiedra || '',
    rubroPlacas: doc.rubroPlacas || '',
    generico: doc.categoria === 'placas' && !!doc.generico,
    desperdicioDefaultPct: doc.desperdicioDefaultPct || 0
  };
}

router.get('/tipos-obra', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const col = await getTiposObraCollection();
    const items = await col.find({ store_id: store.store_id }).sort({ nombre: 1 }).toArray();
    res.json(items.map(normalizarTipoObra));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/tipos-obra', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const { id, nombre, categoria, rubroPiso, rubroZocalo, rubroPiedra, rubroPlacas, desperdicioDefaultPct, generico } = req.body || {};
    const categoriaNorm = categoriaTipoObra(categoria);
    if (!nombre) {
      return res.status(400).json({ error: 'Falta el nombre.' });
    }
    let datos;
    if (categoriaNorm === 'piedra') {
      if (!rubroPiedra) return res.status(400).json({ error: 'Falta el rubro de piedra.' });
      datos = {
        store_id: store.store_id,
        nombre: String(nombre).trim(),
        categoria: 'piedra',
        rubroPiedra: String(rubroPiedra).trim(),
        rubroPiso: '',
        rubroZocalo: '',
        rubroPlacas: '',
        desperdicioDefaultPct: Number(desperdicioDefaultPct) || 0
      };
    } else if (categoriaNorm === 'cielorraso') {
      datos = {
        store_id: store.store_id,
        nombre: String(nombre).trim(),
        categoria: 'cielorraso',
        rubroPiso: '', rubroZocalo: '', rubroPiedra: '', rubroPlacas: '',
        desperdicioDefaultPct: Number(desperdicioDefaultPct) || 0
      };
    } else if (categoriaNorm === 'placas') {
      const esGenerico = !!generico;
      if (!esGenerico && !rubroPlacas) return res.status(400).json({ error: 'Falta el rubro de placas.' });
      datos = {
        store_id: store.store_id,
        nombre: String(nombre).trim(),
        categoria: 'placas',
        generico: esGenerico,
        rubroPlacas: esGenerico ? '' : String(rubroPlacas).trim(),
        rubroPiso: '',
        rubroZocalo: '',
        rubroPiedra: '',
        desperdicioDefaultPct: Number(desperdicioDefaultPct) || 0
      };
    } else {
      if (!rubroPiso) return res.status(400).json({ error: 'Falta el nombre o el rubro de piso.' });
      datos = {
        store_id: store.store_id,
        nombre: String(nombre).trim(),
        categoria: 'piso',
        rubroPiso: String(rubroPiso).trim(),
        rubroZocalo: rubroZocalo ? String(rubroZocalo).trim() : '',
        rubroPiedra: '',
        rubroPlacas: '',
        desperdicioDefaultPct: Number(desperdicioDefaultPct) || 0
      };
    }
    const col = await getTiposObraCollection();
    if (id) {
      await col.updateOne({ _id: new ObjectId(id), store_id: store.store_id }, { $set: datos });
      res.json(Object.assign({ id }, datos));
    } else {
      const { insertedId } = await col.insertOne(datos);
      res.json(Object.assign({ id: insertedId }, datos));
    }
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.delete('/tipos-obra/:id', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const col = await getTiposObraCollection();
    await col.deleteOne({ _id: new ObjectId(req.params.id), store_id: store.store_id });
    // Se borran en cascada los catálogos por SKU y la tarifa de mano de obra
    // propios de este tipo de obra.
    const itemsCol = await getTipoObraItemsCollection();
    await itemsCol.deleteMany({ store_id: store.store_id, tipoObraId: String(req.params.id) });
    const tarifasCol = await getTarifasCollection();
    await tarifasCol.deleteMany({ store_id: store.store_id, tipoObraId: String(req.params.id) });
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// =====================================================================
// Rutas: catálogos por SKU de un tipo de obra puntual
// (categoria: 'puerta' | 'nivelacion' | 'manta' | 'pegamento')
// =====================================================================

router.get('/tipos-obra/:tipoObraId/items', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const categoria = req.query.categoria;
    if (CATEGORIAS_ITEM.indexOf(categoria) === -1) {
      return res.status(400).json({ error: 'Categoria invalida.' });
    }
    const col = await getTipoObraItemsCollection();
    const items = await col.find({
      store_id: store.store_id,
      tipoObraId: String(req.params.tipoObraId),
      categoria
    }).toArray();

    const resultado = [];
    for (const it of items) {
      const info = await buscarArticulo(store, categoria, it.sku);
      resultado.push({
        id: it._id,
        sku: it.sku,
        cobertura: Number(it.cobertura) || 1,
        ancho: Number(it.ancho) || 0,
        porCaja: Number(it.porCaja) > 1 ? Number(it.porCaja) : 1,
        nombre: info ? info.nombre : ('SKU ' + it.sku + (CATEGORIAS_CIELO.indexOf(categoria) >= 0 ? ' (no encontrado en Productos)' : ' (no encontrado en Tiendanube)')),
        precio: info ? info.precio : null,
        imagen: info ? info.imagen : null
      });
    }
    res.json(resultado);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/tipos-obra/:tipoObraId/items', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const { categoria, sku, cobertura, ancho, porCaja } = req.body || {};
    if (CATEGORIAS_ITEM.indexOf(categoria) === -1) {
      return res.status(400).json({ error: 'Categoria invalida.' });
    }
    if (!sku) return res.status(400).json({ error: 'Falta el SKU.' });

    const info = await buscarArticulo(store, categoria, sku);
    if (!info) return res.status(404).json({ error: CATEGORIAS_CIELO.indexOf(categoria) >= 0 ? 'No se encontró ningún producto activo con ese SKU en Productos.' : 'No se encontro ningun producto con ese SKU en Tiendanube.' });

    const datos = {
      store_id: store.store_id,
      tipoObraId: String(req.params.tipoObraId),
      categoria,
      sku: String((CATEGORIAS_CIELO.indexOf(categoria) >= 0 && info.sku) ? info.sku : sku).trim(),
      cobertura: Number(cobertura) || 1
    };
    if (categoria === 'tablaCielo') {
      if (!(Number(ancho) > 0) || !(Number(cobertura) > 0)) return res.status(400).json({ error: 'Cargá el largo y el ancho de la tabla (en metros).' });
      datos.ancho = Number(ancho);
      datos.porCaja = Math.max(1, Math.floor(Number(porCaja)) || 1);
      datos.cobertura = Number(cobertura);
    }
    const col = await getTipoObraItemsCollection();
    const { insertedId } = await col.insertOne(datos);
    res.json(Object.assign({ id: insertedId }, datos, info));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.delete('/tipos-obra/:tipoObraId/items/:itemId', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const col = await getTipoObraItemsCollection();
    await col.deleteOne({
      _id: new ObjectId(req.params.itemId),
      store_id: store.store_id,
      tipoObraId: String(req.params.tipoObraId)
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// =====================================================================
// Rutas: formas de pago
// =====================================================================

router.get('/formas-pago', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const col = await getFormasPagoCollection();
    const items = await col.find({ store_id: store.store_id }).toArray();
    res.json(items.map((d) => ({ id: d._id, nombre: d.nombre, tipo: d.tipo, porcentaje: d.porcentaje })));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/formas-pago', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const { id, nombre, tipo, porcentaje } = req.body || {};
    if (!nombre || !tipo) return res.status(400).json({ error: 'Falta el nombre o el tipo.' });
    if (['descuento', 'recargo'].indexOf(tipo) === -1) return res.status(400).json({ error: 'Tipo invalido.' });

    const datos = { store_id: store.store_id, nombre: String(nombre).trim(), tipo, porcentaje: Number(porcentaje) || 0 };
    const col = await getFormasPagoCollection();
    if (id) {
      await col.updateOne({ _id: new ObjectId(id), store_id: store.store_id }, { $set: datos });
      res.json(Object.assign({ id }, datos));
    } else {
      const { insertedId } = await col.insertOne(datos);
      res.json(Object.assign({ id: insertedId }, datos));
    }
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.delete('/formas-pago/:id', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const col = await getFormasPagoCollection();
    await col.deleteOne({ _id: new ObjectId(req.params.id), store_id: store.store_id });
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// =====================================================================
// Rutas: tarifas de mano de obra (propias de cada tipo de obra)
// =====================================================================

router.get('/tipos-obra/:tipoObraId/tarifas', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const tarifas = await getTarifas(store.store_id, req.params.tipoObraId);
    res.json(tarifas);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/tipos-obra/:tipoObraId/tarifas', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const tarifas = await setTarifas(store.store_id, req.params.tipoObraId, req.body || {});
    res.json(tarifas);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// =====================================================================
// Rutas: calcular / guardar / historial / pdf
// =====================================================================

router.post('/tipos-obra/:tipoObraId/cielorraso/recomendar', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const { obra, seleccionIds } = req.body || {};
    const items = await (await getTipoObraItemsCollection()).find({ store_id: store.store_id, tipoObraId: String(req.params.tipoObraId), categoria: 'tablaCielo' }).toArray();
    const tablas = items.map((it) => ({ id: String(it._id), largo: Number(it.cobertura), ancho: Number(it.ancho) }));
    res.json(recomendarTablasCielo(obra && obra.ambientes, tablas, seleccionIds, obra && obra.unionesLibres) || {});
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/calcular', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const { obra, productos, tipoObraId } = req.body || {};
    if (!obra) return res.status(400).json({ error: 'Falta obra.' });
    if (!tipoObraId) return res.status(400).json({ error: 'Falta tipoObraId.' });

    let tipoObraDoc = null;
    try { tipoObraDoc = await (await getTiposObraCollection()).findOne({ _id: new ObjectId(tipoObraId), store_id: store.store_id }); } catch (e) { tipoObraDoc = null; }
    // La categoría se resuelve del lado del servidor (no de lo que mande el
    // front) para que el cálculo sea siempre consistente con cómo se
    // configuró el tipo de obra, no con lo que la pantalla crea que es.
    const categoria = categoriaTipoObra(tipoObraDoc && tipoObraDoc.categoria);

    // Cielorraso: solo se eligen las tablas; perimetral, perfilería, uniones y tornillería salen solos del catálogo (el primer artículo cargado de cada categoría).
    const seleccionFinal = productos;
    const [productosElegidos, tarifas, formasPago] = await Promise.all([
      resolverProductosElegidos(store, seleccionFinal, tipoObraId),
      getTarifas(store.store_id, tipoObraId),
      (await getFormasPagoCollection()).find({ store_id: store.store_id }).toArray()
    ]);
    if (categoria === 'cielorraso') {
      // Solo se eligen las tablas: lo demás sale solo del catálogo (el primer artículo cargado de cada categoría que se encuentre en Productos y tenga precio).
      const colItems = await getTipoObraItemsCollection();
      for (const cat of CATEGORIAS_CIELO.filter((c) => c !== 'tablaCielo')) {
        const lista = await colItems.find({ store_id: store.store_id, tipoObraId: String(tipoObraId), categoria: cat }).sort({ _id: 1 }).toArray();
        for (const it of lista) {
          const prod = await resolverItemCatalogo(store, tipoObraId, cat, String(it._id));
          if (prod) { productosElegidos[cat] = prod; break; }
        }
      }
    }

    const obraCalc = (categoria === 'placas' && tipoObraDoc && tipoObraDoc.generico) ? Object.assign({}, obra, { generico: true }) : Object.assign({}, obra, { generico: false });
    const resultado = calcularCotizacion({ categoria, obra: obraCalc, productos: productosElegidos, tarifas, formasPago });
    res.json(resultado);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Guardar recibe los items ya resueltos desde el resumen (paso 4), que Mato
// puede haber ajustado a mano (cantidades editadas y/o items manuales de
// "Otros") antes de guardar. No vuelve a resolver por SKU/rubro: solo
// recalcula subtotales y totales a partir de lo que llega, para que la
// cotización guardada sea siempre consistente con lo que se ve en pantalla.
function finalizarItems(items) {
  return (items || []).map((it) => {
    const cantidad = Number(it.paquetesNecesarios) || 0;
    const precioUnitario = Number(it.precioUnitario) || 0;
    return {
      rubro: String(it.rubro || 'Item').trim() || 'Item',
      productoId: it.productoId != null ? it.productoId : null,
      producto: String(it.producto || '').trim(),
      categoria: it.categoria || '',
      imagen: it.imagen || null,
      unidadObra: it.unidadObra || '',
      cantidadObra: it.cantidadObra != null ? Number(it.cantidadObra) || 0 : cantidad,
      desperdicioPct: Number(it.desperdicioPct) || 0,
      cantidadConDesperdicio: it.cantidadConDesperdicio != null ? Number(it.cantidadConDesperdicio) || 0 : cantidad,
      rendimiento: it.rendimiento != null ? Number(it.rendimiento) : null,
      envase: it.envase || 'unidad',
      paquetesNecesarios: cantidad,
      precioUnitario,
      subtotal: round2(cantidad * precioUnitario),
      manual: !!it.manual
    };
  });
}

router.post('/guardar', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const { _id, obra, tipoObraId, cliente, clienteTelefono, direccion, tipoObraNombre, items, totalManoObra, formasPago, simulaciones, detalle } = req.body || {};
    if (!obra) return res.status(400).json({ error: 'Falta obra.' });
    if (!tipoObraId) return res.status(400).json({ error: 'Falta tipoObraId.' });
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ error: 'No hay items para guardar.' });
    }

    // Igual que en /calcular: la categoría (y por lo tanto si esta
    // cotización es "llave en mano") se resuelve del tipo de obra guardado
    // en Mongo, no de lo que mande el front, para que quede consistente si
    // se reabre esta cotización más adelante.
    let tipoObraDoc = null;
    try { tipoObraDoc = await (await getTiposObraCollection()).findOne({ _id: new ObjectId(tipoObraId), store_id: store.store_id }); } catch (e) { tipoObraDoc = null; }
    const categoriaGuardado = categoriaTipoObra(tipoObraDoc && tipoObraDoc.categoria);
    const llaveEnMano = categoriaGuardado === 'piedra' && !!(obra && obra.manoObra);
    const soloCantidades = categoriaGuardado === 'placas' && !!(tipoObraDoc && tipoObraDoc.generico);

    const itemsFinales = finalizarItems(items);
    const totalProductos = round2(itemsFinales.reduce((s, it) => s + it.subtotal, 0));
    const totalManoObraFinal = round2(Number(totalManoObra) || 0);
    const total = round2(totalProductos + totalManoObraFinal);
    const formasPagoFinales = (formasPago || []).map((fp) => {
      const pct = Number(fp.porcentaje) || 0;
      const factor = fp.tipo === 'recargo' ? (1 + pct / 100) : (1 - pct / 100);
      const o = { nombre: fp.nombre, tipo: fp.tipo, porcentaje: pct, total: round2(total * factor) };
      // Marcas del cobro con IVA / plan de tarjeta elegidos en el cotizador (para poder reabrir la cotización con la misma selección).
      if (fp.planId) o.planId = String(fp.planId);
      if (Number(fp.ivaPct)) o.ivaPct = Number(fp.ivaPct);
      return o;
    });

    // Simulaciones de piso con IA (ver /simular-piso): el vendedor puede
    // haber probado el simulador con una o mas fotos/productos durante el
    // paso 3, y elige cuales quedan guardadas dentro de esta cotizacion al
    // guardarla — no se guardan automaticamente todas las que probo. Cada
    // imagen ya viene como data URL base64 (misma que devuelve /simular-piso),
    // asi que se guarda tal cual dentro del documento, sin storage externo.
    const simulacionesFinales = Array.isArray(simulaciones)
      ? simulaciones
        .filter((s) => s && typeof s.imagen === 'string' && s.imagen.indexOf('data:image/') === 0)
        .slice(0, 8) // resguardo: no dejar cargar un documento enorme
        .map((s) => ({
          productoId: s.productId != null ? s.productId : null,
          producto: String(s.producto || '').trim(),
          imagen: s.imagen,
          // Foto original del ambiente ("antes"), para el comparativo en el
          // PDF y al reabrir la simulación. Opcional: simulaciones viejas
          // (guardadas antes de este cambio) no la van a tener.
          antes: (typeof s.antes === 'string' && s.antes.indexOf('data:image/') === 0) ? s.antes : null,
          fecha: new Date()
        }))
      : [];

    const doc = {
      store_id: store.store_id,
      fecha: new Date(),
      cliente: cliente || '',
      clienteTelefono: String(clienteTelefono || '').slice(0, 40),
      direccion: direccion || '',
      tipoObraId: String(tipoObraId),
      tipoObraNombre: tipoObraNombre || '',
      obra,
      items: itemsFinales,
      totalProductos,
      totalManoObra: totalManoObraFinal,
      total,
      formasPago: formasPagoFinales,
      simulaciones: simulacionesFinales,
      llaveEnMano,
      soloCantidades,
      detalle: Array.isArray(detalle) ? detalle.slice(0, 60).map((x) => String(x).slice(0, 400)) : []
    };

    const col = await getCotizacionesCollection();

    // Si viene un _id, es una edición de una cotización ya guardada (ver
    // "Editar" en el historial) en vez de una nueva: se reemplaza el
    // documento manteniendo su _id y su fecha original, para que los links
    // de PDF/WhatsApp/"copiar link" que ya se hayan compartido con ese id
    // sigan apuntando a la misma cotización actualizada.
    if (_id) {
      let objectId;
      try {
        objectId = new ObjectId(String(_id));
      } catch (e) {
        return res.status(400).json({ error: 'Id de cotización inválido.' });
      }
      const existente = await col.findOne({ _id: objectId, store_id: store.store_id });
      if (!existente) return res.status(404).json({ error: 'No se encontró la cotización a editar.' });
      doc.fecha = existente.fecha;
      doc.actualizada = new Date();
      await col.replaceOne({ _id: objectId, store_id: store.store_id }, doc);
      return res.json(Object.assign({ _id: objectId }, doc));
    }

    const { insertedId } = await col.insertOne(doc);
    res.json(Object.assign({ _id: insertedId }, doc));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.get('/historial', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const col = await getCotizacionesCollection();
    const lista = await col
      .find({ store_id: store.store_id })
      .project({ cliente: 1, direccion: 1, fecha: 1, total: 1, tipoObraNombre: 1 })
      .sort({ fecha: -1 })
      .limit(200)
      .toArray();
    res.json(lista);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.get('/historial/:id', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const col = await getCotizacionesCollection();
    const doc = await col.findOne({ _id: new ObjectId(req.params.id), store_id: store.store_id });
    if (!doc) return res.status(404).json({ error: 'No encontrada.' });
    res.json(doc);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Borra una cotización guardada del historial. Scopeado por store_id, igual
// que el resto de las rutas, para que una tienda no pueda borrar cotizaciones
// de otra.
router.delete('/historial/:id', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const col = await getCotizacionesCollection();
    const { deletedCount } = await col.deleteOne({ _id: new ObjectId(req.params.id), store_id: store.store_id });
    if (!deletedCount) return res.status(404).json({ error: 'No encontrada.' });
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Trae la imagen del producto como Buffer para insertarla en el PDF. Si
// falla (sin imagen, red) devuelve null y la fila se dibuja igual, con un
// recuadro vacío en vez de la foto.
//
// Tiendanube sirve la mayoría de las fotos de producto en WebP, y pdfkit
// SOLO sabe dibujar JPEG y PNG (lanza una excepción con cualquier otro
// formato) — por eso, antes de este cambio, casi todas las fotos del PDF
// terminaban como un recuadro vacío en vez de mostrarse. Se normaliza
// siempre con sharp (que sí entiende WebP/AVIF/PNG/etc.) a un JPEG chico:
// en el PDF estas fotos nunca se muestran a más de un par de cm, así que
// no hace falta el archivo original entero.
async function descargarImagenPdf(url) {
  if (!url) return null;
  try {
    const resp = await fetch(url);
    if (!resp.ok) return null;
    const buf = Buffer.from(await resp.arrayBuffer());
    if (!buf.length) return null;
    try {
      return await sharp(buf)
        .rotate() // respeta la orientación EXIF de fotos sacadas con el celular
        .resize(400, 400, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 82 })
        .toBuffer();
    } catch (e) {
      return buf; // formato que ni sharp reconoce: probamos con el buffer crudo, pdfkit decidirá
    }
  } catch (e) {
    return null;
  }
}

// Layout de la tabla de items: foto + producto (nombre simple, sin la
// categoría cruda de Tiendanube) + cantidad (con la nota de m²/ml y
// desperdicio en chico, aparte) + precio unit. + subtotal.
const PDF_IMG_X = 50, PDF_IMG_W = 34;
const PDF_COL_PRODUCTO_X = 92, PDF_COL_PRODUCTO_W = 150;
const PDF_COL_CANT_X = 250, PDF_COL_CANT_W = 100;
const PDF_COL_PRECIO_X = 358, PDF_COL_PRECIO_W = 80;
const PDF_COL_SUBTOTAL_X = 446, PDF_COL_SUBTOTAL_W = 110;
const PDF_TABLE_RIGHT = 556;

// El PDF armaba los montos a mano con '$ ' + n.toFixed(2), que da algo
// como "$ 1234567.89" — sin punto de miles y con punto de decimal en vez
// de coma, distinto a como se ve todo el resto de la app (el money() del
// frontend usa toLocaleString('es-AR', ...)). Acá espejamos ese mismo
// formato para el servidor.
function moneyPdf(n) {
  return '$ ' + Number(n || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Encabezado con marca Piedra Negra: usa el logo del archivo si está
// disponible, y si no dibuja el wordmark en texto como respaldo (para que
// el PDF nunca se rompa si falta el archivo del logo).
function dibujarMarca(pdf) {
  const y0 = pdf.y;
  let dibujoLogo = false;
  try {
    pdf.image(LOGO_PNG_PATH, 50, y0, { height: 30 });
    pdf.y = y0 + 34;
    dibujoLogo = true;
  } catch (e) { dibujoLogo = false; }
  if (!dibujoLogo) {
    pdf.fontSize(15).fillColor('#000').font('Helvetica-Bold').text('PIEDRA NEGRA', 50, y0, { characterSpacing: 1.2 });
    pdf.font('Helvetica');
    pdf.y = y0 + 20;
  }
  pdf.moveDown(0.3);
  pdf.moveTo(50, pdf.y).lineTo(PDF_TABLE_RIGHT, pdf.y).strokeColor('#1f2937').lineWidth(1.4).stroke();
  pdf.strokeColor('#ddd').lineWidth(1);
  pdf.moveDown(0.6);
  pdf.fillColor('#000');
}

// Galería de fotos para la vista "llave en mano" del PDF: una grilla de
// fotos de producto sin cantidades ni precios (eso es justamente lo que la
// vista simple oculta), para que quede prolijo y presentable para el
// cliente. Se anima con la misma imagen que usa la tabla de desglose.
const PDF_GALERIA_COLS = 4;
const PDF_GALERIA_GAP = 14;
const PDF_GALERIA_NOMBRE_ALTO = 22;

async function dibujarGaleriaLlaveEnMano(pdf, items) {
  if (!items || !items.length) return;
  const totalWidth = PDF_TABLE_RIGHT - 50;
  const cellW = (totalWidth - PDF_GALERIA_GAP * (PDF_GALERIA_COLS - 1)) / PDF_GALERIA_COLS;
  const filaAlto = cellW + 6 + PDF_GALERIA_NOMBRE_ALTO;
  const pageBottom = pdf.page.height - pdf.page.margins.bottom;

  // OJO con pdf.y acá: pdf.text() mueve el cursor pdf.y cuando el texto
  // desborda a más de una línea (los nombres de producto son largos y
  // wrappean seguido) — aunque se le pase una posición explícita. Si cada
  // columna de la fila leyera "pdf.y" de nuevo después de dibujar el
  // nombre de la columna anterior, la 2da/3ra/4ta columna arrancaban más
  // abajo que la 1ra (efecto escalera — esto era el "desorden" real).
  // Por eso la posición Y de la fila se fija UNA sola vez por fila
  // (rowY) y se reutiliza para las 4 columnas, en vez de releer pdf.y en
  // cada vuelta del for.
  let rowY = pdf.y;
  for (let i = 0; i < items.length; i++) {
    const col = i % PDF_GALERIA_COLS;
    if (col === 0) {
      if (rowY + filaAlto > pageBottom) {
        pdf.addPage();
        rowY = pdf.y;
      }
    }
    const it = items[i];
    const x = 50 + col * (cellW + PDF_GALERIA_GAP);
    const y = rowY;
    const imgBuffer = await descargarImagenPdf(it.imagen);
    if (imgBuffer) {
      // "cover" recorta la foto para llenar el cuadrado manteniendo la
      // proporción (como object-fit:cover en la web). Antes se pasaba
      // width+height a secas, que en pdfkit ESTIRA la imagen a la fuerza a
      // esas dimensiones si no es cuadrada — eso deformaba las fotos.
      try { pdf.image(imgBuffer, x, y, { cover: [cellW, cellW], align: 'center', valign: 'center' }); } catch (e) {
        pdf.rect(x, y, cellW, cellW).strokeColor('#e2e0db').stroke();
      }
    } else {
      pdf.rect(x, y, cellW, cellW).strokeColor('#e2e0db').stroke();
    }
    // Los nombres de producto vienen tal cual de Tiendanube y suelen ser
    // largos; sin height+ellipsis el texto se desbordaba del alto fijo de
    // la fila (PDF_GALERIA_NOMBRE_ALTO) y se pisaba con la fila siguiente
    // de fotos — con esto se trunca prolijo con "…" y cada fila mide
    // siempre lo mismo.
    pdf.fillColor('#000').fontSize(8).text(it.producto || '', x, y + cellW + 6, {
      width: cellW, height: PDF_GALERIA_NOMBRE_ALTO, align: 'center', ellipsis: true
    });
    pdf.fillColor('#000');

    if (col === PDF_GALERIA_COLS - 1 || i === items.length - 1) {
      rowY = y + filaAlto + 8;
      pdf.y = rowY;
    }
  }
  pdf.moveDown(0.4);
}

function dibujarEncabezadoTabla(pdf, soloCantidades) {
  const y0 = pdf.y;
  pdf.fontSize(9).fillColor('#555');
  pdf.text('Producto', PDF_COL_PRODUCTO_X, y0, { width: PDF_COL_PRODUCTO_W });
  pdf.text('Cantidad', PDF_COL_CANT_X, y0, { width: PDF_COL_CANT_W });
  if (!soloCantidades) {
    pdf.text('Precio unit.', PDF_COL_PRECIO_X, y0, { width: PDF_COL_PRECIO_W });
    pdf.text('Subtotal', PDF_COL_SUBTOTAL_X, y0, { width: PDF_COL_SUBTOTAL_W });
  }
  pdf.fillColor('#000');
  pdf.y = y0 + 14;
  pdf.moveDown(0.4);
  pdf.moveTo(50, pdf.y).lineTo(PDF_TABLE_RIGHT, pdf.y).strokeColor('#ddd').stroke();
  pdf.moveDown(0.3);
}

router.get('/pdf/:id', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const col = await getCotizacionesCollection();
    const doc = await col.findOne({ _id: new ObjectId(req.params.id), store_id: store.store_id });
    if (!doc) return res.status(404).json({ error: 'No encontrada.' });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="cotizacion-' + req.params.id + '.pdf"');

    const vistaSimple = req.query.vista === 'simple';

    const pdf = new PDFDocument({ margin: 50 });
    pdf.pipe(res);

    dibujarMarca(pdf);

    pdf.fontSize(16).text(vistaSimple ? 'Presupuesto de obra — Llave en mano' : 'Presupuesto de obra', { align: 'left' });
    pdf.moveDown(0.3);
    pdf.fontSize(10).fillColor('#555')
      .text('Fecha: ' + new Date(doc.fecha).toLocaleDateString('es-AR') + (doc.tipoObraNombre ? '  ·  Tipo de obra: ' + doc.tipoObraNombre : ''));
    pdf.fillColor('#000');
    pdf.moveDown(0.8);

    if (doc.cliente) pdf.fontSize(11).text('Cliente: ' + doc.cliente);
    if (doc.direccion) pdf.fontSize(11).text('Dirección: ' + doc.direccion);
    pdf.moveDown(0.6);

    const o = doc.obra || {};
    const datosObraTxt = descripcionObra(o);
    if (datosObraTxt) pdf.fontSize(10).fillColor('#555').text(datosObraTxt);
    pdf.fillColor('#000');
    pdf.moveDown(1);

    if (vistaSimple) {
      pdf.fontSize(10).fillColor('#555').text(
        'Provisión de materiales y mano de obra necesarios para la ejecución de la obra detallada, llave en mano.',
        { width: PDF_TABLE_RIGHT - 50 }
      );
      pdf.fillColor('#000');
      pdf.moveDown(1);
      await dibujarGaleriaLlaveEnMano(pdf, doc.items);
      pdf.moveDown(0.8);
      pdf.fontSize(16).text('Total: ' + moneyPdf(doc.total), { align: 'right' });
    } else {
      dibujarEncabezadoTabla(pdf, !!doc.soloCantidades);

      const pageBottom = pdf.page.height - pdf.page.margins.bottom;

      for (const it of (doc.items || [])) {
        const imgBuffer = await descargarImagenPdf(it.imagen);

        let notaCantidad = '';
        if (it.unidadObra) {
          notaCantidad = it.cantidadObra + ' ' + it.unidadObra + (it.desperdicioPct ? ' (+' + it.desperdicioPct + '% desp.)' : '');
        }
        const envaseTxt = (it.envase || 'unidad') + (Number(it.paquetesNecesarios) === 1 ? '' : '(s)');
        const cantTexto = it.paquetesNecesarios + ' ' + envaseTxt;

        // Medir antes de dibujar, para saber cuánto ocupa la fila y si hace
        // falta pasar de página.
        pdf.fontSize(8.5);
        const hRubro = pdf.heightOfString(it.rubro || '', { width: PDF_COL_PRODUCTO_W });
        pdf.fontSize(10);
        const hNombre = pdf.heightOfString(it.producto || '', { width: PDF_COL_PRODUCTO_W });
        const hProductoCol = hRubro + hNombre + 2;

        pdf.fontSize(10);
        const hCant = pdf.heightOfString(cantTexto, { width: PDF_COL_CANT_W });
        pdf.fontSize(8);
        const hNota = notaCantidad ? pdf.heightOfString(notaCantidad, { width: PDF_COL_CANT_W }) : 0;
        const hCantCol = hCant + (hNota ? hNota + 2 : 0);

        const filaAlto = Math.max(PDF_IMG_W, hProductoCol, hCantCol, 14);

        if (pdf.y + filaAlto > pageBottom) {
          pdf.addPage();
          dibujarEncabezadoTabla(pdf, !!doc.soloCantidades);
        }

        const y0 = pdf.y;

        if (imgBuffer) {
          // Mismo motivo que en la galería llave-en-mano: "cover" recorta
          // manteniendo la proporción en vez de estirar la foto a un
          // cuadrado (width+height a secas la deforma si no es cuadrada).
          try { pdf.image(imgBuffer, PDF_IMG_X, y0, { cover: [PDF_IMG_W, PDF_IMG_W], align: 'center', valign: 'center' }); } catch (e) { /* formato no soportado, seguimos sin foto */ }
        } else {
          pdf.rect(PDF_IMG_X, y0, PDF_IMG_W, PDF_IMG_W).strokeColor('#e2e0db').stroke();
        }

        pdf.fillColor('#888').fontSize(8.5).text(it.rubro || '', PDF_COL_PRODUCTO_X, y0, { width: PDF_COL_PRODUCTO_W });
        pdf.fillColor('#000').fontSize(10).text(it.producto || '', PDF_COL_PRODUCTO_X, y0 + hRubro + 2, { width: PDF_COL_PRODUCTO_W });

        pdf.fillColor('#000').fontSize(10).text(cantTexto, PDF_COL_CANT_X, y0, { width: PDF_COL_CANT_W });
        if (notaCantidad) {
          pdf.fillColor('#888').fontSize(8).text(notaCantidad, PDF_COL_CANT_X, y0 + hCant + 2, { width: PDF_COL_CANT_W });
        }
        pdf.fillColor('#000');

        if (!doc.soloCantidades) {
          pdf.fontSize(10).text(moneyPdf(it.precioUnitario), PDF_COL_PRECIO_X, y0, { width: PDF_COL_PRECIO_W });
          pdf.fontSize(10).text(moneyPdf(it.subtotal), PDF_COL_SUBTOTAL_X, y0, { width: PDF_COL_SUBTOTAL_W });
        }

        pdf.y = y0 + filaAlto + 10;
      }

      pdf.moveDown(0.4);
      pdf.moveTo(50, pdf.y).lineTo(PDF_TABLE_RIGHT, pdf.y).strokeColor('#ddd').stroke();
      pdf.moveDown(0.5);

      pdf.fontSize(10);
      if (doc.soloCantidades) {
        if (doc.total) pdf.fontSize(13).text('Total: ' + moneyPdf(doc.total), { align: 'right' });
      } else {
        pdf.text('Subtotal productos: ' + moneyPdf(doc.totalProductos), { align: 'right' });
        if (doc.totalManoObra) pdf.text('Mano de obra: ' + moneyPdf(doc.totalManoObra), { align: 'right' });
        pdf.fontSize(13).text('Total: ' + moneyPdf(doc.total), { align: 'right' });
      }
    }

    if (doc.formasPago && doc.formasPago.length) {
      pdf.moveDown(0.8);
      pdf.fontSize(10).fillColor('#555').text('Formas de pago', { align: 'right' });
      pdf.fillColor('#000');
      doc.formasPago.forEach((fp) => {
        const signo = fp.tipo === 'recargo' ? '+' : '-';
        pdf.fontSize(10).text(
          fp.nombre + (fp.porcentaje ? ' (' + signo + fp.porcentaje + '%)' : '') + ': ' + moneyPdf(fp.total),
          { align: 'right' }
        );
      });
    }

    // ---------- Simulación de piso con IA (antes / después) ----------
    // Todas las simulaciones guardadas que tengan las dos fotos (antes y
    // después) van juntas, apiladas en la misma sección — antes se les
    // daba una página aparte a cada una (aunque entraran varias en una
    // sola hoja), y quedaba un PDF larguísimo para 2 o 3 simulaciones.
    // Ahora solo se pasa de página cuando ya no entra otra fila más,
    // igual que hace la tabla de ítems más arriba. Las simulaciones
    // guardadas antes de agregar el campo "antes" solo tienen el
    // resultado, así que se omiten de este comparativo en vez de mostrar
    // un "antes" vacío.
    const simulacionesConAntes = (doc.simulaciones || []).filter((s) => s && s.imagen && s.antes);
    if (simulacionesConAntes.length) {
      const anchoDisponible = PDF_TABLE_RIGHT - 50;
      const anchoImg = (anchoDisponible - 16) / 2; // dos fotos lado a lado, 16pt de separación
      const altoImg = anchoImg * 0.55;

      const dibujarEncabezadoSimulaciones = (continuacion) => {
        dibujarMarca(pdf);
        pdf.moveDown(0.3);
        pdf.fontSize(14).fillColor('#000').text('Simulaciones de piso con IA' + (continuacion ? ' (continuación)' : ''), { align: 'left' });
        pdf.fillColor('#000');
        pdf.moveDown(0.6);
      };

      pdf.addPage();
      dibujarEncabezadoSimulaciones(false);
      const pageBottomSim = pdf.page.height - pdf.page.margins.bottom;

      for (const sim of simulacionesConAntes) {
        pdf.fontSize(10);
        const hNombre = sim.producto ? pdf.heightOfString(sim.producto, { width: anchoDisponible }) : 0;
        // Nombre (si hay) + espacio + las dos fotos + etiqueta "Antes/Después"
        // + margen antes de la fila siguiente, con un margen de sobra.
        const filaAlto = hNombre + (hNombre ? 6 : 0) + altoImg + 15 + 18;

        if (pdf.y + filaAlto > pageBottomSim) {
          pdf.addPage();
          dibujarEncabezadoSimulaciones(true);
        }

        if (sim.producto) {
          pdf.fontSize(10).fillColor('#000').text(sim.producto, { width: anchoDisponible });
          pdf.moveDown(0.2);
        }

        const yImgs = pdf.y;
        const antesBuf = dataUrlABuffer(sim.antes);
        const despuesBuf = dataUrlABuffer(sim.imagen);

        if (antesBuf) {
          try { pdf.image(antesBuf, 50, yImgs, { fit: [anchoImg, altoImg], align: 'center', valign: 'center' }); } catch (e) { /* formato no soportado, seguimos sin foto */ }
        }
        if (despuesBuf) {
          try { pdf.image(despuesBuf, 50 + anchoImg + 16, yImgs, { fit: [anchoImg, altoImg], align: 'center', valign: 'center' }); } catch (e) { /* formato no soportado, seguimos sin foto */ }
        }

        pdf.fontSize(9).fillColor('#888');
        pdf.text('Antes', 50, yImgs + altoImg + 6, { width: anchoImg, align: 'center' });
        pdf.text('Después', 50 + anchoImg + 16, yImgs + altoImg + 6, { width: anchoImg, align: 'center' });
        pdf.fillColor('#000');
        pdf.y = yImgs + altoImg + 9 + 18;
      }
    }

    pdf.end();
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Link público al PDF de una cotización (para copiar / mandar al cliente):
// /api/cotizador/pdf/:id pide login, así que el cliente no lo puede abrir.
// Este crea (o reutiliza) un token y el cliente entra por GET /c/:token, sin
// sesión, solo al PDF de ESA cotización (con la vista que se eligió).
router.post('/link-publico/:id', async (req, res) => {
  try {
    const store = await getStoreFromQuery(req);
    const col = await getCotizacionesCollection();
    let oid;
    try { oid = new ObjectId(req.params.id); } catch (e) { return res.status(400).json({ error: 'id inválido' }); }
    const doc = await col.findOne({ _id: oid, store_id: store.store_id });
    if (!doc) return res.status(404).json({ error: 'No encontrada.' });
    const vista = (req.query.vista || (req.body && req.body.vista)) === 'simple' ? 'simple' : '';
    const db = await getDb();
    const filtro = { tipo: 'cotizacion', docId: oid, storeId: store.store_id, vista };
    let link = await db.collection('links_publicos').findOne(filtro);
    if (!link) {
      link = Object.assign({ token: require('crypto').randomBytes(24).toString('hex'), createdAt: new Date(), creadoPor: (req.usuario && req.usuario.nombre) || '' }, filtro);
      await db.collection('links_publicos').insertOne(link);
    }
    res.json({ token: link.token });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Sin sesión: se monta en server.js como GET /c/:token.
router.servirLinkPublico = async (req, res) => {
  try {
    const token = String(req.params.token || '');
    if (!/^[0-9a-f]{48}$/.test(token)) return res.status(404).send('Link inválido');
    const db = await getDb();
    const link = await db.collection('links_publicos').findOne({ token, tipo: 'cotizacion' });
    if (!link) return res.status(404).send('Link inválido o vencido');
    const layer = router.stack.find((l) => l.route && l.route.path === '/pdf/:id' && l.route.methods.get);
    if (!layer) return res.status(404).send('Documento no disponible');
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const fake = Object.create(req);
    fake.params = { id: String(link.docId) };
    fake.query = { store_id: String(link.storeId), vista: link.vista || '' };
    res.set('X-Robots-Tag', 'noindex, nofollow');
    await handler(fake, res);
  } catch (e) { if (!res.headersSent) res.status(500).send('No se pudo generar el PDF'); }
};

// Empuja precios a la tienda REAL de Tiendanube (2/10/2026, pedido de
// Mato: "ponele un botón para cuando quiero que mi tiendanube se
// sincronice con esa lista lo pueda hacer" — la lista con fórmula
// 'cf_x_bulto' se calcula sola en la app, pero el precio que ve el
// cliente en la tienda no se actualiza solo; esto es lo que lo empuja,
// a demanda, cuando Mato aprieta el botón).
//
// `preciosPorSku` es un Map sku (tal cual está cargado en el producto,
// sin tocar mayúsculas) -> precio numérico ya calculado. Se trae UNA
// sola vez todo el catálogo de la tienda real (paginado, igual que
// fetchAllProducts) para armar un índice sku(minúscula) -> variante, y
// recién ahí se hace un PUT por variante que realmente cambió de precio
// — así no se gasta la cuota de llamadas a la API en variantes que ya
// están al día. `onProgreso(procesados, total)` (opcional) se llama cada
// tanto para que el que llama pueda ir actualizando el progreso de un
// job, igual que en los imports.
//
// Nunca tira por un producto puntual que falle (SKU no encontrado en la
// tienda, error de red, respuesta de error de la API): esos casos quedan
// contados en el resultado para mostrar un resumen, aunque el resto haya
// salido bien. Si falta la configuración de la tienda (sin
// TIENDA_REAL_STORE_ID o sin token), ahí sí tira, porque no hay nada que
// sincronizar.
// Trae la tienda real configurada (con su token) y arma el índice sku
// (minúscula) -> {productId, variantId, precioActual} de TODO su catálogo
// — una sola pasada paginada, compartida por sincronizarPreciosTiendanube
// y obtenerPreciosTiendanubePorSku (recuperación, ver más abajo).
async function obtenerIndiceSkuTiendanube() {
  const storeId = process.env.TIENDA_REAL_STORE_ID;
  if (!storeId) {
    const e = new Error('No hay una tienda de Tiendanube configurada (falta TIENDA_REAL_STORE_ID).');
    e.status = 400;
    throw e;
  }
  const store = await getStoreById(storeId);
  if (!store || !store.access_token) {
    const e = new Error('La tienda de Tiendanube configurada no tiene un token de acceso válido.');
    e.status = 400;
    throw e;
  }
  const productosTienda = await fetchAllProducts(store.store_id, store.access_token, 'id,handle,variants'); // solo lo necesario: mucho más liviano y rápido
  const indice = new Map();
  for (const p of productosTienda) {
    if (!p.variants) continue;
    for (const v of p.variants) {
      if (!v.sku) continue;
      indice.set(String(v.sku).trim().toLowerCase(), {
        productId: p.id,
        handle: nombreLocalizado(p.handle) || '',
        variantId: v.id,
        precioActual: parseFloat(v.price)
      });
    }
  }
  return { store, indice };
}

// Recuperación de precios (2/10/2026): un bug de parseo de números ya
// corregido (ver importExport.js, convertirValorImport) hizo que varios
// imports de la lista Consumidor Final guardaran el precio VACÍO en vez
// del valor real para cualquier precio de 4+ cifras — eso dejó
// `producto.precio` en null para buena parte del catálogo. La tienda
// real de Tiendanube nunca se tocó con ese bug (la sincronización hacia
// Tiendanube solo empuja precios que SÍ están cargados acá, nunca
// vacíos), así que sus precios actuales sirven de respaldo para
// recuperar lo perdido. Devuelve un Map sku(tal cual vino del catálogo
// de Tiendanube, en MAYÚSCULAS para matchear con nuestro SKU) -> precio.
async function obtenerPreciosTiendanubePorSku() {
  const { indice } = await obtenerIndiceSkuTiendanube();
  const porSku = new Map();
  for (const [skuMin, ref] of indice.entries()) {
    if (Number.isFinite(ref.precioActual)) porSku.set(skuMin.toUpperCase(), ref.precioActual);
  }
  return porSku;
}

async function sincronizarPreciosTiendanube(preciosPorSku, onProgreso, piezasPorSku) {
  const { store, indice } = await obtenerIndiceSkuTiendanube();

  const resultado = { actualizados: 0, sinCambios: 0, noEncontrados: 0, errores: [], rendimientos: 0 };
  let procesados = 0;
  const total = preciosPorSku.size;
  for (const [sku, precio] of preciosPorSku.entries()) {
    procesados++;
    const ref = indice.get(String(sku).trim().toLowerCase());
    // Rendimiento de la calculadora de la ficha = "unidades por bulto" del producto (m² que cubre cada unidad de venta). Un solo criterio para todos.
    const rend = piezasPorSku && piezasPorSku.get(String(sku).trim().toLowerCase());
    if (ref && rend && rend.cobertura > 0) {
      try {
        const col = await getRendimientosCollection();
        const _id = store.store_id + '_' + ref.productId;
        const ant = await col.findOne({ _id });
        const igual = ant && Math.abs(parseFloat(ant.cobertura) - rend.cobertura) < 1e-9 && (ant.envase || 'caja') === rend.envase;
        if (!igual) {
          const doc = { store_id: store.store_id, product_id: parseInt(ref.productId, 10), tipo: 'm2', cobertura: rend.cobertura, envase: rend.envase };
          if (ref.handle) doc.handle = String(ref.handle).toLowerCase();
          await col.updateOne({ _id }, { $set: doc }, { upsert: true });
          resultado.rendimientos++;
        }
      } catch (e) { resultado.errores.push({ sku, detalle: 'Rendimiento: ' + e.message }); }
    }
    if (!ref) {
      resultado.noEncontrados++;
    } else if (Number.isFinite(precio) && ref.precioActual != null && Math.abs(ref.precioActual - precio) < 0.005) {
      resultado.sinCambios++;
    } else if (Number.isFinite(precio)) {
      try {
        // Tiendanube limita las escrituras (429): ritmo parejo y reintento esperando lo que pida la tienda
        let r = null;
        for (let intento = 0; intento < 6; intento++) {
          await new Promise(x => setTimeout(x, 550));
          r = await fetch(
            API_BASE + '/' + store.store_id + '/products/' + ref.productId + '/variants/' + ref.variantId,
            { method: 'PUT', headers: apiHeaders(store.access_token), body: JSON.stringify({ price: String(precio) }) }
          );
          if (r.status !== 429) break;
          const reset = Number(r.headers.get('x-rate-limit-reset'));
          await new Promise(x => setTimeout(x, Math.min(Math.max(Number.isFinite(reset) ? reset : 0, 2000 * (intento + 1)), 15000)));
        }
        if (r.ok) {
          resultado.actualizados++;
        } else {
          const texto = await r.text().catch(() => '');
          resultado.errores.push({ sku, detalle: 'Tiendanube respondió ' + r.status + (texto ? (': ' + texto.slice(0, 200)) : '') });
        }
      } catch (e) {
        resultado.errores.push({ sku, detalle: e.message });
      }
    }
    if (onProgreso && (procesados % 10 === 0 || procesados === total)) {
      try { await onProgreso(procesados, total); } catch (e) { /* no debe frenar la sincronización */ }
    }
  }
  return resultado;
}

// Actualiza el precio de UN producto en la tienda (botón de la ficha). Devuelve { estado, anterior, nuevo }.
async function sincronizarPrecioTiendanubeUno(sku, precio) {
  const info = await buscarProductoTiendanubePorSku(sku);
  if (!info || !info.productId || !info.variantId) return { estado: 'noEncontrado' };
  if (Number.isFinite(info.precio) && Math.abs(info.precio - precio) < 0.005) return { estado: 'sinCambios', anterior: info.precio, nuevo: precio, promo: info.promo };
  const store = await getStoreById(process.env.TIENDA_REAL_STORE_ID);
  let r = null;
  for (let intento = 0; intento < 4; intento++) {
    r = await fetch(API_BASE + '/' + store.store_id + '/products/' + info.productId + '/variants/' + info.variantId, { method: 'PUT', headers: apiHeaders(store.access_token), body: JSON.stringify({ price: String(precio) }) });
    if (r.status !== 429) break;
    await new Promise(x => setTimeout(x, 2000 * (intento + 1)));
  }
  if (!r.ok) { const t = await r.text().catch(() => ''); const e = new Error('Tiendanube respondió ' + r.status + (t ? ': ' + t.slice(0, 160) : '')); e.status = 502; throw e; }
  return { estado: 'actualizado', anterior: info.precio, nuevo: precio, promo: info.promo };
}

module.exports = router;
module.exports.sincronizarPrecioTiendanubeUno = sincronizarPrecioTiendanubeUno;
module.exports.m2PlacasDeSuperficie = m2PlacasDeSuperficie; // exportado para tests
module.exports.calcularCotizacion = calcularCotizacion; // exportado para tests
module.exports.buscarProductoTiendanubePorSku = buscarProductoTiendanubePorSku; // exportado para productos.js
module.exports.sincronizarPreciosTiendanube = sincronizarPreciosTiendanube; // exportado para productos.js
module.exports.obtenerPreciosTiendanubePorSku = obtenerPreciosTiendanubePorSku; // exportado para productos.js
module.exports.fetchAllProducts = fetchAllProducts; // exportado para tiendanubeVinculo.js
module.exports.getStoreById = getStoreById;
module.exports.API_BASE = API_BASE;
module.exports.apiHeaders = apiHeaders;
module.exports.nombreLocalizado = nombreLocalizado;
module.exports.productoPorSkuSistema = productoPorSkuSistema; // exportado para tests

module.exports.recomendarTablasCielo = recomendarTablasCielo; // exportado para tests
