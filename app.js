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
    const r = indexedDB.open('cristal', 2);
    r.onupgradeneeded = () => {
      const hay = r.result.objectStoreNames;
      if (!hay.contains('pistas')) r.result.createObjectStore('pistas', { keyPath: 'id' });
      if (!hay.contains('audio')) r.result.createObjectStore('audio');
      if (!hay.contains('extra')) r.result.createObjectStore('extra');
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
  pistas = [...pistas, ...apartadas];
  apartadas = [];
  try {
    const lista = JSON.parse(json);
    const clave = (d) => `disp|${d.id}|${d.size}`;
    const presentes = new Set(lista.map(clave));
    const idas = pistas.filter((p) => p.mediaId != null && !presentes.has(p.id));
    for (const p of idas) await transaccion('readwrite', (ps) => ps.delete(p.id));
    const anteriores = new Map(idas.map((p) => [p.mediaId, p]));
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
        pista.carpeta = d.folder || '';
        if (anteriores.has(d.id)) await transferir(anteriores.get(d.id), pista);
        await transaccion('readwrite', (ps) => ps.put(pista));
        pistas.push(pista);
        n++;
      } catch (e) { console.warn(d.name, e); }
    }
    // Guardar la carpeta de las canciones que ya se conocían
    const carpetas = new Map(lista.map((d) => [clave(d), d.folder || '']));
    const sinCarpeta = pistas.filter((p) => carpetas.has(p.id) && p.carpeta !== carpetas.get(p.id));
    if (sinCarpeta.length) {
      sinCarpeta.forEach((p) => (p.carpeta = carpetas.get(p.id)));
      await transaccion('readwrite', (ps) => { sinCarpeta.forEach((p) => ps.put(p)); });
    }
    if (nuevas.length) aviso(`${n} canciones encontradas`);
    if (n || idas.length) pintar();
  } finally {
    sincronizando = false;
    const antes = pistas.length;
    repartir();
    if (antes !== pistas.length) pintar();
  }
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
  if (!nativo) return;
  if (sonidoActual && !$('ambiente').paused && audio.paused) {
    return nativo.estado(SONIDOS[sonidoActual], 'Sonidos de naturaleza', '', true, 0, 0);
  }
  if (!p) return nativo.detener();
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
  if (orden === 'play') {
    if (indice < 0 && sonidoActual) sonar(sonidoActual); else audio.play().catch(() => {});
  } else if (orden === 'pause') { audio.pause(); $('ambiente').pause(); }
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
  aviso(sinEspacio ? `Sin espacio: se guardaron ${can(nuevas)}`
    : `${can(nuevas)} añadidas${errores ? `, ${errores} con error` : ''}`, 5000);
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
  const kids = [];
  let grupo = null;
  for (const h of hijos.filter(Boolean)) {
    if (h.classList && h.classList.contains('item') && !h.classList.contains('cancelar')) {
      if (!grupo) kids.push((grupo = crear('div', { className: 'grupo' })));
      grupo.append(h);
    } else { grupo = null; kids.push(h); }
  }
  $('hojaPanel').replaceChildren(crear('span', { className: 'asa' }), crear('h3', { textContent: titulo }), ...kids,
    crear('button', { className: 'item cancelar', textContent: 'Cerrar', onclick: cerrarHoja }));
  $('hoja').hidden = false;
  $('hojaPanel').scrollTop = 0;
}
const ICONOS_ITEM = [[/^(‹|volver)/i, 'ant'], [/perfil|nombre|datos/i, 'artista'], [/person|estilo|tema|color/i, 'destello'],
  [/biblioteca|carpeta/i, 'carpeta'], [/m[aá]gic|jard[ií]n|recuerdo/i, 'brote'], [/sonido|ecualiz|volumen/i, 'ajustes'],
  [/transici/i, 'refrescar'], [/copia|respaldo/i, 'capsula'], [/tel[eé]fono|buscar|escanear/i, 'buscar'],
  [/letra|karaoke/i, 'letra'], [/favorit|coraz/i, 'corazon'], [/dormir|noche|sue[nñ]o/i, 'luna'], [/historial|reloj|temporiz/i, 'reloj'],
  [/lista|cola|siguiente|continuaci/i, 'nota'], [/album|álbum/i, 'album'], [/artista/i, 'artista'], [/quitar|eliminar|borrar|ocultar/i, 'quitar'],
  [/a[nñ]adir|agregar|nueva|crear/i, 'mas'], [/reproducir|play|aleator/i, 'play']];
const item = (texto, onclick, marcado) => {
  const volver = /^‹/.test(texto);
  const ic = (ICONOS_ITEM.find(([r]) => r.test(texto)) || [])[1];
  const b = crear('button', { className: 'item' + (marcado ? ' marcado' : '') + (volver ? ' volver' : ''), onclick });
  if (ic) b.append(crear('span', { className: 'it-ic' }, icono(ic)));
  b.append(crear('span', { className: 'it-tx', textContent: volver ? texto.replace(/^‹\s*/, '') : texto }));
  if (!volver) b.append(crear('span', { className: marcado ? 'it-ok' : 'it-flecha', textContent: marcado ? '✓' : '›' }));
  return b;
};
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
  const salir = () => abrirReproductor(false);
  hoja(p.titulo,
    item('Reproducir a continuación', hacer(() => encolar(p, true))),
    item('Añadir al final de la cola', hacer(() => encolar(p, false))),
    item(favoritas.has(p.id) ? 'Quitar de Favoritas' : 'Añadir a Favoritas', hacer(() => alternarFavorita(p))),
    item('Añadir a una lista', () => elegirLista(p)),
    enCola && item('Quitar de la cola', hacer(() => quitarDeCola(p))),
    l && item('Subir en la lista', hacer(() => mover(l, p, -1))),
    l && item('Bajar en la lista', hacer(() => mover(l, p, 1))),
    l && item('Quitar de esta lista', hacer(() => { l.ids = l.ids.filter((id) => id !== p.id); guardarListas(); pintar(); })),
    item('Ir al álbum', hacer(() => { salir(); ir('album', claveAlbum(p)); })),
    item('Ir al artista', hacer(() => { salir(); ir('artista', p.artistaAlbum); })),
    item('Más opciones…', () => menuCancionMas(p, enCola)));
}
function menuCancionMas(p, enCola) {
  hoja(p.titulo,
    item('Guardar un recuerdo', () => escribirRecuerdo(p)),
    item('Ánimo y momento', () => marcarAnimo([p], p.titulo)),
    item('Editar datos', () => editarCancion(p)),
    item('Elegir su flor', () => elegirFlor(p)),
    item('Cambiar portada', hacer(() => cambiarPortada(p))),
    item('Quitar de la biblioteca', hacer(() => borrar(p))),
    item('‹ Volver', () => menuCancion(p, enCola)));
}

/* ---------- Temporizador para dormir ---------- */
let dormirEn = 0, dormirAlFinal = false, relojDormir;
function programarSueno(minutos) {
  setTimeout(() => { ajustarVolumen(); vigilarFundido(); });
  clearTimeout(relojDormir);
  dormirAlFinal = minutos === 'fin';
  dormirSuave = 0;
  dormirEn = typeof minutos === 'number' && minutos ? Date.now() + minutos * 60000 : 0;
  if (dormirEn) relojDormir = setTimeout(revisarSueno, minutos * 60000);
  aviso(minutos ? 'Temporizador activado' : 'Temporizador desactivado', 2000);
}
// También se revisa mientras suena: en segundo plano los relojes pueden atrasarse
function revisarSueno() {
  if (dormirEn && Date.now() >= dormirEn) { dormirEn = 0; dormirSuave = 0; audio.pause(); sonar(''); ajustarVolumen(); }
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
    pintar();
  } catch (e) {
    console.warn(e);
    aviso('No se pudo usar esa imagen');
  }
}
function menuAjustes() {
  hoja('Ajustes',
    item('Personalizar', hacer(() => ir('personalizar'))),
    item('Mi perfil', () => menuPerfil()),
    item('Biblioteca', hacer(() => ir('biblioteca'))),
    item('Rincón mágico', hacer(() => ir('magia'))),
    item('Sonido y ecualizador', menuEQ),
    item(`Transiciones suaves: ${suave ? 'sí' : 'no'}`, () => {
      suave = !suave; guardar('suave', suave); ajustarVolumen(); vigilarFundido(); menuAjustes();
    }),
    item('Copia de seguridad', menuRespaldo),
    nativo && item('Música del teléfono', menuMusicaTelefono));
}
function menuRespaldo() {
  hoja('Copia de seguridad',
    item('Guardar respaldo', hacer(guardarRespaldo)),
    item('Restaurar respaldo', hacer(() => $('inRespaldo').click())),
    item('‹ Volver', menuAjustes));
}
function menuMusicaTelefono() {
  hoja('Música del teléfono',
    item('Buscar canciones nuevas', hacer(() => $('btnBuscar').onclick())),
    item('Ver carpetas', hacer(() => ir('carpetas'))),
    item('‹ Volver', menuAjustes));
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
  const hoy = (diario[claveDia()] ||= {});
  hoy[p.id] = (hoy[p.id] || 0) + 1;
  guardar('diario', diario);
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
  return crear('button', { className: 'mosaico vidrio', onclick },
    typeof nombreIcono === 'string' ? icono(nombreIcono) : nombreIcono,
    crear('span', {}, crear('b', { textContent: titulo }), crear('small', { textContent: sub })));
}
function vistaListas(c) {
  c.append(crear('div', { className: 'mosaicos' },
    ...Object.entries(COLECCIONES).map(([k, [nombre, fn]]) =>
      mosaico(nombre, `${can(fn().length)}`, k === 'favoritas' ? 'corazon' : k === 'top' ? 'destello' : 'reloj', () => ir('coleccion', k)))),
    crear('div', { className: 'mosaicos' },
      mosaico('Cápsula', `${Object.values(notas).flat().length} guardados`, 'capsula', () => ir('recuerdos'))),
    crear('h2', { className: 'seccion', textContent: 'Mis listas' }),
    crear('button', { className: 'pastilla primario', onclick: () => nuevaLista() }, icono('mas'), 'Nueva lista'),
    listas.length ? crear('div', { className: 'mosaicos' }, ...listas.map((l) =>
      mosaico(l.nombre, `${can(porIds(l.ids).length)}`, maceta(l), () => ir('lista', l.id))))
      : crear('p', { className: 'vacio-suave', textContent: 'Aún no tienes listas. Crea una para guardar tu mezcla perfecta.' }));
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
      crear('button', { className: 'vidrio pastilla', textContent: 'Decorar', onclick: () => decorarLista(l) }),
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
    orden === 'titulo' || !orden ? listaConLetras(ps) : lista(ps));
}
function listaConLetras(ps) {
  const caja = crear('div', {});
  let letra = '';
  ps.forEach((p, i) => {
    const l = (normal(p.titulo)[0] || '#').toUpperCase().replace(/[^A-Z]/, '#');
    if (l !== letra) { letra = l; caja.append(crear('div', { className: 'letra-cab', textContent: l })); }
    caja.append(fila(p, ps, i));
  });
  return caja;
}

function iniciarExtras() {
  aplicarEstilo();
  aplicarFondo(leer('foto', ''));
  const amb = $('ambiente');
  amb.onplay = amb.onpause = avisarEstado;
  amb.ontimeupdate = revisarSueno;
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
  $('btnMasOpc').onclick = menuReproductor;
  $('btnKaraoke').onclick = karaoke;
  $('btnFragmento').onclick = marcarFragmento;
  $('btnCompartir').onclick = postalCancion;
  $('btnCoche').onclick = modoCoche;
  iniciarGestos();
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
  if (!$('capa').hidden) { cerrarCapa(); return true; }
  if ($('reproductor').classList.contains('karaoke')) { karaoke(); return true; }
  if ($('reproductor').classList.contains('abierto')) { abrirReproductor(false); return true; }
  if (vista.nombre !== 'inicio') { ir('inicio'); return true; }
  return false;
}

/* ---------- Perfil y bienvenida ---------- */
const TIPOS = ['Soñador/a', 'Explorador/a musical', 'Melómano/a', 'Alma tranquila'];
const leerPerfil = () => leer('perfil', { nombre: '', tipo: '', foto: '' });

function saludoDelDia(h = new Date().getHours()) {
  const propias = estilo.saludos;
  if (h >= 5 && h < 12) return ['Buenos días', propias.dia || 'Que tu mañana florezca con música'];
  if (h >= 12 && h < 19) return ['Buenas tardes', propias.tarde || 'Una pausa para respirar y escuchar'];
  return ['Buenas noches', propias.noche || 'Deja que las canciones te arrullen'];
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
async function fotoCuadrada(archivo, tam = 400) {
  const bmp = await createImageBitmap(archivo);
  const lado = Math.min(bmp.width, bmp.height);
  const c = Object.assign(document.createElement('canvas'), { width: tam, height: tam });
  c.getContext('2d').drawImage(bmp, (bmp.width - lado) / 2, (bmp.height - lado) / 2, lado, lado, 0, 0, tam, tam);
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
  const titulo = (t) => crear('h2', { className: 'seccion', textContent: t });
  const secciones = {
    portal: () => [crear('div', { className: 'portal' },
      crear('button', { className: 'quien', onclick: () => menuPerfil() },
        avatar(p, 'medio'),
        crear('span', {},
          crear('b', { textContent: p.nombre || 'Crea tu perfil' }),
          crear('small', { textContent: p.tipo || 'Toca para personalizar' }))),
      crear('h2', { textContent: saludo }),
      crear('p', { textContent: frase }),
      crear('button', { className: 'pastilla primario', onclick: () => tocarAleatorio(porTitulo()) }, icono('azar'), 'Mezclar todo'))],
    jardin: () => {
      const vivas = plantadas().length;
      return [crear('div', { className: 'duo' },
        crear('button', { className: 'vidrio', onclick: () => ir('jardin') }, icono('brote'),
          crear('span', {}, crear('b', { textContent: 'Mi jardín' }), crear('small', { textContent: vivas ? `${vivas} flores` : 'Planta una canción' }))),
        crear('button', { className: 'vidrio', onclick: () => ir('magia') }, icono('destello'),
          crear('span', {}, crear('b', { textContent: 'Rincón' }), crear('small', { textContent: 'Mezclas y más' }))))];
    },
    semilla: () => {
      const s = semillaDelDia();
      return s ? [crear('button', { className: 'entrada-jardin vidrio semilla-dia', onclick: () => reproducirLista([s], 0) },
        crear('img', { src: portada(s), alt: '' }),
        crear('span', {}, crear('small', { textContent: 'Semilla del día' }), crear('b', { textContent: s.titulo }), crear('small', { textContent: s.artista })))] : [];
    },
    rincones: () => [crear('div', { className: 'rincones' },
      ...[['favoritas', 'Favoritas', 'corazon'], ['recientes', 'Escuchadas', 'reloj'], ['top', 'Más oídas', 'destello']]
        .map(([k, n, i]) => crear('button', { className: 'rincon vidrio', onclick: () => ir('coleccion', k) }, icono(i), n)))],
    oidas: () => {
      const oidas = recientesOidas().slice(0, 12);
      return oidas.length ? [titulo('Vuelve a escuchar'), carrusel(...oidas.map((x, i) =>
        tarjeta(x.titulo, x.artista, portada(x), () => reproducirLista(oidas, i))))] : [];
    },
    nuevas: () => {
      const nuevas = [...pistas].sort((a, b) => b.agregado - a.agregado);
      return [titulo('Recién brotadas'), carrusel(...rejillaAlbumes(nuevas.slice(0, 20)).children)];
    },
    listas: () => (listas.length ? [titulo('Tus listas'), crear('div', { className: 'mosaicos' }, ...listas.map((l) =>
      mosaico(l.nombre, `${can(porIds(l.ids).length)}`, maceta(l), () => ir('lista', l.id))))] : []),
  };
  c.append(...estilo.inicio.filter(([, visible]) => visible).flatMap(([k]) => secciones[k]?.() || []));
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
    }, true),
    item('Sellar como carta al futuro', () => {
      const texto = campo.value.trim();
      if (!texto) return aviso('Escribe primero tu carta');
      hoja('¿Cuándo se abre?', ...[[1, 'En 1 mes'], [3, 'En 3 meses'], [6, 'En 6 meses'], [12, 'En 1 año']].map(([meses, n]) => item(n, hacer(() => {
        const abre = new Date();
        abre.setMonth(abre.getMonth() + meses);
        (notas[p.id] ||= []).push({ texto, fecha: Date.now(), abre: abre.getTime() });
        guardar('notas', notas);
        pintar();
        aviso(`Carta sellada hasta el ${fechaLarga(abre)}`, 4000);
      }))));
    }));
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
const sellada = (n) => n.abre > Date.now();
function revisarCartas() {
  const abiertas = Object.values(notas).flat().filter((n) => n.abre && !sellada(n) && !n.avisada);
  if (!abiertas.length) return;
  abiertas.forEach((n) => (n.avisada = true));
  guardar('notas', notas);
  aviso('Una carta del pasado acaba de abrirse en tu cápsula', 7000);
}
// La postal que aparece en el reproductor cuando vuelve a sonar
function mostrarRecuerdo(p) {
  const lista = ((p && notas[p.id]) || []).filter((n) => !sellada(n));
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
    crear('p', { textContent: sellada(n) ? 'Carta sellada' : n.texto }),
    crear('small', { textContent: sellada(n) ? `Se abre el ${fechaLarga(n.abre)}` : fechaLarga(n.fecha) }),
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
function cabezaFlor(tipo, grande, semilla) {
  const k = grande ? 1.2 : 1;
  const c = (r, clase) => svg('circle', { cx: 40, cy: 40, r, class: clase });
  const formas = {
    margarita: () => [...corona(11 + (semilla % 3), 29, 8, 'petalo', 14), ...corona(11, 25, 7, 'petalo claro'), ...estambres(9, 'centro', 'polen')],
    rosa: () => [...corona(6, 28, 20, 'petalo'), ...corona(5, 21, 17, 'petalo claro', 36), ...corona(5, 15, 13, 'petalo'), ...corona(3, 9, 9, 'petalo claro', 20),
      svg('path', { d: 'M36 40q4-8 9-1-3 7-8 3', class: 'trazo' })],
    girasol: () => [...corona(14, 33, 7, 'amarillo', 12), ...corona(14, 28, 6.5, 'amarillo claro'), ...estambres(13, 'marron', 'semillita')],
    cerezo: () => [...corona(5, 28, 21, 'sakura'), ...corona(5, 12, 5, 'sakura-centro', 36), ...estambres(4, 'centro', 'polen')],
    lavanda: () => Array.from({ length: 19 }, (_, i) => svg('ellipse', { cx: 40 + ((i % 3) - 1) * (3 + i * 0.28), cy: 8 + i * 2.3, rx: 3.6, ry: 5, class: i % 2 ? 'violeta' : 'violeta claro', transform: `rotate(${((i % 3) - 1) * 28} ${40 + ((i % 3) - 1) * 7} ${8 + i * 2.3})` })),
    hongo: () => [svg('path', { d: 'M33 40h14l4 22q-11 4-22 0z', fill: '#fff4e2' }), svg('path', { d: 'M10 42Q12 10 40 10t30 32q-30 10-60 0z', class: 'petalo' }),
      svg('path', { d: 'M18 28q8-13 22-13', class: 'trazo' }),
      ...[[27, 28, 4], [47, 20, 5], [57, 34, 3.5], [38, 37, 3]].map(([cx, cy, r]) => svg('circle', { cx, cy, r, fill: '#fff' }))],
    cristal: () => [...corona(8, 33, 10, 'vidriado'), ...corona(8, 20, 7, 'vidriado', 22), c(6, 'brillo')],
    dorada: () => [...corona(10, 31, 10, 'oro'), ...corona(10, 22, 8, 'amarillo', 18), ...estambres(8, 'centro', 'polen')],
    lunar: () => [...corona(6, 31, 17, 'luna'), ...corona(6, 18, 9, 'luna claro', 30), svg('path', { d: 'M44 31a10 10 0 1 0 0 18 12 12 0 0 1 0-18z', fill: '#fff6b8' })],
  };
  return svg('g', { transform: `translate(40 40) scale(${k}) translate(-40 -40)` }, ...formas[tipo]());
}
function dibujarFlor(p) {
  const e = etapa(p);
  const s = semillaDe(p.id);
  const tipo = estilo.flores[p.id] || estilo.flor;
  const hojaViva = (d, nervio) => [svg('path', { d, class: 'hoja-verde' }), svg('path', { d: nervio, class: 'nervio' })];
  return svg('svg', { viewBox: '0 0 80 112', 'aria-hidden': 'true' },
    favoritas.has(p.id) && svg('circle', { cx: 40, cy: 40, r: 38, class: 'halo' }),
    svg('path', { d: `M40 112 Q${30 + (s % 20)} 80 40 44`, class: 'tallo' }),
    ...hojaViva('M38 92C24 94 10 84 8 68c16-1 28 8 30 24z', 'M38 92Q24 84 12 72'),
    ...(e === 'brote' ? [] : hojaViva('M40 80c14 2 28-8 32-24-18-1-30 8-32 24z', 'M40 80q16-8 28-20')),
    e === 'brote'
      ? svg('g', {}, petalo(24, 12, 'petalo', 0), petalo(19, 10, 'petalo claro', -22), petalo(19, 10, 'petalo claro', 22),
        svg('path', { d: 'M32 40q8 12 16 0-8 4-16 0z', class: 'hoja-verde' }))
      : cabezaFlor(tipo, e === 'arbusto', s),
    notas[p.id] && svg('path', { d: 'M66 16c-6-12-16-6-8 3-10 2-6 12 4 5 1 10 11 8 6-1 10 3 12-9 2-8 6-9-3-12-4 1z', class: 'mariposa' }));
}

function momentoDelDia(h = new Date().getHours()) {
  if (h >= 5 && h < 9) return 'amanecer';
  if (h >= 9 && h < 17) return 'dia';
  if (h >= 17 && h < 20) return 'atardecer';
  return 'noche';
}
const plantadas = () => pistas.filter((p) => etapa(p) !== 'semilla')
  .sort((a, b) => semillaDe(a.id) - semillaDe(b.id));

/* ---------- Respaldo ---------- */
// La huella original sirve aunque después edites el título en la app
const huella = (p) => p.original || JSON.stringify([p.titulo, p.artista, p.album]);
const aDataURL = (blob) => new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => ok(''); r.readAsDataURL(blob); });

