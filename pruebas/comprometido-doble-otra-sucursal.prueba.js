// "Recalcular comprometido" corrige lo que quedó de más en filas de OTRA sucursal o sin sucursal (9/12/2026: LAJA mostraba 74,2 con ventas por 37,1).
const assert = require('assert'); const { start } = require('./harness');
(async () => {
  const h = await start(4417); const { db, api, ORG } = h; const { ObjectId } = require('mongodb');
  const OTRA = new ObjectId(), prod = new ObjectId(), junin = new ObjectId();
  await db.collection('organizaciones').insertOne({ _id: OTRA, nombre: 'Otra' });
  await db.collection('depositos').insertOne({ _id: junin, orgId: ORG, nombre: 'Junin', activo: true });
  await db.collection('productos_catalogo').insertOne({ _id: prod, orgId: ORG, sku: 'LAJA', nombre: 'PLACAS ANTIHUMEDAD LAJA', unidad: 'm2', activo: true });
  await db.collection('ventas').insertMany([
    { orgId: ORG, numero: 4, tipoComprobante: 'comprobante_x', estado: 'pendiente', stockComprometido: true, depositoId: junin, clienteNombre: 'C', total: 1, fecha: new Date(), items: [{ productoId: prod, nombre: 'LAJA', cantidad: 19.04, cantidadEntregada: 0 }] },
    { orgId: ORG, numero: 5, tipoComprobante: 'comprobante_x', estado: 'pendiente', stockComprometido: true, depositoId: junin, clienteNombre: 'C', total: 1, fecha: new Date(), items: [{ productoId: prod, nombre: 'LAJA', cantidad: 18.06, cantidadEntregada: 0 }] }]);
  await db.collection('stock_actual').insertMany([
    { orgId: ORG, productoId: prod, depositoId: junin, cantidad: 23, cantidadComprometida: 37.1 },
    { orgId: OTRA, productoId: prod, depositoId: junin, cantidad: 0, cantidadComprometida: 20 },
    { productoId: prod, depositoId: junin, cantidad: 0, cantidadComprometida: 17.1 }]);
  const fila = async () => (await api('GET', '/api/stock/actual')).data.find(f => String(f.productoId) === String(prod) && String(f.depositoId) === String(junin));
  assert.equal(Math.round((await fila()).cantidadComprometida * 100) / 100, 74.2, 'reproduce el doble');
  let r = await api('POST', '/api/stock/recalcular-comprometido', {}); assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.filasCorregidas, 2, JSON.stringify(r.data));
  r = await api('POST', '/api/stock/recalcular-comprometido', { aplicar: true }); assert.equal(r.status, 200);
  assert.equal(Math.round((await fila()).cantidadComprometida * 100) / 100, 37.1);
  r = await api('GET', `/api/stock/comprometido?productoId=${prod}&depositoId=${junin}`);
  assert.equal(Math.round(r.data.reduce((s, v) => s + v.cantidad, 0) * 100) / 100, 37.1, 'el detalle coincide con la tabla');
  r = await api('POST', '/api/stock/recalcular-comprometido', {}); assert.equal(r.data.filasCorregidas, 0, 'queda estable');
  console.log('OK'); await h.stop(); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
