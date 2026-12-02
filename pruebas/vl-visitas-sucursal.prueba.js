// VL (esquema por visita): cobra por TODAS las visitas y visitas vendidas de su sucursal + sus ventas propias, por mes corriente.
const assert = require('assert'); const { start } = require('./harness');
(async () => {
  const h = await start(4175); const { db, api, ORG } = h; const { ObjectId } = require('mongodb');
  const vl = new ObjectId(), otro = new ObjectId(), OTRA = new ObjectId();
  await db.collection('usuarios').insertMany([{ _id: vl, nombre: 'Laura VL' }, { _id: otro, nombre: 'Otro Vendedor' }]);
  const emp = await db.collection('empleados').insertOne({ nombre: 'Laura', orgId: ORG, sector: 'ventas', sueldoBasico: 0, frecuencia: 'mensual', comisionTipo: 'por_visita', usuarioId: vl, montoVisita: 100, pctMostrador: 10, activo: true });
  const vis = (est, dia, quien, org) => ({ _id: new ObjectId(), orgId: org || ORG, estado: est, fechaHora: new Date('2026-11-' + dia + 'T15:00:00-03:00'), creadaPor: { usuarioId: quien } });
  await db.collection('visitas').insertMany([
    vis('presupuestada', '05', vl), vis('vendido', '06', vl),          // propias: 2 (1 vendida)
    vis('presupuestada', '07', otro), vis('instalado', '08', otro), vis('vendido', '09', otro), vis('cancelada', '10', otro), // de otro: 3 válidas (2 vendidas) + 1 que no cuenta
    vis('vendido', '11', otro, OTRA),                                  // de OTRA sucursal: no cuenta
    vis('vendido', '28', vl) ,                                         // noviembre, fin de mes: cuenta
    Object.assign(vis('vendido', '02', vl), { fechaHora: new Date('2026-10-30T15:00:00-03:00') }), // octubre: NO se paga en noviembre
    Object.assign(vis('vendido', '02', vl), { fechaHora: new Date('2026-12-01T10:00:00-03:00') })  // diciembre: no
  ]);
  const venta = (total, dia, vendedor) => ({ _id: new ObjectId(), orgId: ORG, estado: 'emitida', fecha: new Date('2026-11-' + dia + 'T12:00:00-03:00'), total, vendedor, tipoComprobante: 'factura_b' });
  await db.collection('ventas').insertMany([venta(1000, '12', 'Laura VL'), venta(5000, '13', 'Otro Vendedor'), Object.assign(venta(2000, '01', 'Laura VL'), { fecha: new Date('2026-10-20T12:00:00-03:00') })]);
  let r = await api('GET', '/api/sueldos/comision?periodo=2026-11&empleadoId=' + emp.insertedId);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  // visitas de la sucursal en noviembre: 2+1(28)=3 de ella + 3 de otro = 6 hechas; vendidas: 1+1 de ella + 2 de otro = 4
  assert.equal(r.data.visitas, 6, JSON.stringify(r.data)); assert.equal(r.data.visitasVendidas, 4); assert.equal(r.data.visitasPropias, 3);
  assert.equal(r.data.porVisitas, 6 * 100 + 4 * 200); assert.equal(r.data.base, 1000, 'solo sus ventas, del mes corriente'); assert.equal(r.data.porMostrador, 100);
  assert.equal(r.data.mesVentas, '2026-11'); assert.equal(r.data.variable, 1500);
  assert.equal(r.data.detalleVisitas.length, 7, 'detalle: todas las visitas del mes de la sucursal'); assert.equal(r.data.detalleVisitas.filter(v => v.cuenta).length, 6); assert.equal(r.data.detalleVentas.length, 1); assert.equal(r.data.porEstado.cancelada, 1);
  // Vista "todas las sucursales" operando con otra sucursal: tiene que dar lo mismo (se usa la sucursal del empleado)
  const rr = await fetch(h.base + '/api/sueldos/comision?periodo=2026-11&empleadoId=' + emp.insertedId, { headers: { 'x-org-id': 'todas', 'x-org-operar': String(OTRA) } });
  const d = await rr.json(); assert.equal(rr.status, 200, JSON.stringify(d)); assert.equal(d.visitas, 6, 'vista todas: ' + JSON.stringify(d)); assert.equal(d.variable, 1500);
  console.log('OK'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
