const assert=require('assert');const {start}=require('./harness');
(async()=>{const h=await start(4140);const {db,ids,api}=h;
let r=await api('GET','/api/pedidos-proveedor/proveedores?q=acme'); assert.equal(r.status,200); assert.equal(r.data.length,1); assert.equal(r.data[0].nombre,'Acme SA');
r=await api('GET','/api/pedidos-proveedor/clientes?q=cliente'); assert(r.data.length>=1);
r=await api('GET','/api/pedidos-proveedor/productos?q=cemento'); assert(r.data.find(p=>p.sku==='CEM50'));
// alta: sin proveedor / cantidad inválida / sin producto
r=await api('POST','/api/pedidos-proveedor',{productoNombre:'X',cantidad:1}); assert.equal(r.status,400);
r=await api('POST','/api/pedidos-proveedor',{proveedorId:String(ids.provAcme),productoNombre:'X',cantidad:0}); assert.equal(r.status,400);
r=await api('POST','/api/pedidos-proveedor',{proveedorId:String(ids.provAcme),cantidad:2}); assert.equal(r.status,400);
// alta con catálogo y cliente
r=await api('POST','/api/pedidos-proveedor',{proveedorId:String(ids.provAcme),clienteId:String(ids.cliente),productoId:String(ids.cem50),cantidad:10,nota:'urgente'}); assert.equal(r.status,200,JSON.stringify(r.data));
const p1=r.data; assert.equal(p1.estado,'pendiente'); assert.equal(p1.clienteNombre,'Cliente SA'); assert.equal(p1.proveedorNombre,'Acme SA'); assert.equal(p1.sku,'CEM50'); assert.equal(p1.unidad,'unidad');
r=await api('POST','/api/pedidos-proveedor',{proveedorId:String(ids.provAcme),productoNombre:'Piso',cantidad:25.5,unidad:'m²'}); assert.equal(r.data.unidad,'m2'); assert.equal(r.data.cantidad,25.5);
// alta con producto libre y sin cliente (reposición)
r=await api('POST','/api/pedidos-proveedor',{proveedorId:String(ids.provSur),productoNombre:'Adhesivo especial',cantidad:3}); assert.equal(r.status,200); const p2=r.data; assert.equal(p2.clienteId,null);
let l=(await api('GET','/api/pedidos-proveedor')).data; assert.equal(l.length,3);
// editar
r=await api('PUT',`/api/pedidos-proveedor/${p2._id}`,{proveedorId:String(ids.provSur),productoNombre:'Adhesivo especial',cantidad:5}); assert.equal(r.status,200);
assert.equal((await db.collection('pedidos_proveedor').findOne({productoNombre:'Adhesivo especial'})).cantidad,5);
// marcar pedido en bloque
r=await api('POST','/api/pedidos-proveedor/estado',{ids:[p1._id],estado:'pedido'}); assert.equal(r.status,200); assert.equal(r.data.modificados,1);
assert.equal((await api('GET','/api/pedidos-proveedor')).data.length,2,'por defecto solo pendientes');
assert.equal((await api('GET','/api/pedidos-proveedor?estado=pedido')).data.length,1);
assert.equal((await api('GET','/api/pedidos-proveedor?estado=todos&q=adhesivo')).data.length,1);
r=await api('PUT',`/api/pedidos-proveedor/${p1._id}`,{proveedorId:String(ids.provAcme),productoNombre:'X',cantidad:1}); assert.equal(r.status,200,'ya pedido: un administrador lo puede modificar');
r=await api('POST','/api/pedidos-proveedor/estado',{ids:[p1._id],estado:'recibido'}); assert.equal(r.status,200);
r=await api('POST','/api/pedidos-proveedor/estado',{ids:[p2._id],estado:'cancelado'}); assert.equal(r.status,200);
assert.equal((await api('GET','/api/pedidos-proveedor')).data.length,1);
r=await api('POST','/api/pedidos-proveedor/estado',{ids:[p2._id],estado:'raro'}); assert.equal(r.status,400);
// un usuario común no puede cancelar/editar lo de otro
const otro={_id:new (require('mongodb').ObjectId)(),nombre:'Vendedor',rol:{protegido:false,modulos:['pedidos_proveedor']},orgIds:[String(ids.org)]};
r=await api('POST','/api/pedidos-proveedor',{proveedorId:String(ids.provAcme),productoNombre:'Z',cantidad:1}); const p3=r.data;
global.__testUser=otro;
r=await api('POST','/api/pedidos-proveedor/estado',{ids:[p3._id],estado:'cancelado'}); assert.equal(r.status,403);
r=await api('PUT',`/api/pedidos-proveedor/${p3._id}`,{proveedorId:String(ids.provAcme),productoNombre:'Z',cantidad:9}); assert.equal(r.status,403);
r=await api('POST','/api/pedidos-proveedor/estado',{ids:[p3._id],estado:'pedido'}); assert.equal(r.status,200,'cualquiera puede marcarlo pedido');
// productos del cliente + carga por lote
await db.collection('ventas').insertOne({numero:9,clienteId:ids.cliente,estado:'pendiente',fecha:new Date(),orgId:ids.org,items:[{productoId:ids.cem50,sku:'CEM50',nombre:'Cemento Portland 50 kg',cantidad:4}]});
await db.collection('productos_catalogo').updateOne({_id:ids.cem50},{$set:{proveedorId:ids.provAcme}});
r=await api('GET',`/api/pedidos-proveedor/productos-cliente?clienteId=${ids.cliente}`); assert.equal(r.status,200); assert.equal(r.data.length,1); assert.equal(r.data[0].nombre,'Cemento Portland 50 kg'); assert.equal(r.data[0].proveedorNombre,'Acme SA'); assert.equal(r.data[0].unidad,'unidad');
r=await api('GET','/api/pedidos-proveedor/productos-cliente?clienteId=zz'); assert.equal(r.status,400);
r=await api('POST','/api/pedidos-proveedor/lote',{clienteId:String(ids.cliente),items:[{proveedorId:String(ids.provAcme),productoId:String(ids.cem50),cantidad:4},{proveedorId:String(ids.provSur),productoNombre:'Piso',cantidad:10,unidad:'m2'}]}); assert.equal(r.status,200,JSON.stringify(r.data)); assert.equal(r.data.cantidad,2);
assert.equal(await db.collection('pedidos_proveedor').countDocuments({clienteNombre:'Cliente SA',createdAt:{$gt:new Date(Date.now()-60000)},productoNombre:'Piso'}),1);
const antes=await db.collection('pedidos_proveedor').countDocuments();
r=await api('POST','/api/pedidos-proveedor/lote',{items:[{proveedorId:String(ids.provAcme),productoNombre:'A',cantidad:1},{proveedorId:String(ids.provAcme),productoNombre:'B',cantidad:0}]}); assert.equal(r.status,400); assert(/Producto 2/.test(r.data.error));
assert.equal(await db.collection('pedidos_proveedor').countDocuments(),antes,'todo o nada');
await db.collection('proveedores').updateOne({_id:ids.provAcme},{$set:{email:'ventas@acme.com',celular:'+54 9 236 4123456',personaContacto:'Laura'}});
r=await api('GET',`/api/pedidos-proveedor/proveedor/${ids.provAcme}`); assert.equal(r.status,200); assert.equal(r.data.email,'ventas@acme.com'); assert.equal(r.data.nombre,'Acme SA');
r=await api('GET','/api/pedidos-proveedor/proveedor/zz'); assert.equal(r.status,400);
{ const ps=(await api('GET','/api/pedidos-proveedor?estado=todos')).data.filter(x=>String(x.proveedorId)===String(ids.provAcme)).map(x=>x._id);
  const res=await fetch(h.base+'/api/pedidos-proveedor/listado-pdf',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:ps,mensaje:'Hola',conCliente:true})});
  assert.equal(res.status,200); assert(/pdf/.test(res.headers.get('content-type'))); const buf=Buffer.from(await res.arrayBuffer()); assert.equal(buf.slice(0,4).toString(),'%PDF'); assert(buf.length>1500);
  const mixto=(await api('GET','/api/pedidos-proveedor?estado=todos')).data.map(x=>x._id);
  const r2=await fetch(h.base+'/api/pedidos-proveedor/listado-pdf',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:mixto})}); assert.equal(r2.status,400,'un solo proveedor');
  const r3=await fetch(h.base+'/api/pedidos-proveedor/listado-pdf',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:[]})}); assert.equal(r3.status,400); }
{ const nuevo=(await api('POST','/api/pedidos-proveedor',{proveedorId:String(ids.provAcme),productoId:String(ids.cem50),cantidad:6})).data;
  const oc=await api('POST','/api/compras/ordenes',{proveedorId:String(ids.provAcme),items:[{productoId:String(ids.cem50),nombre:'x',cantidad:6}]}); assert.equal(oc.status,200,JSON.stringify(oc.data));
  r=await api('POST','/api/pedidos-proveedor/estado',{ids:[nuevo._id],estado:'pedido',ordenCompraId:oc.data._id,ordenCompraNumero:oc.data.numero}); assert.equal(r.status,200);
  let d=await db.collection('pedidos_proveedor').findOne({_id:new (require('mongodb').ObjectId)(nuevo._id)}); assert.equal(String(d.ordenCompraId),String(oc.data._id)); assert.equal(d.ordenCompraNumero,oc.data.numero);
  r=await api('POST','/api/pedidos-proveedor/estado',{ids:[nuevo._id],estado:'pendiente'}); d=await db.collection('pedidos_proveedor').findOne({_id:d._id}); assert.equal(d.ordenCompraId,null,'deshacer suelta la orden'); }
