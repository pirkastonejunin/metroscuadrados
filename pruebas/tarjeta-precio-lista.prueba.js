// Cobro con tarjeta a Precio Lista (7/12/2026, pedido de Mato): plan obligatorio, diferencia a Precio Lista + recargo del plan
// en una Nota de Débito X ya cobrada, recargo solo salteable por el Administrador, y comisiones sin recargos financieros.
const assert = require('assert'); const { start } = require('./harness'); const { ObjectId } = require('mongodb');
(async () => {
  const h = await start(4173); const { db, api, ORG, ids } = h;
  const r2 = n => Math.round(n * 100) / 100;
  // Listas: Consumidor Final (contado, predeterminada) y Precio Lista (tarjeta, 20 % más cara que contado).
  const cf = (await db.collection('productos_listas_precio').insertOne({ orgId: ORG, nombre: 'Consumidor Final', predeterminada: true, activa: true, porcentaje: 0 })).insertedId;
  const pl = (await db.collection('productos_listas_precio').insertOne({ orgId: ORG, nombre: 'Precio Lista', predeterminada: false, activa: true, porcentaje: 0, alcance: 'todos', formula: 'costo_porcentaje' })).insertedId;
  let r = await api('PUT', `/api/productos/listas-precio/${pl}`, { medioCobro: 'tarjeta', recargoIncluidoPct: 20 });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.medioCobro, 'tarjeta');
  // Producto: $1000 en Consumidor Final, $1200 en Precio Lista.
  await db.collection('productos_catalogo').updateOne({ _id: ids.cem50 }, { $set: { precio: 1000, preciosPorLista: [{ listaId: pl, precio: 1200 }] } });
  const plan = (await db.collection('tarjetas_planes').insertOne({ orgId: ORG, tarjeta: 'Visa crédito', nombre: '6 cuotas', cuotas: 6, costoPorcentaje: 5, recargoPorcentaje: 10, activo: true })).insertedId;
  const vendId = (await db.collection('visitas_vendedores').insertOne({ orgId: ORG, nombre: 'Ana V', comisionPct: 1, activo: true })).insertedId;
  const usrId = (await db.collection('usuarios').insertOne({ orgId: ORG, nombre: 'Ana V', usuario: 'av', vendedorId: vendId })).insertedId;
  const empId = (await db.collection('empleados').insertOne({ orgId: ORG, nombre: 'Ana V', vendedorId: vendId, activo: true, sueldoBasico: 100000, frecuencia: 'mensual', comisionTipo: 'porcentaje', comisionPago: 'fin_de_mes' })).insertedId;
  const fecha = new Date('2026-11-10T15:00:00Z');
  const base = { orgId: ORG, tipoComprobante: 'comprobante_x', letra: 'X', moneda: 'ARS', estado: 'pendiente', clienteId: ids.cliente, clienteNombre: 'Cliente SA', vendedor: 'Ana V', usuarioId: usrId, fecha, pagos: [], totalCobrado: 0 };
  const item = (precio) => ({ productoId: ids.cem50, nombre: 'Cemento', cantidad: 2, precioUnitario: precio, descuentoPorcentaje: 0, subtotal: 2 * precio });
  // Venta 1: cargada a contado (Consumidor Final) $2000. Venta 2: cargada a Precio Lista $2400.
  const v1 = (await db.collection('ventas').insertOne({ ...base, numero: 101, listaPrecioId: cf, items: [item(1000)], subtotal: 2000, total: 2000, saldoPendiente: 2000 })).insertedId;
  const v2 = (await db.collection('ventas').insertOne({ ...base, numero: 102, listaPrecioId: pl, items: [item(1200)], subtotal: 2400, total: 2400, saldoPendiente: 2400 })).insertedId;

  r = await api('GET', `/api/ventas/${v1}/ajuste-tarjeta`); assert.equal(r.data.pct, 20, JSON.stringify(r.data));
  r = await api('GET', `/api/ventas/${v2}/ajuste-tarjeta`); assert.equal(r.data.pct, 0);

  const tarjeta = { tipoValor: 'tarjeta', cuentaTipo: 'banco', cuentaId: String(ids.banco), tarjetaLote: '1', tarjetaCupon: '2' };
  // Sin plan no se puede cobrar con tarjeta.
  r = await api('POST', `/api/ventas/${v1}/pagos`, { ...tarjeta, monto: 2000 });
  assert.equal(r.status, 400, 'plan obligatorio'); assert.match(r.data.error, /plan/i);
  // Un usuario que no es Administrador no puede sacar el recargo.
  global.__testUser = { _id: usrId, nombre: 'Ana V', rol: { protegido: false } };
  r = await api('POST', `/api/ventas/${v1}/pagos`, { ...tarjeta, monto: 2000, tarjetaPlanId: String(plan), aplicarRecargo: false });
  assert.equal(r.status, 403, JSON.stringify(r.data));
  global.__testUser = null;

  // Cobro con tarjeta de la venta a contado: +20 % a Precio Lista (400) y sobre eso 10 % del plan (240) → recargo 640.
  r = await api('POST', `/api/ventas/${v1}/pagos`, { ...tarjeta, monto: 2000, tarjetaPlanId: String(plan) });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const pago = r.data.pagos[0];
  assert.equal(pago.tarjetaAjusteLista, 400); assert.equal(pago.tarjetaRecargoPlan, 240); assert.equal(pago.tarjetaRecargo, 640);
  assert.equal(pago.tarjetaTotalCobrado, 2640); assert.equal(pago.tarjetaIngresoNeto, r2(2640 - 132));
  assert.equal(r.data.saldoPendiente, 0, 'la venta queda saldada por su total, sin tocarla'); assert.equal(r.data.total, 2000);
  const nd = await db.collection('ventas').findOne({ _id: new ObjectId(pago.tarjetaNotaDebitoId) });
  assert.ok(nd, 'se generó la nota de débito');
  assert.equal(nd.tipoComprobante, 'nota_debito'); assert.equal(nd.letra, 'X'); assert.equal(nd.total, 640); assert.equal(nd.saldoPendiente, 0); assert.equal(nd.recargoFinanciero, true);
  assert.equal(String(nd.comprobanteOrigenId), String(v1));
  const saldo = await db.collection('cuenta_corriente_saldos').findOne({ clienteId: ids.cliente });
  const movs = await db.collection('cuenta_corriente_movimientos').find({ clienteId: ids.cliente }).toArray();
  const neto = movs.reduce((a, m) => a + (m.tipo === 'debito' ? m.monto : -m.monto), 0);
  assert.equal(r2(neto), -2000, 'la ND y su cobro se compensan: solo queda el cobro de la venta (la deuda de la venta se insertó directo en la prueba)');
  assert.ok(saldo);

  // Venta en Precio Lista cobrada con tarjeta: sin diferencia, solo el recargo del plan (240).
  r = await api('POST', `/api/ventas/${v2}/pagos`, { ...tarjeta, monto: 2400, tarjetaPlanId: String(plan) });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.pagos[0].tarjetaRecargo, 240); assert.equal(r.data.pagos[0].tarjetaAjusteLista, undefined);

  // Comisión de noviembre (se liquida en diciembre): 2000 (contado) + 2400/1,2 = 2000 → base 4000; las ND de recargo no cuentan.
  r = await api('GET', `/api/sueldos/comision?empleadoId=${empId}&periodo=2026-12`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  // Las ND se fechan hoy (fecha del cobro), así que tampoco caerían en noviembre; igual se excluyen por marca.
  assert.equal(r.data.base, 4000, JSON.stringify(r.data)); assert.equal(r.data.monto, 40);
  await db.collection('ventas').updateMany({ recargoFinanciero: true }, { $set: { fecha } });
  r = await api('GET', `/api/sueldos/comision?empleadoId=${empId}&periodo=2026-12`);
  assert.equal(r.data.base, 4000, 'las notas de débito de recargo no comisionan');

  // Anular el cobro anula su nota de débito.
  const cobro = await db.collection('cuenta_corriente_movimientos').findOne({ ventaId: v1, origen: 'cobro_venta' });
  r = await api('POST', `/api/tesoreria/cobranzas/${cobro._id}/anular`, { motivo: 'prueba' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const ndAnulada = await db.collection('ventas').findOne({ _id: new ObjectId(pago.tarjetaNotaDebitoId) });
  assert.equal(ndAnulada.estado, 'anulada');

  // Cobro a cuenta con tarjeta: plan obligatorio y su recargo también va a una ND.
  r = await api('POST', '/api/tesoreria/cobros-cuenta-cliente', { clienteId: String(ids.cliente), ...tarjeta, monto: 1000 });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  r = await api('POST', '/api/tesoreria/cobros-cuenta-cliente', { clienteId: String(ids.cliente), ...tarjeta, monto: 1000, tarjetaPlanId: String(plan) });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const ndCuenta = await db.collection('ventas').findOne({ recargoFinanciero: true, comprobanteOrigenId: null });
  assert.ok(ndCuenta); assert.equal(ndCuenta.total, 100);

  // Recibo a cuenta con tarjeta eligiendo la factura que cancela: se cobra la diferencia a Precio Lista de esa factura.
  const v3 = (await db.collection('ventas').insertOne({ ...base, numero: 103, listaPrecioId: cf, items: [item(1000)], subtotal: 2000, total: 2000, saldoPendiente: 2000, fecha: new Date() })).insertedId;
  r = await api('GET', `/api/clientes/${ids.cliente}/ventas-pendientes?moneda=ARS&ajusteTarjeta=1`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.find(x => String(x._id) === String(v3)).ajusteTarjetaPct, 20);
  r = await api('POST', '/api/tesoreria/cobros-cuenta-cliente', { clienteId: String(ids.cliente), ...tarjeta, monto: 2000, tarjetaPlanId: String(plan), imputaciones: [{ ventaId: String(v3), monto: 1000 }] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  // 1000 imputados a la factura a contado → +200 de diferencia; el plan va sobre 2200 → 220. Total 420.
  const nd3 = await db.collection('ventas').find({ recargoFinanciero: true, comprobanteOrigenId: null }).sort({ _id: -1 }).limit(1).next();
  assert.equal(nd3.total, 420, JSON.stringify(nd3));

  console.log('OK'); await h.stop(); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
