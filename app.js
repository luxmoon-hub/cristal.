const $ = (id) => document.getElementById(id);
const audio = $('audio');
let pistas = [];            // biblioteca (sin el audio, que vive en IndexedDB)
let cola = [], indice = -1; // cola de reproducción
let colaOriginal = [];
let aleatorio = false, repetir = 'no'; // 'no' | 'todo' | 'uno'
let vista = { nombre: 'inicio' };
let urlAudio = null, turno = 0;
const portadas = new Map();

/* ---------- Base de datos local ---------- */
let db;
function abrirDB() {
  return new Promise((ok, mal) => {
    const r = indexedDB.open('cristal', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('pistas', { keyPath: 'id' });
      r.result.createObjectStore('audio');
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => mal(r.error);
  });
}
function transaccion(modo, fn) {
  return new Promise((ok, mal) => {
    const t = db.transaction(['pistas', 'audio'], modo);
    const r = fn(t.objectStore('pistas'), t.objectStore('audio'));
    t.oncomplete = () => ok(r && r.result);
    t.onerror = t.onabort = () => mal(t.error);
  });
}

/* ---------- Utilidades ---------- */
function icono(nombre) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const uso = document.createElementNS(ns, 'use');
  uso.setAttribute('href', `#i-${nombre}`);
  svg.append(uso);
  return svg;
}
function crear(tag, props = {}, ...hijos) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...hijos.filter(Boolean));
  return e;
}
const tiempo = (s) => {
  s = Math.floor(s || 0);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const SIN_PORTADA = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#8fd0c0"/><stop offset="1" stop-color="#f4a3b4"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/><path d="M42 32l26-5v35a8 7 0 1 1-4-6V37l-18 3.500V68a8 7 0 1 1-4-6z" fill="#fff" opacity=".85"/></svg>');
function portada(p) {
  if (!p || !p.cover) return SIN_PORTADA;
  if (!portadas.has(p.id)) portadas.set(p.id, URL.createObjectURL(p.cover));
  return portadas.get(p.id);
}
let temporizador;
function aviso(msg, ms = 4000) {
  $('aviso').textContent = msg;
  $('aviso').hidden = false;
  clearTimeout(temporizador);
  if (ms) temporizador = setTimeout(() => ($('aviso').hidden = true), ms);
}
const ordenDisco = (a, b) => a.disco - b.disco || a.numero - b.numero || a.titulo.localeCompare(b.titulo);
function agrupar(lista, clave) {
  const m = new Map();
  for (const p of lista) {
    const k = clave(p);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(p);
  }
  return m;
}
const claveAlbum = (p) => JSON.stringify([p.album, p.artistaAlbum]);

/* ---------- Importar ---------- */
const ES_AUDIO = /\.(flac|mp3)$/i;
// Los MP3 no indican su duración en las etiquetas: se la preguntamos al reproductor
function medir(blob) {
  return new Promise((ok) => {
    const a = new Audio();
    const url = URL.createObjectURL(blob);
    const listo = (v) => { URL.revokeObjectURL(url); ok(Number.isFinite(v) ? v : 0); };
    a.onloadedmetadata = () => listo(a.duration);
    a.onerror = () => listo(0);
    setTimeout(() => listo(0), 5000);
    a.preload = 'metadata';
    a.src = url;
  });
}
async function crearPista(f, id, nombre, duracionConocida = 0) {
  const m = await leerAudio(f);
  const duracion = m.duration || duracionConocida || (f instanceof Blob ? await medir(f) : 0);
  const t = m.tags;
  const artista = t.ARTIST || 'Artista desconocido';
  return {
    id,
    titulo: t.TITLE || nombre.replace(ES_AUDIO, ''),
    artista,
    artistaAlbum: t.ALBUMARTIST || t['ALBUM ARTIST'] || artista,
    album: t.ALBUM || 'Álbum desconocido',
    numero: parseInt(t.TRACKNUMBER) || 0,
    disco: parseInt(t.DISCNUMBER) || 1,
    duracion, formato: m.formato, bits: m.bits, hz: m.sampleRate,
    cover: m.cover, agregado: Date.now(),
  };
}

/* ---------- Música del dispositivo (no se copia) ---------- */
const nativo = window.Android;
const leerOcultas = () => { try { return JSON.parse(localStorage.getItem('ocultas')) || []; } catch { return []; } };
const archivoRemoto = (url, size) => ({
  size,
  slice: (ini, fin) => ({
    arrayBuffer: async () => {
      const r = await fetch(`${url}?ini=${ini}&len=${Math.max(0, Math.min(fin, size) - ini)}`);
      if (!r.ok) throw new Error('No se pudo leer');
      return r.arrayBuffer();
    },
  }),
});
let sincronizando = false;
async function sincronizar() {
  if (!nativo || !db || sincronizando) return;
  const json = nativo.listar();
  if (json == null) return; // sin permiso
  sincronizando = true;
  try {
    const lista = JSON.parse(json);
    const clave = (d) => `disp|${d.id}|${d.size}`;
    const presentes = new Set(lista.map(clave));
    const idas = pistas.filter((p) => p.mediaId != null && !presentes.has(p.id));
    for (const p of idas) await transaccion('readwrite', (ps) => ps.delete(p.id));
    if (idas.length) pistas = pistas.filter((p) => !idas.includes(p));
    const conocidas = new Set(pistas.map((p) => p.id));
    const ocultas = new Set(leerOcultas());
    const nuevas = lista.filter((d) => !conocidas.has(clave(d)) && !ocultas.has(clave(d))
      && !conocidas.has(`${d.name}|${d.size}`));
    let n = 0;
    for (const [i, d] of nuevas.entries()) {
      aviso(`Buscando música ${i + 1} de ${nuevas.length}…`, 0);
      try {
        const pista = await crearPista(archivoRemoto(`media/${d.id}`, d.size), clave(d), d.name, (d.duration || 0) / 1000);
        pista.mediaId = d.id;
        await transaccion('readwrite', (ps) => ps.put(pista));
        pistas.push(pista);
        n++;
      } catch (e) { console.warn(d.name, e); }
    }
    if (nuevas.length) aviso(`${n} canciones encontradas`);
    if (n || idas.length) pintar();
  } finally { sincronizando = false; }
}

async function obtenerAudio(p) {
  let blob;
  if (p.mediaId == null) blob = await transaccion('readonly', (_, au) => au.get(p.id));
  else {
    const r = await fetch(`media/${p.mediaId}`);
    blob = r.ok ? await r.blob() : null;
  }
  // El tipo debe coincidir con el formato real para que se reproduzca
  return blob && new Blob([blob], { type: p.formato === 'MP3' ? 'audio/mpeg' : 'audio/flac' });
}

/* ---------- Notificación de Android ---------- */
function avisarEstado() {
  const p = cola[indice];
  if (!nativo || !p) return;
  nativo.estado(p.titulo, p.artista, p.album, !audio.paused,
    (audio.currentTime || 0) * 1000, (p.duracion || 0) * 1000);
}
async function enviarCaratula(p) {
  if (!nativo) return;
  let datos = '';
  if (p.cover) {
    try {
      const bmp = await createImageBitmap(p.cover);
      const c = Object.assign(document.createElement('canvas'), { width: 512, height: 512 });
      c.getContext('2d').drawImage(bmp, 0, 0, 512, 512);
      datos = c.toDataURL('image/jpeg', 0.85).split(',')[1];
    } catch (e) { console.warn(e); }
  }
  if (cola[indice] !== p) return;
  nativo.caratula(datos);
  avisarEstado();
}
function control(orden, valor) {
  if (orden === 'play') audio.play().catch(() => {});
  else if (orden === 'pause') audio.pause();
  else if (orden === 'next') siguiente(false);
  else if (orden === 'prev') anterior();
  else if (orden === 'seek') audio.currentTime = valor / 1000;
}

async function importar(archivos) {
  const flacs = [...archivos].filter((f) => ES_AUDIO.test(f.name));
  if (!flacs.length) return aviso('No se encontraron archivos FLAC o MP3');
  navigator.storage?.persist?.();
  let nuevas = 0, errores = 0, sinEspacio = false;
  for (const [i, f] of flacs.entries()) {
    aviso(`Importando ${i + 1} de ${flacs.length}…`, 0);
    const id = `${f.name}|${f.size}`;
    if (pistas.some((p) => p.id === id)) continue;
    try {
      const pista = await crearPista(f, id, f.name);
      await transaccion('readwrite', (ps, au) => { ps.put(pista); au.put(f, id); });
      pistas.push(pista);
      nuevas++;
    } catch (e) {
      console.warn(f.name, e);
      if (e?.name === 'QuotaExceededError') { sinEspacio = true; break; }
      errores++;
    }
  }
  pintar();
  aviso(sinEspacio ? `Sin espacio: se guardaron ${nuevas} canciones`
    : `${nuevas} canciones añadidas${errores ? `, ${errores} con error` : ''}`, 5000);
}

async function borrar(p) {
  if (!confirm(`¿Quitar "${p.titulo}" de la biblioteca?`)) return;
  if (p.mediaId != null) { // el archivo del teléfono no se borra, solo se oculta
    try { localStorage.setItem('ocultas', JSON.stringify([...leerOcultas(), p.id])); } catch {}
  }
  await transaccion('readwrite', (ps, au) => { ps.delete(p.id); au.delete(p.id); });
  const actual = cola[indice];
  pistas = pistas.filter((x) => x.id !== p.id);
  favoritas.delete(p.id);
  guardar('favoritas', [...favoritas]);
  cola = cola.filter((x) => x.id !== p.id);
  colaOriginal = colaOriginal.filter((x) => x.id !== p.id);
  if (actual?.id === p.id) {
    turno++;
    audio.pause();
    audio.removeAttribute('src');
    indice = -1;
    nativo?.detener();
    $('mini').hidden = true;
    abrirReproductor(false);
  } else indice = cola.indexOf(actual);
  pintar();
  pintarCola();
}

/* ---------- Datos del usuario ---------- */
function leer(clave, def) {
  try { return JSON.parse(localStorage.getItem(clave)) ?? def; } catch { return def; }
}
function guardar(clave, valor) {
  try { localStorage.setItem(clave, JSON.stringify(valor)); } catch { aviso('No se pudo guardar'); }
}
let favoritas = new Set(leer('favoritas', []));
let listas = leer('listas', []);        // [{ id, nombre, ids }]
let historial = leer('historial', []);  // ids, el más reciente primero
let conteo = leer('conteo', {});
let orden = leer('orden', 'titulo');
const porIds = (ids) => {
  const m = new Map(pistas.map((p) => [p.id, p]));
  return ids.map((id) => m.get(id)).filter(Boolean);
};
const recientesOidas = () => porIds(historial);
const masOidas = () => porIds(Object.keys(conteo).sort((a, b) => conteo[b] - conteo[a])).slice(0, 50);

function alternarFavorita(p) {
  if (favoritas.has(p.id)) favoritas.delete(p.id); else favoritas.add(p.id);
  guardar('favoritas', [...favoritas]);
  aviso(favoritas.has(p.id) ? 'Añadida a Favoritas' : 'Quitada de Favoritas', 2000);
  pintarCorazon();
  if (vista.nombre === 'coleccion') pintar();
}
function pintarCorazon() {
  const si = !!cola[indice] && favoritas.has(cola[indice].id);
  $('corazon').setAttribute('aria-pressed', si);
}

/* ---------- Hoja de opciones ---------- */
function cerrarHoja() { $('hoja').hidden = true; }
function hoja(titulo, ...hijos) {
  $('hojaPanel').replaceChildren(crear('h3', { textContent: titulo }), ...hijos.filter(Boolean),
    crear('button', { className: 'item cancelar', textContent: 'Cerrar', onclick: cerrarHoja }));
  $('hoja').hidden = false;
  $('hojaPanel').scrollTop = 0;
}
const item = (texto, onclick, marcado) => crear('button', {
  className: 'item' + (marcado ? ' marcado' : ''), textContent: texto, onclick,
});
const hacer = (fn) => () => { cerrarHoja(); fn(); };
function pedirNombre(titulo, inicial, listo) {
  const campo = crear('input', { className: 'campo', value: inicial, maxLength: 60, placeholder: 'Nombre' });
  campo.setAttribute('aria-label', 'Nombre');
  const aceptar = () => { const v = campo.value.trim(); if (v) { cerrarHoja(); listo(v); } };
  campo.onkeydown = (e) => { if (e.key === 'Enter') aceptar(); };
  hoja(titulo, campo, item('Guardar', aceptar, true));
  campo.focus();
}

/* ---------- Cola ---------- */
function encolar(p, despues) {
  if (indice < 0) return reproducirLista([p], 0);
  // La canción actual se queda donde está
  if (cola[indice] === p) return aviso('Ya está sonando', 2000);
  const i = cola.indexOf(p);
  if (i >= 0) { cola.splice(i, 1); if (i < indice) indice--; }
  cola.splice(despues ? indice + 1 : cola.length, 0, p);
  if (!colaOriginal.includes(p)) colaOriginal.push(p);
  pintarCola();
  aviso(despues ? 'Sonará a continuación' : 'Añadida a la cola', 2000);
}
function quitarDeCola(p) {
  const i = cola.indexOf(p);
  if (i < 0 || i === indice) return;
  cola.splice(i, 1);
  if (i < indice) indice--;
  colaOriginal = colaOriginal.filter((x) => x !== p);
  pintarCola();
}

/* ---------- Listas de reproducción ---------- */
const guardarListas = () => guardar('listas', listas);
function nuevaLista(ids = []) {
  pedirNombre('Nueva lista', '', (nombre) => {
    listas.push({ id: `l${Date.now()}`, nombre, ids });
    guardarListas();
    pintar();
    aviso('Lista creada', 2000);
  });
}
function elegirLista(p) {
  hoja('Añadir a una lista',
    item('＋ Nueva lista', () => nuevaLista([p.id]), true),
    ...listas.map((l) => item(l.nombre, hacer(() => {
      if (!l.ids.includes(p.id)) { l.ids.push(p.id); guardarListas(); pintar(); }
      aviso(`Añadida a ${l.nombre}`, 2000);
    }))));
}
function mover(l, p, paso) {
  const i = l.ids.indexOf(p.id);
  // Saltar identificadores de canciones que ya no están en el teléfono
  const visibles = porIds(l.ids).map((x) => x.id);
  const otro = visibles[visibles.indexOf(p.id) + paso];
  if (!otro) return;
  const j = l.ids.indexOf(otro);
  [l.ids[i], l.ids[j]] = [l.ids[j], l.ids[i]];
  guardarListas();
  pintar();
}
function menuCancion(p, enCola) {
  const l = vista.nombre === 'lista' && !enCola ? listas.find((x) => x.id === vista.clave) : null;
  const ocultarReproductor = () => abrirReproductor(false);
  hoja(p.titulo,
    item('Reproducir a continuación', hacer(() => encolar(p, true))),
    item('Añadir al final de la cola', hacer(() => encolar(p, false))),
    enCola && item('Quitar de la cola', hacer(() => quitarDeCola(p))),
    item(favoritas.has(p.id) ? 'Quitar de Favoritas' : 'Añadir a Favoritas', hacer(() => alternarFavorita(p))),
    item('Añadir a una lista', () => elegirLista(p)),
    item('Guardar un recuerdo', () => escribirRecuerdo(p)),
    l && item('Subir en la lista', hacer(() => mover(l, p, -1))),
    l && item('Bajar en la lista', hacer(() => mover(l, p, 1))),
    l && item('Quitar de esta lista', hacer(() => { l.ids = l.ids.filter((id) => id !== p.id); guardarListas(); pintar(); })),
    item('Ir al álbum', hacer(() => { ocultarReproductor(); ir('album', claveAlbum(p)); })),
    item('Ir al artista', hacer(() => { ocultarReproductor(); ir('artista', p.artistaAlbum); })),
    item('Quitar de la biblioteca', hacer(() => borrar(p))));
}

/* ---------- Temporizador para dormir ---------- */
let dormirEn = 0, dormirAlFinal = false, relojDormir;
function programarSueno(minutos) {
  clearTimeout(relojDormir);
  dormirAlFinal = minutos === 'fin';
  dormirEn = typeof minutos === 'number' && minutos ? Date.now() + minutos * 60000 : 0;
  if (dormirEn) relojDormir = setTimeout(revisarSueno, minutos * 60000);
  aviso(minutos ? 'Temporizador activado' : 'Temporizador desactivado', 2000);
}
// También se revisa mientras suena: en segundo plano los relojes pueden atrasarse
function revisarSueno() {
  if (dormirEn && Date.now() >= dormirEn) { dormirEn = 0; audio.pause(); }
}
function menuSueno() {
  const quedan = dormirEn ? Math.ceil((dormirEn - Date.now()) / 60000) : 0;
  hoja(quedan ? `Se pausa en ${quedan} min` : 'Temporizador para dormir',
    ...[15, 30, 45, 60].map((m) => item(`${m} minutos`, hacer(() => programarSueno(m)))),
    item('Al terminar la canción', hacer(() => programarSueno('fin')), dormirAlFinal),
    item('Desactivar', hacer(() => programarSueno(0))));
}

/* ---------- Ecualizador ---------- */
const BANDAS = [60, 230, 910, 3600, 14000];
const PRESETS = { Normal: [0, 0, 0, 0, 0], 'Más graves': [6, 4, 0, 0, 0], Voces: [-2, 0, 4, 3, 0], Brillante: [0, 0, 0, 4, 6], Suave: [0, 0, -1, -3, -4] };
let ganancias = leer('eq', [0, 0, 0, 0, 0]);
let contexto, filtros;
function aplicarEQ() {
  const plano = ganancias.every((g) => !g);
  if (!filtros) {
    if (plano) return; // sin cambios, el audio sale directo
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return aviso('Este teléfono no admite el ecualizador');
    contexto = new AC();
    filtros = BANDAS.map((f, i) => new BiquadFilterNode(contexto, {
      type: i === 0 ? 'lowshelf' : i === 4 ? 'highshelf' : 'peaking', frequency: f, Q: 1,
    }));
    const fin = filtros.reduce((a, b) => a.connect(b), contexto.createMediaElementSource(audio));
    // Margen para que las bandas realzadas no distorsionen
    filtros.volumen = new GainNode(contexto);
    fin.connect(filtros.volumen).connect(contexto.destination);
  }
  filtros.forEach((f, i) => (f.gain.value = ganancias[i]));
  filtros.volumen.gain.value = 10 ** (-Math.max(0, ...ganancias) / 20);
  contexto.resume();
}
function menuEQ() {
  const cambiar = (g) => { ganancias = g; guardar('eq', g); aplicarEQ(); };
  hoja('Ecualizador',
    ...Object.entries(PRESETS).map(([n, g]) => item(n, () => { cambiar([...g]); menuEQ(); }, `${g}` === `${ganancias}`)),
    ...BANDAS.map((f, i) => {
      const r = crear('input', { type: 'range', min: -10, max: 10, step: 1, value: ganancias[i] });
      r.oninput = () => { const g = [...ganancias]; g[i] = Number(r.value); cambiar(g); };
      return crear('label', { className: 'banda' }, crear('span', { textContent: f < 1000 ? `${f} Hz` : `${f / 1000} kHz` }), r);
    }));
}

/* ---------- Ajuste de la letra ---------- */
let desfaseLetra = 0;
function ajustarLetra(paso) {
  const p = cola[indice];
  if (!p) return;
  desfaseLetra = paso ? Math.round((desfaseLetra + paso) * 10) / 10 : 0;
  guardar(`desfase|${p.id}`, desfaseLetra);
  lineaActiva = -2;
  seguirLetra();
  menuLetra();
}
function menuLetra() {
  const t = desfaseLetra === 0 ? 'sin ajuste' : `${desfaseLetra > 0 ? 'adelantada' : 'atrasada'} ${Math.abs(desfaseLetra)} s`;
  hoja(`Letra: ${t}`,
    item('La letra va tarde: adelantar 0,5 s', () => ajustarLetra(0.5)),
    item('La letra va antes: atrasar 0,5 s', () => ajustarLetra(-0.5)),
    item('Restablecer', () => ajustarLetra(0)));
}

/* ---------- Apariencia y ajustes ---------- */
function aplicarTema(tema) {
  document.documentElement.dataset.tema = tema;
  guardar('tema', tema);
}
function aplicarFondo(datos) {
  $('fondo').style.backgroundImage = datos ? `url("${datos}")` : '';
  document.body.classList.toggle('con-foto', !!datos);
}
async function usarFoto(archivo) {
  try {
    const bmp = await createImageBitmap(archivo);
    const escala = Math.min(1, 1440 / Math.max(bmp.width, bmp.height));
    const c = Object.assign(document.createElement('canvas'), {
      width: Math.round(bmp.width * escala), height: Math.round(bmp.height * escala),
    });
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const datos = c.toDataURL('image/jpeg', 0.82);
    guardar('foto', datos);
    aplicarFondo(datos);
  } catch (e) {
    console.warn(e);
    aviso('No se pudo usar esa imagen');
  }
}
function menuAjustes() {
  const tema = document.documentElement.dataset.tema;
  hoja('Ajustes',
    item('Mi perfil', () => menuPerfil()),
    item('Tema Jardín mágico', () => { aplicarTema('jardin'); menuAjustes(); }, tema === 'jardin'),
    item('Tema Noche', () => { aplicarTema('noche'); menuAjustes(); }, tema === 'noche'),
    item('Usar una foto mía de fondo', hacer(() => $('inFoto').click())),
    leer('foto', '') && item('Quitar mi foto', hacer(() => {
      try { localStorage.removeItem('foto'); } catch {}
      aplicarFondo('');
    })),
    item('Ecualizador', menuEQ),
    item('Temporizador para dormir', menuSueno),
    item('Guardar respaldo', hacer(guardarRespaldo)),
    item('Restaurar respaldo', hacer(() => $('inRespaldo').click())),
    nativo && item('Buscar música en el teléfono', hacer(() => $('btnBuscar').onclick())));
}

/* ---------- Recordar dónde se quedó ---------- */
function guardarSesion() {
  if (indice < 0) return;
  guardar('sesion', { ids: cola.map((p) => p.id), original: colaOriginal.map((p) => p.id),
    actual: cola[indice].id, t: audio.currentTime || 0, aleatorio, repetir });
}
function pintarModos() {
  $('aleatorio').setAttribute('aria-pressed', aleatorio);
  $('repetir').setAttribute('aria-pressed', repetir !== 'no');
  $('repetir').querySelector('sup').textContent = repetir === 'uno' ? '1' : '';
}
async function restaurarSesion() {
  const s = leer('sesion', null);
  if (!s || indice >= 0) return;
  cola = porIds(s.ids);
  colaOriginal = porIds(s.original);
  indice = cola.findIndex((p) => p.id === s.actual);
  if (indice < 0) { cola = []; return; }
  aleatorio = s.aleatorio;
  repetir = s.repetir;
  pintarModos();
  await cargar({ desde: s.t, tocar: false });
}

/* ---------- Contar reproducciones ---------- */
let contada = null, escuchado = 0, ultimoT = 0;
function contar() {
  const p = cola[indice];
  const paso = audio.currentTime - ultimoT;
  ultimoT = audio.currentTime;
  if (!p || audio.paused || contada === turno) return;
  if (paso > 0 && paso < 2) escuchado += paso;
  if (escuchado < Math.min(30, (p.duracion || 60) / 2)) return;
  contada = turno;
  historial = [p.id, ...historial.filter((id) => id !== p.id)].slice(0, 100);
  conteo[p.id] = (conteo[p.id] || 0) + 1;
  guardar('historial', historial);
  guardar('conteo', conteo);
  if (vista.nombre === 'jardin') pintar(); // la flor crece al momento
}

/* ---------- Vistas nuevas ---------- */
const COLECCIONES = {
  favoritas: ['Favoritas', () => porIds([...favoritas])],
  recientes: ['Escuchadas', recientesOidas],
  top: ['Más oídas', masOidas],
};
function botonesDeLista(ps) {
  return crear('div', { className: 'acciones' },
    crear('button', { className: 'pastilla primario', onclick: () => ps.length && reproducirLista(ps, 0) }, icono('play'), 'Reproducir'),
    crear('button', { className: 'vidrio pastilla', onclick: () => tocarAleatorio(ps) }, icono('azar'), 'Aleatorio'));
}
function tocarAleatorio(ps) {
  if (!ps.length) return;
  aleatorio = true;
  pintarModos();
  reproducirLista(ps, Math.floor(Math.random() * ps.length));
}
function mosaico(titulo, sub, nombreIcono, onclick) {
  return crear('button', { className: 'mosaico vidrio', onclick }, icono(nombreIcono),
    crear('span', {}, crear('b', { textContent: titulo }), crear('small', { textContent: sub })));
}
function vistaListas(c) {
  c.append(crear('div', { className: 'mosaicos' },
    ...Object.entries(COLECCIONES).map(([k, [nombre, fn]]) =>
      mosaico(nombre, `${fn().length} canciones`, k === 'favoritas' ? 'corazon' : k === 'top' ? 'destello' : 'reloj', () => ir('coleccion', k)))),
    crear('div', { className: 'mosaicos' },
      mosaico('Cápsula de recuerdos', `${Object.values(notas).flat().length} guardados`, 'capsula', () => ir('recuerdos'))),
    crear('h2', { className: 'seccion', textContent: 'Mis listas' }),
    crear('button', { className: 'pastilla primario', onclick: () => nuevaLista() }, icono('mas'), 'Nueva lista'),
    crear('div', { className: 'mosaicos' }, ...listas.map((l) =>
      mosaico(l.nombre, `${porIds(l.ids).length} canciones`, 'nota', () => ir('lista', l.id)))));
}
function vistaColeccion(c) {
  const [nombre, fn] = COLECCIONES[vista.clave];
  const ps = fn();
  $('titulo').textContent = nombre;
  c.append(botonesDeLista(ps), ps.length ? lista(ps) : crear('p', { className: 'nota', textContent: 'Todavía no hay canciones aquí' }));
}
function vistaLista(c) {
  const l = listas.find((x) => x.id === vista.clave);
  if (!l) return ir('listas');
  const ps = porIds(l.ids);
  $('titulo').textContent = l.nombre;
  c.append(botonesDeLista(ps),
    crear('div', { className: 'acciones secundarias' },
      crear('button', { className: 'vidrio pastilla', textContent: 'Renombrar', onclick: () =>
        pedirNombre('Renombrar lista', l.nombre, (n) => { l.nombre = n; guardarListas(); pintar(); }) }),
      crear('button', { className: 'vidrio pastilla', textContent: 'Eliminar lista', onclick: () =>
        hoja(`¿Eliminar "${l.nombre}"?`, item('Sí, eliminar', hacer(() => {
          listas = listas.filter((x) => x !== l);
          guardarListas();
          ir('listas');
        }), true)) })),
    ps.length ? lista(ps) : crear('p', { className: 'nota', textContent: 'Añade canciones desde el botón ⋯ de cada una' }));
}
function vistaCanciones(c) {
  const criterios = {
    titulo: ['Título', (a, b) => a.titulo.localeCompare(b.titulo)],
    artista: ['Artista', (a, b) => a.artista.localeCompare(b.artista) || a.titulo.localeCompare(b.titulo)],
    nuevas: ['Nuevas', (a, b) => b.agregado - a.agregado],
    duracion: ['Duración', (a, b) => a.duracion - b.duracion],
  };
  const ps = [...pistas].sort((criterios[orden] || criterios.titulo)[1]);
  c.append(botonesDeLista(ps),
    crear('div', { className: 'filtros' }, ...Object.entries(criterios).map(([k, [n]]) => crear('button', {
      className: 'filtro vidrio' + (orden === k ? ' elegido' : ''), textContent: n,
      onclick: () => { orden = k; guardar('orden', k); pintar(); },
    }))),
    lista(ps));
}

function iniciarExtras() {
  aplicarTema(leer('tema', 'jardin'));
  aplicarFondo(leer('foto', ''));
  $('corazon').onclick = () => cola[indice] && alternarFavorita(cola[indice]);
  $('btnAjustes').onclick = menuAjustes;
  $('btnSueno').onclick = menuSueno;
  $('btnEQ').onclick = menuEQ;
  $('btnDesfase').onclick = menuLetra;
  $('btnMas').onclick = () => cola[indice] && menuCancion(cola[indice]);
  $('btnRecuerdo').onclick = () => cola[indice] && escribirRecuerdo(cola[indice]);
  $('inRespaldo').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) abrirRespaldo(f); };
  $('hoja').onclick = (e) => { if (e.target === $('hoja')) cerrarHoja(); };
  $('inFoto').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) usarFoto(f); };
  audio.addEventListener('pause', guardarSesion);
  audio.addEventListener('play', () => { aplicarEQ(); });
  let ultimoGuardado = 0;
  audio.addEventListener('timeupdate', () => {
    contar();
    revisarSueno();
    if (Date.now() - ultimoGuardado > 5000) { ultimoGuardado = Date.now(); guardarSesion(); }
  });
  addEventListener('pagehide', guardarSesion);
}

