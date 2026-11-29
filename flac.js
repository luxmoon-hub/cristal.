// Lector de metadatos FLAC (STREAMINFO, VORBIS_COMMENT y PICTURE).
// Solo lee la cabecera del archivo, nunca el audio completo.
async function leerFlac(file) {
  const bytes = async (ini, len) => new Uint8Array(await file.slice(ini, ini + len).arrayBuffer());
  const texto = new TextDecoder('utf-8');
  let pos = 0;
  let h = await bytes(0, 10);
  // Algunos programas anteponen una etiqueta ID3v2
  if (h[0] === 0x49 && h[1] === 0x44 && h[2] === 0x33) {
    pos = 10 + ((h[6] << 21) | (h[7] << 14) | (h[8] << 7) | h[9]) + (h[5] & 0x10 ? 10 : 0);
  }
  if (texto.decode(await bytes(pos, 4)) !== 'fLaC') throw new Error('No es un archivo FLAC válido');
  pos += 4;

  const meta = { tags: {}, cover: null, duration: 0, sampleRate: 0, bits: 0 };
  let ultimo = false, tipoPortada = -1;
  while (!ultimo && pos + 4 <= file.size) {
    h = await bytes(pos, 4);
    ultimo = (h[0] & 0x80) !== 0;
    const tipo = h[0] & 0x7f;
    const len = (h[1] << 16) | (h[2] << 8) | h[3];
    pos += 4;
    if (tipo === 0 || tipo === 4 || tipo === 6) {
      const d = await bytes(pos, len);
      const v = new DataView(d.buffer);
      if (tipo === 0 && len >= 18) {
        meta.sampleRate = (d[10] << 12) | (d[11] << 4) | (d[12] >> 4);
        meta.bits = (((d[12] & 1) << 4) | (d[13] >> 4)) + 1;
        const muestras = (d[13] & 0x0f) * 2 ** 32 + v.getUint32(14);
        meta.duration = meta.sampleRate ? muestras / meta.sampleRate : 0;
      } else if (tipo === 4) {
        let p = 4 + v.getUint32(0, true);
        const n = v.getUint32(p, true); p += 4;
        for (let i = 0; i < n && p + 4 <= len; i++) {
          const l = v.getUint32(p, true); p += 4;
          const s = texto.decode(d.subarray(p, p + l)); p += l;
          const eq = s.indexOf('=');
          if (eq > 0) {
            const k = s.slice(0, eq).toUpperCase();
            if (!(k in meta.tags)) meta.tags[k] = s.slice(eq + 1).trim();
          }
        }
      } else if (tipo === 6) {
        let p = 0;
        const u32 = () => { const x = v.getUint32(p); p += 4; return x; };
        const clase = u32();
        const ml = u32();
        const mime = texto.decode(d.subarray(p, p + ml)); p += ml;
        const dl = u32(); p += dl + 16;
        const tam = u32();
        // Preferimos la portada frontal (tipo 3)
        if (/^image\/(jpe?g|png|webp|gif)$/i.test(mime) && (tipoPortada === -1 || clase === 3)) {
          meta.cover = new Blob([d.slice(p, p + tam)], { type: mime });
          tipoPortada = clase;
        }
      }
    }
    pos += len;
  }
  return meta;
}