async function crearRespaldo() {
  const todas = [...pistas, ...apartadas];
  const porId = new Map(todas.map((p) => [p.id, huella(p)]));
  const traducir = (ids) => ids.map((id) => porId.get(id)).filter(Boolean);
  const mapa = (obj) => Object.fromEntries(Object.entries(obj)
    .filter(([id]) => porId.has(id)).map(([id, v]) => [porId.get(id), v]));
  const portadasPropias = {}, letras = {}, desfases = {}, ediciones = {};
  for (const p of todas) {
    if (p.portadaPropia && p.cover) portadasPropias[huella(p)] = await aDataURL(p.cover);
    const letra = await letraGuardada(p.id);
    if (letra) letras[huella(p)] = letra;
    const d = leer(`desfase|${p.id}`, 0);
    if (d) desfases[huella(p)] = d;
    if (p.editado) ediciones[huella(p)] = [p.titulo, p.artista, p.album];
  }
  return JSON.stringify({
    app: 'cristal', version: 2, fecha: Date.now(),
    favoritas: traducir([...favoritas]),
    listas: listas.map((l) => ({ id: l.id, nombre: l.nombre, canciones: traducir(l.ids), maceta: l.maceta, foto: l.foto })),
    historial: traducir(historial),
    conteo: mapa(conteo),
    notas: mapa(notas),
    momentos: mapa(momentos),
    analisis: mapa(analisis),
    diario: Object.fromEntries(Object.entries(diario).map(([dia, d]) => [dia, mapa(d)])),
    arboles,
    portadas: portadasPropias, letras, desfases, ediciones,
    perfil: leerPerfil(),
    estilo: { ...estilo, flores: mapa(estilo.flores) },
    foto: leer('foto', ''),
  });
}
async function guardarRespaldo() {
  aviso('Preparando tu respaldo…', 0);
  const nombre = `cristal-respaldo-${claveDia()}.json`;
  const datos = await crearRespaldo();
  $('aviso').hidden = true;
  if (nativo?.guardarArchivo) return nativo.guardarArchivo(nombre, datos);
  const url = URL.createObjectURL(new Blob([datos], { type: 'application/json' }));
  crear('a', { href: url, download: nombre }).click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function respaldoGuardado(bien) {
  aviso(bien ? 'Archivo guardado' : 'No se pudo guardar el archivo');
}

const esImagen = (s) => typeof s === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(s);
const comoLista = (x) => (Array.isArray(x) ? x : []);
async function restaurarRespaldo(texto) {
  const r = JSON.parse(texto);
  if (r?.app !== 'cristal') throw new Error('No es un respaldo de Cristal');
  const todas = [...pistas, ...apartadas];
  const porHuella = new Map(todas.map((p) => [huella(p), p.id]));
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
    if (Object.hasOwn(MACETAS, l.maceta)) destino.maceta = l.maceta;
    if (esImagen(l.foto)) destino.foto = l.foto;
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
      if (!notas[i].some((x) => x.fecha === n.fecha)) notas[i].push({ texto: n.texto.slice(0, 280), fecha: n.fecha, ...(Number.isFinite(n.abre) && { abre: n.abre }) });
    }
  }
  for (const [h, tags] of Object.entries(objeto(r.momentos))) {
    const i = id(h);
    if (i) momentos[i] = [...new Set([...(momentos[i] || []), ...comoLista(tags).filter((t) => Object.hasOwn(ANIMOS, t))])];
  }
  for (const [h, a] of Object.entries(objeto(r.analisis))) {
    const i = id(h);
    if (i && a && typeof a === 'object' && !analisis[i]) {
      const num = (v) => (Number.isFinite(v) ? v : 0);
      analisis[i] = { v: a.v === 2 ? 2 : 1, bpm: num(a.bpm), pulso: num(a.pulso), vol: num(a.vol), din: num(a.din), brillo: num(a.brillo), menor: num(a.menor), modo: a.modo === 'menor' ? 'menor' : 'mayor',
        t: comoLista(a.t).filter((t) => MOODS_IA.includes(t)).slice(0, 2), ...(a.x && { x: 1 }) };
    }
  }
  reclasificar();
  for (const [dia, d] of Object.entries(objeto(r.diario))) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) continue;
    for (const [h, n] of Object.entries(objeto(d))) {
      const i = id(h);
      if (i && Number.isFinite(n)) { const hoy = (diario[dia] ||= {}); hoy[i] = Math.max(hoy[i] || 0, n); }
    }
  }
  for (const a of comoLista(r.arboles)) {
    if (Number.isFinite(a?.fecha) && Number.isFinite(a.minutos) && !arboles.some((x) => x.fecha === a.fecha)) arboles.push({ fecha: a.fecha, minutos: a.minutos });
  }
  for (const [h, t] of Object.entries(objeto(r.letras))) {
    const i = id(h);
    if (i && typeof t === 'string') await guardarLetra(i, t.slice(0, 50000));
  }
  for (const [h, d] of Object.entries(objeto(r.desfases))) {
    const i = id(h);
    if (i && Number.isFinite(d)) guardar(`desfase|${i}`, d);
  }
  const cambiadas = new Set();
  const porId = new Map(todas.map((x) => [x.id, x]));
  for (const [h, datos] of Object.entries(objeto(r.portadas))) {
    const pista = porId.get(id(h));
    if (pista && esImagen(datos)) {
      pista.cover = await (await fetch(datos)).blob();
      pista.portadaPropia = true;
      portadas.delete(pista.id);
      colores.delete(pista.id);
      cambiadas.add(pista);
    }
  }
  for (const [h, e] of Object.entries(objeto(r.ediciones))) {
    const pista = porId.get(id(h));
    if (pista && Array.isArray(e) && e.every((x) => typeof x === 'string')) {
      pista.original = h;
      const [titulo, artista, album] = e.map((x) => x.slice(0, 120));
      Object.assign(pista, { titulo, artista, album, artistaAlbum: artista === pista.artista ? pista.artistaAlbum : artista, editado: true });
      cambiadas.add(pista);
    }
  }
  if (cambiadas.size) await transaccion('readwrite', (ps) => { cambiadas.forEach((x) => ps.put(x)); });
  guardar('favoritas', [...favoritas]);
  guardarListas();
  guardar('historial', historial);
  guardar('conteo', conteo);
  guardar('notas', notas);
  guardar('momentos', momentos);
  guardar('analisis', analisis);
  guardar('diario', diario);
  guardar('arboles', arboles);
  const p = r.perfil;
  if (p && (p.nombre || p.foto)) {
    guardar('perfil', { nombre: String(p.nombre || '').slice(0, 30), tipo: String(p.tipo || '').slice(0, 30),
      foto: esImagen(p.foto) ? p.foto : '' });
  }
  if (r.estilo || r.tema) {
    const flores = Object.fromEntries(Object.entries(r.estilo?.flores || {}).map(([h, f]) => [id(h), f]).filter(([i]) => i));
    estilo = limpiarEstilo({ ...(r.estilo || { mundo: r.tema }), flores });
    guardar('estilo', estilo);
    aplicarEstilo();
  }
  if (esImagen(r.foto)) { guardar('foto', r.foto); aplicarFondo(r.foto); }
  pintar();
  pintarCorazon();
  mostrarRecuerdo(cola[indice]);
  return faltan.size;
}
async function abrirRespaldo(archivo) {
  try {
    if (archivo.size > 8e7) throw new Error('Archivo demasiado grande');
    const texto = await archivo.text();
    const r = JSON.parse(texto);
    if (r?.app === 'cristal-jardin') return unirJardin(r);
    const faltan = await restaurarRespaldo(texto);
    aviso(faltan ? `Restaurado. ${can(faltan)} no están en este teléfono` : 'Respaldo restaurado', 6000);
  } catch (e) {
    console.warn(e);
    aviso('Ese archivo no es un respaldo válido');
  }
}

/* ---------- Personalizar ---------- */
const OPCIONES = {
  mundo: { jardin: 'Jardín mágico', bosque: 'Bosque encantado', mar: 'Fondo del mar', estrellas: 'Cielo de estrellas', atardecer: 'Atardecer', noche: 'Noche gótica' },
  estacion: { primavera: 'Primavera', verano: 'Verano', otono: 'Otoño', invierno: 'Invierno', ninguna: 'Sin efectos' },
  color: { rosa: 'Rosa', lavanda: 'Lavanda', menta: 'Menta', cielo: 'Cielo', durazno: 'Durazno', ceniza: 'Ceniza', auto: 'Según la carátula' },
  caratula: { completa: 'Pantalla completa', vinilo: 'Vinilo', cassette: 'Cassette', polaroid: 'Polaroid' },
  barra: { enredadera: 'Enredadera', sencilla: 'Sencilla' },
  companero: { gato: 'Gatito', conejo: 'Conejo', espiritu: 'Espíritu del bosque', ninguno: 'Ninguno' },
  letraTam: { chica: 'Pequeña', mediana: 'Mediana', grande: 'Grande' },
  letraFuente: { sans: 'Redonda', magica: 'Mágica' },
  letraPos: { izquierda: 'A la izquierda', centro: 'Centrada' },
};
const TINTES = { rosa: '#ffb3c6', lavanda: '#cdb8ff', menta: '#b5e8c3', cielo: '#b3dcff', durazno: '#ffc9a3', ceniza: '#c4c1bb' };
const SECCIONES = { portal: 'Saludo', semilla: 'Semilla del día', jardin: 'Jardín y Rincón', rincones: 'Accesos rápidos', oidas: 'Vuelve a escuchar', nuevas: 'Recién brotadas', listas: 'Tus listas' };
const FLORES = { margarita: 'Margarita', rosa: 'Rosa', girasol: 'Girasol', cerezo: 'Cerezo', lavanda: 'Lavanda', hongo: 'Hongo mágico', cristal: 'Flor de cristal', dorada: 'Flor dorada', lunar: 'Flor de luna' };

// Solo se aceptan valores conocidos (también al restaurar un respaldo)
function limpiarEstilo(e = {}) {
  const limpio = {};
  for (const [k, v] of Object.entries(OPCIONES)) limpio[k] = Object.hasOwn(v, e?.[k]) ? e[k] : Object.keys(v)[0];
  const saludos = e?.saludos || {};
  limpio.saludos = Object.fromEntries(['dia', 'tarde', 'noche'].map((k) => [k, String(saludos[k] || '').slice(0, 80)]));
  const guardadas = (Array.isArray(e?.inicio) ? e.inicio : []).filter((x) => Array.isArray(x) && Object.hasOwn(SECCIONES, x[0]));
  const vistas = new Set(guardadas.map((x) => x[0]));
  limpio.inicio = [...guardadas.map((x) => [x[0], !!x[1]]),
    ...Object.keys(SECCIONES).filter((k) => !vistas.has(k)).map((k) => [k, true])];
  // Quien ya tenía la app ve lo nuevo arriba, no escondido al final
  if (guardadas.length && !vistas.has('semilla')) {
    const nuevas = limpio.inicio.filter(([k]) => k === 'semilla');
    limpio.inicio = limpio.inicio.filter((x) => !nuevas.includes(x));
    limpio.inicio.splice(1, 0, ...nuevas);
  }
  limpio.flor = Object.hasOwn(FLORES, e?.flor) ? e.flor : 'margarita';
  limpio.flores = Object.fromEntries(Object.entries(e?.flores || {}).filter(([, f]) => Object.hasOwn(FLORES, f)));
  return limpio;
}
let estilo = limpiarEstilo(leer('estilo', { mundo: leer('tema', 'jardin') }));

function aplicarEstilo() {
  const raiz = document.documentElement;
  raiz.dataset.tema = estilo.mundo === 'jardin' ? 'jardin' : 'noche';
  raiz.dataset.mundo = estilo.mundo;
  raiz.dataset.estacion = estilo.estacion;
  const rep = $('reproductor');
  Object.assign(rep.dataset, { forma: estilo.caratula, barra: estilo.barra,
    tam: estilo.letraTam, fuente: estilo.letraFuente, pos: estilo.letraPos });
  tenir(cola[indice]);
  ponerCompanero();
  lineaActiva = -2;
  seguirLetra();
}
async function tenir(p) {
  let color = TINTES[estilo.color];
  if (!color) color = p ? `hsl(${await colorDe(p)} 85% 80%)` : TINTES.rosa;
  if (estilo.color === 'auto' && p !== cola[indice]) return;
  document.documentElement.style.setProperty('--tinte', color);
}
function elegir(clave, valor) {
  estilo[clave] = valor;
  guardar('estilo', estilo);
  aplicarEstilo();
  pintar();
}

