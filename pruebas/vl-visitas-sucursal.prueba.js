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
  // Visita que sigue "presupuestada" pero su presupuesto fue aprobado / convertido en venta: cuenta como VENDIDA
  const vp=vis('presupuestada','14',otro), vq=vis('presupuestada','15',otro), vr=vis('presupuestada','16',otro);
  await db.collection('visitas').insertMany([vp,vq,vr]);
  await db.collection('presupuestos').insertMany([
    {_id:new ObjectId(),orgId:ORG,numero:50,estado:'aprobado',origenVisita:{visitaId:vp._id}},
    {_id:new ObjectId(),orgId:ORG,numero:51,estado:'presupuestado',convertidoEnVentaId:new ObjectId(),origenVisita:{visitaId:vq._id}},
    {_id:new ObjectId(),orgId:ORG,numero:52,estado:'rechazado',origenVisita:{visitaId:vr._id}}]);
  r = await api('GET', '/api/sueldos/comision?periodo=2026-11&empleadoId=' + emp.insertedId);
  assert.equal(r.data.visitas, 9); assert.equal(r.data.visitasVendidas, 6, 'aprobado y convertido en venta cuentan como vendidas; rechazado no: ' + JSON.stringify(r.data.visitasVendidas));
  assert.equal(r.data.variable, 9*100 + 6*200 + 100);
  assert.equal(r.data.detalleVisitas.find(v=>v.porPresupuesto===50).vendida,true);
  const rr2 = await fetch(h.base + '/api/sueldos/comision?periodo=2026-11&empleadoId=' + emp.insertedId, { headers: { 'x-org-id': 'todas', 'x-org-operar': String(OTRA) } });
  assert.equal((await rr2.json()).visitasVendidas, 6, 'vista todas');
  // ---- el ESTADO de la visita sigue al presupuesto (cambio de estado, venta, reversa) y la puesta al día de las existentes
  { const rp = require('../presupuestos'); const hoy = new ObjectId();
    const vA = vis('presupuestada','20',otro), vB = vis('presupuestada','21',otro), vC = Object.assign(vis('presupuestada','22',otro), { obraId: new ObjectId() });
    await db.collection('visitas').insertMany([vA, vB, vC]);
    const pA = { _id: new ObjectId(), orgId: ORG, numero: 60, estado: 'presupuestado', origenVisita: { visitaId: vA._id }, items: [], total: 1 };
    await db.collection('presupuestos').insertOne(pA);
    let rr = await api('POST', '/api/presupuestos/' + pA._id + '/estado', { estado: 'aprobado' }); assert.equal(rr.status, 200, JSON.stringify(rr.data));
    assert.equal((await db.collection('visitas').findOne({ _id: vA._id })).estado, 'vendido', 'aprobar el presupuesto pasa la visita a vendido');
    rr = await api('POST', '/api/presupuestos/' + pA._id + '/estado', { estado: 'en_seguimiento' }); assert.equal(rr.status, 200, JSON.stringify(rr.data));
    assert.equal((await db.collection('visitas').findOne({ _id: vA._id })).estado, 'presupuestada', 'si deja de estar aprobado vuelve a presupuestada');
    // puesta al día de existentes
    await db.collection('presupuestos').insertOne({ _id: new ObjectId(), orgId: ORG, numero: 61, estado: 'aprobado', origenVisita: { visitaId: vB._id } });
    await db.collection('presupuestos').insertOne({ _id: new ObjectId(), orgId: ORG, numero: 62, estado: 'aprobado', origenVisita: { visitaId: vC._id } });
    const out = await rp.ponerAlDiaEstadosVisitas(); assert.equal(out.actualizadas >= 2, true, JSON.stringify(out));
    assert.equal((await db.collection('visitas').findOne({ _id: vB._id })).estado, 'vendido');
    assert.equal((await rp.ponerAlDiaEstadosVisitas()).omitido, true, 'una sola vez');
  }
  console.log('OK'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
