// ---------------------------------------------------------------------------
// Cobro con tarjeta a precio de lista, nota de débito del recargo y base de comisión (7/12/2026, pedido de Mato)
// ---------------------------------------------------------------------------
// Reglas (confirmadas con Mato):
//   - Con tarjeta se cobra SIEMPRE a "Precio Lista": la lista de precio marcada con medioCobro = 'tarjeta'. Esa lista ya trae el
//     recargo de los planes de cuotas sin interés. Las demás listas (Consumidor Final, Mayorista…) son precios netos, de contado.
//   - La venta se carga sin saber cómo se va a pagar. Si se cargó en una lista de contado y se cobra con tarjeta, al cobro se le suma
//     la diferencia a Precio Lista ("ajuste a precio de lista"), calculada producto por producto, y encima el recargo del plan.
//     La venta y su factura no cambian: lo que el cliente paga de más (ajuste + recargo del plan) se documenta con una Nota de
//     Débito X automática, que nace ya cobrada con ese mismo cobro.
//   - Una venta cargada en Precio Lista y pagada en efectivo se cobra igual a precio de lista (no hay descuento automático).
//   - Comisiones: se calculan sobre la venta real sin recargos financieros. Las notas de débito de recargo no comisionan, y una venta
//     cargada en Precio Lista comisiona sobre su valor de contado: total / (1 + recargoIncluidoPct / 100), con el % que se carga en
//     la lista (cuánto más cara es Precio Lista que el contado).
// ---------------------------------------------------------------------------
const { ObjectId } = require('mongodb');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const oid = v => { try { return v ? (v instanceof ObjectId ? v : new ObjectId(String(v))) : null; } catch (e) { return null; } };

// La lista "Precio Lista" (medioCobro 'tarjeta') que corresponde a la sucursal de la venta (las listas pueden vivir en la matriz).
async function listaTarjetaPara(db, orgId) {
  const base = { medioCobro: 'tarjeta', activa: { $ne: false } };
  return (orgId && await db.collection('productos_listas_precio').findOne(Object.assign({ orgId }, base)))
    || db.collection('productos_listas_precio').findOne(base);
}

// % a sumar al cobrar con tarjeta una venta: diferencia entre lo que valdría a Precio Lista y lo que se le cargó, sobre el total de
// ítems (se reparte proporcional si el cobro es parcial). 0 si la venta ya está en Precio Lista, si no hay lista de tarjeta
// configurada o si no hay diferencia. Las líneas sin producto o sin precio en Precio Lista quedan como están.
async function ajusteListaTarjeta(db, venta) {
  if (!venta) return { pct: 0 };
  const listaTarjeta = await listaTarjetaPara(db, venta.orgId);
  if (!listaTarjeta) return { pct: 0 };
  if (venta.listaPrecioId && String(venta.listaPrecioId) === String(listaTarjeta._id)) return { pct: 0 };
  if (venta.listaPrecioId) {
    const lv = await db.collection('productos_listas_precio').findOne({ _id: oid(venta.listaPrecioId) }, { projection: { medioCobro: 1 } });
    if (lv && lv.medioCobro === 'tarjeta') return { pct: 0 };
  }
  const items = (venta.items || []).filter(it => Number(it.cantidad) > 0);
  const ids = [...new Set(items.filter(it => it.productoId).map(it => String(it.productoId)))].map(oid).filter(Boolean);
  const productos = ids.length ? await db.collection('productos_catalogo').find({ _id: { $in: ids } }).toArray() : [];
  const porId = new Map(productos.map(p => [String(p._id), p]));
  const cot = await db.collection('config_general').findOne({ orgId: listaTarjeta.orgId || venta.orgId, clave: 'cotizacionDolar' });
  const { precioResuelto } = require('./productos');
  let actual = 0, aLista = 0;
  for (const it of items) {
    const sub = Number(it.subtotal) || 0;
    actual += sub;
    const p = it.productoId ? porId.get(String(it.productoId)) : null;
    const pr = p ? precioResuelto(p, listaTarjeta, cot ? cot.valor : null) : null;
    if (!pr || pr.precio == null) { aLista += sub; continue; }
    aLista += Number(it.cantidad) * Number(pr.precio) * (1 - (Number(it.descuentoPorcentaje) || 0) / 100);
  }
  if (!(actual > 0) || !(aLista > actual + 0.005)) return { pct: 0, listaTarjeta };
  return { pct: Math.round((aLista / actual - 1) * 1e6) / 1e4, listaTarjeta };
}

// Recibo a cuenta con tarjeta (7/12/2026, pedido de Mato): si en el recibo se eligen las facturas que cancela, la diferencia a Precio
// Lista se calcula sobre esas facturas. Devuelve { pct, base }: pct = promedio ponderado del % de cada factura por lo imputado a cada
// una, base = total imputado. El cobro con tarjeta paga primero esa parte (ver tesoreria.js).
async function ajustePorImputaciones(db, clienteId, imputaciones) {
  const porVenta = new Map();
  for (const x of (Array.isArray(imputaciones) ? imputaciones : [])) {
    const id = oid(x && x.ventaId), m = r2(x && x.monto);
    if (id && m > 0) porVenta.set(String(id), r2((porVenta.get(String(id)) || 0) + m));
  }
  if (!porVenta.size) return { pct: 0, base: 0 };
  const ventas = await db.collection('ventas').find({ _id: { $in: [...porVenta.keys()].map(oid) }, clienteId }).toArray();
  let base = 0, ponderado = 0;
  for (const v of ventas) {
    const m = porVenta.get(String(v._id));
    base += m;
    ponderado += m * ((await ajusteListaTarjeta(db, v)).pct || 0);
  }
  return base > 0 ? { pct: Math.round(ponderado / base * 1e4) / 1e4, base: r2(base) } : { pct: 0, base: 0 };
}

