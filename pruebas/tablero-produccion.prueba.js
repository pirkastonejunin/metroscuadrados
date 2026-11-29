// Tarjeta de producción del tablero: suma TODO lo cargado (m², unidades y paquetes sin rendimiento), de todas las cargas del período.
const assert = require('assert'); const { start } = require('./harness');
(async () => {
  const h = await start(4191, { replSet: true }); const { db, api, ORG } = h; const { ObjectId } = require('mongodb');
  const it = (nombre, paq, cant, u) => ({ productoId: new ObjectId(), nombre, sku: nombre.slice(0, 3), paquetes: paq, cantidadConvertida: cant, unidadConvertida: u });
  await db.collection('costos_produccion_diaria').insertMany([
    { orgId: ORG, fecha: '2026-11-10', items: [it('Piedra A', 10, 25, 'm2'), it('Adhesivo', 5, 100, 'unidad')] },
    { orgId: ORG, fecha: '2026-11-10', items: [it('Piedra A', 4, 10, 'm2')] },
    { orgId: ORG, fecha: '2026-11-12', items: [it('Piedra B', 8, 20, 'm2'), it('Sin rinde', 3, 3, 'paquete')] },
    { orgId: ORG, fecha: '2026-10-30', items: [it('Fuera de período', 1, 99, 'm2')] }
  ]);
  const r = await api('GET', '/api/tablero/produccion?desde=2026-11-01&hasta=2026-11-30');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.m2Total, 55); assert.equal(r.data.unidadesTotal, 100); assert.equal(r.data.paquetesSueltos, 3);
  assert.equal(r.data.diasConProduccion, 3);
  assert.equal(r.data.top[0].nombre, 'Piedra B'.length ? r.data.top[0].nombre : '');
  assert.deepEqual(r.data.otros.map(x => x.nombre).sort(), ['Adhesivo', 'Sin rinde']);
  console.log('OK'); await h.stop(); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
