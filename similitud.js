// Parecido entre nombres de producto (compartido por equivalencias de proveedores y vínculo con Tiendanube).
function norm(s) { return String(s == null ? '' : s).trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' '); }
const PALABRAS_VACIAS = new Set(['de', 'del', 'la', 'el', 'los', 'las', 'y', 'e', 'en', 'con', 'para', 'por', 'x', 'm2', 'm²', 'unidad', 'cm', 'mm', 'mts', 'mt']);
function tokensNombre(s) {
  const t = norm(s).replace(/[()]/g, ' ').replace(/(\d)\s*[x×*]\s*(\d)/g, '$1x$2').replace(/(\d),(\d)/g, '$1.$2').split(/[^a-z0-9.x]+/).filter(Boolean);
  return [...new Set(t.map(w => w.replace(/^\.+|\.+$/g, '')).filter(w => w && !PALABRAS_VACIAS.has(w) && (w.length > 1 || /\d/.test(w))))];
}
function parecido(a, b) {
  if (!a.length || !b.length) return 0;
  const sb = new Set(b);
  let comunes = 0, peso = 0, pesoTotal = 0;
  const pesoDe = w => (/\d/.test(w) ? 2 : 1);
  for (const w of a) { pesoTotal += pesoDe(w); if (sb.has(w)) { comunes++; peso += pesoDe(w); } }
  for (const w of b) if (!a.includes(w)) pesoTotal += pesoDe(w);
  return comunes ? (2 * peso) / (pesoTotal + peso) : 0;
}
// Medidas del nombre (60x60, 20x120, 7.5x15...): dos productos con medidas distintas no son el mismo aunque el resto del nombre
// coincida (12/12/2026, emparejar Colomé con Ventamat, que no comparten códigos).
function medidas(tokens) { return tokens.filter(w => /^\d+(\.\d+)?x\d+(\.\d+)?(x\d+(\.\d+)?)?$/.test(w)).map(w => w.split('x').map(Number).sort((a, b) => a - b).join('x')); }
function parecidoConMedida(a, b) {
  const ma = medidas(a), mb = medidas(b);
  if (ma.length && mb.length && !ma.some(m => mb.includes(m))) return 0;
  return parecido(a, b);
}
// ---- Emparejar el mismo artículo entre proveedores con nombres escritos distinto (12/12/2026, Colomé/nuestro catálogo vs Ventamat):
//   nuestro "AUGUSTUS FENDI 60X120 1,44 NAT PORC ILVA"  ↔  Ventamat "ILVA 60X120 AUGUSTUS FENDI NAT. X M2"
// Se sacan los m² por caja (1,44 / 2.16), palabras de relleno (PORC, X M2, ECO...), se separan abreviaturas pegadas ("PORC.AKROS",
// "L.GREY") y se unifican sinónimos (NATURAL→NAT, BLK→BLACK...). La calidad (2DA, 3RA) se separa: tiene que coincidir (sin indicar = 1ra).
const RELLENO = new Set(['de', 'del', 'la', 'el', 'y', 'con', 'para', 'por', 'x', 'm2', 'm', 'mts', 'mt', 'cm', 'mm', 'un', 'unidad', 'uni', 'porc', 'porcelanato', 'porcellanato', 'ceramica', 'ceramico', 'cer', 'piso', 'pared', 'revestimiento', 'rev', 'eco', 'lc', 'sto', 'stock', 'rect', 'rectificado', 're', 'f', 'caja', 'cj']);
const SINONIMOS = { natural: 'nat', naturale: 'nat', pulido: 'pul', pulida: 'pul', satinado: 'sat', satin: 'sat', blk: 'black', negro: 'black', light: 'l', lgrey: 'l', semipulido: 'semi', slp: 'semi', grip: 'grp', gris: 'grey', gray: 'grey', blanco: 'white', bco: 'white', outlet: 'out' };
function calidadDe(t) {
  if (/(^|[^a-z0-9])(2da|2a|segunda)\b/.test(t)) return 2;
  if (/(^|[^a-z0-9])(3ra|3a|tercera)\b/.test(t)) return 3;
  return 1;
}
function tokensProveedor(s) {
  let t = norm(s).replace(/(\d),(\d)/g, '$1.$2').replace(/(\d)\s*[x×*]\s*(\d)/g, '$1x$2');
  const calidad = calidadDe(t);
  t = t.replace(/([a-z])\.(?=[a-z])/g, '$1 ').replace(/(\d)(?=[a-z]{3,})/g, '$1 ');
  const out = [];
  for (let w of t.split(/[^a-z0-9.x]+/)) {
    w = w.replace(/^\.+|\.+$/g, '');
    if (!w || RELLENO.has(w)) continue;
    if (/^(1era|1ra|1a|primera|2da|2a|segunda|3ra|3a|tercera)$/.test(w)) continue;
    if (/^\d+\.\d+$/.test(w) || /^\d{1,2}$/.test(w)) continue; // m² por caja / números sueltos
    if (/^\d+(\.\d+)?x\d+(\.\d+)?(x\d+(\.\d+)?)?$/.test(w)) { w = w.split('x').map(Number).sort((a, b) => a - b).join('x'); }
    w = SINONIMOS[w] || w;
    if (w.length < 2 && !/\d/.test(w) && w !== 'l') continue;
    out.push(w);
  }
  const tk = [...new Set(out)];
  tk.calidad = calidad;
  return tk;
}
const TERMINACIONES = new Set(['nat', 'pul', 'semi', 'sat', 'grp', 'mate', 'brillante', 'lap', 'lapatto', 'esm']);
function parecidoProveedor(a, b) {
  if ((a.calidad || 1) !== (b.calidad || 1)) return 0;
  // terminación distinta (natural / pulido / semi / grip...) = otro producto
  const ta = a.filter(w => TERMINACIONES.has(w)), tb = b.filter(w => TERMINACIONES.has(w));
  if (ta.length && tb.length && !ta.some(w => tb.includes(w))) return 0;
  return parecidoConMedida(a, b);
}
module.exports = { norm, tokensNombre, parecido, medidas, parecidoConMedida, tokensProveedor, parecidoProveedor };
