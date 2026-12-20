/* RS_Viewer shared: binary / text helpers */
window.RS = window.RS || {};
RS.Bin = (() => {
  "use strict";
  const decoders = Object.create(null);

  function decoder(enc) {
    if (!(enc in decoders)) {
      try { decoders[enc] = new TextDecoder(enc); }
      catch (e) { decoders[enc] = null; }
    }
    return decoders[enc];
  }

  // CP949 (WHATWG label: euc-kr) with UTF-8 fallback.
  function decodeCp949(u8) {
    const td = decoder("euc-kr") || decoder("utf-8");
    if (!td) return Array.from(u8, b => String.fromCharCode(b)).join("");
    try { return td.decode(u8); } catch (e) { return ""; }
  }

  function decodeUtf8(u8) {
    const td = decoder("utf-8");
    if (!td) return "";
    try { return td.decode(u8); } catch (e) { return ""; }
  }

  // NUL-terminated fixed-length string (CP949).
  function fixedString(u8, off, len, enc) {
    const end = Math.min(u8.length, off + len);
    let z = off;
    while (z < end && u8[z] !== 0) z++;
    if (z <= off) return "";
    const sub = u8.subarray(off, z);
    return (enc ? (decoder(enc) ? decoder(enc).decode(sub) : "") : decodeCp949(sub)).trim();
  }

  function hex(bytes, n) {
    const len = Math.min(bytes.length, n == null ? 16 : n);
    let s = "";
    for (let i = 0; i < len; i++) {
      if (i) s += " ";
      s += bytes[i].toString(16).padStart(2, "0");
    }
    return s;
  }

  function hexToBytes(hexStr) {
    const clean = hexStr.replace(/\s+/g, "");
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
    return out;
  }

  function asArrayBuffer(buf) {
    if (buf instanceof ArrayBuffer) return buf;
    if (ArrayBuffer.isView(buf)) return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    throw new Error("バッファを読み取れません");
  }

  function baseName(path) { return String(path || "").replace(/\\/g, "/").split("/").pop() || ""; }

  function dirName(path) {
    const p = String(path || "").replace(/\\/g, "/");
    const i = p.lastIndexOf("/");
    return i < 0 ? "" : p.slice(0, i);
  }

  function stripExt(name) { return String(name || "").replace(/\.[^.\\/]+$/, ""); }

  function normalizePath(path) {
    return String(path || "").replace(/\\/g, "/").replace(/^\/+/, "");
  }

  return { decodeCp949, decodeUtf8, fixedString, hex, hexToBytes, asArrayBuffer, baseName, dirName, stripExt, normalizePath };
})();