/* --- Compañero (dibujos propios) --- */
const svgDesdeTexto = (t) => document.importNode(new DOMParser().parseFromString(t, 'image/svg+xml').documentElement, true);
// Compañeros ilustrados: cada uno con pelaje en degradado, sombras, brillo en los ojos y animaciones propias
function dibujoCompanero(tipo, u = 'a') {
  const X = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 140" aria-hidden="true"';
  const corazon = '<g class="c-corazon"><path d="M100 22c-3-7-14-4-9 5l9 9 9-9c5-9-6-12-9-5z" fill="#ff6f91" stroke="#fff" stroke-width="1.2"/></g>';
  const bigotes = (c) => `<g stroke="${c}" stroke-width="1" stroke-linecap="round" fill="none" opacity=".6"><path d="M42 66L20 61M42 69L19 70M43 72L23 78"/><path d="M78 66L100 61M78 69L101 70M77 72L97 78"/></g>`;
  const mejillas = (y, c) => `<ellipse cx="31" cy="${y}" rx="7" ry="4" fill="${c}" opacity=".42"/><ellipse cx="89" cy="${y}" rx="7" ry="4" fill="${c}" opacity=".42"/>`;
  const felizOjos = (y) => `<g class="c-feliz" fill="none" stroke="#3b2418" stroke-width="2.6" stroke-linecap="round"><path d="M34 ${y}Q42 ${y - 9} 50 ${y}"/><path d="M70 ${y}Q78 ${y - 9} 86 ${y}"/></g>`;
  if (tipo === 'gato') return svgDesdeTexto(`<svg ${X}><defs>
    <linearGradient id="pe${u}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffcd96"/><stop offset="1" stop-color="#ee9650"/></linearGradient>
    <radialGradient id="ca${u}" cx=".5" cy=".3" r=".75"><stop offset="0" stop-color="#ffdcb4"/><stop offset="1" stop-color="#f09f58"/></radialGradient>
    <linearGradient id="vi${u}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff8ea"/><stop offset="1" stop-color="#ffe1bb"/></linearGradient>
    <radialGradient id="ir${u}" cx=".5" cy=".3" r=".85"><stop offset="0" stop-color="#d3f99f"/><stop offset=".6" stop-color="#6cc267"/><stop offset="1" stop-color="#2f8650"/></radialGradient>
    <radialGradient id="so${u}"><stop offset="0" stop-color="#2a1a10" stop-opacity=".38"/><stop offset="1" stop-color="#2a1a10" stop-opacity="0"/></radialGradient></defs>
    <ellipse cx="60" cy="134" rx="40" ry="7" fill="url(#so${u})"/>
    <g class="c-cola"><path d="M84 121C113 125 121 96 104 82" fill="none" stroke="#c9722f" stroke-width="13" stroke-linecap="round"/><path d="M84 121C113 125 121 96 104 82" fill="none" stroke="url(#pe${u})" stroke-width="10.500" stroke-linecap="round"/><path d="M90 122C112 121 117 100 107 86" fill="none" stroke="#b9621f" stroke-width="10" stroke-dasharray="3 8" opacity=".45"/><circle cx="104" cy="82" r="5.600" fill="#fff3df"/></g>
    <g class="c-cuerpo"><path d="M60 66C34 66 24 92 28 116C30 129 44 136 60 136C76 136 90 129 92 116C96 92 86 66 60 66Z" fill="url(#pe${u})" stroke="#b9621f" stroke-opacity=".3" stroke-width="1"/>
      <path d="M30 92q7 2 10 8M29 104q8 1 12 7M31 117q6 0 10 4M90 92q-7 2-10 8M91 104q-8 1-12 7M89 117q-6 0-10 4" stroke="#c9722f" stroke-width="3" stroke-linecap="round" fill="none" opacity=".5"/>
      <path d="M60 80C48 80 41 97 43 116C44 126 52 133 60 133C68 133 76 126 77 116C79 97 72 80 60 80Z" fill="url(#vi${u})"/>
      <rect x="40" y="106" width="15" height="26" rx="7.500" fill="url(#vi${u})" stroke="#b9621f" stroke-opacity=".25"/><rect x="65" y="106" width="15" height="26" rx="7.500" fill="url(#vi${u})" stroke="#b9621f" stroke-opacity=".25"/>
      <ellipse cx="47.500" cy="132" rx="10" ry="5.600" fill="#fff3df" stroke="#b9621f" stroke-opacity=".3"/><ellipse cx="72.500" cy="132" rx="10" ry="5.600" fill="#fff3df" stroke="#b9621f" stroke-opacity=".3"/>
      <path d="M44 130v3M48 130.500v3M51.500 130v3M68.500 130v3M72.500 130.500v3M76 130v3" stroke="#c9722f" stroke-width="1" stroke-linecap="round" opacity=".6"/></g>
    <g class="c-cabeza"><g class="c-oreja-i"><path d="M26 48L21 13Q21 6 28 9L53 28Z" fill="url(#pe${u})" stroke="#b9621f" stroke-opacity=".35"/><path d="M30 39L28 20L45 30Z" fill="#f48fa5"/><path d="M30 39L28 20L36 24Z" fill="#fff" opacity=".25"/></g>
      <g class="c-oreja-d"><path d="M94 48L99 13Q99 6 92 9L67 28Z" fill="url(#pe${u})" stroke="#b9621f" stroke-opacity=".35"/><path d="M90 39L92 20L75 30Z" fill="#f48fa5"/></g>
      <path d="M60 24C36 24 17 38 17 56C17 74 37 85 60 85C83 85 103 74 103 56C103 38 84 24 60 24Z" fill="url(#ca${u})" stroke="#b9621f" stroke-opacity=".3"/>
      <path d="M18 58L9 62L19 68ZM102 58L111 62L101 68Z" fill="#f09f58"/>
      <path d="M60 28v10M51 29.500l1.800 8M69 29.500l-1.800 8" stroke="#c9722f" stroke-width="2.600" stroke-linecap="round" opacity=".7"/>
      <ellipse cx="60" cy="68" rx="16" ry="11.500" fill="#fff3df"/>
      <g class="c-ojo"><ellipse cx="42" cy="52" rx="8.600" ry="9.800" fill="#fffdf6" stroke="#6b3a1c" stroke-opacity=".5" stroke-width=".8"/><ellipse cx="43" cy="53" rx="6.400" ry="8" fill="url(#ir${u})"/><ellipse cx="43" cy="53" rx="3" ry="6" fill="#1b1a26"/><circle cx="40.500" cy="49" r="2.500" fill="#fff"/><circle cx="45.500" cy="57.500" r="1.200" fill="#fff" opacity=".85"/><path d="M33 46.500Q42 40 51 46.500" fill="none" stroke="#5a2f14" stroke-width="1.800" stroke-linecap="round"/></g>
      <g class="c-ojo"><ellipse cx="78" cy="52" rx="8.600" ry="9.800" fill="#fffdf6" stroke="#6b3a1c" stroke-opacity=".5" stroke-width=".8"/><ellipse cx="77" cy="53" rx="6.400" ry="8" fill="url(#ir${u})"/><ellipse cx="77" cy="53" rx="3" ry="6" fill="#1b1a26"/><circle cx="74.500" cy="49" r="2.500" fill="#fff"/><circle cx="79.500" cy="57.500" r="1.200" fill="#fff" opacity=".85"/><path d="M69 46.500Q78 40 87 46.500" fill="none" stroke="#5a2f14" stroke-width="1.800" stroke-linecap="round"/></g>
      ${felizOjos(53)}${mejillas(68, '#ff7f9f')}
      <path d="M55.500 61Q60 57.500 64.500 61Q62.500 66 60 66Q57.500 66 55.500 61Z" fill="#f2849f" stroke="#c4566f" stroke-width=".6"/><path d="M60 66v3.500M60 69.500Q55 74 50.500 70.500M60 69.500Q65 74 69.500 70.500" fill="none" stroke="#8a4b3a" stroke-width="1.600" stroke-linecap="round"/>
      ${bigotes('#7a4a2a')}</g>${corazon}</svg>`);
  if (tipo === 'conejo') return svgDesdeTexto(`<svg ${X}><defs>
    <linearGradient id="pe${u}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#eadbe4"/></linearGradient>
    <radialGradient id="ca${u}" cx=".5" cy=".3" r=".8"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#ecdde6"/></radialGradient>
    <linearGradient id="oi${u}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffd2de"/><stop offset="1" stop-color="#f6a3ba"/></linearGradient>
    <radialGradient id="so${u}"><stop offset="0" stop-color="#3a2a35" stop-opacity=".32"/><stop offset="1" stop-color="#3a2a35" stop-opacity="0"/></radialGradient></defs>
    <ellipse cx="60" cy="134" rx="42" ry="7" fill="url(#so${u})"/>
    <g class="c-cola"><circle cx="97" cy="120" r="11" fill="url(#pe${u})" stroke="#cdb6c4" stroke-width="1"/><circle cx="92" cy="115" r="5" fill="#fff" opacity=".8"/><circle cx="101" cy="124" r="4" fill="#fff" opacity=".7"/></g>
    <g class="c-cuerpo"><path d="M60 70C36 70 26 94 30 116C32 129 45 136 60 136C75 136 88 129 90 116C94 94 84 70 60 70Z" fill="url(#pe${u})" stroke="#cdb6c4" stroke-width="1"/>
      <path d="M60 82C49 82 43 98 45 116C46 125 53 132 60 132C67 132 74 125 75 116C77 98 71 82 60 82Z" fill="#fff"/>
      <ellipse cx="34" cy="132" rx="15" ry="6.500" fill="url(#pe${u})" stroke="#cdb6c4"/><ellipse cx="86" cy="132" rx="15" ry="6.500" fill="url(#pe${u})" stroke="#cdb6c4"/>
      <rect x="42" y="106" width="14" height="26" rx="7" fill="#fff" stroke="#cdb6c4"/><rect x="64" y="106" width="14" height="26" rx="7" fill="#fff" stroke="#cdb6c4"/>
      <path d="M46 129v3M49.500 129.500v3M68 129.500v3M71.500 129v3" stroke="#d3b8c6" stroke-width="1" stroke-linecap="round"/></g>
    <g class="c-cabeza"><g class="c-oreja-i"><path d="M44 42C32 26 29 6 38 3C49 0 55 18 55 42Z" fill="url(#pe${u})" stroke="#cdb6c4" stroke-width="1"/><path d="M45 38C38 26 36 11 40 8C46 6 50 21 50 38Z" fill="url(#oi${u})"/></g>
      <g class="c-oreja-d"><path d="M76 42C88 26 91 6 82 3C71 0 65 18 65 42Z" fill="url(#pe${u})" stroke="#cdb6c4" stroke-width="1"/><path d="M75 38C82 26 84 11 80 8C74 6 70 21 70 38Z" fill="url(#oi${u})"/></g>
      <path d="M60 32C38 32 23 46 23 62C23 77 39 87 60 87C81 87 97 77 97 62C97 46 82 32 60 32Z" fill="url(#ca${u})" stroke="#cdb6c4" stroke-width="1"/>
      <g class="c-flor-o"><g transform="translate(47 40)"><circle cx="0" cy="-4" r="3.400" fill="#ff9fbd"/><circle cx="3.800" cy="-1.200" r="3.400" fill="#ff9fbd"/><circle cx="2.400" cy="3.300" r="3.400" fill="#ff9fbd"/><circle cx="-2.400" cy="3.300" r="3.400" fill="#ff9fbd"/><circle cx="-3.800" cy="-1.200" r="3.400" fill="#ff9fbd"/><circle cx="0" cy="0" r="2.300" fill="#ffe27a"/></g></g>
      <g class="c-ojo"><ellipse cx="44" cy="60" rx="5.600" ry="6.800" fill="#3a2735"/><ellipse cx="44" cy="60" rx="5.600" ry="6.800" fill="none" stroke="#1d121b" stroke-width=".8"/><circle cx="42.200" cy="57.200" r="2.300" fill="#fff"/><circle cx="46" cy="63" r="1.100" fill="#fff" opacity=".8"/></g>
      <g class="c-ojo"><ellipse cx="76" cy="60" rx="5.600" ry="6.800" fill="#3a2735"/><ellipse cx="76" cy="60" rx="5.600" ry="6.800" fill="none" stroke="#1d121b" stroke-width=".8"/><circle cx="74.200" cy="57.200" r="2.300" fill="#fff"/><circle cx="78" cy="63" r="1.100" fill="#fff" opacity=".8"/></g>
      ${felizOjos(61)}${mejillas(71, '#ff93b0')}
      <path d="M56.500 68Q60 65 63.500 68Q62 72 60 72Q58 72 56.500 68Z" fill="#f4829f" stroke="#c4566f" stroke-width=".6"/><path d="M60 72v3M60 75Q56 79 52 76M60 75Q64 79 68 76" fill="none" stroke="#9a6b80" stroke-width="1.500" stroke-linecap="round"/>
      <rect x="57" y="77" width="3" height="4.600" rx="1" fill="#fff" stroke="#d3b8c6" stroke-width=".7"/><rect x="60.200" y="77" width="3" height="4.600" rx="1" fill="#fff" stroke="#d3b8c6" stroke-width=".7"/>
      ${bigotes('#a98a9a')}</g>${corazon}</svg>`);
  // Espíritu del bosque: pequeño kodama luminoso con un brote en la cabeza
  return svgDesdeTexto(`<svg ${X}><defs>
    <radialGradient id="au${u}"><stop offset="0" stop-color="#e8ffe9" stop-opacity=".75"/><stop offset="1" stop-color="#e8ffe9" stop-opacity="0"/></radialGradient>
    <linearGradient id="cu${u}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset=".55" stop-color="#dcf8e6"/><stop offset="1" stop-color="#bfeed3" stop-opacity=".55"/></linearGradient>
    <linearGradient id="ho${u}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#b6ec80"/><stop offset="1" stop-color="#4aa65a"/></linearGradient></defs>
    <circle class="c-aura" cx="60" cy="78" r="56" fill="url(#au${u})"/>
    <g class="c-cuerpo"><g transform="translate(0 8)"><path d="M60 22C33 22 22 50 24 80C25 100 20 116 13 126Q23 121 30 129Q38 119 46 129Q53 120 60 129Q67 120 74 129Q82 119 90 129Q97 121 107 126C100 116 95 100 96 80C98 50 87 22 60 22Z" fill="url(#cu${u})" stroke="#9fd8b6" stroke-width="1" stroke-opacity=".8"/>
      <ellipse cx="34" cy="96" rx="8" ry="5" fill="#8fcf8f" opacity=".35"/><ellipse cx="88" cy="104" rx="7" ry="4" fill="#8fcf8f" opacity=".3"/><ellipse cx="40" cy="108" rx="5" ry="3" fill="#8fcf8f" opacity=".3"/>
      <path d="M33 58C38 36 54 30 66 34" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" opacity=".8"/>
      <ellipse cx="22" cy="84" rx="7" ry="9" fill="url(#cu${u})" stroke="#9fd8b6" stroke-width=".8" transform="rotate(14 22 84)"/><ellipse cx="98" cy="84" rx="7" ry="9" fill="url(#cu${u})" stroke="#9fd8b6" stroke-width=".8" transform="rotate(-14 98 84)"/>
      <g class="c-ojo"><ellipse cx="46" cy="64" rx="6.400" ry="8.400" fill="#26352f"/><circle cx="43.800" cy="60.500" r="2.700" fill="#fff"/><circle cx="48.500" cy="68" r="1.200" fill="#fff" opacity=".85"/></g>
      <g class="c-ojo"><ellipse cx="74" cy="64" rx="6.400" ry="8.400" fill="#26352f"/><circle cx="71.800" cy="60.500" r="2.700" fill="#fff"/><circle cx="76.500" cy="68" r="1.200" fill="#fff" opacity=".85"/></g>
      <g class="c-feliz" fill="none" stroke="#26352f" stroke-width="2.600" stroke-linecap="round"><path d="M39 66Q46 57 53 66"/><path d="M67 66Q74 57 81 66"/></g>
      <ellipse cx="35" cy="76" rx="6.500" ry="3.800" fill="#ff9fb5" opacity=".5"/><ellipse cx="85" cy="76" rx="6.500" ry="3.800" fill="#ff9fb5" opacity=".5"/>
      <path d="M55.500 78Q60 84 64.500 78" fill="none" stroke="#26352f" stroke-width="1.800" stroke-linecap="round"/></g></g>
    <g class="c-brote"><path d="M60 31Q58 20 64 12" fill="none" stroke="#5bb064" stroke-width="2.600" stroke-linecap="round"/>
      <path d="M63 14C68 3 82 3 86 10C80 18 68 19 63 14Z" fill="url(#ho${u})" stroke="#3e8f4d" stroke-width=".8"/><path d="M65 14Q74 10 83 10" stroke="#e2ffc9" stroke-width=".9" fill="none"/>
      <path d="M59 22C52 14 42 15 38 21C43 28 54 28 59 22Z" fill="url(#ho${u})" stroke="#3e8f4d" stroke-width=".8"/><path d="M57 22Q48 20 41 21" stroke="#e2ffc9" stroke-width=".9" fill="none"/></g>
    <circle class="c-luz l1" cx="16" cy="40" r="2.600" fill="#fff9b0"/><circle class="c-luz l2" cx="106" cy="52" r="2.200" fill="#fff9b0"/><circle class="c-luz l3" cx="100" cy="22" r="1.800" fill="#e8ffe9"/>${corazon}</svg>`);
}
const FRASES = ['¡Qué buena canción!', 'Tu jardín se ve precioso hoy', '¿Bailamos?', 'Me gusta escuchar contigo', 'Respira hondo y disfruta', '¡Mira cuántas flores!', 'Esta me encanta'];
function ponerCompanero() {
  for (const id of ['companero', 'companeroRep']) {
    const b = $(id);
    b.hidden = estilo.companero === 'ninguno';
    b.dataset.tipo = estilo.companero;
    b.replaceChildren(dibujoCompanero(estilo.companero, id));
    b.onclick = () => {
      const s = b.firstChild;
      s.classList.add('feliz');
      clearTimeout(b.calma);
      b.calma = setTimeout(() => s.classList.remove('feliz'), 1700);
      aviso(FRASES[Math.floor(Math.random() * FRASES.length)], 2500);
    };
  }
}

