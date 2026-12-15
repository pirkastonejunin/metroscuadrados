// Bandeja de pendientes (22/11/2026, pedido de Mato). Componente compartido por el cartel diario, la campanita y el Inicio:
//   - cada pendiente tiene nivel de urgencia (alta / media / baja), se puede agrupar por urgencia o por módulo
//   - click en el pendiente = ir al lugar donde se resuelve
//   - acciones: ✓ Hecho (recordatorios), ⏰ Posponer, ➕ Seguimiento (crea un recordatorio con enlace de vuelta), ✕ Descartar
//   - "Ver descartados y pospuestos" para restaurarlos
// Uso: PnBandeja.render(items, {agrupar}) devuelve el HTML; PnBandeja.enlazar(raiz, {getItems, hdrs, recargar}) atiende los clicks.
(function () {
  if (window.PnBandeja) return;
  const URG = {
    alta: { rotulo: 'Alta', color: '#c53030', fondo: 'rgba(197,48,48,.12)', orden: 0 },
    media: { rotulo: 'Media', color: '#d98324', fondo: 'rgba(217,131,36,.14)', orden: 1 },
    baja: { rotulo: 'Baja', color: '#2f855a', fondo: 'rgba(47,133,90,.13)', orden: 2 }
  };
  const GRUPOS = [['Recordatorios', ['recordatorio']], ['Comercial · CRM y visitas', ['crm', 'crm_sin_decidir', 'meta_token', 'meta_fatiga', 'visita']], ['Ventas', ['venta_sin_entregar', 'venta_sin_cobrar']], ['Compras', ['pedido_proveedor', 'orden_compra', 'compra_por_pagar']], ['Tesorería', ['cheque_vencido', 'cheque_por_vencer', 'caja_sin_cerrar']], ['Stock', ['stock_bajo']], ['Obras', ['obra']]];
  const moduloDe = t => { const g = GRUPOS.find(x => x[1].indexOf(t) >= 0); return g ? g[0] : 'Otros'; };
  const CLAVE_AGRUPAR = 'pn_bandeja_agrupar';
  const esc = x => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const urgDe = it => (URG[it.urgencia] ? it.urgencia : 'media');

  // Dónde se resuelve cada pendiente.
  function destino(it) {
    const tipo = it.tipo, id = it.id;
    if (tipo === 'recordatorio') return it.link || '';
    if (tipo === 'crm') return '/crm.html?abrir=crm-' + id;
    if (tipo === 'meta_token') return '/mesa.html';
      if (tipo === 'meta_fatiga') return '/mesa.html?vista=resumen';
    if (tipo === 'crm_sin_decidir') return '/mesa.html?abrir=' + id;
    if (tipo === 'visita') return '/admin-visitas.html?abrir=visita-' + id;
    if (tipo === 'obra') return '/admin-obras.html?abrir=obra-' + id;
    if (tipo === 'cheque_vencido' || tipo === 'cheque_por_vencer') return '/admin-tesoreria.html?tab=cheques';
    if (tipo === 'caja_sin_cerrar') { const p = String(id).split('|'); return '/admin-tesoreria.html?tab=cajadiaria&dia=' + encodeURIComponent(p[0]) + '&caja=' + encodeURIComponent(p[1] || ''); }
    if (tipo === 'pedido_proveedor') return '/admin-pedidos-proveedor.html';
    if (tipo === 'orden_compra') return '/admin-compras.html?abrirOrden=' + encodeURIComponent(id);
    if (tipo === 'compra_por_pagar') return '/admin-compras.html?abrir=' + encodeURIComponent(id);
    if (tipo === 'venta_sin_entregar') return '/admin-ventas.html?abrir=' + encodeURIComponent(id) + '&entregar=1';
    if (tipo === 'venta_sin_cobrar') return '/admin-ventas.html?abrir=' + encodeURIComponent(id);
    if (tipo === 'stock_bajo') return '/admin-stock.html';
    return '';
  }

  function fmtFecha(it) {
    if (!it.fecha) return '';
    try {
      const d = new Date(it.fecha);
      const f = it.tipo === 'recordatorio' ? d.toLocaleString('es-AR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString('es-AR');
      return esc(it.etiquetaFecha || 'Venció el') + ' ' + esc(f);
    } catch (e) { return ''; }
  }
  const btn = (act, i, txt, title) => '<button type="button" data-pb="' + act + '" data-i="' + i + '" title="' + esc(title) + '" style="border:1px solid var(--border,#ccc);background:transparent;border-radius:6px;font-size:11.5px;padding:2px 7px;cursor:pointer;color:inherit;font-family:inherit">' + txt + '</button>';

  // ---- Vista simplificada (3/12/2026, pedido de Mato: "la campanita es muy desordenada, tanta información hace que se pasen cosas de largo") ----
  //  * Una fila compacta por pendiente: qué es, un detalle corto y hace cuánto. Las acciones quedan detrás de «⋯».
  //  * Agrupado por tema, lo urgente primero; los grupos sin urgencias arrancan cerrados y cada grupo muestra pocas filas ("ver N más").
  //  * Arriba, un solo resumen: cuántas urgentes y cuántas en total.
  const MAX_FILAS = 5;
  const vista = { abiertos: new Map(), ultimo: new Map(), masGrupos: new Set(), filaAbierta: null };
  const clavePend = it => it.tipo + '|' + it.id;
  function hace(it) {
    if (!it.fecha) return '';
    const d = new Date(it.fecha), ms = Date.now() - d.getTime();
    if (it.tipo === 'recordatorio') { return d.toLocaleString('es-AR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); }
    const dias = Math.floor(ms / 86400000);
    if (dias <= 0) return 'hoy';
    if (dias === 1) return 'ayer';
    if (dias < 30) return 'hace ' + dias + ' d';
    return 'hace ' + Math.floor(dias / 30) + ' m';
  }
  const clip = n => 'display:-webkit-box;-webkit-line-clamp:' + n + ';-webkit-box-orient:vertical;overflow:hidden';
  function fila(it, i, opts) {
    opts = opts || {};
    const u = URG[urgDe(it)], url = destino(it), ocultos = opts.ocultos, alta = urgDe(it) === 'alta';
    const abierta = vista.filaAbierta === clavePend(it);
    let acciones = '';
    if (ocultos) {
      acciones = btn('restaurar', i, '↩ Volver a la bandeja', 'Restaurar este pendiente') + (it.oculto === 'pospuesta' && it.ocultoHasta ? ' <span style="font-size:11px;opacity:.65">Vuelve el ' + esc(new Date(it.ocultoHasta).toLocaleDateString('es-AR')) + '</span>' : '');
    } else if (abierta) {
      acciones = (it.tipo === 'recordatorio' ? btn('hecho', i, '✓ Hecho', 'Marcar el recordatorio como hecho') : btn('descartar', i, '✕ Descartar', 'Sacarlo de la bandeja')) + ' ' +
        '<span style="position:relative;display:inline-block">' + btn('posponer', i, '⏰ Posponer', 'Que vuelva a aparecer más adelante') + '</span> ' +
        btn('seguimiento', i, '➕ Seguimiento', 'Crear un recordatorio para hacer el seguimiento');
    }
    return '<div class="pn-bj-fila" data-i="' + i + '" title="' + esc(it.titulo + (it.subtitulo ? ' — ' + it.subtitulo : '')) + '" style="padding:8px 12px;border-bottom:1px solid var(--border,#eee);border-left:3px solid ' + (ocultos ? 'transparent' : u.color) + ';' + (url && !ocultos ? 'cursor:pointer' : '') + '">' +
      '<div style="display:flex;gap:8px;align-items:center"><div style="flex:1;min-width:0">' +
      '<div style="font-weight:700;font-size:13px;' + clip(1) + '">' + esc(it.titulo) + '</div>' +
      (it.subtitulo ? '<div style="font-size:12px;opacity:.7;' + clip(2) + '">' + esc(it.subtitulo) + '</div>' : '') + '</div>' +
      (ocultos ? '' : '<span style="flex:none;font-size:11.5px;white-space:nowrap;' + (alta ? 'color:' + u.color + ';font-weight:800' : 'opacity:.6') + '">' + esc(hace(it)) + '</span>' +
        '<button type="button" data-pb="acciones" data-i="' + i + '" title="Descartar, posponer, seguimiento…" style="flex:none;border:0;background:' + (abierta ? 'rgba(128,128,128,.22)' : 'transparent') + ';border-radius:6px;font-size:16px;line-height:1;padding:2px 7px;cursor:pointer;color:inherit">⋯</button>') +
      '</div>' + (acciones ? '<div class="pn-bj-acc" style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;align-items:center">' + acciones + '</div>' : '') + '</div>';
  }
  const cabecera = (txt, n, color) => '<div style="padding:6px 14px;font-size:11px;font-weight:800;letter-spacing:.04em;text-transform:uppercase;background:rgba(128,128,128,.12);position:sticky;top:0;z-index:1;' + (color ? 'color:' + color : 'opacity:.7') + '">' + esc(txt) + ' (' + n + ')</div>';
  const cabeceraGrupo = (nom, n, altas, abierto) => '<div data-pb="grupo" data-g="' + esc(nom) + '" style="padding:7px 12px;display:flex;gap:8px;align-items:center;cursor:pointer;background:rgba(128,128,128,.10);border-bottom:1px solid var(--border,#eee);position:sticky;top:0;z-index:1">' +
    '<span style="font-size:11px;opacity:.7">' + (abierto ? '▾' : '▸') + '</span><b style="font-size:12.5px;flex:1">' + esc(nom) + '</b>' +
    (altas ? '<span style="font-size:10.5px;font-weight:800;color:' + URG.alta.color + ';background:' + URG.alta.fondo + ';border-radius:999px;padding:1px 8px">' + altas + ' urgente' + (altas === 1 ? '' : 's') + '</span>' : '') +
    '<span style="font-size:11.5px;font-weight:700;opacity:.65">' + n + '</span></div>';

  // HTML de toda la lista. items = los que se muestran (orden = el que viene del servidor); opts: {ocultos}
  function render(items, opts) {
    opts = opts || {};
    if (!items.length) return '<div style="padding:22px 14px;text-align:center;opacity:.65;font-size:13px">' + (opts.ocultos ? 'No hay pendientes descartados ni pospuestos.' : 'Bandeja vacía 🎉') + '</div>';
    const idx = items.map((it, i) => ({ it, i }));
    if (opts.ocultos) return idx.map(x => fila(x.it, x.i, { ocultos: true })).join('');
    const porUrg = (a, b) => URG[urgDe(a.it)].orden - URG[urgDe(b.it)].orden;
    const orden = GRUPOS.map(g => g[0]).concat(['Otros']);
    const grupos = orden.map(nom => {
      const l = idx.filter(x => moduloDe(x.it.tipo) === nom).sort(porUrg);
      return { nom, l, altas: l.filter(x => urgDe(x.it) === 'alta').length };
    }).filter(g => g.l.length);
    grupos.sort((a, b) => (b.altas > 0) - (a.altas > 0)); // lo urgente arriba (el sort es estable: el resto conserva el orden del catálogo)
    const chico = items.length <= 6;
    return grupos.map(g => {
      const abierto = vista.abiertos.has(g.nom) ? vista.abiertos.get(g.nom) : (g.altas > 0 || chico || grupos.length === 1);
      vista.ultimo.set(g.nom, abierto);
      let out = cabeceraGrupo(g.nom, g.l.length, g.altas, abierto);
      if (!abierto) return out;
      const todas = vista.masGrupos.has(g.nom), ver = todas ? g.l : g.l.slice(0, MAX_FILAS);
      out += ver.map(x => fila(x.it, x.i, {})).join('');
      if (g.l.length > ver.length) out += '<div data-pb="mas" data-g="' + esc(g.nom) + '" style="padding:7px 14px;font-size:12px;font-weight:700;cursor:pointer;opacity:.8;text-decoration:underline">Ver ' + (g.l.length - ver.length) + ' más…</div>';
      return out;
    }).join('');
  }
  function agruparPreferido() { return 'modulo'; }
  function guardarAgrupar() {}

  // Barra superior: un solo resumen y el acceso a descartados.
  function barra(items, cantOcultos, opts) {
    opts = opts || {};
    const altas = items.filter(it => urgDe(it) === 'alta').length;
    const resumen = altas
      ? '<b style="color:' + URG.alta.color + '">' + altas + ' urgente' + (altas === 1 ? '' : 's') + '</b> <span style="opacity:.65">· ' + items.length + ' en total</span>'
      : '<span style="opacity:.75">' + items.length + ' pendiente' + (items.length === 1 ? '' : 's') + ', nada urgente</span>';
    return '<div style="padding:8px 14px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;border-bottom:1px solid var(--border,#eee);font-size:12.5px">' +
      (opts.ocultos ? '<button type="button" data-pb="volver" style="border:1px solid var(--border,#ccc);background:transparent;border-radius:6px;font-size:12px;padding:3px 9px;cursor:pointer;color:inherit;font-family:inherit">← Volver a la bandeja</button>'
        : resumen + '<span style="flex:1"></span>' +
          (cantOcultos ? '<button type="button" data-pb="ver-ocultos" style="border:0;background:transparent;text-decoration:underline;font-size:11.5px;cursor:pointer;color:inherit;opacity:.75;font-family:inherit">Descartados / pospuestos (' + cantOcultos + ')</button>' : '')) + '</div>';
  }

  async function llamar(hdrs, ruta, body) {
    const r = await fetch('/api/notificaciones' + ruta, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, hdrs), body: JSON.stringify(body || {}) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'No se pudo completar la acción');
    return d;
  }

  function menuPosponer(btnEl, it, ctx) {
    const viejo = document.getElementById('pn-bj-menu'); if (viejo) viejo.remove();
    const m = document.createElement('div'); m.id = 'pn-bj-menu';
    const r = btnEl.getBoundingClientRect();
    m.style.cssText = 'position:fixed;z-index:100002;background:var(--card,#fff);color:var(--text,#222);border:1px solid var(--border,#ccc);border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.25);padding:4px;min-width:150px;left:' + Math.max(8, Math.min(r.left, window.innerWidth - 170)) + 'px;top:' + Math.min(r.bottom + 4, window.innerHeight - 150) + 'px;font-size:13px';
    const op = [['Hasta mañana', { manana: true }], ['3 días', { dias: 3 }], ['1 semana', { dias: 7 }], ['1 mes', { dias: 30 }]];
    m.innerHTML = op.map((o, k) => '<div data-k="' + k + '" style="padding:7px 12px;cursor:pointer;border-radius:5px">' + o[0] + '</div>').join('');
    document.body.appendChild(m);
    const cerrar = () => { m.remove(); document.removeEventListener('click', fuera, true); };
    const fuera = e => { if (!m.contains(e.target)) { cerrar(); } };
    setTimeout(() => document.addEventListener('click', fuera, true), 0);
    m.addEventListener('mouseover', e => { const d = e.target.closest('[data-k]'); m.querySelectorAll('[data-k]').forEach(x => x.style.background = x === d ? 'rgba(128,128,128,.18)' : ''); });
    m.addEventListener('click', async e => {
      const d = e.target.closest('[data-k]'); if (!d) return;
      cerrar();
      try { await llamar(ctx.hdrs, '/ocultar', Object.assign({ tipo: it.tipo, id: it.id }, op[Number(d.dataset.k)][1])); ctx.recargar(); } catch (er) { alert(er.message); }
    });
  }

  // Formulario de seguimiento: crea un recordatorio (propio o asignado a otra persona) con enlace al lugar donde se resuelve.
  async function abrirSeguimiento(it, ctx) {
    const pad = n => String(n).padStart(2, '0');
    const aLocal = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    const en = (dias, h) => { const d = new Date(); d.setDate(d.getDate() + dias); d.setHours(h, 0, 0, 0); return aLocal(d); };
    const ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:100001;display:flex;align-items:center;justify-content:center;padding:12px';
    const inp = 'width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid var(--border,#ccc);border-radius:7px;background:transparent;color:inherit;font:inherit';
    ov.innerHTML = '<div style="background:var(--card,#fff);color:var(--text,#222);border-radius:14px;max-width:440px;width:100%;box-shadow:0 10px 40px rgba(0,0,0,.3);padding:16px 18px;font-family:inherit">' +
      '<div style="font-weight:800;font-size:15px;margin-bottom:10px">➕ Seguimiento</div>' +
      '<label style="font-size:12px;opacity:.7">Qué hay que hacer</label><input id="pn-sg-titulo" style="' + inp + '" value="' + esc('Seguimiento: ' + it.titulo) + '">' +
      '<label style="font-size:12px;opacity:.7;display:block;margin-top:8px">Cuándo</label>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px"><button type="button" data-q="' + en(1, 9) + '" style="border:1px solid var(--border,#ccc);background:transparent;border-radius:6px;padding:3px 9px;cursor:pointer;color:inherit;font:inherit;font-size:12px">Mañana 9:00</button><button type="button" data-q="' + en(3, 9) + '" style="border:1px solid var(--border,#ccc);background:transparent;border-radius:6px;padding:3px 9px;cursor:pointer;color:inherit;font:inherit;font-size:12px">En 3 días</button><button type="button" data-q="' + en(7, 9) + '" style="border:1px solid var(--border,#ccc);background:transparent;border-radius:6px;padding:3px 9px;cursor:pointer;color:inherit;font:inherit;font-size:12px">En 1 semana</button></div>' +
      '<input id="pn-sg-fecha" type="datetime-local" style="' + inp + '" value="' + en(1, 9) + '">' +
      '<label style="font-size:12px;opacity:.7;display:block;margin-top:8px">Para</label><select id="pn-sg-para" style="' + inp + '"><option value="">Yo</option></select>' +
      '<label style="font-size:12px;opacity:.7;display:block;margin-top:8px">Nota (opcional)</label><input id="pn-sg-nota" style="' + inp + '" value="' + esc(it.subtitulo || '') + '">' +
      '<label style="display:flex;gap:6px;align-items:center;margin-top:10px;font-size:13px"><input id="pn-sg-sacar" type="checkbox" checked style="width:auto"> Sacar este pendiente de la bandeja</label>' +
      '<div id="pn-sg-err" style="color:#c53030;font-size:12px;margin-top:6px"></div>' +
      '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px"><button type="button" id="pn-sg-x" style="border:1px solid var(--border,#ccc);background:transparent;border-radius:8px;padding:7px 14px;cursor:pointer;color:inherit;font:inherit">Cancelar</button><button type="button" id="pn-sg-ok" style="border:0;background:#e8603c;color:#fff;border-radius:8px;padding:7px 16px;font-weight:700;cursor:pointer;font:inherit">Crear seguimiento</button></div></div>';
    document.body.appendChild(ov);
    const $ = id => ov.querySelector('#' + id);
    ov.addEventListener('click', e => { if (e.target === ov || e.target.id === 'pn-sg-x') { ov.remove(); return; } const q = e.target.closest('[data-q]'); if (q) $('pn-sg-fecha').value = q.dataset.q; });
    fetch('/api/notificaciones/usuarios-asignables', { headers: ctx.hdrs }).then(r => r.ok ? r.json() : []).then(us => us.filter(u => !u.yo).forEach(u => { const o = document.createElement('option'); o.value = u._id; o.textContent = u.nombre; $('pn-sg-para').appendChild(o); })).catch(() => {});
    $('pn-sg-ok').addEventListener('click', async () => {
      const titulo = $('pn-sg-titulo').value.trim(), fechaHora = $('pn-sg-fecha').value;
      if (!titulo) { $('pn-sg-err').textContent = 'Poné qué hay que hacer.'; return; }
      if (!fechaHora) { $('pn-sg-err').textContent = 'Elegí fecha y hora.'; return; }
      try {
        await llamar(ctx.hdrs, '/recordatorios', { titulo, fechaHora, nota: $('pn-sg-nota').value.trim(), asignadoAId: $('pn-sg-para').value || undefined, link: destino(it) || undefined });
        if ($('pn-sg-sacar').checked && it.tipo !== 'recordatorio') await llamar(ctx.hdrs, '/ocultar', { tipo: it.tipo, id: it.id });
        ov.remove(); ctx.recargar();
      } catch (e) { $('pn-sg-err').textContent = e.message; }
    });
    $('pn-sg-titulo').focus();
  }

  // Atiende los clicks dentro de `raiz`. ctx = { getItems(): items mostrados, hdrs, recargar(), alIr?(): se llama antes de navegar, verOcultos(): activa la vista de descartados, volver(), repintar() }
  function enlazar(raiz, ctx) {
    raiz.addEventListener('click', async function (e) {
      const b = e.target.closest('[data-pb]');
      if (b) {
        e.stopPropagation();
        const act = b.dataset.pb, items = ctx.getItems(), it = items[Number(b.dataset.i)];
        try {
          if (act === 'grupo') { const g = b.dataset.g; vista.abiertos.set(g, !vista.ultimo.get(g)); ctx.repintar && ctx.repintar(); return; }
          if (act === 'mas') { vista.masGrupos.add(b.dataset.g); ctx.repintar && ctx.repintar(); return; }
          if (act === 'acciones') { const k = it ? clavePend(it) : null; vista.filaAbierta = vista.filaAbierta === k ? null : k; ctx.repintar && ctx.repintar(); return; }
          if (act === 'ver-ocultos') { ctx.verOcultos && ctx.verOcultos(); return; }
          if (act === 'volver') { ctx.volver && ctx.volver(); return; }
          if (!it) return;
          if (act === 'descartar') { await llamar(ctx.hdrs, '/ocultar', { tipo: it.tipo, id: it.id }); ctx.recargar(); }
          else if (act === 'hecho') { await fetch('/api/notificaciones/recordatorios/' + encodeURIComponent(it.id) + '/hecho', { method: 'POST', headers: ctx.hdrs }); ctx.recargar(); }
          else if (act === 'posponer') menuPosponer(b, it, ctx);
          else if (act === 'seguimiento') abrirSeguimiento(it, ctx);
          else if (act === 'restaurar') { await llamar(ctx.hdrs, '/restaurar', { tipo: it.tipo, id: it.id }); ctx.recargar(); }
        } catch (er) { alert(er.message); }
        return;
      }
      const f = e.target.closest('.pn-bj-fila'); if (!f) return;
      const it = ctx.getItems()[Number(f.dataset.i)]; if (!it || it.oculto) return;
      const url = destino(it); if (!url) return;
      if (ctx.alIr) ctx.alIr();
      location.href = url;
    });
  }

  window.PnBandeja = { render, barra, enlazar, destino, URG, moduloDe, agruparPreferido };
})();