// El botón Atrás de Android cierra lo que esté encima
function atras() {
  if (!$('hoja').hidden) { cerrarHoja(); return true; }
  if ($('reproductor').classList.contains('abierto')) { abrirReproductor(false); return true; }
  if (vista.nombre !== 'inicio') { ir('inicio'); return true; }
  return false;
}

/* ---------- Perfil y bienvenida ---------- */
const TIPOS = ['Soñador/a', 'Explorador/a musical', 'Melómano/a', 'Alma tranquila'];
const leerPerfil = () => leer('perfil', { nombre: '', tipo: '', foto: '' });

function saludoDelDia(h = new Date().getHours()) {
  if (h >= 5 && h < 12) return ['Buenos días', 'Que tu mañana florezca con música'];
  if (h >= 12 && h < 19) return ['Buenas tardes', 'Una pausa para respirar y escuchar'];
  return ['Buenas noches', 'Deja que las canciones te arrullen'];
}
function avatar(perfil, clase) {
  const c = crear('span', { className: `avatar ${clase}` });
  if (perfil.foto) c.append(crear('img', { src: perfil.foto, alt: '' }));
  else if (perfil.nombre) c.textContent = [...perfil.nombre][0].toUpperCase();
  else c.append(icono('artista'));
  return c;
}