/* ---------- Enredadera realista para la barra de progreso ---------- */
const vidY = (x) => 20 + 7 * Math.sin(x / 23) + 3 * Math.sin(x / 8.5 + 1);
function enredadera(ancho, viva) {
  let sem = 11;
  const azar = () => (sem = (sem * 16807) % 2147483647) / 2147483647;
  const f = (n) => n.toFixed(1);
  const alto = 40;
  // Tallo con grosor que se afina hacia la punta
  const sup = [], inf = [];
  for (let x = 0; x <= ancho; x += 3) {
    const dy = vidY(x + 3) - vidY(x), len = Math.hypot(3, dy), g = (2.9 - 1.3 * (x / ancho)) / 2;
    sup.push(`${f(x + (-dy / len) * g)} ${f(vidY(x) + (3 / len) * g)}`);
    inf.push(`${f(x - (-dy / len) * g)} ${f(vidY(x) - (3 / len) * g)}`);
  }
  const tallo = `M${sup.join('L')}L${inf.reverse().join('L')}Z`;
  const linea = (() => { let d = ''; for (let x = 0; x <= ancho; x += 3) d += `${x ? 'L' : 'M'}${f(x)} ${f(vidY(x) - 0.6)}`; return d; })();
  let hojas = '', zarcillos = '', flores = '';
  let lado = 1;
  for (let x = 14, k = 0; x < ancho - 8; x += 17 + azar() * 12, k++) {
    lado = -lado;
    const y = vidY(x), a = Math.atan2(vidY(x + 3) - vidY(x), 3) * 180 / Math.PI;
    const L = 10 + azar() * 6 + Math.sin((x / ancho) * Math.PI) * 3, w = L * 0.42;
    const giro = a + lado * (52 + azar() * 22);
    const forma = `M0 0C${f(L * 0.22)} ${f(-w)} ${f(L * 0.7)} ${f(-w * 0.95)} ${f(L)} 0C${f(L * 0.7)} ${f(w * 0.95)} ${f(L * 0.22)} ${f(w)} 0 0Z`;
    if (viva) {
      hojas += `<g transform="translate(${f(x)} ${f(y)}) rotate(${f(giro)})"><path d="${forma}" transform="translate(.8 1.2)" fill="#0b3a1a" opacity=".22"/><path d="${forma}" fill="url(#vh${k % 2})" stroke="#2f7a3c" stroke-width=".5"/><path d="M0 0L${f(L * 0.92)} 0M${f(L * 0.3)} 0L${f(L * 0.55)} ${f(-w * 0.62)}M${f(L * 0.3)} 0L${f(L * 0.55)} ${f(w * 0.62)}M${f(L * 0.55)} 0L${f(L * 0.78)} ${f(-w * 0.45)}M${f(L * 0.55)} 0L${f(L * 0.78)} ${f(w * 0.45)}" stroke="#d6f6a8" stroke-width=".5" fill="none" opacity=".8"/></g>`;
    } else hojas += `<path d="${forma}" transform="translate(${f(x)} ${f(y)}) rotate(${f(giro)})" fill="#ffffff30"/>`;
    if (k % 3 === 1) {
      const gz = a - lado * (70 + azar() * 20), s = 0.8 + azar() * 0.5;
      zarcillos += `<path transform="translate(${f(x + 4)} ${f(vidY(x + 4))}) rotate(${f(gz)}) scale(${f(s)})" d="M0 0q5-7 11-4q5 3 1 7q-4 3-6-1q-1-3 2-3" fill="none" stroke="${viva ? '#5fa653' : '#ffffff44'}" stroke-width="1.100" stroke-linecap="round"/>`;
    }
    if (k % 5 === 3) {
      const fx = x + 9, fy = vidY(fx) + lado * -9;
      if (viva) {
        flores += `<path d="M${f(fx)} ${f(vidY(fx))}Q${f(fx + lado * 2)} ${f((vidY(fx) + fy) / 2)} ${f(fx)} ${f(fy)}" stroke="#4f9a4a" stroke-width="1" fill="none"/><g transform="translate(${f(fx)} ${f(fy)}) rotate(${f(azar() * 70)})">${[0, 72, 144, 216, 288].map((r) => `<ellipse cx="0" cy="-3.100" rx="2" ry="3.100" fill="url(#vf)" transform="rotate(${r})"/>`).join('')}<circle r="1.600" fill="#ffd95a"/></g>`;
      } else flores += `<ellipse cx="${f(fx)}" cy="${f(fy)}" rx="1.800" ry="2.800" fill="#ffffff44"/>`;
    }
  }
  const defs = viva ? `<defs><linearGradient id="vt" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8ccb6a"/><stop offset=".5" stop-color="#4f9a4a"/><stop offset="1" stop-color="#36713a"/></linearGradient>
    <linearGradient id="vh0" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#4f9a4a"/><stop offset="1" stop-color="#a6e07a"/></linearGradient>
    <linearGradient id="vh1" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#3f8a47"/><stop offset="1" stop-color="#8fd16c"/></linearGradient>
    <radialGradient id="vf" cx=".5" cy=".8" r=".9"><stop offset="0" stop-color="#ff8fb1"/><stop offset="1" stop-color="#ffd6e3"/></radialGradient></defs>` : '';
  return svgDesdeTexto(`<svg xmlns="http://www.w3.org/2000/svg" class="${viva ? 'vid-viva' : 'vid-seca'}" viewBox="0 0 ${ancho} ${alto}" aria-hidden="true">${defs}
    ${zarcillos}<path d="${tallo}" fill="${viva ? 'url(#vt)' : '#ffffff40'}"/>${viva ? `<path d="${linea}" stroke="#d6f6a8" stroke-width=".7" fill="none" opacity=".55"/>` : ''}${hojas}${flores}</svg>`);
}
function armarEnredadera() {
  const b = $('barraViva');
  const w = Math.round(b.clientWidth) || 320;
  if (Number(b.dataset.w) === w) return;
  b.dataset.w = w;
  b.querySelectorAll(':scope > svg').forEach((s) => s.remove());
  b.prepend(enredadera(w, false), enredadera(w, true));
}
addEventListener('resize', () => armarEnredadera());

/* --- Sonidos de naturaleza: se crean en el teléfono --- */
const SONIDOS = { lluvia: 'Lluvia', grillos: 'Grillos', arroyo: 'Arroyo' };
let sonidoActual = '';
function crearSonido(tipo) {
  const hz = 22050, largo = hz * 12, mezcla = hz;
  const x = new Float32Array(largo + mezcla);
  let a = 0, b = 0;
  for (let i = 0; i < x.length; i++) {
    const t = i / hz, r = Math.random() * 2 - 1;
    if (tipo === 'lluvia') {
      a += 0.35 * (r - a);
      x[i] = a * 0.35 + (Math.random() < 0.0015 ? r * 0.5 : 0);
    } else if (tipo === 'arroyo') {
      a += 0.12 * (r - a);
      b += 0.02 * (a - b);
      x[i] = (a - b) * (0.7 + 0.2 * Math.sin(t * 2.1) + 0.15 * Math.sin(t * 7.3));
    } else {
      a += 0.02 * (r - a);
      const canto = (f, ritmo, fase) => {
        const c = (t * ritmo + fase) % 1;
        return c < 0.35 && Math.sin(t * 2 * Math.PI * 28) > 0 ? Math.sin(t * 2 * Math.PI * f) * Math.sin((c / 0.35) * Math.PI) : 0;
      };
      x[i] = a * 0.15 + canto(4300, 1.25, 0) * 0.16 + canto(3850, 0.75, 0.4) * 0.09;
    }
  }
  // Fundir el final con el principio para que la repetición no se note
  for (let i = 0; i < mezcla; i++) x[i] = x[i] * (i / mezcla) + x[largo + i] * (1 - i / mezcla);
  const v = new DataView(new ArrayBuffer(44 + largo * 2));
  const txt = (p, s) => [...s].forEach((c, i) => v.setUint8(p + i, c.charCodeAt(0)));
  txt(0, 'RIFF'); v.setUint32(4, 36 + largo * 2, true); txt(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, hz, true); v.setUint32(28, hz * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  txt(36, 'data'); v.setUint32(40, largo * 2, true);
  for (let i = 0; i < largo; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x[i])) * 32767, true);
  return new Blob([v], { type: 'audio/wav' });
}
function sonar(tipo) {
  const amb = $('ambiente');
  if (!tipo) { sonidoActual = ''; amb.pause(); return; }
  if (tipo !== sonidoActual) {
    if (amb.src) URL.revokeObjectURL(amb.src);
    amb.src = URL.createObjectURL(crearSonido(tipo));
    sonidoActual = tipo;
  }
  amb.volume = leer('volumenAmbiente', 0.4);
  amb.play().catch(() => aviso('No se pudo reproducir el sonido'));
}

/* --- Logros --- */
const totalOidas = () => Object.values(conteo).reduce((s, n) => s + n, 0);
const LOGROS = [
  ['Primera semilla', 'Escucha una canción', () => totalOidas(), 1],
  ['Manos verdes', '10 canciones plantadas: desbloquea la flor de cristal', () => plantadas().length, 10, 'cristal'],
  ['Corazón floreciente', '5 favoritas: desbloquea la flor dorada', () => favoritas.size, 5, 'dorada'],
  ['Alma melómana', '100 reproducciones: desbloquea la flor de luna', () => totalOidas(), 100, 'lunar'],
  ['Cápsula del tiempo', 'Guarda 3 recuerdos', () => Object.values(notas).flat().length, 3],
  ['Bosque entero', '50 canciones plantadas', () => plantadas().length, 50],
];
const logrados = () => LOGROS.filter(([, , valor, meta]) => valor() >= meta);
const florLibre = (f) => !LOGROS.some((l) => l[4] === f) || logrados().some((l) => l[4] === f);

function elegirFlor(p) {
  const actual = p ? estilo.flores[p.id] : estilo.flor;
  hoja(p ? `La flor de "${p.titulo}"` : 'Tu flor',
    ...Object.entries(FLORES).map(([k, n]) => item(florLibre(k) ? n : `${n} (bloqueada)`, () => {
      if (!florLibre(k)) return aviso('Se desbloquea con un logro');
      if (p) estilo.flores[p.id] = k; else estilo.flor = k;
      cerrarHoja();
      elegir('flores', estilo.flores);
    }, actual === k)),
    p && item('Usar mi flor de siempre', () => { delete estilo.flores[p.id]; cerrarHoja(); elegir('flores', estilo.flores); }));
}

/* --- Portadas y macetas --- */
function pedirImagen(listo) {
  const entrada = crear('input', { type: 'file', accept: 'image/*' });
  entrada.onchange = async () => {
    const f = entrada.files[0];
    if (!f) return;
    try { await listo(await fotoCuadrada(f, 900)); } catch (e) { console.warn(e); aviso('No se pudo usar esa imagen'); }
  };
  entrada.click();
  pedirImagen.entrada = entrada; // evita que se descarte mientras se elige
}
function cambiarPortada(p) {
  pedirImagen(async (datos) => {
    p.cover = await (await fetch(datos)).blob();
    p.portadaPropia = true;
    await transaccion('readwrite', (ps) => ps.put(p));
    if (portadas.has(p.id)) URL.revokeObjectURL(portadas.get(p.id));
    portadas.delete(p.id);
    colores.delete(p.id);
    if (cola[indice] === p) {
      const img = portada(p);
      $('miniPortada').src = $('repPortada').src = img;
      $('repFondo').style.backgroundImage = `url("${img}")`;
      enviarCaratula(p);
      tenir(p);
    }
    pintar();
    pintarCola();
    aviso('Portada cambiada', 2000);
  });
}
const MACETAS = { barro: ['Barro', '#d98b6a'], cerezo: ['Cerezo', '#f2a9bd'], musgo: ['Musgo', '#8fae72'], cielo: ['Cielo', '#93bfe0'], lavanda: ['Lavanda', '#b7a3e0'] };
function maceta(l) {
  if (l.foto) return crear('img', { className: 'maceta', src: l.foto, alt: '' });
  const color = (MACETAS[l.maceta] || MACETAS.barro)[1];
  const hoja_ = 'M22 24Q6 22 5 9q15 0 17 15zM22 24q16-2 17-15-15 0-17 15z';
  const e = svg('svg', { viewBox: '0 0 44 48', class: 'maceta', 'aria-hidden': 'true' },
    svg('path', { d: hoja_, fill: '#7fb069' }), svg('circle', { cx: 22, cy: 12, r: 6, fill: '#ffd66b' }),
    svg('path', { d: 'M8 24h28v6H8zM11 30h22l-4 16H15z', fill: color }));
  return e;
}
function decorarLista(l) {
  const aplicar = () => { guardarListas(); cerrarHoja(); pintar(); };
  hoja('Decorar esta lista',
    ...Object.entries(MACETAS).map(([k, [n]]) => item(`Maceta de ${n.toLowerCase()}`, () => { l.maceta = k; l.foto = ''; aplicar(); }, !l.foto && l.maceta === k)),
    item('Poner una foto como portada', () => { cerrarHoja(); pedirImagen((datos) => { l.foto = datos; aplicar(); }); }, !!l.foto));
}

/* --- Pantalla Personalizar --- */
let pestana = 'El ambiente';
function vistaPersonalizar(c) {
  $('titulo').textContent = 'Mi estilo';
  const PESTANAS = ['El ambiente', 'El jardín', 'El reproductor', 'Lo tuyo'];
  c.append(crear('div', { className: 'fichas pestanas' }, ...PESTANAS.map((n) => crear('button', {
    className: 'ficha' + (pestana === n ? ' elegida' : ''), textContent: n.replace(/^(El|Lo) /, '').replace(/^./, (x) => x.toUpperCase()),
    onclick: () => { pestana = n; pintar(); } }))));
  const grupo = (titulo, ...hijos) => titulo === pestana && crear('section', { className: 'grupo vidrio' }, crear('h3', { textContent: titulo }), ...hijos);
  const opciones = (clave, titulo) => crear('div', {},
    titulo && crear('p', { className: 'rotulo', textContent: titulo }),
    crear('div', { className: 'fichas' }, ...Object.entries(OPCIONES[clave]).map(([k, n]) => {
      const b = crear('button', { className: 'ficha' + (estilo[clave] === k ? ' elegida' : ''), textContent: n, onclick: () => elegir(clave, k) });
      b.setAttribute('aria-pressed', estilo[clave] === k);
      if (clave === 'color' && TINTES[k]) b.prepend(Object.assign(crear('i', { className: 'punto' }), { style: `background:${TINTES[k]}` }));
      return b;
    })));
  const boton = (texto, onclick) => crear('button', { className: 'ficha', textContent: texto, onclick });

  const volumen = crear('input', { type: 'range', min: 0, max: 1, step: 0.05, value: leer('volumenAmbiente', 0.4) });
  volumen.setAttribute('aria-label', 'Volumen del sonido de naturaleza');
  volumen.oninput = () => { $('ambiente').volume = volumen.value; guardar('volumenAmbiente', Number(volumen.value)); };

  c.append(...[
    grupo('El ambiente',
      opciones('mundo', 'Mundo'), opciones('estacion', 'Estación'), opciones('color', 'Tu color'),
      crear('p', { className: 'rotulo', textContent: 'Sonidos de naturaleza' }),
      crear('div', { className: 'fichas' }, ...[['', 'Silencio'], ...Object.entries(SONIDOS)].map(([k, n]) =>
        crear('button', { className: 'ficha' + (sonidoActual === k ? ' elegida' : ''), textContent: n, onclick: () => { sonar(k); pintar(); } }))),
      volumen,
      boton('Usar una foto mía de fondo', () => $('inFoto').click()),
      leer('foto', '') && boton('Quitar mi foto', () => { try { localStorage.removeItem('foto'); } catch {} aplicarFondo(''); pintar(); })),
    grupo('El jardín',
      crear('div', { className: 'fichas' }, boton(`Tu flor: ${FLORES[estilo.flor]}`, () => elegirFlor()), boton('Ver mi jardín', () => ir('jardin'))),
      opciones('companero', 'Compañero'),
      crear('p', { className: 'rotulo', textContent: `Logros: ${logrados().length} de ${LOGROS.length}` }),
      ...LOGROS.map(([nombre, como, valor, meta]) => crear('div', { className: 'logro' + (valor() >= meta ? ' ganado' : '') },
        icono(valor() >= meta ? 'destello' : 'brote'),
        crear('span', {}, crear('b', { textContent: nombre }), crear('small', { textContent: `${como} (${Math.min(valor(), meta)}/${meta})` }))))),
    grupo('El reproductor',
      opciones('caratula', 'Forma de la carátula'), opciones('barra', 'Barra de progreso'),
      opciones('letraTam', 'Tamaño de la letra'), opciones('letraFuente', 'Tipo de letra'), opciones('letraPos', 'Posición de la letra')),
    grupo('Lo tuyo',
      crear('p', { className: 'rotulo', textContent: 'Frases de bienvenida' }),
      ...[['dia', 'Mañana'], ['tarde', 'Tarde'], ['noche', 'Noche']].map(([k, n]) => {
        const campo = crear('input', { className: 'campo', value: estilo.saludos[k], maxLength: 80, placeholder: `${n}: escribe tu frase` });
        campo.setAttribute('aria-label', `Frase de la ${n.toLowerCase()}`);
        campo.oninput = () => { estilo.saludos[k] = campo.value; guardar('estilo', estilo); };
        return campo;
      }),
      crear('p', { className: 'rotulo', textContent: 'Orden del inicio' }),
      ...estilo.inicio.map(([k, visible], i) => {
        const mover = (paso) => {
          const j = i + paso;
          if (j < 0 || j >= estilo.inicio.length) return;
          [estilo.inicio[i], estilo.inicio[j]] = [estilo.inicio[j], estilo.inicio[i]];
          elegir('inicio', estilo.inicio);
        };
        return crear('div', { className: 'orden' },
          crear('span', { textContent: SECCIONES[k] }),
          crear('button', { className: 'ficha' + (visible ? ' elegida' : ''), textContent: visible ? 'Visible' : 'Oculta',
            onclick: () => { estilo.inicio[i][1] = !visible; elegir('inicio', estilo.inicio); } }),
          crear('button', { className: 'ficha', textContent: '↑', ariaLabel: `Subir ${SECCIONES[k]}`, onclick: () => mover(-1) }),
          crear('button', { className: 'ficha', textContent: '↓', ariaLabel: `Bajar ${SECCIONES[k]}`, onclick: () => mover(1) }));
      }),
      crear('p', { className: 'nota', textContent: 'Para cambiar la portada de una canción, toca su botón ⋯. Las listas se decoran al abrirlas.' }))].filter(Boolean));
}

/* ---------- Datos de las ideas nuevas ---------- */
const objeto = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
let momentos = objeto(leer('momentos', {}));   // { idCancion: ['calma', ...] }
let diario = objeto(leer('diario', {}));       // { 'AAAA-MM-DD': { idCancion: veces } }
let arboles = Array.isArray(leer('arboles', [])) ? leer('arboles', []) : [];
let excluidas = new Set(leer('carpetasOcultas', []));
let apartadas = [];                            // canciones de carpetas ocultas
const ANIMOS = { energia: 'Energética', calma: 'Calmada', balada: 'Balada', triste: 'Triste', bailable: 'Bailable', nostalgia: 'Nostalgia', concentracion: 'Concentración', lluvia: 'Lluvia', camino: 'Camino', estudio: 'Estudio', noche: 'Noche' };
const claveDia = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const alAzar = (a) => a[Math.floor(Math.random() * a.length)];

function repartir() {
  const todas = [...pistas, ...apartadas];
  apartadas = todas.filter((p) => excluidas.has(p.carpeta));
  pistas = todas.filter((p) => !excluidas.has(p.carpeta));
}

