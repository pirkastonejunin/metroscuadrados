// ---------------------------------------------------------------------------
// Portales de proveedores (13/10/2026, pedido de Mato: "cuando cargo desde la ficha del proveedor, quiero poder
// acceder a través de un login y que se me actualicen los precios y costos").
//
// Un conector por portal. Cada uno sabe iniciar sesión y devolver la lista como filas
//   { fila, codigo, nombre, precio, stock, stockCelda, moneda }
// que después pasan por la MISMA regla de importación que una lista en Excel (descuentos, IVA, márgenes por lista de
// precios, stock, alertas). El usuario y la clave se guardan cifrados (AES-256-GCM) en la ficha del proveedor.
//
// Conectores:
//   - maxipiso: catálogo mayorista de https://www.maxipiso.com.ar (Next.js + NextAuth con usuario/clave y, si la cuenta lo
//     tiene activado, código de verificación en dos pasos). Lista completa por la API pública del propio catálogo,
//     /api/catalogo/todos, con la sesión iniciada.
// ---------------------------------------------------------------------------
const crypto = require('crypto');

function err(status, message) { return Object.assign(new Error(message), { status }); }

// ---- cifrado de las credenciales guardadas
function claveDeCifrado() {
  const base = process.env.ARCA_SECRETO || process.env.MONGODB_URI;
  if (!base) throw err(500, 'Falta ARCA_SECRETO (o MONGODB_URI) en el servidor para cifrar las credenciales.');
  return crypto.scryptSync(String(base), 'piedranegra-portales-v1', 32);
}
function cifrar(texto) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', claveDeCifrado(), iv);
  const ct = Buffer.concat([c.update(String(texto), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join('.');
}
function descifrar(valor) {
  const p = String(valor || '').split('.');
  if (p.length !== 4 || p[0] !== 'v1') throw err(500, 'La clave guardada del portal no tiene un formato válido: volvé a cargarla.');
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', claveDeCifrado(), Buffer.from(p[1], 'base64'));
    d.setAuthTag(Buffer.from(p[2], 'base64'));
    return Buffer.concat([d.update(Buffer.from(p[3], 'base64')), d.final()]).toString('utf8');
  } catch (e) {
    throw err(500, 'No se pudo descifrar la clave guardada del portal (cambió el secreto del servidor): volvé a cargarla.');
  }
}

// ---- código de dos pasos (TOTP, RFC 6238) por si el portal lo exige
function base32Decode(s) {
  const alf = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const limpio = String(s || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const ch of limpio) bits += alf.indexOf(ch).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
function codigoTotp(secretoBase32, ahora) {
  const key = base32Decode(secretoBase32);
  if (!key.length) throw err(400, 'El secreto del código de dos pasos no es válido.');
  const contador = Math.floor((ahora || Date.now()) / 1000 / 30);
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(contador));
  const h = crypto.createHmac('sha1', key).update(buf).digest();
  const off = h[h.length - 1] & 0xf;
  const n = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(n % 1000000).padStart(6, '0');
}

// ---- pequeño manejo de cookies (el portal usa cookies de sesión de NextAuth)
function nuevaJarra() {
  const m = new Map();
  return {
    guardar(res) {
      const lista = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const c of lista) {
        const par = c.split(';')[0]; const i = par.indexOf('=');
        if (i > 0) { const k = par.slice(0, i).trim(), v = par.slice(i + 1).trim(); if (v === '' || /expires=Thu, 01 Jan 1970/i.test(c)) m.delete(k); else m.set(k, v); }
      }
    },
    cabecera() { return [...m.entries()].map(([k, v]) => `${k}=${v}`).join('; '); },
    tiene(re) { return [...m.keys()].some(k => re.test(k)); }
  };
}

async function pedirJson(url, opts, jarra, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs || 30000);
  try {
    const headers = Object.assign({ 'User-Agent': 'Mozilla/5.0 (compatible; MetrosCuadrados/1.0)', Accept: 'application/json' }, (opts && opts.headers) || {});
    const c = jarra.cabecera(); if (c) headers.Cookie = c;
    const res = await fetch(url, Object.assign({}, opts, { headers, signal: ctl.signal, redirect: 'manual' }));
    jarra.guardar(res);
    return res;
  } catch (e) {
    if (e.name === 'AbortError') throw err(504, 'El portal del proveedor tardó demasiado en responder.');
    throw err(502, 'No se pudo conectar con el portal del proveedor: ' + (e.cause && e.cause.code ? e.cause.code : e.message));
  } finally { clearTimeout(t); }
}

// Las listas de un portal pueden mezclar monedas (ej. Maxipiso: casi todo en USD y algunos productos en ARS) y la regla del proveedor tiene UNA.
// Las filas en otra moneda se convierten con la cotización del dólar (la misma que usa el resto del sistema) en vez de quedar "sin precio".
// Si no hay cotización cargada, la fila queda sin precio con el motivo en el nombre.
function enMonedaDeLaRegla(f, monedaRegla, cotizacion, ignorarMoneda) {
  const m = f.moneda || monedaRegla;
  // ignorarMoneda: el portal informa mal la moneda de algunos productos (ej. Maxipiso marca "ARS" un deck que vale USD 43): se toma siempre la de la regla.
  if (ignorarMoneda) return Object.assign(f, { moneda: monedaRegla });
  if (m === monedaRegla || f.precio == null) return f;
  const cot = Number(cotizacion);
  if (!(cot > 0) || !['ARS', 'USD'].includes(m) || !['ARS', 'USD'].includes(monedaRegla)) return Object.assign(f, { precio: null, nombre: f.nombre + ' — en ' + m + ', la lista está configurada en ' + monedaRegla + (cot > 0 ? '' : ' y no hay cotización del dólar cargada') });
  const precio = monedaRegla === 'USD' ? f.precio / cot : f.precio * cot;
  return Object.assign(f, { precio: Math.round(precio * 1e6) / 1e6, precioOriginal: f.precio, monedaOriginal: m, moneda: monedaRegla });
}

