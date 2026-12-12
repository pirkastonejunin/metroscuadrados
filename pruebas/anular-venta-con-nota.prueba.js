// No se anula un comprobante con otro asociado (12/12/2026, venta 39 de PIRKA CHIVILCOY): primero se desasocia la nota.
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
  // con la nota asociada no se puede anular ni la venta ni la nota
  r = await api('POST', `/api/ventas/${v._id}/anular`, { motivo: 'error' }); assert.equal(r.status, 400, JSON.stringify(r.data));
  assert(/asociada/.test(r.data.error), r.data.error);
  r = await api('POST', `/api/ventas/${nc._id}/anular`, { motivo: 'error' }); assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.equal(await saldo(), s0 + 1000, 'nada cambió');
  // desasociando primero, se anulan las dos y el cliente queda como al principio
  r = await api('POST', `/api/ventas/${nc._id}/desasociar`, {}); assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await api('POST', `/api/ventas/${v._id}/anular`, { motivo: 'error' }); assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(await saldo(), s0 - 4000);
  r = await api('POST', `/api/ventas/${nc._id}/anular`, { motivo: 'error' }); assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(await saldo(), s0);
  console.log('OK anular venta con nota aplicada');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
