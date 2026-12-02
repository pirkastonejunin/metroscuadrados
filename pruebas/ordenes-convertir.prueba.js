const assert=require('assert');const {start}=require('./harness');
(async()=>{const h=await start(4170);const {db,ids,api}=h;
const nuevaOrden=async(items,extra)=>{ const r=await api('POST','/api/compras/ordenes',Object.assign({proveedorId:String(ids.provAcme),items},extra||{})); assert.equal(r.status,200,JSON.stringify(r.data)); return r.data; };
const base=(n,items,extra)=>Object.assign({tipoRecepcion:'pendiente',moneda:'ARS',tipoComprobante:'factura_a',puntoVenta:'0001',comprobanteNumero:String(n),items},extra||{});
// ---- una orden, conversión parcial y después total (comportamiento existente)
const o1=await nuevaOrden([{productoId:String(ids.cem50),nombre:'x',cantidad:10,precioUnitario:100}]);
let r=await api('POST',`/api/compras/ordenes/${o1._id}/convertir`,base(1,[{ordenItemIndex:0,cantidad:4,precioUnitario:100,alicuotaIva:21}])); assert.equal(r.status,200,JSON.stringify(r.data));
assert.equal(r.data.total,484); assert.equal(String(r.data.ordenCompraId),String(o1._id)); assert.equal(r.data.ordenCompraNumero,o1.numero); assert.equal(r.data.items.length,1);
let o=await db.collection('ordenes_compra').findOne({_id:new (require('mongodb').ObjectId)(o1._id)}); assert.equal(o.estado,'parcial'); assert.equal(o.items[0].cantidadConvertida,4);
r=await api('POST',`/api/compras/ordenes/${o1._id}/convertir`,base(2,[{ordenItemIndex:0,cantidad:7,precioUnitario:100,alicuotaIva:21}])); assert.equal(r.status,400,'no más de lo pendiente');
r=await api('POST',`/api/compras/ordenes/${o1._id}/convertir`,base(1,[{ordenItemIndex:0,cantidad:1,precioUnitario:100,alicuotaIva:21}])); assert.equal(r.status,400,'comprobante duplicado');
r=await api('POST',`/api/compras/ordenes/${o1._id}/convertir`,base(3,[{ordenItemIndex:0,cantidad:6,precioUnitario:100,alicuotaIva:21}])); assert.equal(r.status,200);
o=await db.collection('ordenes_compra').findOne({_id:new (require('mongodb').ObjectId)(o1._id)}); assert.equal(o.estado,'convertida');
r=await api('POST',`/api/compras/ordenes/${o1._id}/convertir`,base(4,[{ordenItemIndex:0,cantidad:1,precioUnitario:100,alicuotaIva:21}])); assert.equal(r.status,400,'ya convertida');
console.log('OK-base');
// ---- VARIAS órdenes del mismo proveedor en UNA factura
const a=await nuevaOrden([{productoId:String(ids.cem50),nombre:'x',cantidad:10,precioUnitario:100},{nombre:'Piso libre',cantidad:5,precioUnitario:200}]);
const b=await nuevaOrden([{productoId:String(ids.cem50),nombre:'x',cantidad:6,precioUnitario:110}]);
const itemsV=[{ordenId:a._id,ordenItemIndex:0,cantidad:10,precioUnitario:100,alicuotaIva:21},{ordenId:a._id,ordenItemIndex:1,cantidad:2,precioUnitario:200,alicuotaIva:21},{ordenId:b._id,ordenItemIndex:0,cantidad:6,precioUnitario:110,alicuotaIva:21}];
r=await api('POST','/api/compras/ordenes/convertir-varias',Object.assign(base(10,itemsV),{ordenIds:[a._id,b._id]})); assert.equal(r.status,200,JSON.stringify(r.data));
const c=r.data; assert.equal(c.items.length,3); assert.equal(c.total,Math.round((1000+400+660)*1.21*100)/100); assert.equal(c.ordenesCompra.length,2);
assert.deepEqual(c.ordenesCompra.map(x=>x.numero).sort(),[a.numero,b.numero].sort());
const OID=require('mongodb').ObjectId;
let oa=await db.collection('ordenes_compra').findOne({_id:new OID(a._id)}), ob=await db.collection('ordenes_compra').findOne({_id:new OID(b._id)});
assert.equal(oa.estado,'parcial'); assert.equal(oa.items[0].cantidadConvertida,10); assert.equal(oa.items[1].cantidadConvertida,2); assert.equal(ob.estado,'convertida');
assert.equal(await db.collection('compras').countDocuments({comprobanteNumero:'10'}),1,'una sola factura');
// validaciones
r=await api('POST','/api/compras/ordenes/convertir-varias',Object.assign(base(11,itemsV),{ordenIds:[a._id,b._id]})); assert.equal(r.status,400,'b ya convertida');
const c2=await nuevaOrden([{nombre:'z',cantidad:1,precioUnitario:1}]);
r=await api('POST','/api/compras/ordenes/convertir-varias',Object.assign(base(12,[{ordenId:a._id,ordenItemIndex:0,cantidad:1,precioUnitario:1,alicuotaIva:21}]),{ordenIds:[a._id]})); assert.equal(r.status,400,'a ya convirtió ese ítem completo'); 
r=await api('POST','/api/compras/ordenes/convertir-varias',Object.assign(base(13,[]),{ordenIds:[a._id,c2._id]})); assert.equal(r.status,400,'sin items');
// otro proveedor
const otro=await nuevaOrden([{nombre:'w',cantidad:1,precioUnitario:1}],{proveedorId:String(ids.provSur)});
r=await api('POST','/api/compras/ordenes/convertir-varias',Object.assign(base(14,[{ordenId:c2._id,ordenItemIndex:0,cantidad:1,precioUnitario:1,alicuotaIva:21},{ordenId:otro._id,ordenItemIndex:0,cantidad:1,precioUnitario:1,alicuotaIva:21}]),{ordenIds:[c2._id,otro._id]})); assert.equal(r.status,400); assert(/mismo proveedor/.test(r.data.error));
// atómico: si un ítem falla no queda nada
const antes=await db.collection('compras').countDocuments();
r=await api('POST','/api/compras/ordenes/convertir-varias',Object.assign(base(15,[{ordenId:c2._id,ordenItemIndex:0,cantidad:1,precioUnitario:1,alicuotaIva:21},{ordenId:c2._id,ordenItemIndex:5,cantidad:1,precioUnitario:1,alicuotaIva:21}]),{ordenIds:[c2._id]})); assert.equal(r.status,400);
assert.equal(await db.collection('compras').countDocuments(),antes); assert.equal((await db.collection('ordenes_compra').findOne({_id:new OID(c2._id)})).estado,'pendiente');

// ---- factura manual asociada a órdenes: manda la factura, la orden se descuenta solo por lo que coincide
{
const d1=await nuevaOrden([{productoId:String(ids.cem50),nombre:'x',cantidad:10,precioUnitario:100}]);
const d2=await nuevaOrden([{productoId:String(ids.cem50),nombre:'x',cantidad:5,precioUnitario:100},{nombre:'Libre',cantidad:1,precioUnitario:9}]);
let rr=await api('POST','/api/compras',{proveedorId:String(ids.provAcme),tipoRecepcion:'pendiente',moneda:'ARS',tipoComprobante:'factura_a',puntoVenta:'0001',comprobanteNumero:'900',
  items:[{productoId:String(ids.cem50),cantidad:12,precioUnitario:120,alicuotaIva:21}],ordenesCompraIds:[d1._id,d2._id]});
assert.equal(rr.status,200,JSON.stringify(rr.data)); assert.equal(rr.data.ordenesCompra.length,2); assert.equal(rr.data.total,Math.round(12*120*1.21*100)/100,'precio de la factura, no el de la orden');
const e1=await db.collection('ordenes_compra').findOne({_id:new OID(d1._id)}), e2=await db.collection('ordenes_compra').findOne({_id:new OID(d2._id)});
assert.equal(e1.estado,'convertida'); assert.equal(e1.items[0].cantidadConvertida,10); assert.equal(e2.items[0].cantidadConvertida,2); assert.equal(e2.estado,'parcial');
rr=await api('POST','/api/compras',{proveedorId:String(ids.provAcme),tipoRecepcion:'pendiente',moneda:'ARS',tipoComprobante:'factura_a',puntoVenta:'0001',comprobanteNumero:'901',
  items:[{productoId:String(ids.cem50),cantidad:1,precioUnitario:1,alicuotaIva:21}],ordenesCompraIds:[d2._id],cerrarOrdenesIds:[d2._id]});
assert.equal(rr.status,200); assert.equal((await db.collection('ordenes_compra').findOne({_id:new OID(d2._id)})).estado,'convertida','cerrada a pedido');
rr=await api('POST','/api/compras',{proveedorId:String(ids.provAcme),tipoRecepcion:'pendiente',moneda:'ARS',tipoComprobante:'factura_a',puntoVenta:'0001',comprobanteNumero:'902',items:[{productoId:String(ids.cem50),cantidad:1,precioUnitario:1,alicuotaIva:21}],ordenesCompraIds:[otro._id]});
assert.equal(rr.status,400,'orden de otro proveedor');
}
console.log('OK-asociar');

// ---- VISTA "TODAS LAS SUCURSALES": órdenes de otra sucursal (el usuario opera en ORG pero la orden es de otra)
{
const {ObjectId}=require('mongodb');
const orgB=new ObjectId();
const pB=await db.collection('proveedores').findOne({_id:new ObjectId(String(ids.provAcme))});
const o=await nuevaOrden([{productoId:String(ids.cem50),nombre:'x',cantidad:3,precioUnitario:10}]);
await db.collection('ordenes_compra').updateOne({_id:new ObjectId(o._id)},{$set:{orgId:orgB}});
const o2=await nuevaOrden([{productoId:String(ids.cem50),nombre:'x',cantidad:2,precioUnitario:10}]); // esta queda en la sucursal real y se opera "desde otra"
const hdr={'Content-Type':'application/json','x-org-id':'todas','x-org-operar':String(ids.org)};
const post=async(u,b)=>{const r=await fetch(h.base+u,{method:'POST',headers:hdr,body:JSON.stringify(b)});return {status:r.status,data:await r.json()};};
let rr=await post('/api/compras',{proveedorId:String(ids.provAcme),tipoRecepcion:'pendiente',moneda:'ARS',tipoComprobante:'factura_a',puntoVenta:'0001',comprobanteNumero:'950',items:[{productoId:String(ids.cem50),cantidad:3,precioUnitario:10,alicuotaIva:21}],ordenesCompraIds:[o._id]});
console.log('todas+orden otra sucursal ->',rr.status,rr.data.error||'');
assert.equal(rr.status,200,JSON.stringify(rr.data));
assert.equal((await db.collection('ordenes_compra').findOne({_id:new ObjectId(o._id)})).estado,'convertida');
hdr['x-org-operar']=String(orgB);
rr=await post('/api/compras/ordenes/convertir-varias',{ordenIds:[o2._id],tipoRecepcion:'pendiente',moneda:'ARS',tipoComprobante:'factura_a',puntoVenta:'0001',comprobanteNumero:'951',items:[{ordenId:o2._id,ordenItemIndex:0,cantidad:2,precioUnitario:10,alicuotaIva:21}]});
assert.equal(rr.status,200,JSON.stringify(rr.data));
}
console.log('OK-todas');
console.log('OK');process.exit(0)})().catch(e=>{console.error(e);process.exit(1)});
