/* RS_Viewer shared: IEEE CRC-32 (zlib compatible) for !C4 file-name keys */
window.RS = window.RS || {};
RS.CRC32 = (() => {
  "use strict";
  const TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  // Non-ASCII characters are ignored (ASCII-only file-name hash convention).
  function ascii(text) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code > 0x7F) continue;
      c = TABLE[(c ^ code) & 0xFF] ^ (c >>> 8);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function bytes(u8) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function filename(filename) {
    const base = String(filename || "").replace(/\\/g, "/").split("/").pop() || "";
    return ascii(base.toLowerCase());
  }

  return { ascii, bytes, filename };
})();