/* ---------- Pantallas completas (dormir, coche, concentración, ruleta, postal) ---------- */
let alCerrarCapa = null;
function abrirCapa(clase, alCerrar, ...hijos) {
  cerrarCapa();
  cerrarHoja();
  const capa = $('capa');
  capa.className = clase;
  capa.replaceChildren(crear('button', { className: 'j-boton capa-cerrar', ariaLabel: 'Cerrar', onclick: cerrarCapa }, icono('abajo')), ...hijos.filter(Boolean));
  capa.hidden = false;
  alCerrarCapa = alCerrar;
}
function cerrarCapa() {
  const fin = alCerrarCapa;
  alCerrarCapa = null;
  $('capa').hidden = true;
  $('capa').replaceChildren();
  fin?.();
}

/* ---------- Ánimo y momento ---------- */
function marcarAnimo(canciones, titulo) {
  const a = canciones.length === 1 ? analisis[canciones[0].id] : null;
  const tiene = (k) => canciones.every((p) => etiquetasDe(p).includes(k));
  hoja(titulo,
    a?.bpm && crear('p', { className: 'item', textContent: `Detectado: ${a.bpm} BPM · tono ${a.modo}${momentos[canciones[0].id] ? ' · corregido por ti' : ''}` }),
    ...Object.entries(ANIMOS).map(([k, n]) => item(n, () => {
      const quitar = tiene(k);
      for (const p of canciones) {
        const actuales = new Set(etiquetasDe(p));
        if (quitar) actuales.delete(k); else actuales.add(k);
        if (actuales.size) momentos[p.id] = [...actuales]; else delete momentos[p.id];
      }
      guardar('momentos', momentos);
      marcarAnimo(canciones, titulo);
    }, tiene(k))));
}
const delAnimo = (k) => pistas.filter((p) => etiquetasDe(p).includes(k));
function tocarMezcla(ps) {
  const revueltas = mezclar([...ps]);
  reproducirLista(revueltas, 0);
}

/* ---------- Editar los datos de una canción ---------- */
function editarCancion(p) {
  const campo = (valor, nombre) => {
    const c = crear('input', { className: 'campo', value: valor, maxLength: 120, placeholder: nombre });
    c.setAttribute('aria-label', nombre);
    return c;
  };
  const titulo = campo(p.titulo, 'Título'), artista = campo(p.artista, 'Artista'), album = campo(p.album, 'Álbum');
  hoja('Editar canción', titulo, artista, album,
    crear('p', { className: 'item', textContent: 'El cambio se guarda en Cristal; el archivo original no se modifica.' }),
    item('Guardar', async () => {
      if (!titulo.value.trim()) return aviso('El título no puede quedar vacío');
      p.original ||= huella(p);
      const mismoArtista = artista.value.trim() === p.artista;
      p.titulo = titulo.value.trim();
      p.artista = artista.value.trim() || 'Artista desconocido';
      p.album = album.value.trim() || 'Sin álbum';
      if (!mismoArtista) p.artistaAlbum = p.artista;
      p.editado = true;
      await transaccion('readwrite', (ps) => ps.put(p));
      cerrarHoja();
      if (cola[indice] === p) {
        $('miniTitulo').textContent = $('repTitulo').textContent = p.titulo;
        $('miniArtista').textContent = p.artista;
        $('repArtista').textContent = `${p.artista} — ${p.album}`;
        avisarEstado();
      }
      pintar();
      pintarCola();
      aviso('Canción actualizada', 2000);
    }, true));
}

/* ---------- Semilla del día y ruleta ---------- */
function semillaDelDia() {
  const guardada = leer('semillaDia', null);
  if (guardada?.dia === claveDia()) {
    const p = pistas.find((x) => x.id === guardada.id);
    if (p) return p;
  }
  const recientes = new Set(historial.slice(0, 50));
  const nunca = pistas.filter((p) => !conteo[p.id]);
  const otras = pistas.filter((p) => !recientes.has(p.id));
  const candidatas = nunca.length ? nunca : otras.length ? otras : pistas;
  const p = candidatas[semillaDe(claveDia()) % candidatas.length];
  if (p) guardar('semillaDia', { dia: claveDia(), id: p.id });
  return p;
}
function ruleta() {
  if (!pistas.length) return aviso('Primero añade música');
  const dormidas = pistas.filter((p) => !conteo[p.id]);
  const bombo = dormidas.length ? dormidas : pistas;
  const img = crear('img', { className: 'ruleta-img', alt: '' });
  const nombre = crear('h2', {});
  const otra = crear('button', { className: 'pastilla primario', textContent: 'Girar otra vez' });
  let reloj;
  const girar = () => {
    clearTimeout(reloj);
    const elegida = alAzar(bombo);
    let paso = 0;
    otra.disabled = true;
    const tic = () => {
      const p = paso < 16 ? alAzar(bombo) : elegida;
      img.src = portada(p);
      nombre.textContent = p.titulo;
      if (paso++ < 16) reloj = setTimeout(tic, 60 + paso * 12);
      else { otra.disabled = false; reproducirLista([elegida], 0, false); }
    };
    tic();
  };
  otra.onclick = girar;
  abrirCapa('ruleta', () => clearTimeout(reloj), crear('p', { textContent: 'Ruleta de semillas' }), img, nombre, otra);
  girar();
}

/* ---------- Volumen suave: transiciones y modo dormir ---------- */
let suave = leer('suave', false), dormirSuave = 0, relojFundido;
function ajustarVolumen() {
  let f = 1;
  const quedan = audio.duration - audio.currentTime;
  if (suave) {
    if (audio.currentTime < 2.5) f *= 0.15 + 0.85 * (audio.currentTime / 2.5);
    if (Number.isFinite(quedan) && quedan < 4) f *= 0.15 + 0.85 * Math.max(0, quedan / 4);
  }
  if (dormirSuave && dormirEn) f *= Math.max(0.04, Math.min(1, (dormirEn - Date.now()) / dormirSuave));
  audio.volume = Math.max(0, Math.min(1, Number($('volumen').value) * f));
}
function vigilarFundido() {
  clearInterval(relojFundido);
  if (!audio.paused && (suave || dormirSuave)) relojFundido = setInterval(ajustarVolumen, 200);
}
function modoDormir() {
  const empezar = (min) => hacer(() => {
    programarSueno(min);
    dormirSuave = Math.min(5, min) * 60000;
    vigilarFundido();
    const cielo = Array.from({ length: 60 }, (_, i) => {
      const e = crear('i', { className: 'astro-chico' });
      e.style.cssText = `left:${(i * 53) % 99}%;top:${(i * 37) % 97}%;animation-delay:-${i * 0.35}s`;
      return e;
    });
    abrirCapa('dormir', null, ...cielo, crear('div', { className: 'luna-grande' }),
      crear('h2', { textContent: 'Dulces sueños' }),
      crear('p', { textContent: `La música se apagará poco a poco en ${min} minutos` }));
  });
  if (!cola.length) return aviso('Pon una canción primero');
  hoja('Modo dormir', ...[15, 30, 45, 60].map((m) => item(`${m} minutos`, empezar(m))));
}

/* ---------- Concentración: cada sesión planta un árbol ---------- */
function concentracion() {
  const elegir_ = (min) => hoja(`${min} minutos de calma`,
    item('Con sonido de lluvia', hacer(() => sesion(min, true)), true),
    item('Con mi música', hacer(() => sesion(min, false))));
  function sesion(min, lluvia) {
    const fin = Date.now() + min * 60000;
    if (lluvia) { audio.pause(); sonar('lluvia'); }
    const reloj = crear('h2', { className: 'cuenta' });
    const planta = svg('svg', { viewBox: '0 0 120 140', class: 'creciendo', fill: 'none' },
      svg('path', { d: 'M56 138l2-62h4l2 62z', fill: '#8a6248' }),
      ...[[60, 52, 32], [36, 72, 21], [85, 70, 22], [60, 28, 22]].map(([cx, cy, r], k) => svg('circle', { cx, cy, r, fill: k % 2 ? '#8cc474' : '#6fa862' })),
      ...[[45, 48], [75, 40], [70, 74], [36, 76], [62, 22]].map(([cx, cy]) => svg('circle', { cx, cy, r: 4, fill: '#ffc4d6' })));
    let terminado = false, intervalo;
    const tic = () => {
      const quedan = Math.max(0, fin - Date.now());
      reloj.textContent = tiempo(Math.ceil(quedan / 1000));
      planta.style.scale = String(0.2 + 0.8 * (1 - quedan / (min * 60000)));
      if (!quedan && !terminado) {
        terminado = true;
        clearInterval(intervalo);
        arboles.push({ fecha: Date.now(), minutos: min });
        guardar('arboles', arboles);
        if (lluvia) sonar('');
        reloj.textContent = '¡Árbol plantado!';
        aviso('Un árbol nuevo crece en tu jardín', 5000);
      }
    };
    intervalo = setInterval(tic, 500);
    abrirCapa('concentra', () => {
      clearInterval(intervalo);
      $('ambiente').removeEventListener('timeupdate', tic);
      if (lluvia) sonar('');
      if (!terminado) aviso('Sesión cancelada: el árbol no llegó a crecer', 3000);
    }, crear('p', { textContent: 'Respira. Tu árbol está creciendo.' }), planta, reloj,
    crear('small', { textContent: `Árboles plantados: ${arboles.length}` }));
    // Si la pantalla se apaga, el sonido sigue marcando el paso
    $('ambiente').addEventListener('timeupdate', tic);
    tic();
  }
  hoja('Modo concentración', ...[15, 25, 45].map((m) => item(`${m} minutos`, () => elegir_(m))));
}

/* ---------- Modo coche ---------- */
function pintarCoche() {
  const c = $('capa');
  if (c.hidden || c.className !== 'coche') return;
  const p = cola[indice];
  c.querySelector('img').src = portada(p);
  c.querySelector('h2').textContent = p?.titulo || '';
  c.querySelector('p').textContent = p?.artista || '';
  c.querySelector('.c-play use').setAttribute('href', audio.paused ? '#i-play' : '#i-pausa');
  c.querySelector('.c-fav').setAttribute('aria-pressed', !!p && favoritas.has(p.id));
}
function modoCoche() {
  if (!cola.length) return aviso('Pon una canción primero');
  const grande = (clase, nombre, etiqueta, onclick) => crear('button', { className: clase, ariaLabel: etiqueta, onclick }, icono(nombre));
  abrirCapa('coche', null,
    crear('img', { alt: '' }), crear('h2', {}), crear('p', {}),
    crear('div', { className: 'c-botones' },
      grande('c-ant', 'ant', 'Anterior', anterior),
      grande('c-play primario', 'pausa', 'Reproducir o pausar', alternar),
      grande('c-sig', 'sig', 'Siguiente', () => siguiente(false))),
    grande('c-fav', 'corazon', 'Favorita', () => { if (cola[indice]) { alternarFavorita(cola[indice]); pintarCoche(); } }));
  pintarCoche();
}

/* ---------- Karaoke y repetir un fragmento ---------- */
let puntoA = null, puntoB = null;
function menuReproductor() {
  const botones = [['btnRecuerdo', 'Guardar un recuerdo'], ['btnDesfase', 'Ajustar la letra'], ['btnKaraoke', 'Karaoke'],
    ['btnFragmento', null], ['btnCompartir', 'Crear postal'], ['btnCoche', 'Modo coche'], ['animar', 'Carátula animada']];
  hoja('Más del reproductor', ...botones.map(([id, texto]) => {
    const b = $(id);
    return item(texto || b.querySelector('span').textContent, hacer(() => b.click()), b.getAttribute('aria-pressed') === 'true');
  }));
}
function karaoke() {
  const rep = $('reproductor');
  const activo = !rep.classList.contains('karaoke');
  if (activo && !lineas.length) return aviso('Esta canción no tiene letra sincronizada');
  rep.classList.toggle('karaoke', activo);
  $('btnKaraoke').setAttribute('aria-pressed', activo);
  if (activo) { verLetra = true; mostrarLetra(); rep.scrollTo(0, 0); }
  lineaActiva = -2;
  seguirLetra();
}
function marcarFragmento() {
  if (!cola.length) return;
  if (puntoA == null) { puntoA = audio.currentTime; aviso('Inicio marcado. Toca otra vez al final del fragmento', 4000); }
  else if (puntoB == null) {
    if (audio.currentTime - puntoA < 1) return aviso('El fragmento es demasiado corto');
    puntoB = audio.currentTime;
    audio.currentTime = puntoA;
    aviso('Repitiendo el fragmento', 2000);
  } else { puntoA = puntoB = null; aviso('Fragmento quitado', 2000); }
  pintarFragmento();
}
function pintarFragmento() {
  const b = $('btnFragmento');
  b.setAttribute('aria-pressed', puntoA != null);
  b.querySelector('span').textContent = puntoA == null ? 'Repetir parte' : puntoB == null ? 'Marcar final' : 'Quitar A-B';
}

/* ---------- Gestos sobre la carátula ---------- */
function iniciarGestos() {
  gestos($('reproductor').querySelector('.marco'));
  gestos($('letra'));
}
function gestos(marco) {
  let inicio = null, ultimo = 0;
  marco.addEventListener('pointerdown', (e) => { inicio = [e.clientX, e.clientY]; });
  marco.addEventListener('pointercancel', () => { inicio = null; });
  marco.addEventListener('pointerup', (e) => {
    if (!inicio || !cola[indice]) return;
    const dx = e.clientX - inicio[0], dy = e.clientY - inicio[1];
    inicio = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.4) return dx < 0 ? siguiente(false) : anterior();
    if (Math.abs(dx) < 12 && Math.abs(dy) < 12) {
      if (Date.now() - ultimo < 320) {
        ultimo = 0;
        if (!favoritas.has(cola[indice].id)) alternarFavorita(cola[indice]);
        const c = crear('span', { className: 'latido' }, icono('corazon'));
        $('reproductor').querySelector('.rep-panel').append(c);
        c.style.top = `${marco.offsetTop + marco.offsetHeight / 2 - 50}px`;
        setTimeout(() => c.remove(), 900);
      } else ultimo = Date.now();
    }
  });
}

/* ---------- Postales para compartir ---------- */
async function lienzoPostal(titulo, subtitulo, frase, canciones) {
  await Promise.all(['64px "Cristal Script"', '32px "Cristal Sans"'].map((f) => document.fonts.load(f))).catch(() => {});
  const W = 1080, H = 1350;
  const c = Object.assign(document.createElement('canvas'), { width: W, height: H });
  const g = c.getContext('2d');
  const fondo = g.createLinearGradient(0, 0, 0, H);
  ['#2e5a49', '#4d7c5c', '#173325'].forEach((col, i) => fondo.addColorStop(i / 2, col));
  g.fillStyle = fondo; g.fillRect(0, 0, W, H);
  g.textAlign = 'center'; g.fillStyle = '#fff';
  const texto = (t, y, fuente, max = W - 140) => {
    g.font = fuente;
    let s = String(t);
    while (s.length > 3 && g.measureText(s).width > max) s = `${s.slice(0, -2).trimEnd()}…`;
    g.fillText(s, W / 2, y);
  };
  const imagen = canciones[0] ? await new Promise((ok) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => ok(null); i.src = portada(canciones[0]); }) : null;
  if (imagen) {
    const lado = 620, x = (W - lado) / 2, y = 90, m = Math.min(imagen.width, imagen.height) || 100;
    g.save(); g.beginPath(); g.roundRect(x, y, lado, lado, 48); g.clip();
    g.drawImage(imagen, (imagen.width - m) / 2, (imagen.height - m) / 2, m, m, x, y, lado, lado);
    g.restore();
  }
  texto(titulo, 800, '68px "Cristal Script"');
  texto(subtitulo, 860, '34px "Cristal Sans"');
  const palabras = String(frase || '').split(/\s+/).filter(Boolean);
  const renglones = [''];
  g.font = 'italic 34px "Cristal Sans"';
  for (const w of palabras) {
    const prueba = `${renglones.at(-1)} ${w}`.trim();
    if (g.measureText(prueba).width > W - 220 && renglones.at(-1)) renglones.push(w); else renglones[renglones.length - 1] = prueba;
  }
  g.fillStyle = '#ffe9b8';
  renglones.slice(0, 3).forEach((r, i) => texto(r, 940 + i * 48, 'italic 34px "Cristal Sans"'));
  // Un jardín al pie con los colores de tus canciones
  for (let i = 0; i < 9; i++) {
    const p = canciones[i % Math.max(canciones.length, 1)];
    const tono = p ? await colorDe(p) : RESERVA[i % RESERVA.length];
    const x = 90 + i * 112, y = 1170 + ((i * 37) % 70);
    g.strokeStyle = '#a8d08d'; g.lineWidth = 7;
    g.beginPath(); g.moveTo(x, H); g.quadraticCurveTo(x + 26, y + 90, x, y); g.stroke();
    g.fillStyle = `hsl(${(tono + i * 9) % 360} 80% 78%)`;
    for (let k = 0; k < 7; k++) {
      const a = (k / 7) * Math.PI * 2;
      g.beginPath(); g.ellipse(x + Math.cos(a) * 26, y + Math.sin(a) * 26, 28, 15, a, 0, Math.PI * 2); g.fill();
    }
    g.fillStyle = '#ffd66b'; g.beginPath(); g.arc(x, y, 17, 0, Math.PI * 2); g.fill();
  }
  g.fillStyle = '#ffffffaa';
  texto('Cristal', H - 28, '36px "Cristal Script"');
  return c;
}
async function mostrarPostal(titulo, subtitulo, frase, canciones) {
  const lienzo = await lienzoPostal(titulo, subtitulo, frase, canciones);
  const url = lienzo.toDataURL('image/png');
  abrirCapa('postal', null, crear('img', { src: url, alt: 'Vista previa de la postal' }),
    crear('button', { className: 'pastilla primario', textContent: 'Guardar imagen', onclick: () => {
      const nombre = `cristal-postal-${claveDia()}.png`;
      if (nativo?.guardarImagen) return nativo.guardarImagen(nombre, url.split(',')[1]);
      crear('a', { href: url, download: nombre }).click();
    } }));
}
function postalCancion() {
  const p = cola[indice];
  if (!p) return;
  const verso = lineas[lineaActiva]?.frase || notas[p.id]?.filter((n) => !sellada(n)).at(-1)?.texto || '';
  mostrarPostal(p.titulo, p.artista, verso, [p, ...masOidas().filter((x) => x !== p)].slice(0, 9));
}

