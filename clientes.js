// ---------------------------------------------------------------------------
// Clientes — registro maestro de clientes (siguiente paso de migrar todo lo
// que hoy se lleva en Dux a este sistema, decisión con Mato, 28/9/2026).
//
// Mismo criterio que Productos: los campos se alinean a propósito con los
// mismos que usa Dux al crear un cliente (relevado de "Crea y gestiona tus
// clientes" en su ayuda oficial), para que cargar lo que ya existe en Dux
// sea directo — de ahí en más se sacan o agregan campos según haga falta.
//
// Campo obligatorio, igual que en Dux: `apellidoRazonSocial` y
// `categoriaFiscal`. Todo lo demás es opcional, también igual que en Dux
// (a diferencia de Productos, donde el SKU/Código si es obligatorio acá
// porque así lo pidió Mato).
//
// PENDIENTE DE DECISIÓN (ver roadmap-modulos.md, "Entidades compartidas"):
// Visitas y CRM (oportunidades) siguen teniendo su propio bloque de texto
// suelto de cliente — todavía no se migraron a apuntar acá con un
// `clienteId`. Este módulo es el punto de partida para esa entidad
// compartida, pero la migración de Visitas/CRM es un paso aparte, a
// propósito no incluido en esta primera versión.
//
// Colección nueva (en la misma base `calculadora_m2`):
//   clientes : { codigo, apellidoRazonSocial, nombre, nombreFantasia, sexo,
//     tipoCliente, origenCliente, fechaNacimiento, noEditable,
//     limiteCtaCteFacturacion, limiteCtaCtePedido, categoriaFiscal,
//     tipoDocumento, numeroDocumento, cuit, listaPrecioPorDefecto,
//     condicionPago, porcentajeDescuento, vendedor,
//     tipoComprobantePorDefecto, transporteEntregaPorDefecto,
//     lugarEntregaPorDefecto, provincia, localidad, domicilio, barrio,
//     codigoPostal, zona, telefono, fax, companiaCelular, celular,
//     personaContacto, email, paginaWeb, observaciones, descripcion,
//     notas, activo, orgId, createdAt, updatedAt }
//
// Módulo con clave propia ('clientes'), datos separados por organización
// (mismo mecanismo orgId/resolverOrg/filtroOrg que el resto de la app).
//
// Integración (en server.js):
//   const clientesRouter = require('./clientes');
//   app.use('/api/clientes', clientesRouter);
// ---------------------------------------------------------------------------

const express = require('express');
const { MongoClient, ObjectId } = require('mongodb');
const { authUsuario, requiereModulo, resolverOrg, filtroOrg, filtroOrgClientes } = require('./usuarios');
const { exportarXlsx, exportarPlantillaXlsx, parsearXlsxBase64 } = require('./importExport');
const { elegirClienteUnico, clientesActivos } = require('./clienteVinculo');

const router = express.Router();
const DB_NAME = 'calculadora_m2';

