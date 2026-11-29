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
