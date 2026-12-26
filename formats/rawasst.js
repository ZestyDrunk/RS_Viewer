/*
  RS_Viewer — RAWASST (.asset) モジュール
    独自形式 "RAWASST\0" v1:
      44B ヘッダ: magic(8) / version u32 @8 / metaOffset u64 @12 / metaLength u64 @20 /
                  payloadOffset u64 @28 / payloadLength u64 @36
      meta: MessagePack。typeTag.String が "texture" / "animation_texture" / "ui"
      payload: texture は BGRA8 生画素 (meta.texturePayload.width/height/encoding/alphaMode)、
               animation_texture / ui は MessagePack (frames / 1920x1080 の canvasSlot ツリー)
    - メタデータはファイル先頭の小さな領域だけ読めば取得できる (loadMetaFromRef)
    - テクスチャは必要時にペイロードを復号 (decodeTexture)
    - 参照は lastKnownPath で解決する (resolvePath)
*/
window.RS = window.RS || {};
RS.Formats = RS.Formats || {};
RS.Formats.RawAsst = (() => {
  "use strict";
  const decoder = new TextDecoder("utf-8");
  const utf8Strict = (() => { try { return new TextDecoder("utf-8", { fatal: true }); } catch (e) { return decoder; } })();
  const cp949 = (() => { try { return new TextDecoder("euc-kr"); } catch (e) { return null; } })();
  function decodeText(bytes) {
    if (!bytes || !bytes.length) return "";
    try { return utf8Strict.decode(bytes); }
    catch (e) {
      if (cp949) { try { return cp949.decode(bytes); } catch (e2) { /* fall through */ } }
      return decoder.decode(bytes);
    }
  }

  // ---- legacy "dgui" token format -------------------------------------------
  // 旧 Asset (RAWASST v1 + meta "dgui") のペイロード先頭で使われる独自タグ形式。
  //   0x00..0x17: 小さい非負整数
  //   0x18 / 0x19 / 0x1a / 0x1b: u8 / u16BE / u32BE / u64BE
  //   0x60..0x7f: 短い文字列 (長さ = tag & 0x1f)、0x78 + u8 長: 長い文字列
  //   0xa0..0xaf: マップ (件数 = tag & 0x0f)、0x90..0x9f: 配列 (件数 = tag & 0x0f)
  //   0x58 / 0x59 / 0x5a: 長さ (u8 / u16BE / u32BE) 付きバイト列
  //   0xc0 / 0xc2 / 0xc3: null / false / true
  function readDgui(bytes, opts) {
    const o = opts || {};
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let i = 0;
    function need(n) { if (i + n > b.length) throw new Error("dgui データが途中で切れています"); }
    function value() {
      if (i >= b.length) throw new Error("dgui データが途中で切れています");
      const t = b[i++];
      if (t <= 0x17) return t;
      if (t === 0x18) { need(1); return b[i++]; }
      if (t === 0x19) { need(2); const v = view.getUint16(i, false); i += 2; return v; }
      if (t === 0x1a) { need(4); const v = view.getUint32(i, false); i += 4; return v; }
      if (t === 0x1b) { need(8); const v = Number(view.getBigUint64(i, false)); i += 8; return v; }
      if (t >= 0x60 && t <= 0x7f) {
        const n = t & 0x1f; if (i + n > b.length) throw new Error("dgui 文字列が途中で切れています");
        const s = decodeText(b.subarray(i, i + n)); i += n; return s;
      }
      if (t === 0x78) {
        need(1); const n = b[i++]; if (i + n > b.length) throw new Error("dgui 文字列が途中で切れています");
        const s = decodeText(b.subarray(i, i + n)); i += n; return s;
      }
      if (t === 0x58 || t === 0x59 || t === 0x5a) {
        let n;
        if (t === 0x58) { need(1); n = b[i++]; }
        else if (t === 0x59) { need(2); n = view.getUint16(i, false); i += 2; }
        else { need(4); n = view.getUint32(i, false); i += 4; }
        const at = i;
        if (!Number.isSafeInteger(n) || n < 0) throw new Error("dgui バイト列長が不正です");
        if (at + n > b.length && !o.allowTruncatedBytes) throw new Error("dgui バイト列が途中で切れています");
        i = at + n;
        return { __dguiBytes: true, offset: at, length: n };
      }
      if (t >= 0xa0 && t <= 0xaf) {
        const n = t & 0x0f, obj = {};
        for (let k = 0; k < n; k++) {
          const key = value();
          if (typeof key !== "string") throw new Error("dgui マップのキーが文字列ではありません");
          obj[key] = value();
        }
        return obj;
      }
      if (t >= 0x90 && t <= 0x9f) {
        const n = t & 0x0f, arr = [];
        for (let k = 0; k < n; k++) arr.push(value());
        return arr;
      }
      if (t === 0xc0) return null;
      if (t === 0xc2) return false;
      if (t === 0xc3) return true;
      throw new Error("未対応の dgui タグ: 0x" + t.toString(16));
    }
    const v = value();
    return { value: v, end: i };
  }

  function isSprcollBytes(bytes) {
    if (!bytes || bytes.length < 8) return false;
    return bytes[0] === 0x53 && bytes[1] === 0x50 && bytes[2] === 0x52 && bytes[3] === 0x43 && bytes[4] === 0x4f &&
      bytes[5] === 0x4c && bytes[6] === 0x4c && bytes[7] === 0;
  }

  // dgui ペイロード先頭 (allowTruncatedBytes で先頭だけでも可) から旧テクスチャ情報を得る
  function dguiTextureInfo(payload) {
    let r;
    try { r = readDgui(payload, { allowTruncatedBytes: true }); } catch (e) { return null; }
    const v = r.value;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    if (!v.pixels || !v.pixels.__dguiBytes || !("width" in v) || !("height" in v)) return null;
    const w = Number(v.width), h = Number(v.height), px = v.pixels;
    if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w <= 0 || h <= 0 || px.length !== w * h * 4) return null;
    if (String(v.format || "BGRA8") !== "BGRA8") return null;
    const alphaMode = String(v.alphaMode || "Straight");
    if (alphaMode !== "Straight" && alphaMode !== "Premultiplied") return null;
    return {
      width: w, height: h, format: "BGRA8", alphaMode, encoding: "raw_bgra8", version: 1,
      pixelOffset: px.offset, pixelLength: px.length, headerEnd: r.end,
      texturePayload: { width: w, height: h, encoding: "raw_bgra8", format: "BGRA8", alphaMode, version: 1 }
    };
  }

  // ---- MessagePack ----------------------------------------------------------
  function msgpack(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let i = 0;
    function take(n) {
      if (n < 0 || i + n > bytes.length) throw new Error("MessagePack が途中で終わっています");
      const at = i; i += n; return at;
    }
    function num(n, signed) {
      const at = take(n);
      if (n === 1) return signed ? view.getInt8(at) : view.getUint8(at);
      if (n === 2) return signed ? view.getInt16(at) : view.getUint16(at);
      if (n === 4) return signed ? view.getInt32(at) : view.getUint32(at);
      const big = signed ? view.getBigInt64(at) : view.getBigUint64(at);
      const asNum = Number(big);
      return Number.isSafeInteger(asNum) ? asNum : big.toString();
    }
    function str(n) { const at = take(n); return decodeText(bytes.subarray(at, i)); }
    function arr(n) { const a = []; for (let k = 0; k < n; k++) a.push(read()); return a; }
    function obj(n) {
      const o = {};
      for (let k = 0; k < n; k++) { const key = read(); const val = read(); o[key] = val; }
      return o;
    }
    function read() {
      const c = num(1, false);
      if (c <= 0x7f) return c;
      if (c >= 0xe0) return c - 256;
      if (c >= 0xa0 && c <= 0xbf) return str(c & 31);
      if (c >= 0x90 && c <= 0x9f) return arr(c & 15);
      if (c >= 0x80 && c <= 0x8f) return obj(c & 15);
      if (c === 0xc0) return null;
      if (c === 0xc2) return false;
      if (c === 0xc3) return true;
      if (c === 0xca) { const at = take(4); return view.getFloat32(at); }
      if (c === 0xcb) { const at = take(8); return view.getFloat64(at); }
      if (c >= 0xcc && c <= 0xcf) return num([1, 2, 4, 8][c - 0xcc], false);
      if (c >= 0xd0 && c <= 0xd3) return num([1, 2, 4, 8][c - 0xd0], true);
      if (c >= 0xd4 && c <= 0xd8) {
        const n = [1, 2, 4, 8, 16][c - 0xd4]; const type = view.getInt8(take(1)); const at = take(n);
        return { __ext: type, data: bytes.slice(at, i) };
      }
      if (c === 0xc4 || c === 0xc5 || c === 0xc6) { const n = num([1, 2, 4][c - 0xc4], false); const at = take(n); return bytes.slice(at, i); }
      if (c === 0xd9 || c === 0xda || c === 0xdb) return str(num([1, 2, 4][c - 0xd9], false));
      if (c === 0xdc || c === 0xdd) return arr(num(c === 0xdc ? 2 : 4, false));
      if (c === 0xde || c === 0xdf) return obj(num(c === 0xde ? 2 : 4, false));
      throw new Error("未対応の MessagePack 型: 0x" + c.toString(16));
    }
    return read();
  }

  // ---- CBOR (旧 dgui 系 Asset のメタ・ペイロード) ------------------------------
  function keyStr(k) {
    if (typeof k === "string") return k;
    if (k instanceof Uint8Array) return "0x" + Array.from(k, x => x.toString(16).padStart(2, "0")).join("");
    return String(k);
  }
  function cbor(input) {
    const b = input instanceof Uint8Array ? input : new Uint8Array(input);
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let i = 0;
    function need(n) { if (n < 0 || i + n > b.length) throw new Error("CBOR データが途中で切れています"); }
    function u8() { need(1); return b[i++]; }
    function arg(ai) {
      if (ai < 24) return ai;
      if (ai === 24) return u8();
      if (ai === 25) { need(2); const v = view.getUint16(i, false); i += 2; return v; }
      if (ai === 26) { need(4); const v = view.getUint32(i, false); i += 4; return v; }
      if (ai === 27) { need(8); const v = Number(view.getBigUint64(i, false)); i += 8; return v; }
      throw new Error("未対応の CBOR 長さ指定: " + ai);
    }
    function f16() {
      need(2); const h = view.getUint16(i, false); i += 2;
      const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 31, f = h & 1023;
      if (e === 0) return s * Math.pow(2, -14) * (f / 1024);
      if (e === 31) return f ? NaN : s * Infinity;
      return s * Math.pow(2, e - 15) * (1 + f / 1024);
    }
    function read(depth) {
      if (depth > 80) throw new Error("CBOR の入れ子が深すぎます");
      const ib = u8(), mt = ib >> 5, ai = ib & 31;
      if (mt === 0) return arg(ai);
      if (mt === 1) return -1 - arg(ai);
      if (mt === 2) {
        if (ai === 31) {
          const chunks = []; let total = 0;
          while (b[i] !== 0xff) { const ch = read(depth + 1); if (!(ch instanceof Uint8Array)) throw new Error("CBOR のバイト列チャンクが不正です"); chunks.push(ch); total += ch.length; }
          i++; const out = new Uint8Array(total); let o = 0; for (const ch of chunks) { out.set(ch, o); o += ch.length; } return out;
        }
        const n = arg(ai); need(n); const v = b.subarray(i, i + n); i += n; return v;
      }
      if (mt === 3) {
        if (ai === 31) { let s = ""; while (b[i] !== 0xff) { const ch = read(depth + 1); s += typeof ch === "string" ? ch : String(ch); } i++; return s; }
        const n = arg(ai); need(n); const s = decodeText(b.subarray(i, i + n)); i += n; return s;
      }
      if (mt === 4) {
        if (ai === 31) { const a = []; while (b[i] !== 0xff) a.push(read(depth + 1)); i++; return a; }
        const n = arg(ai); const a = new Array(n); for (let k = 0; k < n; k++) a[k] = read(depth + 1); return a;
      }
      if (mt === 5) {
        const o = {};
        if (ai === 31) { while (b[i] !== 0xff) { const k = keyStr(read(depth + 1)); o[k] = read(depth + 1); } i++; return o; }
        const n = arg(ai); for (let k = 0; k < n; k++) { const key = keyStr(read(depth + 1)); o[key] = read(depth + 1); } return o;
      }
      if (mt === 6) { arg(ai); return read(depth + 1); }
      if (mt === 7) {
        if (ai === 20) return false;
        if (ai === 21) return true;
        if (ai === 22 || ai === 23) return null;
        if (ai === 24) return u8();
        if (ai === 25) return f16();
        if (ai === 26) { need(4); const v = view.getFloat32(i, false); i += 4; return v; }
        if (ai === 27) { need(8); const v = view.getFloat64(i, false); i += 8; return v; }
        if (ai === 31) throw new Error("予期しない CBOR break");
        throw new Error("未対応の CBOR 単純値: " + ai);
      }
      throw new Error("未対応の CBOR 型: 0x" + ib.toString(16));
    }
    const value = read(0);
    return value;
  }

  // ---- container ------------------------------------------------------------
  // head: at least first 44 bytes. fileSize: total size of the .asset file.
  function headerInfo(head, fileSize) {
    const b = head instanceof Uint8Array ? head : new Uint8Array(head);
    if (b.length < 44 || decoder.decode(b.subarray(0, 7)) !== "RAWASST" || b[7] !== 0) throw new Error("RAWASST ファイルではありません");
    const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const version = d.getUint32(8, true);
    const field = at => {
      const n = d.getBigUint64(at, true);
      if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("サイズが大きすぎます");
      return Number(n);
    };
    const mo = field(12), ml = field(20), po = field(28), pl = field(36);
    if (mo < 44 || mo + ml > fileSize || po < mo + ml || po + pl > fileSize) throw new Error("ヘッダーの領域がファイル外を指しています");
    return { version, metaOffset: mo, metaLength: ml, payloadOffset: po, payloadLength: pl, fileSize };
  }

  function tagString(o) {
    if (!o || typeof o !== "object" || !o.typeTag || typeof o.typeTag !== "object") return "";
    return o.typeTag.String !== undefined ? String(o.typeTag.String) : String(Object.values(o.typeTag)[0] ?? "");
  }

  // prefix: bytes [0, metaOffset + metaLength)
  function parseMetaPrefix(prefix, fileSize) {
    const b = prefix instanceof Uint8Array ? prefix : new Uint8Array(prefix);
    const h = headerInfo(b.subarray(0, 44), fileSize == null ? b.length : fileSize);
    if (b.length < h.metaOffset + h.metaLength) throw new Error("メタデータが途中で切れています");
    const metaBytes = b.subarray(h.metaOffset, h.metaOffset + h.metaLength);
    let encoding = (metaBytes.length && metaBytes[0] >= 0x80 && metaBytes[0] <= 0x8f) ? "msgpack" : "cbor";
    let meta;
    try { meta = encoding === "cbor" ? cbor(metaBytes) : msgpack(metaBytes); }
    catch (e) {
      encoding = encoding === "cbor" ? "msgpack" : "cbor";
      meta = encoding === "cbor" ? cbor(metaBytes) : msgpack(metaBytes);
    }
    const metaObj = meta && typeof meta === "object" && !Array.isArray(meta) ? meta : null;
    const wrapped = !!(metaObj && metaObj.dgui && typeof metaObj.dgui === "object");
    // CBOR 版メタの旧 Asset (旧 dgui 系) は typeTag が通常の位置にある。
    // 旧実装で "dgui" に見えたのは、CBOR マップ先頭 a4 を MessagePack の fixstr と誤読したため。
    const legacyDgui = encoding === "cbor" || wrapped;
    const infoObj = wrapped ? metaObj.dgui : metaObj;
    const type = tagString(infoObj) || (typeof meta === "string" ? meta : "unknown");
    return Object.assign({ meta, metaInfo: infoObj || {}, encoding, type, legacyDgui }, h);
  }

  function parse(buffer) {
    const b = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const prefix = parseMetaPrefix(b, b.length);
    const payloadBytes = b.subarray(prefix.payloadOffset, prefix.payloadOffset + prefix.payloadLength);
    if (isSprcollBytes(payloadBytes)) {
      return Object.assign({}, prefix, {
        type: "sprite_collection",
        meta: Object.assign({}, prefix.metaInfo, { typeTag: { String: "sprite_collection" } }),
        payload: null, rawPayload: payloadBytes, bytes: payloadBytes
      });
    }
    if (prefix.legacyDgui) {
      if (prefix.type === "texture") {
        const ti = dguiTextureInfo(payloadBytes);
        if (ti) {
          const abs = prefix.payloadOffset + ti.pixelOffset;
          return Object.assign({}, prefix, {
            meta: Object.assign({}, prefix.metaInfo, { typeTag: { String: "texture" }, texturePayload: ti.texturePayload }),
            payloadOffset: abs, payloadLength: ti.pixelLength,
            payload: null, bytes: b.subarray(abs, abs + ti.pixelLength)
          });
        }
      }
      let payload = null;
      if (prefix.type === "ui" || prefix.type === "animation_texture") payload = cbor(payloadBytes);
      return Object.assign({}, prefix, { payload, rawPayload: payloadBytes, bytes: payloadBytes, meta: Object.assign({}, prefix.metaInfo) });
    }
    if (prefix.type === "sprite_collection") {
      return Object.assign({}, prefix, { payload: null, rawPayload: payloadBytes, bytes: payloadBytes });
    }
    let payload = null;
    if (prefix.type !== "texture") payload = (prefix.encoding === "cbor" ? cbor : msgpack)(payloadBytes);
    return Object.assign({}, prefix, { payload, bytes: payloadBytes });
  }

  // Read only the header + meta region from a File ref.
  async function loadMetaFromRef(ref) {
    if (ref.size < 44) throw new Error("RAWASST ファイルではありません (短すぎます)");
    const hd = new Uint8Array(await ref.read(0, 44));
    const h = headerInfo(hd, ref.size);
    const prefix = new Uint8Array(await ref.read(0, h.metaOffset + h.metaLength));
    const pm = parseMetaPrefix(prefix, ref.size);
    if (!pm.legacyDgui) return pm;
    const headLen = Math.min(h.payloadLength, 512);
    const head = new Uint8Array(await ref.read(h.payloadOffset, h.payloadOffset + headLen));
    if (isSprcollBytes(head)) {
      return Object.assign({}, pm, { type: "sprite_collection", meta: Object.assign({}, pm.metaInfo, { typeTag: { String: "sprite_collection" } }) });
    }
    if (pm.type === "texture") {
      const ti = dguiTextureInfo(head);
      if (ti) {
        return Object.assign({}, pm, {
          meta: Object.assign({}, pm.metaInfo, { typeTag: { String: "texture" }, texturePayload: ti.texturePayload }),
          payloadOffset: h.payloadOffset + ti.pixelOffset,
          payloadLength: ti.pixelLength
        });
      }
    }
    return Object.assign({}, pm, { meta: Object.assign({}, pm.metaInfo) });
  }

  // ---- textures ---------------------------------------------------------------
  function textureSpec(asset) {
    const spec = asset.meta.texturePayload || {};
    const w = Number(spec.width), h = Number(spec.height);
    if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w <= 0 || h <= 0 || w * h * 4 !== asset.bytes.length) {
      throw new Error("画像サイズと画素データ長が一致しません (" + w + "x" + h + " / " + asset.bytes.length + "B)");
    }
    if (spec.encoding !== "raw_bgra8" || spec.format !== "BGRA8") throw new Error("未対応の画像形式: " + JSON.stringify(spec));
    return { width: w, height: h, encoding: spec.encoding, format: spec.format, alphaMode: spec.alphaMode || "", version: spec.version };
  }

  // opts.rect: {x,y,width,height} (アトラス切り出し。AnimationTexture の sourceRect 等)
  function cropRect(rect, w, h) {
    if (!rect) return null;
    let x = Math.floor(Number(rect.x)), y = Math.floor(Number(rect.y));
    let rw = Math.floor(Number(rect.width != null ? rect.width : rect.w));
    let rh = Math.floor(Number(rect.height != null ? rect.height : rect.h));
    if (![x, y, rw, rh].every(Number.isFinite) || rw <= 0 || rh <= 0) return null;
    x = Math.max(0, Math.min(w - 1, x)); y = Math.max(0, Math.min(h - 1, y));
    rw = Math.max(1, Math.min(w - x, rw)); rh = Math.max(1, Math.min(h - y, rh));
    return { x, y, width: rw, height: rh };
  }

  // asset: {meta:{texturePayload}, bytes}; opts.scale (0<scale<=1) for thumbnails, opts.rect for crop.
  function decodeTexture(asset, opts) {
    const spec = asset.meta.texturePayload || {};
    const o = opts || {};
    const px = asset.bytes;
    const w = Number(spec.width), h = Number(spec.height);
    if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w <= 0 || h <= 0 || w * h * 4 !== px.length) {
      throw new Error("画像サイズと画素データ長が一致しません");
    }
    if (spec.encoding !== "raw_bgra8" || spec.format !== "BGRA8") throw new Error("未対応の画像形式: " + JSON.stringify(spec));
    const premul = spec.alphaMode === "Premultiplied";
    const crop = cropRect(o.rect, w, h);
    const sw = crop ? crop.width : w, sh = crop ? crop.height : h;
    const ox = crop ? crop.x : 0, oy = crop ? crop.y : 0;
    const scale = o.scale && o.scale > 0 && o.scale < 1 ? o.scale : 1;
    const dw = Math.max(1, Math.round(sw * scale)), dh = Math.max(1, Math.round(sh * scale));
    const canvas = RS.Pixels.createCanvas(dw, dh);
    const ctx = canvas.getContext("2d");
    const image = ctx.createImageData(dw, dh), out = image.data;
    for (let y = 0; y < dh; y++) {
      const sy = scale === 1 ? y : Math.min(sh - 1, Math.floor(y * sh / dh));
      for (let x = 0; x < dw; x++) {
        const sx = scale === 1 ? x : Math.min(sw - 1, Math.floor(x * sw / dw));
        const si = ((oy + sy) * w + (ox + sx)) * 4, di = (y * dw + x) * 4;
        const a = px[si + 3];
        if (a === 0) continue;
        const k = premul ? 255 / a : 1;
        const r = Math.round(px[si + 2] * k), g = Math.round(px[si + 1] * k), b = Math.round(px[si] * k);
        out[di] = r > 255 ? 255 : r; out[di + 1] = g > 255 ? 255 : g; out[di + 2] = b > 255 ? 255 : b; out[di + 3] = a;
      }
    }
    ctx.putImageData(image, 0, 0);
    return {
      canvas, width: sw, height: sh, dispW: dw, dispH: dh, fullWidth: w, fullHeight: h,
      spec: { encoding: spec.encoding, format: spec.format, alphaMode: spec.alphaMode, version: spec.version }
    };
  }

  // ---- references ----------------------------------------------------------------
  function normalizeRef(path) {
    return String(path || "").replace(/\\/g, "/")
      .replace(/^.*?\/Assets\//i, "")
      .replace(/^Assets\//i, "")
      .replace(/^\/+/, "");
  }

  function refs(value, out) {
    if (!out) out = new Set();
    if (!value || typeof value !== "object") return out;
    if (typeof value.lastKnownPath === "string" && value.lastKnownPath) out.add(normalizeRef(value.lastKnownPath));
    if (Array.isArray(value)) { for (const v of value) refs(v, out); }
    else { for (const k of Object.keys(value)) refs(value[k], out); }
    return out;
  }

  function imageSourceOf(node) {
    if (!node) return null;
    if (node.imageSource && node.imageSource.asset) return node.imageSource;
    const b = node.button;
    if (b) {
      const v = b.uncheckedVisuals || b.checkedVisuals;
      if (v && v.normal && v.normal.imageSource) return v.normal.imageSource;
      if (b.checkedVisuals && b.checkedVisuals.normal && b.checkedVisuals.normal.imageSource) return b.checkedVisuals.normal.imageSource;
    }
    return null;
  }

  // Distinct AnimationTexture refs used somewhere in the scene (draw order).
  function animationSources(roots) {
    const out = [], seen = new Set();
    (function walk(node) {
      if (!node || typeof node !== "object") return;
      const s = imageSourceOf(node);
      if (s && s.type === "AnimationTexture") {
        const p = normalizeRef(s.asset && s.asset.lastKnownPath);
        if (p && !seen.has(p)) { seen.add(p); out.push(p); }
      }
      for (const c of node.children || []) walk(c);
    })({ children: roots });
    return out;
  }

  // ---- UI layout --------------------------------------------------------------------
  // canvasSlot: anchor.Min/Max (parent に対する割合), offset (Left/Top/Right/Bottom),
  //             pivot, widthUnit/heightUnit ("Percent" のとき Right/Bottom は割合)
  function layoutRect(slot, parent) {
    const a = slot.anchor || {}, o = slot.offset || {}, pivot = slot.pivot || { x: 0, y: 0 };
    const min = a.Min || { x: 0, y: 0 }, max = a.Max || min;
    const ax = parent.x + parent.w * min.x, ay = parent.y + parent.h * min.y;
    const stretchedX = max.x !== min.x, stretchedY = max.y !== min.y;
    const w = stretchedX
      ? parent.w * (max.x - min.x) - (o.Left || 0) - (o.Right || 0)
      : (slot.widthUnit === "Percent" ? parent.w * (o.Right || 0) / 100 : (o.Right || 0));
    const h = stretchedY
      ? parent.h * (max.y - min.y) - (o.Top || 0) - (o.Bottom || 0)
      : (slot.heightUnit === "Percent" ? parent.h * (o.Bottom || 0) / 100 : (o.Bottom || 0));
    return {
      x: ax + (o.Left || 0) - (stretchedX ? 0 : pivot.x * w),
      y: ay + (o.Top || 0) - (stretchedY ? 0 : pivot.y * h),
      w, h
    };
  }

  function drawNineSlice(ctx, img, nine, rect) {
    const ns = nine || {}, b = ns.border || {};
    const sw = img.width || 0, sh = img.height || 0;
    if (!sw || !sh || rect.w <= 0 || rect.h <= 0) return;
    const l = Math.max(0, Math.min(sw, Number(b.Left) || 0));
    const r = Math.max(0, Math.min(sw - l, Number(b.Right) || 0));
    const t = Math.max(0, Math.min(sh, Number(b.Top) || 0));
    const bt = Math.max(0, Math.min(sh - t, Number(b.Bottom) || 0));
    const fillCenter = ns.fillCenter !== false;
    let dl = l, dr = r, dt = t, db = bt;
    if (dl + dr > rect.w && dl + dr > 0) { const k = rect.w / (dl + dr); dl *= k; dr *= k; }
    if (dt + db > rect.h && dt + db > 0) { const k = rect.h / (dt + db); dt *= k; db *= k; }
    const sx = [0, l, sw - r, sw], sy = [0, t, sh - bt, sh];
    const dx = [rect.x, rect.x + dl, rect.x + rect.w - dr, rect.x + rect.w];
    const dy = [rect.y, rect.y + dt, rect.y + rect.h - db, rect.y + rect.h];
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    for (let j = 0; j < 3; j++) {
      for (let i = 0; i < 3; i++) {
        if (!fillCenter && i === 1 && j === 1) continue;
        const sW = sx[i + 1] - sx[i], sH = sy[j + 1] - sy[j];
        const dW = dx[i + 1] - dx[i], dH = dy[j + 1] - dy[j];
        if (sW > 0 && sH > 0 && dW > 0 && dH > 0) ctx.drawImage(img, sx[i], sy[j], sW, sH, dx[i], dy[j], dW, dH);
      }
    }
    ctx.restore();
  }

  const DEFAULT_BOX_SLOT = {
    fillWeight: 1, horizontalAlignment: "Fill", verticalAlignment: "Fill", sizeRule: "Auto",
    padding: { Left: 0, Top: 0, Right: 0, Bottom: 0 }
  };

  function sizeBoxRect(node, rect) {
    if (!node || node.type !== "SizeBox" || !node.sizeBox) return rect;
    const sb = node.sizeBox, w0 = Math.max(0, rect.w), h0 = Math.max(0, rect.h);
    let w = w0, h = h0, x = rect.x, y = rect.y;
    const sw = Number(sb.width) || 0, sh = Number(sb.height) || 0;
    if (sb.overrideWidth && sw > 0) { w = Math.min(w0, sw); x = rect.x + (w0 - w) / 2; }
    if (sb.overrideHeight && sh > 0) { h = Math.min(h0, sh); y = rect.y + (h0 - h) / 2; }
    return { x, y, w: Math.max(0, w), h: Math.max(0, h) };
  }

  function desiredSizeFromCanvasSlot(slot, parent) {
    const cs = slot || {}, o = cs.offset || {}, a = cs.anchor || {};
    const mn = a.Min || { x: 0, y: 0 }, mx = a.Max || mn;
    const minx = Number(mn.x) || 0, miny = Number(mn.y) || 0, maxx = Number(mx.x) || 0, maxy = Number(mx.y) || 0;
    const left = Number(o.Left) || 0, top = Number(o.Top) || 0, right = Number(o.Right) || 0, bottom = Number(o.Bottom) || 0;
    const stretchedX = maxx !== minx, stretchedY = maxy !== miny;
    const w = stretchedX
      ? parent.w * (maxx - minx) - left - right
      : (cs.widthUnit === "Percent" ? parent.w * right / 100 : right);
    const h = stretchedY
      ? parent.h * (maxy - miny) - top - bottom
      : (cs.heightUnit === "Percent" ? parent.h * bottom / 100 : bottom);
    return { w: Math.max(0, w), h: Math.max(0, h) };
  }

  function boxLayoutChildren(node, parentRect) {
    const kids = (node && Array.isArray(node.children) ? node.children : [])
      .filter(c => c && typeof c === "object" && !Array.isArray(c));
    const isV = node && node.type === "VerticalBox";
    const out = [];
    let cursor = isV ? parentRect.y : parentRect.x;
    for (const ch of kids) {
      const slot = (ch.boxSlot && typeof ch.boxSlot === "object") ? ch.boxSlot : DEFAULT_BOX_SLOT;
      const pad = slot.padding || {};
      const pl = Number(pad.Left) || 0, pt = Number(pad.Top) || 0, pr = Number(pad.Right) || 0, pb = Number(pad.Bottom) || 0;
      const ds = desiredSizeFromCanvasSlot(ch.canvasSlot, parentRect);
      const dw = ds.w > 0 ? ds.w : 0, dh = ds.h > 0 ? ds.h : 0;
      const halign = slot.horizontalAlignment || "Fill", valign = slot.verticalAlignment || "Fill";
      const availW = Math.max(0, parentRect.w - pl - pr), availH = Math.max(0, parentRect.h - pt - pb);
      let x, y, w, h;
      if (isV) {
        if (halign === "Fill") w = availW; else w = Math.min(dw || availW, availW);
        h = Math.min(dh || availH, availH);
        x = parentRect.x + pl;
        if (halign === "Center") x = parentRect.x + pl + (availW - w) / 2;
        else if (halign === "Right") x = parentRect.x + pl + (availW - w);
        y = cursor + pt;
        cursor = y + h + pb;
      } else {
        if (valign === "Fill") h = availH; else h = Math.min(dh || availH, availH);
        w = Math.min(dw || availW, availW);
        y = parentRect.y + pt;
        if (valign === "Center") y = parentRect.y + pt + (availH - h) / 2;
        else if (valign === "Bottom") y = parentRect.y + pt + (availH - h);
        x = cursor + pl;
        cursor = x + w + pr;
      }
      out.push({ node: ch, rect: { x, y, w: Math.max(0, w), h: Math.max(0, h) } });
    }
    return out;
  }

  function gridCells(node, rect) {
    const g = (node && node.gridPanel) || {};
    const cols = Math.max(1, Math.round(Number(g.columns)) || 1);
    const rows = Math.max(1, Math.round(Number(g.rows)) || 1);
    const csx = Number(g.columnSpacing) || 0, csy = Number(g.rowSpacing) || 0;
    const cw = Number(g.cellWidth) > 0 ? Number(g.cellWidth) : Math.max(0, (rect.w - csx * (cols - 1)) / cols);
    const ch = Number(g.cellHeight) > 0 ? Number(g.cellHeight) : Math.max(0, (rect.h - csy * (rows - 1)) / rows);
    const cells = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        cells.push({ x: rect.x + c * (cw + csx), y: rect.y + r * (ch + csy), w: cw, h: ch });
        if (cells.length >= 400) return cells;
      }
    }
    return cells;
  }

  function expandableAreaChildren(node, rect) {
    const kids = (node && Array.isArray(node.children) ? node.children : [])
      .filter(c => c && typeof c === "object" && !Array.isArray(c));
    const ea = (node && node.expandableArea) || {};
    let head = kids.find(c => /^Head(?:_|$)/i.test(c.name || ""));
    let body = kids.find(c => /^Body(?:_|$)/i.test(c.name || ""));
    if (!head && !body && kids.length) head = kids[0];
    if (!body && kids.length > 1) { const alt = kids.find(c => c !== head); if (alt) body = alt; }
    const headHeight = Math.max(0, Number(ea.headHeight) || 0);
    const headH = Math.min(Math.max(0, rect.h), headHeight > 0 ? headHeight : Math.max(0, rect.h));
    const out = [];
    if (head) out.push({ node: head, rect: { x: rect.x, y: rect.y, w: Math.max(0, rect.w), h: headH } });
    if (body && ea.initiallyExpanded !== false) {
      const indent = Math.max(0, Number(ea.bodyIndent) || 0);
      const spacing = Math.max(0, Number(ea.bodySpacing) || 0);
      const top = rect.y + headH + spacing;
      const availH = Math.max(0, rect.h - headH - spacing);
      const explicitH = Number(ea.bodyHeight) > 0 ? Number(ea.bodyHeight) : 0;
      out.push({ node: body, rect: { x: rect.x + indent, y: top, w: Math.max(0, rect.w - indent), h: explicitH > 0 ? Math.min(availH, explicitH) : availH } });
    }
    for (const c of kids) if (c !== head && c !== body) out.push({ node: c, rect: layoutRect(c.canvasSlot || {}, rect) });
    return out;
  }

  const DETAIL_OVERLAY_RE = /^.+?_Details_Area/i;
  function isDetailOverlay(node) {
    return !!(node && typeof node.name === "string" && DETAIL_OVERLAY_RE.test(node.name));
  }
  function hasDetailOverlay(roots) {
    const list = Array.isArray(roots) ? roots : [roots];
    let found = false;
    function walk(n) {
      if (found || !n || typeof n !== "object" || Array.isArray(n)) return;
      if (isDetailOverlay(n)) { found = true; return; }
      if (Array.isArray(n.children)) for (const c of n.children) walk(c);
    }
    for (const r of list) walk(r);
    return found;
  }

  function uiColorParts(c, fallbackAlpha) {
    const conv = v => {
      const n = Number(v);
      if (!Number.isFinite(n)) return 255;
      return Math.max(0, Math.min(255, Math.round(n <= 1 ? n * 255 : n)));
    };
    const a = c && typeof c.a === "number" ? c.a : (fallbackAlpha == null ? 1 : fallbackAlpha);
    return { r: conv(c && c.r), g: conv(c && c.g), b: conv(c && c.b), a: Math.max(0, Math.min(1, a)) };
  }

  function wrapUiText(ctx, text, maxW) {
    if (!(maxW > 0) || ctx.measureText(text).width <= maxW) return [text];
    const lines = [];
    let cur = "";
    for (const ch of Array.from(text)) {
      const next = cur + ch;
      if (cur && ctx.measureText(next).width > maxW) { lines.push(cur); cur = ch; }
      else cur = next;
    }
    if (cur || !lines.length) lines.push(cur);
    return lines;
  }

  function drawUiText(ctx, rect, t, color, alpha) {
    if (!t || typeof t !== "object" || !(rect.w > 0) || !(rect.h > 0) || alpha <= 0) return;
    const content = t.content == null ? "" : String(t.content);
    if (!content.trim()) return;
    const fontSize = Number(t.fontSize) > 0 ? Number(t.fontSize) : 12;
    const weight = Number(t.fontWeight) || 400;
    const family = String(t.fontFamily || "sans-serif").replace(/["\\]/g, "");
    const c = uiColorParts(color, 1);
    if (c.a <= 0) return;
    const lineH = fontSize * 1.25;
    ctx.save();
    ctx.font = weight + " " + fontSize + "px \"" + family + "\", \"Malgun Gothic\", \"Gulim\", \"Noto Sans KR\", \"Yu Gothic UI\", sans-serif";
    if ("letterSpacing" in ctx) ctx.letterSpacing = Math.max(0, Number(t.letterSpacing) || 0) + "px";
    ctx.textBaseline = "top";
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha * c.a));
    ctx.fillStyle = "rgb(" + c.r + "," + c.g + "," + c.b + ")";
    const lines = [];
    for (const para of content.split(/\r?\n/)) {
      if (t.wrap && rect.w > 0) lines.push(...wrapUiText(ctx, para, rect.w));
      else lines.push(para);
    }
    const totalH = lines.length * lineH;
    let y = rect.y;
    if (t.verticalAlignment === "Center") y = rect.y + (rect.h - totalH) / 2;
    else if (t.verticalAlignment === "Bottom") y = rect.y + rect.h - totalH;
    const outline = t.outline && typeof t.outline === "object" ? t.outline : null;
    if (outline && outline.enabled) {
      const oc = uiColorParts(outline.color || { r: 0, g: 0, b: 0, a: 1 }, 1);
      ctx.strokeStyle = "rgba(" + oc.r + "," + oc.g + "," + oc.b + "," + oc.a.toFixed(3) + ")";
      ctx.lineWidth = Math.max(0.5, Number(outline.width) || 1);
      ctx.lineJoin = "round";
    }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lw = ctx.measureText(line).width;
      let x = rect.x;
      if (t.horizontalAlignment === "Center") x = rect.x + (rect.w - lw) / 2;
      else if (t.horizontalAlignment === "Right") x = rect.x + rect.w - lw;
      if (outline && outline.enabled) ctx.strokeText(line, x, y);
      ctx.fillText(line, x, y);
      y += lineH;
    }
    ctx.restore();
  }

  // 1920x1080 UI scene rendering.
  //   opts: { scale (canvas pixels per logical px), frameIndex,
  //           getAnim(refPath) -> Promise<{frames:[paths|{path,rect}], rects?:[rect], frameRate}|null>,
  //           getTex(texPath, rect) -> Promise<Canvas|null>,
  //           getObject(collectionPath, objectGuid, imageSource) -> Promise<Canvas|null>,  // KR v2 Object
  //           getUiRoot(uiPath) -> Promise<UI root node|null> }                         // KR v2 入れ子 UI
  // ctx canvas should be at least 1920*scale x 1080*scale.
  async function renderUiScene(sceneRoots, ctx, opts) {
    const o = opts || {};
    const scale = o.scale || 1, frameIndex = o.frameIndex || 0;
    const missing = new Set(), animsUsed = new Map();
    const showText = o.showText === true;
    const showDetails = o.showDetails === true;
    const zOf = n => ((n && n.canvasSlot && Number(n.canvasSlot.zOrder)) || 0);
    const kidsOf = node => (node && Array.isArray(node.children) ? node.children : [])
      .filter(c => c && typeof c === "object" && !Array.isArray(c));
    const sortedKids = node => kidsOf(node).slice().sort((a, b) => zOf(a) - zOf(b));
    ctx.save();
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, 1920, 1080);
    ctx.imageSmoothingEnabled = o.smooth !== false;

    async function paintNode(node, rect, baseAlpha, depth) {
      if (!node || typeof node !== "object" || node.hidden === true || node.collapsed === true) return;
      if (!showDetails && isDetailOverlay(node)) return;
      const r0 = { x: rect.x, y: rect.y, w: Math.max(0, rect.w), h: Math.max(0, rect.h) };
      const r = node.type === "SizeBox" ? sizeBoxRect(node, r0) : r0;
      const na = node.color && typeof node.color.a === "number" ? Math.max(0, Math.min(1, node.color.a)) : 1;
      const alpha = baseAlpha * na;

      if (r.w > 0 && r.h > 0) {
        const src = imageSourceOf(node);
        const refRaw = src && src.asset && src.asset.lastKnownPath ? src.asset.lastKnownPath : "";
        if (src && (refRaw || src.type === "Object")) {
          const refPath = normalizeRef(refRaw);
          const srcType = src.type || "";
          let img = null, missKey = refPath;
          if (srcType === "None") {
            missKey = null;
          } else if (srcType === "AnimationTexture") {
            const anim = o.getAnim ? await o.getAnim(refPath) : null;
            const frames = anim && anim.frames ? anim.frames : [];
            if (frames.length) {
              const idx = ((frameIndex % frames.length) + frames.length) % frames.length;
              const fr = frames[idx];
              const fp = normalizeRef(typeof fr === "string" ? fr : (fr && (fr.path || (fr.texture && fr.texture.lastKnownPath))) || "");
              let frRect = (fr && typeof fr === "object") ? (fr.rect || fr.sourceRect || null) : null;
              if (!frRect && anim.rects && anim.rects[idx]) frRect = anim.rects[idx];
              animsUsed.set(refPath, anim);
              missKey = fp || refPath;
              if (fp) img = o.getTex ? await o.getTex(fp, frRect) : null;
            }
          } else if (srcType === "Object" || (src.objectGuid && srcType !== "Texture")) {
            const gid = src.objectGuid || (src.entry && (src.entry.String || src.entry.string)) || "";
            img = (o.getObject && refPath) ? await o.getObject(refPath, gid, src) : null;
            // Object 型で SpriteCollection ではなく旧テクスチャ等を直接指す例があるため、テクスチャとしても試す
            if (!img && refPath && o.getTex) img = await o.getTex(refPath, null);
            missKey = refPath + (gid ? "#" + gid : "");
          } else if (refPath) {
            img = o.getTex ? await o.getTex(refPath, null) : null;
          } else {
            missKey = null;
          }
          if (img && alpha > 0) {
            ctx.globalAlpha = alpha;
            if (node.type === "NineSlice" && node.nineSlice) drawNineSlice(ctx, img, node.nineSlice, r);
            else ctx.drawImage(img, r.x, r.y, r.w, r.h);
            ctx.globalAlpha = 1;
          } else if (!img && missKey) missing.add(missKey);
        }
      }

      if (showText && alpha > 0) {
        if (node.type === "Text") {
          drawUiText(ctx, r, node.text, node.color, alpha);
        } else if (node.type === "Button" && node.button && node.button.label) {
          const b = node.button, pad = b.contentPadding || {};
          const pl = Number(pad.Left) || 0, pt = Number(pad.Top) || 0, pr = Number(pad.Right) || 0, pb = Number(pad.Bottom) || 0;
          const lr = { x: r.x + pl, y: r.y + pt, w: Math.max(0, r.w - pl - pr), h: Math.max(0, r.h - pt - pb) };
          drawUiText(ctx, lr, b.label, b.labelColor || node.color, alpha);
        }
      }

      const uiPath = node.uiAsset && node.uiAsset.lastKnownPath ? normalizeRef(node.uiAsset.lastKnownPath) : "";
      if (depth < 8 && o.getUiRoot && uiPath && (node.type === "UIInstance" || node.type === "AssetScrollBox")) {
        const sub = await o.getUiRoot(uiPath);
        if (sub) {
          ctx.save();
          if (node.type === "AssetScrollBox") { ctx.beginPath(); ctx.rect(r.x, r.y, r.w, r.h); ctx.clip(); }
          await paintNode(sub, r, alpha, depth + 1);
          ctx.restore();
        } else missing.add(uiPath);
      }

      if (node.type === "GridPanel") {
        const kids = sortedKids(node);
        if (!kids.length && uiPath && o.getUiRoot && depth < 8) {
          const sub = await o.getUiRoot(uiPath);
          if (sub) {
            for (const cell of gridCells(node, r)) await paintNode(sub, cell, alpha, depth + 1);
          } else if (!missing.has(uiPath)) missing.add(uiPath);
        } else if (kids.length) {
          const cells = gridCells(node, r);
          if (cells.length) {
            for (const it of boxLayoutGridChildren(kids, cells)) await paintNode(it.node, it.rect, alpha, depth + 1);
          }
        }
        return;
      }

      if (node.type === "ExpandableArea") {
        for (const it of expandableAreaChildren(node, r)) await paintNode(it.node, it.rect, alpha, depth + 1);
        return;
      }

      if (node.type === "VerticalBox" || node.type === "HorizontalBox") {
        const pairs = boxLayoutChildren(node, r);
        pairs.sort((a, b) => zOf(a.node) - zOf(b.node));
        for (const it of pairs) await paintNode(it.node, it.rect, alpha, depth + 1);
        return;
      }

      const clip = node.type === "ScrollBox" || node.type === "AssetScrollBox";
      if (clip) {
        ctx.save();
        ctx.beginPath(); ctx.rect(r.x, r.y, r.w, r.h); ctx.clip();
      }
      for (const ch of sortedKids(node)) {
        await paintNode(ch, layoutRect(ch.canvasSlot || {}, r), alpha, depth + 1);
      }
      if (clip) ctx.restore();
    }

    for (const root of sceneRoots) {
      if (!root) continue;
      await paintNode(root, { x: 0, y: 0, w: 1920, h: 1080 }, 1, 0);
    }
    ctx.restore();
    return { anims: Array.from(animsUsed.values()), missing: Array.from(missing) };
  }

  function boxLayoutGridChildren(kids, cells) {
    const pairs = kids.map((ch, i) => ({ node: ch, rect: cells[i % cells.length] }));
    pairs.sort((a, b) => (((a.node.canvasSlot || {}).zOrder || 0) - ((b.node.canvasSlot || {}).zOrder || 0)));
    return pairs;
  }

  // Simplify a ui node for the layout tree view.
  function layoutTree(root, depth) {
    const d = depth || 0;
    const out = [];
    const slot = root.canvasSlot || {};
    out.push({
      depth: d,
      name: root.name || root.id || "要素",
      type: root.type || "?",
      zOrder: slot.zOrder || 0,
      ref: (imageSourceOf(root) || {}).asset ? normalizeRef(imageSourceOf(root).asset.lastKnownPath) : "",
      label: root.button && root.button.label ? root.button.label.content : (root.text && root.text.content) || ""
    });
    const kids = (root.children || []).slice().sort((a, b) => (((a.canvasSlot || {}).zOrder || 0) - ((b.canvasSlot || {}).zOrder || 0)));
    for (const ch of kids) out.push(...layoutTree(ch, d + 1));
    return out;
  }

  return {
    msgpack, cbor, readDgui, dguiTextureInfo, headerInfo, parseMetaPrefix, parse, loadMetaFromRef,
    textureSpec, decodeTexture,
    normalizeRef, refs, imageSourceOf, animationSources, hasDetailOverlay, layoutRect, drawNineSlice, renderUiScene, layoutTree,
    framePath(f) {
      return normalizeRef(typeof f === "string" ? f : (f && (f.path || (f.texture && f.texture.lastKnownPath))) || "");
    },
    frameRect(f) {
      if (!f || typeof f !== "object") return null;
      const r = f.sourceRect || f.rect;
      if (!r) return null;
      const x = Number(r.x), y = Number(r.y), w = Number(r.width != null ? r.width : r.w), h = Number(r.height != null ? r.height : r.h);
      return [x, y, w, h].every(Number.isFinite) && w > 0 && h > 0 ? { x, y, width: w, height: h } : null;
    }
  };
})();