// ---------------------------------------------------------------- Maxipiso
const MAXIPISO_BASE = process.env.MAXIPISO_URL || 'https://www.maxipiso.com.ar';

async function loginMaxipiso(cred) {
  const jarra = nuevaJarra();
  const intentar = async (totp) => {
    const r1 = await pedirJson(MAXIPISO_BASE + '/api/auth/csrf', {}, jarra);
    if (!r1.ok) throw err(502, 'El portal de Maxipiso no respondió al iniciar sesión (' + r1.status + ').');
    const { csrfToken } = await r1.json();
    const body = new URLSearchParams({ csrfToken, email: cred.usuario, password: cred.clave, totp: totp || '', json: 'true', callbackUrl: MAXIPISO_BASE + '/catalogo' });
    const r2 = await pedirJson(MAXIPISO_BASE + '/api/auth/callback/credentials', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() }, jarra);
    let url = r2.headers.get('location') || '';
    if (!url) { try { const j = await r2.clone().json(); url = (j && j.url) || ''; } catch (e) { /* sin cuerpo */ } }
    const m = /[?&]error=([^&]+)/.exec(url);
    return m ? decodeURIComponent(m[1]) : null;
  };
  let error = await intentar('');
  if (error === 'TOTP_REQUIRED') {
    if (!cred.totpSecreto) throw err(400, 'Maxipiso pide el código de verificación en dos pasos y no hay un secreto de dos pasos cargado para este proveedor. Cargalo en la ficha (o pedile a Maxipiso un usuario sin dos pasos para el sistema).');
    error = await intentar(codigoTotp(cred.totpSecreto));
  }
  if (error) {
    if (/TOTP|CredentialsSignin|Invalid/i.test(error)) throw err(400, 'Maxipiso rechazó el usuario o la clave guardados. Revisalos en la ficha del proveedor.');
    throw err(400, 'Maxipiso no dejó iniciar sesión (' + error + ').');
  }
  const rs = await pedirJson(MAXIPISO_BASE + '/api/auth/session', {}, jarra);
  const ses = rs.ok ? await rs.json().catch(() => null) : null;
  if (!ses || !ses.user) throw err(400, 'Maxipiso no dejó iniciar sesión: revisá el usuario y la clave guardados.');
  return jarra;
}

function monedaDe(texto) {
  const t = String(texto == null ? '' : texto).trim().toLowerCase().replace(/\s/g, '');
  if (!t) return null;
  if (/^(u\$?s|us\$|uss|usd|u\$d|dolar|dólar)/.test(t)) return 'USD';
  if (t === '$' || t === 'ars' || t === 'arg$' || t === 'pesos') return 'ARS';
  return null;
}
function numero(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; }

