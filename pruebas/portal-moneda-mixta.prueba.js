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
console.log('OK');
