/* RS_Viewer shared: pixel helpers (RGB555 -> RGBA, canvases, backgrounds) */
window.RS = window.RS || {};
RS.Pixels = (() => {
  "use strict";

  // 5-bit -> 8-bit expansion (bit replication), same values as the legacy viewer.
  const R5 = new Uint8Array(32), G5 = new Uint8Array(32), B5 = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    const v = (i << 3) | (i >> 2);
    R5[i] = v; G5[i] = v; B5[i] = v;
  }

  // Pack as little-endian RGBA (Uint32 view of ImageData.data).
  function rgba32(r, g, b, a) {
    return (((a == null ? 255 : a) & 255) << 24) | ((b & 255) << 16) | ((g & 255) << 8) | (r & 255);
  }
  function rgb32(v) {
    v &= 0x7FFF;
    return 0xFF000000 | (B5[v & 31] << 16) | (G5[(v >> 5) & 31] << 8) | R5[(v >> 10) & 31];
  }
  function rgb555(v) {
    v &= 0x7FFF;
    return [R5[(v >> 10) & 31], G5[(v >> 5) & 31], B5[v & 31]];
  }
  function palette32(palette) {
    const out = new Uint32Array(256);
    if (palette) for (let i = 0; i < 256 && i < palette.length; i++) out[i] = rgb32(palette[i]);
    return out;
  }
  function createCanvas(w, h) {
    const c = document.createElement("canvas");
    c.width = Math.max(1, w | 0); c.height = Math.max(1, h | 0);
    return c;
  }
  function canvasFromImage(img) {
    const c = createCanvas(img.width, img.height);
    c.getContext("2d").putImageData(img, 0, 0);
    return c;
  }

  // Draw a "transparent" checker pattern into canvas (CSS-pixel space).
  function makeChecker(ctx, x, y, w, h, size, c1, c2) {
    const s = size || 14;
    ctx.save();
    ctx.fillStyle = c1 || "#f3efe6";
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = c2 || "#e5dfd2";
    for (let ry = 0; ry < h; ry += s) {
      for (let rx = 0; rx < w; rx += s) {
        if (((rx / s) + (ry / s)) % 2 === 0) ctx.fillRect(x + rx, y + ry, Math.min(s, w - rx), Math.min(s, h - ry));
      }
    }
    ctx.restore();
  }

  // 表示用の明るさ補正 (閲覧用・元データは変更しない): RGB を factor 倍して 0..255 にクランプ。
  function brightenCanvas(source, factor) {
    const w = Math.max(1, source.width || 0), h = Math.max(1, source.height || 0);
    const c = createCanvas(w, h);
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(source, 0, 0);
    if (factor && factor !== 1) {
      try {
        const img = g.getImageData(0, 0, w, h), d = img.data;
        const lut = new Uint8ClampedArray(256);
        for (let i = 0; i < 256; i++) lut[i] = Math.round(i * factor);
        for (let i = 0; i < d.length; i += 4) { d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]]; }
        g.putImageData(img, 0, 0);
      } catch (e) { /* ignore */ }
    }
    return c;
  }

  let filterSupport = null;
  function ctxFilterSupported(ctx) {
    if (filterSupport === null) {
      try {
        const prev = ctx.filter;
        ctx.filter = "brightness(2)";
        filterSupport = ctx.filter === "brightness(2)";
        ctx.filter = prev || "none";
      } catch (e) { filterSupport = false; }
    }
    return filterSupport;
  }

  // Draw source canvas/image into a fixed thumb box (fit, centered, pixelated when enlarging).
  // opts.brightness: 1 (標準) / 2 / 4 ... 表示用の明るさ補正。
  function drawFit(ctx, source, boxW, boxH, opts) {
    const o = opts || {};
    const pad = o.padding == null ? 10 : o.padding;
    const sw = source.width || 0, sh = source.height || 0;
    if (!sw || !sh) return 0;
    const availW = Math.max(1, boxW - pad * 2), availH = Math.max(1, boxH - pad * 2);
    let scale = Math.min(availW / sw, availH / sh);
    if (o.maxScale && scale > o.maxScale) scale = o.maxScale;
    if (!(scale > 0)) return 0;
    const dw = sw * scale, dh = sh * scale;
    const dx = (boxW - dw) / 2, dy = (boxH - dh) / 2;
    const brightness = o.brightness && o.brightness > 0 ? o.brightness : 1;
    ctx.save();
    ctx.imageSmoothingEnabled = scale < 1;
    if (brightness !== 1) {
      if (ctxFilterSupported(ctx)) ctx.filter = "brightness(" + brightness + ")";
      else source = brightenCanvas(source, brightness);
    }
    ctx.drawImage(source, dx, dy, dw, dh);
    ctx.restore();
    return scale;
  }

  // Centered status text inside a thumbnail canvas (e.g. "フレームなし").
  function drawText(canvas, text, color) {
    const g = canvas.getContext("2d");
    g.clearRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = color || "#8a8172";
    g.font = "600 12px 'Segoe UI', 'Yu Gothic UI', sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    const lines = String(text).split("\n");
    const lh = 16;
    const y0 = canvas.height / 2 - ((lines.length - 1) * lh) / 2;
    for (let i = 0; i < lines.length; i++) g.fillText(lines[i], canvas.width / 2, y0 + i * lh);
  }

  return { R5, G5, B5, rgba32, rgb32, rgb555, palette32, createCanvas, canvasFromImage, makeChecker, drawFit, drawText, brightenCanvas };
})();