function mostrarBienvenida() {
  const p = leerPerfil();
  const [saludo, frase] = saludoDelDia();
  $('bienvenida').replaceChildren(
    avatar(p, 'gigante'),
    crear('h2', { textContent: p.nombre ? `${saludo}, ${p.nombre}` : saludo }),
    p.tipo && crear('span', { className: 'tipo', textContent: p.tipo }),
    crear('p', { textContent: frase }),
    crear('small', { textContent: 'Toca para entrar' }));
  const pantalla = $('bienvenida');
  const cerrar = () => {
    if (pantalla.classList.contains('fuera')) return;
    pantalla.classList.add('fuera');
    setTimeout(() => pantalla.remove(), 800);
    florecer();
  };
  pantalla.onclick = cerrar;
  pantalla.onkeydown = (e) => { if (e.key === 'Enter') cerrar(); };
  setTimeout(cerrar, 3200);
}
// Las secciones del inicio aparecen una tras otra
let relojFlor;
function florecer() {
  clearTimeout(relojFlor);
  $('contenido').classList.add('floreciendo');
  relojFlor = setTimeout(() => $('contenido').classList.remove('floreciendo'), 1600);
}

// Recorta la foto en cuadrado y la reduce antes de guardarla (no sale del teléfono)
async function fotoCuadrada(archivo) {
  const bmp = await createImageBitmap(archivo);
  const lado = Math.min(bmp.width, bmp.height);
  const c = Object.assign(document.createElement('canvas'), { width: 400, height: 400 });
  c.getContext('2d').drawImage(bmp, (bmp.width - lado) / 2, (bmp.height - lado) / 2, lado, lado, 0, 0, 400, 400);
  return c.toDataURL('image/jpeg', 0.85);
}