// Una fila por producto: pisos / porcelanatos / revestimientos / decks se cotizan por m² (precioM2), maderas y accesorios por su precio.
// Fotos del producto: el catálogo las trae en algún campo de imagen (nombre exacto no garantizado): se buscan todos los campos
// cuyo nombre sugiera imagen y se toman las direcciones http(s) o relativas; las relativas se completan con el dominio del portal.
function imagenesDeProducto(p, base) {
  const urls = [];
  const agregar = (v) => {
    if (!v) return;
    if (typeof v === 'string' && v.includes('|')) { v.split('|').forEach(agregar); return; } // Maxipiso: varias fotos separadas por " | "
    if (typeof v === 'string') { const s = v.trim(); if (/^https?:\/\//i.test(s)) urls.push(s); else if (/^\/[^\s]+\.(jpe?g|png|webp|gif)(\?.*)?$/i.test(s)) urls.push((base || '') + '/_next/image?url=' + encodeURIComponent(s) + '&w=1920&q=75'); return; } // rutas cortas (/25267-1.jpg): el sitio (Next.js) las sirve por su optimizador de imágenes
    if (Array.isArray(v)) { v.forEach(agregar); return; }
    if (typeof v === 'object') { agregar(v.url || v.src || v.secure_url || v.path || v.imagen || v.image); }
  };
  for (const k of Object.keys(p || {})) { if (/(imagen|image|foto|img|thumb|galeria|gallery|picture)/i.test(k)) agregar(p[k]); }
  return [...new Set(urls)].slice(0, 8);
}
function camposImagen(p) { return Object.keys(p || {}).filter(k => /(imagen|image|foto|img|thumb|galeria|gallery|picture)/i.test(k)); }

// m² por caja (unidades por bulto): se busca un campo numérico cuyo nombre hable de m² y de caja/bulto/pack, o de cobertura. Si no hay uno
// reconocible devuelve null (nunca se inventa); GET /portal/muestra muestra los campos reales para ajustar.
const RE_M2_CAJA = /(m2|m²|metros?|mts?).{0,12}(caja|bulto|pack|paquete|pallet)|(caja|bulto|pack|paquete).{0,12}(m2|m²|metros?|mts?)|cobertura|rendimiento/i;
function bultoDeProducto(p) {
  // Maxipiso: "base" = m² que cubre una caja (viene como "2.26 m2" con baseUm "m2"); además precioCaja = precioM2 × m² por caja, que sirve de control.
  const base = parseFloat(String(p.base == null ? '' : p.base).replace(',', '.'));
  const baseEsM2 = /m2|m²/i.test(String(p.baseUm || p.base || ''));
  if (baseEsM2 && base > 0 && base < 1000) return { campo: 'base', valor: Math.round(base * 1000) / 1000 };
  // Otras "bases": en revestimientos/tablas viene como "Base Tabla" (baseTabla, base_tabla…) con un valor en m² ("0.35 m²")
  for (const k of Object.keys(p || {})) {
    if (!/^base/i.test(k) || /um$|unidad/i.test(k) || k === 'base') continue;
    const v = String(p[k] == null ? '' : p[k]); const n = parseFloat(v.replace(',', '.'));
    const um = String(p[k + 'Um'] || p[k + 'Unidad'] || '');
    if (n > 0 && n < 1000 && (/m2|m²/i.test(v) || /m2|m²/i.test(um) || !/[a-z]/i.test(v))) return { campo: k, valor: Math.round(n * 1000) / 1000 };
  }
  const pc = numero(p.precioCaja), pm = numero(p.precioM2);
  if (pc && pm) { const r = Math.round(pc / pm * 1000) / 1000; if (r > 0 && r < 1000) return { campo: 'precioCaja / precioM2', valor: r }; }
  const cand = Object.keys(p || {}).filter(k => RE_M2_CAJA.test(k) && !/precio|costo|stock|total|pallet/i.test(k));
  for (const k of cand) { const n = numero(p[k]); if (n > 0 && n < 1000) return { campo: k, valor: n }; }
  return null;
}
// Descripción para Tiendanube a partir de lo que trae el catálogo (7/11/2026): texto libre si el catálogo lo tiene (descripción, detalle,
// características…) y datos técnicos por campo (medidas, espesor, terminación, color, piezas por caja, cobertura y peso por caja…).
// Una línea por dato ("Medidas: 60 x 60 cm"); el HTML lo arma descripcionHtml de la publicación. Los nombres de campo del catálogo no
// están garantizados: se reconocen por palabras clave y lo que no se encuentra simplemente no se escribe (nunca se inventa).
const RE_TEXTO_LIBRE = /^(descripcion|descripcionlarga|description|detalle|detalles|caracteristicas|observaciones|ficha|resumen|texto)$/i;
const DATOS_TECNICOS = [
  [/^(formato|medida|medidas|dimension|dimensiones|tamano|tamanio)$/i, 'Medidas'],
  [/^(espesor|grosor)$/i, 'Espesor'],
  [/^(acabado|terminacion|superficie|textura)$/i, 'Terminación'],
  [/^(color|tono|tonalidad)$/i, 'Color'],
  [/^(linea|coleccion|serie|diseno)$/i, 'Línea'],
  [/^(piezasporcaja|piezascaja|cantidadporcaja|piezas|pzaporcaja)$/i, 'Piezas por caja'],
  [/^(aplicacion|uso|ambiente|ambientes|destino)$/i, 'Aplicable en'],
  [/^(pei|resistenciaabrasion|absorcion|rectificado|antideslizante|clasificacion|origen|calidad)$/i, null]
];
function limpiarTexto(v) { return String(v == null ? '' : v).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim(); }
function descripcionDeProducto(p) {
  const lineas = [], visto = new Set();
  const poner = (et, v) => { const t = limpiarTexto(v); if (!t || t.length > 300 || /^(null|undefined|0|-)$/i.test(t)) return; const l = et ? et + ': ' + t : t; if (!visto.has(l.toLowerCase())) { visto.add(l.toLowerCase()); lineas.push(l); } };
  for (const k of Object.keys(p || {})) {
    const v = p[k]; if (v == null || typeof v === 'object') continue;
    const kk = k.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]/g, '');
    if (RE_TEXTO_LIBRE.test(kk)) { limpiarTexto(v).split('\n').map(x => x.trim()).filter(Boolean).slice(0, 12).forEach(x => poner('', x.slice(0, 300))); continue; }
    for (const [re, et] of DATOS_TECNICOS) if (re.test(kk)) { poner(et || k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase()), v); break; }
  }
  const b = bultoDeProducto(p); if (b && b.valor) poner('Cobertura por caja', b.valor + ' m²');
  const pc = numero(p.pesoCaja); if (pc) poner('Peso por caja', pc + ' kg');
  return lineas.join('\n');
}
function filaDeProductoMaxipiso(p, i) {
  const precio = numero(p.precioM2) || numero(p.precio);
  const unidad = numero(p.precioM2) ? 'm²' : (p.unidadMedida || 'unidad');
  const nombre = [p.tipoProducto || p._tablaLabel, p.nombre, p.codigo, p.marca].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  const stock = Number(p.stock);
  const b = bultoDeProducto(p);
  return { fila: i + 1, descripcion: descripcionDeProducto(p), pesoCaja: numero(p.pesoCaja), porM2: !!numero(p.precioM2), bulto: b ? b.valor : null, imagenes: imagenesDeProducto(p, MAXIPISO_BASE), codigo: String(p.sku == null ? '' : p.sku).trim(), nombre: nombre + ' (' + unidad + ')', precio, moneda: monedaDe(p.moneda), stock: Number.isFinite(stock) ? stock : null, stockCelda: p.stock, categoria: p._tabla, rubroPortal: String(p._tablaLabel || p.tipoProducto || '').trim(), marca: String(p.marca || '').trim() };
}

