// Pedidos a proveedor en la bandeja de notificaciones: un aviso por carga, para quien compra; desaparece al marcar como pedido.
const assert = require('assert'); const { start } = require('./harness');
(async () => {
  const h = await start(4176); const { db, api, ids, ORG } = h; const { ObjectId } = require('mongodb');
  const vendedor = { _id: new ObjectId(), nombre: 'Juan Vendedor', rol: { modulos: ['pedidos_proveedor'] } };
  const admin = { _id: new ObjectId(), nombre: 'Mato', rol: { protegido: true } };
  global.__testUser = vendedor;
  let r = await api('POST', '/api/pedidos-proveedor/lote', { clienteNombre: 'Pérez', items: [
    { proveedorId: String(ids.provAcme), productoNombre: 'Deck roble', cantidad: 12, unidad: 'm2' },
    { proveedorId: String(ids.provAcme), productoNombre: 'Zócalo', cantidad: 3, unidad: 'unidad' }] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await api('POST', '/api/pedidos-proveedor/lote', { clienteNombre: 'García', items: [{ proveedorId: String(ids.provSur), productoNombre: 'Cemento', cantidad: 5, unidad: 'unidad' }] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  // Quien no tiene el módulo Compras no lo ve (el harness simula tieneModulo=true, así que se verifica la regla real y que el aviso la use).
  assert(/key: 'pedidosProveedor'[^}]*modulo: 'compras'/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'notificaciones.js'), 'utf8')), 'el aviso exige el módulo compras');
  // el administrador sí: un aviso por carga (2 cargas)
  global.__testUser = admin;
  r = await api('GET', '/api/notificaciones'); const av = r.data.items.filter(x => x.tipo === 'pedido_proveedor');
  assert.equal(av.length, 2, JSON.stringify(av)); const a1 = av.find(x => /2 productos/.test(x.titulo));
  assert(a1 && /Juan Vendedor/.test(a1.subtitulo) && /Pérez/.test(a1.subtitulo) && /Deck roble/.test(a1.subtitulo), JSON.stringify(a1));
  assert.equal(a1.urgencia, 'media');
  // vista "todas las sucursales" también lo ve
  const rt = await fetch(h.base + '/api/notificaciones', { headers: { 'x-org-id': 'todas', 'x-org-operar': String(ORG) } }); const dt = await rt.json();
  assert.equal(dt.items.filter(x => x.tipo === 'pedido_proveedor').length, 2, 'vista todas');
  // al marcar como pedido, el aviso desaparece solo
  const ped = await db.collection('pedidos_proveedor').find({ clienteNombre: 'Pérez' }).toArray();
  r = await api('POST', '/api/pedidos-proveedor/estado', { ids: ped.map(p => String(p._id)), estado: 'pedido' }); assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await api('GET', '/api/notificaciones'); assert.equal(r.data.items.filter(x => x.tipo === 'pedido_proveedor').length, 1);
  // se puede descartar
  const q = r.data.items.find(x => x.tipo === 'pedido_proveedor');
  await api('POST', '/api/notificaciones/ocultar', { tipo: 'pedido_proveedor', id: q.id });
  r = await api('GET', '/api/notificaciones'); assert.equal(r.data.items.filter(x => x.tipo === 'pedido_proveedor').length, 0);
  console.log('OK'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