// Vista "todas las sucursales": se opera con una sucursal, pero los pedidos de OTRA sucursal también se pueden marcar (antes quedaban sin cambiar y volvían a "Por pedir").
{ const {ObjectId}=require('mongodb'); const otraOrg=new ObjectId();
  const ped=await db.collection('pedidos_proveedor').insertOne({estado:'pendiente',proveedorId:ids.provAcme,proveedorNombre:'Acme SA',productoNombre:'De otra sucursal',cantidad:2,unidad:'unidad',clienteId:null,clienteNombre:'',creadoPorNombre:'X',orgId:otraOrg,createdAt:new Date(),updatedAt:new Date()});
  const hdr={'Content-Type':'application/json','x-org-id':'todas','x-org-operar':String(ids.org)};
  let res=await fetch(h.base+'/api/pedidos-proveedor/estado',{method:'POST',headers:hdr,body:JSON.stringify({ids:[String(ped.insertedId)],estado:'pedido'})}); let j=await res.json();
  assert.equal(j.modificados,1,'marca pedidos de otra sucursal en la vista de todas');
  assert.equal((await db.collection('pedidos_proveedor').findOne({_id:ped.insertedId})).estado,'pedido');
  res=await fetch(h.base+'/api/pedidos-proveedor/listado-pdf',{method:'POST',headers:hdr,body:JSON.stringify({ids:[String(ped.insertedId)]})}); assert.equal(res.status,200,'el listado también sirve para pedidos de otra sucursal');
  // en una sola sucursal NO se tocan los de otra
  await db.collection('pedidos_proveedor').updateOne({_id:ped.insertedId},{$set:{estado:'pendiente'}});
  res=await fetch(h.base+'/api/pedidos-proveedor/estado',{method:'POST',headers:{'Content-Type':'application/json','x-org-id':String(ids.org)},body:JSON.stringify({ids:[String(ped.insertedId)],estado:'pedido'})}); j=await res.json();
  assert.equal(j.modificados,0); }