/* ---------- Diario, calendario y tu año en flores ---------- */
let mesDiario = new Date(), anualDiario = false;
function resumen(prefijo) {
  const veces = {};
  for (const [dia, d] of Object.entries(diario)) {
    if (dia.startsWith(prefijo)) for (const [id, n] of Object.entries(d)) veces[id] = (veces[id] || 0) + n;
  }
  const canciones = porIds(Object.keys(veces).sort((a, b) => veces[b] - veces[a]));
  const artistas = {};
  canciones.forEach((p) => (artistas[p.artista] = (artistas[p.artista] || 0) + veces[p.id]));
  return { veces, canciones, total: canciones.reduce((s, p) => s + veces[p.id], 0),
    artista: Object.keys(artistas).sort((a, b) => artistas[b] - artistas[a])[0] };
}
function vistaDiario(c) {
  const anio = mesDiario.getFullYear(), mes = mesDiario.getMonth();
  const prefijo = anualDiario ? `${anio}-` : claveDia(mesDiario).slice(0, 7);
  const nombre = anualDiario ? `Tu ${anio} en flores` : mesDiario.toLocaleDateString('es-MX', { month: 'long', year: 'numeric' }).replace(/^./, (x) => x.toUpperCase());
  $('titulo').textContent = 'Diario';
  const r = resumen(prefijo);
  const mover = (paso) => {
    mesDiario = anualDiario ? new Date(anio + paso, mes, 1) : new Date(anio, mes + paso, 1);
    pintar();
  };
  const ficha = (t, elegida, onclick) => crear('button', { className: 'ficha' + (elegida ? ' elegida' : ''), textContent: t, onclick });
  c.append(crear('div', { className: 'fichas pestanas' },
    ficha('Mes', !anualDiario, () => { anualDiario = false; pintar(); }), ficha('Año', anualDiario, () => { anualDiario = true; pintar(); })),
  crear('div', { className: 'orden' }, ficha('‹', false, () => mover(-1)), crear('span', { className: 'mes', textContent: nombre }), ficha('›', false, () => mover(1))),
  crear('section', { className: 'grupo vidrio' },
    crear('h3', { textContent: r.total ? `${r.total} reproducciones · ${can(r.canciones.length)}` : 'Aún no hay escuchas en este periodo' }),
    r.artista && crear('p', { textContent: `Quien más te acompañó: ${r.artista}` })));

  const celda = (texto, clave, onclick) => {
    const b = crear('button', { className: 'casilla', textContent: texto, onclick });
    const deDia = resumen(clave);
    if (deDia.canciones[0]) {
      b.classList.add('florecido');
      colorDe(deDia.canciones[0]).then((t) => b.style.setProperty('--tono', t));
    }
    return b;
  };
  if (anualDiario) {
    c.append(crear('div', { className: 'calendario anual' }, ...Array.from({ length: 12 }, (_, m) =>
      celda(new Date(anio, m, 1).toLocaleDateString('es-MX', { month: 'short' }), `${anio}-${String(m + 1).padStart(2, '0')}`,
        () => { mesDiario = new Date(anio, m, 1); anualDiario = false; pintar(); }))));
  } else {
    const dias = new Date(anio, mes + 1, 0).getDate();
    const hueco = (new Date(anio, mes, 1).getDay() + 6) % 7;
    c.append(crear('div', { className: 'calendario' },
      ...['L', 'M', 'M', 'J', 'V', 'S', 'D'].map((d) => crear('small', { textContent: d })),
      ...Array.from({ length: hueco }, () => crear('span', {})),
      ...Array.from({ length: dias }, (_, i) => {
        const clave = claveDia(new Date(anio, mes, i + 1));
        return celda(String(i + 1), clave, () => {
          const d = resumen(clave);
          if (!d.total) return aviso('Ese día no hubo música', 2000);
          hoja(fechaLarga(new Date(anio, mes, i + 1)), ...d.canciones.slice(0, 8).map((p) =>
            item(`${p.titulo} · ${d.veces[p.id]}`, hacer(() => reproducirLista([p], 0)))));
        });
      })));
  }
  if (r.total) {
    c.append(crear('h2', { className: 'seccion', textContent: 'Lo que más floreció' }), lista(r.canciones.slice(0, 5)),
      crear('button', { className: 'pastilla primario personalizar', onclick: () => mostrarPostal(nombre,
        `${r.total} reproducciones · ${can(r.canciones.length)}`, `Mi canción: ${r.canciones[0].titulo}. Mi artista: ${r.artista}.`, r.canciones.slice(0, 9)) },
      icono('destello'), 'Crear postal'));
  }
}

/* ---------- Carpetas ---------- */
const nombreCarpeta = (ruta) => ruta.replace(/\/+$/, '').split('/').pop() || 'Sin carpeta';
function alternarCarpeta(ruta) {
  if (excluidas.has(ruta)) excluidas.delete(ruta); else excluidas.add(ruta);
  guardar('carpetasOcultas', [...excluidas]);
  repartir();
  pintar();
}
function vistaCarpetas(c) {
  $('titulo').textContent = 'Carpetas';
  const grupos = agrupar([...pistas, ...apartadas].filter((p) => p.carpeta), (p) => p.carpeta);
  if (!grupos.size) {
    c.append(crear('p', { className: 'nota', textContent: 'Aquí aparecerán las carpetas de la música del teléfono.' }));
    return;
  }
  c.append(...[...grupos].sort((a, b) => nombreCarpeta(a[0]).localeCompare(nombreCarpeta(b[0]))).map(([ruta, ps]) =>
    crear('div', { className: 'carpeta vidrio' + (excluidas.has(ruta) ? ' apagada' : '') },
      crear('button', { onclick: () => (excluidas.has(ruta) ? aviso('Esta carpeta está oculta') : ir('carpeta', ruta)) },
        icono('carpeta'), crear('span', {}, crear('b', { textContent: nombreCarpeta(ruta) }), crear('small', { textContent: `${can(ps.length)} · ${ruta}` }))),
      crear('button', { className: 'ficha', textContent: excluidas.has(ruta) ? 'Mostrar' : 'Ocultar', onclick: () => alternarCarpeta(ruta) }))));
}

/* ---------- Dos jardines en uno ---------- */
function compartirJardin() {
  const elegidas = [...new Set([...porIds([...favoritas]), ...masOidas()])];
  if (!elegidas.length) return aviso('Marca favoritas o escucha algunas canciones primero', 4000);
  const datos = JSON.stringify({ app: 'cristal-jardin', nombre: leerPerfil().nombre || 'Un jardín amigo',
    canciones: elegidas.slice(0, 300).map((p) => [p.titulo, p.artista]) });
  const archivo = `cristal-jardin-${claveDia()}.json`;
  if (nativo?.guardarArchivo) return nativo.guardarArchivo(archivo, datos);
  const url = URL.createObjectURL(new Blob([datos], { type: 'application/json' }));
  crear('a', { href: url, download: archivo }).click();
}
function unirJardin(r) {
  const clave = (titulo, artista) => normal(`${titulo}|${artista}`);
  const suyas = new Set((Array.isArray(r.canciones) ? r.canciones : []).map((x) => clave(String(x?.[0]), String(x?.[1]))));
  const comunes = pistas.filter((p) => suyas.has(clave(p.titulo, p.artista)));
  if (!comunes.length) return aviso('No tienen canciones en común todavía', 5000);
  const nombre = `Jardín con ${String(r.nombre || 'alguien').slice(0, 30)}`;
  let l = listas.find((x) => x.nombre === nombre);
  if (!l) listas.push(l = { id: `jardin-${Date.now()}`, nombre, ids: [], maceta: 'cerezo' });
  l.ids = comunes.map((p) => p.id);
  guardarListas();
  ir('lista', l.id);
  aviso(`${can(comunes.length)} en común`, 5000);
}

/* ---------- Rincón mágico: la puerta a todo lo nuevo ---------- */
function vistaMagia(c) {
  $('titulo').textContent = 'Rincón';
  const grupo = (titulo, ...hijos) => [crear('h2', { className: 'seccion', textContent: titulo }), crear('div', { className: 'mosaicos amplios' }, ...hijos)];
  c.append(
    crear('h2', { className: 'seccion', textContent: 'Tu ánimo hoy' }),
    crear('div', { className: 'fichas' }, ...Object.entries(ANIMOS).map(([k, n]) => {
      const ps = delAnimo(k);
      return crear('button', { className: 'ficha' + (ps.length ? '' : ' vacia'), textContent: ps.length ? `${n} · ${ps.length}` : n,
        onclick: () => (ps.length ? tocarMezcla(ps) : aviso('Marca canciones desde ⋯ → Más opciones → Ánimo, o desde un álbum', 5000)) });
    })),
    ...grupo('Para ti',
      mosaico('Música por ánimo', 'Cristal la separa por ti', icono('destello'), () => ir('animos')),
      mosaico('Ruleta de semillas', 'Una canción al azar', icono('azar'), ruleta),
      mosaico('Diario musical', 'Calendario y tu año', icono('reloj'), () => ir('diario')),
      mosaico('Cápsula', 'Recuerdos y cartas', icono('capsula'), () => ir('recuerdos')),
      mosaico('Dos jardines', 'Compartir y unir', icono('corazon'), () => hoja('Dos jardines en uno',
        item('Compartir el mío', hacer(compartirJardin)), item('Abrir el de alguien', hacer(() => $('inRespaldo').click()))))),
    ...grupo('Momentos',
      mosaico('Concentración', `${arboles.length} árboles`, icono('brote'), concentracion),
      mosaico('Modo dormir', 'Cielo y volumen suave', icono('luna'), modoDormir),
      mosaico('Modo coche', 'Botones enormes', icono('sig'), modoCoche),
      mosaico('Biblioteca', 'Ordenar y revisar', icono('carpeta'), () => ir('biblioteca'))));
}

/* ---------- Biblioteca: ordenar y revisar ---------- */
const sinAcentos = (t) => normal(`${t.titulo}|${t.artista}`);
function revisables() {
  const grupos = agrupar(pistas, sinAcentos);
  return {
    duplicadas: [...grupos.values()].filter((g) => g.length > 1).flat(),
    sinportada: pistas.filter((x) => !x.cover),
    nunca: pistas.filter((x) => !conteo[x.id]),
    sinanimo: pistas.filter((x) => !etiquetasDe(x).length),
  };
}
const REVISAR = { duplicadas: 'Repetidas', sinportada: 'Sin portada', nunca: 'Sin escuchar', sinanimo: 'Sin ánimo' };
function vistaBiblioteca(c) {
  $('titulo').textContent = 'Biblioteca';
  const r = revisables();
  const artistas = new Set(pistas.map((x) => x.artistaAlbum)).size, albumes = new Set(pistas.map(claveAlbum)).size;
  const seg = pistas.reduce((s, x) => s + x.duracion, 0), horas = seg >= 3600 ? `${Math.round(seg / 3600)} h` : `${Math.round(seg / 60)} min`;
  const fila_ = (nombre, sub, i, onclick, extra) => crear('button', { className: 'mosaico vidrio ancho', onclick }, icono(i),
    crear('span', {}, crear('b', { textContent: nombre }), crear('small', { textContent: sub })), extra);
  const ocultas = leerOcultas().length;
  c.append(
    crear('section', { className: 'grupo vidrio resumen' },
      ...[[pistas.length, 'canciones'], [albumes, 'álbumes'], [artistas, 'artistas'], [horas, 'de música']].map(([n, t]) =>
        crear('div', {}, crear('b', { textContent: n }), crear('small', { textContent: t })))),
    crear('h2', { className: 'seccion', textContent: 'Revisar' }),
    ...Object.entries(REVISAR).map(([k, nombre]) => fila_(nombre,
      r[k].length ? `${can(r[k].length)}` : 'Todo en orden', r[k].length ? 'brote' : 'destello', () => (r[k].length ? ir('revisar', k) : aviso('Nada que revisar aquí', 2000)))),
    crear('h2', { className: 'seccion', textContent: 'Administrar' }),
    fila_('Carpetas', excluidas.size ? `${excluidas.size} ocultas` : 'Elegir cuáles se ven', 'carpeta', () => ir('carpetas')),
    nativo && fila_('Canciones que quitaste', ocultas ? `${ocultas} escondidas` : 'Ninguna', 'refrescar', () => {
      if (!ocultas) return aviso('No has quitado ninguna', 2000);
      hoja('Recuperar canciones', item(`Volver a mostrar ${ocultas}`, hacer(() => $('btnBuscar').onclick())));
    }),
    fila_('Copia de seguridad', 'Guardar o restaurar todo', 'capsula', menuRespaldo));
}
function vistaRevisar(c) {
  const ps = revisables()[vista.clave] || [];
  $('titulo').textContent = REVISAR[vista.clave] || 'Revisar';
  if (!ps.length) return ir('biblioteca');
  const orden_ = vista.clave === 'duplicadas' ? [...ps].sort((a, b) => sinAcentos(a).localeCompare(sinAcentos(b))) : [...ps].sort((a, b) => a.titulo.localeCompare(b.titulo));
  c.append(crear('p', { className: 'nota', textContent: {
    duplicadas: 'Tienen el mismo título y artista. Con ⋯ puedes quitar la que sobre.',
    sinportada: 'Con ⋯ → Más opciones → Cambiar portada puedes ponerles una.',
    nunca: 'Canciones que aún no has escuchado: buenas candidatas a semilla.',
    sinanimo: 'Escúchalas desde Rincón → Música por ánimo, o márcalas con ⋯ → Más opciones.' }[vista.clave] }), botonesDeLista(orden_), lista(orden_));
}

/* ---------- Oído de Cristal: escucha tu música y la separa por ánimo ---------- */
// Todo ocurre en el teléfono: se decodifica un tramo de cada canción y se miden
// ritmo, fuerza, brillo y tonalidad. No usa internet ni envía nada a ningún sitio.
let analisis = objeto(leer('analisis', {}));   // { idCancion: { v, bpm, vol, brillo, modo, t: ['energia', ...] } }
const MOODS_IA = ['energia', 'calma', 'balada', 'triste', 'bailable'];
const etiquetasDe = (p) => momentos[p.id] || analisis[p.id]?.t || [];

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), medio = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < medio; k++) {
        const a = i + k, b = a + medio;
        const vr = re[b] * cr - im[b] * ci, vi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - vr; im[b] = im[a] - vi; re[a] += vr; im[a] += vi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}
const ventana = (n) => Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)));
const PERFIL_MAYOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const PERFIL_MENOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
function correlacion(a, b, giro) {
  const n = 12; let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[(i + giro) % n]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { const x = a[(i + giro) % n] - ma, y = b[i] - mb; num += x * y; da += x * x; db += y * y; }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

// Mide una muestra mono: ritmo, volumen, brillo, dinámica y si suena en tono mayor o menor
function rasgos(x, sr) {
  const N = 1024, H = 512, n = Math.floor((x.length - N) / H);
  if (n < 200) return null;
  const re = new Float64Array(N), im = new Float64Array(N), hann = ventana(N);
  const flujo = new Float32Array(n), rms = new Float32Array(n), previo = new Float32Array(N / 2);
  let centroide = 0, activos = 0;
  for (let t = 0; t < n; t++) {
    let s = 0;
    for (let i = 0; i < N; i++) { const v = x[t * H + i]; s += v * v; re[i] = v * hann[i]; im[i] = 0; }
    rms[t] = Math.sqrt(s / N);
    fft(re, im);
    let f = 0, num = 0, den = 0;
    for (let k = 1; k < N / 2; k++) {
      const m = Math.hypot(re[k], im[k]), l = Math.log1p(m * 10);
      f += Math.max(0, l - previo[k]); previo[k] = l; num += k * m; den += m;
    }
    flujo[t] = f;
    if (den > 0 && rms[t] > 0.004) { centroide += (num / den) * sr / N; activos++; }
  }
  // Tempo: autocorrelación del flujo espectral, con preferencia por ritmos comunes
  const fps = sr / H;
  let media = 0; for (const v of flujo) media += v; media /= n;
  const e = flujo.map((v) => v - media);
  let ac0 = 0; for (const v of e) ac0 += v * v; ac0 /= n;
  const minLag = Math.round(fps * 60 / 200), maxLag = Math.round(fps * 60 / 50);
  const ac = new Float64Array(maxLag * 2 + 2);
  for (let lag = minLag; lag <= Math.min(maxLag * 2 + 1, n - 10); lag++) {
    let s = 0; for (let i = 0; i + lag < n; i++) s += e[i] * e[i + lag];
    ac[lag] = ac0 ? s / (n - lag) / ac0 : 0;
  }
  let mejor = 0, bpm = 0, pulso = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const b = 60 * fps / lag;
    const punt = (ac[lag] + 0.5 * ac[lag * 2]) * Math.exp(-0.5 * (Math.log2(b / 115) / 0.9) ** 2);
    if (punt > mejor) { mejor = punt; bpm = b; pulso = ac[lag]; }
  }
  // Volumen medio y cuánto cambia
  let suma = 0; for (const v of rms) suma += v;
  const vol = 20 * Math.log10(Math.max(suma / n, 1e-5));
  const dbs = Array.from(rms).filter((v) => v > 0.002).map((v) => 20 * Math.log10(v));
  const mdb = dbs.reduce((a, b) => a + b, 0) / Math.max(dbs.length, 1);
  const dinamica = Math.sqrt(dbs.reduce((a, b) => a + (b - mdb) ** 2, 0) / Math.max(dbs.length, 1));
  // Tonalidad: perfil de notas contra plantillas mayor y menor
  const N2 = 4096, r2 = new Float64Array(N2), i2 = new Float64Array(N2), h2 = ventana(N2), croma = new Float64Array(12);
  for (let ini = 0; ini + N2 <= x.length; ini += 8192) {
    for (let i = 0; i < N2; i++) { r2[i] = x[ini + i] * h2[i]; i2[i] = 0; }
    fft(r2, i2);
    for (let k = Math.ceil(65 * N2 / sr); k < Math.floor(2000 * N2 / sr); k++) {
      const f = k * sr / N2, clase = ((Math.round(12 * Math.log2(f / 440)) + 69) % 12 + 12) % 12;
      croma[clase] += Math.log1p(Math.hypot(r2[k], i2[k]) * 10);
    }
  }
  let rMayor = -1, rMenor = -1;
  for (let g = 0; g < 12; g++) { rMayor = Math.max(rMayor, correlacion(croma, PERFIL_MAYOR, g)); rMenor = Math.max(rMenor, correlacion(croma, PERFIL_MENOR, g)); }
  return { bpm, pulso, vol, dinamica, brillo: activos ? centroide / activos : 0, menor: rMenor - rMayor };
}