// Nota de Débito X por el recargo financiero de un cobro con tarjeta: queda en la cuenta corriente (débito) y cobrada en el mismo
// acto (crédito), así el saldo del cliente no cambia y el recargo queda documentado. Devuelve { _id, numero }.
async function emitirNotaDebitoRecargo(db, req, { clienteId, clienteNombre, vendedor, monto, moneda, fecha, origen, detalle, pagoBase }) {
  monto = r2(monto);
  if (!(monto > 0) || !clienteId) return null;
  const ventas = require('./ventas');
  const { registrarMovimientoCuentaCorriente } = require('./clientes');
  const orgId = req.orgId;
  const numero = await ventas.proximoNumero(db, orgId, 'nota_debito_X');
  const ahora = new Date();
  const usuarioNombre = (req.usuario && req.usuario.nombre) || '';
  const nombre = 'Recargo financiero por pago con tarjeta' + (detalle ? ' — ' + detalle : '');
  const nd = {
    numero, tipoComprobante: 'nota_debito', letra: 'X', esFiscal: false,
    clienteId, clienteNombre: clienteNombre || '', vendedor: vendedor || '', usuarioId: (req.usuario && req.usuario._id) || null,
    fecha: fecha || ahora, moneda: moneda || 'ARS', listaPrecioId: null, cotizacionDolar: null, tipoEntrega: null, depositoId: null,
    comprobanteOrigenId: origen ? origen._id : null, comprobanteOrigenNumero: origen ? origen.numero : null,
    comprobanteOrigenTipo: origen ? origen.tipoComprobante : null, comprobanteOrigenLetra: origen ? (origen.letra || null) : null,
    stockComprometido: false, estado: 'entregada',
    items: [{ productoId: null, sku: '', nombre, cantidad: 1, precioUnitario: monto, descuentoPorcentaje: 0, subtotal: monto, porcentajeIva: null, cantidadEntregada: 1 }],
    descuentoPorcentaje: 0, descuentoMonto: 0, subtotal: monto, total: monto,
    fiscal: null, fiscalEstado: null, fiscalMensaje: null,
    // Nace cobrada: la plata ya entró con el cobro con tarjeta (el ingreso a caja/banco está en ese cobro, no se duplica acá).
    pagos: [Object.assign({ tipoValor: 'tarjeta', monto, fecha: fecha || ahora, nota: 'Cobrado junto con el pago con tarjeta', usuarioNombre, cobradoEnOtroComprobante: true }, pagoBase || {})],
    totalCobrado: monto, saldoPendiente: 0,
    recargoFinanciero: true,
    observaciones: 'Generada automáticamente al cobrar con tarjeta' + (origen ? ` la ${origen.tipoComprobante === 'fiscal' ? 'factura' : 'venta'} Nº ${origen.numero}` : ''),
    remitoId: null, remitoNumero: null, remitosIds: [], entregadaEn: ahora, anuladaEn: null, anuladaPor: null, anuladaMotivo: null,
    usuarioNombre, orgId, createdAt: ahora, updatedAt: ahora
  };
  const r = await db.collection('ventas').insertOne(nd);
  await registrarMovimientoCuentaCorriente(db, req, { clienteId, clienteNombre, tipo: 'debito', monto, moneda: moneda || 'ARS',
    concepto: `Nota de Débito Nº ${numero}`, origen: 'venta', ventaId: r.insertedId, fecha: fecha || ahora, observaciones: nombre });
  await registrarMovimientoCuentaCorriente(db, req, { clienteId, clienteNombre, tipo: 'credito', monto, moneda: moneda || 'ARS',
    concepto: `Cobro Nota de Débito Nº ${numero} (recargo tarjeta)`, origen: 'cobro_recargo', ventaId: r.insertedId, fecha: fecha || ahora, observaciones: nombre });
  return { _id: r.insertedId, numero };
}

// Al anular el cobro con tarjeta se anula su nota de débito. Su débito y su crédito en la cuenta corriente se compensan entre sí,
// así que el saldo del cliente no se toca.
async function anularNotaDebitoRecargo(db, req, ndId, motivo) {
  const id = oid(ndId);
  if (!id) return;
  await db.collection('ventas').updateOne({ _id: id, recargoFinanciero: true, estado: { $ne: 'anulada' } }, { $set: {
    estado: 'anulada', saldoPendiente: 0, anuladaEn: new Date(), anuladaPor: (req.usuario && req.usuario.nombre) || '',
    anuladaMotivo: 'Se anuló el cobro con tarjeta' + (motivo ? ': ' + motivo : ''), updatedAt: new Date() } });
}

// Factor para llevar una venta a su valor de contado al calcular comisiones: { listaId → 1 + recargoIncluidoPct/100 }.
async function factoresComision(db) {
  const listas = await db.collection('productos_listas_precio').find({ medioCobro: 'tarjeta', recargoIncluidoPct: { $gt: 0 } }).project({ recargoIncluidoPct: 1 }).toArray();
  return new Map(listas.map(l => [String(l._id), 1 + Number(l.recargoIncluidoPct) / 100]));
}
function totalSinRecargo(v, factores) {
  const f = v.listaPrecioId && factores ? factores.get(String(v.listaPrecioId)) : null;
  return f ? Number(v.total || 0) / f : Number(v.total || 0);
}

module.exports = { listaTarjetaPara, ajusteListaTarjeta, ajustePorImputaciones, emitirNotaDebitoRecargo, anularNotaDebitoRecargo, factoresComision, totalSinRecargo };
