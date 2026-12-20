/* RS_Viewer shared: minimal ZIP writer (store method, UTF-8 file names) for PNG exports */
window.RS = window.RS || {};
RS.ZipStore = (() => {
  "use strict";

  function u16(v) { return v & 0xFFFF; }
  function u32(v) { return v >>> 0; }

  function dosDateTime(d) {
    const year = Math.max(1980, d.getFullYear());
    return {
      time: u16(((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((Math.floor(d.getSeconds() / 2)) & 31)),
      date: u16((((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31))
    };
  }

  // files: [{ name: string, data: Uint8Array | ArrayBuffer }]
  function create(files) {
    const enc = new TextEncoder();
    const { time, date } = dosDateTime(new Date());
    const entries = [];
    let localSize = 0, centralSize = 0;

    for (const f of files) {
      const nameBytes = enc.encode(String(f.name || "file"));
      const data = f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data);
      const crc = RS.CRC32.bytes(data) >>> 0;
      entries.push({ nameBytes, data, crc, offset: localSize });
      localSize += 30 + nameBytes.length + data.length;
      centralSize += 46 + nameBytes.length;
    }

    const out = new Uint8Array(localSize + centralSize + 22);
    const dv = new DataView(out.buffer);
    let p = 0;

    function writeLocal(e) {
      dv.setUint32(p, 0x04034b50, true); p += 4;
      dv.setUint16(p, 20, true); p += 2;         // version needed
      dv.setUint16(p, 0x0800, true); p += 2;     // UTF-8 file name flag
      dv.setUint16(p, 0, true); p += 2;          // method: store
      dv.setUint16(p, time, true); p += 2;
      dv.setUint16(p, date, true); p += 2;
      dv.setUint32(p, e.crc, true); p += 4;
      dv.setUint32(p, e.data.length, true); p += 4;
      dv.setUint32(p, e.data.length, true); p += 4;
      dv.setUint16(p, e.nameBytes.length, true); p += 2;
      dv.setUint16(p, 0, true); p += 2;          // extra length
      out.set(e.nameBytes, p); p += e.nameBytes.length;
      out.set(e.data, p); p += e.data.length;
    }
    function writeCentral(e) {
      dv.setUint32(p, 0x02014b50, true); p += 4;
      dv.setUint16(p, 20, true); p += 2;         // version made by
      dv.setUint16(p, 20, true); p += 2;         // version needed
      dv.setUint16(p, 0x0800, true); p += 2;
      dv.setUint16(p, 0, true); p += 2;
      dv.setUint16(p, time, true); p += 2;
      dv.setUint16(p, date, true); p += 2;
      dv.setUint32(p, e.crc, true); p += 4;
      dv.setUint32(p, e.data.length, true); p += 4;
      dv.setUint32(p, e.data.length, true); p += 4;
      dv.setUint16(p, e.nameBytes.length, true); p += 2;
      dv.setUint16(p, 0, true); p += 2;          // extra
      dv.setUint16(p, 0, true); p += 2;          // comment
      dv.setUint16(p, 0, true); p += 2;          // disk start
      dv.setUint16(p, 0, true); p += 2;          // internal attrs
      dv.setUint32(p, 0, true); p += 4;          // external attrs
      dv.setUint32(p, e.offset, true); p += 4;
      out.set(e.nameBytes, p); p += e.nameBytes.length;
    }

    for (const e of entries) writeLocal(e);
    const cdOffset = p;
    for (const e of entries) writeCentral(e);
    const cdSize = p - cdOffset;

    dv.setUint32(p, 0x06054b50, true); p += 4;
    dv.setUint16(p, 0, true); p += 2;
    dv.setUint16(p, 0, true); p += 2;
    dv.setUint16(p, entries.length, true); p += 2;
    dv.setUint16(p, entries.length, true); p += 2;
    dv.setUint32(p, cdSize, true); p += 4;
    dv.setUint32(p, cdOffset, true); p += 4;
    dv.setUint16(p, 0, true); p += 2;

    return out;
  }

  return { create };
})();