// modificar un pedido ya hecho: admin sí (queda constancia), vendedor sin Compras no
global.__testUser=null;
{ const n=(await api('POST','/api/pedidos-proveedor',{proveedorId:String(ids.provAcme),productoNombre:'Para modificar',cantidad:5})).data;
  await api('POST','/api/pedidos-proveedor/estado',{ids:[n._id],estado:'pedido'});
  r=await api('PUT',`/api/pedidos-proveedor/${n._id}`,{proveedorId:String(ids.provAcme),productoNombre:'Para modificar',cantidad:8}); assert.equal(r.status,200,JSON.stringify(r.data));
  const d=await db.collection('pedidos_proveedor').findOne({productoNombre:'Para modificar'}); assert.equal(d.cantidad,8); assert.equal(d.estado,'pedido'); assert(/5 unidad → 8 unidad/.test(d.ultimoCambio)); assert(d.modificadoEn);
  r=await api('PUT',`/api/pedidos-proveedor/${n._id}`,{proveedorId:String(ids.provAcme),productoNombre:'Para modificar',cantidad:8,fechaPedido:'2026-11-25'}); assert.equal(r.status,200); assert.equal((await db.collection('pedidos_proveedor').findOne({_id:d._id})).pedidoEn.toISOString().slice(0,10),'2026-11-25','la fecha del pedido se puede corregir');
  r=await api('PUT',`/api/pedidos-proveedor/${n._id}`,{proveedorId:String(ids.provAcme),productoNombre:'Para modificar',cantidad:8,fechaPedido:'basura'}); assert.equal(r.status,400);
  global.__testUser={_id:new (require('mongodb').ObjectId)(),nombre:'Vend',rol:{protegido:false,modulos:['pedidos_proveedor']},orgIds:[String(ids.org)]};
  r=await api('PUT',`/api/pedidos-proveedor/${n._id}`,{proveedorId:String(ids.provAcme),productoNombre:'Para modificar',cantidad:9}); assert.equal(r.status,403);
  global.__testUser={_id:new (require('mongodb').ObjectId)(),nombre:'Comp',rol:{protegido:false,modulos:['pedidos_proveedor','compras']},orgIds:[String(ids.org)]};
  r=await api('PUT',`/api/pedidos-proveedor/${n._id}`,{proveedorId:String(ids.provAcme),productoNombre:'Para modificar',cantidad:9}); assert.equal(r.status,200,'quien tiene Compras puede');
  global.__testUser=null;
  await api('POST','/api/pedidos-proveedor/estado',{ids:[n._id],estado:'recibido'});
  r=await api('PUT',`/api/pedidos-proveedor/${n._id}`,{proveedorId:String(ids.provAcme),productoNombre:'Para modificar',cantidad:1}); assert.equal(r.status,400,'recibido no se edita'); }