async function filasMaxipiso(cred, opciones) {
  const jarra = await loginMaxipiso(cred);
  const productos = [];
  const lote = 100;
  const vistos = new Set();
  let total = null;
  // (18/11/2026) Antes se cortaba apenas una página traía menos de 100: si el portal entrega menos por página (o repite alguno), faltaban artículos.
  // Ahora se avanza por lo que realmente llegó, se corta cuando una página no trae nada nuevo (o al llegar al total que informe el portal) y se descartan repetidos.
  for (let skip = 0, paginas = 0; paginas < 300; paginas++) {
    const r = await pedirJson(`${MAXIPISO_BASE}/api/catalogo/todos?take=${lote}&skip=${skip}&sortBy=relevancia`, {}, jarra, 45000);
    if (r.status === 401 || r.status === 403) throw err(400, 'Maxipiso cerró la sesión mientras se leía el catálogo. Probá de nuevo.');
    if (!r.ok) throw err(502, 'El catálogo de Maxipiso respondió con un error (' + r.status + ').');
    const j = await r.json().catch(() => null);
    const lista = j && j.success && j.data && Array.isArray(j.data.productos) ? j.data.productos : null;
    if (!lista) throw err(502, 'El catálogo de Maxipiso devolvió un formato inesperado: puede haber cambiado el sitio.');
    const d = j.data;
    const t = [d.total, d.totalProductos, d.count, d.totalCount, d.totalItems, d.pagination && d.pagination.total].map(Number).find(x => Number.isFinite(x) && x > 0);
    if (t) total = t;
    let nuevos = 0;
    for (const x of lista) {
      const clave = String(x.id != null ? x.id : (x.sku != null ? x.sku : JSON.stringify(x).slice(0, 80)));
      if (vistos.has(clave)) continue;
      vistos.add(clave); productos.push(x); nuevos++;
    }
    skip += lista.length;
    if (!lista.length || !nuevos || (total && productos.length >= total)) break;
  }
  if (!productos.length) throw err(502, 'El catálogo de Maxipiso vino vacío.');
  const monedaRegla = (opciones && opciones.moneda) || 'USD';
  const todas = productos.map(filaDeProductoMaxipiso);
  const sinCodigo = todas.filter(f => !f.codigo);
  if (sinCodigo.length) console.warn('[maxipiso] ' + sinCodigo.length + ' artículo(s) del catálogo vienen sin SKU y no se importan: ' + sinCodigo.slice(0, 5).map(f => f.nombre).join(' | '));
  const out = todas.filter(f => f.codigo).map(f => {
    // La regla del proveedor tiene UNA moneda: las filas en otra moneda no se pueden calcular y quedan "sin precio".
    return enMonedaDeLaRegla(f, monedaRegla, opciones && opciones.cotizacion, opciones && opciones.ignorarMoneda);
  });
  out.sinCodigo = sinCodigo.length;
  return out;
}

// Diagnóstico: qué campos trae el catálogo y cuáles se reconocen como fotos (para verificar el conector sin adivinar).
async function muestraMaxipiso(cred, sku) {
  const jarra = await loginMaxipiso(cred);
  let lista = [];
  if (sku) { // un SKU puntual: se recorre el catálogo hasta encontrarlo
    for (let skip = 0; skip < 5000 && !lista.length; skip += 100) {
      const r = await pedirJson(`${MAXIPISO_BASE}/api/catalogo/todos?take=100&skip=${skip}&sortBy=relevancia`, {}, jarra, 45000);
      const j = await r.json().catch(() => null); const pag = j && j.data && Array.isArray(j.data.productos) ? j.data.productos : [];
      lista = pag.filter(p => String(p.sku == null ? '' : p.sku).trim() === String(sku).trim());
      if (pag.length < 100) break;
    }
  } else {
    const r = await pedirJson(`${MAXIPISO_BASE}/api/catalogo/todos?take=3&skip=0&sortBy=relevancia`, {}, jarra, 45000);
    const j = await r.json().catch(() => null);
    lista = j && j.data && Array.isArray(j.data.productos) ? j.data.productos : [];
  }
  const corto = v => (v && typeof v === 'object') ? JSON.stringify(v).slice(0, 200) : (typeof v === 'string' ? v.slice(0, 200) : v);
  return lista.map(p => ({ sku: p.sku, nombre: p.nombre, campos: Object.keys(p), valores: Object.fromEntries(Object.keys(p).map(k => [k, corto(p[k])])), camposImagen: camposImagen(p), descripcion: descripcionDeProducto(p), imagenes: imagenesDeProducto(p, MAXIPISO_BASE), m2PorCaja: bultoDeProducto(p) }));
}

// ---------------------------------------------------------------- Vigorita (antes WooCommerce, desde 17/11/2026 Salesforce)
// https://vigorita.com.ar es una tienda WordPress + WooCommerce. El catálogo sale de la Store API pública
// (/wp-json/wc/store/v1/products) con la sesión del cliente iniciada (mi-cuenta). Datos que se leen:
//   precio: prices.price en centavos (currency_minor_unit); la moneda y la unidad NO vienen en la API: salen de las
//   etiquetas del producto ("u$s" / "pesos", "por m2" / "por unidad"). Peso y m² por unidad salen de los atributos.
const VIGORITA_BASE = process.env.VIGORITA_URL || 'https://vigorita.com.ar';

function decodificarHtml(t) {
  return String(t == null ? '' : t).replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&ldquo;|&rdquo;/g, '"').replace(/\s+/g, ' ').trim();
}
function numeroEs(texto) { // "0,3124 m2" / "4,9000 kg" / "1.250,50" → número
  const m = /-?\d[\d.]*(?:,\d+)?/.exec(String(texto == null ? '' : texto)); if (!m) return null;
  const n = Number(m[0].replace(/\./g, '').replace(',', '.')); return Number.isFinite(n) && n > 0 ? n : null;
}
function atributoDe(p, re) {
  const a = (p.attributes || []).find(x => re.test(String(x.name || '').trim()));
  return a && a.terms && a.terms[0] ? decodificarHtml(a.terms[0].name) : '';
}
function filaDeProductoVigorita(p, i) {
  const tags = (p.tags || []).map(t => String(t.name || '').trim().toLowerCase());
  const porM2 = tags.some(t => /^por\s*m(2|²)$/.test(t));
  const moneda = tags.some(t => /^(u\$s|us\$|usd|u\$d|dolares|dólares)$/.test(t)) ? 'USD' : (tags.includes('pesos') || tags.includes('ars') ? 'ARS' : null);
  const pr = p.prices || {};
  const menor = Number.isFinite(Number(pr.currency_minor_unit)) ? Number(pr.currency_minor_unit) : 2;
  const crudo = numero(pr.regular_price) || numero(pr.price);
  const precio = crudo ? Math.round(crudo / Math.pow(10, menor) * 10000) / 10000 : null;
  const m2Unidad = numeroEs(atributoDe(p, /^m\s*2 por unidad$|^m²\s*por unidad$|^m2 por caja$|^m²\s*por caja$/i));
  const peso = numeroEs(atributoDe(p, /^peso$/i)) || numeroEs(atributoDe(p, /^peso de (caja|display)$/i));
  const imagenes = (p.images || []).map(x => String(x.src || '').split('?')[0]).filter(Boolean);
  const unidad = porM2 ? 'm²' : 'unidad';
  const cat = (p.categories || []).map(c => decodificarHtml(c.name)).filter(Boolean);
  return { fila: i + 1, pesoCaja: peso, porM2, bulto: porM2 ? m2Unidad : null, imagenes, codigo: String(p.sku || '').trim(), nombre: decodificarHtml(p.name) + ' (' + unidad + ')', precio, moneda, stock: null, stockCelda: p.is_in_stock === false ? 'Sin existencias' : 'Hay existencias', categoria: cat.join(' / '), url: p.permalink || null };
}

