require('dotenv').config();
const compartido = require('./compartido'); // catálogo compartido entre sucursales: va PRIMERO (parchea el driver)
const express = require('express');
const path = require('path');
const compression = require('compression');
const { MongoClient } = require('mongodb');

const app = express();
// Compresión gzip de todas las respuestas (2/10/2026, pedido de Mato:
// "optimizar todas las bases para que el sistema sea fluido y rápido
// desde cualquier dispositivo"): el catálogo real tiene ~20.000
// productos, y pantallas como "Nueva venta" traen esa lista entera sin
// paginar (necesario: cualquier producto tiene que poder buscarse al
// toque). Ese JSON es muy repetitivo (mismas claves una y otra vez), así
// que comprime altísimo — en la práctica baja varias veces el peso de la
// respuesta, lo que en una conexión de celular o WiFi floja es la
// diferencia entre notarse trabado o no. No tiene contras: el browser
// descomprime solo, es estándar en cualquier API.
app.use(compression());
app.use(require('./seguridadHeaders')); // HSTS, nosniff, CSP, anti-clickjacking (ver seguridadHeaders.js)
app.use((req, res, next) => { compartido.listo.then(() => next(), () => next()); });
// Límite subido a 30mb (30/9/2026): el import de módulos (Productos,
// Clientes, etc.) manda el Excel como base64 dentro del JSON, y el
// export real de Dux (catálogo completo, ~20.000 productos) ya pesa
// ~14mb en base64 — 15mb dejaba casi sin margen para catálogos así de
// grandes.
app.use(express.json({ limit: '30mb', verify: (req, res, buf) => { if (req.url && (req.url.startsWith('/api/leads/azuite/webhook') || req.url.startsWith('/api/bot/webhook'))) req.rawBody = buf; } })); // rawBody: el webhook de Azuite se firma sobre el cuerpo crudo
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api', require('./antiRepetido')); // mismo POST repetido (en curso o recién terminado) → misma respuesta, no se guarda dos veces
const auditoria = require('./auditoria');
app.use('/api', auditoria.middleware); // historial de cambios: quién hizo qué (ver auditoria.js)

const cotizadorRouter = require('./cotizador');
app.use('/api/cotizador', cotizadorRouter);


const obrasRouter = require('./obras');
app.use('/api/obras', obrasRouter);

const visitasRouter = require('./visitas');
app.use('/api/visitas', visitasRouter);

const usuariosRouter = require('./usuarios');
app.use('/api/usuarios', usuariosRouter);

const crmRouter = require('./crm');
app.use('/api/crm', crmRouter);
app.use('/api/leads', require('./leads'));
app.use('/api/bot', require('./bot'));
app.use('/api/mesa', require('./mesa'));

const costosRouter = require('./costos');
app.use('/api/costos', costosRouter);

const notificacionesRouter = require('./notificaciones');
app.use('/api/notificaciones', notificacionesRouter);

const productosRouter = require('./productos');
app.use('/api/productos', productosRouter);

const clientesRouter = require('./clientes');
app.use('/api/clientes', clientesRouter);

const proveedoresRouter = require('./proveedores');
app.use('/api/proveedores', proveedoresRouter);
// Importar listas de precios de proveedores (regla por proveedor: descuentos, márgenes, moneda, stock).
app.use('/api/proveedores-import', require('./proveedoresImport'));
app.use('/api/comparador-proveedores', require('./codigosProveedor'));

const stockRouter = require('./stock');
app.use('/api/stock', stockRouter);

const ventasRouter = require('./ventas');
app.use('/api/crm-import-historico', require('./crmImportHistorico'));
app.use('/api/unificar-vendedores', require('./unificarVendedores'));
app.use('/api/estado-migracion', require('./estadoMigracion'));
app.use('/api/unificar-clientes', require('./unificarClientes'));
app.use('/api/unificar-productos', require('./unificarProductos'));
app.use('/api/unificar-proveedores', require('./unificarProveedores'));
app.use('/api/unificar-catalogo', require('./unificarCatalogo'));
app.use('/api/tiendanube-vinculo', require('./tiendanubeVinculo'));
require('./tnStockAuto').iniciar(); // stock sistema → Tiendanube automático (ambos depósitos)
app.use('/api/mover-visitas', require('./moverVisitas'));
app.use('/api/reinicio-datos', require('./reinicioDatos'));
app.use('/api/espacio-db', require('./espacioDb'));
app.use('/api/ventas', ventasRouter);
app.get('/d/:token', ventasRouter.servirLinkPublico);
app.get('/c/:token', cotizadorRouter.servirLinkPublico); // PDF de cotización compartido por link (sin sesión)
const presupuestosRouter = require('./presupuestos');
app.use('/api/presupuestos', presupuestosRouter);

