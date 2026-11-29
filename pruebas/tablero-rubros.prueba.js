// Unidades vendidas por rubro (27/11/2026): cuenta ítems sin vínculo (por SKU), rubros escritos distinto y subrubros; las NC restan.
const assert = require('assert'); const { start } = require('./harness');
(async () => {
  const h = await start(4192, { replSet: true }); const { db, api, ORG } = h; const { ObjectId } = require('mongodb');
  const o = { orgId: ORG, activo: true };
  const p1 = (await db.collection('productos_catalogo').insertOne({ ...o, sku: 'PIS1', nombre: 'Piso A', rubro: 'PISOS ', subrubro: '' })).insertedId;
  const p2 = (await db.collection('productos_catalogo').insertOne({ ...o, sku: 'PIS2', nombre: 'Piso B', rubro: 'Revestimientos', subrubro: 'Písos' })).insertedId;
  await db.collection('productos_catalogo').insertOne({ ...o, sku: 'PIS3', nombre: 'Piso C', rubro: 'Pisos', subrubro: '' });
  await db.collection('productos_catalogo').insertOne({ ...o, sku: 'ADH1', nombre: 'Adhesivo', rubro: 'Adhesivos', subrubro: '' });
  const v = (items, extra) => ({ orgId: ORG, estado: 'pendiente', tipoComprobante: 'comprobante_x', createdAt: new Date('2026-11-10T15:00:00Z'), items, ...extra });
  await db.collection('ventas').insertMany([
    v([{ productoId: p1, sku: 'PIS1', nombre: 'Piso A', cantidad: 10 }, { productoId: null, sku: 'ADH1', nombre: 'Adhesivo', cantidad: 3 }]),
    v([{ productoId: p2, sku: 'PIS2', nombre: 'Piso B', cantidad: 5 }]),
    v([{ sku: 'PIS3', nombre: 'Piso C sin vínculo', cantidad: 7 }]),
    v([{ productoId: p1, sku: 'PIS1', nombre: 'Piso A', cantidad: 2 }], { tipoComprobante: 'nota_credito' }),
    v([{ sku: '', nombre: 'Sin nada', cantidad: 50 }])
  ]);
  await db.collection('tablero_config').insertOne({ clave: 'rubros', orgId: ORG, rubros: ['Pisos', 'Adhesivos'] });
  const r = await api('GET', '/api/tablero/rubros?desde=2026-11-01&hasta=2026-11-30');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const m = Object.fromEntries(r.data.rubros.map(x => [x.rubro, x.unidades]));
  assert.equal(m['Pisos'], 10 + 5 + 7 - 2, JSON.stringify(r.data)); assert.equal(m['Adhesivos'], 3);
  const d = await api('GET', '/api/tablero/detalle?tipo=rubro&rubro=Pisos&desde=2026-11-01&hasta=2026-11-30');
  assert.equal(d.status, 200, JSON.stringify(d.data)); assert.equal(d.data.filas.length, 4, JSON.stringify(d.data.filas));
  console.log('OK'); await h.stop(); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
