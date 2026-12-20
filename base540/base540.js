/*
  RS_Viewer — 旧540 基礎モジュール
  旧540 SAD / SD スプライトバンクで共通の RLE・パレット・マスク・半透明層・生画素を
  RGBA (ImageData) へ展開する。SAD 540 / SD はこのモジュールを共有する。

  形式メモ:
    body RLE  : 16bpp = 行 u16 スパン数 → (skip u16, cnt u16, RGB555 × cnt) / 8bpp = u8 版 (パレット index)
    blend 層  : 16bpp = (alpha u16 0..31, RGB555 u16) / 8bpp = (alpha u8, palette index u8)
    mask 層   : 行 u8 スパン数 → (skip u8, cnt u8) の単色マスク (影・輪郭)
    raw 画素  : SMI 用 (ヘッダ w,h の直後に RGB555 またはパレット index を敷き詰め)
*/
window.RS = window.RS || {};
RS.Base540 = (() => {
  "use strict";
  const { rgba32, rgb32, palette32 } = RS.Pixels;

  function newImage(w, h) {
    const sw = Math.max(1, w | 0), sh = Math.max(1, h | 0);
    return new ImageData(new Uint8ClampedArray(sw * sh * 4), sw, sh);
  }

  // RLE body (8bpp palette / 16bpp RGB555)
  function decodeRle(view, u8, start, w, h, bpp, pal32) {
    const img = newImage(w, h);
    if (!(w > 0) || !(h > 0)) return img;
    const out = new Uint32Array(img.data.buffer);
    const len = view.byteLength;
    let p = start;
    if (bpp === 16) {
      for (let y = 0; y < h; y++) {
        if (p + 2 > len) break;
        const spans = view.getUint16(p, true); p += 2;
        let x = 0;
        const row = y * w;
        for (let q = 0; q < spans; q++) {
          if (p + 4 > len) break;
          const skip = view.getUint16(p, true), cnt = view.getUint16(p + 2, true); p += 4;
          x += skip;
          for (let n = 0; n < cnt; n++) {
            if (p + 2 > len) { x = w; break; }
            const c = view.getUint16(p, true); p += 2;
            if (x >= 0 && x < w) out[row + x] = rgb32(c);
            x++;
          }
        }
      }
    } else {
      for (let y = 0; y < h; y++) {
        if (p + 1 > len) break;
        const spans = u8[p++];
        let x = 0;
        const row = y * w;
        for (let q = 0; q < spans; q++) {
          if (p + 2 > len) break;
          const skip = u8[p++], cnt = u8[p++];
          x += skip;
          for (let n = 0; n < cnt; n++) {
            if (p + 1 > len) { x = w; break; }
            const pi = u8[p++];
            if (x >= 0 && x < w) out[row + x] = pal32[pi];
            x++;
          }
        }
      }
    }
    return img;
  }

  // Alpha blend layer (alpha layer / !C4 new-layout blend). raw=true -> alpha mask (grayscale).
  function decodeBlend(view, u8, start, w, h, bpp, pal32, raw) {
    const img = newImage(w, h);
    if (!(w > 0) || !(h > 0)) return img;
    const out = new Uint32Array(img.data.buffer);
    const len = view.byteLength;
    let p = start;
    if (bpp === 16) {
      for (let y = 0; y < h; y++) {
        if (p + 2 > len) break;
        const spans = view.getUint16(p, true); p += 2;
        let x = 0;
        const row = y * w;
        for (let q = 0; q < spans; q++) {
          if (p + 4 > len) break;
          const skip = view.getUint16(p, true), cnt = view.getUint16(p + 2, true); p += 4;
          x += skip;
          for (let n = 0; n < cnt; n++) {
            if (p + 4 > len) { x = w; break; }
            const f = view.getUint16(p, true), c = view.getUint16(p + 2, true); p += 4;
            if (x >= 0 && x < w) {
              const a = Math.round(Math.min(31, f) * 255 / 31);
              if (raw) out[row + x] = rgba32(a, a, a, f ? 255 : 0);
              else out[row + x] = (a << 24) | (rgb32(c) & 0x00FFFFFF);
            }
            x++;
          }
        }
      }
    } else {
      for (let y = 0; y < h; y++) {
        if (p + 1 > len) break;
        const spans = u8[p++];
        let x = 0;
        const row = y * w;
        for (let q = 0; q < spans; q++) {
          if (p + 2 > len) break;
          const skip = u8[p++], cnt = u8[p++];
          x += skip;
          for (let n = 0; n < cnt; n++) {
            if (p + 2 > len) { x = w; break; }
            const f = u8[p++], pi = u8[p++];
            if (x >= 0 && x < w) {
              const a = Math.round(Math.min(31, f) * 255 / 31);
              if (raw) out[row + x] = rgba32(a, a, a, f ? 255 : 0);
              else out[row + x] = (a << 24) | (pal32[pi] & 0x00FFFFFF);
            }
            x++;
          }
        }
      }
    }
    return img;
  }

  // Single-colour mask (shadow / outline). packed = rgba32 colour.
  function decodeMask(u8, start, w, h, packed) {
    const img = newImage(w, h);
    if (!(w > 0) || !(h > 0)) return img;
    const out = new Uint32Array(img.data.buffer);
    const len = u8.length;
    let p = start;
    for (let y = 0; y < h; y++) {
      if (p + 1 > len) break;
      const spans = u8[p++];
      let x = 0;
      const row = y * w;
      for (let q = 0; q < spans; q++) {
        if (p + 2 > len) break;
        const skip = u8[p++], cnt = u8[p++];
        x += skip;
        for (let n = 0; n < cnt; n++, x++) {
          if (x >= 0 && x < w) out[row + x] = packed;
        }
      }
    }
    return img;
  }

  // Raw pixels (SMI): header is read by the renderer, pixel data starts at `start`.
  function decodeRaw(view, u8, start, w, h, bpp, pal32) {
    const img = newImage(w, h);
    if (!(w > 0) || !(h > 0)) return img;
    const out = new Uint32Array(img.data.buffer);
    const n = w * h;
    if (bpp === 16) {
      const len = view.byteLength;
      for (let i = 0; i < n; i++) {
        const p = start + i * 2;
        if (p + 2 > len) break;
        out[i] = rgb32(view.getUint16(p, true));
      }
    } else {
      const len = u8.length;
      for (let i = 0; i < n; i++) {
        const p = start + i;
        if (p >= len) break;
        out[i] = pal32[u8[p]];
      }
    }
    return img;
  }

  return { newImage, decodeRle, decodeBlend, decodeMask, decodeRaw, rgba32, rgb32, palette32 };
})();