function menuPerfil(borrador = leerPerfil()) {
  const campo = (valor, ejemplo, clave) => {
    const e = crear('input', { className: 'campo', value: valor, maxLength: 30, placeholder: ejemplo });
    e.setAttribute('aria-label', ejemplo);
    e.oninput = () => (borrador[clave] = e.value);
    return e;
  };
  const tipo = campo(borrador.tipo, 'Tu tipo de usuario', 'tipo');
  const elegir = crear('input', { type: 'file', accept: 'image/*', hidden: true });
  elegir.onchange = async () => {
    const f = elegir.files[0];
    if (!f) return;
    try {
      borrador.foto = await fotoCuadrada(f);
      menuPerfil(borrador);
    } catch (e) {
      console.warn(e);
      aviso('No se pudo usar esa imagen');
    }
  };
  hoja('Mi perfil',
    crear('button', { className: 'cambiar-foto', onclick: () => elegir.click() },
      avatar(borrador, 'grande-p'), crear('span', { textContent: 'Cambiar foto' })),
    elegir,
    campo(borrador.nombre, 'Tu nombre', 'nombre'),
    tipo,
    crear('div', { className: 'filtros' }, ...TIPOS.map((t) => crear('button', {
      className: 'filtro sugerencia', textContent: t,
      onclick: () => { borrador.tipo = tipo.value = t; },
    }))),
    borrador.foto && item('Quitar foto', () => { borrador.foto = ''; menuPerfil(borrador); }),
    item('Guardar', () => {
      guardar('perfil', { nombre: borrador.nombre.trim(), tipo: borrador.tipo.trim(), foto: borrador.foto });
      cerrarHoja();
      pintar();
    }, true));
}

/* ---------- Inicio ---------- */
function carrusel(...hijos) {
  return crear('div', { className: 'carrusel' }, ...hijos);
}
function vistaInicio(c) {
  const p = leerPerfil();
  const [saludo, frase] = saludoDelDia();
  c.append(crear('div', { className: 'portal' },
    crear('button', { className: 'quien', onclick: () => menuPerfil() },
      avatar(p, 'medio'),
      crear('span', {},
        crear('b', { textContent: p.nombre || 'Crea tu perfil' }),
        crear('small', { textContent: p.tipo || 'Toca para personalizar' }))),
    crear('h2', { textContent: saludo }),
    crear('p', { textContent: frase }),
    crear('button', { className: 'pastilla primario', onclick: () => tocarAleatorio(porTitulo()) }, icono('azar'), 'Mezclar todo')));

  const vivas = plantadas().length;
  c.append(crear('button', { className: 'entrada-jardin vidrio', onclick: () => ir('jardin') }, icono('brote'),
    crear('span', {}, crear('b', { textContent: 'Tu jardín vivo' }),
      crear('small', { textContent: vivas ? `${vivas} canciones han brotado` : 'Planta tu primera canción' }))));

  c.append(crear('div', { className: 'rincones' },
    ...[['favoritas', 'Favoritas', 'corazon'], ['recientes', 'Escuchadas', 'reloj'], ['top', 'Más oídas', 'destello']]
      .map(([k, n, i]) => crear('button', { className: 'rincon vidrio', onclick: () => ir('coleccion', k) }, icono(i), n))));

  const tarjetaCancion = (items) => (x, i) =>
    tarjeta(x.titulo, x.artista, portada(x), () => reproducirLista(items, i));
  const oidas = recientesOidas().slice(0, 12);
  if (oidas.length) {
    c.append(crear('h2', { className: 'seccion', textContent: 'Vuelve a escuchar' }),
      carrusel(...oidas.map(tarjetaCancion(oidas))));
  }
  const nuevas = [...pistas].sort((a, b) => b.agregado - a.agregado);
  c.append(crear('h2', { className: 'seccion', textContent: 'Recién brotadas' }),
    carrusel(...rejillaAlbumes(nuevas.slice(0, 60)).children));
  if (listas.length) {
    c.append(crear('h2', { className: 'seccion', textContent: 'Tus listas' }),
      crear('div', { className: 'mosaicos' }, ...listas.map((l) =>
        mosaico(l.nombre, `${porIds(l.ids).length} canciones`, 'nota', () => ir('lista', l.id)))));
  }
}

