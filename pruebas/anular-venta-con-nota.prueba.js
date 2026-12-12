// Anular una venta que tiene una Nota de Crédito aplicada (12/12/2026, venta 39 de PIRKA CHIVILCOY): la anulación acredita el total
// pendiente, la nota queda libre y, si después se anula la nota, el cliente queda en cero (antes quedaba debiendo el importe de la nota).
const assert = require('assert');
const { start } = require('./harness');
(async () => {
  const h = await start(4141); const { db, ids, api } = h;
  const C = String(ids.cliente), P = ids.cem50, D = ids.deposito, ORG = ids.org;
  await db.collection('stock_actual').insertOne({ productoId: P, depositoId: D, cantidad: 50, orgId: ORG });
  const saldo = async () => ((await api('GET', `/api/clientes/${C}/cuenta-corriente`)).data).saldo;
  const s0 = await saldo();
  let r = await api('POST', '/api/ventas', { clienteId: C, tipoEntrega: 'inmediata', depositoId: String(D), tipoComprobante: 'comprobante_x', items: [{ productoId: String(P), cantidad: 5, precioUnitario: 1000 }] });
  assert([200, 201].includes(r.status), JSON.stringify(r.data)); const v = r.data;
  r = await api('POST', '/api/ventas', { clienteId: C, depositoId: String(D), tipoComprobante: 'nota_credito', reingresaStock: false, items: [{ productoId: String(P), cantidad: 4, precioUnitario: 1000 }] });
  assert([200, 201].includes(r.status), JSON.stringify(r.data)); const nc = r.data;
  r = await api('POST', `/api/ventas/${nc._id}/asociar`, { facturaId: String(v._id) }); assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(await saldo(), s0 + 1000);
  r = await api('POST', `/api/ventas/${v._id}/anular`, { motivo: 'error' }); assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(await saldo(), s0 - 4000, 'la anulación acredita el total de la venta; la nota queda como saldo a favor');
  const notaDb = await db.collection('ventas').findOne({ _id: new (require('mongodb').ObjectId)(nc._id) });
  assert(!notaDb.aplicadaA, 'la nota queda libre');
  r = await api('POST', `/api/ventas/${nc._id}/anular`, { motivo: 'error' }); assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(await saldo(), s0, 'venta y nota anuladas: el cliente queda como al principio');
  console.log('OK anular venta con nota aplicada');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