const comprasRouter = require('./compras');
app.use('/api/compras', comprasRouter);

app.use('/api/pedidos-proveedor', require('./pedidosProveedor'));
const gastosRouter = require('./gastos');
app.use('/api/gastos', gastosRouter);

const tesoreriaRouter = require('./tesoreria');
app.use('/api/tesoreria', tesoreriaRouter);
app.use('/api/financiera', require('./financiera'));
app.use('/api/correo', require('./correo'));
app.use('/api/resumen-diario', require('./resumenDiario'));
app.use('/api/integraciones', require('./integraciones'));
app.use('/api/migrar-fotos', require('./migrarFotos'));

// Mercado Pago (link de pago + Point), independiente de Tiendanube.
const mercadopagoRouter = require('./mercadopago');
app.use('/api/mercadopago', mercadopagoRouter);

// Tablero comercial (7/10/2026): embudo CRM -> visitas -> presupuestos -> ventas.
const tableroRouter = require('./tablero');
app.use('/api/tablero', tableroRouter);
// Tablero de facturación por sucursal (7/10/2026, pedido de Mato).
app.use('/api/facturacion', require('./facturacion'));
app.use('/api/informes', require('./informes'));
app.use('/api/consistencia', require('./consistencia'));
app.use('/api/auditoria', auditoria);
const backupRouter = require('./backup');
app.use('/api/backups', backupRouter); // copia diaria cifrada a Cloudinary (ver backup.js)
app.use('/api/sueldos', require('./sueldos'));
// Asistente IA del sistema + propuestas de mejora (17/10/2026, pedido de Mato).
app.use('/api/asistente', require('./asistente'));
app.use('/api/ia', require('./ia'));
// Asesores con IA (2/11/2026, pedido de Mato): conocimiento desde Google Drive y asesores de ventas, VL y administrador.
app.use('/api/asesores', require('./asesores'));

// Fiscal (5/10/2026): conexión con ARCA, facturación electrónica, libros de IVA.
const fiscalRouter = require('./fiscal');
app.use('/api/fiscal', fiscalRouter);

const API_BASE = 'https://api.tiendanube.com/v1';
const NAMESPACE = process.env.METAFIELD_NAMESPACE || 'calculadora_m2';
const KEY_COBERTURA = 'cobertura_m2_caja';
const KEY_TIPO = 'tipo_unidad';

// ---------- Mongo: una tienda por documento (store_id como _id) ----------

let mongoClient;
let mongoConectando = null;
async function getStoresCollection() {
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
  return mongoClient.db('calculadora_m2').collection('stores');
}