/* ---------- Cápsula de recuerdos ---------- */
let notas = leer('notas', {}); // { idCancion: [{ texto, fecha }] }
const fechaLarga = (f) => new Date(f).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' });

function escribirRecuerdo(p) {
  const campo = crear('textarea', { className: 'campo', rows: 4, maxLength: 280,
    placeholder: '¿Qué te recuerda esta canción?' });
  campo.setAttribute('aria-label', 'Recuerdo');
  hoja(`Recuerdo de "${p.titulo}"`, campo,
    item('Guardar en la cápsula', () => {
      const texto = campo.value.trim();
      if (!texto) return;
      (notas[p.id] ||= []).push({ texto, fecha: Date.now() });
      guardar('notas', notas);
      cerrarHoja();
      mostrarRecuerdo(p);
      pintar();
      aviso('Recuerdo guardado', 2000);
    }, true));
  campo.focus();
}
function borrarRecuerdo(id, nota) {
  hoja('¿Borrar este recuerdo?', item('Sí, borrar', hacer(() => {
    notas[id] = (notas[id] || []).filter((n) => n !== nota);
    if (!notas[id].length) delete notas[id];
    guardar('notas', notas);
    mostrarRecuerdo(cola[indice]);
    pintar();
  }), true));
}
// La postal que aparece en el reproductor cuando vuelve a sonar
function mostrarRecuerdo(p) {
  const lista = (p && notas[p.id]) || [];
  const n = lista[lista.length - 1];
  $('postal').hidden = !n;
  if (!n) return;
  $('postal').replaceChildren(
    crear('small', { textContent: `Un recuerdo del ${fechaLarga(n.fecha)}` }),
    crear('p', { textContent: n.texto }));
}
function vistaRecuerdos(c) {
  $('titulo').textContent = 'Cápsula';
  const todos = pistas.flatMap((p) => (notas[p.id] || []).map((n) => ({ p, n })))
    .sort((a, b) => b.n.fecha - a.n.fecha);
  if (!todos.length) {
    c.append(crear('p', { className: 'nota', textContent: 'Tu cápsula está vacía. Mientras suena una canción, toca "Recuerdo".' }));
    return;
  }
  c.append(...todos.map(({ p, n }) => crear('article', { className: 'recuerdo vidrio' },
    crear('p', { textContent: n.texto }),
    crear('small', { textContent: fechaLarga(n.fecha) }),
    crear('div', { className: 'recuerdo-pie' },
      crear('button', { className: 'recuerdo-cancion', onclick: () => reproducirLista([p], 0) },
        crear('img', { src: portada(p), alt: '' }),
        crear('span', {}, crear('b', { textContent: p.titulo }), crear('small', { textContent: p.artista }))),
      crear('button', { className: 'mas', ariaLabel: 'Borrar recuerdo', onclick: () => borrarRecuerdo(p.id, n) }, icono('quitar'))))));
}

/* ---------- Jardín vivo ---------- */
const colores = new Map();
const semillaDe = (texto) => [...texto].reduce((h, x) => (Math.imul(h, 31) + x.codePointAt(0)) >>> 0, 7);
const RESERVA = [345, 18, 46, 214, 278, 6];

// Tono dominante de la carátula, aclarado para que la flor se distinga
async function colorDe(p) {
  if (colores.has(p.id)) return colores.get(p.id);
  let tono = RESERVA[semillaDe(p.id) % RESERVA.length];
  if (p.cover) {
    try {
      const bmp = await createImageBitmap(p.cover);
      const c = Object.assign(document.createElement('canvas'), { width: 20, height: 20 });
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(bmp, 0, 0, 20, 20);
      const d = g.getImageData(0, 0, 20, 20).data;
      const cubos = new Array(24).fill(0);
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], v = d[i + 1], a = d[i + 2];
        const max = Math.max(r, v, a), dif = max - Math.min(r, v, a);
        if (dif < 30) continue; // grises
        const h = max === r ? ((v - a) / dif + 6) % 6 : max === v ? (a - r) / dif + 2 : (r - v) / dif + 4;
        cubos[Math.floor(h * 4) % 24] += dif;
      }
      const mejor = Math.max(...cubos);
      if (mejor > 0) tono = cubos.indexOf(mejor) * 15 + 7;
    } catch (e) { console.warn(e); }
  }
  colores.set(p.id, tono);
  return tono;
}

function svg(tag, attrs, ...hijos) {
  const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...hijos.filter(Boolean));
  return e;
}
const etapa = (p) => {
  const n = conteo[p.id] || 0;
  if (n >= 10) return 'arbusto';
  if (n >= 3) return 'flor';
  return n || favoritas.has(p.id) ? 'brote' : 'semilla';
};
function dibujarFlor(p) {
  const e = etapa(p);
  const s = semillaDe(p.id);
  const petalos = 5 + (s % 4);
  const cabeza = e === 'brote'
    ? [svg('ellipse', { cx: 40, cy: 44, rx: 8, ry: 13, class: 'petalo' })]
    : Array.from({ length: petalos }, (_, i) => svg('ellipse', {
      cx: 40, cy: 24, rx: e === 'arbusto' ? 10 : 8, ry: e === 'arbusto' ? 18 : 14,
      class: i % 2 ? 'petalo claro' : 'petalo', transform: `rotate(${(360 / petalos) * i} 40 40)`,
    }));
  return svg('svg', { viewBox: '0 0 80 112', 'aria-hidden': 'true' },
    favoritas.has(p.id) && svg('circle', { cx: 40, cy: 40, r: 36, class: 'halo' }),
    svg('path', { d: `M40 112 Q${30 + (s % 20)} 80 40 44`, class: 'tallo' }),
    svg('path', { d: 'M39 88 Q18 86 14 70 Q34 70 39 88z', class: 'hoja-verde' }),
    e !== 'brote' && svg('path', { d: 'M41 76 Q62 74 66 58 Q46 58 41 76z', class: 'hoja-verde' }),
    ...cabeza,
    e !== 'brote' && svg('circle', { cx: 40, cy: 40, r: e === 'arbusto' ? 11 : 8, class: 'centro' }),
    notas[p.id] && svg('path', { d: 'M62 18c-6-12-16-6-8 3-10 2-6 12 4 5 1 10 11 8 6-1 10 3 12-9 2-8 6-9-3-12-4 1z', class: 'mariposa' }));
}

function momentoDelDia(h = new Date().getHours()) {
  if (h >= 5 && h < 9) return 'amanecer';
  if (h >= 9 && h < 17) return 'dia';
  if (h >= 17 && h < 20) return 'atardecer';
  return 'noche';
}
const plantadas = () => pistas.filter((p) => etapa(p) !== 'semilla')
  .sort((a, b) => semillaDe(a.id) - semillaDe(b.id));