// (17/11/2026) Vigorita cambió de portal: ahora es una tienda Salesforce (www.vigorita.com.ar) y los precios mayoristas
// son públicos (sin usuario ni clave). Se lee así: lista por categoría (product-search), ficha de cada producto (campos
// ProductCode, M2PorCaja__c, PesoDeLaCaja__c, imágenes) y precios por lista (apex getPricesByPricebook: Transferencia,
// E-cheqs 90/150 días, cuotas). El precio que se importa es el de "Transferencia".
const VIGORITA_SF = 'https://www.vigorita.com.ar';
const VIGORITA_STORE = '0ZEPm0000002WwfOAE';
const VIGORITA_PRECIOS_APEX = '@udd/01pPm000008a1A6';
async function sfJson(url, opts, intentos, cookie) {
  const max = intentos || 3;
  for (let n = 0; n < max; n++) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 30000);
    try {
      const r = await fetch(url, Object.assign({}, opts, { headers: Object.assign({ 'User-Agent': 'Mozilla/5.0 (compatible; MetrosCuadrados/1.0)', Accept: 'application/json' }, cookie ? { Cookie: cookie } : {}, (opts && opts.headers) || {}), signal: ctl.signal }));
      if (r.ok) return await r.json();
      if (r.status < 500 && r.status !== 429) throw err(502, 'El portal de Vigorita respondió con un error (' + r.status + ').');
    } catch (e) {
      if (e && e.status) throw e;
      if (n === max - 1) throw err(502, 'No se pudo conectar con el portal de Vigorita: ' + (e.cause && e.cause.code ? e.cause.code : e.message));
    } finally { clearTimeout(t); }
    await new Promise(r => setTimeout(r, 800 * (n + 1)));
  }
  throw err(502, 'El portal de Vigorita no respondió.');
}
async function enLotes(lista, cuantos, fn) {
  const out = new Array(lista.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(cuantos, lista.length) }, async () => { while (i < lista.length) { const k = i++; out[k] = await fn(lista[k], k); } }));
  return out;
}
// Inicio de sesión (18/11/2026): el portal usa un servicio interno (LoginFormController.loginGetPageRefUrl) que devuelve una dirección de acceso;
// al visitarla se activan las cookies de la sesión. Con la sesión, el servicio de precios devuelve las listas (sin sesión viene vacío).
async function loginVigoritaSF(cred) {
  const jarra = nuevaJarra();
  const r1 = await pedirJson(`${VIGORITA_SF}/webruntime/api/apex/execute?language=es&asGuest=true&htmlEncode=false`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ namespace: 'applauncher', classname: 'LoginFormController', method: 'loginGetPageRefUrl', isContinuation: false, params: { username: cred.usuario, password: cred.clave, startUrl: '/' }, cacheable: false }) }, jarra);
  const j = await r1.json().catch(() => null);
  const url = j && typeof j.returnValue === 'string' ? j.returnValue : '';
  if (!r1.ok || !/^https?:\/\//i.test(url) && !url.startsWith('/')) throw err(400, 'Vigorita rechazó el usuario o la clave guardados. Revisalos en la ficha del proveedor.');
  let destino = url.startsWith('/') ? VIGORITA_SF + url : url;
  for (let salto = 0; salto < 8 && destino; salto++) {
    const rr = await pedirJson(destino, { headers: { Accept: 'text/html' } }, jarra);
    const loc = rr.headers.get('location');
    if (!loc || rr.status < 300 || rr.status > 399) break;
    destino = /^https?:/i.test(loc) ? loc : new URL(loc, destino).toString();
  }
  // Ya con la sesión: el portal da el token de seguridad (CSRF) en el módulo "user"; los pedidos de precios lo exigen (sin él responden 401).
  const ru = await pedirJson(`${VIGORITA_SF}/webruntime/module/@app/user`, { headers: { Accept: '*/*' } }, jarra);
  const txt = ru.ok ? await ru.text() : '';
  const m = /return\s*(\{[\s\S]*?\})\s*;?\s*\}\s*\)/.exec(txt);
  let usuario = null; try { usuario = m ? JSON.parse(m[1]) : null; } catch (e) { usuario = null; }
  if (!usuario || usuario.isGuest !== false || !usuario.csrfToken) throw err(400, 'Vigorita rechazó el usuario o la clave guardados (no se pudo iniciar sesión). Revisalos en la ficha del proveedor.');
  return { cookie: jarra.cabecera(), csrf: usuario.csrfToken };
}
async function leerCatalogoVigoritaSF(maxProductos, cred) {
  const base = `${VIGORITA_SF}/services/data/v62.0/commerce/webstores/${VIGORITA_STORE}`;
  const post = (body) => sfJson(base + '/search/product-search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const raiz = await post({ searchTerm: 'a', page: 0, pageSize: 1, includePrices: false });
  const cats = ((raiz.categories && raiz.categories.children) || []).map(c => c.category).filter(c => c && c.id && !/^muestras$/i.test(c.name)); // las muestras no se revenden
  if (!cats.length) throw err(502, 'El portal de Vigorita no devolvió categorías: puede haber cambiado el sitio.');
  const vistos = new Map();
  for (const c of cats) {
    for (let pagina = 0; pagina < 20; pagina++) {
      const d = await post({ categoryId: c.id, page: pagina, pageSize: 100, includePrices: false });
      const pr = (d.productsPage && d.productsPage.products) || [];
      pr.forEach(x => { if (x && x.id && !vistos.has(x.id)) vistos.set(x.id, { id: x.id, categoria: c.name }); });
      if (pr.length < 100) break;
    }
  }
  const ids = [...vistos.values()].slice(0, maxProductos || 5000);
  let cookie = '', csrf = '';
  if (cred && cred.usuario && cred.clave) { const ses = await loginVigoritaSF(cred); cookie = ses.cookie; csrf = ses.csrf; }
  const apex = cookie ? `${VIGORITA_SF}/webruntime/api/apex/execute?language=es&asGuest=false&htmlEncode=false` : `${VIGORITA_SF}/webruntime/api/apex/execute?language=es&asGuest=true&htmlEncode=false`;
  return enLotes(ids, 6, async (it) => {
    const [ficha, precios] = await Promise.all([
      sfJson(`${VIGORITA_SF}/webruntime/api/services/data/v68.0/commerce/webstores/${VIGORITA_STORE}/products/${it.id}?language=es&asGuest=true&htmlEncode=false`),
      sfJson(apex, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, csrf ? { 'CSRF-Token': csrf, 'X-SFDC-Request-Id': require('crypto').randomUUID() } : {}), body: JSON.stringify({ namespace: '', classname: VIGORITA_PRECIOS_APEX, method: 'getPricesByPricebook', isContinuation: false, params: { productId: it.id }, cacheable: false }) }, 3, cookie)
    ]);
    return { id: it.id, categoriaRaiz: it.categoria, ficha, precios: Array.isArray(precios && precios.returnValue) ? precios.returnValue : [] };
  });
}
// Los campos del portal nuevo traen el decimal con PUNTO ("2.2104", "5.4", "18.6 kg"): no se puede usar numeroEs (que toma el punto como separador de miles y convertía 2.80 en 280).
function numeroSF(t) {
  const m = /-?\d+(?:[.,]\d+)?/.exec(String(t == null ? '' : t)); if (!m) return null;
  const n = Number(m[0].replace(',', '.')); return Number.isFinite(n) && n > 0 ? n : null;
}
function filaDeProductoVigoritaSF(x, i) {
  const f = x.ficha.fields || {};
  const lista = x.precios || [];
  const transf = lista.find(l => /transferencia/i.test(l.pricebookDescriptiveName || '')) || lista[0] || null;
  let precio = transf && Number.isFinite(Number(transf.unitPrice)) && Number(transf.unitPrice) > 0 ? Number(transf.unitPrice) : null;
  const m2Caja = numeroSF(f.M2PorCaja__c);
  let porM2 = transf ? /^(mt2|m2|m²)$/i.test(String(transf.unitOfMeasure || '').trim()) : !!m2Caja;
  let monedaFicha = null;
  // (18/11/2026) El portal dejó de mostrar los precios de las listas a quien no inició sesión (getPricesByPricebook vuelve vacío). La ficha todavía trae
  // "Precio_Filtro_Mayorista__c" (= el precio por transferencia). Solo se usa para los pisos por m² (cobertura por caja cargada), que son en dólares;
  // el resto queda sin precio porque la moneda de esos campos no es confiable.
  if (!transf && m2Caja && numeroSF(f.Precio_Filtro_Mayorista__c)) { precio = numeroSF(f.Precio_Filtro_Mayorista__c); porM2 = true; monedaFicha = 'USD'; }
  const cat = ((x.ficha.primaryProductCategoryPath && x.ficha.primaryProductCategoryPath.path) || []).map(c => c.name).filter(Boolean);
  const imgs = [];
  const mas = (u) => { if (u && !imgs.includes(VIGORITA_SF + u)) imgs.push(VIGORITA_SF + u); };
  mas(x.ficha.defaultImage && x.ficha.defaultImage.url);
  (x.ficha.mediaGroups || []).forEach(g => (g.mediaItems || []).forEach(m => mas(m.url)));
  const codigo = String(f.ProductCode || f.StockKeepingUnit || '').trim();
  return { fila: i + 1, pesoCaja: numeroSF(f.PesoDeLaCaja__c) || numeroSF(f.Peso__c), porM2, bulto: porM2 ? m2Caja : null, imagenes: imgs, codigo, nombre: String(f.Name || '').trim() + ' (' + (porM2 ? 'm²' : 'unidad') + ')', precio, moneda: transf ? (transf.currencyIsoCode || null) : monedaFicha, stock: null, stockCelda: '', categoria: cat.length ? cat.join(' / ') : (x.categoriaRaiz || ''), url: x.id ? VIGORITA_SF + '/product/p/' + x.id : null, listas: lista.map(l => ({ lista: l.pricebookDescriptiveName, precio: l.unitPrice })) };
}
async function filasVigorita(cred, opciones) {
  const prods = await leerCatalogoVigoritaSF(undefined, cred);
  if (!prods.length) throw err(502, 'El catálogo de Vigorita vino vacío.');
  const monedaRegla = (opciones && opciones.moneda) || 'USD';
  return prods.map(filaDeProductoVigoritaSF).filter(f => f.codigo).map(f => {
    return enMonedaDeLaRegla(f, monedaRegla, opciones && opciones.cotizacion, opciones && opciones.ignorarMoneda);
  });
}
// (22/10/2026) También sirve para un archivo bajado a mano desde el portal (carga manual, cuando el portal bloquea al sistema).
function filasDeProductosVigorita(productos, opciones) {
  if (!Array.isArray(productos) || !productos.length) throw err(502, 'El catálogo de Vigorita vino vacío.');
  const monedaRegla = (opciones && opciones.moneda) || 'USD';
  return productos.map(filaDeProductoVigorita).filter(f => f.codigo).map(f => {
    return enMonedaDeLaRegla(f, monedaRegla, opciones && opciones.cotizacion, opciones && opciones.ignorarMoneda);
  });
}

