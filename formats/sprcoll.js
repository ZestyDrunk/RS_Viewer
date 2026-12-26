/*
  RS_Viewer — sprite_collection (SPRCOLL) モジュール
    RAWASST の payload にある独自形式 "SPRCOLL\0" を解析する。
      0x00  magic "SPRCOLL\0"
      0x08  <HHIIIIIIIIII> (44B): fv, hs, tot, n, ts, rle, ot, js, tail, f1, f2, ns
            n    = エントリー数
            ts   = エントリーテーブル長 (1件 = ts / n バイト)
            tail = オフセット表の位置 (payload 先頭から)
            ot   = JSON メタデータの位置 (tail から)
            js   = JSON メタデータ長
      0x34  entry[n]: <6I> ro, rs, w, h, nameOffset, nameLength + GUID 16B
            ro = 52 + ts からの相対位置、rs = RLE バイト長
      names: 52 + ts + rle から ns バイト (UTF-8)
      offsets: tail から u32 × (n+1) → JSON 内のスライス位置
      pixels: u32 ワード列の RLE。word の bit31=1 なら次の word を下位31bit 回繰り返す、
              0 なら次の下位31bit 個の word をそのまま並べる。画素は BGRA バイト列。
*/
window.RS = window.RS || {};
RS.Formats = RS.Formats || {};
RS.Formats.SprColl = (() => {
  "use strict";
  const decoder = new TextDecoder("utf-8");
  const cp949 = (() => { try { return new TextDecoder("euc-kr"); } catch (e) { return null; } })();

  function decodeText(bytes) {
    if (!bytes || !bytes.length) return "";
    try { return decoder.decode(bytes); }
    catch (e) { return cp949 ? cp949.decode(bytes) : ""; }
  }
  function guidString(bytes, off) {
    // Python 版 uuid.UUID(bytes=...) と同じく、16 バイトをそのまま 8-4-4-4-12 の hex に並べる
    const hex = "0123456789abcdef";
    let s = "";
    for (let i = 0; i < 16; i++) {
      if (i === 4 || i === 6 || i === 8 || i === 10) s += "-";
      const b = bytes[off + i];
      s += hex[b >> 4] + hex[b & 15];
    }
    return s;
  }
  function parseHeader(bytes) {
    if (!bytes || bytes.length < 52) throw new Error("SPRCOLL ヘッダが短すぎます");
    let magic = "";
    for (let i = 0; i < 7; i++) magic += String.fromCharCode(bytes[i]);
    if (magic !== "SPRCOLL" || bytes[7] !== 0) throw new Error("SPRCOLL ではありません");
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      fv: dv.getUint16(8, true), hs: dv.getUint16(10, true), tot: dv.getUint32(12, true),
      n: dv.getUint32(16, true), ts: dv.getUint32(20, true), rle: dv.getUint32(24, true),
      ot: dv.getUint32(28, true), js: dv.getUint32(32, true), tail: dv.getUint32(36, true),
      f1: dv.getUint32(40, true), f2: dv.getUint32(44, true), ns: dv.getUint32(48, true)
    };
  }

  // h: parseHeader の結果, entriesBuf/namesBuf/offsetsBuf/jsonBuf: 各領域の Uint8Array
  function buildCollection(h, entriesBuf, namesBuf, offsetsBuf, jsonBuf) {
    const n = h.n;
    if (h.ts > 0 && !n) throw new Error("SPRCOLL エントリー数が 0 です");
    const es = n ? Math.floor(h.ts / n) : 0;
    if (n && (es < 40 || es * n > entriesBuf.length)) throw new Error("SPRCOLL エントリーテーブルが不正です");
    if (offsetsBuf.length < (n + 1) * 4) throw new Error("SPRCOLL オフセット表が短すぎます");
    const odv = new DataView(offsetsBuf.buffer, offsetsBuf.byteOffset, offsetsBuf.byteLength);
    const edv = new DataView(entriesBuf.buffer, entriesBuf.byteOffset, entriesBuf.byteLength);
    const entries = [];
    const byGuid = new Map(), byName = new Map(), byTag = new Map();
    const jsonText = decodeText(jsonBuf);
    for (let i = 0; i < n; i++) {
      const base = i * es;
      const ro = edv.getUint32(base, true), rs = edv.getUint32(base + 4, true);
      const w = edv.getUint32(base + 8, true), ht = edv.getUint32(base + 12, true);
      const no = edv.getUint32(base + 16, true), nl = edv.getUint32(base + 20, true);
      const guid = guidString(entriesBuf, base + 24);
      const name = (no + nl <= namesBuf.length) ? decodeText(namesBuf.subarray(no, no + nl)) : "";
      let meta = {};
      const s0 = odv.getUint32(i * 4, true), s1 = odv.getUint32((i + 1) * 4, true);
      if (s1 > s0 && s1 <= jsonBuf.length) {
        const txt = decodeText(jsonBuf.subarray(s0, s1));
        if (txt && txt !== "{}") { try { meta = JSON.parse(txt) || {}; } catch (e) { meta = {}; } }
      }
      const tag = typeof meta.tag === "string" ? meta.tag : "";
      const ent = { i, name, tag, w, h: ht, guid, guidLower: guid.toLowerCase(), ro, rs, meta };
      entries.push(ent);
      byGuid.set(ent.guidLower, ent);
      if (name && !byName.has(name)) byName.set(name, ent);
      if (tag && !byTag.has(tag)) byTag.set(tag, ent);
    }
    return {
      ...h, entries, byGuid, byName, byTag, json: jsonText,
      entrySize: es, dataBase: 52 + h.ts
    };
  }

  // ペイロード全体 (RAWASST の payloadOffset..payloadOffset+payloadLength) から解析
  function parse(payload) {
    const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    const h = parseHeader(bytes);
    if (h.ts > bytes.length || h.n > 1000000) throw new Error("SPRCOLL サイズが不正です");
    const entriesStart = 52;
    const dataBase = entriesStart + h.ts;
    const namesStart = dataBase + h.rle;
    const jsonStart = h.tail + h.ot;
    if (dataBase > bytes.length || namesStart + h.ns > bytes.length || h.tail + (h.n + 1) * 4 > bytes.length ||
        jsonStart + h.js > bytes.length) throw new Error("SPRCOLL の領域が範囲外です");
    const entriesBuf = bytes.subarray(entriesStart, dataBase);
    const namesBuf = bytes.subarray(namesStart, namesStart + h.ns);
    const offsetsBuf = bytes.subarray(h.tail, h.tail + (h.n + 1) * 4);
    const jsonBuf = bytes.subarray(jsonStart, jsonStart + h.js);
    const coll = buildCollection(h, entriesBuf, namesBuf, offsetsBuf, jsonBuf);
    coll._payload = bytes;
    return coll;
  }

  // File ref から必要な領域だけ読んで解析 (巨大な SpriteCollection 用)
  async function parseFromRef(ref, payloadOffset, payloadLength) {
    const read = async (rel, len) => new Uint8Array(await ref.read(payloadOffset + rel, payloadOffset + rel + len));
    const h = parseHeader(await read(0, 52));
    if (h.ts > payloadLength || h.n > 1000000) throw new Error("SPRCOLL サイズが不正です");
    const dataBase = 52 + h.ts;
    const namesStart = dataBase + h.rle;
    const jsonStart = h.tail + h.ot;
    if (dataBase > payloadLength || namesStart + h.ns > payloadLength ||
        h.tail + (h.n + 1) * 4 > payloadLength || jsonStart + h.js > payloadLength) {
      throw new Error("SPRCOLL の領域が範囲外です");
    }
    const entriesBuf = await read(52, h.ts);
    const namesBuf = await read(namesStart, h.ns);
    const offsetsBuf = await read(h.tail, (h.n + 1) * 4);
    const jsonBuf = await read(jsonStart, h.js);
    const coll = buildCollection(h, entriesBuf, namesBuf, offsetsBuf, jsonBuf);
    coll._ref = ref; coll._payloadOffset = payloadOffset;
    return coll;
  }

  function decodeRgba(words, count, w, h) {
    const out = new Uint8ClampedArray(w * h * 4);
    let k = 0, p = 0;
    const max = Math.min(count, w * h);
    while (k < words.length && p < max) {
      const t = words[k++];
      const c = t & 0x7fffffff;
      if (t & 0x80000000) {
        if (k >= words.length) break;
        const v = words[k++];
        const n = Math.min(c, max - p);
        const r = (v >>> 16) & 255, g = (v >>> 8) & 255, b = v & 255, a = (v >>> 24) & 255;
        for (let i = 0; i < n; i++) { const q = (p + i) * 4; out[q] = r; out[q + 1] = g; out[q + 2] = b; out[q + 3] = a; }
        p += n;
      } else {
        const n = Math.min(c, max - p, words.length - k);
        for (let i = 0; i < n; i++) {
          const v = words[k + i]; const q = (p + i) * 4;
          out[q] = (v >>> 16) & 255; out[q + 1] = (v >>> 8) & 255; out[q + 2] = v & 255; out[q + 3] = (v >>> 24) & 255;
        }
        k += n; p += n;
      }
    }
    return out;
  }

  // entry の RLE 画素を展開して RGBA 配列を返す
  function decodeEntryRgba(entry, rleBytes) {
    if (entry.w <= 0 || entry.h <= 0) throw new Error("スプライトサイズが不正です");
    const bytes = rleBytes instanceof Uint8Array ? rleBytes : new Uint8Array(rleBytes);
    const nWords = Math.floor(bytes.length / 4);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const words = new Uint32Array(nWords);
    for (let i = 0; i < nWords; i++) words[i] = dv.getUint32(i * 4, true);
    return decodeRgba(words, nWords, entry.w, entry.h);
  }
  function entryRgbaFromBytes(coll, entry, payloadBytes) {
    const start = coll.dataBase + entry.ro;
    if (start + entry.rs > payloadBytes.length) throw new Error("スプライト画素が範囲外です");
    return decodeEntryRgba(entry, payloadBytes.subarray(start, start + entry.rs));
  }
  async function entryRgbaFromRef(coll, entry) {
    if (coll._payload) return entryRgbaFromBytes(coll, entry, coll._payload);
    if (!coll._ref) throw new Error("スプライトコレクションが読み込まれていません");
    const abs = coll._payloadOffset + coll.dataBase + entry.ro;
    const bytes = new Uint8Array(await coll._ref.read(abs, abs + entry.rs));
    return decodeEntryRgba(entry, bytes);
  }
  function rgbaToCanvas(rgba, w, h) {
    const canvas = RS.Pixels.createCanvas(w, h);
    const g = canvas.getContext("2d");
    const img = g.createImageData(w, h);
    img.data.set(rgba);
    g.putImageData(img, 0, 0);
    return canvas;
  }
  async function entryCanvas(coll, entry) {
    const rgba = await entryRgbaFromRef(coll, entry);
    return { canvas: rgbaToCanvas(rgba, entry.w, entry.h), width: entry.w, height: entry.h };
  }
  function findEntry(coll, query) {
    if (!coll || !query) return null;
    const q = String(query);
    return coll.byGuid.get(q.toLowerCase()) || coll.byName.get(q) || coll.byTag.get(q) || null;
  }

  return { parseHeader, parse, parseFromRef, decodeEntryRgba, entryRgbaFromBytes, entryRgbaFromRef, entryCanvas, rgbaToCanvas, findEntry };
})();