function vistaJardin(c) {
  $('titulo').textContent = 'Tu jardín';
  const todas = plantadas();
  // Si hay muchísimas, se muestran las más escuchadas
  const vivas = todas.length > 160
    ? [...todas].sort((a, b) => (conteo[b.id] || 0) - (conteo[a.id] || 0)).slice(0, 160) : todas;
  const cielo = crear('div', { className: `pradera ${momentoDelDia()}` },
    crear('div', { className: 'astro' }),
    ...Array.from({ length: 12 }, (_, i) => {
      const luz = crear('i', { className: 'luciernaga' });
      luz.style.cssText = `left:${(i * 31) % 94}%;top:${(i * 17) % 70}%;animation-delay:-${i * 0.7}s`;
      return luz;
    }));
  const bancal = crear('div', { className: 'bancal' }, ...vivas.map((p, i) => {
    const flor = crear('button', {
      className: `flor e-${etapa(p)}`, ariaLabel: `${p.titulo}, ${p.artista}`,
      onclick: () => {
        reproducirLista(vivas, i, false);
        aviso(`${p.titulo} · escuchada ${conteo[p.id] || 0} veces`, 3000);
      },
    }, dibujarFlor(p), crear('small', { textContent: p.titulo }));
    flor.dataset.id = p.id;
    flor.classList.toggle('activa', cola[indice]?.id === p.id);
    flor.style.setProperty('--retraso', `-${(semillaDe(p.id) % 50) / 10}s`);
    colorDe(p).then((t) => flor.style.setProperty('--tono', t));
    return flor;
  }));
  cielo.append(vivas.length ? bancal : crear('p', { className: 'sin-flores',
    textContent: 'Tu jardín espera su primera flor. Escucha una canción o márcala como favorita.' }));
  c.append(
    crear('p', { className: 'nota', textContent: `${todas.length} plantadas · ${pistas.length - todas.length} semillas por descubrir` }),
    cielo,
    crear('p', { className: 'nota', textContent: 'Brote: recién escuchada. Flor: 3 veces. Gran flor: 10. Halo: favorita. Mariposa: tiene un recuerdo.' }),
    crear('button', { className: 'pastilla primario', onclick: () => {
      const dormidas = pistas.filter((p) => etapa(p) === 'semilla');
      if (!dormidas.length) return aviso('Ya no quedan semillas por descubrir');
      reproducirLista([dormidas[Math.floor(Math.random() * dormidas.length)]], 0);
    } }, icono('destello'), 'Regar una semilla'));
}

/* ---------- Respaldo ---------- */
// Los identificadores cambian entre teléfonos: se respalda por título, artista y álbum
const huella = (p) => JSON.stringify([p.titulo, p.artista, p.album]);

function crearRespaldo() {
  const porId = new Map(pistas.map((p) => [p.id, huella(p)]));
  const traducir = (ids) => ids.map((id) => porId.get(id)).filter(Boolean);
  const mapa = (objeto) => Object.fromEntries(Object.entries(objeto)
    .filter(([id]) => porId.has(id)).map(([id, v]) => [porId.get(id), v]));
  return JSON.stringify({
    app: 'cristal', version: 1, fecha: Date.now(),
    favoritas: traducir([...favoritas]),
    listas: listas.map((l) => ({ id: l.id, nombre: l.nombre, canciones: traducir(l.ids) })),
    historial: traducir(historial),
    conteo: mapa(conteo),
    notas: mapa(notas),
    perfil: leerPerfil(),
    tema: document.documentElement.dataset.tema,
    foto: leer('foto', ''),
  });
}
function guardarRespaldo() {
  const nombre = `cristal-respaldo-${new Date().toISOString().slice(0, 10)}.json`;
  const datos = crearRespaldo();
  if (nativo?.guardarArchivo) return nativo.guardarArchivo(nombre, datos);
  const url = URL.createObjectURL(new Blob([datos], { type: 'application/json' }));
  crear('a', { href: url, download: nombre }).click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function respaldoGuardado(bien) {
  aviso(bien ? 'Respaldo guardado' : 'No se pudo guardar el respaldo');
}

const esImagen = (s) => typeof s === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(s);
const comoLista = (x) => (Array.isArray(x) ? x : []);
function restaurarRespaldo(texto) {
  const r = JSON.parse(texto);
  if (r?.app !== 'cristal') throw new Error('No es un respaldo de Cristal');
  const porHuella = new Map(pistas.map((p) => [huella(p), p.id]));
  const faltan = new Set();
  const id = (h) => {
    const encontrado = porHuella.get(h);
    if (!encontrado) faltan.add(h);
    return encontrado;
  };
  const ids = (x) => comoLista(x).map(id).filter(Boolean);

  favoritas = new Set([...favoritas, ...ids(r.favoritas)]);
  for (const l of comoLista(r.listas)) {
    if (typeof l?.id !== 'string' || typeof l.nombre !== 'string') continue;
    let destino = listas.find((x) => x.id === l.id);
    if (!destino) listas.push(destino = { id: l.id, nombre: l.nombre.slice(0, 60), ids: [] });
    destino.ids = [...new Set([...destino.ids, ...ids(l.canciones)])];
  }
  historial = [...new Set([...historial, ...ids(r.historial)])].slice(0, 100);
  for (const [h, n] of Object.entries(r.conteo || {})) {
    const i = id(h);
    if (i && Number.isFinite(n)) conteo[i] = Math.max(conteo[i] || 0, n);
  }
  for (const [h, lista] of Object.entries(r.notas || {})) {
    const i = id(h);
    if (!i) continue;
    for (const n of comoLista(lista)) {
      if (typeof n?.texto !== 'string' || !Number.isFinite(n.fecha)) continue;
      notas[i] ||= [];
      if (!notas[i].some((x) => x.fecha === n.fecha)) notas[i].push({ texto: n.texto.slice(0, 280), fecha: n.fecha });
    }
  }
  guardar('favoritas', [...favoritas]);
  guardarListas();
  guardar('historial', historial);
  guardar('conteo', conteo);
  guardar('notas', notas);
  const p = r.perfil;
  if (p && (p.nombre || p.foto)) {
    guardar('perfil', { nombre: String(p.nombre || '').slice(0, 30), tipo: String(p.tipo || '').slice(0, 30),
      foto: esImagen(p.foto) ? p.foto : '' });
  }
  if (['jardin', 'noche'].includes(r.tema)) aplicarTema(r.tema);
  if (esImagen(r.foto)) { guardar('foto', r.foto); aplicarFondo(r.foto); }
  pintar();
  pintarCorazon();
  mostrarRecuerdo(cola[indice]);
  return faltan.size;
}
async function abrirRespaldo(archivo) {
  try {
    if (archivo.size > 5e6) throw new Error('Archivo demasiado grande');
    const faltan = restaurarRespaldo(await archivo.text());
    aviso(faltan ? `Restaurado. ${faltan} canciones no están en este teléfono` : 'Respaldo restaurado', 6000);
  } catch (e) {
    console.warn(e);
    aviso('Ese archivo no es un respaldo válido');
  }
}

/* ---------- Vistas ---------- */
function fila(p, lista, i, { numero = false, borrable = true } = {}) {
  const tocar = crear('button', { className: 'tocar', onclick: () => reproducirLista(lista, i) },
    numero ? crear('span', { className: 'num', textContent: p.numero || i + 1 })
      : crear('img', { src: portada(p), alt: '', loading: 'lazy' }),
    crear('span', { className: 'texto' },
      crear('b', { textContent: p.titulo }),
      crear('small', { textContent: p.artista })),
    crear('small', { textContent: tiempo(p.duracion) }));
  const f = crear('div', { className: 'fila' }, tocar,
    crear('button', { className: 'mas', ariaLabel: `Opciones de ${p.titulo}`, onclick: () => menuCancion(p, !borrable) }, icono('puntos')));
  f.dataset.id = p.id;
  f.classList.toggle('activa', cola[indice]?.id === p.id);
  return f;
}
const lista = (items, opciones) => crear('div', {}, ...items.map((p, i) => fila(p, items, i, opciones)));

function tarjeta(titulo, sub, img, onclick, redonda) {
  return crear('button', { className: 'tarjeta' + (redonda ? ' redonda' : ''), onclick },
    crear('img', { src: img, alt: '', loading: 'lazy' }),
    crear('b', { textContent: titulo }),
    crear('small', { textContent: sub }));
}
function rejillaAlbumes(items) {
  return crear('div', { className: 'rejilla' }, ...[...agrupar(items, claveAlbum)].map(([k, ps]) =>
    tarjeta(ps[0].album, ps[0].artistaAlbum, portada(ps.find((p) => p.cover)), () => ir('album', k))));
}
const porTitulo = () => [...pistas].sort((a, b) => a.titulo.localeCompare(b.titulo));
const porAlbum = () => [...pistas].sort((a, b) => a.album.localeCompare(b.album) || ordenDisco(a, b));

function ir(nombre, clave) {
  cerrarHoja();
  vista = { nombre, clave };
  pintar();
  florecer();
  scrollTo(0, 0);
}

function pintar() {
  const c = $('contenido');
  const titulos = { inicio: 'Inicio', albumes: 'Álbumes', artistas: 'Artistas', canciones: 'Canciones', listas: 'Listas', buscar: 'Buscar' };
  const seccion = { album: 'albumes', artista: 'artistas', coleccion: 'listas', lista: 'listas', jardin: 'inicio', recuerdos: 'listas' }[vista.nombre] || vista.nombre;
  document.querySelectorAll('#nav button').forEach((b) =>
    b.dataset.vista === seccion ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  $('titulo').textContent = titulos[seccion];
  $('busqueda').hidden = vista.nombre !== 'buscar';
  c.replaceChildren();

  if (!pistas.length) {
    c.append(crear('div', { className: 'vacio vidrio' },
      crear('h2', { textContent: 'Tu música, contigo' }),
      crear('p', { textContent: 'Añade tus archivos FLAC o MP3. Se guardan solo en este dispositivo.' }),
      crear('button', { className: 'pastilla primario', textContent: 'Elegir archivos', onclick: () => $('inArchivos').click() })));
    return;
  }

  if (vista.nombre === 'inicio') {
    vistaInicio(c);
  } else if (vista.nombre === 'albumes') {
    c.append(rejillaAlbumes(porAlbum()));
  } else if (vista.nombre === 'artistas') {
    const grupos = [...agrupar(porAlbum(), (p) => p.artistaAlbum)].sort((a, b) => a[0].localeCompare(b[0]));
    c.append(crear('div', { className: 'rejilla' }, ...grupos.map(([nombre, ps]) =>
      tarjeta(nombre, `${ps.length} canciones`, portada(ps.find((p) => p.cover)), () => ir('artista', nombre), true))));
  } else if (vista.nombre === 'canciones') {
    vistaCanciones(c);
  } else if (vista.nombre === 'jardin') {
    vistaJardin(c);
  } else if (vista.nombre === 'recuerdos') {
    vistaRecuerdos(c);
  } else if (vista.nombre === 'listas') {
    vistaListas(c);
  } else if (vista.nombre === 'coleccion') {
    vistaColeccion(c);
  } else if (vista.nombre === 'lista') {
    vistaLista(c);
  } else if (vista.nombre === 'album' || vista.nombre === 'artista') {
    const ps = pistas.filter((p) => vista.nombre === 'album'
      ? claveAlbum(p) === vista.clave : p.artistaAlbum === vista.clave).sort((a, b) =>
      a.album.localeCompare(b.album) || ordenDisco(a, b));
    if (!ps.length) return ir(seccion);
    const esAlbum = vista.nombre === 'album';
    $('titulo').textContent = esAlbum ? ps[0].album : vista.clave;
    c.append(crear('div', { className: 'cabecera' },
      crear('img', { src: portada(ps.find((p) => p.cover)), alt: '' }),
      crear('div', {},
        crear('p', { textContent: esAlbum ? ps[0].artistaAlbum : 'Artista' }),
        crear('small', { textContent: `${ps.length} canciones · ${Math.round(ps.reduce((s, p) => s + p.duracion, 0) / 60)} min` }),
        crear('div', { className: 'acciones' },
          crear('button', { className: 'pastilla primario', onclick: () => reproducirLista(ps, 0) }, icono('play'), 'Reproducir'),
          crear('button', { className: 'vidrio pastilla', onclick: () => {
            aleatorio = true;
            $('aleatorio').setAttribute('aria-pressed', 'true');
            reproducirLista(ps, Math.floor(Math.random() * ps.length));
          } }, icono('azar'), 'Aleatorio')))),
      lista(ps, { numero: esAlbum }));
  } else if (vista.nombre === 'buscar') {
    pintarBusqueda();
  }
}

const normal = (s) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
function pintarBusqueda() {
  const q = normal($('busqueda').value.trim());
  const c = $('contenido');
  c.replaceChildren();
  if (!q) return;
  const r = porTitulo().filter((p) => normal(`${p.titulo} ${p.artista} ${p.album}`).includes(q));
  const albumes = pistas.filter((x) => normal(`${x.album} ${x.artistaAlbum}`).includes(q));
  if (albumes.length) c.append(crear('h2', { className: 'seccion', textContent: 'Álbumes' }), rejillaAlbumes(albumes));
  if (r.length) c.append(crear('h2', { className: 'seccion', textContent: 'Canciones' }), lista(r));
  else c.append(crear('p', { className: 'nota', textContent: 'Sin resultados' }));
}

/* ---------- Letras sincronizadas ---------- */
let lineas = [], lineaActiva = -1, hayLetra = false, verLetra = true;
try { verLetra = localStorage.getItem('verLetra') !== '0'; } catch {}

// Convierte texto LRC ("[01:23.45] frase") en líneas con su segundo
function leerLRC(texto) {
  const desfase = (parseInt(texto.match(/\[offset:\s*([+-]?\d+)\]/i)?.[1]) || 0) / 1000;
  const salida = [];
  for (const linea of texto.split(/\r?\n/)) {
    const marcas = [...linea.matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g)];
    if (!marcas.length) continue;
    const frase = linea.replace(/\[[^\]]*\]|<\d+:[\d.]+>/g, '').trim() || '♪';
    for (const m of marcas) {
      salida.push({ t: Math.max(0, m[1] * 60 + Number(m[2].replace(':', '.')) - desfase), frase });
    }
  }
  return salida.sort((a, b) => a.t - b.t);
}

