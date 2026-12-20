/* RS_Viewer — SAD GIF export worker (GIF89a, per-frame palette, LZW, transparent index 0) */
let job = null;

function makeBox(items) {
  let rMin = 255, rMax = 0, gMin = 255, gMax = 0, bMin = 255, bMax = 0, count = 0;
  for (const it of items) {
    if (it.r < rMin) rMin = it.r; if (it.r > rMax) rMax = it.r;
    if (it.g < gMin) gMin = it.g; if (it.g > gMax) gMax = it.g;
    if (it.b < bMin) bMin = it.b; if (it.b > bMax) bMax = it.b;
    count += it.n;
  }
  const rRange = rMax - rMin, gRange = gMax - gMin, bRange = bMax - bMin;
  return { items, count, rRange, gRange, bRange, maxRange: Math.max(rRange, gRange, bRange) };
}

function nearestColor(key, palette, start, end) {
  const r = (key >> 16) & 255, g = (key >> 8) & 255, b = key & 255;
  let best = start, bestD = Infinity;
  for (let i = start; i < end; i++) {
    const p = palette[i];
    const dr = r - p[0], dg = g - p[1], db = b - p[2];
    const d = dr * dr + dg * dg + db * db;
    if (d < bestD) { bestD = d; best = i; if (d === 0) break; }
  }
  return best;
}

function quantizeFrame(rgba, width, height, transparent) {
  const n = width * height;
  const counts = new Map();
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const a = rgba[p + 3];
    if (transparent && a < 128) continue;
    const key = (rgba[p] << 16) | (rgba[p + 1] << 8) | rgba[p + 2];
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const maxColors = transparent ? 255 : 256;
  let colors = [];
  if (counts.size <= maxColors) {
    for (const key of counts.keys()) colors.push([(key >> 16) & 255, (key >> 8) & 255, key & 255]);
  } else {
    const items = [];
    for (const [key, cnt] of counts) items.push({ r: (key >> 16) & 255, g: (key >> 8) & 255, b: key & 255, n: cnt });
    let boxes = [makeBox(items)];
    while (boxes.length < maxColors) {
      let bi = -1, bestScore = -1;
      for (let i = 0; i < boxes.length; i++) {
        const bx = boxes[i];
        if (bx.items.length < 2) continue;
        const score = bx.maxRange === 0 ? 0 : bx.maxRange * (1 + Math.log10(bx.count + 1));
        if (score > bestScore) { bestScore = score; bi = i; }
      }
      if (bi < 0) break;
      const bx = boxes[bi];
      const ch = bx.maxRange === bx.rRange ? "r" : (bx.maxRange === bx.gRange ? "g" : "b");
      bx.items.sort((a, b) => a[ch] - b[ch]);
      const half = bx.count / 2;
      let acc = 0, split = bx.items.length - 1;
      for (let i = 0; i < bx.items.length - 1; i++) {
        acc += bx.items[i].n;
        if (acc >= half) { split = i + 1; break; }
      }
      split = Math.max(1, Math.min(bx.items.length - 1, split));
      boxes.splice(bi, 1, makeBox(bx.items.slice(0, split)), makeBox(bx.items.slice(split)));
    }
    colors = boxes.map(bx => {
      let r = 0, g = 0, b = 0, c = 0;
      for (const it of bx.items) { r += it.r * it.n; g += it.g * it.n; b += it.b * it.n; c += it.n; }
      return [Math.round(r / c), Math.round(g / c), Math.round(b / c)];
    });
  }

  const palette = [];
  if (transparent) palette.push([0, 0, 0]); // index 0 = transparent
  for (const c of colors) palette.push(c.slice());
  if (!palette.length) palette.push([0, 0, 0]);
  const colorCount = Math.max(1, colors.length);
  while (palette.length < 256) palette.push([0, 0, 0]);
  const palette256 = palette.slice(0, 256);
  const startIdx = transparent ? 1 : 0;
  const endIdx = Math.min(256, startIdx + colorCount);
  const indexOf = new Map();
  for (const key of counts.keys()) indexOf.set(key, nearestColor(key, palette256, startIdx, endIdx));
  const indices = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    if (transparent && rgba[p + 3] < 128) { indices[i] = 0; continue; }
    const key = (rgba[p] << 16) | (rgba[p + 1] << 8) | rgba[p + 2];
    indices[i] = indexOf.get(key) || 0;
  }
  return { indices, palette: palette256, transparent };
}

