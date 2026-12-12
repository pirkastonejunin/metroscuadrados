// ---------------------------------------------------------------------------
// Importar lista de precios de un proveedor (9/10/2026, pedido de Mato:
// "en cada proveedor una pestaña para importar listas de precios, con una
// regla de importación propia — descuentos y márgenes distintos, pesos o
// dólares — y que se actualicen costos, precios y el stock de los que
// manden stock").
//
// Cada proveedor guarda su REGLA en proveedores.reglaImport:
//   {
//     matchPor: 'codigoExterno' | 'sku',   cómo se vincula la fila con el producto
//     columnas: { codigo, precio, stock, nombre },   títulos de columna del Excel del proveedor
//     hoja: 1, filaEncabezado: 1,
//     moneda: 'ARS' | 'USD',               moneda en la que viene la lista
//     descuentos: [10, 5],                 % en cascada sobre el precio de lista
//     recargoPct: 0,                       % de flete/gastos que se suma al costo
//     ivaIncluido: false,                  la lista ya trae IVA (se descuenta para el costo neto)
//     margenes: [{ listaId, margenPct, incluyeIva, redondeo }],   precio por lista de precios
//     stock: { activo, depositoId, ceroSiNoViene },
//     alertaPct: 40                        variación de costo que se marca como "revisar"
//   }
//
// Flujo: /preview calcula todo SIN tocar nada (costo/precio/stock anterior →
// nuevo); /aplicar vuelve a calcular con el mismo archivo y guarda. El
// archivo no se guarda en la base (el navegador lo vuelve a mandar), solo un
// resumen chico en proveedores_import_log — la base gratis de Atlas es chica.
//
// Escribe en productos_catalogo (costo, moneda, precio, preciosPorLista) y en
// stock_actual / stock_movimientos del depósito elegido (el depósito virtual
// del proveedor — nunca el propio; se bloquea Junín).
// ---------------------------------------------------------------------------

const express = require('express');
const XLSX = require('xlsx');
const { MongoClient, ObjectId } = require('mongodb');
const { authUsuario, requiereModulo, resolverOrg, filtroOrg, filtroOrgClientes } = require('./usuarios');

const portales = require('./portalesProveedores');
const codProv = require('./codigosProveedor');

const router = express.Router();
const DB_NAME = 'calculadora_m2';
const authAdmin = [authUsuario, resolverOrg, requiereModulo('proveedores')];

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
  try { return await fn(); } catch (e) { if (!require('./reintento').reintentable(e)) throw e; mongoClient = null; return await fn(); }
}
function err(status, message) { return Object.assign(new Error(message), { status }); }
function oid(v) { try { return v ? new ObjectId(String(v)) : null; } catch (e) { return null; } }
function redondear(n, d) { const f = Math.pow(10, d == null ? 2 : d); return Math.round(n * f) / f; }
function norm(s) { return String(s == null ? '' : s).trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' '); }
function codigoClave(s) { return String(s == null ? '' : s).trim().toUpperCase(); }

// "1.234,56" / "1,234.56" / "$ 1234,5" / 12.5 → número (null si no es un número)
function parseNumero(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let s = String(v).trim().replace(/[^\d,.\-]/g, '');
  if (!s || s === '-' || s === ',' || s === '.') return null;
  const ultimaComa = s.lastIndexOf(','), ultimoPunto = s.lastIndexOf('.');
  if (ultimaComa >= 0 && ultimoPunto >= 0) {
    if (ultimaComa > ultimoPunto) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (ultimaComa >= 0) {
    s = s.replace(',', '.');
  } else if (ultimoPunto >= 0) {
    const partes = s.split('.');
    if (partes.length > 2 || (partes.length === 2 && partes[1].length === 3 && partes[0].length <= 3 && !/^0/.test(partes[0]))) s = s.replace(/\./g, '');
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// ---- lectura del archivo
function leerLibro(base64) {
  if (!base64) throw err(400, 'Falta el archivo.');
  const buffer = Buffer.from(String(base64).replace(/^data:.*;base64,/, ''), 'base64');
  if (!buffer.length) throw err(400, 'El archivo está vacío.');
  try { return XLSX.read(buffer, { type: 'buffer', cellDates: true }); }
  catch (e) { throw err(400, 'No se pudo leer el archivo. Tiene que ser Excel (.xlsx, .xls) o CSV.'); }
}
function matriz(wb, hoja) {
  const nombre = wb.SheetNames[Math.max(0, (Number(hoja) || 1) - 1)];
  if (!nombre) throw err(400, 'El archivo no tiene esa hoja.');
  const ws = wb.Sheets[nombre];
  const m = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '', blankrows: true });
  // Celdas combinadas: Excel guarda el valor solo en la celda de arriba a la izquierda; se replica en todo el rango
  // para que la columna no quede "tapada" (títulos combinados, códigos o precios combinados hacia abajo).
  const merges = ws['!merges'] || [];
  if (merges.length && ws['!ref']) {
    const o = XLSX.utils.decode_range(ws['!ref']);
    for (const g of merges) {
      const r0 = g.s.r - o.s.r, c0 = g.s.c - o.s.c;
      if (r0 < 0 || c0 < 0 || !m[r0]) continue;
      const v = m[r0][c0];
      if (v === '' || v == null) continue;
      for (let r = r0; r <= g.e.r - o.s.r && r < m.length; r++) {
        for (let c = c0; c <= g.e.c - o.s.c; c++) {
          if (!m[r]) continue;
          while (m[r].length <= c) m[r].push('');
          if (m[r][c] === '' || m[r][c] == null) m[r][c] = v;
        }
      }
    }
  }
  return m;
}
// Letra de columna de Excel (A, B, ... AA) <-> índice
function letraDeIdx(i) { let n = i + 1, s = ''; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; }
function idxDeLetra(l) { let n = 0; for (const c of String(l).toUpperCase()) n = n * 26 + (c.charCodeAt(0) - 64); return n - 1; }
// Resuelve el valor de la regla a un índice de columna. Acepta "C · Precio lista", "C - Precio", "C" o solo el título.
function resolverColumna(enc, valor) {
  const t = String(valor || '').trim();
  if (!t) return -1;
  const porTitulo = enc.findIndex(h => h && norm(h) === norm(t));
  if (porTitulo >= 0) return porTitulo;
  const m = t.match(/^([A-Za-z]{1,3})\s*(?:[·\-–:|]\s*(.*))?$/);
  if (m) { const i = idxDeLetra(m[1]); if (i >= 0 && i < 300) return i; }
  return -1;
}
// Modo "todas las hojas" (27/10/2026, lista de Misiones Deco): cada hoja trae sus propios títulos y su propia columna de precio.
// En cada hoja se busca sola la fila de títulos (la que tiene una columna "Precio…", sin contar "PRECIOS NETOS SIN IVA") y, debajo de
// cada una, se toman los productos: código en la columna "CODIGO" (o la primera), precio = la primera columna "Precio…" con valor
// (menos las "indicativo"). Los títulos de sección y las filas sin precio ("Discontinuo") no entran como productos.
function filasTodasLasHojas(wb) {
  const filas = [];
  const esPrecio = h => /^(precio(?!s)|por (metro|malla|mt2))/i.test(h) && !/indicativ/i.test(h);
  wb.SheetNames.forEach((nombreHoja, hi) => {
    const m = matriz(wb, hi + 1);
    let cols = null;
    for (let r = 0; r < m.length; r++) {
      const f = m[r] || [];
      const txt = f.map(c => (typeof c === 'string' ? c.trim() : ''));
      const precioCols = txt.map((t, i) => (t && esPrecio(t) ? i : -1)).filter(i => i >= 0);
      if (precioCols.length && !f.some(c => typeof c === 'number')) {
        const ci = txt.findIndex(t => /^c[oó]digo/i.test(t)), ni = txt.findIndex(t => /^descripci/i.test(t));
        const idxDe = re => txt.findIndex(t => t && re.test(t) && !/pallet/i.test(t));
        cols = { codigo: ci >= 0 ? ci : 0, nombre: ni >= 0 ? ni : 1, precio: precioCols, txt,
          m2Caja: idxDe(/(m2|mts?\.?|metros?)[^]*caja|caja[^]*(m2|mts|metros)/i),
          m2Panel: idxDe(/(m2|mts?\.?|metros?)[^]*panel/i),
          m2Unidad: (() => { for (const t of txt) { const mm = t && t.match(/\((\d+(?:[.,]\d+)?)\s*mt2?\)/i); if (mm) return parseFloat(mm[1].replace(',', '.')); } return 0; })(),
          medidas: idxDe(/^medidas?/i),
          uniCaja: idxDe(/^(cant\.?|unidades|paneles|mallas|uni)[^]*(x|por)\s*caja/i) };
        continue;
      }
      if (!cols) continue;
      const codigo = String(f[cols.codigo] == null ? '' : f[cols.codigo]).trim();
      if (!codigo) continue;
      const nombre = String(f[cols.nombre] == null ? '' : f[cols.nombre]).trim();
      if (nombre === codigo || (!/\d/.test(codigo) && !nombre)) continue; // título de sección
      // Criterio único (m²): todo lo que cubre superficie se guarda con el PRECIO POR M² y "unidades por bulto" = m² que cubre la unidad de venta
      // (caja, panel o malla). Cada columna de precio del Excel se convierte: por m² → tal cual; por caja → ÷ m² por caja; por panel → ÷ m² por panel;
      // por malla/pieza → × piezas por m² (de MEDIDAS o del encabezado "(0,1 mt2)"). Lo que no cubre superficie (espejos, muebles, adhesivos, zócalos) queda por unidad.
      const tipoDe = t => /caja/i.test(t) ? 'caja' : /panel/i.test(t) ? 'panel' : (/(mt2|m2|metro)/i.test(t) && !/malla/i.test(t)) ? 'm2' : 'unidad';
      const cands = cols.precio.map(pc => ({ pc, n: parseNumero(f[pc]), tipo: tipoDe(cols.txt[pc] || '') })).filter(x => x.n != null && x.n > 0);
      const elegido = ['m2', 'caja', 'panel', 'unidad'].map(t => cands.find(x => x.tipo === t)).find(Boolean) || null;
      let precio = elegido ? elegido.n : null;
      if (precio == null && !/\d/.test(codigo)) continue;
      const num = c => (c >= 0 ? parseNumero(f[c]) : null);
      let bulto = null, porUnidad = false, piezasM2 = null, porM2 = false;
      // piezas por m² de una pieza/malla: del encabezado (0,1 mt2) o de las MEDIDAS (ancho × alto)
      const esPieza = /malla|venecita|geo/i.test(nombreHoja) || /^malla\b/i.test(nombre);
      const piezasDe = () => {
        if (!esPieza) return null;
        if (cols.m2Unidad > 0) { const pz = Math.round(1 / cols.m2Unidad); if (pz >= 3 && pz <= 100) return pz; }
        if (cols.medidas < 0) return null;
        const mm = String(f[cols.medidas] == null ? '' : f[cols.medidas]).match(/(\d+(?:[.,]\d+)?)\s*[xX×]\s*(\d+(?:[.,]\d+)?)\s*(?:cm)?\s*$/);
        if (!mm) return null;
        const a = parseFloat(mm[1].replace(',', '.')), b = parseFloat(mm[2].replace(',', '.'));
        const pz = a > 0 && b > 0 ? Math.round(10000 / (a * b)) : 0; return pz >= 3 && pz <= 100 ? pz : null;
      };
      if (elegido) {
        if (elegido.tipo === 'm2') {
          porM2 = true;
          // m² por caja: columna propia, o texto tipo "48 uni = 1,12 mt2" en la columna de unidades por caja
          let v = num(cols.m2Caja);
          if (!(v > 0) && cols.uniCaja >= 0) { const tm = String(f[cols.uniCaja] == null ? '' : f[cols.uniCaja]).match(/=\s*(\d+(?:[.,]\d+)?)\s*(?:mt2|m2|mts|m\u00b2)/i); if (tm) v = parseFloat(tm[1].replace(',', '.')); }
          const pz = v > 0 ? null : piezasDe();
          bulto = v > 0 ? v : (pz ? 1 / pz : null);
        } else if (elegido.tipo === 'caja' || elegido.tipo === 'panel') {
          const v = num(elegido.tipo === 'caja' ? cols.m2Caja : cols.m2Panel);
          if (v > 0) { precio = Math.round(precio / v * 10000) / 10000; bulto = v; porM2 = true; } else porUnidad = true;
        } else {
          const pz = piezasDe();
          if (pz) { precio = Math.round(precio * pz * 100) / 100; bulto = 1 / pz; porM2 = true; piezasM2 = pz; } else porUnidad = true;
        }
      }
      filas.push({ fila: r + 1, hoja: nombreHoja, codigo, nombre, precio, stock: null, stockCelda: null, bulto, porUnidad, piezasM2, porM2, bultoSoloSiFalta: !porM2 });
    }
  });
  return filas;
}
function filasDeArchivo(base64, regla) {
  const wb = leerLibro(base64);
  if (regla.todasLasHojas) return filasTodasLasHojas(wb);
  const m = matriz(wb, regla.hoja);
  const fe = Math.max(1, Number(regla.filaEncabezado) || 1) - 1;
  const enc = (m[fe] || []).map(h => String(h == null ? '' : h).trim());
  const idx = {};
  for (const k of ['codigo', 'precio', 'stock', 'nombre']) {
    const t = regla.columnas && regla.columnas[k];
    if (!t) continue;
    const i = resolverColumna(enc, t);
    if (i < 0 && (k === 'codigo' || k === 'precio')) throw err(400, `No encuentro la columna "${t}" en la fila ${fe + 1} del archivo. Revisá la regla de importación.`);
    if (i < 0 && k === 'stock' && regla.stock && regla.stock.activo) throw err(400, `No encuentro la columna de stock "${t}" en el archivo.`);
    if (i >= 0) idx[k] = i;
  }
  if (idx.codigo == null) throw err(400, 'Falta indicar la columna del código en la regla.');
  if (idx.precio == null) throw err(400, 'Falta indicar la columna del precio en la regla.');
  const filas = [];
  for (let r = fe + 1; r < m.length; r++) {
    const f = m[r];
    const codigo = String(f[idx.codigo] == null ? '' : f[idx.codigo]).trim();
    if (!codigo) continue;
    // fila de título de sección (celda combinada código+descripción, sin precio): no es un producto
    if (idx.nombre != null && f[idx.nombre] === f[idx.codigo] && parseNumero(f[idx.precio]) == null) continue;
    filas.push({
      fila: r + 1, codigo,
      nombre: idx.nombre != null ? String(f[idx.nombre] == null ? '' : f[idx.nombre]).trim() : '',
      precio: parseNumero(f[idx.precio]),
      stock: idx.stock != null ? parseNumero(f[idx.stock]) : null,
      stockCelda: idx.stock != null ? f[idx.stock] : null
    });
  }
  return filas;
}

// ---- regla
function limpiarRegla(b) {
  b = b || {};
  const cols = b.columnas || {};
  const porcentaje = (v, etiqueta) => { const n = parseNumero(v); if (n == null || n < 0 || n > 100) throw err(400, `${etiqueta} tiene que estar entre 0 y 100.`); return n; };
  const descuentos = (Array.isArray(b.descuentos) ? b.descuentos : []).filter(x => x !== '' && x != null).map(x => porcentaje(x, 'Cada descuento'));
  const margenes = [];
  for (const m of (Array.isArray(b.margenes) ? b.margenes : [])) {
    const listaId = oid(m.listaId);
    if (!listaId) continue;
    const n = parseNumero(m.margenPct);
    if (n == null || n < -50 || n > 1000) throw err(400, 'El margen de cada lista tiene que ser un número razonable.');
    const red = [0, 1, 5, 10, 50, 100].includes(Number(m.redondeo)) ? Number(m.redondeo) : 0;
    if (margenes.some(x => String(x.listaId) === String(listaId))) throw err(400, 'Hay una lista de precios repetida en los márgenes.');
    margenes.push({ listaId, margenPct: n, incluyeIva: !!m.incluyeIva, redondeo: red });
  }
  const st = b.stock || {};
  return {
    matchPor: b.matchPor === 'sku' ? 'sku' : 'codigoExterno',
    columnas: { codigo: String(cols.codigo || '').trim(), precio: String(cols.precio || '').trim(), stock: String(cols.stock || '').trim(), nombre: String(cols.nombre || '').trim() },
    hoja: Math.max(1, parseInt(b.hoja, 10) || 1),
    todasLasHojas: !!b.todasLasHojas,
    filaEncabezado: Math.max(1, parseInt(b.filaEncabezado, 10) || 1),
    moneda: b.moneda === 'USD' ? 'USD' : 'ARS',
    descuentos,
    recargoPct: b.recargoPct === '' || b.recargoPct == null ? 0 : porcentaje(b.recargoPct, 'El recargo'),
    ivaIncluido: !!b.ivaIncluido,
    ignorarMonedaPortal: !!b.ignorarMonedaPortal, // portal que informa mal la moneda de algunos productos: se toma siempre la de la regla
    margenes,
    stock: { activo: !!st.activo, depositoId: oid(st.depositoId), ceroSiNoViene: !!st.ceroSiNoViene },
    alertaPct: b.alertaPct === '' || b.alertaPct == null ? 40 : porcentaje(b.alertaPct, 'El umbral de alerta'),
    // (12/12/2026) Proveedor alternativo: su lista NO cambia costo ni precios de los productos ni crea productos nuevos; solo guarda
    // su código y su costo en el producto (codigosProveedor) para compararlo con el principal. El stock sí, en su propio depósito.
    soloComparar: !!b.soloComparar
  };
}
function reglaParaCliente(r) {
  if (!r) return null;
  return Object.assign({}, r, {
    margenes: (r.margenes || []).map(m => Object.assign({}, m, { listaId: String(m.listaId) })),
    stock: Object.assign({}, r.stock, { depositoId: r.stock && r.stock.depositoId ? String(r.stock.depositoId) : '' })
  });
}
// Al unificar proveedores, la regla de importación, la conexión al portal y la tabla de rubros solo estaban en el registro que se dio de baja
// (el unificador copiaba únicamente los datos de contacto). Acá se recuperan desde los registros unificados dentro de este proveedor.
const CONFIG_PROVEEDOR = ['reglaImport', 'portal', 'equivalenciasRubro'];
async function recuperarConfigUnificada(db, prov) {
  const faltan = CONFIG_PROVEEDOR.filter(k => prov[k] == null || (typeof prov[k] === 'object' && !Object.keys(prov[k]).length));
  if (!faltan.length) return prov;
  let nivel = [prov._id]; const vistos = new Set([String(prov._id)]); const set = {};
  for (let i = 0; i < 4 && nivel.length && Object.keys(set).length < faltan.length; i++) {
    const hijos = await db.collection('proveedores').find({ unificadoEn: { $in: nivel } }).toArray();
    nivel = [];
    for (const h of hijos.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))) {
      if (vistos.has(String(h._id))) continue; vistos.add(String(h._id)); nivel.push(h._id);
      for (const k of faltan) if (set[k] == null && h[k] != null && !(typeof h[k] === 'object' && !Object.keys(h[k]).length)) set[k] = h[k];
    }
  }
  if (Object.keys(set).length) {
    await db.collection('proveedores').updateOne({ _id: prov._id }, { $set: Object.assign({}, set, { updatedAt: new Date() }) });
    return Object.assign({}, prov, set);
  }
  return prov;
}
async function proveedorDeOrg(db, req) {
  const id = oid(req.params.id);
  if (!id) throw err(400, 'id inválido');
  let p = await db.collection('proveedores').findOne(Object.assign({ _id: id }, filtroOrgClientes(req)));
  // (22/10/2026) Un administrador puede estar parado en otra sucursal (o en "todas" operando con una distinta de la del
  // proveedor): en vez de "Proveedor no encontrado", se opera con la sucursal propia del proveedor.
  if (!p && req.usuario && req.usuario.rol && req.usuario.rol.protegido) {
    p = await db.collection('proveedores').findOne({ _id: id });
    if (p && p.orgId) { req.orgId = p.orgId; req.vistaTodas = false; }
  }
  if (!p) throw err(404, 'Proveedor no encontrado');
  return recuperarConfigUnificada(db, p);
}