function normalizarDominio(url) {
  if (!url) return '';
  return url.replace(/^https?:\/\//, '').replace(/\/$/, '');
}

async function upsertStore(storeId, domain, accessToken) {
  const intentar = async () => {
    const col = await getStoresCollection();
    await col.updateOne(
      { _id: storeId },
      { $set: { store_id: storeId, domain: normalizarDominio(domain), access_token: accessToken } },
      { upsert: true }
    );
  };
  try {
    await intentar();
  } catch (err) {
    mongoClient = null; // fuerza reconexion
    await intentar();
  }
}

async function getStoreById(storeId) {
  const intentar = async () => {
    const col = await getStoresCollection();
    return col.findOne({ _id: parseInt(storeId, 10) });
  };
  try {
    return await intentar();
  } catch (err) {
    mongoClient = null;
    return await intentar();
  }
}

async function getStoreByDomain(domain) {
  const dominioLimpio = normalizarDominio(domain);
  const intentar = async () => {
    const col = await getStoresCollection();
    return col.findOne({ domain: dominioLimpio });
  };
  try {
    return await intentar();
  } catch (err) {
    mongoClient = null;
    return await intentar();
  }
}

async function listStores() {
  const intentar = async () => {
    const col = await getStoresCollection();
    return col.find({}).project({ store_id: 1, domain: 1, _id: 0 }).toArray();
  };
  try {
    return await intentar();
  } catch (err) {
    mongoClient = null;
    return await intentar();
  }
}

async function getRendimientosCollection() {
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
  return mongoClient.db('calculadora_m2').collection('rendimientos');
}

async function guardarRendimientoCache(storeId, productId, tipo, cobertura, handle, envase, asociados) {
  const intentar = async () => {
    const col = await getRendimientosCollection();
    const datos = { store_id: storeId, product_id: parseInt(productId, 10), tipo, cobertura };
    if (handle) datos.handle = String(handle).toLowerCase();
    if (envase) datos.envase = envase;
    if (asociados !== undefined) datos.asociados = asociados || '';
    await col.updateOne(
      { _id: storeId + '_' + productId },
      { $set: datos },
      { upsert: true }
    );
  };
  try {
    await intentar();
  } catch (err) {
    mongoClient = null;
    await intentar();
  }
}

async function getRendimientosDeTienda(storeId) {
  const intentar = async () => {
    const col = await getRendimientosCollection();
    return col.find({ store_id: storeId }).toArray();
  };
  try {
    return await intentar();
  } catch (err) {
    mongoClient = null;
    return await intentar();
  }
}

async function getRendimientoUno(storeId, productId) {
  const intentar = async () => {
    const col = await getRendimientosCollection();
    return col.findOne({ _id: storeId + '_' + productId });
  };
  try {
    return await intentar();
  } catch (err) {
    mongoClient = null;
    return await intentar();
  }
}

function apiHeaders(token) {
  return {
    Authorization: 'Bearer ' + token,
    'Content-Type': 'application/json',
    'User-Agent': process.env.USER_AGENT
  };
}

// Toma el store_id de la query (?store_id=123) y busca sus credenciales.
async function getStoreFromRequest(req) {
  const storeId = req.query.store_id;
  if (!storeId) {
    throw new Error('Falta el parametro store_id.');
  }
  const store = await getStoreById(storeId);
  if (!store) {
    throw new Error('Esa tienda no esta instalada todavia. Visita /install primero.');
  }
  return store;
}

// ---------- OAuth ----------

// Rutas de la app de la calculadora (Tiendanube): piden sesión del sistema con acceso a Productos (auditoría 3/11/2026: estaban abiertas
// y con el número de la tienda cualquiera podía cambiar productos de la tienda real). Quedan abiertas solo /install, /auth/callback y /public/*.
const authTN = [usuariosRouter.authUsuario, usuariosRouter.requiereAlgunModulo('productos')];

app.get('/install', (req, res) => {
  const url = 'https://www.tiendanube.com/apps/' + process.env.CLIENT_ID + '/authorize';
  res.redirect(url);
});

app.get('/auth/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).send('Falta el parametro code.');

  try {
    const response = await fetch('https://www.tiendanube.com/apps/authorize/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: process.env.CLIENT_ID,
        client_secret: process.env.CLIENT_SECRET,
        grant_type: 'authorization_code',
        code
      })
    });
    const data = await response.json();
    if (!data.access_token) {
      return res.status(400).json({ error: 'No se pudo obtener el token', detail: data });
    }

    const storeId = data.user_id;
    const accessToken = data.access_token;

    // Trae el dominio de la tienda para poder identificarla despues
    // desde el script del storefront (que solo conoce su propio dominio).
    const storeInfoResp = await fetch(API_BASE + '/' + storeId + '/store', {
      headers: apiHeaders(accessToken)
    });
    const storeInfo = await storeInfoResp.json();
    console.log('Respuesta de /store:', JSON.stringify(storeInfo));
    const domain = storeInfo.url || storeInfo.original_domain || storeInfo.domain || '';

    await upsertStore(storeId, domain, accessToken);

    // Activa el script en esta tienda (instalacion automatica no disponible)
    if (process.env.SCRIPT_ID) {
      try {
        await fetch(API_BASE + '/' + storeId + '/scripts', {
          method: 'POST',
          headers: apiHeaders(accessToken),
          body: JSON.stringify({
            script_id: parseInt(process.env.SCRIPT_ID, 10),
            query_params: '{}'
          })
        });
      } catch (e) {
        console.error('No se pudo activar el script automaticamente:', e.message);
      }
    }

    res.redirect('/instalada.html?store_id=' + storeId);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Por si una tienda ya se instalo antes de tener SCRIPT_ID configurado