async function pedirJSON(url) {
  const r = await fetch(url, {
    headers: { 'Lrclib-Client': 'Cristal 1.0' },
    signal: AbortSignal.timeout?.(10000),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`LRCLIB ${r.status}`);
  return r.json();
}
async function buscarEnInternet(p) {
  if (p.artista === 'Artista desconocido') return null;
  const base = 'https://lrclib.net/api/';
  const datos = { track_name: p.titulo, artist_name: p.artista };
  const exacta = new URLSearchParams(datos);
  if (p.album !== 'Álbum desconocido') exacta.set('album_name', p.album);
  if (p.duracion >= 1) exacta.set('duration', Math.round(p.duracion));
  const r = await pedirJSON(`${base}get?${exacta}`);
  if (r?.syncedLyrics) return r.syncedLyrics;
  // Sin coincidencia exacta: aceptar solo versiones de duración casi igual
  const lista = (await pedirJSON(`${base}search?${new URLSearchParams(datos)}`)) || [];
  const parecidas = lista.filter((x) => Math.abs(x.duration - p.duracion) <= 3);
  return parecidas.find((x) => x.syncedLyrics)?.syncedLyrics
    || r?.plainLyrics || parecidas.find((x) => x.plainLyrics)?.plainLyrics || null;
}

async function cargarLetra(p, blob, miTurno) {
  pintarLetra('', 'Buscando letra…');
  let propia = '';
  try {
    const t = (await leerAudio(blob)).tags;
    propia = t.SYNCEDLYRICS || t.LYRICS || t.UNSYNCEDLYRICS || '';
  } catch (e) { console.warn(e); }
  let texto = leerLRC(propia).length ? propia : '';
  if (!texto) { try { texto = localStorage.getItem(`letra|${p.id}`) || ''; } catch {} }
  let fallo = false;
  if (!texto) {
    try {
      texto = (await buscarEnInternet(p)) || '';
      if (texto) { try { localStorage.setItem(`letra|${p.id}`, texto); } catch {} }
    } catch (e) { console.warn(e); fallo = true; }
  }
  if (miTurno !== turno) return; // ya suena otra canción
  pintarLetra(texto || propia, fallo ? 'No se pudo buscar la letra. Revisa tu conexión.' : 'No se encontró la letra');
}

function pintarLetra(texto, mensaje) {
  lineas = leerLRC(texto);
  lineaActiva = -1;
  hayLetra = !!texto.trim();
  const caja = $('letra');
  if (lineas.length) {
    caja.replaceChildren(...lineas.map((l) => crear('button', {
      className: 'linea', textContent: l.frase,
      onclick: () => { audio.currentTime = Math.max(0, l.t - desfaseLetra); audio.play().catch(() => {}); },
    })));
  } else if (hayLetra) {
    caja.replaceChildren(crear('small', { textContent: 'Letra sin tiempos: no avanza sola' }),
      crear('p', { className: 'plana', textContent: texto }));
  } else {
    caja.replaceChildren(crear('p', { className: 'estado', textContent: mensaje }));
  }
  caja.scrollTop = 0;
  mostrarLetra();
  seguirLetra();
}
function mostrarLetra() {
  $('reproductor').classList.toggle('con-letra', verLetra && hayLetra);
  $('btnLetra').setAttribute('aria-pressed', verLetra);
  const estado = $('letra').textContent;
  $('btnLetra').querySelector('span').textContent = !verLetra || hayLetra ? 'Letra'
    : estado.startsWith('Buscando') ? 'Buscando…' : estado.startsWith('No se pudo') ? 'Sin conexión' : 'Sin letra';
}
function seguirLetra() {
  if (!lineas.length) return;
  let i = -1;
  while (i + 1 < lineas.length && lineas[i + 1].t <= audio.currentTime + 0.2 + desfaseLetra) i++;
  if (i === lineaActiva) return;
  const caja = $('letra');
  caja.querySelector('.linea.actual')?.classList.remove('actual');
  lineaActiva = i;
  const el = caja.querySelectorAll('.linea')[Math.max(i, 0)];
  if (i >= 0) el.classList.add('actual');
  caja.scrollTo({ top: el.offsetTop - caja.clientHeight * 0.4, behavior: 'smooth' });
}

/* ---------- Reproducción ---------- */
function mezclar(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function reproducirLista(items, i, abrir = true) {
  colaOriginal = [...items];
  const elegida = items[i];
  cola = aleatorio ? [elegida, ...mezclar(items.filter((p) => p !== elegida))] : [...items];
  indice = cola.indexOf(elegida);
  cargar();
  if (abrir) abrirReproductor(true); // la carátula se expande al elegir una canción
}

async function cargar({ desde = 0, tocar = true } = {}) {
  const p = cola[indice];
  if (!p) return;
  const miTurno = ++turno;
  audio.pause();
  const blob = await obtenerAudio(p).catch(() => null);
  if (miTurno !== turno) return; // el usuario ya cambió de canción
  if (!blob) return aviso('No se encontró el archivo. Vuelve a importarlo.');
  if (urlAudio) URL.revokeObjectURL(urlAudio);
  urlAudio = URL.createObjectURL(blob);
  audio.src = urlAudio;
  escuchado = 0;
  ultimoT = 0;
  desfaseLetra = leer(`desfase|${p.id}`, 0);
  if (desde) audio.addEventListener('loadedmetadata', () => { if (miTurno === turno) audio.currentTime = desde; }, { once: true });
  cargarLetra(p, blob, miTurno);

  const img = portada(p);
  $('mini').hidden = false;
  $('miniPortada').src = $('repPortada').src = img;
  $('repFondo').style.backgroundImage = `url("${img}")`;
  $('miniTitulo').textContent = $('repTitulo').textContent = p.titulo;
  $('miniArtista').textContent = p.artista;
  $('repArtista').textContent = `${p.artista} — ${p.album}`;
  $('repCalidad').textContent = p.formato === 'MP3' ? 'MP3' : `FLAC · ${p.bits} bits · ${p.hz / 1000} kHz`;
  $('tTotal').textContent = tiempo(p.duracion);
  document.querySelectorAll('.fila, .flor').forEach((f) => f.classList.toggle('activa', f.dataset.id === p.id));
  pintarCola();
  enviarCaratula(p);
  pintarCorazon();
  mostrarRecuerdo(p);
  guardarSesion();

  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: p.titulo, artist: p.artista, album: p.album,
      artwork: p.cover ? [{ src: img, type: p.cover.type }] : [],
    });
  }
  if (tocar) audio.play().catch((e) => {
    if (e.name === 'NotAllowedError') aviso('Toca reproducir para empezar');
  });
}