let mongoClient;
let mongoConectando = null;
// Índices (1/10/2026, mismo motivo que en productos.js: "que ande más
// fluido" — la búsqueda de clientes de Nueva Venta recorría la colección
// entera en cada letra tipeada).
let indicesListos = false;
async function asegurarIndices(db) {
  if (indicesListos) return;
  indicesListos = true;
  try {
    const col = db.collection('clientes');
    await Promise.all([
      col.createIndex({ orgId: 1, activo: 1, apellidoRazonSocial: 1 }),
      col.createIndex({ orgId: 1, cuit: 1 }),
      col.createIndex({ orgId: 1, codigo: 1 }),
      db.collection('cuenta_corriente_movimientos').createIndex({ clienteId: 1, fecha: -1, createdAt: -1 }),
      db.collection('cuenta_corriente_saldos').createIndex({ clienteId: 1 }, { unique: true })
    ]);
  } catch (e) {
    indicesListos = false;
    console.error('No se pudieron crear los índices de clientes:', e.message);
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

const authAdmin = [authUsuario, resolverOrg, requiereModulo('clientes')];

const CATEGORIAS_FISCALES_VALIDAS = ['consumidor_final', 'exento', 'monotributista', 'responsable_inscripto', 'exterior', 'iva_no_alcanzado'];
const TIPOS_DOCUMENTO_VALIDOS = ['cuil', 'cuit', 'dni', 'pasaporte'];
const SEXOS_VALIDOS = ['femenino', 'masculino'];
const TIPOS_COMPROBANTE_VALIDOS = ['comprobante_venta', 'factura'];
const TIPOS_MOVIMIENTO_CC_VALIDOS = ['debito', 'credito'];

// -----------------------------------------------------------------------
// Cuenta corriente — libro de deuda/pago por cliente, independiente de en
// qué caja/banco entró la plata (eso lo lleva Tesorería). Pedido de Mato
// (2/10/2026): "tambien en tesoreria deberiamos poder realizar una
// cobranza en la cuenta del cliente, para lo que tenemos que crear la
// cuenta corriente del cliente para ver los movimientos dentro de la
// ficha del cliente".
//
// Débito = el cliente debe más (se genera una venta, por el total).
// Crédito = el cliente debe menos (un cobro, atado a una venta puntual o
// "a cuenta" sin venta puntual). Un cobro contra una venta (ventas.js
// POST /:id/pagos) genera acá un crédito Y, por separado, el ingreso de
// plata de verdad en Tesorería (aplicarMovimientoCuenta, en tesoreria.js)
// — son dos cosas distintas: una es "cuánto me debe el cliente", la otra
// es "en qué caja/banco está la plata". Un "cobro a cuenta" desde
// Tesorería (sin venta puntual, ver POST /cobros-cuenta-cliente en
// tesoreria.js) solo toca esta cuenta corriente (y, si no es cheque,
// también Tesorería) — no hay una venta puntual a la que reducirle el
// saldo.
//
// Mismo criterio que aplicarMovimientoCuenta en tesoreria.js: esto SÍ se
// comparte entre routers (en vez de reimplementarlo en cada uno), porque
// es lógica de negocio sensible al dinero, no una lectura liviana para
// armar un formulario. Se cuelga de `router` (no de `module.exports`
// directamente) por el mismo motivo documentado en tesoreria.js: más
// abajo `module.exports = router` reemplaza el objeto exports entero, y
// dejarla en module.exports acá se perdería sin avisar.
//
// Colecciones nuevas:
//   cuenta_corriente_movimientos: { clienteId, clienteNombre, tipo
//     (debito/credito), monto, moneda, concepto, origen
//     (venta/cobro_venta/cobro_cuenta), ventaId, chequeId, observaciones,
//     usuarioNombre, fecha, orgId, createdAt } — libro inmutable, sin
//     PUT/DELETE, mismo criterio que tesoreria_movimientos/stock_movimientos.
//   cuenta_corriente_saldos: { clienteId, saldo, actualizadoEn } — caché
//     por cliente, actualizado con $inc en cada movimiento (saldo > 0 =
//     el cliente debe; saldo < 0 = tiene a favor / pagó por adelantado).
// -----------------------------------------------------------------------
async function registrarMovimientoCuentaCorriente(db, req, { clienteId, clienteNombre, tipo, monto, moneda, concepto, origen, ventaId, chequeId, observaciones, fecha, extra }) {
  if (!clienteId) throw err(400, 'Falta el cliente');
  if (!TIPOS_MOVIMIENTO_CC_VALIDOS.includes(tipo)) throw err(400, 'Tipo de movimiento de cuenta corriente inválido');
  const montoNum = Number(monto);
  if (!Number.isFinite(montoNum) || montoNum <= 0) throw err(400, 'El monto tiene que ser mayor a 0');
  const usuarioNombre = (req.usuario && req.usuario.nombre) ? req.usuario.nombre : '';
  const movimiento = {
    clienteId, clienteNombre: clienteNombre || '', tipo, monto: montoNum, moneda: moneda || 'ARS',
    concepto: concepto || '', origen: origen || 'manual',
    ventaId: ventaId || null, chequeId: chequeId || null, observaciones: observaciones || '',
    usuarioNombre, fecha: fecha || new Date(), orgId: req.orgId, createdAt: new Date()
  };
  if (extra) Object.assign(movimiento, extra); // ej. tipoValor/recibo del cobro (listado de Cobranza)
  await db.collection('cuenta_corriente_movimientos').insertOne(movimiento);
  const delta = tipo === 'debito' ? montoNum : -montoNum;
  await db.collection('cuenta_corriente_saldos').updateOne(
    { clienteId },
    { $inc: { saldo: delta }, $set: { actualizadoEn: new Date() }, $setOnInsert: { clienteId } },
    { upsert: true }
  );
  return movimiento;
}
router.registrarMovimientoCuentaCorriente = registrarMovimientoCuentaCorriente;

// Columnas del Excel de import/export (30/9/2026, pedido de Mato: "todas
// las bases tengo que tener la posibilidad de importar y exportar") — ver
// importExport.js para el formato de esta lista y cómo se usa.
const COLUMNAS_CLIENTES = [
  { clave: 'codigo', titulo: 'Código' },
  { clave: 'apellidoRazonSocial', titulo: 'Apellido / Razón social' },
  { clave: 'nombre', titulo: 'Nombre' },
  { clave: 'nombreFantasia', titulo: 'Nombre de fantasía' },
  { clave: 'categoriaFiscal', titulo: 'Categoría fiscal' },
  { clave: 'tipoDocumento', titulo: 'Tipo de documento' },
  { clave: 'numeroDocumento', titulo: 'Número de documento' },
  { clave: 'cuit', titulo: 'CUIT/CUIL' },
  { clave: 'tipoCliente', titulo: 'Tipo de cliente' },
  { clave: 'vendedor', titulo: 'Vendedor' },
  { clave: 'condicionPago', titulo: 'Condición de pago' },
  { clave: 'porcentajeDescuento', titulo: 'Descuento %', tipo: 'numero' },
  { clave: 'provincia', titulo: 'Provincia' },
  { clave: 'localidad', titulo: 'Localidad' },
  { clave: 'domicilio', titulo: 'Domicilio' },
  { clave: 'barrio', titulo: 'Barrio' },
  { clave: 'codigoPostal', titulo: 'Código postal' },
  { clave: 'telefono', titulo: 'Teléfono' },
  { clave: 'celular', titulo: 'Celular' },
  { clave: 'email', titulo: 'Email' },
  { clave: 'personaContacto', titulo: 'Persona de contacto' },
  { clave: 'observaciones', titulo: 'Observaciones' },
  { clave: 'notas', titulo: 'Notas' }
];

function normalizarTexto(v) { return (v === undefined || v === null) ? '' : String(v).trim(); }
function normalizarBooleano(v) { return !!v; }

function normalizarOpcional(v) {
  const s = normalizarTexto(v);
  return s ? s : null;
}

function normalizarNumeroOpcional(v, etiqueta) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw err(400, `${etiqueta} tiene que ser un número mayor o igual a 0`);
  return n;
}

function normalizarEnumOpcional(v, opciones, etiqueta) {
  const s = normalizarTexto(v).toLowerCase();
  if (!s) return null;
  if (!opciones.includes(s)) throw err(400, `${etiqueta} inválido (opciones: ${opciones.join(', ')})`);
  return s;
}

function normalizarFechaOpcional(v, etiqueta) {
  if (v === undefined || v === null || v === '') return null;
  const d = new Date(v);
  if (isNaN(d.getTime())) throw err(400, `${etiqueta} inválida`);
  return d;
}

async function validarCodigoUnico(db, req, codigo, idExcluir) {
  if (!codigo) return;
  const match = Object.assign({ codigo, activo: { $ne: false } }, filtroOrgClientes(req));
  if (idExcluir) match._id = { $ne: idExcluir };
  const existente = await db.collection('clientes').findOne(match);
  if (existente) throw err(400, `Ya hay otro cliente activo con el código "${codigo}" (${existente.apellidoRazonSocial}).`);
}

async function validarCuitUnico(db, req, cuit, idExcluir) {
  if (!cuit) return;
  const match = Object.assign({ cuit, activo: { $ne: false } }, filtroOrgClientes(req));
  if (idExcluir) match._id = { $ne: idExcluir };
  const existente = await db.collection('clientes').findOne(match);
  if (existente) throw err(400, `Ya hay otro cliente activo con el CUIT/CUIL "${cuit}" (${existente.apellidoRazonSocial}).`);
}

// Campos alineados con la ficha de cliente de Dux — ver comentario de
// cabecera. Apellido/razón social y categoría fiscal son obligatorios,
// igual que en Dux; todo el resto es opcional, también igual que en Dux.
function validarCliente(body) {
  const apellidoRazonSocial = normalizarTexto(body.apellidoRazonSocial);
  if (!apellidoRazonSocial) throw err(400, 'El apellido / razón social es obligatorio');
  const categoriaFiscal = normalizarEnumOpcional(body.categoriaFiscal, CATEGORIAS_FISCALES_VALIDAS, 'Categoría fiscal');
  if (!categoriaFiscal) throw err(400, 'La categoría fiscal es obligatoria');

  const codigo = normalizarOpcional(body.codigo);
  const nombre = normalizarTexto(body.nombre);
  const nombreFantasia = normalizarTexto(body.nombreFantasia);
  const sexo = normalizarEnumOpcional(body.sexo, SEXOS_VALIDOS, 'Sexo');
  const tipoCliente = normalizarTexto(body.tipoCliente);
  const origenCliente = normalizarTexto(body.origenCliente);
  const fechaNacimiento = normalizarFechaOpcional(body.fechaNacimiento, 'La fecha de nacimiento');
  const noEditable = normalizarBooleano(body.noEditable);
  const limiteCtaCteFacturacion = normalizarNumeroOpcional(body.limiteCtaCteFacturacion, 'El límite de cta. cte. en facturación');
  const limiteCtaCtePedido = normalizarNumeroOpcional(body.limiteCtaCtePedido, 'El límite de cta. cte. en pedido');

  const tipoDocumento = normalizarEnumOpcional(body.tipoDocumento, TIPOS_DOCUMENTO_VALIDOS, 'Tipo de documento');
  const numeroDocumento = normalizarTexto(body.numeroDocumento);
  const cuit = normalizarOpcional(body.cuit);
  const listaPrecioPorDefecto = normalizarTexto(body.listaPrecioPorDefecto);
  const condicionPago = normalizarTexto(body.condicionPago);
  const porcentajeDescuento = normalizarNumeroOpcional(body.porcentajeDescuento, 'El porcentaje de descuento');
  const vendedor = normalizarTexto(body.vendedor);
  const tipoComprobantePorDefecto = normalizarEnumOpcional(body.tipoComprobantePorDefecto, TIPOS_COMPROBANTE_VALIDOS, 'Tipo de comprobante por defecto');
  const transporteEntregaPorDefecto = normalizarTexto(body.transporteEntregaPorDefecto);
  const lugarEntregaPorDefecto = normalizarTexto(body.lugarEntregaPorDefecto);

  const provincia = normalizarTexto(body.provincia);
  const localidad = normalizarTexto(body.localidad);
  const domicilio = normalizarTexto(body.domicilio);
  const barrio = normalizarTexto(body.barrio);
  const codigoPostal = normalizarTexto(body.codigoPostal);
  const zona = normalizarTexto(body.zona);
  const telefono = normalizarTexto(body.telefono);
  const fax = normalizarTexto(body.fax);
  const companiaCelular = normalizarTexto(body.companiaCelular);
  const celular = normalizarTexto(body.celular);
  const personaContacto = normalizarTexto(body.personaContacto);
  const email = normalizarTexto(body.email);
  const paginaWeb = normalizarTexto(body.paginaWeb);
  const observaciones = normalizarTexto(body.observaciones);
  const descripcion = normalizarTexto(body.descripcion);
  const notas = normalizarTexto(body.notas);

  return {
    codigo, apellidoRazonSocial, nombre, nombreFantasia, sexo, tipoCliente, origenCliente,
    fechaNacimiento, noEditable, limiteCtaCteFacturacion, limiteCtaCtePedido,
    categoriaFiscal, tipoDocumento, numeroDocumento, cuit, listaPrecioPorDefecto,
    condicionPago, porcentajeDescuento, vendedor, tipoComprobantePorDefecto,
    transporteEntregaPorDefecto, lugarEntregaPorDefecto,
    provincia, localidad, domicilio, barrio, codigoPostal, zona, telefono, fax,
    companiaCelular, celular, personaContacto, email, paginaWeb, observaciones,
    descripcion, notas,
    // No mandarle mails automáticos (comprobantes, recibos) a este cliente.
    noEnviarMails: body.noEnviarMails === true || body.noEnviarMails === 'true'
  };
}

// Saldo de cada cliente (cache cuenta_corriente_saldos, el mismo de su cuenta corriente). Positivo = nos debe; negativo = a favor del cliente.
router.get('/resumen-saldos', authAdmin, async (req, res) => {
  try {
    const saldos = await conReintento(async () => {
      const db = await getDb();
      // Las dos consultas en paralelo y sin armar un $in gigante: se cruzan en memoria (clienteId se guarda como ObjectId).
      const [cli, docs] = await Promise.all([
        db.collection('clientes').find(Object.assign({}, filtroOrgClientes(req))).project({ _id: 1 }).toArray(),
        db.collection('cuenta_corriente_saldos').find({}).project({ clienteId: 1, saldo: 1 }).toArray()
      ]);
      const propios = new Set(cli.map(c => String(c._id)));
      const out = {};
      docs.forEach(d => { const k = String(d.clienteId); if (propios.has(k)) out[k] = Math.round((d.saldo || 0) * 100) / 100; });
      return out;
    });
    res.json({ saldos });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Revisión masiva de categoría fiscal contra el padrón de ARCA (16/10/2026, pedido de Mato: clientes con CUIT que son
// Responsable Inscripto pero quedaron cargados con otra categoría, por eso la factura salía B). Se hace por tandas para
// no pasarse de tiempo: el frontend va llamando con `desde` hasta terminar. Solo propone pasar a Responsable Inscripto.
router.post('/revisar-categorias-arca', authAdmin, async (req, res) => {
  try {
    const arca = require('./arca');
    const emision = require('./fiscalEmision');
    const db = await getDb();
    if (!req.orgId) return res.status(400).json({ error: 'Elegí una sucursal para consultar ARCA.' });
    const cfg = await emision.getConfig(db, req.orgId);
    if (!cfg.certPem) return res.status(400).json({ error: 'Falta configurar la conexión con ARCA (módulo Fiscal) en esta sucursal.' });
    const desde = Math.max(0, parseInt(req.body && req.body.desde, 10) || 0);
    const TANDA = 15;
    const todos = await db.collection('clientes').find(Object.assign({ activo: { $ne: false }, categoriaFiscal: { $ne: 'responsable_inscripto' } }, filtroOrgClientes(req))).sort({ _id: 1 }).toArray();
    const conCuit = todos.map(c => {
      const dig = arca.soloDigitos(c.cuit || ((c.tipoDocumento === 'cuit' || c.tipoDocumento === 'cuil') ? c.numeroDocumento : '') || '');
      return { c, cuit: dig };
    }).filter(x => x.cuit.length === 11 && arca.cuitValido(x.cuit));
    const tanda = conCuit.slice(desde, desde + TANDA);
    const cambios = [], errores = [];
    for (const x of tanda) {
      try {
        const d = await arca.consultarCuit(db, cfg, x.cuit);
        if (d.categoriaFiscal === 'responsable_inscripto') cambios.push({ id: String(x.c._id), nombre: x.c.apellidoRazonSocial || '', cuit: x.cuit, de: x.c.categoriaFiscal || '', a: 'responsable_inscripto' });
      } catch (e) { errores.push({ nombre: x.c.apellidoRazonSocial || '', cuit: x.cuit, error: e.message }); }
    }
    const siguiente = desde + TANDA;
    res.json({ total: conCuit.length, siguiente: siguiente < conCuit.length ? siguiente : null, cambios, errores });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/aplicar-categorias', authAdmin, async (req, res) => {
  try {
    const db = await getDb();
    const lista = Array.isArray(req.body && req.body.cambios) ? req.body.cambios : [];
    let n = 0;
    for (const c of lista) {
      if (c.a !== 'responsable_inscripto' || !ObjectId.isValid(c.id)) continue;
      const r = await db.collection('clientes').updateOne(Object.assign({ _id: new ObjectId(c.id) }, filtroOrgClientes(req)), { $set: { categoriaFiscal: 'responsable_inscripto', updatedAt: new Date() } });
      n += r.modifiedCount;
    }
    res.json({ actualizados: n });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/', authAdmin, async (req, res) => {
  try {
    const soloActivos = req.query.incluirInactivos !== '1';
    const match = Object.assign({}, filtroOrgClientes(req));
    if (soloActivos) match.activo = { $ne: false };
    if (req.query.q) {
      const re = new RegExp(String(req.query.q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      match.$and = [{ $or: [{ apellidoRazonSocial: re }, { nombre: re }, { codigo: re }, { cuit: re }, { numeroDocumento: re }] }];
    }
    const clientes = await conReintento(async () => {
      const db = await getDb();
      return db.collection('clientes').find(match).sort({ apellidoRazonSocial: 1 }).toArray();
    });
    res.json(clientes);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Import / export en Excel (.xlsx) — ver importExport.js.
// -----------------------------------------------------------------------

router.get('/export', authAdmin, async (req, res) => {
  try {
    const match = Object.assign({ activo: { $ne: false } }, filtroOrgClientes(req));
    const clientes = await conReintento(async () => {
      const db = await getDb();
      return db.collection('clientes').find(match).sort({ apellidoRazonSocial: 1 }).toArray();
    });
    exportarXlsx(res, 'clientes.xlsx', COLUMNAS_CLIENTES, clientes);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/plantilla-import', authAdmin, (req, res) => {
  exportarPlantillaXlsx(res, 'plantilla-clientes.xlsx', COLUMNAS_CLIENTES);
});

// Importa filas de un Excel: si viene Código o CUIT y ya existe un
// cliente activo con ese mismo dato, lo actualiza; si no, lo crea. Nunca
// aborta el archivo entero por una fila con error — esa fila se saltea y
// se informa en `errores`.
router.post('/import', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando antes de importar.');
    const filas = parsearXlsxBase64((req.body || {}).archivoBase64, COLUMNAS_CLIENTES);
    if (!filas.length) throw err(400, 'El Excel no tiene filas de datos');

    const resultado = await conReintento(async () => {
      const db = await getDb();
      let creados = 0, actualizados = 0;
      const errores = [];
      for (const fila of filas) {
        try {
          const datos = validarCliente(fila);
          let existente = null;
          if (datos.codigo) {
            existente = await db.collection('clientes').findOne(Object.assign({ codigo: datos.codigo, activo: { $ne: false } }, filtroOrgClientes(req)));
          }
          if (!existente && datos.cuit) {
            existente = await db.collection('clientes').findOne(Object.assign({ cuit: datos.cuit, activo: { $ne: false } }, filtroOrgClientes(req)));
          }
          const ahora = new Date();
          if (existente) {
            await db.collection('clientes').updateOne(
              { _id: existente._id },
              { $set: Object.assign({}, datos, { updatedAt: ahora }) }
            );
            actualizados++;
          } else {
            await db.collection('clientes').insertOne(
              Object.assign({}, datos, { activo: true, orgId: req.orgId, createdAt: ahora, updatedAt: ahora })
            );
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

router.post('/', authAdmin, async (req, res) => {
  try {
    if (!req.orgId) throw err(400, 'Elegí con qué organización estás trabajando antes de crear un cliente.');
    const datos = validarCliente(req.body || {});
    const doc = await conReintento(async () => {
      const db = await getDb();
      await validarCodigoUnico(db, req, datos.codigo, null);
      await validarCuitUnico(db, req, datos.cuit, null);
      const ahora = new Date();
      const nuevo = Object.assign({}, datos, { activo: true, orgId: req.orgId, createdAt: ahora, updatedAt: ahora });
      const r = await db.collection('clientes').insertOne(nuevo);
      return Object.assign({ _id: r.insertedId }, nuevo);
    });
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.put('/:id', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const datos = validarCliente(req.body || {});
    const doc = await conReintento(async () => {
      const db = await getDb();
      await validarCodigoUnico(db, req, datos.codigo, id);
      await validarCuitUnico(db, req, datos.cuit, id);
      const match = Object.assign({ _id: id }, filtroOrgClientes(req));
      const r = await db.collection('clientes').findOneAndUpdate(
        match,
        { $set: Object.assign({}, datos, { updatedAt: new Date() }) },
        { returnDocument: 'after' }
      );
      return r && r.value !== undefined ? r.value : r;
    });
    if (!doc) throw err(404, 'Cliente no encontrado');
    res.json(doc);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.delete('/:id', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    await conReintento(async () => {
      const db = await getDb();
      const match = Object.assign({ _id: id }, filtroOrgClientes(req));
      const r = await db.collection('clientes').updateOne(match, { $set: { activo: false, updatedAt: new Date() } });
      if (!r.matchedCount) throw err(404, 'Cliente no encontrado');
    });
    res.json({ ok: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Cuenta corriente de un cliente — historial de movimientos (ventas que
// generan deuda, cobros que la reducen, atados o no a una venta puntual)
// más el saldo actual. Pensada para mostrarse dentro de la ficha del
// cliente (ver comentario de registrarMovimientoCuentaCorriente arriba).
// -----------------------------------------------------------------------
router.get('/:id/cuenta-corriente', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) throw err(400, 'id inválido');
    const limite = Math.min(Number(req.query.limite) || 300, 1000);
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const cliente = await db.collection('clientes').findOne(Object.assign({ _id: id }, filtroOrgClientes(req)));
      if (!cliente) throw err(404, 'Cliente no encontrado');
      const [movs, saldoDoc, ventasImp] = await Promise.all([
        db.collection('cuenta_corriente_movimientos').find({ clienteId: id }).sort({ fecha: -1, createdAt: -1 }).limit(limite).toArray(),
        db.collection('cuenta_corriente_saldos').findOne({ clienteId: id }),
        // Ventas históricas importadas de Dux: no generan movimiento (no suman al saldo), pero se muestran en el resumen como historial.
        db.collection('ventas').find({ clienteId: id, importado: true, estado: { $ne: 'anulada' } })
          .project({ fecha: 1, numero: 1, numeroOriginal: 1, tipoComprobante: 1, letra: 1, total: 1, moneda: 1, cotizacionDolar: 1, orgId: 1 }).sort({ fecha: -1 }).limit(limite).toArray()
      ]);
      const conVenta = new Set(movs.filter(m => m.ventaId).map(m => String(m.ventaId)));
      const virtuales = ventasImp.filter(v => !conVenta.has(String(v._id))).map(v => {
        const nc = /^nota_credito/.test(v.tipoComprobante || '');
        const factor = v.moneda === 'USD' ? (Number(v.cotizacionDolar) || 1) : 1;
        return { _id: 'v' + v._id, clienteId: id, tipo: nc ? 'credito' : 'debito', monto: Math.abs(Number(v.total) || 0) * factor, moneda: 'ARS', fecha: v.fecha, origen: 'venta', ventaId: v._id, importado: true,
          concepto: (nc ? 'Nota de crédito ' : (v.tipoComprobante === 'nota_debito' ? 'Nota de débito ' : 'Venta ')) + (v.numeroOriginal || ('Nº ' + v.numero)), createdAt: v.fecha };
      });
      const movimientos = movs.concat(virtuales).sort((x, y) => new Date(y.fecha) - new Date(x.fecha) || new Date(y.createdAt || 0) - new Date(x.createdAt || 0)).slice(0, limite);
      // Saldo pendiente por venta (3/10/2026, pedido de Mato: poder
      // generar un cobro de cada factura, o uno parcial, directo desde
      // la cuenta corriente). Se resuelve acá, no en el frontend, porque
      // el saldo real de cada venta vive en `ventas` (ya tiene en cuenta
      // cobros parciales y anulaciones) — la cuenta corriente solo
      // refleja el efecto neto, no alcanza para saber cuánto falta
      // cobrar de UNA venta puntual.
      const ventaIds = [...new Set(movimientos.filter(m => m.ventaId).map(m => String(m.ventaId)))].map(toObjectId).filter(Boolean);
      const ventasPorId = {};
      if (ventaIds.length) {
        const ventas = await db.collection('ventas')
          .find({ _id: { $in: ventaIds } })
          .project({ numero: 1, estado: 1, saldoPendiente: 1, moneda: 1, total: 1, stockDescontado: 1, letra: 1, tipoComprobante: 1, numeroOriginal: 1, esFiscal: 1, cae: 1, imputaciones: 1 })
          .toArray();
        // Número de comprobante completo y si es fiscal o no (15/10/2026, pedido de Mato).
        const ETQ = { fiscal: 'FACT', nota_credito: 'NC', nota_debito: 'ND', comprobante_x: 'COMP X' };
        for (const v of ventas) {
          v.comprobante = (ETQ[v.tipoComprobante] || 'COMP X') + ' ' + (v.numeroOriginal || ((v.tipoComprobante === 'comprobante_x' ? '' : (v.letra || '') + '-') + String(v.numero).padStart(5, '0')));
          v.fiscalComprobante = v.tipoComprobante === 'fiscal' || !!v.esFiscal || !!v.cae;
          ventasPorId[String(v._id)] = v;
        }
      }
      // Totales de TODO el historial importado (aunque la lista se corte en `limite`): sirven para mostrar el "saldo anterior al historial cargado"
      const usd = { $cond: [{ $eq: ['$moneda', 'USD'] }, { $ifNull: ['$cotizacionDolar', 1] }, 1] };
      const [vt, mt] = await Promise.all([
        db.collection('ventas').aggregate([{ $match: { clienteId: id, importado: true, estado: { $ne: 'anulada' } } }, { $group: { _id: { $regexMatch: { input: { $ifNull: ['$tipoComprobante', ''] }, regex: '^nota_credito' } }, t: { $sum: { $multiply: [{ $abs: { $ifNull: ['$total', 0] } }, usd] } } } }]).toArray(),
        db.collection('cuenta_corriente_movimientos').aggregate([{ $match: { clienteId: id, importado: true } }, { $group: { _id: '$tipo', t: { $sum: { $ifNull: ['$monto', 0] } } } }]).toArray()
      ]);
      const historial = { debito: 0, credito: 0 };
      vt.forEach(x => { if (x._id) historial.credito += x.t; else historial.debito += x.t; }); mt.forEach(x => { if (x._id === 'credito') historial.credito += x.t; else historial.debito += x.t; });
      historial.debito = Math.round(historial.debito * 100) / 100; historial.credito = Math.round(historial.credito * 100) / 100;
      // Mismo cliente cargado en otras sucursales (otra ficha con el mismo CUIT/CUIL o documento): se muestra su saldo para ver la deuda total.
      const otrasCuentas = [];
      try {
        const claves = [cliente.cuit, cliente.numeroDocumento].map(x => String(x || '').replace(/\D/g, '')).filter(x => x.length >= 7);
        if (claves.length) {
          const cand = await db.collection('clientes').find({ _id: { $ne: id }, activo: { $ne: false }, $or: [{ cuit: { $in: claves } }, { numeroDocumento: { $in: claves } }, { cuit: { $in: [cliente.cuit].filter(Boolean) } }, { numeroDocumento: { $in: [cliente.numeroDocumento].filter(Boolean) } }] })
            .project({ apellidoRazonSocial: 1, nombre: 1, orgId: 1 }).limit(10).toArray();
          if (cand.length) {
            const sal = await db.collection('cuenta_corriente_saldos').find({ clienteId: { $in: cand.map(c => c._id) } }).toArray();
            const orgs = await db.collection('organizaciones').find({ _id: { $in: cand.map(c => c.orgId).filter(Boolean) } }).project({ nombre: 1 }).toArray();
            const nomOrg = new Map(orgs.map(o => [String(o._id), o.nombre]));
            const salPor = new Map(sal.map(x => [String(x.clienteId), x.saldo || 0]));
            cand.forEach(c => otrasCuentas.push({ _id: c._id, nombre: [c.apellidoRazonSocial, c.nombre].filter(Boolean).join(' '), sucursal: nomOrg.get(String(c.orgId)) || '', saldo: salPor.get(String(c._id)) || 0 }));
          }
        }
      } catch (e) { /* informativo: nunca rompe la cuenta */ }
      return { cliente, saldo: (saldoDoc && saldoDoc.saldo) || 0, movimientos, ventasPorId, historial, otrasCuentas, completo: movimientos.length < limite };
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Imputar un cobro a cuenta a facturas (20/10/2026, pedido de Mato: "no puedo relacionar cobranzas con facturas").
// El cobro a cuenta ya acreditó la cuenta corriente y la venta ya la debitó: imputar NO toca el saldo del cliente, solo marca cuánto de
// cada comprobante quedó cubierto por ese recibo (baja el saldoPendiente de la venta y sube su totalCobrado). Queda registrado en las dos
// puntas (movimiento.imputaciones y venta.imputaciones, unidas por impId) y se puede deshacer. Anular el cobro deshace sus imputaciones.
// -----------------------------------------------------------------------
const TIPOS_IMPUTABLES = ['fiscal', 'comprobante_x', 'nota_debito'];
const r2c = n => Math.round((Number(n) || 0) * 100) / 100;
function disponibleDeCobro(mov) { return r2c((Number(mov.monto) || 0) - (mov.imputaciones || []).filter(i => !i.anulada).reduce((t, i) => t + i.monto, 0)); }
function etiquetaComprobante(v) {
  const ETQ = { fiscal: 'FACT', nota_debito: 'ND', comprobante_x: 'COMP X' };
  return (ETQ[v.tipoComprobante] || 'COMP X') + ' ' + (v.numeroOriginal || ((v.tipoComprobante === 'comprobante_x' ? '' : (v.letra || '') + '-') + String(v.numero).padStart(5, '0')));
}

// Quita el efecto de UNA imputación sobre su venta (si la venta sigue viva) — la usa "deshacer" y la anulación del cobro.
async function revertirImputacionEnVenta(db, imp) {
  if (!imp || !imp.ventaId) return;
  const venta = await db.collection('ventas').findOne({ _id: imp.ventaId });
  if (!venta) return;
  const ii = (venta.imputaciones || []).findIndex(i => i.impId === imp.impId && !i.anulada);
  if (ii < 0) return;
  const set = { ['imputaciones.' + ii + '.anulada']: true, ['imputaciones.' + ii + '.anuladaEn']: new Date(), updatedAt: new Date() };
  if (venta.estado !== 'anulada') {
    set.totalCobrado = r2c(Math.max(0, (venta.totalCobrado || 0) - imp.monto));
    set.saldoPendiente = r2c(Math.min(venta.total, (venta.saldoPendiente || 0) + imp.monto));
  }
  await db.collection('ventas').updateOne({ _id: venta._id }, { $set: set });
}
router.revertirImputacionEnVenta = revertirImputacionEnVenta;

// Ajuste manual de saldo (24/11/2026, pedido de Mato): suma o resta deuda sin pasar por una venta ni un cobro (diferencias de Dux, redondeos,
// saldos mal cargados). Queda como un movimiento "Ajuste" con motivo y usuario — el libro no se edita, se corrige con otro ajuste.
router.post('/:id/ajustar-saldo', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const b = req.body || {};
    const tipo = b.tipo === 'credito' ? 'credito' : (b.tipo === 'debito' ? 'debito' : null);
    if (!tipo) throw err(400, 'Elegí si el ajuste aumenta la deuda (débito) o la reduce (crédito).');
    const monto = r2c(b.monto);
    if (!(monto > 0)) throw err(400, 'El monto del ajuste tiene que ser mayor a 0.');
    const motivo = String(b.motivo || '').trim();
    if (!motivo) throw err(400, 'Escribí el motivo del ajuste.');
    const fecha = b.fecha ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(b.fecha)) ? `${b.fecha}T12:00:00-03:00` : b.fecha) : new Date();
    if (isNaN(fecha.getTime())) throw err(400, 'La fecha no es válida.');
    const out = await conReintento(() => enTransaccion(async (db) => {
      const cliente = await db.collection('clientes').findOne(Object.assign({ _id: id }, filtroOrgClientes(req)));
      if (!cliente) throw err(404, 'Cliente no encontrado');
      const reqOrg = { usuario: req.usuario, orgId: cliente.orgId || req.orgId };
      await registrarMovimientoCuentaCorriente(db, reqOrg, {
        clienteId: id, clienteNombre: [cliente.apellidoRazonSocial, cliente.nombre].filter(Boolean).join(', '), tipo, monto, moneda: 'ARS',
        concepto: 'Ajuste de saldo: ' + motivo, origen: 'ajuste', fecha
      });
      const sal = await db.collection('cuenta_corriente_saldos').findOne({ clienteId: id });
      return { ok: true, saldo: r2c(sal && sal.saldo) };
    }));
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/:id/ventas-pendientes', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const lista = await conReintento(async () => {
      const db = await getDb();
      const cliente = await db.collection('clientes').findOne(Object.assign({ _id: id }, filtroOrgClientes(req)));
      if (!cliente) throw err(404, 'Cliente no encontrado');
      const q = { clienteId: id, estado: { $ne: 'anulada' }, importado: { $ne: true }, tipoComprobante: { $in: TIPOS_IMPUTABLES }, saldoPendiente: { $gt: 0.005 } };
      if (req.query.moneda) q.moneda = String(req.query.moneda).toUpperCase();
      const vs = await db.collection('ventas').find(q).sort({ fecha: 1 }).limit(300).toArray();
      // ?ajusteTarjeta=1 (7/12/2026): % que se suma si esa factura se paga con tarjeta (diferencia a Precio Lista), para el recibo.
      const rt = req.query.ajusteTarjeta === '1' ? require('./recargoTarjeta') : null;
      const out = [];
      for (const v of vs) out.push(Object.assign({ _id: v._id, numero: v.numero, comprobante: etiquetaComprobante(v), fecha: v.fecha, total: v.total, saldoPendiente: v.saldoPendiente, moneda: v.moneda || 'ARS', fiscal: v.tipoComprobante === 'fiscal' || !!v.esFiscal || !!v.cae },
        rt ? { ajusteTarjetaPct: v.recargoFinanciero ? 0 : (await rt.ajusteListaTarjeta(db, v)).pct || 0 } : {}));
      return out;
    });
    res.json(lista);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/:id/imputar', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const movId = toObjectId(req.body && req.body.movimientoId); if (!movId) throw err(400, 'Falta el cobro a imputar');
    const crudas = Array.isArray(req.body && req.body.imputaciones) ? req.body.imputaciones : [];
    const porVenta = new Map();
    for (const x of crudas) {
      const vid = toObjectId(x && x.ventaId); const m = r2c(x && x.monto);
      if (!vid || !(m > 0)) continue;
      porVenta.set(String(vid), r2c((porVenta.get(String(vid)) || 0) + m));
    }
    if (!porVenta.size) throw err(400, 'Indicá a qué facturas y por cuánto.');
    const out = await conReintento(() => enTransaccion(async (db) => {
      const cliente = await db.collection('clientes').findOne(Object.assign({ _id: id }, filtroOrgClientes(req)));
      if (!cliente) throw err(404, 'Cliente no encontrado');
      const movs = db.collection('cuenta_corriente_movimientos');
      const mov = await movs.findOne({ _id: movId, clienteId: id });
      if (!mov || mov.tipo !== 'credito' || mov.origen !== 'cobro_cuenta') throw err(404, 'Solo se pueden imputar cobros a cuenta del cliente.');
      if (mov.anulado) throw err(400, 'Ese cobro está anulado.');
      if (mov.importado) throw err(400, 'Es un cobro histórico importado de Dux: no se puede imputar.');
      const total = r2c([...porVenta.values()].reduce((t, m) => t + m, 0));
      const disp = disponibleDeCobro(mov);
      if (total > disp + 0.005) throw err(400, `El cobro solo tiene ${disp} sin imputar y querés imputar ${total}.`);
      const ventas = await db.collection('ventas').find({ _id: { $in: [...porVenta.keys()].map(toObjectId) } }).toArray();
      if (ventas.length !== porVenta.size) throw err(404, 'No encuentro alguna de las facturas.');
      for (const v of ventas) {
        const m = porVenta.get(String(v._id));
        if (String(v.clienteId) !== String(id)) throw err(400, 'Una de las facturas es de otro cliente.');
        if (v.estado === 'anulada' || v.importado || !TIPOS_IMPUTABLES.includes(v.tipoComprobante)) throw err(400, `El comprobante Nº ${v.numero} no admite imputación (anulado, histórico de Dux o nota de crédito).`);
        if ((v.moneda || 'ARS') !== (mov.moneda || 'ARS')) throw err(400, `El comprobante Nº ${v.numero} está en otra moneda que el cobro.`);
        if (m > (v.saldoPendiente || 0) + 0.005) throw err(400, `El comprobante ${etiquetaComprobante(v)} solo debe ${r2c(v.saldoPendiente)} y querés imputar ${m}.`);
      }
      const ahora = new Date();
      const usuario = (req.usuario && req.usuario.nombre) || '';
      const nuevas = ventas.map(v => ({ impId: new ObjectId().toString(), ventaId: v._id, ventaNumero: v.numero, comprobante: etiquetaComprobante(v), monto: porVenta.get(String(v._id)), fecha: ahora, usuario }));
      const previo = mov.imputado == null ? null : mov.imputado;
      const claim = await movs.updateOne({ _id: movId, imputado: previo }, { $push: { imputaciones: { $each: nuevas } }, $set: { imputado: r2c((mov.imputado || 0) + total) } });
      if (!claim.matchedCount) throw err(409, 'El cobro cambió mientras imputabas: abrilo de nuevo.');
      // Todo en una transacción: si una factura falla, no queda ninguna imputación a medias.
      for (const imp of nuevas) {
        const v = ventas.find(x => String(x._id) === String(imp.ventaId));
        const r = await db.collection('ventas').updateOne({ _id: v._id, updatedAt: v.updatedAt },
          { $push: { imputaciones: { impId: imp.impId, movId, monto: imp.monto, fecha: ahora, usuario } }, $set: { totalCobrado: r2c((v.totalCobrado || 0) + imp.monto), saldoPendiente: r2c(Math.max(0, (v.saldoPendiente || 0) - imp.monto)), updatedAt: ahora } });
        if (!r.matchedCount) throw err(409, `La factura ${imp.comprobante} cambió mientras imputabas: probá de nuevo.`);
      }
      return { ok: true, imputado: total, sinImputar: r2c(disp - total) };
    }));
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/:id/desimputar', authAdmin, async (req, res) => {
  try {
    const id = toObjectId(req.params.id); if (!id) throw err(400, 'id inválido');
    const movId = toObjectId(req.body && req.body.movimientoId); const idx = Number(req.body && req.body.idx);
    const out = await conReintento(() => enTransaccion(async (db) => {
      const cliente = await db.collection('clientes').findOne(Object.assign({ _id: id }, filtroOrgClientes(req)));
      if (!cliente) throw err(404, 'Cliente no encontrado');
      const movs = db.collection('cuenta_corriente_movimientos');
      const mov = await movs.findOne({ _id: movId, clienteId: id });
      const imp = mov && (mov.imputaciones || [])[idx];
      if (!imp || imp.anulada) throw err(404, 'No encuentro esa imputación.');
      const r = await movs.updateOne({ _id: movId, ['imputaciones.' + idx + '.anulada']: { $ne: true } }, { $set: { ['imputaciones.' + idx + '.anulada']: true, ['imputaciones.' + idx + '.anuladaEn']: new Date(), imputado: r2c(Math.max(0, (mov.imputado || 0) - imp.monto)) } });
      if (!r.matchedCount) throw err(409, 'Esa imputación ya se había quitado.');
      await revertirImputacionEnVenta(db, imp);
      return { ok: true };
    }));
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// -----------------------------------------------------------------------
// Pestañas de la ficha del cliente (7/10/2026, pedido de Mato): presupuestos,
// productos comprados y obras del cliente (con sus fotos).
// -----------------------------------------------------------------------
async function clienteDeLaOrg(db, req) {
  const id = toObjectId(req.params.id);
  if (!id) throw err(400, 'id inválido');
  const cliente = await db.collection('clientes').findOne(Object.assign({ _id: id }, filtroOrgClientes(req)));
  if (!cliente) throw err(404, 'Cliente no encontrado');
  return cliente;
}

router.get('/:id/presupuestos', authAdmin, async (req, res) => {
  try {
    const lista = await conReintento(async () => {
      const db = await getDb();
      const cliente = await clienteDeLaOrg(db, req);
      return db.collection('presupuestos')
        .find(Object.assign({ clienteId: cliente._id }, filtroOrg(req)))
        .project({ numero: 1, fecha: 1, moneda: 1, total: 1, estado: 1, observaciones: 1, vendedor: 1, ventaId: 1 })
        .sort({ fecha: -1, numero: -1 }).limit(300).toArray();
    });
    res.json(lista);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Productos comprados: se agrupan por producto a partir de las ventas no
// anuladas del cliente (cantidad total, monto, última compra).
router.get('/:id/productos', authAdmin, async (req, res) => {
  try {
    const resultado = await conReintento(async () => {
      const db = await getDb();
      const cliente = await clienteDeLaOrg(db, req);
      const ventas = await db.collection('ventas')
        .find(Object.assign({ clienteId: cliente._id, estado: { $ne: 'anulada' } }, filtroOrg(req)))
        .project({ numero: 1, fecha: 1, moneda: 1, items: 1, tipoComprobante: 1, letra: 1, puntoVenta: 1 }).sort({ fecha: -1 }).limit(1000).toArray();
      const mapa = new Map();
      for (const v of ventas) {
        for (const it of (v.items || [])) {
          const clave = String(it.productoId || it.sku || it.nombre);
          let p = mapa.get(clave);
          if (!p) {
            p = { productoId: it.productoId || null, sku: it.sku || '', nombre: it.nombre || '', cantidad: 0, monto: {}, compras: 0, ultimaCompra: v.fecha, ultimoPrecio: it.precioUnitario, ultimaMoneda: v.moneda || 'ARS' };
            mapa.set(clave, p);
          }
          p.cantidad += Number(it.cantidad) || 0;
          const mon = v.moneda || 'ARS';
          p.monto[mon] = (p.monto[mon] || 0) + (Number(it.subtotal) || 0);
          p.compras += 1;
          (p.ventas = p.ventas || []).push({ ventaId: String(v._id), numero: v.numero, fecha: v.fecha, cantidad: Number(it.cantidad) || 0, subtotal: Number(it.subtotal) || 0, moneda: mon });
        }
      }
      return { ventas: ventas.length, productos: [...mapa.values()].sort((a, b) => new Date(b.ultimaCompra) - new Date(a.ultimaCompra)) };
    });
    res.json(resultado);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Obras: ver clienteVinculo.js (se vinculan por clienteId; las viejas, solo si el cliente es el único que coincide).
async function obrasDelCliente(db, req, c) {
  const org = filtroOrg(req);
  // 1) Las ya vinculadas por clienteId.
  const obras = await db.collection('obras').find(Object.assign({ clienteId: c._id }, org)).toArray();
  const ya = new Set(obras.map(o => String(o._id)));
  // 2) Las viejas sin vínculo: se vinculan solo si este cliente es el ÚNICO que coincide
  //    por nombre/teléfono (si hubiera dos clientes parecidos no se asigna ninguna).
  const sinVinculo = await db.collection('obras').find(Object.assign({ clienteId: { $exists: false } }, org)).sort({ numero: -1 }).limit(3000).toArray();
  if (sinVinculo.length) {
    const clientes = await clientesActivos(db, req.orgId);
    const nuevas = [];
    for (const o of sinVinculo) {
      if (ya.has(String(o._id))) continue;
      const elegido = elegirClienteUnico(clientes, { nombre: o.cliente && o.cliente.nombre, telefono: o.cliente && o.cliente.telefono });
      if (elegido && String(elegido) === String(c._id)) { nuevas.push(o); }
    }
    if (nuevas.length) {
      await db.collection('obras').updateMany({ _id: { $in: nuevas.map(o => o._id) } }, { $set: { clienteId: c._id } });
      obras.push(...nuevas);
    }
  }
  obras.sort((a, b) => (b.numero || 0) - (a.numero || 0));
  return obras;
}

// Visitas del cliente (las visitas guardan al cliente como texto): solo las de las que este es el ÚNICO cliente que coincide por nombre/teléfono.
async function visitasDelCliente(db, req, c, proyeccion, filtroExtra) {
  const visitas = await db.collection('visitas').find(Object.assign({}, filtroExtra || {}, filtroOrg(req))).project(proyeccion).sort({ fechaHora: -1 }).limit(5000).toArray();
  const clientes = await clientesActivos(db, req.orgId);
  return visitas.filter(v => {
    const el = elegirClienteUnico(clientes, { nombre: v.cliente && v.cliente.nombre, telefono: v.cliente && v.cliente.telefono });
    return el && String(el) === String(c._id);
  });
}

router.get('/:id/obras', authAdmin, async (req, res) => {
  try {
    const lista = await conReintento(async () => {
      const db = await getDb();
      const c = await clienteDeLaOrg(db, req);
      return obrasDelCliente(db, req, c);
    });
    res.json(lista);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/:id/visitas', authAdmin, async (req, res) => {
  try {
    const lista = await conReintento(async () => {
      const db = await getDb();
      const c = await clienteDeLaOrg(db, req);
      return visitasDelCliente(db, req, c, { numero: 1, cliente: 1, vendedorNombre: 1, fechaHora: 1, estado: 1, obraId: 1, notasEmpleada: 1 });
    });
    res.json(lista);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Pestaña "Fotos" (15/12/2026, pedido de Mato): todas las fotos del cliente
// (de sus visitas y de sus obras) en una sola lista, indicando a qué visita u
// obra corresponde cada una. Las obras heredan las fotos de su visita, así que
// una misma foto puede estar en las dos: se muestra una sola vez con ambas.
router.get('/:id/fotos', authAdmin, async (req, res) => {
  try {
    const lista = await conReintento(async () => {
      const db = await getDb();
      const c = await clienteDeLaOrg(db, req);
      const [obras, visitas] = await Promise.all([
        obrasDelCliente(db, req, c),
        visitasDelCliente(db, req, c, { numero: 1, cliente: 1, fechaHora: 1, vendedorNombre: 1, fotos: 1 }, { 'fotos.0': { $exists: true } })
      ]);
      const porFoto = new Map();
      const agregar = (f, ref, fechaRef) => {
        const data = (f && typeof f === 'object') ? f.data : f;
        if (typeof data !== 'string' || !data) return;
        let item = porFoto.get(data);
        if (!item) {
          item = { data, fecha: (f && f.fecha) || fechaRef || null, origen: (f && f.origen) || '', subidaPor: (f && f.colocadorNombre) || '', refs: [] };
          porFoto.set(data, item);
        }
        if (!item.refs.some(r => r.tipo === ref.tipo && r.id === ref.id)) item.refs.push(ref);
      };
      for (const v of visitas) {
        for (const f of (v.fotos || [])) agregar(f, { tipo: 'visita', id: String(v._id), numero: v.numero, vendedor: v.vendedorNombre || '' }, v.fechaHora);
      }
      for (const o of obras) {
        for (const f of (o.fotos || [])) agregar(f, { tipo: 'obra', id: String(o._id), numero: o.numero }, o.fechaVenta);
      }
      return [...porFoto.values()].sort((a, b) => new Date(b.fecha || 0) - new Date(a.fecha || 0));
    });
    res.json(lista);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;
