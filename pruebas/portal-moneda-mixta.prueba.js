const assert=require('assert');const {enMonedaDeLaRegla}=require('../portalesProveedores');
// Regla en USD, producto en ARS (caso Maxipiso: Deck Nogal Tabaco Max Core): se convierte con la cotización en vez de quedar sin precio.
let f=enMonedaDeLaRegla({codigo:'25549',nombre:'Deck (m²)',precio:30000,moneda:'ARS'},'USD',1500);
assert.equal(f.precio,20); assert.equal(f.moneda,'USD'); assert.equal(f.precioOriginal,30000); assert.equal(f.monedaOriginal,'ARS');
// Regla en ARS, producto en USD
f=enMonedaDeLaRegla({codigo:'1',nombre:'X',precio:10,moneda:'USD'},'ARS',1500); assert.equal(f.precio,15000);
// misma moneda: no se toca
f=enMonedaDeLaRegla({codigo:'1',nombre:'X',precio:10,moneda:'USD'},'USD',1500); assert.equal(f.precio,10); assert.equal(f.precioOriginal,undefined);
// sin moneda informada: se asume la de la regla
f=enMonedaDeLaRegla({codigo:'1',nombre:'X',precio:10,moneda:null},'USD',1500); assert.equal(f.precio,10);
// sin cotización: sin precio y con el motivo
f=enMonedaDeLaRegla({codigo:'1',nombre:'X',precio:30000,moneda:'ARS'},'USD',null); assert.equal(f.precio,null); assert(/no hay cotización/.test(f.nombre));
// sin precio de origen: queda igual
f=enMonedaDeLaRegla({codigo:'1',nombre:'X',precio:null,moneda:'ARS'},'USD',1500); assert.equal(f.precio,null);
// ignorarMoneda: Maxipiso marca ARS un deck que vale USD 43 → se toma tal cual en la moneda de la regla
f=enMonedaDeLaRegla({codigo:'25549',nombre:'Deck',precio:43,moneda:'ARS'},'USD',1500,true); assert.equal(f.precio,43); assert.equal(f.moneda,'USD'); assert.equal(f.precioOriginal,undefined);
// La opción se guarda en la regla del proveedor y vuelve al leerla.
(async()=>{
  const {start}=require('./harness'); const h=await start(4152); const {ids,api,db}=h;
  const l=(await db.collection('productos_listas_precio').find({}).toArray())[0];
  const base={matchPor:'sku',moneda:'USD',columnas:{},descuentos:[],recargoPct:0,ivaIncluido:false,margenes:l?[{listaId:String(l._id),tipo:'margen',valor:30}]:[],stock:{activo:false},ignorarMonedaPortal:true};
  let r=await api('PUT',`/api/proveedores-import/${ids.provAcme}/regla`,base);
  if(r.status!==200){console.log('PUT',r.status,JSON.stringify(r.data));}
  r=await api('GET',`/api/proveedores-import/${ids.provAcme}/regla`); assert.equal(r.data.regla.ignorarMonedaPortal,true);
  console.log('OK'); process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
