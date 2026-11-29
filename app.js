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
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#726e68"/><stop offset="1" stop-color="#371e1e"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/><path d="M42 32l26-5v35a8 7 0 1 1-4-6V37l-18 3.500V68a8 7 0 1 1-4-6z" fill="#fff" opacity=".85"/></svg>');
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
    borrable && crear('button', { className: 'borrar', ariaLabel: `Quitar ${p.titulo}`, onclick: () => borrar(p) }, icono('quitar')));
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
  vista = { nombre, clave };
  pintar();
  scrollTo(0, 0);
}

function pintar() {
  const c = $('contenido');
  const titulos = { inicio: 'Inicio', albumes: 'Álbumes', artistas: 'Artistas', canciones: 'Canciones', buscar: 'Buscar' };
  const seccion = { album: 'albumes', artista: 'artistas' }[vista.nombre] || vista.nombre;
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
    const recientes = [...pistas].sort((a, b) => b.agregado - a.agregado);
    c.append(crear('h2', { className: 'seccion', textContent: 'Añadido recientemente' }),
      rejillaAlbumes(recientes.slice(0, 60)));
  } else if (vista.nombre === 'albumes') {
    c.append(rejillaAlbumes(porAlbum()));
  } else if (vista.nombre === 'artistas') {
    const grupos = [...agrupar(porAlbum(), (p) => p.artistaAlbum)].sort((a, b) => a[0].localeCompare(b[0]));
    c.append(crear('div', { className: 'rejilla' }, ...grupos.map(([nombre, ps]) =>
      tarjeta(nombre, `${ps.length} canciones`, portada(ps.find((p) => p.cover)), () => ir('artista', nombre), true))));
  } else if (vista.nombre === 'canciones') {
    c.append(lista(porTitulo()));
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
  c.append(r.length ? lista(r) : crear('p', { textContent: 'Sin resultados' }));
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
      onclick: () => { audio.currentTime = l.t; audio.play().catch(() => {}); },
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
  while (i + 1 < lineas.length && lineas[i + 1].t <= audio.currentTime + 0.2) i++;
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
function reproducirLista(items, i) {
  colaOriginal = [...items];
  const elegida = items[i];
  cola = aleatorio ? [elegida, ...mezclar(items.filter((p) => p !== elegida))] : [...items];
  indice = cola.indexOf(elegida);
  cargar();
  abrirReproductor(true); // la carátula se expande al elegir una canción
}

async function cargar() {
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
  document.querySelectorAll('.fila').forEach((f) => f.classList.toggle('activa', f.dataset.id === p.id));
  pintarCola();
  enviarCaratula(p);

  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: p.titulo, artist: p.artista, album: p.album,
      artwork: p.cover ? [{ src: img, type: p.cover.type }] : [],
    });
  }
  audio.play().catch((e) => {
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
audio.onended = () => siguiente(true);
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
  if (e.key === 'Escape') abrirReproductor(false);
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
  pintar();
  pintarCola();
  if (nativo && db) {
    await sincronizar();
    nativo.pedirPermisos(false);
  }
})();