/* ---------- MP3 (etiquetas ID3v2) ---------- */
async function leerAudio(file) {
  const bytes = async (ini, len) => new Uint8Array(await file.slice(ini, ini + len).arrayBuffer());
  const h = await bytes(0, 10);
  const id3 = h[0] === 0x49 && h[1] === 0x44 && h[2] === 0x33;
  const tam = id3 ? (h[6] << 21) | (h[7] << 14) | (h[8] << 7) | h[9] : 0;
  const inicio = id3 ? 10 + tam + (h[5] & 0x10 ? 10 : 0) : 0;
  const firma = await bytes(inicio, 4);
  if (String.fromCharCode(...firma) === 'fLaC') return { ...(await leerFlac(file)), formato: 'FLAC' };

  const meta = { tags: {}, cover: null, duration: 0, sampleRate: 0, bits: 0, formato: 'MP3' };
  const ver = h[3];
  if (!id3 || ver < 2 || ver > 4) return meta; // sin etiquetas: se usa el nombre del archivo
  const sinRelleno = (a) => a.filter((x, i) => !(x === 0 && a[i - 1] === 0xff));
  let d = await bytes(10, tam);
  if (ver === 3 && h[5] & 0x80) d = sinRelleno(d);
  const u32 = (p) => ((d[p] << 24) | (d[p + 1] << 16) | (d[p + 2] << 8) | d[p + 3]) >>> 0;
  const seguro = (p) => (d[p] << 21) | (d[p + 1] << 14) | (d[p + 2] << 7) | d[p + 3];
  let pos = 0;
  if (ver > 2 && h[5] & 0x40) pos = ver === 3 ? 4 + u32(0) : seguro(0);

  const nombres = { TIT2: 'TITLE', TT2: 'TITLE', TPE1: 'ARTIST', TP1: 'ARTIST', TPE2: 'ALBUMARTIST', TP2: 'ALBUMARTIST',
    TALB: 'ALBUM', TAL: 'ALBUM', TRCK: 'TRACKNUMBER', TRK: 'TRACKNUMBER', TPOS: 'DISCNUMBER', TPA: 'DISCNUMBER' };
  const codigos = ['windows-1252', 'utf-16', 'utf-16be', 'utf-8'];
  const leer = (a, c) => new TextDecoder(codigos[c] || 'utf-8').decode(a);
  const ancho = (c) => (c === 1 || c === 2 ? 2 : 1);
  const fin = (a, p, c) => { // posición del terminador nulo
    const n = ancho(c);
    while (p + n <= a.length && (a[p] !== 0 || (n === 2 && a[p + 1] !== 0))) p += n;
    return p;
  };
  const corto = ver === 2;
  const cabecera = corto ? 6 : 10;
  let tipoPortada = -1;
  while (pos + cabecera <= d.length && d[pos] !== 0) {
    const id = String.fromCharCode(...d.subarray(pos, pos + (corto ? 3 : 4)));
    const len = corto ? (d[pos + 3] << 16) | (d[pos + 4] << 8) | d[pos + 5] : ver === 4 ? seguro(pos + 4) : u32(pos + 4);
    const banderas = corto ? 0 : d[pos + 9];
    pos += cabecera;
    let a = d.subarray(pos, pos + len);
    pos += len;
    if (!len || (ver === 4 && banderas & 0x0c) || (ver === 3 && banderas & 0xc0)) continue; // comprimido o cifrado
    if (ver === 4 && banderas & 0x01) a = a.subarray(4);
    if (ver === 4 && (banderas & 0x02 || h[5] & 0x80)) a = sinRelleno(a);
    const c = a[0];
    if (nombres[id]) {
      const v = leer(a.subarray(1), c).split('\0')[0].trim();
      if (v) meta.tags[nombres[id]] = v;
    } else if (id === 'USLT' || id === 'ULT') {
      const p = fin(a, 4, c) + ancho(c);
      meta.tags.LYRICS = leer(a.subarray(p), c).replace(/\0/g, '');
    } else if (id === 'APIC' || id === 'PIC') {
      let p = 1, mime;
      if (corto) {
        mime = leer(a.subarray(1, 4), 0).toUpperCase() === 'PNG' ? 'image/png' : 'image/jpeg';
        p = 4;
      } else {
        const z = fin(a, 1, 0);
        mime = leer(a.subarray(1, z), 0);
        p = z + 1;
      }
      const clase = a[p];
      p = fin(a, p + 1, c) + ancho(c);
      if (mime === 'image/jpg') mime = 'image/jpeg';
      if (/^image\/(jpeg|png|webp|gif)$/i.test(mime) && (tipoPortada === -1 || clase === 3)) {
        meta.cover = new Blob([a.slice(p)], { type: mime });
        tipoPortada = clase;
      }
    }
  }
  return meta;
}