async function muestraVigorita(cred) {
  const prods = await leerCatalogoVigoritaSF(3, cred);
  return prods.slice(0, 3).map(x => { const f = filaDeProductoVigoritaSF(x, 0); return { sku: f.codigo, nombre: x.ficha.fields && x.ficha.fields.Name, campos: Object.keys(x.ficha.fields || {}).filter(k => x.ficha.fields[k] != null).slice(0, 40), valores: { listas: f.listas, m2PorCaja: x.ficha.fields && x.ficha.fields.M2PorCaja__c, pesoCaja: x.ficha.fields && x.ficha.fields.PesoDeLaCaja__c }, camposImagen: ['defaultImage', 'mediaGroups'], imagenes: f.imagenes, m2PorCaja: f.bulto ? { campo: 'M2PorCaja__c', valor: f.bulto } : null, fila: f }; });
}

// ---------------------------------------------------------------- Ventamat (coopermatapp.ar)
// (12/12/2026) Sistema de clientes de Ventamat: login con número de cliente + contraseña (POST /login, sesión por cookie) y
// buscador de artículos POST /articulos/filtro { articulo, familia, marca } → [{ st_codigo3 (código), st_larga (descripción),
// precio, st_actual1 (stock físico), disponible_low (disponible, lo que muestra el portal), st_medida, st_segren, fotos }].
// Sin filtro el portal corta por tiempo (504), así que se lee por FAMILIA: solo las familias elegidas en la ficha del proveedor
// (son ~120 y la mayoría no las vendemos). Cada familia tarda unos segundos.
const VENTAMAT_BASE = process.env.VENTAMAT_URL || 'https://coopermatapp.ar';
async function loginVentamat(cred) {
  const jarra = nuevaJarra();
  await pedirJson(VENTAMAT_BASE + '/login', {}, jarra);
  const body = new URLSearchParams({ nroCliente: cred.usuario, password: cred.clave });
  const r = await pedirJson(VENTAMAT_BASE + '/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' }, body: body.toString() }, jarra);
  if (!r.ok) throw err(502, 'El portal de Ventamat no respondió al iniciar sesión (' + r.status + ').');
  const j = await r.json().catch(() => null);
  if (j && j.type === 'error') throw err(400, 'Ventamat rechazó el número de cliente o la clave guardados' + (j.text ? ': ' + j.text : '') + '. Revisalos en la ficha del proveedor.');
  return jarra;
}
function opcionesDeSelect(html, id) {
  const m = new RegExp('<select[^>]*id=["\']' + id + '["\'][^>]*>([\\s\\S]*?)</select>', 'i').exec(html);
  if (!m) return [];
  const out = []; const re = /<option[^>]*value=["']([^"']*)["'][^>]*>([\s\S]*?)<\/option>/gi; let x;
  while ((x = re.exec(m[1]))) { const v = x[1].trim(), t = decodificarHtml(x[2].replace(/<[^>]+>/g, '')).trim(); if (v) out.push({ valor: v, nombre: t }); }
  return out;
}
async function familiasVentamat(cred, jarraPrevia) {
  const jarra = jarraPrevia || await loginVentamat(cred);
  const r = await pedirJson(VENTAMAT_BASE + '/articulos/lista', { headers: { Accept: 'text/html' } }, jarra, 45000);
  if (r.status >= 300 && r.status < 400) throw err(400, 'Ventamat no dejó entrar: revisá el número de cliente y la clave guardados.');
  if (!r.ok) throw err(502, 'La lista de artículos de Ventamat respondió con un error (' + r.status + ').');
  const html = await r.text();
  const fam = opcionesDeSelect(html, 'cmbFamilia');
  if (!fam.length) throw err(502, 'No encontré las familias en la página de artículos de Ventamat: puede haber cambiado el sitio.');
  return { jarra, familias: fam, marcas: opcionesDeSelect(html, 'cmbMarca') };
}
function filaDeArticuloVentamat(a, i, familia) {
  const nombre = String(a.st_larga || '').replace(/\s+/g, ' ').trim();
  const disp = Number(a.disponible_low);
  return { fila: i + 1, codigo: String(a.st_codigo3 == null ? '' : a.st_codigo3).trim(), nombre, precio: numero(a.precio), moneda: 'ARS', stock: Number.isFinite(disp) ? Math.max(0, disp) : null, stockCelda: a.disponible_low, porM2: /\bX\s*M2?\b|X M\.?$/i.test(nombre), rubroPortal: familia || '', nota: String(a.st_segren || '').trim(), imagenes: (Array.isArray(a.fotos) ? a.fotos : []).map(f => VENTAMAT_BASE + '/img/productos/' + encodeURIComponent(f)) };
}
async function filasVentamat(cred, opciones) {
  const elegidas = (opciones && opciones.familias) || [];
  if (!elegidas.length) throw err(400, 'Elegí en la conexión del portal qué familias de Ventamat leer (las que vendés). Leer todas tarda demasiado.');
  const { jarra, familias } = await familiasVentamat(cred);
  const norm = t => String(t || '').trim().toUpperCase();
  const quiero = new Set(elegidas.map(norm));
  const usar = familias.filter(f => quiero.has(norm(f.nombre)) || quiero.has(norm(f.valor)));
  if (!usar.length) throw err(400, 'Ninguna de las familias elegidas existe hoy en Ventamat. Volvé a elegirlas en la conexión del portal.');
  const filas = []; const vistos = new Set();
  await enLotes(usar, 3, async f => {
    const body = new URLSearchParams({ articulo: '', familia: f.valor, marca: '' });
    const r = await pedirJson(VENTAMAT_BASE + '/articulos/filtro', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' }, body: body.toString() }, jarra, 90000);
    if (r.status >= 300 && r.status < 400) throw err(400, 'Ventamat cerró la sesión mientras se leía la lista. Probá de nuevo.');
    if (!r.ok) throw err(502, 'Ventamat respondió con un error al leer la familia ' + f.nombre + ' (' + r.status + ').');
    const lista = await r.json().catch(() => null);
    if (!Array.isArray(lista)) throw err(502, 'Ventamat devolvió un formato inesperado en la familia ' + f.nombre + ': puede haber cambiado el sitio.');
    for (const a of lista) { if (Number(a.st_baja) === 1) continue; const fl = filaDeArticuloVentamat(a, filas.length, f.nombre); if (!fl.codigo || vistos.has(fl.codigo)) continue; vistos.add(fl.codigo); filas.push(fl); }
  });
  if (!filas.length) throw err(502, 'Ventamat no devolvió artículos en las familias elegidas.');
  filas.forEach((f, i) => { f.fila = i + 1; });
  return filas.map(f => enMonedaDeLaRegla(f, (opciones && opciones.moneda) || 'ARS', opciones && opciones.cotizacion, opciones && opciones.ignorarMoneda));
}
async function muestraVentamat(cred, sku) {
  const jarra = await loginVentamat(cred);
  const body = new URLSearchParams({ articulo: String(sku || 'PORC'), familia: '', marca: '' });
  const r = await pedirJson(VENTAMAT_BASE + '/articulos/filtro', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' }, body: body.toString() }, jarra, 60000);
  const lista = r.ok ? await r.json().catch(() => []) : [];
  return (Array.isArray(lista) ? lista : []).slice(0, 3).map(a => { const f = filaDeArticuloVentamat(a, 0, ''); return { sku: f.codigo, nombre: f.nombre, campos: Object.keys(a), valores: a, camposImagen: ['fotos'], imagenes: f.imagenes, m2PorCaja: null, fila: f }; });
}

const CONECTORES = {
  ventamat: { nombre: 'Ventamat (coopermatapp.ar)', url: VENTAMAT_BASE, filas: filasVentamat, muestra: muestraVentamat, usuarioEs: 'Número de cliente', conFamilias: true },
  maxipiso: { nombre: 'Maxipiso (catálogo mayorista)', url: MAXIPISO_BASE, filas: filasMaxipiso, muestra: muestraMaxipiso },
  vigorita: { nombre: 'Vigorita (tienda mayorista)', url: VIGORITA_BASE, filas: filasVigorita, muestra: muestraVigorita }
};

async function filasDePortal(portal, regla) {
  const con = portal && CONECTORES[portal.tipo];
  if (!con) throw err(400, 'Este proveedor no tiene un portal configurado.');
  if (portal.tipo === 'vigorita') return con.filas(portal.usuario && portal.claveCifrada ? { usuario: portal.usuario, clave: descifrar(portal.claveCifrada) } : {}, { moneda: regla && regla.moneda, cotizacion: regla && regla.cotizacionDolar, ignorarMoneda: !!(regla && regla.ignorarMonedaPortal) }); // con usuario y clave ve los precios de las listas; sin ellos, solo lo público
  if (!portal.usuario || !portal.claveCifrada) throw err(400, 'Faltan el usuario y la clave del portal en la ficha del proveedor.');
  return con.filas({ usuario: portal.usuario, clave: descifrar(portal.claveCifrada), totpSecreto: portal.totpCifrado ? descifrar(portal.totpCifrado) : '' }, { moneda: regla && regla.moneda, cotizacion: regla && regla.cotizacionDolar, ignorarMoneda: !!(regla && regla.ignorarMonedaPortal), familias: portal.familias || [] });
}

async function muestraDePortal(portal, sku) {
  const con = portal && CONECTORES[portal.tipo];
  if (!con || !con.muestra) throw err(400, 'Este proveedor no tiene un portal configurado.');
  if (portal.tipo === 'vigorita') return con.muestra(portal.usuario && portal.claveCifrada ? { usuario: portal.usuario, clave: descifrar(portal.claveCifrada) } : {}, sku);
  if (!portal.usuario || !portal.claveCifrada) throw err(400, 'Faltan el usuario y la clave del portal en la ficha del proveedor.');
  return con.muestra({ usuario: portal.usuario, clave: descifrar(portal.claveCifrada), totpSecreto: portal.totpCifrado ? descifrar(portal.totpCifrado) : '' }, sku);
}
// Familias (categorías) que ofrece el portal, para elegir cuáles leer (Ventamat)
async function familiasDePortal(portal) {
  if (!portal || portal.tipo !== 'ventamat') throw err(400, 'Este portal no se lee por familias.');
  if (!portal.usuario || !portal.claveCifrada) throw err(400, 'Guardá primero el número de cliente y la clave.');
  const r = await familiasVentamat({ usuario: portal.usuario, clave: descifrar(portal.claveCifrada) });
  return { familias: r.familias.map(f => f.nombre), marcas: r.marcas.map(m => m.nombre) };
}
module.exports = { familiasDePortal, filaDeArticuloVentamat, enMonedaDeLaRegla, bultoDeProducto, muestraDePortal, imagenesDeProducto, camposImagen, CONECTORES, filasDePortal, cifrar, descifrar, codigoTotp, monedaDe, filaDeProductoMaxipiso, filaDeProductoVigorita, filasDeProductosVigorita, filaDeProductoVigoritaSF };
