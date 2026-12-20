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
    function str(n) { const at = take(n); return decoder.decode(bytes.subarray(at, i)); }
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

  // prefix: bytes [0, metaOffset + metaLength)
  function parseMetaPrefix(prefix, fileSize) {
    const b = prefix instanceof Uint8Array ? prefix : new Uint8Array(prefix);
    const h = headerInfo(b.subarray(0, 44), fileSize == null ? b.length : fileSize);
    if (b.length < h.metaOffset + h.metaLength) throw new Error("メタデータが途中で切れています");
    const meta = msgpack(b.subarray(h.metaOffset, h.metaOffset + h.metaLength));
    return Object.assign({ meta, type: (meta.typeTag && meta.typeTag.String) || "unknown" }, h);
  }

  function parse(buffer) {
    const b = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const prefix = parseMetaPrefix(b, b.length);
    const payloadBytes = b.subarray(prefix.payloadOffset, prefix.payloadOffset + prefix.payloadLength);
    let payload = null;
    if (prefix.type !== "texture") payload = msgpack(payloadBytes);
    return Object.assign({}, prefix, { payload, bytes: payloadBytes });
  }

  // Read only the header + meta region from a File ref.
  async function loadMetaFromRef(ref) {
    if (ref.size < 44) throw new Error("RAWASST ファイルではありません (短すぎます)");
    const hd = new Uint8Array(await ref.read(0, 44));
    const h = headerInfo(hd, ref.size);
    const prefix = new Uint8Array(await ref.read(0, h.metaOffset + h.metaLength));
    return parseMetaPrefix(prefix, ref.size);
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

  // asset: {meta:{texturePayload}, bytes}; opts.scale (0<scale<=1) for thumbnails.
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
    const scale = o.scale && o.scale > 0 && o.scale < 1 ? o.scale : 1;
    const dw = Math.max(1, Math.round(w * scale)), dh = Math.max(1, Math.round(h * scale));
    const canvas = RS.Pixels.createCanvas(dw, dh);
    const ctx = canvas.getContext("2d");
    const image = ctx.createImageData(dw, dh), out = image.data;
    if (scale === 1 && premul) {
      // 高速パス: 1:1 + Premultiplied
      for (let i = 0; i < px.length; i += 4) {
        const a = px[i + 3];
        if (a === 0) continue;
        if (a === 255) { out[i] = px[i + 2]; out[i + 1] = px[i + 1]; out[i + 2] = px[i]; out[i + 3] = 255; continue; }
        const k = 255 / a;
        const r = Math.round(px[i + 2] * k), g = Math.round(px[i + 1] * k), b = Math.round(px[i] * k);
        out[i] = r > 255 ? 255 : r; out[i + 1] = g > 255 ? 255 : g; out[i + 2] = b > 255 ? 255 : b; out[i + 3] = a;
      }
    } else {
      for (let y = 0; y < dh; y++) {
        const sy = scale === 1 ? y : Math.min(h - 1, Math.floor(y * h / dh));
        for (let x = 0; x < dw; x++) {
          const sx = scale === 1 ? x : Math.min(w - 1, Math.floor(x * w / dw));
          const si = (sy * w + sx) * 4, di = (y * dw + x) * 4;
          const a = px[si + 3];
          if (a === 0) continue;
          const k = premul ? 255 / a : 1;
          const r = Math.round(px[si + 2] * k), g = Math.round(px[si + 1] * k), b = Math.round(px[si] * k);
          out[di] = r > 255 ? 255 : r; out[di + 1] = g > 255 ? 255 : g; out[di + 2] = b > 255 ? 255 : b; out[di + 3] = a;
        }
      }
    }
    ctx.putImageData(image, 0, 0);
    return { canvas, width: w, height: h, dispW: dw, dispH: dh, spec: { encoding: spec.encoding, format: spec.format, alphaMode: spec.alphaMode, version: spec.version } };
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

  // 1920x1080 UI scene rendering.
  //   opts: { scale (canvas pixels per logical px), frameIndex,
  //           getAnim(refPath) -> Promise<{frames:[paths], frameRate}|null>,
  //           getTex(texPath) -> Promise<Canvas|null> }
  // ctx canvas should be at least 1920*scale x 1080*scale.
  async function renderUiScene(sceneRoots, ctx, opts) {
    const o = opts || {};
    const scale = o.scale || 1, frameIndex = o.frameIndex || 0;
    const missing = new Set(), animsUsed = new Map();
    ctx.save();
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, 1920, 1080);
    ctx.imageSmoothingEnabled = o.smooth !== false;

    async function paint(node, parent) {
      const rect = layoutRect(node.canvasSlot || {}, parent);
      if (rect.w > 0 && rect.h > 0) {
        const src = imageSourceOf(node);
        const refPath = src && src.asset && src.asset.lastKnownPath ? normalizeRef(src.asset.lastKnownPath) : "";
        if (refPath) {
          let texPath = refPath;
          if (src.type === "AnimationTexture") {
            const anim = await o.getAnim(refPath);
            if (anim && anim.frames && anim.frames.length) {
              animsUsed.set(refPath, anim);
              texPath = anim.frames[((frameIndex % anim.frames.length) + anim.frames.length) % anim.frames.length];
            } else { missing.add(refPath); texPath = null; }
          }
          if (texPath) {
            const tex = await o.getTex(texPath);
            if (tex) ctx.drawImage(tex, rect.x, rect.y, rect.w, rect.h);
            else missing.add(texPath);
          }
        }
      }
      const kids = (node.children || []).slice().sort((a, b) => (((a.canvasSlot || {}).zOrder || 0) - ((b.canvasSlot || {}).zOrder || 0)));
      for (const ch of kids) await paint(ch, rect);
    }

    for (const root of sceneRoots) {
      const kids = (root.children || []).slice().sort((a, b) => (((a.canvasSlot || {}).zOrder || 0) - ((b.canvasSlot || {}).zOrder || 0)));
      for (const ch of kids) await paint(ch, { x: 0, y: 0, w: 1920, h: 1080 });
    }
    ctx.restore();
    return { anims: Array.from(animsUsed.values()), missing: Array.from(missing) };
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
    msgpack, headerInfo, parseMetaPrefix, parse, loadMetaFromRef,
    textureSpec, decodeTexture,
    normalizeRef, refs, imageSourceOf, animationSources, layoutRect, renderUiScene, layoutTree
  };
})();
