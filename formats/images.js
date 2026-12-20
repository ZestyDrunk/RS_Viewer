/*
  RS_Viewer — 汎用画像モジュール (TGA / PNG / JPEG / GIF / BMP / WebP)
    TGA は 16bpp = RGB555 (bit15 は属性ビット) として自前デコード。
    それ以外はブラウザのデコーダ (createImageBitmap / Image) を使う。
    形式判定は拡張子ではなく先頭バイト (RS.Sniff.imageInfo)。
*/
window.RS = window.RS || {};
RS.Formats = RS.Formats || {};
RS.Formats.Images = (() => {
  "use strict";
  const { rgba32, createCanvas } = RS.Pixels;

  const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", bmp: "image/bmp", webp: "image/webp" };
  const LABELS = { tga: "TGA", png: "PNG", jpg: "JPEG", jpeg: "JPEG", gif: "GIF", bmp: "BMP", webp: "WebP" };
  const ACCEPT_EXT = ["tga", "png", "jpg", "jpeg", "bmp", "gif", "webp"];
  const ACCEPT_ATTR = ".tga,.png,.jpg,.jpeg,.bmp,.gif,.webp";

  function expand5(v) { return (v << 3) | (v >> 2); }

  // ---- TGA -----------------------------------------------------------------
  function decodeTga(buffer) {
    const b = new Uint8Array(buffer);
    const dv = new DataView(buffer);
    if (b.length < 18) throw new Error("TGA ヘッダが短すぎます");
    const idLen = b[0], cmType = b[1], imgType = b[2];
    const cmFirst = dv.getUint16(3, true), cmLen = dv.getUint16(5, true), cmDepth = b[7];
    const w = dv.getUint16(12, true), h = dv.getUint16(14, true), depth = b[16], desc = b[17];
    if (!w || !h) throw new Error("TGA サイズが 0 です");
    if (!(imgType === 1 || imgType === 2 || imgType === 3 || imgType === 9 || imgType === 10 || imgType === 11)) {
      throw new Error("未対応の TGA imageType: " + imgType);
    }
    const rle = imgType >= 9, baseType = rle ? imgType - 8 : imgType;
    const attrBits = desc & 0x0F, originRight = !!(desc & 0x20), originTop = !!(desc & 0x10);
    const len = b.length;
    let p = 18 + idLen;
    if (p > len) throw new Error("TGA データが途中で切れています (ID)");
    const total = w * h;

    // 16bpp truecolor: 属性ビット宣言があっても bit15 が全画素 0 のデータ (RGB555 として書かれた
    // ゲーム内 TGA) は不透明として扱う。bit15 に 1 が立つ画素がある場合だけ A1R5G5B5 として扱う。
    let use16Alpha = false;
    const pixStart = (() => {
      let q = p;
      if (cmType === 1) { const cb = (cmDepth + 7) >> 3; if (cb === 2 || cb === 3 || cb === 4) q += cmLen * cb; }
      return q;
    })();
    if (baseType === 2 && depth === 16 && attrBits > 0 && pixStart < len) {
      if (!rle) {
        const end = Math.min(len, pixStart + total * 2);
        for (let q = pixStart + 1; q < end; q += 2) if (b[q] & 0x80) { use16Alpha = true; break; }
      } else {
        let q = pixStart, n = 0;
        while (q < len && n < total) {
          const hd = b[q++]; const cnt = (hd & 0x7F) + 1;
          if (hd & 0x80) {
            if (q + 1 >= len) break;
            if (b[q + 1] & 0x80) { use16Alpha = true; break; }
            q += 2; n += cnt;
          } else {
            for (let k = 0; k < cnt && q + 1 < len; k++, q += 2) { if (b[q + 1] & 0x80) { use16Alpha = true; break; } }
            if (use16Alpha) break;
            n += cnt;
          }
        }
      }
    }

    // colormap
    let palette = null;
    if (cmType === 1) {
      const cb = (cmDepth + 7) >> 3;
      if (!(cb === 2 || cb === 3 || cb === 4) || cmLen < 1) throw new Error("TGA カラーマップが不正です");
      if (p + cmLen * cb > len) throw new Error("TGA カラーマップ EOF");
      palette = new Uint32Array(cmLen);
      for (let i = 0; i < cmLen; i++) {
        palette[i] = cmDepth === 16 || cmDepth === 15 ? read16(p + i * cb, cmDepth === 16 ? 1 : 0) : readBGR(p + i * cb, cb);
      }
      p += cmLen * cb;
    }

    function read16(off, alphaBits) {
      const v = b[off] | (b[off + 1] << 8);
      const r = expand5((v >> 10) & 31), g = expand5((v >> 5) & 31), bl = expand5(v & 31);
      let a = 255;
      if (alphaBits > 0) a = (v & 0x8000) ? 255 : 0;
      return rgba32(r, g, bl, a);
    }
    function readBGR(off, bytes) {
      const bl = b[off], g = b[off + 1], r = b[off + 2];
      let a = 255;
      if (bytes === 4 && attrBits > 0) a = b[off + 3];
      return rgba32(r, g, bl, a);
    }

    // read one pixel and advance p
    function pixel() {
      if (baseType === 1) {
        // colormapped
        let idx;
        if (depth === 16) { idx = b[p] | (b[p + 1] << 8); p += 2; } else { idx = b[p]; p += 1; }
        if (!palette) return 0;
        const k = idx - cmFirst;
        return (k >= 0 && k < palette.length) ? palette[k] : 0;
      }
      if (baseType === 2) {
        if (depth === 16 || depth === 15) { const c = read16(p, use16Alpha ? 1 : 0); p += 2; return c; }
        if (depth === 24) { const c = readBGR(p, 3); p += 3; return c; }
        if (depth === 32) { const c = readBGR(p, 4); p += 4; return c; }
        throw new Error("未対応の TGA ビット深度: " + depth);
      }
      // grayscale (baseType === 3)
      if (depth === 8) { const v = b[p]; p += 1; return rgba32(v, v, v, 255); }
      if (depth === 16) { const v = b[p]; const a = attrBits > 0 ? b[p + 1] : 255; p += 2; return rgba32(v, v, v, a); }
      throw new Error("未対応の TGA ビット深度: " + depth);
    }

    const img = new ImageData(w, h);
    const out = new Uint32Array(img.data.buffer);
    let n = 0;
    function put(packed) {
      const x = n % w, y = (n / w) | 0;
      const dx = originRight ? (w - 1 - x) : x;
      const dy = originTop ? y : (h - 1 - y);
      out[dy * w + dx] = packed;
      n++;
    }
    const need = (bytes) => { if (p + bytes > len) throw new Error("TGA 画素データが途中で切れています"); };

    if (!rle) {
      while (n < total) {
        // 1 画素分の最低バイト数を確保
        const bytesPer = baseType === 1 ? ((depth + 7) >> 3) : ((depth + 7) >> 3);
        need(bytesPer);
        put(pixel());
      }
    } else {
      while (n < total) {
        need(1);
        const hd = b[p++];
        const cnt = (hd & 0x7F) + 1;
        if (hd & 0x80) {
          const c = pixel();
          for (let k = 0; k < cnt && n < total; k++) put(c);
        } else {
          for (let k = 0; k < cnt && n < total; k++) put(pixel());
        }
      }
    }
    const canvas = createCanvas(w, h);
    canvas.getContext("2d").putImageData(img, 0, 0);
    return {
      canvas, width: w, height: h, format: "tga", label: "TGA",
      info: {
        imageType: imgType, depth, descriptor: desc, rle, attrBits, colormap: cmType === 1,
        compression: rle ? "RLE" : "無圧縮",
        origin: (originTop ? "上" : "下") + "・" + (originRight ? "右" : "左"),
        bytesPerPixel: (depth + 7) >> 3
      }
    };
  }

  // ---- generic (browser decoder) ----------------------------------------------
  async function decodeWithBrowser(buffer, format) {
    const mime = MIME[format] || "application/octet-stream";
    const blob = new Blob([buffer], { type: mime });
    if (typeof createImageBitmap === "function") {
      try {
        const bmp = await createImageBitmap(blob);
        const canvas = createCanvas(bmp.width, bmp.height);
        canvas.getContext("2d").drawImage(bmp, 0, 0);
        const res = { canvas, width: bmp.width, height: bmp.height, format, label: LABELS[format] || format.toUpperCase(), info: {} };
        if (bmp.close) bmp.close();
        return res;
      } catch (e) { /* fallback to <img> */ }
    }
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error("画像をデコードできません (" + format + ")"));
        im.src = url;
      });
      const canvas = createCanvas(img.naturalWidth || img.width, img.naturalHeight || img.height);
      canvas.getContext("2d").drawImage(img, 0, 0);
      return { canvas, width: canvas.width, height: canvas.height, format, label: LABELS[format] || format.toUpperCase(), info: {} };
    } finally { URL.revokeObjectURL(url); }
  }

  async function decodeBuffer(buffer, format) {
    if (format === "tga") return decodeTga(buffer);
    return await decodeWithBrowser(buffer, format);
  }

  // blob: File/Blob with arrayBuffer(); headOnly: sniff-only (format) without full decode.
  async function sniffBlob(blob, name) {
    const size = blob.size;
    const head = new Uint8Array(await blob.slice(0, Math.min(64, size)).arrayBuffer());
    const info = RS.Sniff.imageInfo(head, size);
    if (!info) return null;
    return info; // {format,label,tga?}
  }

  async function decodeBlob(blob, format) {
    const buf = await blob.arrayBuffer();
    return await decodeBuffer(buf, format);
  }

  return { MIME, LABELS, ACCEPT_EXT, ACCEPT_ATTR, decodeTga, decodeBuffer, decodeBlob, sniffBlob };
})();