function lzwEncode(indices) {
  const minCodeSize = 8;
  const clearCode = 256, eoiCode = 257;
  let codeSize = 9, nextCode = 258;
  const dict = new Map();
  const out = [];
  let bitBuf = 0, bitCount = 0;
  function writeCode(code) {
    bitBuf |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) { out.push(bitBuf & 0xFF); bitBuf >>>= 8; bitCount -= 8; }
  }
  writeCode(clearCode);
  if (indices.length) {
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      const found = dict.get(key);
      if (found !== undefined) {
        prefix = found;
      } else {
        writeCode(prefix);
        if (nextCode < 4096) {
          dict.set(key, nextCode++);
          if (nextCode > (1 << codeSize) && codeSize < 12) codeSize++;
        } else {
          writeCode(clearCode);
          dict.clear();
          nextCode = eoiCode + 1;
          codeSize = 9;
        }
        prefix = k;
      }
    }
    writeCode(prefix);
  }
  writeCode(eoiCode);
  if (bitCount > 0) out.push(bitBuf & 0xFF);
  const blocks = [];
  for (let i = 0; i < out.length; i += 255) {
    const chunk = out.slice(i, i + 255);
    blocks.push(chunk.length, ...chunk);
  }
  blocks.push(0);
  return Uint8Array.from(blocks);
}

function writePalette(bytes, palette) {
  for (let i = 0; i < 256; i++) {
    const c = palette[i] || [0, 0, 0];
    bytes.push(c[0], c[1], c[2]);
  }
}

function makeDelays(count, fps) {
  const step = 100 / fps;
  const delays = [];
  let prev = 0;
  for (let i = 0; i < count; i++) {
    const cur = Math.max(2, Math.round((i + 1) * step));
    delays.push(Math.max(2, cur - prev));
    prev = cur;
  }
  return delays;
}

function buildFrameBlocks(rgba, job, frameIndex) {
  const { width, height, transparent } = job;
  const q = quantizeFrame(rgba, width, height, transparent);
  const lzw = lzwEncode(q.indices);
  const delay = job.delays[frameIndex] || 6;
  const disposal = transparent ? 2 : 1;
  const packed = (disposal << 2) | (transparent ? 1 : 0);
  const parts = [];
  parts.push(0x21, 0xF9, 0x04, packed, delay & 255, (delay >> 8) & 255, transparent ? 0 : 0, 0x00);
  parts.push(0x2C, 0, 0, 0, 0, width & 255, (width >> 8) & 255, height & 255, (height >> 8) & 255, 0x87);
  for (let i = 0; i < 256; i++) {
    const c = q.palette[i] || [0, 0, 0];
    parts.push(c[0], c[1], c[2]);
  }
  parts.push(8);
  for (let i = 0; i < lzw.length; i++) parts.push(lzw[i]);
  return { parts: Uint8Array.from(parts), palette: q.palette };
}

function assemble(job) {
  const { width, height, frames, globalPalette } = job;
  const chunks = [];
  const push = (arr) => chunks.push(Uint8Array.from(arr));
  push([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
  push([width & 255, (width >> 8) & 255, height & 255, (height >> 8) & 255, 0xF7, 0, 0]);
  const gp = [];
  writePalette(gp, globalPalette || frames[0].palette);
  push(gp);
  push([0x21, 0xFF, 0x0B, 0x4E, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2E, 0x30, 0x03, 0x01, 0x00, 0x00, 0x00]);
  for (const f of frames) chunks.push(f.parts);
  push([0x3B]);
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}

self.onmessage = (ev) => {
  const msg = ev.data || {};
  if (msg.type === "start") {
    job = {
      width: msg.width | 0, height: msg.height | 0, frameCount: msg.frameCount | 0,
      fps: Math.max(1, Number(msg.fps) || 10), transparent: !!msg.transparent,
      frames: [], globalPalette: null, delays: makeDelays(msg.frameCount | 0, Math.max(1, Number(msg.fps) || 10))
    };
    self.postMessage({ type: "ready" });
    return;
  }
  if (msg.type === "frame" && job) {
    try {
      const rgba = new Uint8ClampedArray(msg.buffer);
      const block = buildFrameBlocks(rgba, job, msg.index | 0);
      job.frames.push(block);
      if (!job.globalPalette) job.globalPalette = block.palette;
      if (job.frames.length === job.frameCount) {
        const gif = assemble(job);
        job = null;
        self.postMessage({ type: "done", buffer: gif.buffer, byteLength: gif.length }, [gif.buffer]);
      } else {
        self.postMessage({ type: "frameDone", index: msg.index | 0 });
      }
    } catch (err) {
      job = null;
      self.postMessage({ type: "error", message: String(err && err.message || err) });
    }
  }
};