router.get('/:id/regla', authAdmin, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      const prov = await proveedorDeOrg(db, req);
      const depositos = await db.collection('depositos').find(Object.assign({ activo: { $ne: false } }, filtroOrg(req))).project({ nombre: 1 }).sort({ nombre: 1 }).toArray();
      const listas = await db.collection('productos_listas_precio').find(Object.assign({ activa: { $ne: false } }, filtroOrg(req))).project({ nombre: 1, predeterminada: 1, formula: 1, alcance: 1, incluyeIva: 1, porcentaje: 1 }).sort({ orden: 1, nombre: 1 }).toArray();
      const cot = await db.collection('config_general').findOne({ orgId: req.orgId, clave: 'cotizacionDolar' });
      return { regla: reglaParaCliente(prov.reglaImport), depositos, listas, cotizacionDolar: cot ? cot.valor : null, proveedor: prov.razonSocial };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.put('/:id/regla', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando.');
    const regla = limpiarRegla(req.body);
    await conReintento(async () => {
      const db = await getDb();
      const prov = await proveedorDeOrg(db, req);
      for (const m of regla.margenes) {
        if (!(await db.collection('productos_listas_precio').findOne(Object.assign({ _id: m.listaId }, filtroOrg(req))))) throw err(400, 'Una de las listas de precios no existe.');
      }
      if (regla.stock.activo) {
        if (!regla.stock.depositoId) throw err(400, 'Elegí el depósito donde se carga el stock del proveedor.');
        await validarDeposito(db, req, regla.stock.depositoId);
      }
      await db.collection('proveedores').updateOne({ _id: prov._id }, { $set: { reglaImport: regla, updatedAt: new Date() } });
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

async function validarDeposito(db, req, depositoId) {
  const d = await db.collection('depositos').findOne(Object.assign({ _id: depositoId }, filtroOrg(req)));
  if (!d) throw err(400, 'El depósito elegido no existe.');
  if (/jun[ií]n/i.test(d.nombre || '')) throw err(400, `"${d.nombre}" es tu depósito propio: una lista de proveedor no puede pisar su stock. Elegí el depósito virtual del proveedor.`);
  return d;
}

// Encabezados del archivo (para elegir columnas) + una sugerencia automática
router.post('/:id/encabezados', authAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const wb = leerLibro(b.archivoBase64);
    const m = matriz(wb, b.hoja);
    // si no se indica la fila, se busca la primera con 3+ celdas de texto
    let fe = parseInt(b.filaEncabezado, 10);
    if (!fe) {
      fe = 1;
      for (let i = 0; i < Math.min(m.length, 25); i++) {
        if ((m[i] || []).filter(c => typeof c === 'string' && c.trim()).length >= 3) { fe = i + 1; break; }
      }
    }
    const encTodo = (m[fe - 1] || []).map(h => String(h == null ? '' : h).trim());
    const columnas = encTodo.map((t, i) => ({ letra: letraDeIdx(i), texto: t, etiqueta: letraDeIdx(i) + ' · ' + (t || '(vacía)') })).filter(c => c.texto);
    const enc = columnas.map(c => c.etiqueta);
    const buscar = (...pat) => (columnas.find(c => pat.some(p => norm(c.texto).includes(p))) || {}).etiqueta || '';
    res.json({
      hojas: wb.SheetNames, filaEncabezado: fe, encabezados: enc, columnas,
      sugeridas: {
        codigo: buscar('codigo', 'cod.', 'cod ', 'sku', 'articulo', 'item'),
        precio: buscar('precio lista', 'precio', 'lista', 'costo', 'importe'),
        stock: buscar('stock', 'existencia', 'disponible', 'cantidad'),
        nombre: buscar('descripcion', 'producto', 'nombre', 'detalle')
      },
      muestra: m.slice(fe, fe + 3).map(f => (f || []).slice(0, 12).map(c => String(c == null ? '' : c)))
    });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ---- cálculo (usado por preview y aplicar)
function aplicarMargen(costoPesos, m, iva, ivaDefecto) {
  let p = costoPesos * (1 + m.margenPct / 100);
  if (m.incluyeIva) p *= 1 + (iva != null ? iva : ivaDefecto) / 100;
  if (m.redondeo > 0) p = Math.round(p / m.redondeo) * m.redondeo;
  return redondear(p, 2);
}
function precioActual(prod, lista, cotizacion) {
  const ov = (prod.preciosPorLista || []).find(x => String(x.listaId) === String(lista._id));
  if (ov) return ov.precio;
  if (lista.predeterminada) return prod.precio != null ? prod.precio : null;
  return null;
}

async function calcular(db, req, prov, regla, filas) {
  const soloComparar = !!regla.soloComparar;
  const reglaOriginal = regla;
  if (soloComparar) regla = Object.assign({}, regla, { margenes: [] });
  // (12/12/2026) "Usar el costo más bajo": el costo del producto es el del proveedor más barato (Colomé, Ventamat...), con stock si se pidió
  const cfgMasBajo = await db.collection('config_general').findOne({ clave: 'costoMasBajo' });
  const masBajo = { activo: !!(cfgMasBajo && cfgMasBajo.activo), conStock: !(cfgMasBajo && cfgMasBajo.conStock === false) };
  if (!soloComparar && !regla.margenes.length && !(regla.stock && regla.stock.activo)) throw err(400, 'La regla no tiene márgenes ni stock: no hay nada para actualizar además del costo. Agregá al menos una lista de precios o activá el stock.');
  const cotizacion = await db.collection('config_general').findOne({ orgId: req.orgId, clave: 'cotizacionDolar' }).then(d => d && d.valor);
  if (regla.moneda === 'USD' && !cotizacion) throw err(400, 'La lista está en dólares y no hay cotización del dólar cargada (Productos → Listas de precio).');
  const listas = new Map();
  for (const m of (soloComparar && masBajo.activo ? reglaOriginal.margenes : regla.margenes)) {
    const l = await db.collection('productos_listas_precio').findOne(Object.assign({ _id: m.listaId }, filtroOrg(req)));
    if (!l) throw err(400, 'Una de las listas de precios de la regla ya no existe. Revisá la regla.');
    if (l.formula === 'cf_x_bulto') throw err(400, `La lista "${l.nombre}" se calcula sola (precio × bultos); sacala de los márgenes.`);
    listas.set(String(l._id), l);
  }
  let deposito = null;
  if (regla.stock.activo) {
    if (!regla.stock.depositoId) throw err(400, 'Elegí el depósito del stock en la regla.');
    deposito = await validarDeposito(db, req, regla.stock.depositoId);
  }

  // vincular filas con productos
  const claves = [...new Set(filas.map(f => f.codigo))];
  const campo = regla.matchPor === 'sku' ? 'sku' : 'codigoExterno';
  const productos = [];
  for (let i = 0; i < claves.length; i += 1000) {
    const lote = claves.slice(i, i + 1000);
    const q = Object.assign({ activo: { $ne: false }, [campo]: { $in: lote.concat(lote.map(codigoClave)) } }, filtroOrg(req));
    if (campo === 'codigoExterno') q.$and = [soloComparar ? { proveedorId: prov._id } : { $or: [{ proveedorId: prov._id }, { proveedorId: { $exists: false } }, { proveedorId: null }] }];
    productos.push(...await db.collection('productos_catalogo').find(q).toArray());
  }
  const porCodigo = new Map();
  for (const p of productos) {
    const k = codigoClave(p[campo]);
    if (!porCodigo.has(k)) porCodigo.set(k, []);
    porCodigo.get(k).push(p);
  }
  // Código guardado para ESTE proveedor en el producto (codigosProveedor): así un mismo producto se encuentra con el código de
  // cada proveedor (Colomé con el suyo, el proveedor nuevo con el suyo).
  if (campo === 'codigoExterno') {
    const yaIds = new Set(productos.map(p => String(p._id)));
    for (let i = 0; i < claves.length; i += 1000) {
      const lote = claves.slice(i, i + 1000);
      const ps = await db.collection('productos_catalogo').find(Object.assign({ activo: { $ne: false }, codigosProveedor: { $elemMatch: { proveedorId: prov._id, codigo: { $in: lote.concat(lote.map(codigoClave)) } } } }, filtroOrg(req))).toArray();
      for (const p of ps) {
        const e = codProv.entradaDe(p, prov._id);
        const k = codigoClave(e && e.codigo);
        if (!k) continue;
        const lst = porCodigo.get(k) || [];
        if (lst.some(x => String(x._id) === String(p._id))) continue;
        lst.push(p); porCodigo.set(k, lst);
        if (!yaIds.has(String(p._id))) { productos.push(p); yaIds.add(String(p._id)); }
      }
    }
  }
  // Si el producto ya existe con ESE código como SKU (cargado antes, sin código de proveedor), es el mismo producto:
  // se vincula (se le completa el código del proveedor al aplicar) en vez de ofrecer crear uno nuevo que chocaría.
  const porSkuLibre = new Map();
  if (campo === 'codigoExterno' && !soloComparar) {
    for (let i = 0; i < claves.length; i += 1000) {
      const lote = claves.slice(i, i + 1000);
      const ps = await db.collection('productos_catalogo').find(Object.assign({ activo: { $ne: false }, sku: { $in: lote.concat(lote.map(codigoClave)) } }, filtroOrg(req))).toArray();
      for (const p of ps) {
        const k = codigoClave(p.sku);
        if (porCodigo.has(k)) continue; // ya matcheó por código externo
        const delOtro = p.proveedorId && String(p.proveedorId) !== String(prov._id);
        if (delOtro) continue;
        if (!porSkuLibre.has(k)) porSkuLibre.set(k, []);
        porSkuLibre.get(k).push(p);
      }
    }
    for (const [k, lst] of porSkuLibre) if (lst.length === 1) { porCodigo.set(k, lst); productos.push(lst[0]); }
  }
  // proveedores que aparecen en los productos (para elegir el costo más bajo y usar los márgenes del que gana)
  const provInfo = new Map();
  if (masBajo.activo) {
    const idsProv = new Set();
    for (const p of productos) { for (const e of p.codigosProveedor || []) if (e && e.proveedorId) idsProv.add(String(e.proveedorId)); if (p.costoProveedorId) idsProv.add(String(p.costoProveedorId)); if (p.proveedorId) idsProv.add(String(p.proveedorId)); }
    idsProv.delete(String(prov._id));
    const ps = idsProv.size ? await db.collection('proveedores').find({ _id: { $in: [...idsProv].map(oid).filter(Boolean) } }).project({ razonSocial: 1, nombreFantasia: 1, reglaImport: 1, descuentoCondicionPct: 1 }).toArray() : [];
    for (const x of ps) {
      provInfo.set(String(x._id), { nombre: x.nombreFantasia || x.razonSocial || '', margenes: (x.reglaImport && x.reglaImport.margenes) || [], desc: Number(x.descuentoCondicionPct) || 0 });
      for (const m of (x.reglaImport && x.reglaImport.margenes) || []) {
        if (listas.has(String(m.listaId))) continue;
        const l = await db.collection('productos_listas_precio').findOne(Object.assign({ _id: m.listaId }, filtroOrg(req)));
        if (l && l.formula !== 'cf_x_bulto') listas.set(String(l._id), l);
      }
    }
    provInfo.set(String(prov._id), { nombre: prov.nombreFantasia || prov.razonSocial || '', margenes: reglaOriginal.margenes || [], desc: Number(prov.descuentoCondicionPct) || 0 });
  }
  const enPesosMB = (costo, moneda) => (moneda === 'USD' ? (cotizacion ? costo * cotizacion : null) : costo);
  // Ofertas del producto: la de este proveedor (lo que trae la lista ahora) + las entradas guardadas de los demás + el costo actual del
  // producto si viene de un proveedor sin entrada todavía. Se compara en pesos con el descuento por condición de pago de cada uno.
  function elegirCostoMasBajo(p, propia) {
    const ofertas = [Object.assign({ esPropio: true }, propia)];
    const vistos = new Set([String(prov._id)]);
    for (const e of p.codigosProveedor || []) {
      if (!e || !e.proveedorId || vistos.has(String(e.proveedorId)) || !(e.costo > 0)) continue;
      vistos.add(String(e.proveedorId)); ofertas.push({ proveedorId: e.proveedorId, costo: e.costo, moneda: e.moneda || 'ARS', stock: e.stock != null ? e.stock : null });
    }
    const pc = p.costoProveedorId || p.proveedorId;
    if (pc && !vistos.has(String(pc)) && p.costo > 0) ofertas.push({ proveedorId: pc, costo: p.costo, moneda: p.moneda || 'ARS', stock: null });
    for (const o of ofertas) { const inf = provInfo.get(String(o.proveedorId)) || {}; const ps = enPesosMB(o.costo, o.moneda); o.efectivo = ps == null ? null : ps * (1 - (inf.desc || 0) / 100); o.proveedor = inf.nombre || ''; o.margenes = inf.margenes || []; }
    let validas = ofertas.filter(o => o.efectivo != null);
    if (masBajo.conStock) { const conStock = validas.filter(o => o.stock == null || o.stock > 0); if (conStock.length) validas = conStock; }
    validas.sort((a, b) => a.efectivo - b.efectivo || (b.esPropio ? 1 : 0) - (a.esPropio ? 1 : 0));
    return validas[0] || ofertas[0];
  }
  const ids = productos.map(p => p._id);
  const stockPrev = new Map();
  if (deposito && ids.length) {
    for (let i = 0; i < ids.length; i += 2000) {
      const rows = await db.collection('stock_actual').find(Object.assign({ depositoId: deposito._id, productoId: { $in: ids.slice(i, i + 2000) } }, filtroOrg(req))).toArray();
      rows.forEach(r => stockPrev.set(String(r.productoId), r.cantidad || 0));
    }
  }

  const cambios = [], sinMatch = [], duplicados = [], sinPrecio = [];
  const vistos = new Set();
  // códigos de la lista que ya existen como SKU de OTRO producto (al crear uno nuevo con ese SKU chocaría)
  const skuOcupados = new Set();
  if (campo === 'codigoExterno') {
    for (let i = 0; i < claves.length; i += 1000) {
      const lote = claves.slice(i, i + 1000).map(codigoClave);
      (await db.collection('productos_catalogo').find(Object.assign({ activo: { $ne: false }, sku: { $in: lote } }, filtroOrg(req))).project({ sku: 1 }).toArray()).forEach(x => skuOcupados.add(codigoClave(x.sku)));
    }
  }
  const rubrosTn = require('./rubrosTn'); const baseRubros = await rubrosTn.cargar(db, { orgId: req.orgId });
  // Primero la tabla guardada de este proveedor ("categoría del proveedor → rubro/subrubro"); si no está, el parecido de nombres.
  const equivRubro = (prov && prov.equivalenciasRubro) || {};
  const resolverRubro = texto => { const e = equivRubro[rubrosTn.clave(texto)]; if (e && e.rubro) return { rubro: e.rubro, subrubro: e.subrubro || '' }; return rubrosTn.resolver(baseRubros, texto); };
  const categoriasProv = new Map();
  for (const f of filas) { const t = String(f.rubroPortal || '').trim(); if (!t) continue; const k = rubrosTn.clave(t); const e = categoriasProv.get(k) || { texto: t, cant: 0 }; e.cant++; categoriasProv.set(k, e); }
  const factorDesc = regla.descuentos.reduce((a, d) => a * (1 - d / 100), 1);
  const decimales = regla.moneda === 'USD' ? 4 : 2;
  for (const f of filas) {
    const k = codigoClave(f.codigo);
    const cands = porCodigo.get(k) || [];
    if (!cands.length) {
      if (vistos.has(k)) continue;
      vistos.add(k);
      const n = { fila: f.fila, codigo: f.codigo, nombre: f.nombre, precioLista: f.precio, precioOriginal: f.precioOriginal || null, monedaOriginal: f.monedaOriginal || null, moneda: regla.moneda, precios: [], porM2: !!f.porM2, bulto: f.bulto > 0 ? f.bulto : null, marca: f.marca || '' };
      { const rr = resolverRubro(f.rubroPortal); n.rubro = rr.rubro; n.subrubro = rr.subrubro; n.rubroPortal = f.rubroPortal || ''; }
      if (f.precio != null && f.precio > 0) {
        let costo = f.precio * factorDesc * (1 + regla.recargoPct / 100);
        if (regla.ivaIncluido) costo = costo / 1.21;
        costo = redondear(costo, decimales);
        const costoPesos = regla.moneda === 'USD' ? costo * cotizacion : costo;
        n.costoNuevo = costo;
        for (const m of regla.margenes) {
          const l = listas.get(String(m.listaId));
          if (l.alcance === 'seleccion') continue; // un producto nuevo no está en ninguna selección
          n.precios.push({ listaId: String(l._id), lista: l.nombre, predeterminada: !!l.predeterminada, nuevo: aplicarMargen(costoPesos, m, 21, 21) });
        }
      }
      if (deposito && f.stock != null) n.stock = Math.max(0, redondear(f.stock, 3));
      n.skuOcupado = skuOcupados.has(k);
      sinMatch.push(n);
      continue;
    }
    if (cands.length > 1) { duplicados.push({ fila: f.fila, codigo: f.codigo, productos: cands.map(c => c.sku + ' – ' + c.nombre).slice(0, 4) }); continue; }
    if (vistos.has(k)) { duplicados.push({ fila: f.fila, codigo: f.codigo, productos: ['Código repetido en el archivo (se usó la primera fila)'] }); continue; }
    vistos.add(k);
    const p = cands[0];
    const c = { productoId: p._id, sku: p.sku, nombre: p.nombre, fila: f.fila, codigo: f.codigo, moneda: regla.moneda };
    const entrada = codProv.entradaDe(p, prov._id);
    c.entradaAnterior = entrada ? { codigo: entrada.codigo || '', costo: entrada.costo != null ? entrada.costo : null, moneda: entrada.moneda || null, stock: entrada.stock != null ? entrada.stock : null } : null;
    if (f.stock != null) c.stockLista = Math.max(0, redondear(f.stock, 3));
    if (soloComparar) {
      // Proveedor alternativo: no cambia códigos, rubros ni datos de la caja del producto; guarda su entrada (y el stock de su depósito).
      // El costo y los precios del producto solo cambian si está activado "usar el costo más bajo" y este proveedor resulta el más barato.
      c.vinculaCodigo = !entrada || codigoClave(entrada.codigo) !== k;
    } else {
      if (campo === 'codigoExterno' && codigoClave(p.codigoExterno) !== k && !(entrada && codigoClave(entrada.codigo) === k)) c.vinculaCodigo = true; // mismo producto cargado por SKU: se le asocia el código del proveedor
      // Dato de la caja que trae el portal: m² por caja (unidades por bulto) y si el precio es por m². Solo se completa; nunca se borra.
      if (f.bulto > 0 && (f.bultoSoloSiFalta ? !(Number(p.unidadesPorBulto) > 0) : Number(p.unidadesPorBulto) !== f.bulto)) c.bultoNuevo = f.bulto;
      // Precio por unidad/malla: si la ficha quedó con unidades por bulto (de importaciones anteriores), se quitan para que el precio de venta sea por unidad.
      if (f.porUnidad && Number(p.unidadesPorBulto) > 1) c.bultoQuitar = p.unidadesPorBulto;
      if (f.piezasM2 > 0) c.piezasM2 = f.piezasM2;
      // Rubro (de las categorías de Tiendanube) y marca que trae el portal: solo se completan si el producto no los tiene
      if (!p.rubro && f.rubroPortal) { const rr = resolverRubro(f.rubroPortal); if (rr.rubro) { c.rubroNuevo = rr.rubro; if (rr.subrubro && !p.subrubro) c.subrubroNuevo = rr.subrubro; } }
      if (!p.marca && f.marca) c.marcaNueva = f.marca;
      if (f.porM2 && p.unidad !== 'm2') c.pasaAM2 = true;
    }

    if (f.precio != null && f.precio > 0) {
      const iva = p.porcentajeIva != null ? p.porcentajeIva : 21;
      let costo = f.precio * factorDesc * (1 + regla.recargoPct / 100);
      if (regla.ivaIncluido) costo = costo / (1 + iva / 100);
      costo = redondear(costo, decimales);
      c.precioLista = f.precio; if (f.precioOriginal) { c.precioOriginal = f.precioOriginal; c.monedaOriginal = f.monedaOriginal; }
      c.costoProveedor = costo; // costo de ESTE proveedor (va a su entrada en codigosProveedor)
      // Costo que queda en el producto: el de este proveedor o, con "usar el costo más bajo", el más barato de todos sus proveedores
      const eleg = masBajo.activo ? elegirCostoMasBajo(p, { proveedorId: prov._id, costo, moneda: regla.moneda, stock: c.stockLista != null ? c.stockLista : null }) : null;
      // soloComparar: solo toca el producto si este proveedor es el más barato; si gana otro, ese costo ya lo puso la lista del otro
      // (salvo que el producto tenga hoy un costo distinto al del ganador: se corrige igual)
      let objetivo = null;
      if (!soloComparar) objetivo = eleg || { costo, moneda: regla.moneda, esPropio: true };
      else if (eleg && (eleg.esPropio || p.costo == null || p.moneda !== eleg.moneda || Math.abs(p.costo - eleg.costo) >= 0.005)) objetivo = eleg;
      if (soloComparar) {
        // la vista previa muestra la variación del costo de ESTE proveedor
        c.costoAnterior = entrada && entrada.costo != null ? entrada.costo : null;
        c.monedaAnterior = (entrada && entrada.moneda) || regla.moneda;
        c.costoNuevo = costo;
        const comparable = c.monedaAnterior === regla.moneda ? c.costoAnterior : null;
        c.variacionPct = comparable ? redondear((costo / comparable - 1) * 100, 1) : null;
        c.alerta = c.variacionPct != null && Math.abs(c.variacionPct) >= regla.alertaPct;
        c.cambiaCosto = c.costoAnterior == null || comparable !== costo;
        if (p.costo != null && (p.moneda || 'ARS') === regla.moneda && p.costo > 0) c.vsPrincipalPct = redondear((costo / p.costo - 1) * 100, 1);
        c.precios = [];
      }
      if (objetivo) {
        const costoP = objetivo.costo, monedaP = objetivo.moneda;
        const costoPesos = monedaP === 'USD' ? costoP * cotizacion : costoP;
        const ant = p.costo != null ? p.costo : null, monAnt = p.moneda || 'ARS';
        const comparableP = monAnt === monedaP ? ant : null;
        const cambiaP = ant == null || comparableP == null || Math.abs(comparableP - costoP) >= 0.00005;
        if (!soloComparar || cambiaP) {
          c.producto = { costo: costoP, moneda: monedaP, proveedorId: objetivo.proveedorId || prov._id, proveedor: objetivo.esPropio ? '' : (objetivo.proveedor || ''), anterior: ant, monedaAnterior: monAnt, cambia: cambiaP };
          if (!soloComparar) {
            c.costoAnterior = ant; c.monedaAnterior = monAnt; c.costoNuevo = costoP; c.moneda = monedaP;
            c.variacionPct = comparableP ? redondear((costoP / comparableP - 1) * 100, 1) : null;
            c.alerta = c.variacionPct != null && Math.abs(c.variacionPct) >= regla.alertaPct;
            c.cambiaCosto = cambiaP;
            if (!objetivo.esPropio) c.costoDe = objetivo.proveedor || 'otro proveedor';
          } else c.alerta = c.alerta || (comparableP ? Math.abs((costoP / comparableP - 1) * 100) >= regla.alertaPct : false);
          // márgenes: los de la regla del proveedor que da el costo (si tiene), si no los de esta regla
          // (y si ninguno de los dos tiene, los del proveedor principal del producto: ej. Ventamat sin márgenes usa los de Colomé)
          const princInfo = provInfo.get(String(p.proveedorId || '')) || {};
          const margenes = [objetivo.margenes, reglaOriginal.margenes, princInfo.margenes].find(x => x && x.length) || [];
          c.precios = [];
          for (const m of margenes) {
            const l = listas.get(String(m.listaId));
            if (!l) continue;
            if (l.alcance === 'seleccion' && !(l.productosIds || []).some(x => String(x) === String(p._id))) continue;
            const nuevo = aplicarMargen(costoPesos, m, p.porcentajeIva, 21);
            const antP = precioActual(p, l, cotizacion);
            c.precios.push({ listaId: String(l._id), lista: l.nombre, predeterminada: !!l.predeterminada, anterior: antP, nuevo, cambia: antP == null || Math.abs(antP - nuevo) >= 0.005 });
          }
        }
      }
    } else if (!(regla.stock.activo && f.stock != null)) {
      sinPrecio.push({ fila: f.fila, codigo: f.codigo, nombre: f.nombre || p.nombre });
      continue;
    }

    if (deposito && f.stock != null) {
      const nuevo = Math.max(0, redondear(f.stock, 3));
      const ant = stockPrev.has(String(p._id)) ? stockPrev.get(String(p._id)) : 0;
      c.stock = { anterior: ant, nuevo, cambia: Math.abs(ant - nuevo) > 0.0005 };
    }
    c.hayCambio = !!(c.vinculaCodigo || c.rubroNuevo || c.marcaNueva || c.cambiaCosto || c.bultoNuevo || c.bultoQuitar || c.pasaAM2 || (c.precios || []).some(x => x.cambia) || (c.producto && c.producto.cambia) || (c.stock && c.stock.cambia) || (soloComparar && c.stockLista != null && (!entrada || entrada.stock !== c.stockLista)));
    cambios.push(c);
  }

  // stock en 0 de lo que el proveedor ya no manda
  let aCero = [];
  if (deposito && regla.stock.ceroSiNoViene) {
    const enLista = new Set(cambios.map(c => String(c.productoId)));
    const delProv = await db.collection('productos_catalogo').find(Object.assign({ activo: { $ne: false } }, soloComparar ? { 'codigosProveedor.proveedorId': prov._id } : { proveedorId: prov._id }, filtroOrg(req))).project({ sku: 1, nombre: 1 }).toArray();
    const delIds = delProv.filter(p => !enLista.has(String(p._id)));
    if (delIds.length) {
      const rows = await db.collection('stock_actual').find(Object.assign({ depositoId: deposito._id, cantidad: { $gt: 0 }, productoId: { $in: delIds.map(p => p._id) } }, filtroOrg(req))).toArray();
      const nom = new Map(delProv.map(p => [String(p._id), p]));
      aCero = rows.map(r => ({ productoId: r.productoId, sku: nom.get(String(r.productoId)).sku, nombre: nom.get(String(r.productoId)).nombre, anterior: r.cantidad }));
    }
  }

  const resumen = {
    filasArchivo: filas.length, vinculados: cambios.length, sinMatch: sinMatch.length, duplicados: duplicados.length, sinPrecio: sinPrecio.length,
    costosCambian: cambios.filter(c => c.cambiaCosto).length,
    bultosCambian: cambios.filter(c => c.bultoNuevo || c.bultoQuitar || c.pasaAM2).length,
    preciosCambian: cambios.reduce((n, c) => n + (c.precios || []).filter(x => x.cambia).length, 0),
    stockCambia: cambios.filter(c => c.stock && c.stock.cambia).length + aCero.length,
    stockACero: aCero.length, alertas: cambios.filter(c => c.alerta).length,
    categoriasProveedor: Array.from(categoriasProv.values()).map(e => Object.assign(e, resolverRubro(e.texto))).sort((a, b) => b.cant - a.cant),
    deposito: deposito ? deposito.nombre : null, moneda: regla.moneda, cotizacionDolar: regla.moneda === 'USD' ? cotizacion : null,
    soloComparar, codigosNuevos: cambios.filter(c => c.vinculaCodigo).length, costoMasBajo: masBajo.activo,
    costoDeOtro: cambios.filter(c => c.costoDe).length, productosCambianCosto: cambios.filter(c => c.producto && c.producto.cambia).length,
    masBaratos: soloComparar ? cambios.filter(c => c.vsPrincipalPct != null && c.vsPrincipalPct < 0).length : null
  };
  return { cambios, sinMatch, duplicados, sinPrecio, aCero, resumen, deposito, listas, cotizacion };
}


// Carga manual del portal (22/10/2026): si el portal bloquea al sistema (protección anti-robots), el archivo bajado a mano
// desde el navegador se guarda acá y "Actualizar desde el portal" lo usa durante unas horas en vez de entrar al portal.
const HORAS_CARGA_MANUAL = 6;
async function filasDePortalProv(db, prov, reglaBase, req) {
  // Cotización del dólar: sirve para convertir las filas del portal que vienen en otra moneda que la regla (ver enMonedaDeLaRegla).
  const cot = req && req.orgId ? await db.collection('config_general').findOne({ orgId: req.orgId, clave: 'cotizacionDolar' }) : null;
  const regla = Object.assign({}, reglaBase, { cotizacionDolar: cot ? cot.valor : null });
  const carga = await db.collection('portal_cargas_manuales').findOne({ proveedorId: prov._id });
  if (carga && prov.portal && carga.tipo === prov.portal.tipo && Date.now() - new Date(carga.createdAt).getTime() < HORAS_CARGA_MANUAL * 3600 * 1000) {
    if (carga.tipo === 'vigorita') return portales.filasDeProductosVigorita(carga.productos, { moneda: regla && regla.moneda, cotizacion: regla && regla.cotizacionDolar, ignorarMoneda: !!(regla && regla.ignorarMonedaPortal) });
  }
  return portales.filasDePortal(prov.portal, regla);
}
router.post('/:id/portal/carga-manual', authAdmin, async (req, res) => {
  try {
    const productos = (req.body || {}).productos;
    if (!Array.isArray(productos) || !productos.length) throw err(400, 'El archivo no trae productos: bajalo de nuevo con el código indicado.');
    const out = await conReintento(async () => {
      const db = await getDb();
      const prov = await proveedorDeOrg(db, req);
      if (!prov.portal) throw err(400, 'Primero guardá la conexión del portal en esta ficha.');
      if (prov.portal.tipo !== 'vigorita') throw err(400, 'La carga manual todavía solo está disponible para Vigorita.');
      if (!productos.some(x => x && x.sku && x.prices)) throw err(400, 'El archivo no parece ser el catálogo de Vigorita (faltan sku y precios). Bajalo de nuevo con el código indicado, entrando con tu usuario.');
      const limpios = productos.filter(x => x && typeof x === 'object').map(x => ({
        sku: x.sku, name: x.name,
        prices: x.prices ? { price: x.prices.price, regular_price: x.prices.regular_price, currency_minor_unit: x.prices.currency_minor_unit } : null,
        tags: (x.tags || []).map(t => ({ name: t && t.name })),
        attributes: (x.attributes || []).map(a => ({ name: a && a.name, terms: ((a && a.terms) || []).slice(0, 1).map(t => ({ name: t && t.name })) })),
        images: (x.images || []).slice(0, 5).map(i => ({ src: i && i.src })),
        categories: (x.categories || []).map(c => ({ name: c && c.name }))
      }));
      await db.collection('portal_cargas_manuales').updateOne({ proveedorId: prov._id }, { $set: { orgId: prov.orgId, proveedorId: prov._id, tipo: prov.portal.tipo, productos: limpios, createdAt: new Date(), por: (req.usuario && req.usuario.nombre) || '' } }, { upsert: true });
      return { productos: limpios.length, horas: HORAS_CARGA_MANUAL };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

async function prepararCalculo(req) {
  const db = await getDb();
  const prov = await proveedorDeOrg(db, req);
  if (!prov.reglaImport) throw err(400, 'Primero guardá la regla de importación de este proveedor.');
  const regla = prov.reglaImport;
  const desdePortal = !!(req.body || {}).desdePortal;
  const filas = desdePortal ? await filasDePortalProv(db, prov, regla, req) : filasDeArchivo((req.body || {}).archivoBase64, regla);
  if (!filas.length) throw err(400, desdePortal ? 'El portal no devolvió productos.' : 'No encontré filas con código en el archivo. Revisá la fila de encabezado y la columna de código.');
  const calc = await calcular(db, req, prov, regla, filas);
  return { db, prov, regla, calc };
}

// Tabla "categoría del proveedor → rubro/subrubro del sistema" (se arma una vez y se usa en cada importación)
router.get('/:id/rubros-opciones', authAdmin, async (req, res) => {
  try {
    const db = await getDb(); await proveedorDeOrg(db, req);
    const b = await require('./rubrosTn').cargar(db, { orgId: req.orgId });
    const ops = [];
    b.rubros.sort((x, y) => x.nombre.localeCompare(y.nombre)).forEach(r => { ops.push({ rubro: r.nombre, subrubro: '' }); b.subs.filter(s => String(s.rubroId) === String(r._id)).sort((x, y) => x.nombre.localeCompare(y.nombre)).forEach(s => ops.push({ rubro: r.nombre, subrubro: s.nombre })); });
    res.json({ opciones: ops });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.put('/:id/rubros-equivalencias', authAdmin, async (req, res) => {
  try {
    const db = await getDb(); const prov = await proveedorDeOrg(db, req); const rt = require('./rubrosTn');
    const mapa = (req.body || {}).mapa || {}; const eq = Object.assign({}, prov.equivalenciasRubro || {});
    for (const texto of Object.keys(mapa)) { const k = rt.clave(texto); if (!k) continue; const v = mapa[texto] || {}; if (v.rubro) eq[k] = { rubro: String(v.rubro), subrubro: String(v.subrubro || ''), texto }; else if (v.quitar) delete eq[k]; }
    await db.collection('proveedores').updateOne({ _id: prov._id }, { $set: { equivalenciasRubro: eq } });
    res.json({ ok: true, guardadas: Object.keys(eq).length });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.post('/:id/preview', authAdmin, async (req, res) => {
  try {
    const { calc } = await conReintento(() => prepararCalculo(req));
    // se muestran primero las alertas y las que más cambian
    const ordenadas = calc.cambios.filter(c => c.hayCambio).sort((a, b) => (b.alerta ? 1 : 0) - (a.alerta ? 1 : 0) || Math.abs(b.variacionPct || 0) - Math.abs(a.variacionPct || 0));
    res.json({
      resumen: calc.resumen,
      muestra: ordenadas.slice(0, 300).map(c => ({ sku: c.sku, nombre: c.nombre, fila: c.fila, precioLista: c.precioLista, precioOriginal: c.precioOriginal || null, monedaOriginal: c.monedaOriginal || null, costoAnterior: c.costoAnterior, monedaAnterior: c.monedaAnterior, costoNuevo: c.costoNuevo, moneda: c.moneda, variacionPct: c.variacionPct, alerta: c.alerta, precios: c.precios, stock: c.stock, bultoNuevo: c.bultoNuevo || null, bultoQuitar: c.bultoQuitar || null, piezasM2: c.piezasM2 || null, vsPrincipalPct: c.vsPrincipalPct != null ? c.vsPrincipalPct : null, costoDe: c.costoDe || null, producto: c.producto || null })),
      hayMas: ordenadas.length > 300,
      sinMatch: calc.sinMatch.slice(0, 500), duplicados: calc.duplicados.slice(0, 50), sinPrecio: calc.sinPrecio.slice(0, 50),
      aCero: calc.aCero.slice(0, 100).map(a => ({ sku: a.sku, nombre: a.nombre, anterior: a.anterior }))
    });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

const TANDA = 500;
router.post('/:id/aplicar', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando.');
    const omitirAlertas = !!(req.body || {}).omitirAlertas;
    const out = await conReintento(async () => {
      const { db, prov, regla, calc } = await prepararCalculo(req);
      const ahora = new Date();
      const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
      const aplicables = calc.cambios.filter(c => c.hayCambio && !(omitirAlertas && c.alerta));
      const omitidos = calc.cambios.filter(c => c.hayCambio && omitirAlertas && c.alerta).length;
      let costos = 0, precios = 0, stocks = 0, bultos = 0, vinculados = 0, rubrosCompletados = 0;

      for (let i = 0; i < aplicables.length; i += TANDA) {
        const lote = aplicables.slice(i, i + TANDA);
        const opsProd = [], opsStock = [], movs = [];
        for (const c of lote) {
          if (regla.soloComparar) {
            // Solo para comparar: únicamente la entrada de este proveedor en el producto (+ el stock de su depósito)
            const datos = { proveedor: prov.razonSocial || '', codigo: String(c.codigo).trim(), actualizadoEn: ahora };
            if (c.costoProveedor != null) { datos.costo = c.costoProveedor; datos.moneda = regla.moneda; datos.precioLista = c.precioLista != null ? c.precioLista : null; }
            if (c.stockLista != null) datos.stock = c.stockLista;
            if (c.vinculaCodigo) vinculados++;
            opsProd.push(...codProv.opsEntrada(c.productoId, prov._id, datos));
            // "usar el costo más bajo": este proveedor es el más barato (o hay que corregir el costo al del más barato)
            if (c.producto && c.producto.cambia) {
              opsProd.push({ updateOne: { filter: { _id: c.productoId }, update: { $set: { costo: c.producto.costo, moneda: c.producto.moneda, costoActualizadoEn: ahora, costoProveedorId: oid(c.producto.proveedorId) || prov._id, updatedAt: ahora } } } });
              costos++;
            }
            if (c.producto) {
              for (const pr of (c.precios || [])) {
                const lid = new ObjectId(pr.listaId);
                if (!pr.cambia) continue;
                opsProd.push({ updateOne: { filter: { _id: c.productoId, preciosPorLista: { $not: { $type: 'array' } } }, update: { $set: { preciosPorLista: [] } } } });
                if (pr.predeterminada) opsProd.push({ updateOne: { filter: { _id: c.productoId }, update: { $set: { precio: pr.nuevo } } } });
                opsProd.push({ updateOne: { filter: { _id: c.productoId }, update: { $set: { 'preciosPorLista.$[e].precio': pr.nuevo } }, arrayFilters: [{ 'e.listaId': lid }] } });
                opsProd.push({ updateOne: { filter: { _id: c.productoId, 'preciosPorLista.listaId': { $ne: lid } }, update: { $push: { preciosPorLista: { listaId: lid, precio: pr.nuevo } } } } });
                precios++;
              }
            }
            if (c.stock && c.stock.cambia) agregarStock(c.productoId, c.stock.anterior, c.stock.nuevo);
            continue;
          }
          const set = { updatedAt: ahora };
          if (c.vinculaCodigo) { set.codigoExterno = String(c.codigo).trim(); set.proveedorId = prov._id; set.proveedor = prov.razonSocial || ''; vinculados++; }
          if (c.costoNuevo != null && c.cambiaCosto !== false) { set.costo = c.costoNuevo; set.moneda = c.moneda; set.costoActualizadoEn = ahora; set.costoProveedorId = (c.producto && oid(c.producto.proveedorId)) || prov._id; costos++; }
          for (const pr of (c.precios || [])) if (pr.predeterminada) set.precio = pr.nuevo;
          if (c.bultoNuevo) { set.unidadesPorBulto = c.bultoNuevo; bultos++; }
          else if (c.bultoQuitar) { set.unidadesPorBulto = null; bultos++; }
          if (c.pasaAM2) { set.unidad = 'm2'; set.tipoUnidad = 'superficie'; }
          if (c.rubroNuevo) { set.rubro = c.rubroNuevo; if (c.subrubroNuevo) set.subrubro = c.subrubroNuevo; rubrosCompletados++; }
          if (c.marcaNueva) set.marca = c.marcaNueva;
          opsProd.push({ updateOne: { filter: { _id: c.productoId }, update: { $set: set } } });
          if ((c.precios || []).length) opsProd.push({ updateOne: { filter: { _id: c.productoId, preciosPorLista: { $not: { $type: 'array' } } }, update: { $set: { preciosPorLista: [] } } } });
          for (const pr of (c.precios || [])) {
            const lid = new ObjectId(pr.listaId);
            opsProd.push({ updateOne: { filter: { _id: c.productoId }, update: { $set: { 'preciosPorLista.$[e].precio': pr.nuevo } }, arrayFilters: [{ 'e.listaId': lid }] } });
            opsProd.push({ updateOne: { filter: { _id: c.productoId, 'preciosPorLista.listaId': { $ne: lid } }, update: { $push: { preciosPorLista: { listaId: lid, precio: pr.nuevo } } } } });
            if (pr.cambia) precios++;
          }
          if (c.stock && c.stock.cambia) { agregarStock(c.productoId, c.stock.anterior, c.stock.nuevo); }
        }
        function agregarStock(productoId, ant, nuevo) {
          const dif = nuevo - ant;
          opsStock.push({ updateOne: { filter: Object.assign({ productoId, depositoId: calc.deposito._id }, filtroOrg(req)), update: { $set: { cantidad: nuevo, actualizadoEn: ahora }, $setOnInsert: Object.assign({ productoId, depositoId: calc.deposito._id }, filtroOrg(req)) }, upsert: true } });
          movs.push({ productoId, depositoId: calc.deposito._id, tipo: dif > 0 ? 'ingreso' : 'egreso', cantidad: Math.abs(dif), motivo: `Lista de ${prov.razonSocial} (${ant} → ${nuevo})`, sucursal: '', codigoExterno: '', observaciones: '', usuarioNombre, fecha: ahora, orgId: req.orgId, createdAt: ahora });
          stocks++;
        }
        if (opsProd.length) await db.collection('productos_catalogo').bulkWrite(opsProd, { ordered: true });
        if (opsStock.length) { await db.collection('stock_actual').bulkWrite(opsStock, { ordered: false }); await db.collection('stock_movimientos').insertMany(movs, { ordered: false }); }
      }
      // Proveedor principal: se mantiene al día también su entrada en codigosProveedor (código + costo de SU lista), para que el
      // comparador lo tenga aunque después otro proveedor pase a ser el principal. Solo se escribe lo que cambió.
      if (!regla.soloComparar) {
        const ops = [];
        for (const c of calc.cambios) {
          if (c.costoProveedor == null) continue;
          const a = c.entradaAnterior;
          const st = c.stockLista != null ? c.stockLista : (a ? a.stock : null);
          if (a && codigoClave(a.codigo) === codigoClave(c.codigo) && a.costo === c.costoProveedor && a.moneda === regla.moneda && a.stock === st) continue;
          const datos = { proveedor: prov.razonSocial || '', codigo: String(c.codigo).trim(), costo: c.costoProveedor, moneda: regla.moneda, precioLista: c.precioLista != null ? c.precioLista : null, actualizadoEn: ahora };
          if (c.stockLista != null) datos.stock = c.stockLista;
          ops.push(...codProv.opsEntrada(c.productoId, prov._id, datos));
        }
        for (let i = 0; i < ops.length; i += TANDA * 3) await db.collection('productos_catalogo').bulkWrite(ops.slice(i, i + TANDA * 3), { ordered: true });
      }
      // productos nuevos que Mato eligió agregar
      const creados = [], noCreados = [];
      let totalPorCrear = 0;
      let pedidos = Array.isArray((req.body || {}).crear) ? req.body.crear : [];
      if ((req.body || {}).crearTodos) {
        const todos = calc.sinMatch.filter(n => n.costoNuevo != null && !n.skuOcupado);
        totalPorCrear = todos.length;
        pedidos = todos.slice(0, Math.max(1, Math.min(parseInt(req.body.lote, 10) || 300, 500))).map(n => ({ codigo: n.codigo, sku: n.codigo, nombre: n.nombre }));
      }
      if (pedidos.length && regla.soloComparar) {
        for (const pd of pedidos) noCreados.push({ codigo: pd.codigo, motivo: 'Este proveedor es "solo para comparar": su lista no crea productos. Emparejalo con un producto existente (Buscar equivalencias).' });
        pedidos = [];
      }
      if (pedidos.length) {
        const porCod = new Map(calc.sinMatch.map(n => [codigoClave(n.codigo), n]));
        const margenPre = regla.margenes.length ? regla.margenes : [];
        for (const pd of pedidos) {
          const n = porCod.get(codigoClave(pd.codigo));
          const sku = String(pd.sku || pd.codigo || '').trim().toUpperCase();
          const nombre = String(pd.nombre || n && n.nombre || pd.codigo || '').trim();
          if (!n) {
            const yaEsta = calc.cambios.some(c => codigoClave(c.codigo) === codigoClave(pd.codigo));
            noCreados.push({ codigo: pd.codigo, motivo: yaEsta ? 'Ya existe en el sistema: se actualiza como producto existente (no hace falta crearlo).' : 'La lista que trae el portal ahora no incluye este código (¿cambió la moneda de la regla o la lista?). Generá la vista previa de nuevo.' });
            continue;
          }
          if (n.costoNuevo == null) { noCreados.push({ codigo: pd.codigo, motivo: 'No tiene precio en la lista.' }); continue; }
          if (!sku || !nombre) { noCreados.push({ codigo: pd.codigo, motivo: 'Falta el SKU o el nombre.' }); continue; }
          if (await db.collection('productos_catalogo').findOne(Object.assign({ sku, activo: { $ne: false } }, filtroOrg(req)))) { noCreados.push({ codigo: pd.codigo, motivo: `Ya hay un producto con el SKU ${sku}.` }); continue; }
          const doc = {
            sku, nombre, unidad: n.porM2 ? 'm2' : 'unidad', tipoUnidad: n.porM2 ? 'superficie' : 'unidad', disponiblePara: 'todos', tipoProducto: 'simple',
            rubro: n.rubro || '', subrubro: n.subrubro || '', marca: n.marca || '', codigoBarra: '', embalaje: '', descripcion: '', notas: '',
            codigoExterno: regla.matchPor === 'codigoExterno' ? String(n.codigo).trim() : '', proveedor: prov.razonSocial || '', proveedorId: prov._id,
            costo: n.costoNuevo, moneda: n.moneda, porcentajeIva: 21, impuestoInterno: null, unidadesPorBulto: n.bulto || null, fechaVencimiento: null,
            stockeable: true, aceptaStockNegativo: false, trazable: false, utilizaVariantes: false, indicaCtdBultos: false,
            costoProductoId: null, cantidadMinima: null, stockIdeal: null,
            precio: null, preciosPorLista: n.precios.map(pr => ({ listaId: new ObjectId(pr.listaId), precio: pr.nuevo })),
            costoActualizadoEn: ahora, costoProveedorId: prov._id, activo: true, orgId: req.orgId, createdAt: ahora, updatedAt: ahora
          };
          const cf = n.precios.find(pr => pr.predeterminada);
          if (cf) doc.precio = cf.nuevo;
          const ins = await db.collection('productos_catalogo').insertOne(doc);
          creados.push({ codigo: n.codigo, sku, nombre, rubro: n.rubro || '', rubroPortal: n.rubroPortal || '' });
          if (calc.deposito && n.stock != null && n.stock > 0) {
            await db.collection('stock_actual').updateOne(Object.assign({ productoId: ins.insertedId, depositoId: calc.deposito._id }, filtroOrg(req)), { $set: { cantidad: n.stock, actualizadoEn: ahora }, $setOnInsert: Object.assign({ productoId: ins.insertedId, depositoId: calc.deposito._id }, filtroOrg(req)) }, { upsert: true });
            await db.collection('stock_movimientos').insertOne({ productoId: ins.insertedId, depositoId: calc.deposito._id, tipo: 'ingreso', cantidad: n.stock, motivo: `Alta desde lista de ${prov.razonSocial} (0 → ${n.stock})`, sucursal: '', codigoExterno: '', observaciones: '', usuarioNombre, fecha: ahora, orgId: req.orgId, createdAt: ahora });
          }
        }
      }
      // productos que el proveedor dejó de mandar → stock 0
      if (calc.aCero.length) {
        const opsStock = [], movs = [];
        for (const a of calc.aCero) {
          opsStock.push({ updateOne: { filter: Object.assign({ productoId: a.productoId, depositoId: calc.deposito._id }, filtroOrg(req)), update: { $set: { cantidad: 0, actualizadoEn: ahora } } } });
          movs.push({ productoId: a.productoId, depositoId: calc.deposito._id, tipo: 'egreso', cantidad: a.anterior, motivo: `Lista de ${prov.razonSocial}: ya no figura (${a.anterior} → 0)`, sucursal: '', codigoExterno: '', observaciones: '', usuarioNombre, fecha: ahora, orgId: req.orgId, createdAt: ahora });
          stocks++;
        }
        for (let i = 0; i < opsStock.length; i += TANDA) {
          await db.collection('stock_actual').bulkWrite(opsStock.slice(i, i + TANDA), { ordered: false });
          await db.collection('stock_movimientos').insertMany(movs.slice(i, i + TANDA), { ordered: false });
        }
      }
      const resumen = Object.assign({}, calc.resumen, { costosActualizados: costos, bultosActualizados: bultos, productosVinculados: vinculados, preciosActualizados: precios, stocksActualizados: stocks, omitidosPorAlerta: omitidos, productosCreados: creados.length, creadosSinRubro: creados.filter(c => !c.rubro).length, rubrosCompletados, noCreados, totalPorCrear });
      await db.collection('proveedores_import_log').insertOne({ orgId: req.orgId, proveedorId: prov._id, fecha: ahora, archivo: (req.body || {}).desdePortal ? 'Portal ' + ((prov.portal && prov.portal.tipo) || '') : String((req.body || {}).nombreArchivo || '').slice(0, 200), usuario: usuarioNombre, resumen });
      return resumen;
    });
    res.json({ ok: true, resumen: out });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ---- Portal del proveedor (usuario y clave cifrados; la clave nunca vuelve al navegador)
// ---- Equivalencias por descripción (una sola vez): si el proveedor cambió sus códigos, se busca para cada fila de su
// lista el producto nuestro que más se le parece por nombre, y al confirmar se guarda el código nuevo como "código del proveedor".
const { tokensNombre, parecidoConMedida: parecido, tokensProveedor, parecidoProveedor } = require('./similitud');
// Rehacer la base de un proveedor: desactiva (no borra) sus productos para volver a crearlos desde su lista.
// Se conservan ventas, compras y stock históricos. Reversible: /reactivar-productos.
function filtroProductosDeProveedor(prov, req) {
  return Object.assign({ $or: [{ proveedorId: prov._id }, ...(prov.razonSocial ? [{ proveedor: prov.razonSocial }] : [])] }, filtroOrg(req));
}
router.get('/:id/productos-proveedor', authAdmin, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      const prov = await proveedorDeOrg(db, req);
      const f = filtroProductosDeProveedor(prov, req);
      return { activos: await db.collection('productos_catalogo').countDocuments(Object.assign({ activo: { $ne: false } }, f)), inactivos: await db.collection('productos_catalogo').countDocuments(Object.assign({ activo: false, desactivadoPorImport: prov._id }, f)) };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.post('/:id/desactivar-productos', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando.');
    const out = await conReintento(async () => {
      const db = await getDb();
      const prov = await proveedorDeOrg(db, req);
      if (String((req.body || {}).confirmar || '').trim().toLowerCase() !== 'desactivar') throw err(400, 'Falta la confirmación.');
      const r = await db.collection('productos_catalogo').updateMany(Object.assign({ activo: { $ne: false } }, filtroProductosDeProveedor(prov, req)), { $set: { activo: false, desactivadoPorImport: prov._id, desactivadoEn: new Date() } });
      return { ok: true, desactivados: r.modifiedCount };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.post('/:id/reactivar-productos', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando.');
    const out = await conReintento(async () => {
      const db = await getDb();
      const prov = await proveedorDeOrg(db, req);
      // solo los que no chocan con un SKU activo nuevo
      const lista = await db.collection('productos_catalogo').find(Object.assign({ activo: false, desactivadoPorImport: prov._id }, filtroOrg(req))).project({ sku: 1 }).toArray();
      let n = 0;
      for (const p of lista) {
        if (p.sku && await db.collection('productos_catalogo').findOne(Object.assign({ sku: p.sku, activo: { $ne: false } }, filtroOrg(req)))) continue;
        await db.collection('productos_catalogo').updateOne({ _id: p._id }, { $set: { activo: true }, $unset: { desactivadoPorImport: '', desactivadoEn: '' } }); n++;
      }
      return { ok: true, reactivados: n, omitidos: lista.length - n };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/:id/equivalencias', authAdmin, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      const prov = await proveedorDeOrg(db, req);
      if (!prov.reglaImport) throw err(400, 'Primero guardá la regla de importación de este proveedor.');
      const regla = prov.reglaImport;
      const desdePortal = !!(req.body || {}).desdePortal;
      const filas = desdePortal ? await filasDePortalProv(db, prov, regla, req) : filasDeArchivo((req.body || {}).archivoBase64, regla);
      if (regla.soloComparar) return equivalenciasSoloComparar(db, req, prov, filas, (req.body || {}).proveedorBaseId);
      const productos = await db.collection('productos_catalogo').find(Object.assign({ activo: { $ne: false } }, filtroOrg(req))).project({ sku: 1, nombre: 1, codigoExterno: 1, proveedorId: 1, proveedor: 1 }).toArray();
      const campo = regla.matchPor === 'sku' ? 'sku' : 'codigoExterno';
      const codigosLista = new Set(filas.map(f => codigoClave(f.codigo)));
      // productos que ya están vinculados con alguna fila de la lista: no se tocan
      const vinculados = new Set(productos.filter(p => codigosLista.has(codigoClave(p[campo]))).map(p => String(p._id)));
      const delProv = p => (p.proveedorId && String(p.proveedorId) === String(prov._id)) || (prov.razonSocial && norm(p.proveedor) === norm(prov.razonSocial));
      let candidatos = productos.filter(p => !vinculados.has(String(p._id)) && delProv(p));
      const soloDelProveedor = candidatos.length > 0;
      if (!soloDelProveedor) candidatos = productos.filter(p => !vinculados.has(String(p._id)));
      const cand = candidatos.map(p => ({ p, t: tokensNombre(p.nombre) }));
      const sinVincular = [], vistos = new Set();
      for (const f of filas) {
        const k = codigoClave(f.codigo);
        if (!k || vistos.has(k) || vinculados.has('c:' + k)) continue;
        vistos.add(k);
        if (productos.some(p => codigoClave(p[campo]) === k)) continue; // esta fila ya tiene su producto
        sinVincular.push(f);
      }
      const propuestas = sinVincular.map(f => {
        const tf = tokensNombre(f.nombre);
        const tops = cand.map(c => ({ c, s: parecido(tf, c.t) })).filter(x => x.s >= 0.3).sort((a, b) => b.s - a.s).slice(0, 3);
        return { codigo: f.codigo, nombre: f.nombre, precio: f.precio, tops };
      });
      // un producto nuestro solo se propone para una fila: gana la de mayor parecido
      const mejorPorProducto = new Map();
      propuestas.forEach((pr, i) => { const t = pr.tops[0]; if (t) { const id = String(t.c.p._id); const prev = mejorPorProducto.get(id); if (!prev || t.s > prev.s) mejorPorProducto.set(id, { s: t.s, i }); } });
      const filasOut = propuestas.map((pr, i) => {
        const t = pr.tops[0];
        const seguro = !!t && t.s >= 0.6 && (!pr.tops[1] || t.s - pr.tops[1].s >= 0.1) && mejorPorProducto.get(String(t.c.p._id)).i === i;
        return { codigo: pr.codigo, nombre: pr.nombre, seguro, candidatos: pr.tops.map(x => ({ productoId: String(x.c.p._id), sku: x.c.p.sku || '', nombre: x.c.p.nombre || '', codigoActual: x.c.p.codigoExterno || '', parecido: Math.round(x.s * 100) })) };
      });
      const usados = new Set(filasOut.flatMap(f => f.candidatos.map(c => c.productoId)));
      const sinFila = candidatos.filter(c => !usados.has(String(c._id))).length;
      return { matchPor: regla.matchPor, soloDelProveedor, filasLista: filas.length, sinVincular: filasOut.length, propuestas: filasOut.slice(0, 600), hayMas: filasOut.length > 600, productosSinFila: sinFila };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Proveedor "solo para comparar" (12/12/2026, Ventamat vs Colomé: ninguno usa el código de fábrica y el proveedor nuevo tiene
// muchos artículos que no vendemos). Se parte de NUESTROS productos (los que todavía no tienen código de este proveedor; opcional:
// solo los de un proveedor base, ej. Colomé) y a cada uno se le busca su fila en la lista por parecido de nombre, con la medida
// (60x60...) como requisito. Las filas de la lista que no se parecen a ningún producto nuestro se ignoran: no se crean ni se
// proponen. Mato tilda o corrige cada par antes de guardar; lo guardado queda para las próximas actualizaciones.
async function equivalenciasSoloComparar(db, req, prov, filas, proveedorBaseId) {
  const base = oid(proveedorBaseId);
  const q = Object.assign({ activo: { $ne: false }, 'codigosProveedor.proveedorId': { $ne: prov._id } }, base ? { proveedorId: base } : {}, filtroOrg(req));
  const productos = (await db.collection('productos_catalogo').find(q).project({ sku: 1, nombre: 1, codigoExterno: 1, proveedorId: 1, rubro: 1, marca: 1 }).toArray())
    .filter(p => !(p.proveedorId && String(p.proveedorId) === String(prov._id)));
  // filas de la lista que todavía no están emparejadas con ningún producto
  const yaUsados = new Set((await db.collection('productos_catalogo').find(Object.assign({ 'codigosProveedor.proveedorId': prov._id }, filtroOrg(req))).project({ codigosProveedor: 1 }).toArray())
    .map(p => codigoClave((codProv.entradaDe(p, prov._id) || {}).codigo)));
  const vistos = new Set(), libres = [];
  for (const f of filas) { const k = codigoClave(f.codigo); if (!k || vistos.has(k) || yaUsados.has(k)) continue; vistos.add(k); libres.push({ f, t: tokensProveedor(f.nombre) }); }
  // índice palabra → filas, para no comparar cada producto contra miles de filas
  const indice = new Map();
  libres.forEach((x, i) => x.t.forEach(w => { if (!indice.has(w)) indice.set(w, []); indice.get(w).push(i); }));
  const porFila = new Map(); // i → [{ p, s }]
  let sinPar = 0;
  for (const p of productos) {
    const tp = tokensProveedor(p.nombre);
    const raras = tp.filter(w => indice.has(w)).sort((a, b) => indice.get(a).length - indice.get(b).length).slice(0, 4);
    const posibles = new Set(); raras.forEach(w => indice.get(w).forEach(i => posibles.add(i)));
    const tops = [...posibles].map(i => ({ i, s: parecidoProveedor(libres[i].t, tp) })).filter(x => x.s >= 0.5).sort((a, b) => b.s - a.s).slice(0, 3);
    if (!tops.length) { sinPar++; continue; }
    for (const x of tops) { if (!porFila.has(x.i)) porFila.set(x.i, []); porFila.get(x.i).push({ p, s: x.s }); }
  }
  const filasOut = [...porFila.entries()].map(([i, lst]) => {
    lst.sort((a, b) => b.s - a.s);
    const tops = lst.slice(0, 3);
    return { i, codigo: libres[i].f.codigo, nombre: libres[i].f.nombre, precio: libres[i].f.precio, tops };
  });
  // cada producto nuestro se propone (marcado) solo en la fila donde más se parece
  const mejorDeProducto = new Map();
  filasOut.forEach((r, j) => { const t = r.tops[0]; const id = String(t.p._id); const prev = mejorDeProducto.get(id); if (!prev || t.s > prev.s) mejorDeProducto.set(id, { s: t.s, j }); });
  const out = filasOut.map((r, j) => {
    const t = r.tops[0];
    const seguro = t.s >= 0.6 && (!r.tops[1] || t.s - r.tops[1].s >= 0.1) && mejorDeProducto.get(String(t.p._id)).j === j;
    return { codigo: r.codigo, nombre: r.nombre, precio: r.precio, seguro, mejor: t.s, candidatos: r.tops.map(x => ({ productoId: String(x.p._id), sku: x.p.sku || '', nombre: x.p.nombre || '', codigoActual: x.p.codigoExterno || '', parecido: Math.round(x.s * 100) })) };
  }).sort((a, b) => (b.seguro - a.seguro) || (b.mejor - a.mejor));
  return { matchPor: 'codigoExterno', soloComparar: true, productosBuscados: productos.length, productosSinPar: sinPar, filasLista: filas.length, filasIgnoradas: libres.length - out.length, sinVincular: out.length, seguros: out.filter(x => x.seguro).length, propuestas: out.slice(0, 1500), hayMas: out.length > 1500 };
}

router.post('/:id/equivalencias/aplicar', authAdmin, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      const prov = await proveedorDeOrg(db, req);
      if (!prov.reglaImport || prov.reglaImport.matchPor === 'sku') throw err(400, 'Las equivalencias se guardan como "código del proveedor": cambiá en la regla "Vincular por" a "Código del proveedor".');
      const pares = Array.isArray((req.body || {}).pares) ? req.body.pares : [];
      if (prov.reglaImport.soloComparar) {
        // Se guarda el código de este proveedor en el producto, sin tocar su código externo ni su proveedor principal (Colomé)
        let guardados = 0; const rechazados = []; const ops = [];
        const usadosCodigos = new Set(), usadosProd = new Set();
        for (const par of pares.slice(0, 3000)) {
          const codigo = String(par.codigo == null ? '' : par.codigo).trim();
          const pid = oid(par.productoId);
          if (!codigo || !pid) continue;
          if (usadosCodigos.has(codigoClave(codigo)) || usadosProd.has(String(pid))) { rechazados.push({ codigo, motivo: 'repetido en la selección' }); continue; }
          const otro = await db.collection('productos_catalogo').findOne(Object.assign({ _id: { $ne: pid }, activo: { $ne: false }, codigosProveedor: { $elemMatch: { proveedorId: prov._id, codigo } } }, filtroOrg(req)));
          if (otro) { rechazados.push({ codigo, motivo: 'ese código ya lo tiene "' + (otro.nombre || otro.sku) + '"' }); continue; }
          if (!(await db.collection('productos_catalogo').findOne(Object.assign({ _id: pid }, filtroOrg(req)), { projection: { _id: 1 } }))) { rechazados.push({ codigo, motivo: 'producto no encontrado' }); continue; }
          ops.push(...codProv.opsEntrada(pid, prov._id, { proveedor: prov.razonSocial || '', codigo, emparejadoEn: new Date() }));
          guardados++; usadosCodigos.add(codigoClave(codigo)); usadosProd.add(String(pid));
        }
        if (ops.length) await db.collection('productos_catalogo').bulkWrite(ops, { ordered: true });
        return { ok: true, guardados, rechazados };
      }
      let guardados = 0; const rechazados = [];
      const usadosCodigos = new Set(), usadosProd = new Set();
      for (const par of pares.slice(0, 2000)) {
        const codigo = String(par.codigo == null ? '' : par.codigo).trim();
        const pid = oid(par.productoId);
        if (!codigo || !pid) continue;
        if (usadosCodigos.has(codigoClave(codigo)) || usadosProd.has(String(pid))) { rechazados.push({ codigo, motivo: 'repetido en la selección' }); continue; }
        const otro = await db.collection('productos_catalogo').findOne(Object.assign({ codigoExterno: codigo, _id: { $ne: pid }, activo: { $ne: false }, $or: [{ proveedorId: prov._id }, { proveedorId: { $exists: false } }, { proveedorId: null }] }, filtroOrg(req)));
        if (otro) { rechazados.push({ codigo, motivo: 'ese código ya lo tiene "' + (otro.nombre || otro.sku) + '"' }); continue; }
        const r = await db.collection('productos_catalogo').updateOne(Object.assign({ _id: pid }, filtroOrg(req)), { $set: { codigoExterno: codigo, proveedorId: prov._id, proveedor: prov.razonSocial || '', updatedAt: new Date() } });
        if (r.matchedCount) { guardados++; usadosCodigos.add(codigoClave(codigo)); usadosProd.add(String(pid)); } else rechazados.push({ codigo, motivo: 'producto no encontrado' });
      }
      return { ok: true, guardados, rechazados };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/:id/portal', authAdmin, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const prov = await proveedorDeOrg(await getDb(), req);
      const p = prov.portal || null;
      return { conectores: Object.entries(portales.CONECTORES).map(([tipo, c]) => ({ tipo, nombre: c.nombre, url: c.url, usuarioEs: c.usuarioEs || '', conFamilias: !!c.conFamilias })),
        portal: p ? { tipo: p.tipo, usuario: p.usuario || '', tieneClave: !!p.claveCifrada, tieneDosPasos: !!p.totpCifrado, ultimaConexion: p.ultimaConexion || null, familias: p.familias || [] } : null };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.get('/:id/portal/muestra', authAdmin, async (req, res) => {
  try {
    const out = await conReintento(async () => portales.muestraDePortal((await proveedorDeOrg(await getDb(), req)).portal, String(req.query.sku || '').trim() || null));
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.put('/:id/portal', authAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const tipo = String(b.tipo || '').trim();
    if (!portales.CONECTORES[tipo]) throw err(400, 'Elegí un portal de la lista.');
    const usuario = String(b.usuario || '').trim();
    if (!usuario) throw err(400, 'Falta el usuario (mail) del portal.');
    await conReintento(async () => {
      const db = await getDb();
      const prov = await proveedorDeOrg(db, req);
      const previo = prov.portal || {};
      const portal = { tipo, usuario, claveCifrada: previo.claveCifrada || null, totpCifrado: previo.totpCifrado || null, ultimaConexion: previo.ultimaConexion || null, familias: Array.isArray(b.familias) ? b.familias.map(x => String(x).trim()).filter(Boolean).slice(0, 200) : (previo.familias || []) };
      if (b.clave) portal.claveCifrada = portales.cifrar(String(b.clave));
      if (b.secretoDosPasos) portal.totpCifrado = portales.cifrar(String(b.secretoDosPasos).trim());
      if (b.quitarDosPasos) portal.totpCifrado = null;
      if (!portal.claveCifrada) throw err(400, 'Falta la clave del portal.');
      await db.collection('proveedores').updateOne({ _id: prov._id }, { $set: { portal, updatedAt: new Date() } });
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
// Familias que ofrece el portal (Ventamat), para elegir cuáles leer
router.get('/:id/portal/familias', authAdmin, async (req, res) => {
  try {
    const prov = await conReintento(async () => proveedorDeOrg(await getDb(), req));
    res.json(Object.assign(await portales.familiasDePortal(prov.portal), { elegidas: (prov.portal && prov.portal.familias) || [] }));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.delete('/:id/portal', authAdmin, async (req, res) => {
  try {
    await conReintento(async () => {
      const db = await getDb();
      const prov = await proveedorDeOrg(db, req);
      await db.collection('proveedores').updateOne({ _id: prov._id }, { $unset: { portal: '' }, $set: { updatedAt: new Date() } });
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/:id/historial', authAdmin, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb();
      const prov = await proveedorDeOrg(db, req);
      return db.collection('proveedores_import_log').find(Object.assign({ proveedorId: prov._id }, filtroOrg(req))).sort({ fecha: -1 }).limit(15).toArray();
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});


// ---------------------------------------------------------------------------
// Fotos desde la página web del proveedor (27/10/2026, pedido de Mato: traer las fotos de misionesdeco.com para después
// subirlas a Tiendanube). Se guardan solo los LINKS de las fotos (no los archivos) por código de artículo ("Art.: BC3102"),
// en proveedor_fotos_web; al crear productos en Tiendanube se usan esos links. Dos pasos que maneja la pantalla en tandas:
//   1) /fotos-web/descubrir: recorre la home y las categorías y devuelve los links de producto.
//   2) /fotos-web/leer: lee de a pocas páginas de producto y guarda código + fotos.
// ---------------------------------------------------------------------------
const UA_WEB = 'Mozilla/5.0 (compatible; PiedraNegraBot/1.0; +https://metroscuadrados.onrender.com)';
function baseWebSegura(v) {
  let u; try { u = new URL(String(v || '').trim()); } catch (e) { throw err(400, 'Escribí la dirección de la página, por ejemplo https://www.misionesdeco.com/'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw err(400, 'La dirección tiene que empezar con https://');
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|\[)/i.test(u.hostname) || !u.hostname.includes('.')) throw err(400, 'Esa dirección no es válida.');
  return u;
}
async function bajarHtml(url) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA_WEB, 'Accept': 'text/html,*/*', 'Accept-Language': 'es-AR,es;q=0.9' }, signal: ctl.signal, redirect: 'follow' });
    if (!r.ok) return '';
    return await r.text();
  } catch (e) { return ''; } finally { clearTimeout(t); }
}
function linksDe(html, base) {
  const out = new Set();
  const re = /href\s*=\s*["']([^"'#?]+)["']/gi; let m;
  while ((m = re.exec(html))) { try { const u = new URL(m[1], base); if (u.hostname === base.hostname) out.add(u.origin + u.pathname.replace(/\/?$/, '/')); } catch (e) {} }
  return [...out];
}
async function enTandas(lista, n, fn) { const res = []; for (let i = 0; i < lista.length; i += n) res.push(...await Promise.all(lista.slice(i, i + n).map(fn))); return res; }

router.post('/:id/fotos-web/descubrir', authAdmin, async (req, res) => {
  try {
    const db = await getDb(); await proveedorDeOrg(db, req);
    const base = baseWebSegura((req.body || {}).url);
    const rutaProd = /\/producto\/[^/]+\/$/, rutaCat = /\/(tienda|categoria-producto|categoria|productos?|shop)\/[^/]+(\/[^/]+){0,3}\/$/, rutaPag = /\/page\/\d+\/$/;
    const productos = new Set(), vistas = new Set();
    let cola = [base.origin + '/'];
    for (let nivel = 0; nivel < 5 && cola.length && vistas.size < 220; nivel++) {
      const lote = cola.filter(u => !vistas.has(u)).slice(0, 220 - vistas.size); lote.forEach(u => vistas.add(u)); cola = [];
      const htmls = await enTandas(lote, 5, u => bajarHtml(u));
      htmls.forEach(h => { for (const l of linksDe(h, base)) { if (rutaProd.test(l)) productos.add(l); else if (nivel < 4 && (rutaCat.test(l) || rutaPag.test(l)) && !vistas.has(l)) cola.push(l); } });
      cola = [...new Set(cola)];
    }
    res.json({ productos: [...productos], paginasRevisadas: vistas.size });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

function leerProductoWeb(html, url, base) {
  const texto = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const cm = texto.match(/\bArt\s*\.?\s*:?\s*([A-Z0-9][A-Z0-9\-._]{2,24})/i);
  if (!cm) return null;
  const codigo = cm[1].toUpperCase();
  // Datos técnicos del producto (medidas, espesor, piezas por m², dónde se aplica…): el texto que sigue al "Art.:" hasta "Inspiración" / "Productos relacionados".
  let resto = texto.slice(texto.indexOf(cm[0]) + cm[0].length).replace(/^\s*[A-Z0-9\-._]*/i, m0 => m0.toUpperCase() === codigo ? '' : m0);
  const corte = resto.search(/Inspiraci[oó]n|Productos relacionados|Compart[ií]|Puntos de venta|Newsletter|Suscrib/i);
  if (corte >= 0) resto = resto.slice(0, corte);
  const etiquetas = /\b(Medidas?|Espesor|N[º°o]\.? de piezas[^:]{0,20}|Piezas por m2|Peso|Rendimiento|Colocaci[oó]n|Terminaci[oó]n|Aplicable en|Formato|Acabado|Material)\b/gi;
  resto = resto.replace(etiquetas, m0 => '\n' + m0).replace(/\s+\n/g, '\n').trim();
  const descripcion = resto.length >= 8 ? resto.slice(0, 1500) : '';
  const abs = s => { try { return new URL(String(s).replace(/&amp;/g, '&'), base).href; } catch (e) { return ''; } };
  const imgs = [];
  const og = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
  if (og) imgs.push(abs(og[1]));
  const re = /(?:src|data-src|data-lazy-src|href)\s*=\s*["']([^"']+\.(?:webp|jpe?g|png)(?:\?[^"']*)?)["']/gi; let m;
  while ((m = re.exec(html))) { const u = abs(m[1]); if (u && /\/media\//i.test(u) && u.toLowerCase().includes(codigo.toLowerCase())) imgs.push(u); }
  const nm = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) || html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const nombre = nm ? nm[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 150) : '';
  const imagenes = [...new Set(imgs.filter(Boolean))].filter(u => !/logo/i.test(u)).slice(0, 8);
  return { codigo, nombre, url, imagenes, descripcion };
}

router.post('/:id/fotos-web/leer', authAdmin, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb(); const prov = await proveedorDeOrg(db, req);
      const base = baseWebSegura((req.body || {}).url);
      const urls = (Array.isArray((req.body || {}).urls) ? req.body.urls : []).map(String).filter(u => { try { return new URL(u).hostname === base.hostname; } catch (e) { return false; } }).slice(0, 12);
      let guardadas = 0, sinCodigo = 0, sinFoto = 0;
      const rs = await enTandas(urls, 4, async u => leerProductoWeb(await bajarHtml(u), u, base));
      for (const p of rs) {
        if (!p) { sinCodigo++; continue; }
        if (!p.imagenes.length && !p.descripcion) { sinFoto++; continue; }
        await db.collection('proveedor_fotos_web').updateOne({ proveedorId: prov._id, codigoClave: codigoClave(p.codigo) }, { $set: { orgId: prov.orgId || req.orgId, proveedorId: prov._id, codigo: p.codigo, codigoClave: codigoClave(p.codigo), nombre: p.nombre, url: p.url, imagenes: p.imagenes, descripcion: p.descripcion || '', at: new Date() } }, { upsert: true });
        guardadas++;
      }
      return { guardadas, sinCodigo, sinFoto };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/:id/fotos-web/resumen', authAdmin, async (req, res) => {
  try {
    const out = await conReintento(async () => {
      const db = await getDb(); const prov = await proveedorDeOrg(db, req);
      const fotos = await db.collection('proveedor_fotos_web').find({ proveedorId: prov._id })    .project({ codigoClave: 1, codigo: 1, nombre: 1, descripcion: 1 }).toArray();
      const claves = new Set(fotos.map(f => f.codigoClave));
      const prods = await db.collection('productos_catalogo').find(Object.assign({ proveedorId: prov._id, activo: { $ne: false } }, filtroOrg(req))).project({ codigoExterno: 1, sku: 1, nombre: 1 }).toArray();
      const con = prods.filter(p => claves.has(codigoClave(p.codigoExterno || p.sku))).length;
      const nuestras = new Set(prods.map(p => codigoClave(p.codigoExterno || p.sku)));
      const sinFoto = prods.filter(p => !claves.has(codigoClave(p.codigoExterno || p.sku)));
      return { guardadas: fotos.length, productos: prods.length, productosConFoto: con, productosSinFoto: prods.length - con,
        conDescripcion: fotos.filter(f => f.descripcion).length, ejemploDescripcion: (fotos.find(f => f.descripcion) || {}).descripcion || '',
        sinFotoMuestra: sinFoto.slice(0, 80).map(p => ({ codigo: p.codigoExterno || p.sku || '', nombre: p.nombre || '' })),
        webSinProducto: fotos.filter(f => !nuestras.has(f.codigoClave)).slice(0, 80).map(f => ({ codigo: f.codigo, nombre: f.nombre })) };
    });
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;
module.exports._interno = { parseNumero, aplicarMargen, filasDeArchivo, filasTodasLasHojas, leerProductoWeb, linksDe, resolverColumna, letraDeIdx };