function pintarCola() {
  const sig = cola.slice(indice + 1, indice + 31);
  $('cola').replaceChildren(...(indice < 0 || !sig.length
    ? [crear('small', { textContent: 'No hay más canciones en la cola' })]
    : sig.map((p, i) => {
      const f = fila(p, sig, i, { borrable: false });
      f.firstChild.onclick = () => { indice = cola.indexOf(p); cargar(); };
      return f;
    })));
}

function siguiente(automatico) {
  if (!cola.length) return;
  if (automatico && repetir === 'uno') { audio.currentTime = 0; return audio.play(); }
  if (indice + 1 < cola.length) indice++;
  else if (repetir !== 'no') indice = 0;
  else return;
  cargar();
}
function anterior() {
  if (audio.currentTime > 3 || indice === 0) audio.currentTime = 0;
  else { indice--; cargar(); }
}
function alternar() {
  if (audio.paused) audio.play().catch(() => {}); else audio.pause();
}
function abrirReproductor(abrir) {
  $('reproductor').classList.toggle('abierto', abrir);
  $('reproductor').inert = !abrir;
  document.body.style.overflow = abrir ? 'hidden' : '';
}

/* ---------- Eventos ---------- */
const acciones = { anterior, alternar, siguiente: () => siguiente(false) };
document.querySelectorAll('[data-accion]').forEach((b) => (b.onclick = acciones[b.dataset.accion]));
document.querySelectorAll('#nav button').forEach((b) => (b.onclick = () => {
  ir(b.dataset.vista);
  if (b.dataset.vista === 'buscar') $('busqueda').focus();
}));
$('btnArchivos').onclick = () => $('inArchivos').click();
$('btnCarpeta').onclick = () => $('inCarpeta').click();
if (!('webkitdirectory' in $('inCarpeta')) || /iPhone|iPad|Android/.test(navigator.userAgent)) $('btnCarpeta').hidden = true;
for (const id of ['inArchivos', 'inCarpeta']) {
  $(id).onchange = async (e) => { const f = [...e.target.files]; e.target.value = ''; await importar(f); };
}
// En iOS el filtro "accept" puede bloquear los .flac en la app Archivos
if (/iPhone|iPad/.test(navigator.userAgent)) $('inArchivos').removeAttribute('accept');
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer.files.length) importar(e.dataTransfer.files); });
$('busqueda').oninput = pintarBusqueda;
$('miniInfo').onclick = () => abrirReproductor(true);
$('cerrar').onclick = () => abrirReproductor(false);

$('aleatorio').onclick = () => {
  aleatorio = !aleatorio;
  $('aleatorio').setAttribute('aria-pressed', aleatorio);
  const actual = cola[indice];
  if (!actual) return;
  cola = aleatorio ? [actual, ...mezclar(colaOriginal.filter((p) => p !== actual))] : [...colaOriginal];
  indice = cola.indexOf(actual);
  pintarCola();
};
$('repetir').onclick = () => {
  repetir = { no: 'todo', todo: 'uno', uno: 'no' }[repetir];
  $('repetir').setAttribute('aria-pressed', repetir !== 'no');
  $('repetir').querySelector('sup').textContent = repetir === 'uno' ? '1' : '';
};

let arrastrando = false;
$('progreso').oninput = () => {
  arrastrando = true;
  $('tActual').textContent = tiempo(($('progreso').value / 1000) * audio.duration);
};
$('progreso').onchange = () => {
  if (audio.duration) audio.currentTime = ($('progreso').value / 1000) * audio.duration;
  arrastrando = false;
};
$('volumen').oninput = () => (audio.volume = $('volumen').value);
// iOS controla el volumen solo con los botones físicos
if (/iPhone|iPad/.test(navigator.userAgent)) document.querySelector('.volumen').hidden = true;

audio.ontimeupdate = () => {
  seguirLetra();
  const r = audio.duration ? audio.currentTime / audio.duration : 0;
  $('miniProgreso').style.width = `${r * 100}%`;
  if (!arrastrando) {
    $('progreso').value = r * 1000;
    $('tActual').textContent = tiempo(audio.currentTime);
  }
};
audio.onplay = audio.onpause = () => {
  document.querySelectorAll('.icono-play')
    .forEach((u) => u.setAttribute('href', audio.paused ? '#i-play' : '#i-pausa'));
  document.body.classList.toggle('sonando', !audio.paused);
  avisarEstado();
};
audio.onseeked = avisarEstado;
audio.onloadedmetadata = () => {
  if (Number.isFinite(audio.duration)) $('tTotal').textContent = tiempo(audio.duration);
};

/* ---------- Carátulas animadas ---------- */
function animar(si) {
  document.body.classList.toggle('animadas', si);
  $('animar').setAttribute('aria-pressed', si);
  try { localStorage.setItem('animadas', si ? '1' : '0'); } catch {}
}
$('animar').onclick = () => animar(!document.body.classList.contains('animadas'));
let preferencia = null;
try { preferencia = localStorage.getItem('animadas'); } catch {}
animar(preferencia !== '0');

$('btnLetra').onclick = () => {
  verLetra = !verLetra;
  try { localStorage.setItem('verLetra', verLetra ? '1' : '0'); } catch {}
  mostrarLetra();
  lineaActiva = -2;
  seguirLetra();
};

$('btnBuscar').hidden = !nativo;
$('btnBuscar').onclick = () => {
  try { localStorage.removeItem('ocultas'); } catch {}
  nativo.pedirPermisos(true);
  sincronizar();
};
audio.onended = () => {
  if (dormirAlFinal) { dormirAlFinal = false; return guardarSesion(); }
  siguiente(true);
};
audio.onerror = () => { if (audio.getAttribute('src')) aviso('Este navegador no pudo reproducir el archivo'); };

if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler('play', alternar);
  ms.setActionHandler('pause', alternar);
  ms.setActionHandler('previoustrack', anterior);
  ms.setActionHandler('nexttrack', () => siguiente(false));
  ms.setActionHandler('seekto', (d) => (audio.currentTime = d.seekTime));
}
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') atras();
  if (e.code === 'Space' && !e.target.closest('input, button') && cola.length) { e.preventDefault(); alternar(); }
});

(async () => {
  try {
    db = await abrirDB();
    pistas = await transaccion('readonly', (ps) => ps.getAll());
  } catch (e) {
    console.error(e);
    aviso('No se pudo abrir el almacenamiento. Sal del modo privado.', 0);
  }
  iniciarExtras();
  mostrarBienvenida();
  pintar();
  pintarCola();
  await restaurarSesion().catch((e) => console.warn(e));
  if (nativo && db) {
    await sincronizar();
    await restaurarSesion().catch((e) => console.warn(e));
    nativo.pedirPermisos(false);
  }
})();
