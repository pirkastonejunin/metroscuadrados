// Pestaña "Importar lista" de la ficha de proveedor (9/10/2026).
// Usa las globales de admin-proveedores.html: headersAuth, headersAuthJson, escapeHtml, money.
// Rutas: /api/proveedores-import (ver proveedoresImport.js).
(function () {
  var PI = '/api/proveedores-import';
  var E = function (s) { return escapeHtml(s); };
  var estado = { portal: null, conectores: [], modoPortal: false, id: null, listas: [], depositos: [], cotizacion: null, regla: null, archivo: null, nombreArchivo: '', headers: [] };

  function leerArchivo(file) {
    return new Promise(function (ok, mal) {
      var r = new FileReader();
      r.onload = function () { ok(String(r.result).split(',')[1] || ''); };
      r.onerror = function () { mal(new Error('No se pudo leer el archivo.')); };
      r.readAsDataURL(file);
    });
  }
  async function pedir(ruta, opts) {
    var r = await fetch(PI + ruta, Object.assign({ headers: headersAuthJson() }, opts || {}));
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(d.error || 'Error');
    return d;
  }
  function num(n, dec) { return Number(n).toLocaleString('es-AR', { minimumFractionDigits: dec == null ? 2 : dec, maximumFractionDigits: dec == null ? 2 : dec }); }
  function mon(n, m) { return n == null ? '—' : (m === 'USD' ? 'USD ' + num(n, 2) : '$ ' + num(n, 2)); }

  window.cargarImportarListaTab = async function (id) {
    var cont = document.getElementById('pimpContenido');
    estado.id = id; estado.archivo = null; estado.nombreArchivo = '';
    try {
      var d = await pedir('/' + id + '/regla');
      estado.listas = d.listas; estado.depositos = d.depositos; estado.cotizacion = d.cotizacionDolar; estado.regla = d.regla;
      try { var pt = await pedir('/' + id + '/portal'); estado.portal = pt.portal; estado.conectores = pt.conectores; } catch (e2) { estado.portal = null; estado.conectores = []; }
      cont.innerHTML = htmlTab(d);
      pintarMargenes();
      cargarHistorial();
    } catch (e) { cont.innerHTML = '<p class="err">' + E(e.message) + '</p>'; }
  };

  function htmlTab(d) {
    var r = d.regla || { matchPor: 'codigoExterno', columnas: {}, hoja: 1, filaEncabezado: 1, moneda: 'ARS', descuentos: [], recargoPct: 0, ivaIncluido: false, margenes: [], stock: { activo: false, depositoId: '', ceroSiNoViene: false }, alertaPct: 40 };
    estado.regla = r;
    var dep = '<option value="">— elegir —</option>' + d.depositos.map(function (x) { return '<option value="' + x._id + '"' + (String(r.stock.depositoId) === String(x._id) ? ' selected' : '') + '>' + E(x.nombre) + '</option>'; }).join('');
    return '' +
      '<p class="muted" style="margin:0 0 10px">Cada proveedor tiene su propia regla: cómo se leen sus listas, qué descuentos trae, qué margen se le pone y a qué depósito va su stock. Cuando te manda una lista nueva la subís acá, revisás los cambios y los aplicás.</p>' +
      '<details class="card" ' + (d.regla ? '' : 'open') + ' style="padding:12px"><summary style="cursor:pointer;font-weight:700">1. Regla de importación de ' + E(d.proveedor) + (d.regla ? '' : ' <span class="muted">(todavía no la armaste)</span>') + '</summary>' +
        '<div style="margin-top:12px">' +
          '<div class="row"><div style="flex:1;min-width:240px"><label>Archivo de ejemplo (para elegir las columnas)</label><input type="file" id="pimpEjemplo" accept=".xlsx,.xls,.csv" onchange="pimpDetectar()"></div>' +
          '<div style="width:90px"><label>Hoja Nº</label><input type="number" min="1" id="pimpHoja" value="' + r.hoja + '"></div>' +
          '<div style="width:140px"><label>Fila de los títulos</label><input type="number" min="1" id="pimpFila" value="' + r.filaEncabezado + '"></div></div>' +
          '<label style="display:flex;gap:8px;align-items:flex-start;margin:8px 0;font-weight:600"><input type="checkbox" id="pimpTodas" style="width:auto;margin-top:3px"' + (r.todasLasHojas ? ' checked' : '') + '> <span>Leer todas las hojas del Excel (cada hoja con sus propios títulos)<br><span class="muted" style="font-weight:400;font-size:12px">Detecta sola, en cada hoja, la columna del código y la del precio (la primera columna “Precio…” que tenga valor). Con esto no hace falta completar hoja, fila ni columnas de abajo (el stock no se lee). Las filas sin precio (“Reemplazada por…”, “Discontinuo”) quedan como “sin precio”.</span></span></label>' +
          '<div id="pimpMuestra" class="muted" style="font-size:12px;margin:6px 0"></div>' +
          '<div class="muted" style="font-size:12px;margin:2px 0 6px">Podés escribir la letra de la columna del Excel (ej: <b>C</b>) o elegirla de la lista (ej: <b>C · Precio lista</b>). Con la letra no importa si hay celdas combinadas tapando el título.</div>' + '<datalist id="pimpCols">' + (estado.headers || []).map(function (h) { return '<option value="' + E(h) + '">'; }).join('') + '</datalist>' +
          '<div class="row" style="margin-top:8px">' +
            '<div style="flex:1;min-width:150px"><label>Columna del código * (letra o título)</label><input id="pimpCCodigo" list="pimpCols" value="' + E(r.columnas.codigo || '') + '"></div>' +
            '<div style="flex:1;min-width:150px"><label>Columna del precio * (letra o título)</label><input id="pimpCPrecio" list="pimpCols" value="' + E(r.columnas.precio || '') + '"></div>' +
            '<div style="flex:1;min-width:150px"><label>Columna de stock (si manda)</label><input id="pimpCStock" list="pimpCols" value="' + E(r.columnas.stock || '') + '"></div>' +
            '<div style="flex:1;min-width:150px"><label>Columna de descripción (opcional)</label><input id="pimpCNombre" list="pimpCols" value="' + E(r.columnas.nombre || '') + '"></div></div>' +
          '<div style="margin:10px 0;padding:10px;border:1px solid var(--border);border-radius:10px"><label style="display:flex;gap:8px;align-items:flex-start;font-weight:700;color:var(--text)"><input type="checkbox" id="pimpSoloComparar" style="width:auto;margin-top:3px"' + (r.soloComparar ? ' checked' : '') + '> <span>Proveedor alternativo (vende lo mismo que el principal)<br><span class="muted" style="font-weight:400;font-size:12px">Para un proveedor que vende lo mismo que el principal con sus propios códigos (ej. Ventamat frente a Colomé). Su lista NO crea productos ni cambia sus códigos: guarda su código, su costo y su stock en cada producto emparejado para verlo en “Comparar proveedores”. Tu costo y tus precios cambian solo si activás “usar el costo más bajo” allá y este proveedor es el más barato. Si manda stock, se carga en su propio depósito. Los artículos suyos que no emparejes se ignoran.</span></span></label></div>' +
          '<div class="row" style="margin-top:8px">' +
            '<div style="flex:1;min-width:200px"><label>El código de la lista es…</label><select id="pimpMatch"><option value="codigoExterno"' + (r.matchPor === 'codigoExterno' ? ' selected' : '') + '>El código del proveedor (campo “Código externo” del producto)</option><option value="sku"' + (r.matchPor === 'sku' ? ' selected' : '') + '>Mi SKU</option></select></div>' +
            '<div style="width:170px"><label>La lista viene en…</label><select id="pimpMoneda" onchange="pimpAvisoMoneda()"><option value="ARS"' + (r.moneda === 'ARS' ? ' selected' : '') + '>Pesos</option><option value="USD"' + (r.moneda === 'USD' ? ' selected' : '') + '>Dólares</option></select></div></div>' +
          '<div id="pimpAvisoMon" class="muted" style="font-size:12px;margin-top:4px"></div>' +
          '<div class="row" style="margin-top:8px">' +
            '<div style="flex:1;min-width:200px"><label>Descuentos en cascada (%) separados por coma</label><input id="pimpDesc" placeholder="Ej: 10, 5, 3" value="' + E((r.descuentos || []).join(', ')) + '"></div>' +
            '<div style="width:150px"><label>Recargo / flete (%)</label><input id="pimpRecargo" type="number" step="0.01" value="' + (r.recargoPct || 0) + '"></div>' +
            '<div style="flex:1;min-width:200px;padding-bottom:8px"><label style="display:flex;gap:8px;align-items:center;font-weight:600"><input type="checkbox" id="pimpIva" style="width:auto"' + (r.ivaIncluido ? ' checked' : '') + '> Los precios de la lista ya incluyen IVA</label></div></div>' +
            (estado.portal ? '<div style="margin:6px 0 8px"><label style="display:flex;gap:8px;align-items:flex-start;font-weight:600"><input type="checkbox" id="pimpIgnorarMoneda" style="width:auto;margin-top:3px"' + (r.ignorarMonedaPortal ? ' checked' : '') + '> <span>Todo el portal está en la moneda de arriba (ignorar la moneda que informa cada producto)<br><span class="muted" style="font-weight:400;font-size:12px">Tildalo si el portal marca en otra moneda algún producto que en realidad está en la misma que el resto (ej. un deck en USD que figura en ARS).</span></span></label></div>' : '') +
          '<div class="muted" style="font-size:12px;margin:6px 0">El costo se calcula: precio de lista → descuentos uno tras otro → más el recargo → sin IVA (si la lista lo incluye). Es el costo que queda en el producto.</div>' +
          '<label style="margin-top:10px">Precios de venta: margen sobre ese costo, por lista de precios</label><div id="pimpMargenes"></div>' +
          '<button type="button" class="btn secondary" style="margin-top:6px" onclick="pimpSumarMargen()">Sumar otra lista de precios</button>' +
          '<div style="margin-top:14px;padding:10px;border:1px solid var(--border);border-radius:10px">' +
            '<label style="display:flex;gap:8px;align-items:center;font-weight:700;color:var(--text)"><input type="checkbox" id="pimpStockOn" style="width:auto"' + (r.stock.activo ? ' checked' : '') + ' onchange="pimpToggleStock()"> Este proveedor manda stock</label>' +
            '<div id="pimpStockBox" class="' + (r.stock.activo ? '' : 'hidden') + '" style="margin-top:8px">' +
              '<label>Depósito donde se carga su stock</label><select id="pimpDeposito">' + dep + '</select>' +
              '<div class="muted" style="font-size:12px;margin-top:4px">Poné el depósito virtual del proveedor (ej. Colomé). Tu depósito propio (Junín) queda bloqueado: una lista del proveedor no puede tocar tu mercadería.</div>' +
              '<label style="display:flex;gap:8px;align-items:center;margin-top:8px;font-weight:600"><input type="checkbox" id="pimpCero" style="width:auto"' + (r.stock.ceroSiNoViene ? ' checked' : '') + '> Si un producto de este proveedor ya no figura en la lista, dejar su stock en 0</label>' +
            '</div></div>' +
          '<div class="row" style="margin-top:12px"><div style="width:220px"><label>Marcar “revisar” si el costo varía más de (%)</label><input id="pimpAlerta" type="number" min="0" max="100" value="' + (r.alertaPct == null ? 40 : r.alertaPct) + '"></div></div>' +
          '<div class="err" id="pimpReglaErr"></div><div class="ok-msg" id="pimpReglaOk"></div>' +
          '<button type="button" class="btn" style="margin-top:10px" onclick="pimpGrabarRegla()">Grabar regla</button>' +
        '</div></details>' +
      htmlPortal() +
      '<div class="card" style="padding:12px"><div style="font-weight:700;margin-bottom:8px">2. Subir la lista que mandó el proveedor</div>' +
        '<div class="row"><div style="flex:1;min-width:240px"><input type="file" id="pimpArchivo" accept=".xlsx,.xls,.csv" onchange="pimpElegirArchivo()"></div>' +
        '<button type="button" class="btn" id="pimpBtnPrev" onclick="pimpRevisarArchivo()" disabled>Revisar cambios</button>' +
        (estado.portal ? '<button type="button" class="btn secondary" id="pimpBtnPortal" onclick="pimpRevisarPortal()" title="Entra al portal del proveedor y lee la lista actual">Actualizar desde el portal</button>' : '') + '</div>' +
        '<details class="card" style="padding:10px;margin-top:10px"><summary style="cursor:pointer;font-weight:700">Rehacer la base de este proveedor desde su lista</summary><div style="margin-top:8px"><p class="muted" style="margin:0 0 8px">Desactiva los productos actuales de este proveedor (no se borran: se conservan ventas, compras y stock históricos) y después los crea todos de nuevo desde su lista, con sus códigos actuales.</p><div id="pimpRehacer" class="muted">Cargando…</div></div></details>' +
        '<div style="margin-top:8px"><button type="button" data-iconizado="1" class="btn secondary" onclick="pimpEquivalencias()" title="Empareja por descripción la lista del proveedor con tus productos">🔍 Buscar equivalencias por descripción</button> <span class="muted" style="font-size:12px">' + (estado.regla && estado.regla.soloComparar ? 'Empareja tus productos con los artículos de este proveedor (nombre + medida)' : 'Usá esto una vez si el proveedor cambió sus códigos') + (estado.portal ? ' (lee el portal)' : ' (usa el archivo elegido)') + '.</span></div><div id="pimpEquiv" style="margin-top:10px"></div>' +
        (estado.portal ? '<div style="margin-top:8px"><button type="button" class="btn secondary" onclick="pimpMuestraPortal()" title="Muestra los campos reales que trae el portal (fotos, m² por caja, etc.)">Ver qué datos trae el portal</button> <input id="pimpMuestraSku" placeholder="o un SKU, ej: 25267" style="width:170px;display:inline-block"> <span class="muted" style="font-size:12px">Sirve para confirmar de dónde sale el dato de m² por caja y las fotos.</span></div><div id="pimpMuestraPortalBox" style="margin-top:10px"></div>' : '') +
        '<div class="err" id="pimpErr"></div><div id="pimpPreview" style="margin-top:10px"></div></div>' +
      '<details class="card" style="padding:12px"><summary style="cursor:pointer;font-weight:700">Fotos desde la página web del proveedor</summary><div style="margin-top:10px">' +
        '<p class="muted" style="margin:0 0 8px">Lee la página del proveedor (ej: misionesdeco.com), busca cada producto por su “Art.:” (el código de la lista) y guarda los links de sus fotos y sus datos técnicos (medidas, espesor, dónde se aplica) como descripción. Después, al crear productos en Tiendanube, las fotos y la descripción viajan solas. No descarga archivos: guarda solo los links.</p>' +
        '<div class="row"><div style="flex:1;min-width:240px"><label>Página del proveedor</label><input id="pfwUrl" value="https://www.misionesdeco.com/"></div><div><button type="button" class="btn" id="pfwBtn" onclick="pimpTraerFotosWeb()">Traer fotos</button> <button type="button" class="btn secondary" onclick="pimpTraerFotosWeb(true)">Ver resultado</button></div></div>' +
        '<div id="pfwEstado" class="muted" style="margin-top:8px"></div></div></details>' +
      '<div class="card" style="padding:12px"><div style="font-weight:700;margin-bottom:6px">Últimas actualizaciones</div><div id="pimpHist" class="muted">Cargando...</div></div>';
  }

  function htmlPortal() {
    if (!estado.conectores.length) return '';
    var p = estado.portal;
    var ops = estado.conectores.map(function (c) { return '<option value="' + c.tipo + '"' + (p && p.tipo === c.tipo ? ' selected' : '') + '>' + E(c.nombre) + '</option>'; }).join('');
    return '<details class="card" ' + (p ? '' : '') + ' style="padding:12px"><summary style="cursor:pointer;font-weight:700">Portal del proveedor (actualizar sin subir archivos)' + (p ? ' <span class="pill activo">Conectado</span>' : '') + '</summary>' +
      '<div style="margin-top:10px"><p class="muted" style="margin:0 0 8px">Guardá el usuario y la clave con los que entrás al catálogo online de este proveedor: el sistema entra solo, lee los precios y los pasa por la misma regla de arriba (descuentos, IVA, márgenes y stock). La clave se guarda cifrada y nunca se vuelve a mostrar.</p>' +
      '<div class="row"><div style="flex:1;min-width:200px"><label>Portal</label><select id="pptTipo" onchange="var c=estado.conectores.find(function(x){return x.tipo===this.value;}.bind(this));document.getElementById(\'pptUsuarioLbl\').textContent=(c&&c.usuarioEs)||\'Usuario (mail)\'">' + ops + '</select></div>' +
      '<div style="flex:1;min-width:200px"><label id="pptUsuarioLbl">' + E(((estado.conectores.find(function (c) { return p ? c.tipo === p.tipo : false; }) || estado.conectores[0] || {}).usuarioEs) || 'Usuario (mail)') + '</label><input id="pptUsuario" autocomplete="off" value="' + E(p ? p.usuario : '') + '"></div>' +
      '<div style="flex:1;min-width:200px"><label>Clave</label><input id="pptClave" type="password" autocomplete="new-password" placeholder="' + (p && p.tieneClave ? '•••••••• (guardada — escribí una nueva para cambiarla)' : '') + '"></div></div>' +
      '<details style="margin-top:8px"><summary class="muted" style="cursor:pointer">Si el portal pide código de verificación en dos pasos</summary>' +
        '<div style="margin-top:6px"><label>Secreto del autenticador (la clave de texto que muestra al configurar la app)</label><input id="pptDosPasos" type="password" autocomplete="off" placeholder="' + (p && p.tieneDosPasos ? '•••• (guardado)' : 'Opcional') + '">' +
        '<div class="muted" style="font-size:12px;margin-top:4px">Con esto el sistema genera el código solo. Si preferís no guardarlo, pedile al proveedor un usuario para el sistema sin dos pasos.</div></div></details>' +
      (p && p.tipo === 'vigorita' ? '<details style="margin-top:10px"><summary class="muted" style="cursor:pointer">Si el portal bloquea al sistema (error 403): cargar la lista a mano</summary>' +
        '<div style="margin-top:6px;font-size:13px"><ol style="margin:0 0 8px 18px;padding:0"><li>Entrá a <b>vigorita.com.ar</b> en tu navegador e iniciá sesión con tu usuario.</li><li>En esa misma pestaña abrí la consola (Mac: Cmd+Opción+J, Windows: Ctrl+Mayús+J), pegá el código de abajo y apretá Enter. Se descarga el archivo <b>vigorita-productos.json</b>.</li><li>Subí ese archivo acá y después tocá <b>Actualizar desde el portal</b>.</li></ol>' +
        '<textarea id="pptCodigoManual" readonly rows="3" style="width:100%;font-size:11px;font-family:monospace">' + E(CODIGO_VIGORITA) + '</textarea>' +
        '<div class="row" style="margin-top:6px;gap:8px"><button type="button" class="btn secondary small" onclick="pimpCopiarCodigo()">Copiar código</button><input type="file" id="pptArchivoManual" accept=".json,application/json" onchange="pimpSubirCargaManual()"></div>' +
        '<div class="err" id="pptManualErr"></div><div class="ok-msg" id="pptManualOk"></div></div></details>' : '') +
      (p && (estado.conectores.find(function (c) { return c.tipo === p.tipo; }) || {}).conFamilias ? '<div style="margin-top:10px;padding:10px;border:1px solid var(--border);border-radius:10px"><div style="font-weight:700">Familias a leer (' + (p.familias || []).length + ' elegidas)</div>' +
        '<div class="muted" style="font-size:12px;margin:2px 0 6px">Este portal se lee por familia y tiene muchas que no vendés: tildá solo las que te interesan (ej. pisos, revestimientos, pegamentos, pastinas). Cada familia tarda unos segundos.</div>' +
        '<div id="pptFamilias">' + ((p.familias || []).length ? '<div style="font-size:12px">' + p.familias.map(E).join(' · ') + '</div>' : '') + '</div>' +
        '<button type="button" class="btn secondary small" style="margin-top:6px" onclick="pimpTraerFamilias()">Elegir familias del portal</button></div>' : '') +
      '<div class="err" id="pptErr"></div><div class="ok-msg" id="pptOk"></div>' +
      '<div class="row" style="margin-top:8px;gap:8px"><button type="button" class="btn" onclick="pimpGuardarPortal()">Guardar conexión</button>' + (p ? '<button type="button" class="btn secondary" onclick="pimpQuitarPortal()">Quitar</button>' : '') + '</div></div></details>';
  }
  // Diagnóstico: muestra lo que el portal informa de un código (precios, moneda, unidad, descuentos) para ver por qué un precio sale distinto al publicado.
  window.pimpVerDatosPortal = async function (codigo) {
    try {
      var d = await pedir('/' + estado.id + '/portal/muestra?sku=' + encodeURIComponent(codigo));
      var p = (Array.isArray(d) ? d : [])[0];
      if (!p) { alert('El portal no devolvió datos para el código ' + codigo + '.'); return; }
      var v = p.valores || {};
      var claves = Object.keys(v).filter(function (k) { return /prec|moned|cost|lista|iva|desc|dto|um$|unidad|base|sku|nombre|oferta|promo|tabla/i.test(k); });
      alert('Datos del portal para ' + codigo + ':\n\n' + claves.map(function (k) { return k + ': ' + v[k]; }).join('\n'));
    } catch (e) { alert('No se pudieron leer los datos del portal: ' + e.message); }
  };
  var CODIGO_VIGORITA = "(async()=>{let t=[];for(let p=1;p<=200;p++){const r=await fetch('/wp-json/wc/store/v1/products?per_page=100&page='+p,{credentials:'include'});if(!r.ok)break;const j=await r.json();if(!Array.isArray(j)||!j.length)break;t.push(...j);if(j.length<100)break}const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(t)],{type:'application/json'}));a.download='vigorita-productos.json';a.click();console.log(t.length+' productos')})()";
  window.pimpCopiarCodigo = function () {
    var t = document.getElementById('pptCodigoManual'); if (!t) return;
    t.select(); try { document.execCommand('copy'); } catch (e) {}
    if (navigator.clipboard) navigator.clipboard.writeText(t.value).catch(function () {});
    document.getElementById('pptManualOk').textContent = 'Código copiado.';
  };
  window.pimpSubirCargaManual = async function () {
    var inp = document.getElementById('pptArchivoManual'), er = document.getElementById('pptManualErr'), ok = document.getElementById('pptManualOk');
    er.textContent = ''; ok.textContent = '';
    if (!inp || !inp.files || !inp.files[0]) return;
    try {
      var texto = await new Promise(function (res, rej) { var r = new FileReader(); r.onload = function () { res(String(r.result)); }; r.onerror = function () { rej(new Error('No se pudo leer el archivo.')); }; r.readAsText(inp.files[0]); });
      var productos; try { productos = JSON.parse(texto); } catch (e) { throw new Error('El archivo no es válido: bajalo de nuevo con el código.'); }
      ok.textContent = 'Subiendo…';
      var d = await pedir('/' + estado.id + '/portal/carga-manual', { method: 'POST', body: JSON.stringify({ productos: productos }) });
      ok.textContent = 'Listo: ' + d.productos + ' productos cargados. Ahora tocá "Actualizar desde el portal" (vale por ' + d.horas + ' horas).';
    } catch (e) { ok.textContent = ''; er.textContent = e.message; }
    inp.value = '';
  };

  window.pimpTraerFamilias = async function () {
    var box = document.getElementById('pptFamilias'), err = document.getElementById('pptErr'); err.textContent = '';
    box.innerHTML = '<span class="muted">Entrando al portal…</span>';
    try {
      var d = await pedir('/' + estado.id + '/portal/familias');
      var sel = (d.elegidas || []).map(function (x) { return String(x).toUpperCase(); });
      box.innerHTML = '<div style="columns:3 200px;font-size:12px;max-height:300px;overflow:auto">' + d.familias.map(function (f) { return '<label style="display:flex;gap:6px;align-items:center;font-weight:500;margin:0 0 3px"><input type="checkbox" class="ppt-fam" style="width:auto" value="' + E(f) + '"' + (sel.indexOf(String(f).toUpperCase()) >= 0 ? ' checked' : '') + '> ' + E(f) + '</label>'; }).join('') + '</div><div class="muted" style="font-size:12px;margin-top:4px">Tildá y apretá “Guardar conexión” (no hace falta volver a escribir la clave).</div>';
    } catch (e) { box.innerHTML = ''; err.textContent = e.message; }
  };
  window.pimpGuardarPortal = async function () {
    var err = document.getElementById('pptErr'), ok = document.getElementById('pptOk'); err.textContent = ''; ok.textContent = '';
    try {
      var cuerpoP = { tipo: document.getElementById('pptTipo').value, usuario: document.getElementById('pptUsuario').value, clave: document.getElementById('pptClave').value, secretoDosPasos: document.getElementById('pptDosPasos').value };
      var chks = document.querySelectorAll('.ppt-fam');
      if (chks.length) cuerpoP.familias = Array.prototype.filter.call(chks, function (c) { return c.checked; }).map(function (c) { return c.value; });
      await pedir('/' + estado.id + '/portal', { method: 'PUT', body: JSON.stringify(cuerpoP) });
      ok.textContent = 'Conexión guardada.';
      await window.cargarImportarListaTab(estado.id);
    } catch (e) { err.textContent = e.message; }
  };
  window.pimpQuitarPortal = async function () {
    if (!confirm('¿Quitar el usuario y la clave guardados de este portal?')) return;
    try { await pedir('/' + estado.id + '/portal', { method: 'DELETE' }); await window.cargarImportarListaTab(estado.id); } catch (e) { document.getElementById('pptErr').textContent = e.message; }
  };

  function pintarMargenes() {
    var cont = document.getElementById('pimpMargenes'); if (!cont) return;
    var ms = estado.regla.margenes || [];
    if (!ms.length) { cont.innerHTML = '<p class="muted" style="margin:4px 0">Todavía no elegiste ninguna lista. Sumá al menos “Consumidor Final”.</p>'; pimpAvisoMoneda(); return; }
    cont.innerHTML = ms.map(function (m, i) {
      var ops = estado.listas.filter(function (l) { return l.formula !== 'cf_x_bulto'; }).map(function (l) { return '<option value="' + l._id + '"' + (String(m.listaId) === String(l._id) ? ' selected' : '') + '>' + E(l.nombre) + '</option>'; }).join('');
      return '<div class="row pimp-m" style="margin-bottom:6px" data-i="' + i + '">' +
        '<div style="flex:1;min-width:160px"><select class="pm-lista">' + ops + '</select></div>' +
        '<div style="width:120px"><input class="pm-margen" type="number" step="0.01" placeholder="Margen %" value="' + (m.margenPct == null ? '' : m.margenPct) + '"></div>' +
        '<div style="width:150px"><select class="pm-red"><option value="0">Sin redondeo</option>' + [1, 5, 10, 50, 100].map(function (x) { return '<option value="' + x + '"' + (Number(m.redondeo) === x ? ' selected' : '') + '>Redondear a $' + x + '</option>'; }).join('') + '</select></div>' +
        '<label style="display:flex;gap:6px;align-items:center;margin:0 0 8px;font-weight:600"><input class="pm-iva" type="checkbox" style="width:auto"' + (m.incluyeIva ? ' checked' : '') + '> Sumar IVA al precio</label>' +
        '<button type="button" class="btn secondary" onclick="pimpQuitarMargen(' + i + ')">Quitar</button></div>';
    }).join('');
    pimpAvisoMoneda();
  }
  function leerMargenes() {
    return Array.prototype.map.call(document.querySelectorAll('.pimp-m'), function (row) {
      return { listaId: row.querySelector('.pm-lista').value, margenPct: row.querySelector('.pm-margen').value, redondeo: row.querySelector('.pm-red').value, incluyeIva: row.querySelector('.pm-iva').checked };
    });
  }
  window.pimpSumarMargen = function () {
    estado.regla.margenes = leerMargenes();
    var usadas = estado.regla.margenes.map(function (m) { return String(m.listaId); });
    var libre = estado.listas.find(function (l) { return l.formula !== 'cf_x_bulto' && usadas.indexOf(String(l._id)) < 0; });
    if (!libre) return;
    estado.regla.margenes.push({ listaId: libre._id, margenPct: '', redondeo: 0, incluyeIva: libre.incluyeIva === true });
    pintarMargenes();
  };
  window.pimpQuitarMargen = function (i) { estado.regla.margenes = leerMargenes(); estado.regla.margenes.splice(i, 1); pintarMargenes(); };
  window.pimpToggleStock = function () { document.getElementById('pimpStockBox').classList.toggle('hidden', !document.getElementById('pimpStockOn').checked); };
  window.pimpAvisoMoneda = function () {
    var el = document.getElementById('pimpAvisoMon'); if (!el) return;
    var usd = document.getElementById('pimpMoneda').value === 'USD';
    el.textContent = usd ? (estado.cotizacion ? 'El costo queda en dólares en el producto; los precios en pesos se calculan con el dólar de hoy ($ ' + num(estado.cotizacion, 2) + '). Si el dólar cambia, hay que volver a subir la lista para recalcular los precios.' : 'Atención: no hay cotización del dólar cargada (Productos → Listas de precio). Cargala antes de importar.') : '';
  };

  window.pimpTraerFotosWeb = async function (soloResumen) {
    var est = document.getElementById('pfwEstado'), btn = document.getElementById('pfwBtn'), url = document.getElementById('pfwUrl').value;
    btn.disabled = true; est.innerHTML = soloResumen === true ? 'Calculando…' : 'Buscando los productos en la página… (puede tardar un minuto)';
    try {
      var urls = [], ok = 0, sinCod = 0, sinFoto = 0;
      if (soloResumen !== true) {
      var d = await pedir('/' + estado.id + '/fotos-web/descubrir', { method: 'POST', body: JSON.stringify({ url: url }) });
      urls = d.productos; if (!urls.length) { est.innerHTML = '<span class="err">No encontré productos en esa página (revisé ' + d.paginasRevisadas + ' páginas).</span>'; btn.disabled = false; return; }
      }
      for (var i = 0; i < urls.length; i += 12) {
        est.innerHTML = 'Leyendo productos… ' + Math.min(i, urls.length) + ' de ' + urls.length + '. No cierres esta pantalla.';
        var r = await pedir('/' + estado.id + '/fotos-web/leer', { method: 'POST', body: JSON.stringify({ url: url, urls: urls.slice(i, i + 12) }) });
        ok += r.guardadas; sinCod += r.sinCodigo; sinFoto += r.sinFoto;
      }
      var s = await pedir('/' + estado.id + '/fotos-web/resumen');
      est.innerHTML = '<span class="ok-msg">' + (soloResumen === true ? 'Hay ' + s.guardadas : 'Listo: ' + ok) + ' productos de la página con fotos guardadas</span>' + (sinCod || sinFoto ? ' <span class="muted">(' + sinCod + ' sin código, ' + sinFoto + ' sin foto)</span>' : '') + '<br>De los ' + s.productos + ' productos de este proveedor en el sistema, <b>' + s.productosConFoto + '</b> tienen foto y <b>' + s.productosSinFoto + '</b> no (su código no está en la página).' + (s.conDescripcion != null ? '<br>' + s.conDescripcion + ' productos de la página tienen descripción/datos técnicos.' + (s.ejemploDescripcion ? '<details style="margin-top:6px"><summary class="muted" style="cursor:pointer">Ver un ejemplo de descripción</summary><div style="font-size:12px;white-space:pre-line">' + E(s.ejemploDescripcion) + '</div></details>' : '') : '') + (s.sinFotoMuestra && s.sinFotoMuestra.length ? '<details style="margin-top:8px"><summary class="muted" style="cursor:pointer">Ver productos nuestros sin foto (primeros ' + s.sinFotoMuestra.length + ')</summary><div style="font-size:12px">' + s.sinFotoMuestra.map(function (x) { return E(x.codigo) + ' — ' + E(x.nombre); }).join('<br>') + '</div></details>' : '') + (s.webSinProducto && s.webSinProducto.length ? '<details style="margin-top:6px"><summary class="muted" style="cursor:pointer">Ver códigos de la web que no están en nuestros productos (primeros ' + s.webSinProducto.length + ')</summary><div style="font-size:12px">' + s.webSinProducto.map(function (x) { return E(x.codigo) + ' — ' + E(x.nombre); }).join('<br>') + '</div></details>' : '');
    } catch (e) { est.innerHTML = '<span class="err">' + E(e.message) + '</span>'; }
    btn.disabled = false;
  };

  window.pimpDetectar = async function () {
    var f = document.getElementById('pimpEjemplo').files[0]; if (!f) return;
    var err = document.getElementById('pimpReglaErr'); err.textContent = '';
    try {
      var b64 = await leerArchivo(f);
      var fila = parseInt(document.getElementById('pimpFila').value, 10);
      var d = await pedir('/' + estado.id + '/encabezados', { method: 'POST', body: JSON.stringify({ archivoBase64: b64, todasLasHojas: document.getElementById('pimpTodas').checked, hoja: document.getElementById('pimpHoja').value, filaEncabezado: document.getElementById('pimpFila').value && document.getElementById('pimpFila').dataset.manual ? fila : undefined }) });
      estado.headers = d.encabezados;
      document.getElementById('pimpFila').value = d.filaEncabezado;
      document.getElementById('pimpCols').innerHTML = d.encabezados.map(function (h) { return '<option value="' + E(h) + '">'; }).join('');
      var ponerSi = function (id, v) { var el = document.getElementById(id); if (!el.value && v) el.value = v; };
      ponerSi('pimpCCodigo', d.sugeridas.codigo); ponerSi('pimpCPrecio', d.sugeridas.precio); ponerSi('pimpCStock', d.sugeridas.stock); ponerSi('pimpCNombre', d.sugeridas.nombre);
      document.getElementById('pimpMuestra').innerHTML = 'Columnas encontradas (fila ' + d.filaEncabezado + '): <b>' + d.encabezados.map(E).join(' · ') + '</b>' + (d.hojas.length > 1 ? '<br>El archivo tiene ' + d.hojas.length + ' hojas: ' + d.hojas.map(E).join(', ') + '.' : '') +
        '<br>Primeras filas: ' + d.muestra.map(function (f2) { return E(f2.slice(0, 5).join(' | ')); }).join('  //  ');
    } catch (e) { err.textContent = e.message; }
  };
  document.addEventListener('input', function (ev) { if (ev.target && ev.target.id === 'pimpFila') ev.target.dataset.manual = '1'; });

  window.pimpGrabarRegla = async function () {
    var err = document.getElementById('pimpReglaErr'), ok = document.getElementById('pimpReglaOk');
    err.textContent = ''; ok.textContent = '';
    var body = {
      matchPor: document.getElementById('pimpMatch').value,
      columnas: { codigo: document.getElementById('pimpCCodigo').value, precio: document.getElementById('pimpCPrecio').value, stock: document.getElementById('pimpCStock').value, nombre: document.getElementById('pimpCNombre').value },
      todasLasHojas: document.getElementById('pimpTodas').checked,
      hoja: document.getElementById('pimpHoja').value, filaEncabezado: document.getElementById('pimpFila').value,
      moneda: document.getElementById('pimpMoneda').value,
      descuentos: document.getElementById('pimpDesc').value.split(/[,;\s]+/).filter(Boolean).map(function (x) { return x.replace(',', '.'); }),
      recargoPct: document.getElementById('pimpRecargo').value, ivaIncluido: document.getElementById('pimpIva').checked, ignorarMonedaPortal: !!(document.getElementById('pimpIgnorarMoneda') && document.getElementById('pimpIgnorarMoneda').checked),
      margenes: leerMargenes(),
      stock: { activo: document.getElementById('pimpStockOn').checked, depositoId: document.getElementById('pimpDeposito') ? document.getElementById('pimpDeposito').value : '', ceroSiNoViene: document.getElementById('pimpCero') ? document.getElementById('pimpCero').checked : false },
      alertaPct: document.getElementById('pimpAlerta').value,
      soloComparar: !!(document.getElementById('pimpSoloComparar') && document.getElementById('pimpSoloComparar').checked)
    };
    if ((!body.columnas.codigo || !body.columnas.precio) && !estado.portal && !body.todasLasHojas) { err.textContent = 'Indicá la columna del código y la del precio.'; return; }
    try { await pedir('/' + estado.id + '/regla', { method: 'PUT', body: JSON.stringify(body) }); ok.textContent = 'Regla grabada.'; estado.regla = body; }
    catch (e) { err.textContent = e.message; }
  };

  window.pimpElegirArchivo = async function () {
    var f = document.getElementById('pimpArchivo').files[0];
    document.getElementById('pimpPreview').innerHTML = ''; document.getElementById('pimpErr').textContent = '';
    estado.modoPortal = false;
    if (!f) { estado.archivo = null; document.getElementById('pimpBtnPrev').disabled = true; return; }
    try { estado.archivo = await leerArchivo(f); estado.nombreArchivo = f.name; document.getElementById('pimpBtnPrev').disabled = false; }
    catch (e) { document.getElementById('pimpErr').textContent = e.message; }
  };

  window.pimpRevisarArchivo = function () { estado.modoPortal = false; return window.pimpRevisar(); };
  window.pimpRevisarPortal = function () { estado.modoPortal = true; return window.pimpRevisar(); };
  window.pimpRevisar = async function () {
    var err = document.getElementById('pimpErr'), box = document.getElementById('pimpPreview'), btn = document.getElementById('pimpBtnPrev');
    err.textContent = ''; box.innerHTML = '<span class="muted">' + (estado.modoPortal ? 'Entrando al portal y leyendo la lista… (puede tardar un minuto)' : 'Calculando…') + '</span>'; btn.disabled = true;
    var btnP = document.getElementById('pimpBtnPortal'); if (btnP) btnP.disabled = true;
    try {
      var d = await pedir('/' + estado.id + '/preview', { method: 'POST', body: JSON.stringify(estado.modoPortal ? { desdePortal: true } : { archivoBase64: estado.archivo }) });
      var s = d.resumen;
      var tarjeta = function (n, t, c) { return '<div style="flex:1;min-width:120px;border:1px solid var(--border);border-radius:10px;padding:8px 10px"><div style="font-size:20px;font-weight:800;' + (c ? 'color:' + c : '') + '">' + n + '</div><div class="muted" style="font-size:12px">' + t + '</div></div>'; };
      var cols = d.muestra.length && d.muestra[0].precios ? d.muestra[0].precios : [];
      var filas = d.muestra.map(function (m) {
        var precios = (m.precios || []).map(function (p) { return '<div style="font-size:12px"><span class="muted">' + E(p.lista) + ':</span> ' + (p.anterior == null ? '—' : num(p.anterior)) + ' → <b>' + num(p.nuevo) + '</b></div>'; }).join('');
        var st = m.stock ? (m.stock.cambia ? m.stock.anterior + ' → <b>' + m.stock.nuevo + '</b>' : '<span class="muted">' + m.stock.nuevo + '</span>') : '';
        var vp = m.vsPrincipalPct == null ? '' : '<div style="font-size:11px;font-weight:700;color:' + (m.vsPrincipalPct < 0 ? 'var(--ok, #1a7f4b)' : 'var(--danger)') + '">' + (m.vsPrincipalPct > 0 ? '+' : '') + num(m.vsPrincipalPct, 1) + '% vs principal</div>';
        var v = m.variacionPct == null ? '' : '<span style="color:' + (m.variacionPct > 0 ? 'var(--danger)' : 'var(--ok, #1a7f4b)') + ';font-weight:700">' + (m.variacionPct > 0 ? '+' : '') + num(m.variacionPct, 1) + '%</span>';
        return '<tr' + (m.alerta ? ' style="background:rgba(214,69,65,.08)"' : '') + '><td>' + E(m.sku) + '</td><td>' + E(m.nombre) + (m.alerta ? ' <b style="color:var(--danger)">revisar</b>' : '') + (m.bultoNuevo ? ' <span class="muted" style="font-size:12px">· ' + num(m.bultoNuevo, 3) + ' m² por caja</span>' : '' + (m.piezasM2 ? ' <span class="muted" style="font-size:12px">· ' + m.piezasM2 + ' piezas por m² → precio por m² (lista × ' + m.piezasM2 + ')</span>' : '') + (m.bultoQuitar ? ' <span class="muted" style="font-size:12px">· se vende por unidad (quita ' + num(m.bultoQuitar, 3) + ' por bulto)</span>' : '')) + '</td><td style="text-align:right">' + mon(m.costoAnterior, m.monedaAnterior) + ' → <b>' + mon(m.costoNuevo, m.moneda) + '</b> ' + v + vp + (m.costoDe ? '<div style="font-size:11px" class="muted">costo de ' + E(m.costoDe) + ' (más barato)</div>' : '') + (s.soloComparar && m.producto && m.producto.cambia ? '<div style="font-size:11px;font-weight:700">tu costo pasa a ' + mon(m.producto.costo, m.producto.moneda) + '</div>' : '') + '</td><td>' + precios + '</td><td style="text-align:right">' + st + '</td></tr>';
      }).join('');
      estado.nuevos = d.sinMatch;
      var sinMatch = d.sinMatch.length && !s.soloComparar ? '<div style="margin-top:14px"><div style="font-weight:700">' + s.sinMatch + ' productos de la lista no están en tu sistema</div>' +
        '<div class="muted" style="font-size:12px;margin:2px 0 6px">Marcá los que querés agregar. Se crean con este proveedor, el costo y los precios de la regla' + (s.deposito ? ' y el stock en ' + E(s.deposito) : '') + '. El rubro, la marca y el resto los completás después en la ficha.</div>' +
        '<label style="display:flex;gap:6px;align-items:center;font-weight:600;margin-bottom:4px"><input type="checkbox" style="width:auto" onchange="pimpMarcarNuevos(this.checked)"> Marcar todos los que tienen precio</label>' +
        '<div style="overflow:auto;max-height:340px"><table><thead><tr><th></th><th>Código de la lista</th><th>Nombre</th><th>SKU a usar</th><th style="text-align:right">Costo</th><th>Precios</th><th style="text-align:right">Stock</th></tr></thead><tbody>' +
        d.sinMatch.map(function (n, i) {
          var ok = n.costoNuevo != null;
          return '<tr><td><input type="checkbox" class="pn-chk" data-i="' + i + '" style="width:auto"' + (ok ? '' : ' disabled') + '></td><td>' + E(n.codigo) + '</td>' +
            '<td><input class="pn-nombre" data-i="' + i + '" value="' + E(n.nombre || n.codigo) + '" style="min-width:180px"></td>' +
            '<td><input class="pn-sku" data-i="' + i + '" value="' + E(n.codigo) + '" style="width:120px">' + (n.skuOcupado ? '<div style="font-size:11px;color:var(--danger)">Ese SKU ya existe: cambialo</div>' : '') + '</td>' +
            '<td style="text-align:right">' + (ok ? mon(n.costoNuevo, n.moneda) : '<span class="muted">sin precio</span>') + (n.precioOriginal ? '<div class="muted" style="font-size:11px">el portal dice ' + num(n.precioOriginal) + ' ' + E(n.monedaOriginal) + ' (convertido)</div>' : '') + (estado.modoPortal ? '<div><a href="#" style="font-size:11px" onclick="pimpVerDatosPortal(\'' + E(n.codigo) + '\');return false">ver datos del portal</a></div>' : '') + '</td>' +
            '<td>' + (n.precios || []).map(function (p) { return '<div style="font-size:12px"><span class="muted">' + E(p.lista) + ':</span> <b>' + num(p.nuevo) + '</b></div>'; }).join('') + '</td>' +
            '<td style="text-align:right">' + (n.stock != null ? n.stock : '') + '</td></tr>';
        }).join('') + '</tbody></table></div>' + (s.sinMatch > 500 ? '<div class="muted" style="font-size:12px">Se muestran los primeros 500.</div>' : '') + '</div>' : '';
      var dup = d.duplicados.length ? '<details style="margin-top:6px"><summary class="muted" style="cursor:pointer">' + s.duplicados + ' códigos ambiguos o repetidos (no se tocan)</summary><div style="font-size:12px;margin-top:4px">' + d.duplicados.map(function (x) { return E(x.codigo) + ': ' + x.productos.map(E).join('; '); }).join('<br>') + '</div></details>' : '';
      var cero = d.aCero.length ? '<details style="margin-top:6px"><summary class="muted" style="cursor:pointer">' + s.stockACero + ' productos del proveedor ya no figuran: su stock pasa a 0</summary><div style="font-size:12px;margin-top:4px;max-height:140px;overflow:auto">' + d.aCero.map(function (x) { return E(x.sku) + ' – ' + E(x.nombre) + ' (' + x.anterior + ' → 0)'; }).join('<br>') + '</div></details>' : '';
      var rubrosHtml = '';
      if ((s.categoriasProveedor || []).length) {
        var ro = await pedir('/' + estado.id + '/rubros-opciones').catch(function () { return { opciones: [] }; });
        estado.rubrosCat = s.categoriasProveedor;
        var opsR = ro.opciones.map(function (o) { return '<option value="' + E(o.rubro + '|' + o.subrubro) + '">' + E(o.rubro + (o.subrubro ? ' › ' + o.subrubro : '')) + '</option>'; }).join('');
        var sinR = s.categoriasProveedor.filter(function (c) { return !c.rubro; }).length;
        rubrosHtml = '<div style="margin-top:14px"><div style="font-weight:700">Rubros según el proveedor' + (sinR ? ' · <span style="color:var(--danger)">' + sinR + ' sin rubro</span>' : ' · todos asignados') + '</div>' +
          '<div class="muted" style="font-size:12px;margin:2px 0 6px">Elegí una vez a qué rubro del sistema corresponde cada categoría del proveedor. Se guarda para este proveedor y se aplica a todos sus productos nuevos y a los que no tienen rubro.</div>' +
          '<div style="overflow:auto;max-height:300px"><table><thead><tr><th>Categoría del proveedor</th><th style="text-align:right">Productos</th><th>Rubro en el sistema</th></tr></thead><tbody>' +
          s.categoriasProveedor.map(function (c, i) { var sel = (c.rubro || '') + '|' + (c.subrubro || ''); return '<tr><td>' + E(c.texto) + '</td><td style="text-align:right">' + c.cant + '</td><td><select class="rc-sel" data-i="' + i + '"><option value="">— sin rubro —</option>' + opsR.replace('value="' + E(sel) + '"', 'value="' + E(sel) + '" selected') + '</select></td></tr>'; }).join('') +
          '</tbody></table></div><div style="margin-top:8px"><button type="button" class="btn secondary" onclick="pimpGuardarRubros()">Guardar rubros y revisar de nuevo</button> <span id="pimpRubrosMsg"></span></div></div>';
      }
      var hayAlgo = (s.soloComparar && s.codigosNuevos) || s.bultosCambian || s.costosCambian || s.preciosCambian || s.stockCambia || d.sinMatch.some(function (n) { return n.costoNuevo != null; });
      if (s.soloComparar) estado.nuevos = [];
      box.innerHTML = (s.soloComparar ? '<div class="muted" style="margin-bottom:6px">Proveedor alternativo: se guarda su código y su costo en cada producto' + (s.deposito ? ' y su stock en ' + E(s.deposito) : '') + '. ' + (s.costoMasBajo ? '' : 'No cambian tus costos ni precios. ') + (s.masBaratos ? '<b>En ' + s.masBaratos + ' productos es más barato que el principal.</b> ' : '') + (s.costoMasBajo ? 'Está activado “usar el costo más bajo”: en <b>' + (s.productosCambianCosto || 0) + '</b> productos tu costo y tus precios pasan al de este proveedor. ' : '') + 'Los ' + s.sinMatch + ' artículos sin emparejar se ignoran (emparejalos con “Buscar equivalencias”).</div>' : '') + '<div class="row" style="gap:8px">' + tarjeta(s.vinculados, 'productos encontrados de ' + s.filasArchivo + ' filas') + tarjeta(s.costosCambian, 'costos cambian') + tarjeta(s.preciosCambian, 'precios cambian') + (s.bultosCambian ? tarjeta(s.bultosCambian, 'm² por caja se completan') : '') +
        (s.deposito ? tarjeta(s.stockCambia, 'stock cambia en ' + E(s.deposito)) : '') + (s.alertas ? tarjeta(s.alertas, 'para revisar (variación grande)', 'var(--danger)') : '') + '</div>' +
        (s.moneda === 'USD' ? '<div class="muted" style="font-size:12px;margin-top:6px">Lista en dólares, dólar usado: $ ' + num(s.cotizacionDolar, 2) + '</div>' : '') +
        (filas ? '<div style="overflow:auto;max-height:420px;margin-top:10px"><table><thead><tr><th>SKU</th><th>Producto</th><th style="text-align:right">Costo</th><th>Precios</th><th style="text-align:right">Stock</th></tr></thead><tbody>' + filas + '</tbody></table></div>' + (d.hayMas ? '<div class="muted" style="font-size:12px">Se muestran los 300 con más cambio; el resto también se actualiza.</div>' : '') : '<p class="muted">No hay ningún cambio para aplicar.</p>') +
        rubrosHtml + sinMatch + dup + cero +
        (hayAlgo ? '<div style="margin-top:12px;display:flex;gap:12px;align-items:center;flex-wrap:wrap"><button type="button" class="btn" id="pimpBtnAplicar" onclick="pimpAplicar()">Hacer la actualización</button>' + (s.alertas ? '<label style="display:flex;gap:6px;align-items:center;margin:0;font-weight:600"><input type="checkbox" id="pimpOmitir" style="width:auto"> No tocar los ' + s.alertas + ' marcados “revisar”</label>' : '') + '</div>' : '');
    } catch (e) { box.innerHTML = ''; err.textContent = e.message; }
    btn.disabled = !estado.archivo && !estado.modoPortal ? true : false; var btnP2 = document.getElementById('pimpBtnPortal'); if (btnP2) btnP2.disabled = false;
  };

  window.pimpMuestraPortal = async function () {
    var box = document.getElementById('pimpMuestraPortalBox'); box.innerHTML = '<span class="muted">Entrando al portal…</span>';
    try {
      var skuM = (document.getElementById('pimpMuestraSku') || {}).value || ''; var d = await pedir('/' + estado.id + '/portal/muestra' + (skuM.trim() ? '?sku=' + encodeURIComponent(skuM.trim()) : ''));
      var esc = function (x) { return String(x == null ? '' : x).replace(/[&<>]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]; }); };
      var arr = Array.isArray(d) ? d : (d.muestra || d.productos || [d]);
      if (!arr.length) { box.innerHTML = '<span class="err">' + (skuM.trim() ? 'El SKU ' + esc(skuM.trim()) + ' NO está en el catálogo que baja el sistema desde Maxipiso (/api/catalogo/todos), aunque exista en su página.' : 'El portal no devolvió productos.') + '</span>'; return; }
      box.innerHTML = arr.slice(0, 3).map(function (x) { return '<div class="card" style="padding:10px;margin-bottom:8px"><b>' + esc(x.sku) + ' — ' + esc(x.nombre) + '</b><div class="muted" style="margin:4px 0">m² por caja detectado: <b>' + (x.m2PorCaja ? esc(x.m2PorCaja.valor) + ' (campo ' + esc(x.m2PorCaja.campo) + ')' : 'ninguno') + '</b> · fotos detectadas: <b>' + ((x.imagenes || []).length) + '</b></div><pre style="white-space:pre-wrap;font-size:11px;margin:0;max-height:260px;overflow:auto">' + esc(JSON.stringify(x.valores || x.campos, null, 1)) + '</pre></div>'; }).join('');
    } catch (e) { box.innerHTML = '<span class="err">' + esc2(e.message) + '</span>'; }
    function esc2(t) { return String(t).replace(/[&<>]/g, ''); }
  };
  window.pimpEquivalencias = async function () {
    var err = document.getElementById('pimpErr'), box = document.getElementById('pimpEquiv');
    err.textContent = '';
    if (!estado.portal && !estado.archivo) { err.textContent = 'Elegí primero el archivo de la lista (o conectá el portal).'; return; }
    box.innerHTML = '<span class="muted">Leyendo la lista y comparando nombres…</span>';
    try {
      var cuerpo = estado.portal ? { desdePortal: true } : { archivoBase64: estado.archivo };
      var selBase = document.getElementById('pimpEqBase');
      if (selBase && selBase.value) cuerpo.proveedorBaseId = selBase.value;
      var d = await pedir('/' + estado.id + '/equivalencias', { method: 'POST', body: JSON.stringify(cuerpo) });
      estado.equiv = d.propuestas;
      if (d.soloComparar) { pintarEquivSoloComparar(box, d, selBase ? selBase.value : ''); return; }
      if (d.matchPor === 'sku') { box.innerHTML = '<p class="err">Para guardar equivalencias, en la regla poné “Vincular por: Código del proveedor”.</p>'; return; }
      if (!d.propuestas.length) { box.innerHTML = '<p class="ok-msg">Todas las filas de la lista ya están vinculadas con un producto. No hay nada que emparejar.</p>'; return; }
      box.innerHTML = '<div style="font-weight:700">' + d.sinVincular + ' filas de la lista sin producto vinculado</div>' +
        '<div class="muted" style="font-size:12px;margin:2px 0 6px">Para cada una, elegí el producto tuyo que corresponde (las de parecido alto vienen tildadas). Al confirmar, el código del proveedor se guarda en la ficha y de ahí en más se actualiza solo. ' + (d.soloDelProveedor ? 'Se comparan solo productos de este proveedor.' : 'Ningún producto está asignado a este proveedor: se comparan todos.') + ' Las que no empareje quedan como “no están en tu sistema” al revisar cambios.</div>' +
        '<div style="overflow:auto;max-height:420px"><table><thead><tr><th></th><th>En la lista del proveedor</th><th>Producto tuyo</th></tr></thead><tbody>' +
        d.propuestas.map(function (p, i) {
          var ops = '<option value="">— ninguno —</option>' + p.candidatos.map(function (c, j) { return '<option value="' + c.productoId + '"' + (j === 0 && p.seguro ? ' selected' : '') + '>' + E((c.sku ? c.sku + ' · ' : '') + c.nombre) + ' (' + c.parecido + '%)' + (c.codigoActual ? ' [código actual ' + E(c.codigoActual) + ']' : '') + '</option>'; }).join('');
          return '<tr><td><input type="checkbox" class="eq-chk" data-i="' + i + '" style="width:auto"' + (p.seguro ? ' checked' : '') + (p.candidatos.length ? '' : ' disabled') + '></td><td><b>' + E(p.codigo) + '</b><div style="font-size:12px">' + E(p.nombre) + '</div></td><td>' + (p.candidatos.length ? '<select class="eq-sel" data-i="' + i + '" style="min-width:260px" onchange="this.closest(\'tr\').querySelector(\'.eq-chk\').checked=!!this.value">' + ops + '</select>' : '<span class="muted">sin parecidos</span>') + '</td></tr>';
        }).join('') + '</tbody></table></div>' + (d.hayMas ? '<div class="muted" style="font-size:12px">Se muestran las primeras 600; repetí después para el resto.</div>' : '') +
        '<div style="margin-top:10px"><button type="button" class="btn" id="pimpBtnEq" onclick="pimpEquivalenciasGuardar()">Guardar equivalencias tildadas</button></div>';
    } catch (e) { box.innerHTML = ''; err.textContent = e.message; }
  };
  // Proveedor "solo para comparar": se parte de tus productos y se busca su par en la lista del proveedor (nombre + medida).
  async function opcionesBase(sel) {
    var r = await fetch('/api/proveedores', { headers: headersAuthJson() });
    var lst = await r.json().catch(function () { return []; });
    return '<option value="">Todos mis productos</option>' + (Array.isArray(lst) ? lst : []).filter(function (p) { return String(p._id) !== String(estado.id); }).map(function (p) { return '<option value="' + p._id + '"' + (String(p._id) === String(sel) ? ' selected' : '') + '>Solo productos de ' + E(p.nombreFantasia || p.razonSocial || '') + '</option>'; }).join('');
  }
  async function pintarEquivSoloComparar(box, d, base) {
    var ops0 = await opcionesBase(base);
    var cab = '<div class="row" style="align-items:flex-end;margin-bottom:8px"><div style="width:320px"><label>Buscar pares para</label><select id="pimpEqBase">' + ops0 + '</select></div><button type="button" class="btn secondary" onclick="pimpEquivalencias()">Buscar de nuevo</button></div>' +
      '<div class="muted" style="font-size:12px;margin-bottom:6px">Se buscaron <b>' + d.productosBuscados + '</b> productos tuyos que todavía no tienen código de este proveedor. Se encontró par posible para <b>' + d.sinVincular + '</b> filas de su lista (' + d.seguros + ' muy parecidas, ya tildadas). ' + d.productosSinPar + ' productos tuyos no tienen nada parecido y ' + d.filasIgnoradas + ' artículos del proveedor no se parecen a nada tuyo: se ignoran. La medida (ej. 60x60) tiene que coincidir. Revisá y corregí antes de guardar: lo que guardes queda fijo para las próximas actualizaciones.</div>';
    if (!d.propuestas.length) { box.innerHTML = cab + '<p class="ok-msg">No quedan pares para emparejar.</p>'; return; }
    box.innerHTML = cab + '<div style="overflow:auto;max-height:460px"><table><thead><tr><th></th><th>En la lista del proveedor</th><th>Producto tuyo</th></tr></thead><tbody>' +
      d.propuestas.map(function (p, i) {
        var ops = '<option value="">— ninguno —</option>' + p.candidatos.map(function (c, j) { return '<option value="' + c.productoId + '"' + (j === 0 && p.seguro ? ' selected' : '') + '>' + E((c.sku ? c.sku + ' · ' : '') + c.nombre) + ' (' + c.parecido + '%)</option>'; }).join('');
        return '<tr><td><input type="checkbox" class="eq-chk" data-i="' + i + '" style="width:auto"' + (p.seguro ? ' checked' : '') + '></td><td><b>' + E(p.codigo) + '</b><div style="font-size:12px">' + E(p.nombre) + '</div>' + (p.precio != null ? '<div class="muted" style="font-size:11px">lista ' + num(p.precio) + '</div>' : '') + '</td><td><select class="eq-sel" data-i="' + i + '" style="min-width:260px" onchange="this.closest(\'tr\').querySelector(\'.eq-chk\').checked=!!this.value">' + ops + '</select></td></tr>';
      }).join('') + '</tbody></table></div>' + (d.hayMas ? '<div class="muted" style="font-size:12px">Se muestran las primeras 1500; guardá y repetí para el resto.</div>' : '') +
      '<div style="margin-top:10px"><button type="button" class="btn" id="pimpBtnEq" onclick="pimpEquivalenciasGuardar()">Guardar pares tildados</button></div>';
  }
  window.pimpEquivalenciasGuardar = async function () {
    var err = document.getElementById('pimpErr'), box = document.getElementById('pimpEquiv');
    var pares = [];
    document.querySelectorAll('.eq-chk').forEach(function (c) {
      if (!c.checked) return;
      var i = +c.getAttribute('data-i'), sel = document.querySelector('.eq-sel[data-i="' + i + '"]');
      if (sel && sel.value) pares.push({ codigo: estado.equiv[i].codigo, productoId: sel.value });
    });
    if (!pares.length) { err.textContent = 'No hay ninguna equivalencia tildada.'; return; }
    if (!confirm('Se guarda el código del proveedor en ' + pares.length + ' productos. ¿Seguimos?')) return;
    err.textContent = '';
    try {
      var d = await pedir('/' + estado.id + '/equivalencias/aplicar', { method: 'POST', body: JSON.stringify({ pares: pares }) });
      box.innerHTML = '<p class="ok-msg">Listo: ' + d.guardados + ' productos vinculados. Ahora apretá “Revisar cambios” / “Actualizar desde el portal”.</p>' + ((d.rechazados || []).length ? '<p class="err">No se guardaron: ' + d.rechazados.map(function (x) { return E(x.codigo) + ' (' + E(x.motivo) + ')'; }).join('; ') + '</p>' : '');
    } catch (e) { err.textContent = e.message; }
  };

  async function cargarRehacer() {
    var box = document.getElementById('pimpRehacer'); if (!box) return;
    try {
      var d = await pedir('/' + estado.id + '/productos-proveedor');
      box.innerHTML = '<div>Productos activos de este proveedor: <b>' + d.activos + '</b>' + (d.inactivos ? ' · desactivados por esta herramienta: <b>' + d.inactivos + '</b>' : '') + '</div>' +
        '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="btn secondary" onclick="pimpDesactivar()"' + (d.activos ? '' : ' disabled') + '>1. Desactivar los ' + d.activos + ' productos actuales</button>' +
        '<button type="button" class="btn" onclick="pimpCrearTodos()">2. Crear todos los productos de la lista</button>' +
        (d.inactivos ? '<button type="button" class="btn secondary" onclick="pimpReactivar()">Deshacer: reactivar los desactivados</button>' : '') + '</div><div id="pimpRehMsg" style="margin-top:8px"></div>';
    } catch (e) { box.innerHTML = '<span class="err">' + E(e.message) + '</span>'; }
  }
  window.pimpDesactivar = async function () {
    var t = prompt('Se van a DESACTIVAR todos los productos activos de este proveedor (quedan ocultos; se pueden reactivar). Escribí  desactivar  para confirmar:');
    if (!t) return;
    try { var d = await pedir('/' + estado.id + '/desactivar-productos', { method: 'POST', body: JSON.stringify({ confirmar: t }) }); document.getElementById('pimpRehMsg').innerHTML = '<span class="ok-msg">' + d.desactivados + ' productos desactivados.</span>'; cargarRehacer(); }
    catch (e) { document.getElementById('pimpRehMsg').innerHTML = '<span class="err">' + E(e.message) + '</span>'; }
  };
  window.pimpReactivar = async function () {
    if (!confirm('Se reactivan los productos que desactivó esta herramienta (salvo los que choquen con un SKU nuevo). ¿Seguimos?')) return;
    try { var d = await pedir('/' + estado.id + '/reactivar-productos', { method: 'POST', body: '{}' }); document.getElementById('pimpRehMsg').innerHTML = '<span class="ok-msg">' + d.reactivados + ' reactivados' + (d.omitidos ? ', ' + d.omitidos + ' omitidos por SKU repetido' : '') + '.</span>'; cargarRehacer(); }
    catch (e) { document.getElementById('pimpRehMsg').innerHTML = '<span class="err">' + E(e.message) + '</span>'; }
  };
  window.pimpCrearTodos = async function () {
    if (!estado.portal && !estado.archivo) { document.getElementById('pimpRehMsg').innerHTML = '<span class="err">Elegí el archivo de la lista, o conectá el portal.</span>'; return; }
    if (!confirm('Se crean TODOS los productos de la lista que no existan (con costo, precios por lista y stock según la regla). Si no desactivaste los viejos antes, se pueden duplicar. ¿Seguimos?')) return;
    var m = document.getElementById('pimpRehMsg'); var creados = 0, fallos = [], vuelta = 0, prev = -1;
    try {
      while (true) {
        m.innerHTML = '<span class="muted">Creando productos… ' + creados + ' hechos. No cierres esta pantalla.</span>';
        var d = await pedir('/' + estado.id + '/aplicar', { method: 'POST', body: JSON.stringify(Object.assign({ crearTodos: true, lote: 300 }, estado.portal ? { desdePortal: true } : { archivoBase64: estado.archivo })) });
        var s = d.resumen || {}; creados += s.productosCreados || 0; fallos = fallos.concat(s.noCreados || []);
        var quedan = (s.totalPorCrear || 0) - (s.productosCreados || 0) - (s.noCreados || []).length;
        if (!(s.productosCreados || 0) || quedan <= 0 || ++vuelta > 60) break;
      }
      m.innerHTML = '<span class="ok-msg">Listo: ' + creados + ' productos creados.</span>' + (fallos.length ? '<div class="err" style="font-size:12px">No se crearon ' + fallos.length + ': ' + fallos.slice(0, 15).map(function (x) { return E(x.codigo) + ' (' + E(x.motivo) + ')'; }).join('; ') + '</div>' : '');
      cargarRehacer();
    } catch (e) { m.innerHTML = '<span class="err">' + E(e.message) + (creados ? ' (ya se habían creado ' + creados + ': podés volver a apretar, sigue donde quedó)' : '') + '</span>'; }
  };

  window.pimpGuardarRubros = async function () {
    var mapa = {};
    document.querySelectorAll('.rc-sel').forEach(function (el) { var c = estado.rubrosCat[Number(el.dataset.i)]; if (!c) return; var v = el.value.split('|'); if (el.value) mapa[c.texto] = { rubro: v[0], subrubro: v[1] || '' }; else if (c.rubro) mapa[c.texto] = { quitar: true }; });
    try { await pedir('/' + estado.id + '/rubros-equivalencias', { method: 'PUT', body: JSON.stringify({ mapa: mapa }) }); await window.pimpRevisar(); }
    catch (e) { var m = document.getElementById('pimpRubrosMsg'); if (m) m.innerHTML = '<span class="err">' + E(e.message) + '</span>'; }
  };
  window.pimpMarcarNuevos = function (on) { document.querySelectorAll('.pn-chk:not(:disabled)').forEach(function (c) { c.checked = on; }); };
  window.pimpAplicar = async function () {
    var err = document.getElementById('pimpErr'), box = document.getElementById('pimpPreview'), btn = document.getElementById('pimpBtnAplicar');
    var omitir = document.getElementById('pimpOmitir') ? document.getElementById('pimpOmitir').checked : false;
    var crear = Array.prototype.filter.call(document.querySelectorAll('.pn-chk'), function (c) { return c.checked; }).map(function (c) {
      var i = c.dataset.i;
      return { codigo: estado.nuevos[i].codigo, nombre: document.querySelector('.pn-nombre[data-i="' + i + '"]').value, sku: document.querySelector('.pn-sku[data-i="' + i + '"]').value };
    });
    if (!confirm('Se actualizan costos, precios y stock con esta lista' + (crear.length ? ' y se crean ' + crear.length + ' productos nuevos' : '') + '. ¿Seguimos?')) return;
    err.textContent = ''; btn.disabled = true; btn.textContent = 'Actualizando…';
    try {
      var d = await pedir('/' + estado.id + '/aplicar', { method: 'POST', body: JSON.stringify({ archivoBase64: estado.modoPortal ? undefined : estado.archivo, desdePortal: estado.modoPortal, nombreArchivo: estado.nombreArchivo, omitirAlertas: omitir, crear: crear }) });
      var s = d.resumen;
      box.innerHTML = '<p class="ok-msg">Listo: ' + s.costosActualizados + ' costos, ' + s.preciosActualizados + ' precios, ' + (s.bultosActualizados || 0) + ' m² por caja y ' + s.stocksActualizados + ' stocks actualizados' + (s.productosCreados ? ', ' + s.productosCreados + ' productos nuevos creados' : '') + (s.omitidosPorAlerta ? ' (' + s.omitidosPorAlerta + ' marcados “revisar” quedaron sin tocar)' : '') + '.</p>' + ((s.noCreados || []).length ? '<p class="err">No se pudieron crear: ' + s.noCreados.map(function (x) { return E(x.codigo) + ' (' + E(x.motivo) + ')'; }).join('; ') + '</p>' : '');
      document.getElementById('pimpArchivo').value = ''; estado.archivo = null; document.getElementById('pimpBtnPrev').disabled = true; estado.modoPortal = false;
      cargarHistorial();
    } catch (e) { err.textContent = e.message; btn.disabled = false; btn.textContent = 'Hacer la actualización'; }
  };

  async function cargarHistorial() {
    cargarRehacer();
    var el = document.getElementById('pimpHist'); if (!el) return;
    try {
      var h = await pedir('/' + estado.id + '/historial');
      el.innerHTML = h.length ? '<table><thead><tr><th>Fecha</th><th>Archivo</th><th>Quién</th><th style="text-align:right">Costos</th><th style="text-align:right">Precios</th><th style="text-align:right">Stock</th></tr></thead><tbody>' + h.map(function (x) {
        var s = x.resumen || {};
        return '<tr><td>' + new Date(x.fecha).toLocaleString('es-AR') + '</td><td>' + E(x.archivo) + '</td><td>' + E(x.usuario) + '</td><td style="text-align:right">' + (s.costosActualizados || 0) + '</td><td style="text-align:right">' + (s.preciosActualizados || 0) + '</td><td style="text-align:right">' + (s.stocksActualizados || 0) + '</td></tr>';
      }).join('') + '</tbody></table>' : 'Todavía no importaste ninguna lista de este proveedor.';
    } catch (e) { el.textContent = e.message; }
  }
})();