const acotar = (v) => Math.max(0, Math.min(1, v));
function clasificar(r) {
  const tempo = acotar((r.bpm - 70) / 70), lento = acotar((115 - r.bpm) / 50);
  const fuerte = acotar((r.vol + 30) / 16), brillante = acotar((r.brillo - 1200) / 2600), pulso = acotar(r.pulso / 0.45);
  const menor = acotar(0.5 + r.menor * 3.5);
  const bailable = acotar(1 - Math.abs(r.bpm - 118) / 32);
  const puntos = {
    energia: 0.36 * fuerte + 0.24 * tempo + 0.24 * brillante + 0.16 * pulso,
    calma: 0.4 * (1 - fuerte) + 0.3 * (1 - brillante) + 0.2 * (1 - pulso) + 0.1 * (1 - tempo),
    triste: 0.36 * menor + 0.24 * lento + 0.2 * (1 - brillante) + 0.2 * (1 - fuerte),
    balada: 0.4 * lento + 0.3 * (1 - Math.abs(fuerte - 0.5) * 2) + 0.3 * (1 - 0.7 * brillante),
    bailable: 0.4 * bailable + 0.3 * pulso + 0.3 * (0.5 * fuerte + 0.5 * brillante),
  };
  const orden_ = Object.entries(puntos).sort((a, b) => b[1] - a[1]);
  const etiquetas = [orden_[0][0]];
  for (const [k, v] of orden_.slice(1, 3)) {
    const choca = (k === 'calma' && etiquetas.includes('energia')) || (k === 'energia' && etiquetas.includes('calma'));
    if (!choca && etiquetas.length < 2 && v >= Math.max(0.58, orden_[0][1] - 0.06)) etiquetas.push(k);
  }
  return etiquetas;
}

// Lee el principio del archivo (suficiente para unos 40 s) y lo convierte en una muestra mono
async function muestraDe(p) {
  const trozo = 9e6;
  let datos = null;
  if (p.mediaId == null) {
    const b = await transaccion('readonly', (_, au) => au.get(p.id));
    datos = b && (await b.slice(0, trozo).arrayBuffer());
  } else {
    const r = await fetch(`media/${p.mediaId}?ini=0&len=${trozo}`);
    datos = r.ok ? await r.arrayBuffer() : null;
  }
  if (!datos) return null;
  const SR = 22050;
  const decodificar = (d) => new OfflineAudioContext(1, SR, SR).decodeAudioData(d);
  let buf;
  try { buf = await decodificar(datos.slice(0)); }
  catch {
    // Un archivo cortado puede no decodificarse: se intenta con el completo si no es enorme
    const completo = await obtenerAudio(p);
    if (!completo || completo.size > 90e6) throw new Error('no se pudo decodificar');
    buf = await decodificar(await completo.arrayBuffer());
  }
  const canales = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i));
  const largo = buf.length, ini = largo > SR * 50 ? SR * 15 : largo > SR * 25 ? SR * 5 : 0;
  const fin = Math.min(largo, ini + SR * 30);
  const mono = new Float32Array(fin - ini);
  for (let i = 0; i < mono.length; i++) { let s = 0; for (const c of canales) s += c[ini + i]; mono[i] = s / canales.length; }
  return mono;
}
async function analizarPista(p) {
  const mono = await muestraDe(p);
  const r = mono && rasgos(mono, 22050);
  if (!r) return { v: 1, t: [], x: 1 };
  return { v: 2, bpm: Math.round(r.bpm), pulso: +r.pulso.toFixed(3), vol: Math.round(r.vol), din: +r.dinamica.toFixed(1), brillo: Math.round(r.brillo),
    menor: +r.menor.toFixed(3), modo: r.menor > 0.02 ? 'menor' : 'mayor', t: clasificar(r) };
}
// Con varias canciones, cada una se compara con el resto de TU biblioteca:
// así no depende de cómo estén masterizadas y todos los grupos quedan equilibrados
function reclasificar() {
  const ids = Object.keys(analisis).filter((i) => analisis[i].v === 2 && !analisis[i].x);
  if (ids.length < 12) return;
  const rango = (clave) => {
    const orden_ = [...ids].sort((a, b) => analisis[a][clave] - analisis[b][clave]);
    const m = new Map(orden_.map((i, k) => [i, k / (orden_.length - 1)]));
    return (i) => m.get(i);
  };
  const vol = rango('vol'), brillo = rango('brillo'), pulso = rango('pulso'), tempo = rango('bpm');
  const puntos = {};
  for (const i of ids) {
    const a = analisis[i], fuerte = vol(i), brillante = brillo(i), pul = pulso(i), tem = tempo(i);
    const lento = acotar((115 - a.bpm) / 50), menor = acotar(0.5 + a.menor * 3.5), baila = acotar(1 - Math.abs(a.bpm - 118) / 32);
    puntos[i] = {
      energia: 0.36 * fuerte + 0.24 * tem + 0.24 * brillante + 0.16 * pul,
      calma: 0.4 * (1 - fuerte) + 0.3 * (1 - brillante) + 0.2 * (1 - pul) + 0.1 * (1 - tem),
      triste: 0.36 * menor + 0.24 * lento + 0.2 * (1 - brillante) + 0.2 * (1 - fuerte),
      balada: 0.4 * lento + 0.3 * (1 - Math.abs(fuerte - 0.5) * 2) + 0.3 * (1 - 0.7 * brillante),
      bailable: 0.4 * baila + 0.3 * pul + 0.3 * (0.5 * fuerte + 0.5 * brillante),
    };
  }
  const pos = {};
  for (const k of MOODS_IA) {
    const orden_ = [...ids].sort((a, b) => puntos[a][k] - puntos[b][k]);
    orden_.forEach((i, n) => ((pos[i] ||= {})[k] = n / (orden_.length - 1)));
  }
  for (const i of ids) {
    const lista_ = Object.entries(pos[i]).sort((a, b) => b[1] - a[1]);
    const t = [lista_[0][0]];
    const [k2, v2] = lista_[1];
    const choca = (k2 === 'calma' && t[0] === 'energia') || (k2 === 'energia' && t[0] === 'calma');
    if (!choca && v2 >= 0.75) t.push(k2);
    analisis[i].t = t;
  }
  guardar('analisis', analisis);
}

let analizando = null;
async function analizarTodo(repetir) {
  if (analizando) return;
  const pendientes = pistas.filter((p) => repetir || !analisis[p.id]);
  if (!pendientes.length) return aviso('Todo está escuchado');
  const estado = { parar: false };
  analizando = estado;
  const barra = crear('i'), titulo = crear('p', { textContent: 'Escuchando tu música' }), cuenta = crear('small'), actual = crear('h2', {}),
    img = crear('img', { className: 'ruleta-img', alt: '' }), fichas = crear('div', { className: 'fichas' });
  const conteos = Object.fromEntries(MOODS_IA.map((k) => [k, 0]));
  let hechas = 0, fallos = 0;
  const pintarFichas = () => fichas.replaceChildren(...MOODS_IA.map((k) => crear('span', { className: 'ficha', textContent: `${ANIMOS[k]} ${conteos[k]}` })));
  pintarFichas();
  abrirCapa('analisis', () => { estado.parar = true; analizando = null; guardar('analisis', analisis); pintar(); },
    titulo, crear('div', { className: 'barra-ia' }, barra), cuenta, img, actual, fichas,
    crear('small', { textContent: 'Puedes cerrar cuando quieras: al volver, continúa donde se quedó.' }));
  for (const p of pendientes) {
    if (estado.parar) return;
    img.src = portada(p);
    actual.textContent = p.titulo;
    try { analisis[p.id] = await analizarPista(p); } catch (e) { console.warn(e); analisis[p.id] = { v: 1, t: [], x: 1 }; }
    if (analisis[p.id].x) fallos++;
    analisis[p.id].t.forEach((k) => (conteos[k] += 1));
    hechas++;
    barra.style.width = `${(hechas / pendientes.length) * 100}%`;
    cuenta.textContent = `${hechas} de ${pendientes.length}`;
    pintarFichas();
    if (hechas % 10 === 0) guardar('analisis', analisis);
    await new Promise((r) => setTimeout(r, 0));
  }
  reclasificar();
  MOODS_IA.forEach((k) => (conteos[k] = 0));
  pendientes.forEach((p) => analisis[p.id]?.t.forEach((k) => (conteos[k] += 1)));
  pintarFichas();
  guardar('analisis', analisis);
  analizando = null;
  titulo.textContent = '¡Listo!';
  actual.textContent = fallos ? `${fallos} canciones no se pudieron escuchar` : 'Tu música ya está separada por ánimo';
  alCerrarCapa = () => pintar();
  $('capa').append(crear('button', { className: 'pastilla primario', textContent: 'Ver mi música por ánimo', onclick: () => { cerrarCapa(); ir('animos'); } }));
}

function vistaAnimos(c) {
  $('titulo').textContent = 'Por ánimo';
  const hechas = pistas.filter((p) => analisis[p.id] && !analisis[p.id].x).length, faltan = pistas.filter((p) => !analisis[p.id]).length;
  const prog = crear('div', { className: 'barra-ia' }, crear('i'));
  prog.firstChild.style.width = `${pistas.length ? (hechas / pistas.length) * 100 : 0}%`;
  c.append(crear('section', { className: 'grupo vidrio ia' },
    crear('h3', { textContent: 'Oído de Cristal' }),
    crear('p', { textContent: hechas ? `${hechas} de ${pistas.length} canciones escuchadas` : 'Cristal escucha tus canciones y las separa por ánimo: energética, calmada, balada, triste y bailable. Ocurre en tu teléfono, sin internet.' }),
    hechas ? prog : null,
    crear('div', { className: 'acciones' },
      crear('button', { className: 'pastilla primario', onclick: () => analizarTodo(false) }, icono('destello'), faltan ? (hechas ? `Escuchar ${faltan} nuevas` : 'Empezar') : 'Todo escuchado'),
      hechas ? crear('button', { className: 'vidrio pastilla', onclick: () => hoja('Volver a escuchar todo', crear('p', { className: 'item', textContent: 'Tarda unos minutos y reemplaza lo detectado. Tus correcciones manuales se conservan.' }), item('Empezar de nuevo', hacer(() => analizarTodo(true)), true)) }, icono('refrescar'), 'Repetir') : null)));
  const claves = [...new Set([...MOODS_IA, ...Object.keys(ANIMOS).filter((k) => delAnimo(k).length)])];
  c.append(crear('div', { className: 'mosaicos amplios' }, ...claves.map((k) => {
    const n = delAnimo(k).length;
    return mosaico(ANIMOS[k], n ? can(n) : 'Sin canciones', { energia: 'destello', calma: 'luna', balada: 'corazon', triste: 'brote', bailable: 'azar' }[k] || 'nota', () => (n ? ir('animo', k) : aviso('Aún no hay canciones aquí', 2000)));
  })));
  if (hechas) c.append(crear('p', { className: 'nota', textContent: 'Es una estimación a partir del sonido (ritmo, fuerza, brillo y tonalidad). Si una canción quedó mal, corrígela desde ⋯ → Más opciones → Ánimo y momento.' }));
}
function vistaAnimo(c) {
  const ps = delAnimo(vista.clave).sort((a, b) => a.titulo.localeCompare(b.titulo));
  $('titulo').textContent = ANIMOS[vista.clave] || 'Ánimo';
  if (!ps.length) return ir('animos');
  c.append(botonesDeLista(ps), lista(ps));
}

/* ---------- Almacén amplio (IndexedDB) para datos que crecen ---------- */
function extra(modo, fn) {
  return new Promise((ok, mal) => {
    const t = db.transaction('extra', modo);
    const r = fn(t.objectStore('extra'));
    t.oncomplete = () => ok(r?.result);
    t.onerror = t.onabort = () => mal(t.error);
  });
}
const letraGuardada = (id) => extra('readonly', (s) => s.get(`letra|${id}`)).catch(() => '');
const guardarLetra = (id, texto) => extra('readwrite', (s) => { s.put(texto, `letra|${id}`); }).catch((e) => console.warn(e));
// Las letras antiguas ocupaban el almacenamiento pequeño: se mudan una sola vez
async function mudarLetras() {
  for (const clave of Object.keys(localStorage).filter((k) => k.startsWith('letra|'))) {
    await guardarLetra(clave.slice(6), localStorage.getItem(clave));
    localStorage.removeItem(clave);
  }
}

/* ---------- Si se editan las etiquetas fuera de la app, no se pierde nada ---------- */
async function transferir(vieja, nueva) {
  const de = vieja.id, a = nueva.id;
  const cambiar = (ids) => ids.map((x) => (x === de ? a : x));
  const mover = (objeto) => { if (de in objeto) { objeto[a] = objeto[de]; delete objeto[de]; } };
  if (favoritas.delete(de)) favoritas.add(a);
  listas.forEach((l) => (l.ids = cambiar(l.ids)));
  historial = cambiar(historial);
  [conteo, notas, estilo.flores, momentos, analisis].forEach(mover);
  Object.values(diario).forEach(mover);
  guardar('favoritas', [...favoritas]); guardarListas(); guardar('historial', historial);
  guardar('conteo', conteo); guardar('notas', notas); guardar('estilo', estilo);
  guardar('momentos', momentos); guardar('diario', diario); guardar('analisis', analisis);
  const desfase = leer(`desfase|${de}`, 0);
  if (desfase) guardar(`desfase|${a}`, desfase);
  const letra = await letraGuardada(de);
  if (letra) await guardarLetra(a, letra);
  const sesion = leer('sesion', null);
  if (sesion) guardar('sesion', { ...sesion, ids: cambiar(sesion.ids), original: cambiar(sesion.original), actual: sesion.actual === de ? a : sesion.actual });
  nueva.agregado = vieja.agregado;
  if (vieja.portadaPropia) { nueva.cover = vieja.cover; nueva.portadaPropia = true; }
  if (vieja.editado) Object.assign(nueva, { titulo: vieja.titulo, artista: vieja.artista, album: vieja.album, artistaAlbum: vieja.artistaAlbum, editado: true });
}

/* ---------- Jardín inmersivo ---------- */
// Pétalo con forma natural, nervadura y brillo, desde el centro (40,40) hacia arriba
function petalo(largo, ancho, clase, giro) {
  const y = 40 - largo;
  return svg('g', { transform: `rotate(${giro} 40 40)` },
    svg('path', { class: clase, d: `M40 40C${40 - ancho} ${40 - largo * 0.35} ${40 - ancho * 0.9} ${y - 1} ${40 - 2} ${y + 1}Q40 ${y + 4} 42 ${y + 1}C${40 + ancho * 0.9} ${y - 1} ${40 + ancho} ${40 - largo * 0.35} 40 40Z` }),
    svg('path', { class: 'vena', d: `M40 37Q${40 - ancho * 0.15} ${40 - largo * 0.5} 40 ${y + 8}` }));
}
const corona = (n, largo, ancho, clase, desfase = 0) => Array.from({ length: n }, (_, i) =>
  petalo(largo, ancho, typeof clase === 'string' ? clase : clase[i % clase.length], (360 / n) * i + desfase));
function estambres(r, fondo, punto) {
  return [svg('circle', { cx: 40, cy: 40, r, class: fondo }),
    ...Array.from({ length: 11 }, (_, i) => {
      const a = i * 2.4, d = Math.sqrt(i / 11) * r * 0.82;
      return svg('circle', { cx: 40 + Math.cos(a) * d, cy: 40 + Math.sin(a) * d, r: r * 0.13, class: punto });
    }),
    svg('circle', { cx: 40 - r * 0.3, cy: 40 - r * 0.35, r: r * 0.28, fill: '#fff6' })];
}