// agregar productos a un pedido ya hecho: entran como "pedido" con la fecha del pedido
{ global.__testUser={_id:new (require('mongodb').ObjectId)(),nombre:'Vend',rol:{protegido:false,modulos:['pedidos_proveedor']},orgIds:[String(ids.org)]};
  r=await api('POST','/api/pedidos-proveedor/lote',{estado:'pedido',items:[{proveedorId:String(ids.provAcme),productoNombre:'Agregado tarde',cantidad:2}]}); assert.equal(r.status,403,'un vendedor no agrega a un pedido ya hecho');
  global.__testUser=null;
  r=await api('POST','/api/pedidos-proveedor/lote',{estado:'pedido',fechaPedido:'2026-11-27',items:[{proveedorId:String(ids.provAcme),productoNombre:'Agregado tarde',cantidad:2}]}); assert.equal(r.status,200,JSON.stringify(r.data));
  const d=await db.collection('pedidos_proveedor').findOne({productoNombre:'Agregado tarde'}); assert.equal(d.estado,'pedido'); assert.equal(d.pedidoEn.toISOString().slice(0,10),'2026-11-27'); assert.equal(d.agregadoAlPedido,true);
  r=await api('POST','/api/pedidos-proveedor/lote',{estado:'pedido',fechaPedido:'xx',items:[{proveedorId:String(ids.provAcme),productoNombre:'Z',cantidad:2}]}); assert.equal(r.status,400); }
// pedido ya pasado al proveedor y DESPUÉS vinculado a una orden de compra: conserva su fecha de pedido
{ const n=(await api('POST','/api/pedidos-proveedor',{proveedorId:String(ids.provAcme),productoId:String(ids.cem50),cantidad:3})).data;
  await api('POST','/api/pedidos-proveedor/estado',{ids:[n._id],estado:'pedido'});
  const OID=require('mongodb').ObjectId; await db.collection('pedidos_proveedor').updateOne({_id:new OID(n._id)},{$set:{pedidoEn:new Date('2026-11-20T15:00:00Z')}});
  const oc=await api('POST','/api/compras/ordenes',{proveedorId:String(ids.provAcme),items:[{productoId:String(ids.cem50),nombre:'x',cantidad:3}]}); assert.equal(oc.status,200);
  r=await api('POST','/api/pedidos-proveedor/estado',{ids:[n._id],estado:'pedido',ordenCompraId:oc.data._id,ordenCompraNumero:oc.data.numero}); assert.equal(r.status,200);
  const d=await db.collection('pedidos_proveedor').findOne({_id:new OID(n._id)}); assert.equal(d.estado,'pedido'); assert.equal(String(d.ordenCompraId),String(oc.data._id)); assert.equal(d.pedidoEn.toISOString(),'2026-11-20T15:00:00.000Z','no pisa la fecha del pedido'); }
// marcar como pedido SIN orden no deja un ordenCompraId inventado
{ const n=(await api('POST','/api/pedidos-proveedor',{proveedorId:String(ids.provAcme),productoNombre:'Sin orden',cantidad:1})).data;
  await api('POST','/api/pedidos-proveedor/estado',{ids:[n._id],estado:'pedido'});
  const d=await db.collection('pedidos_proveedor').findOne({productoNombre:'Sin orden'}); assert(!d.ordenCompraId,'sin ordenCompraId'); }
console.log('OK');process.exit(0)})().catch(e=>{console.error(e);process.exit(1)});
