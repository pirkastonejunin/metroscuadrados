// Pedir reseña de Google por WhatsApp (19/12/2026, pedido de Mato: "poder
// enviar el link para que me califiquen en Google mi negocio... un botón
// para enviar por WhatsApp"). Cada sucursal (organización) tiene su propio
// link, porque Pirka y Piedra Negra son perfiles de Google distintos: se
// carga en Usuarios → Organizaciones → Editar → "Reseñas de Google".
//
// Uso: ResenaGoogle.enviar({ cliente, orgId })
//   cliente: { nombre, apellidoRazonSocial, celular, telefono }
//   orgId:   sucursal de la venta; si no viene, se usa la sucursal activa, y
//            si está en "Todas" se pregunta cuál.
(function(){
  let mePromesa = null;
  function token(){ return localStorage.getItem('obras_admin_token') || ''; }
  function cargarOrgs(){
    if (!mePromesa) {
      mePromesa = fetch('/api/usuarios/me', { headers: { 'x-admin-token': token() } })
        .then(r => r.ok ? r.json() : Promise.reject(new Error('No se pudo leer la sesión')))
        .then(me => me.organizaciones || [])
        .catch(e => { mePromesa = null; throw e; });
    }
    return mePromesa;
  }
  function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
  function telefono(c){
    let d = String((c && (c.celular || c.telefono)) || '').replace(/\D/g, '');
    if (!d) return '';
    d = d.replace(/^0+/, '');
    if (d.startsWith('54')) return d;
    if (!d.startsWith('9')) d = '9' + d;
    return '54' + d;
  }
  function primerNombre(c){
    const n = String((c && (c.nombre || c.apellidoRazonSocial)) || '').trim();
    return n.split(/[\s,]+/)[0] || '';
  }
  function armarTexto(org, c){
    const nombre = primerNombre(c);
    const plantilla = (org.mensajeResena || '').trim() ||
      'Hola{nombre}! Gracias por elegir ' + (org.nombre || 'nuestro negocio') + '. 🙌\n' +
      'Si te gustó la atención, ¿nos ayudás con una reseña en Google? Te lleva un minuto y nos ayuda muchísimo:\n{link}';
    return plantilla
      .replace(/\{nombre\}/g, (org.mensajeResena || '').trim() ? nombre : (nombre ? ' ' + nombre : ''))
      .replace(/\{link\}/g, org.linkResenaGoogle);
  }
  function elegirOrg(orgs){
    return new Promise(resolve => {
      const w = document.createElement('div');
      w.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px';
      w.innerHTML = '<div style="background:var(--surface,#fff);color:var(--text,#222);border-radius:12px;padding:18px;max-width:380px;width:100%">' +
        '<h3 style="margin:0 0 10px">¿De qué sucursal es la reseña?</h3>' +
        orgs.map((o, i) => '<button class="btn" data-i="' + i + '" style="display:block;width:100%;margin:6px 0">' + esc(o.nombre) + '</button>').join('') +
        '<button class="btn secondary" data-i="-1" style="display:block;width:100%;margin-top:10px">Cancelar</button></div>';
      w.addEventListener('click', e => {
        const b = e.target.closest('button[data-i]');
        if (!b && e.target !== w) return;
        const i = b ? Number(b.dataset.i) : -1;
        w.remove(); resolve(i >= 0 ? orgs[i] : null);
      });
      document.body.appendChild(w);
    });
  }
  async function enviar(opts){
    opts = opts || {};
    const c = opts.cliente || {};
    let orgs;
    try { orgs = await cargarOrgs(); } catch (e) { alert(e.message); return; }
    let org = null;
    const activa = localStorage.getItem('obras_org_activo') || '';
    const id = opts.orgId || (activa !== 'todas' ? activa : '');
    if (id) org = orgs.find(o => String(o._id) === String(id)) || null;
    if (!org) {
      const conLink = orgs.filter(o => o.linkResenaGoogle);
      if (conLink.length === 1) org = conLink[0];
      else if (conLink.length > 1) { org = await elegirOrg(conLink); if (!org) return; }
      else if (orgs.length === 1) org = orgs[0];
    }
    if (!org || !org.linkResenaGoogle) {
      alert('Falta cargar el link de reseñas de Google' + (org ? ' de ' + org.nombre : '') +
        '.\n\nSe carga en Usuarios → Organizaciones → Editar → "Reseñas de Google".');
      return;
    }
    const tel = telefono(c);
    if (!tel && !confirm('El cliente no tiene teléfono cargado. ¿Abrir WhatsApp igual para elegir el contacto a mano?')) return;
    window.open('https://wa.me/' + tel + '?text=' + encodeURIComponent(armarTexto(org, c)), '_blank');
  }
  window.ResenaGoogle = { enviar, telefono };
})();