const HIERBA = (color, alto) => {
  let d = '';
  for (let x = 0; x < 200; x += 7) {
    const h = alto * (0.5 + ((x * 37) % 53) / 106);
    d += `M${x} 60Q${x + 1} ${60 - h * 0.6} ${x + ((x % 3) - 1) * 9} ${60 - h}Q${x + 5} ${60 - h * 0.5} ${x + 8} 60Z`;
  }
  return `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60"><path fill="${color}" d="${d}"/></svg>`)}")`;
};
function colinas(clase, color, copa, base) {
  const arbol = (x, y, r) => `<rect x="${x - 3}" y="${y}" width="6" height="${r * 1.4}" fill="#6b4f3f"/><circle cx="${x}" cy="${y}" r="${r}" fill="${copa}"/><circle cx="${x - r * 0.7}" cy="${y + r * 0.35}" r="${r * 0.7}" fill="${copa}"/><circle cx="${x + r * 0.7}" cy="${y + r * 0.3}" r="${r * 0.75}" fill="${copa}"/>`;
  const dibujo = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="220">${[[60, 96, 24], [185, 70, 17], [330, 104, 30], [430, 82, 18]].map(([x, y, r]) => arbol(x, y + base, r)).join('')}<path fill="${color}" d="M0 ${130 + base}Q90 ${80 + base} 200 ${122 + base}T480 ${130 + base}V220H0Z"/></svg>`;
  const capa = crear('div', { className: `colinas ${clase}` });
  capa.style.backgroundImage = `url("data:image/svg+xml,${encodeURIComponent(dibujo)}")`;
  return capa;
}

const INSECTOS = [
  ['mariposa', 'Mariposa', 1], ['abeja', 'Abeja', 3], ['catarina', 'Catarina', 6], ['libelula', 'Libélula', 10], ['luciernaga-oro', 'Luciérnaga dorada', 20],
];
const artistasOidos = () => new Set(pistas.filter((p) => conteo[p.id]).map((p) => p.artista)).size;
function insecto(tipo) {
  const el = (cx, cy, rx, ry, fill, giro = 0) => svg('ellipse', { cx, cy, rx, ry, fill, transform: `rotate(${giro} ${cx} ${cy})` });
  const alas = (c1, c2, ...m) => svg('g', { class: 'alas' }, ...m.map(([cx, cy, rx, ry, g], i) => el(cx, cy, rx, ry, i % 2 ? c2 : c1, g)));
  const dibujos = {
    mariposa: [alas('#ff9fc0', '#ffd1e0', [12, 12, 11, 8, 30], [28, 12, 11, 8, -30], [14, 26, 7, 6, -20], [26, 26, 7, 6, 20]), el(20, 19, 2, 11, '#5b3a4a')],
    abeja: [alas('#ffffffcc', '#ffffffcc', [15, 11, 6, 9, -30], [25, 11, 6, 9, 30]), el(20, 22, 12, 9, '#ffd34d'), el(18, 22, 2.5, 9, '#3a2c20'), el(25, 22, 2.5, 8, '#3a2c20'), el(32, 20, 3, 3, '#3a2c20')],
    catarina: [el(20, 22, 12, 11, '#e5484d'), el(20, 11, 6, 5, '#2b2226'), el(20, 22, 0.8, 11, '#2b2226'), el(14, 19, 2.5, 2.5, '#2b2226'), el(26, 19, 2.5, 2.5, '#2b2226'), el(15, 27, 2, 2, '#2b2226'), el(25, 27, 2, 2, '#2b2226')],
    libelula: [alas('#cdf3ffbb', '#e6fbffbb', [10, 14, 11, 3.5, 15], [30, 14, 11, 3.5, -15], [11, 21, 10, 3, -12], [29, 21, 10, 3, 12]), el(20, 22, 2.2, 15, '#3aa6b9'), el(20, 7, 4, 4, '#2d7f8e')],
    'luciernaga-oro': [el(20, 20, 14, 14, '#fff3a044'), el(20, 20, 7, 7, '#fff3a0'), el(20, 15, 3, 5, '#8a6d2f')],
  };
  return svg('svg', { viewBox: '0 0 40 40', 'aria-hidden': 'true', fill: 'none' }, ...dibujos[tipo]);
}

function tarjetaFlor(p) {
  const t = $('tarjetaFlor');
  if (!t) return;
  t.hidden = false;
  t.replaceChildren(
    crear('img', { src: portada(p), alt: '' }),
    crear('span', {}, crear('b', { textContent: p.titulo }),
      crear('small', { textContent: `${p.artista} · escuchada ${conteo[p.id] || 0} veces` })),
    crear('button', { ariaLabel: 'Abrir reproductor', onclick: () => abrirReproductor(true) }, icono('nota')),
    crear('button', { ariaLabel: 'Más opciones', onclick: () => menuCancion(p) }, icono('puntos')),
    crear('button', { ariaLabel: 'Pausar o reproducir', onclick: alternar }, icono('play')));
}

function pintarJardin() {
  const mundo = $('mundoJardin');
  const previo = mundo.querySelector('.paseo')?.scrollLeft || 0;
  const todas = plantadas();
  const vivas = todas.length > 160
    ? [...todas].sort((a, b) => (conteo[b.id] || 0) - (conteo[a.id] || 0)).slice(0, 160).sort((a, b) => semillaDe(a.id) - semillaDe(b.id))
    : todas;
  const momento = momentoDelDia();
  const FILAS = 4, PASO = 96;
  const columnas = Math.max(Math.ceil(vivas.length / FILAS), 1);
  const ancho = Math.max(innerWidth, columnas * PASO + 110);

  const prado = crear('div', { className: 'prado' });
  prado.style.width = `${ancho}px`;
  for (let f = 0; f < FILAS; f++) {
    const mata = crear('div', { className: `mata m${f}` });
    mata.style.backgroundImage = HIERBA(['#6fa05c', '#5b9150', '#478044', '#336b39'][f], 56);
    prado.append(mata);
  }
  const SILVESTRES = ['#ffffff', '#ffe27a', '#ffb3cb', '#cdb8ff', '#ffc08a'];
  for (let i = 0; i < Math.min(Math.round(ancho / 9), 220); i++) {
    const f = i % 3;
    const flor = crear('i', { className: `silvestre s${f}` });
    const azar = (k) => { const v = Math.sin((i + 1) * k) * 43758.5453; return v - Math.floor(v); };
    flor.style.cssText = `left:${azar(12.9898) * (ancho - 10)}px;bottom:${[62, 43, 22][f] + azar(78.233) * 17}%;--c:${SILVESTRES[Math.floor(azar(39.425) * SILVESTRES.length)]};animation-delay:-${azar(5.17) * 4}s`;
    prado.append(flor);
  }
  vivas.forEach((p, i) => {
    const s = semillaDe(p.id);
    // Pocas flores: se reparten por el ancho visible en vez de amontonarse
    const pocas = vivas.length < 12;
    const fila_ = pocas ? [2, 1, 3, 0][i % 4] : i % FILAS;
    const x = pocas ? 18 + (i * (ancho - 130)) / Math.max(vivas.length - 1, 1) + (s % 16)
      : 14 + Math.floor(i / FILAS) * PASO + (s % 34) + (fila_ % 2) * 36;
    const flor = crear('button', {
      className: `flor e-${etapa(p)} f${fila_}`, ariaLabel: `${p.titulo}, ${p.artista}`,
      onclick: () => { reproducirLista(vivas, vivas.indexOf(p), false); tarjetaFlor(p); },
    }, dibujarFlor(p), crear('small', { textContent: p.titulo }));
    flor.dataset.id = p.id;
    flor.classList.toggle('activa', cola[indice]?.id === p.id);
    flor.style.left = `${Math.min(x, ancho - 100)}px`;
    flor.style.setProperty('--retraso', `-${(s % 50) / 10}s`);
    colorDe(p).then((t) => flor.style.setProperty('--tono', (t + (s % 37) - 18 + 360) % 360));
    flor.style.setProperty('--alto', `${(s % 7) - 3}%`);
    flor.style.setProperty('--talla', 0.86 + (s % 29) / 100);
    prado.append(flor);
  });
  // Árboles ganados en las sesiones de concentración
  arboles.slice(-12).forEach((a, i) => {
    const e = svg('svg', { viewBox: '0 0 80 100', class: 'arbol', fill: 'none' },
      svg('path', { d: 'M36 100l2-44h6l2 44z', fill: '#7a5842' }),
      ...[[40, 36, 28], [22, 50, 17], [60, 49, 18], [40, 20, 18]].map(([cx, cy, r], k) => svg('circle', { cx, cy, r, fill: k % 2 ? '#7fb86a' : '#68a35c' })),
      ...[[30, 34], [52, 28], [48, 50], [22, 52]].map(([cx, cy]) => svg('circle', { cx, cy, r: 3, fill: '#ffc4d6' })));
    e.style.left = `${(i * 173 + 40) % Math.max(ancho - 90, 1)}px`;
    prado.prepend(e);
  });

  const paseo = crear('div', { className: 'paseo' }, prado);
  const lejos = colinas('lejos', '#9cc79a', '#8fb98f', 0);
  const cerca = colinas('cerca', '#7aae6d', '#5f9a5c', 22);
  paseo.onscroll = () => {
    lejos.style.backgroundPositionX = `${-paseo.scrollLeft * 0.15}px`;
    cerca.style.backgroundPositionX = `${-paseo.scrollLeft * 0.4}px`;
  };

  const ganados = INSECTOS.filter(([, , meta]) => artistasOidos() >= meta);
  const volando = [...ganados.map(([t]) => t), ...logrados().map(() => 'mariposa')].slice(0, 9).map((t, i) => {
    const b = crear('span', { className: `bicho ${t}` }, insecto(t));
    b.style.cssText = `left:${6 + (i * 37) % 80}%;top:${26 + (i * 17) % 42}%;animation-delay:-${i * 2.3}s;animation-duration:${11 + (i % 4) * 3}s`;
    return b;
  });
  const luces = Array.from({ length: 22 }, (_, i) => {
    const l = crear('i', { className: 'luciernaga' });
    l.style.cssText = `left:${(i * 31) % 96}%;top:${28 + (i * 23) % 64}%;animation-delay:-${i * 0.6}s`;
    return l;
  });
  const estrellas = Array.from({ length: 36 }, (_, i) => {
    const e = crear('i', { className: 'estrella' });
    e.style.cssText = `left:${(i * 47) % 98}%;top:${(i * 29) % 40}%;animation-delay:-${i * 0.4}s`;
    return e;
  });
  const redondo = (nombre, etiqueta, onclick) => crear('button', { className: 'j-boton', ariaLabel: etiqueta, title: etiqueta, onclick }, icono(nombre));
  const saludos = { amanecer: 'El jardín despierta', dia: 'Tu jardín al sol', atardecer: 'Hora dorada', noche: 'El jardín sueña' };

  mundo.className = momento;
  mundo.replaceChildren(...[
    ...estrellas, crear('div', { className: 'astro' }),
    crear('div', { className: 'nube n1' }), crear('div', { className: 'nube n2' }),
    lejos, cerca, paseo, ...volando, ...luces,
    crear('div', { className: 'primer-plano' }),
    crear('header', {},
      redondo('abajo', 'Salir del jardín', () => ir('inicio')),
      crear('div', {}, crear('h2', { textContent: saludos[momento] }),
        crear('small', { textContent: `${todas.length} flores · ${pistas.length - todas.length} semillas` }))),
    crear('nav', { className: 'j-lado' },
      redondo('destello', 'Regar una semilla', () => {
        const dormidas = pistas.filter((p) => etapa(p) === 'semilla');
        if (!dormidas.length) return aviso('Ya no quedan semillas');
        const p = dormidas[Math.floor(Math.random() * dormidas.length)];
        reproducirLista([p], 0, false);
        tarjetaFlor(p);
        aviso('Semilla regada: brotará al escucharla', 3000);
      }),
      redondo('nota', 'Sonidos del jardín', () => {
        const orden_ = ['', 'grillos', 'arroyo', 'lluvia'];
        const sig = orden_[(orden_.indexOf(sonidoActual) + 1) % orden_.length];
        sonar(sig);
        aviso(sig ? SONIDOS[sig] : 'Silencio', 2000);
      }),
      redondo('letra', 'Qué significa cada flor', () => hoja('Tu jardín',
        ...['Brote: recién escuchada', 'Flor: escuchada 3 veces', 'Gran flor: escuchada 10 veces', 'Halo dorado: favorita', 'Mariposa blanca: guarda un recuerdo', 'Árboles: sesiones de concentración']
          .map((t) => crear('p', { className: 'item', textContent: t })),
        crear('p', { className: 'item', textContent: `Insectos por artistas escuchados (${artistasOidos()}): ${INSECTOS.map(([, n, m]) => `${n} ${m}`).join(', ')}` })))),
    !vivas.length && crear('p', { className: 'sin-flores', textContent: 'Tu jardín espera su primera flor. Toca el destello para regar una semilla.' }),
    crear('div', { id: 'tarjetaFlor', hidden: true })].filter(Boolean));
  mundo.hidden = false;
  paseo.scrollLeft = previo;
  if (cola[indice]) tarjetaFlor(cola[indice]);
}

/* ---------- Vistas ---------- */
function fila(p, lista, i, { numero = false, borrable = true } = {}) {
  const tocar = crear('button', { className: 'tocar', onclick: () => reproducirLista(lista, i) },
    numero ? crear('span', { className: 'num', textContent: p.numero || i + 1 })
      : crear('img', { src: portada(p), alt: '', loading: 'lazy' }),
    crear('span', { className: 'texto' },
      crear('b', { textContent: p.titulo }),
      crear('small', { textContent: p.artista })),
    crear('i', { className: 'eq', ariaHidden: 'true' }, crear('b', {}), crear('b', {}), crear('b', {})),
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

const can = (n) => (n === 1 ? '1 canción' : `${n} canciones`);
function ir(nombre, clave) {
  cerrarHoja();
  vista = { nombre, clave };
  pintar();
  florecer();
  scrollTo(0, 0);
  const cont = $('contenido');
  cont.classList.remove('entra');
  void cont.offsetWidth;
  cont.classList.add('entra');
}

function pintar() {
  const c = $('contenido');
  const titulos = { inicio: 'Inicio', albumes: 'Álbumes', artistas: 'Artistas', canciones: 'Canciones', listas: 'Listas', buscar: 'Buscar' };
  const seccion = { album: 'albumes', artista: 'artistas', coleccion: 'listas', lista: 'listas', jardin: 'inicio', recuerdos: 'listas', personalizar: 'inicio', magia: 'inicio', animos: 'inicio', animo: 'inicio', biblioteca: 'inicio', revisar: 'inicio', diario: 'inicio', carpetas: 'inicio', carpeta: 'inicio' }[vista.nombre] || vista.nombre;
  document.querySelectorAll('#nav button').forEach((b) =>
    b.dataset.vista === seccion ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  $('titulo').textContent = titulos[seccion];
  document.body.dataset.seccion = seccion;
  $('busqueda').hidden = vista.nombre !== 'buscar';
  c.replaceChildren();
  if (vista.nombre !== 'jardin') { $('mundoJardin').hidden = true; $('mundoJardin').replaceChildren(); }

  if (!pistas.length && vista.nombre !== 'personalizar') {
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
      tarjeta(nombre, `${can(ps.length)}`, portada(ps.find((p) => p.cover)), () => ir('artista', nombre), true))));
  } else if (vista.nombre === 'canciones') {
    vistaCanciones(c);
  } else if (vista.nombre === 'personalizar') {
    vistaPersonalizar(c);
  } else if (vista.nombre === 'jardin') {
    pintarJardin();
  } else if (vista.nombre === 'magia') {
    vistaMagia(c);
  } else if (vista.nombre === 'animos') {
    vistaAnimos(c);
  } else if (vista.nombre === 'animo') {
    vistaAnimo(c);
  } else if (vista.nombre === 'biblioteca') {
    vistaBiblioteca(c);
  } else if (vista.nombre === 'revisar') {
    vistaRevisar(c);
  } else if (vista.nombre === 'diario') {
    vistaDiario(c);
  } else if (vista.nombre === 'carpetas') {
    vistaCarpetas(c);
  } else if (vista.nombre === 'carpeta') {
    const ps = pistas.filter((x) => x.carpeta === vista.clave).sort((a, b) => a.titulo.localeCompare(b.titulo));
    if (!ps.length) return ir('carpetas');
    $('titulo').textContent = nombreCarpeta(vista.clave);
    c.append(botonesDeLista(ps), lista(ps));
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
    const cab = crear('div', { className: 'cabecera' },
      crear('img', { src: portada(ps.find((p) => p.cover)), alt: '' }),
      crear('div', {},
        crear('p', { textContent: esAlbum ? ps[0].artistaAlbum : 'Artista' }),
        crear('small', { textContent: `${can(ps.length)} · ${Math.round(ps.reduce((s, p) => s + p.duracion, 0) / 60)} min` }),
        crear('div', { className: 'acciones' },
          crear('button', { className: 'pastilla primario', onclick: () => reproducirLista(ps, 0) }, icono('play'), 'Reproducir'),
          crear('button', { className: 'vidrio pastilla', onclick: () => {
            aleatorio = true;
            $('aleatorio').setAttribute('aria-pressed', 'true');
            reproducirLista(ps, Math.floor(Math.random() * ps.length));
          } }, icono('azar'), 'Aleatorio'),
          crear('button', { className: 'vidrio pastilla', onclick: () => marcarAnimo(ps, `Ánimo para ${can(ps.length)}`) }, icono('brote'), 'Ánimo'))));
    colorDe(ps.find((x) => x.cover) || ps[0]).then((t) => cab.style.setProperty('--tono', t));
    c.append(cab, lista(ps, { numero: esAlbum }));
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
  if (!texto) texto = (await letraGuardada(p.id)) || '';
  let fallo = false;
  if (!texto) {
    try {
      texto = (await buscarEnInternet(p)) || '';
      if (texto) await guardarLetra(p.id, texto);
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
  puntoA = puntoB = null;
  pintarFragmento();
  desfaseLetra = leer(`desfase|${p.id}`, 0);
  if (desde) audio.addEventListener('loadedmetadata', () => { if (miTurno === turno) audio.currentTime = desde; }, { once: true });
  cargarLetra(p, blob, miTurno);

  const img = portada(p);
  $('mini').hidden = false;
  $('miniPortada').src = $('repPortada').src = img;
  colorDe(p).then((t) => $('mini').style.setProperty('--tono', t));
  $('repFondo').style.backgroundImage = `url("${img}")`;
  $('miniTitulo').textContent = $('repTitulo').textContent = p.titulo;
  $('miniArtista').textContent = p.artista;
  $('repArtista').textContent = `${p.artista} — ${p.album}`;
  $('reproductor').querySelector('.marco').dataset.titulo = p.titulo;
  tenir(p);
  $('tTotal').textContent = tiempo(p.duracion);
  document.querySelectorAll('.fila, .flor').forEach((f) => f.classList.toggle('activa', f.dataset.id === p.id));
  if (!$('mundoJardin').hidden) tarjetaFlor(p);
  pintarCola();
  enviarCaratula(p);
  pintarCorazon();
  mostrarRecuerdo(p);
  pintarCoche();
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
  if (abrir) requestAnimationFrame(armarEnredadera);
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
  avanzar($('progreso').value / 1000);
  $('tActual').textContent = tiempo(($('progreso').value / 1000) * audio.duration);
};
$('progreso').onchange = () => {
  if (audio.duration) audio.currentTime = ($('progreso').value / 1000) * audio.duration;
  arrastrando = false;
};
$('volumen').oninput = ajustarVolumen;
// iOS controla el volumen solo con los botones físicos
if (/iPhone|iPad/.test(navigator.userAgent)) document.querySelector('.volumen').hidden = true;

const avanzar = (r) => {
  const b = $('barraViva');
  b.style.setProperty('--avance', `${r * 100}%`);
  b.style.setProperty('--vy', `${(vidY(r * (Number(b.dataset.w) || 320)) - 20).toFixed(1)}px`);
};
audio.ontimeupdate = () => {
  if (puntoB != null && audio.currentTime >= puntoB) audio.currentTime = puntoA;
  if (suave || dormirSuave) ajustarVolumen();
  seguirLetra();
  const r = audio.duration ? audio.currentTime / audio.duration : 0;
  $('miniProgreso').style.width = `${r * 100}%`;
  if (!arrastrando) {
    $('progreso').value = r * 1000;
    avanzar(r);
    $('tActual').textContent = tiempo(audio.currentTime);
  }
};
audio.onplay = audio.onpause = () => {
  document.querySelectorAll('.icono-play')
    .forEach((u) => u.setAttribute('href', audio.paused ? '#i-play' : '#i-pausa'));
  document.body.classList.toggle('sonando', !audio.paused);
  vigilarFundido();
  pintarCoche();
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

$('btnBuscar').hidden = true; // se usa desde Ajustes → Música del teléfono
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
    repartir();
    await mudarLetras();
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
  revisarCartas();
})();