app.get('/admin/activar-script', authTN, async (req, res) => {
  try {
    const { store_id, access_token } = await getStoreFromRequest(req);
    if (!process.env.SCRIPT_ID) {
      return res.status(400).json({ error: 'Falta la variable de entorno SCRIPT_ID' });
    }
    const response = await fetch(API_BASE + '/' + store_id + '/scripts', {
      method: 'POST',
      headers: apiHeaders(access_token),
      body: JSON.stringify({
        script_id: parseInt(process.env.SCRIPT_ID, 10),
        query_params: '{}'
      })
    });
    const result = await response.json();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Lista de tiendas instaladas (se conserva por compatibilidad) ----------

// Solo devuelve store_id y dominio. Lo piden también los usuarios que tienen únicamente el módulo Cotizador (si no, el cotizador les quedaba en blanco).
app.get('/api/stores', [usuariosRouter.authUsuario, usuariosRouter.requiereAlgunModulo('productos', 'cotizador')], async (req, res) => {
  try {
    const stores = await listStores();
    res.json(stores);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Diagnostico: permite corregir a mano el dominio de una tienda si
// la deteccion automatica fallo al instalar.
app.post('/admin/set-domain', authTN, async (req, res) => {
  try {
    const { store_id, domain } = req.body;
    if (!store_id || !domain) {
      return res.status(400).json({ error: 'Falta store_id o domain' });
    }
    await upsertStore(parseInt(store_id, 10), domain, (await getStoreById(store_id)).access_token);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Metafields ----------

async function getMetafieldValue(storeId, token, productId, key) {
  const response = await fetch(
    API_BASE + '/' + storeId + '/metafields/products?owner_id=' + productId +
      '&namespace=' + NAMESPACE + '&key=' + key,
    { headers: apiHeaders(token) }
  );
  const list = await response.json();
  if (Array.isArray(list) && list.length > 0) {
    return { id: list[0].id, value: list[0].value };
  }
  return null;
}

async function saveMetafieldValue(storeId, token, productId, key, value) {
  const existing = await getMetafieldValue(storeId, token, productId, key);
  if (existing) {
    return fetch(API_BASE + '/' + storeId + '/metafields/' + existing.id, {
      method: 'PUT',
      headers: apiHeaders(token),
      body: JSON.stringify({ value: String(value) })
    }).then((r) => r.json());
  }
  return fetch(API_BASE + '/' + storeId + '/metafields', {
    method: 'POST',
    headers: apiHeaders(token),
    body: JSON.stringify({
      namespace: NAMESPACE,
      key: key,
      value: String(value),
      owner_id: parseInt(productId, 10),
      owner_resource: 'Product'
    })
  }).then((r) => r.json());
}

async function fetchAllProducts(storeId, accessToken) {
  let todos = [];
  let page = 1;
  while (true) {
    const response = await fetch(
      API_BASE + '/' + storeId + '/products?per_page=200&page=' + page + '&fields=id,name,variants,handle,categories',
      { headers: apiHeaders(accessToken) }
    );
    const pagina = await response.json();
    if (!Array.isArray(pagina) || pagina.length === 0) break;
    todos = todos.concat(pagina);
    if (pagina.length < 200) break; // ultima pagina
    page++;
  }
  return todos;
}

// ---------- Campo personalizado en la ficha de Tiendanube ----------
// Crea (una vez por tienda) un campo "Rendimiento por caja" que aparece
// en la ficha del producto dentro del admin de Tiendanube, para que
// quien carga el producto pueda completarlo ahi sin entrar al panel viejo.

const NOMBRE_CAMPO = 'Rendimiento por caja';

async function getOrCreateCustomFieldId(store) {
  const col = await getRendimientosCollection();
  const cacheKey = 'customfield_' + store.store_id;

  const cached = await col.findOne({ _id: cacheKey });
  if (cached && cached.field_id) return cached.field_id;

  // Busca si ya existe (por si se creo en una instalacion anterior)
  const listResp = await fetch(API_BASE + '/' + store.store_id + '/products/custom-fields', {
    headers: apiHeaders(store.access_token)
  });
  const existentes = await listResp.json();
  if (Array.isArray(existentes)) {
    const encontrado = existentes.find((f) => f.name === NOMBRE_CAMPO);
    if (encontrado) {
      await col.updateOne({ _id: cacheKey }, { $set: { field_id: encontrado.id } }, { upsert: true });
      return encontrado.id;
    }
  }

  // No existe: lo crea
  const createResp = await fetch(API_BASE + '/' + store.store_id + '/products/custom-fields', {
    method: 'POST',
    headers: apiHeaders(store.access_token),
    body: JSON.stringify({
      name: NOMBRE_CAMPO,
      description: 'Cuantos m2 (o ml/litros) rinde una caja de este producto',
      value_type: 'numeric',
      read_only: false,
      values: []
    })
  });
  const creado = await createResp.json();
  if (creado && creado.id) {
    await col.updateOne({ _id: cacheKey }, { $set: { field_id: creado.id } }, { upsert: true });
    return creado.id;
  }
  return null;
}

// Lee el valor del campo personalizado para un producto puntual.
async function leerCampoPersonalizado(store, productId) {
  try {
    const fieldId = await getOrCreateCustomFieldId(store);
    if (!fieldId) return null;

    const resp = await fetch(
      API_BASE + '/' + store.store_id + '/products/' + productId + '/custom-fields',
      { headers: apiHeaders(store.access_token) }
    );
    const campos = await resp.json();
    if (!Array.isArray(campos)) return null;

    const campo = campos.find((c) => c.id === fieldId);
    if (!campo || campo.value === null || campo.value === undefined || campo.value === '') return null;

    const valor = parseFloat(String(campo.value).replace(',', '.'));
    return (!isNaN(valor) && valor > 0) ? valor : null;
  } catch (e) {
    return null;
  }
}

// Endpoint para crear el campo a mano si hiciera falta
app.get('/admin/crear-campo', authTN, async (req, res) => {
  try {
    const store = await getStoreFromRequest(req);
    const fieldId = await getOrCreateCustomFieldId(store);
    res.json({ ok: !!fieldId, field_id: fieldId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Recorre todos los productos y baja el valor del campo personalizado
// "Rendimiento por caja" de los que lo tengan cargado en Tiendanube.
app.get('/admin/sincronizar-campos', authTN, async (req, res) => {
  try {
    const store = await getStoreFromRequest(req);
    const fieldId = await getOrCreateCustomFieldId(store);
    if (!fieldId) return res.status(500).json({ error: 'No se pudo obtener el campo personalizado' });

    // Trae de una todos los productos que tienen valor en ese campo
    const resp = await fetch(
      API_BASE + '/' + store.store_id + '/products/custom-fields/' + fieldId + '/owners',
      { headers: apiHeaders(store.access_token) }
    );
    const data = await resp.json();
    const productos = (data && data.products) ? data.products : [];

    const rendimientos = await getRendimientosDeTienda(store.store_id);
    const yaConfigurados = {};
    rendimientos.forEach((r) => {
      if (r.cobertura) yaConfigurados[r.product_id] = r;
    });

    let actualizados = 0, omitidos = 0;

    for (const p of productos) {
      const valor = parseFloat(String(p.value).replace(',', '.'));
      if (!valor || valor <= 0) { omitidos++; continue; }

      const existente = yaConfigurados[p.id];
      // No pisa lo que ya este configurado con otro valor desde el admin
      if (existente && parseFloat(existente.cobertura) === valor) { omitidos++; continue; }

      const info = await fetch(
        API_BASE + '/' + store.store_id + '/products/' + p.id + '?fields=id,handle',
        { headers: apiHeaders(store.access_token) }
      ).then((r) => r.json()).catch(() => null);

      const handle = info && info.handle
        ? (info.handle.es || Object.values(info.handle)[0])
        : null;

      await guardarRendimientoCache(
        store.store_id, p.id,
        existente ? existente.tipo : 'm2',
        valor, handle,
        existente ? existente.envase : 'caja',
        undefined
      );
      actualizados++;
    }

    res.json({ ok: true, actualizados, omitidos, total: productos.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Productos ----------

app.get('/api/products', authTN, async (req, res) => {
  try {
    const { store_id, access_token } = await getStoreFromRequest(req);
    const products = await fetchAllProducts(store_id, access_token);
    const rendimientos = await getRendimientosDeTienda(store_id);
    const porProductId = {};
    rendimientos.forEach((r) => { porProductId[r.product_id] = r; });

    const conCobertura = products.map((p) => {
      const cache = porProductId[p.id];
      return {
        id: p.id,
        name: p.name && (p.name.es || Object.values(p.name)[0]),
        sku: p.variants && p.variants[0] ? p.variants[0].sku : '',
        handle: p.handle && (p.handle.es || Object.values(p.handle)[0]),
        categoria: (p.categories && p.categories.length)
          ? p.categories.map(function (c) {
              return c.name && (c.name.es || Object.values(c.name)[0]);
            }).filter(Boolean).join(' / ')
          : '',
        cobertura: cache ? { value: cache.cobertura } : null,
        tipo: cache ? { value: cache.tipo } : null,
        envase: cache && cache.envase ? { value: cache.envase } : null,
        asociados: cache && cache.asociados ? { value: cache.asociados } : null
      };
    });

    res.json(conCobertura);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Version rapida para carga masiva: guarda SOLO en el cache de Mongo,
// sin sincronizar con Tiendanube (evita miles de llamadas a su API
// cuando se importan catalogos grandes por Excel). El boton "Guardar"
// individual de la tabla si sincroniza ambos lados.
app.post('/api/bulto-cache/:productId', authTN, async (req, res) => {
  try {
    const storeId = req.query.store_id;
    if (!storeId) return res.status(400).json({ error: 'Falta store_id' });

    const productId = req.params.productId;
    const { cobertura, tipo, handle, envase, asociados } = req.body;

    const tiposValidos = ['m2', 'ml', 'litro', 'unidad'];
    if (!tipo || tiposValidos.indexOf(tipo) === -1) {
      return res.status(400).json({ error: 'Tipo de unidad invalido' });
    }
    const coberturaFinal = tipo === 'unidad' ? 1 : parseFloat(cobertura);
    if (!coberturaFinal || coberturaFinal <= 0) {
      return res.status(400).json({ error: 'Rendimiento invalido' });
    }

    await guardarRendimientoCache(parseInt(storeId, 10), productId, tipo, coberturaFinal, handle, envase, asociados);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bulto/:productId', authTN, async (req, res) => {
  try {
    const { store_id, access_token } = await getStoreFromRequest(req);
    const productId = req.params.productId;
    const { cobertura, tipo, handle, envase, asociados } = req.body;

    const tiposValidos = ['m2', 'ml', 'litro', 'unidad'];
    if (!tipo || tiposValidos.indexOf(tipo) === -1) {
      return res.status(400).json({ error: 'Tipo de unidad invalido' });
    }
    const coberturaFinal = tipo === 'unidad' ? 1 : parseFloat(cobertura);
    if (!coberturaFinal || coberturaFinal <= 0) {
      return res.status(400).json({ error: 'Rendimiento invalido' });
    }

    await saveMetafieldValue(store_id, access_token, productId, KEY_COBERTURA, coberturaFinal);
    await saveMetafieldValue(store_id, access_token, productId, KEY_TIPO, tipo);
    await guardarRendimientoCache(store_id, productId, tipo, coberturaFinal, handle, envase, asociados);

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Endpoint PUBLICO liviano para la grilla de categoria: devuelve
// handle + rendimiento de todos los productos configurados de la
// tienda, sin golpear la API de Tiendanube (todo sale del cache).
const _catalogoTnCache = new Map();
async function catalogoTiendaCache(store) {
  const c = _catalogoTnCache.get(store.store_id);
  if (c && Date.now() - c.t < 600000) return c.datos;
  const datos = [];
  for (let page = 1; page < 60; page++) {
    const r = await fetch(API_BASE + '/' + store.store_id + '/products?per_page=200&page=' + page + '&fields=id,handle,description', { headers: apiHeaders(store.access_token) });
    const pagina = await r.json();
    if (!Array.isArray(pagina) || !pagina.length) break;
    pagina.forEach((p) => {
      const h = p.handle && typeof p.handle === 'object' ? (p.handle.es || Object.values(p.handle)[0] || '') : String(p.handle || '');
      datos.push({ id: p.id, handle: h.toLowerCase(), piezasM2: piezasPorM2Desc(p.description) });
    });
    if (pagina.length < 200) break;
  }
  _catalogoTnCache.set(store.store_id, { t: Date.now(), datos });
  return datos;
}
app.get('/public/catalogo-precios', async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  try {
    const domain = req.query.domain;
    if (!domain) throw new Error('Falta el parametro domain.');

    const store = await getStoreByDomain(domain);
    if (!store) throw new Error('Dominio no reconocido: ' + domain);

    const rendimientos = await getRendimientosDeTienda(store.store_id);
    const productos = rendimientos
      .filter((r) => r.handle && r.tipo !== 'unidad')
      .map((r) => ({ handle: String(r.handle).toLowerCase(), coberturaCaja: parseFloat(r.cobertura), tipoUnidad: r.tipo, envase: r.envase || 'caja' }));

    // La grilla antes solo mostraba el precio por m2 de los productos con rendimiento guardado Y con handle guardado. Se completa con
    // lo que se puede deducir de la tienda (cache de 10 min): (a) rendimientos guardados sin handle, (b) productos cuya descripción dice
    // "Nº de piezas por m2: N" (la ficha ya los calculaba, pero nunca se guardaban, así que la grilla no los veía).
    try {
      const tn = await catalogoTiendaCache(store);
      const yaEstan = new Set(productos.map((x) => x.handle));
      const porId = new Map(rendimientos.map((r) => [String(r.product_id), r]));
      tn.forEach((t) => {
        if (!t.handle || yaEstan.has(t.handle)) return;
        const r = porId.get(String(t.id));
        if (r && r.tipo !== 'unidad' && parseFloat(r.cobertura) > 0) { productos.push({ handle: t.handle, coberturaCaja: parseFloat(r.cobertura), tipoUnidad: r.tipo, envase: r.envase || 'caja' }); yaEstan.add(t.handle); }
        else if (!r && t.piezasM2 > 0) { productos.push({ handle: t.handle, coberturaCaja: 1 / t.piezasM2, tipoUnidad: 'm2', envase: 'malla' }); yaEstan.add(t.handle); }
      });
    } catch (e) { /* si Tiendanube no responde, se devuelve lo guardado */ }

    res.json({ productos });
  } catch (err) {
    res.status(500).json({ productos: [], error: err.message });
  }
});

// ---------- Endpoint publico consultado por storefront.js ----------
// El script no sabe su store_id, pero si su propio dominio
// (window.location.hostname), asi que buscamos la tienda por dominio.

// Igual que /public/bulto/:productId, pero busca por handle (la parte
// de la URL) en vez de por ID de producto. Usado por storefront.js
// porque el objeto LS.product no esta disponible de forma confiable
// en todas las fichas de esta tienda.
app.get('/public/bulto-handle/:handle', async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  try {
    const domain = req.query.domain;
    if (!domain) throw new Error('Falta el parametro domain.');

    const store = await getStoreByDomain(domain);
    if (!store) throw new Error('Dominio no reconocido: ' + domain);

    const handleBuscado = String(req.params.handle).toLowerCase();
    const intentar = async () => {
      const col = await getRendimientosCollection();
      // Busca por handle normalizado; el fallback con regex cubre
      // registros viejos guardados antes de normalizar a minusculas.
      let doc = await col.findOne({ store_id: store.store_id, handle: handleBuscado });
      if (!doc) {
        doc = await col.findOne({
          store_id: store.store_id,
          handle: { $regex: '^' + handleBuscado.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', $options: 'i' }
        });
      }
      return doc;
    };
    let cache;
    try {
      cache = await intentar();
    } catch (err) {
      mongoClient = null;
      cache = await intentar();
    }

    // Si el producto no esta configurado en nuestra base, intentamos
    // leer el campo personalizado "Rendimiento por caja" que se carga
    // directamente en la ficha del producto en Tiendanube.
    // Rendimiento guardado que en realidad es "piezas por m2" (ej. 11 en vez de 0,0909): se corrige una sola vez.
    if (!cache || !cache.cobertura) {
      const productoTn = await buscarProductoPorHandle(store, handleBuscado);
      if (productoTn) {
        let valorCampo = await leerCampoPersonalizado(store, productoTn.id);
        let envaseAuto = 'caja';
        if (!valorCampo) {
          // Sin dato cargado a mano: si la ficha dice "Nº de piezas por m2: N" (mallas, mosaicos, venta por pieza),
          // el rendimiento por unidad de venta es 1/N m². Así el precio aparece sin pasos extra al importar.
          const pz = piezasPorM2Desc(productoTn.description);
          if (pz > 0 && pz < 5000) { valorCampo = String(1 / pz); envaseAuto = 'malla'; }
        }
        if (valorCampo) {
          // Lo guarda en el cache para no volver a consultarlo (lo calculado desde la descripción NO se guarda: solo se lee)
          if (envaseAuto === 'caja') await guardarRendimientoCache(
            store.store_id, productoTn.id, 'm2', valorCampo, handleBuscado, envaseAuto, undefined
          );
          return res.json({
            coberturaCaja: parseFloat(String(valorCampo).replace(',', '.')),
            tipoUnidad: 'm2',
            envase: envaseAuto,
            asociados: []
          });
        }
      }
    }

    const asociados = cache && cache.asociados
      ? await resolverAsociados(store, cache.asociados)
      : [];

    res.json({
      coberturaCaja: cache ? parseFloat(cache.cobertura) : null,
      tipoUnidad: cache ? cache.tipo : null,
      envase: cache && cache.envase ? cache.envase : 'caja',
      asociados: asociados
    });
  } catch (err) {
    res.status(500).json({ coberturaCaja: null, tipoUnidad: null, envase: 'caja', asociados: [], error: err.message });
  }
});

// Convierte el texto "SKU:rendimiento|SKU:rendimiento" en una lista de
// productos reales, buscando cada SKU en la API de Tiendanube.
// Cachea el resultado por SKU en Mongo para no repetir llamadas.
async function resolverAsociados(store, textoAsociados) {
  const partes = String(textoAsociados).split('|').map((s) => s.trim()).filter(Boolean);
  const resultado = [];

  for (const parte of partes) {
    const idx = parte.lastIndexOf(':');
    if (idx === -1) continue;
    const sku = parte.slice(0, idx).trim();
    const rinde = parseFloat(parte.slice(idx + 1).trim());
    if (!sku || !rinde || rinde <= 0) continue;

    try {
      const info = await buscarProductoPorSku(store, sku);
      if (info) {
        resultado.push({
          sku: sku,
          rinde: rinde,
          nombre: info.nombre,
          precio: info.precio,
          url: info.url,
          variant_id: info.variant_id,
          imagen: info.imagen
        });
      }
    } catch (e) {
      // Si falla la busqueda de un SKU, seguimos con los demas
    }
  }

  return resultado;
}

// "Nº de piezas por m2: 11" en la descripción de la ficha → 11 (0 si no figura). Acepta string o {es:..}.
function piezasPorM2Desc(d) {
  const txt = (d && typeof d === 'object' ? (d.es || Object.values(d)[0] || '') : String(d || '')).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const mm = txt.match(/piezas\s+por\s+m(?:2|²)\s*:?\s*(\d+(?:[.,]\d+)?)/i);
  const pz = mm ? parseFloat(mm[1].replace(',', '.')) : 0;
  return pz > 0 && pz < 5000 ? pz : 0;
}

function esDeMallas(pt) {
  return !!(pt && Array.isArray(pt.categories) && pt.categories.some(c => /malla/i.test(JSON.stringify(c && c.name || ''))));
}

async function buscarProductoPorHandle(store, handle) {
  try {
    const resp = await fetch(
      API_BASE + '/' + store.store_id + '/products?handle=' + encodeURIComponent(handle) + '&fields=id,handle,description,categories',
      { headers: apiHeaders(store.access_token) }
    );
    const productos = await resp.json();
    if (Array.isArray(productos) && productos.length) return productos[0];
    return null;
  } catch (e) {
    return null;
  }
}

async function buscarProductoPorSku(store, sku) {
  const col = await getRendimientosCollection();
  const cacheKey = 'skucache_' + store.store_id + '_' + sku.toLowerCase();

  const cached = await col.findOne({ _id: cacheKey });
  if (cached && cached.info) return cached.info;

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
      if (v.sku && String(v.sku).toLowerCase() === sku.toLowerCase()) {
        const handle = p.handle && (p.handle.es || Object.values(p.handle)[0]);
        const info = {
          nombre: p.name && (p.name.es || Object.values(p.name)[0]),
          precio: v.price ? parseFloat(v.price) : null,
          url: handle ? '/productos/' + handle + '/' : null,
          variant_id: v.id,
          imagen: p.images && p.images[0] ? p.images[0].src : null
        };
        await col.updateOne({ _id: cacheKey }, { $set: { info } }, { upsert: true });
        return info;
      }
    }
  }
  return null;
}

app.get('/public/bulto/:productId', async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  try {
    const domain = req.query.domain;
    if (!domain) throw new Error('Falta el parametro domain.');

    const store = await getStoreByDomain(domain);
    if (!store) throw new Error('Dominio no reconocido: ' + domain);

    const cache = await getRendimientoUno(store.store_id, req.params.productId);
    res.json({
      coberturaCaja: cache ? parseFloat(cache.cobertura) : null,
      tipoUnidad: cache ? cache.tipo : null
    });
  } catch (err) {
    res.status(500).json({ coberturaCaja: null, tipoUnidad: null, error: err.message });
  }
});

const PORT = process.env.PORT || 8000;
app.listen(PORT, () => console.log('Corriendo en puerto ' + PORT));
setTimeout(() => { try { require('./presupuestos').ponerAlDiaEstadosVisitas().catch(e => console.log('estados visitas:', e.message)); } catch (e) { console.log('estados visitas:', e.message); } }, 20000);
backupRouter.iniciarProgramador(); // copia diaria de la base (solo actúa si BACKUP_CLAVE y Cloudinary están configurados)

// Limpieza única (8/10/2026, pedido de Mato): se sacó la tienda online y la importación de fotos
// de Tiendanube; se borran de la base las fotos importadas y las fichas de tienda para liberar
// espacio (la base gratis de Atlas tiene 512 MB). Borrar funciona aunque la base esté llena.
// Si no existen las colecciones, no hace nada.
(async () => {
  try {
    await getStoresCollection();
    const db = mongoClient.db('calculadora_m2');
    for (const nombre of ['tienda_imagenes', 'productos_tienda']) {
      const hay = await db.listCollections({ name: nombre }, { nameOnly: true }).toArray();
      if (hay.length) { await db.collection(nombre).drop(); console.log('Limpieza: colección ' + nombre + ' borrada.'); }
    }
  } catch (e) { console.error('Limpieza de tienda:', e.message); }
})();
