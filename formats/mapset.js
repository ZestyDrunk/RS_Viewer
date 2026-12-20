/* RS_Viewer — MapSet formats (.mpr tiles / .rso .rfo .rbd 8bpp RLE object sprites) */
window.RS = window.RS || {};
RS.MapSetFmt = (() => {
  "use strict";

  // CP949 header strings:
  //  "붉은 보석 오브젝트 데이터" (+ optional " 2")
  //  "붉은 보석 건물 데이터" (+ optional " 2")
  const REG_ROD = [0xBA,0xD3,0xC0,0xBA,0x20,0xBA,0xB8,0xBC,0xAE,0x20,0xBF,0xC0,0xBA,0xEA,0xC1,0xA7,0xC6,0xAE,0x20,0xB5,0xA5,0xC0,0xCC,0xC5,0xCD];
  const REG_RBD = [0xBA,0xD3,0xC0,0xBA,0x20,0xBA,0xB8,0xBC,0xAE,0x20,0xB0,0xC7,0xB9,0xB0,0x20,0xB5,0xA5,0xC0,0xCC,0xC5,0xCD];
  const MPR_MAGIC = "MPR File Version";

  const u16 = (u8, o) => (u8[o] | (u8[o + 1] << 8)) >>> 0;
  const i16 = (u8, o) => { const v = u16(u8, o); return v >= 0x8000 ? v - 0x10000 : v; };
  const u32 = (u8, o) => (u8[o] | (u8[o + 1] << 8) | (u8[o + 2] << 16) | (u8[o + 3] << 24)) >>> 0;
  const i32 = (u8, o) => { const v = u32(u8, o); return v >= 0x80000000 ? v - 0x100000000 : v; };

  function clamp8(v) { return v < 0 ? 0 : v > 255 ? 255 : v; }
  function expand5(v) { return (v << 3) | (v >> 2); }
  function rgb555(v) {
    return [expand5((v >> 10) & 31), expand5((v >> 5) & 31), expand5(v & 31)];
  }

  // ---------------- MPR (tile atlas) ----------------
  function parseMprHeaderBytes(u8) {
    if (!u8 || u8.length < 46) throw new Error("MPR ヘッダが短すぎます");
    let magic = true;
    for (let i = 0; i < MPR_MAGIC.length; i++) if (u8[i] !== MPR_MAGIC.charCodeAt(i)) { magic = false; break; }
    if (!magic) throw new Error("MPR 形式ではありません");
    const count = u16(u8, 40), width = u16(u8, 42), height = u16(u8, 44);
    if (!count || !width || !height || width > 512 || height > 512) throw new Error("MPR ヘッダの値が不正です");
    return { count, width, height, headerSize: 46, tileBytes: width * height * 2 };
  }

  async function readMprHeader(ref) {
    const ab = await ref.read(0, 46);
    return parseMprHeaderBytes(new Uint8Array(ab));
  }

  function decodeMprTileBytes(bytes, header, index) {
    const w = header.width, h = header.height;
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (u8.length < w * h * 2) throw new Error("MPR タイルデータが短すぎます");
    const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
    const ctx = cv.getContext("2d");
    const img = ctx.createImageData(w, h);
    const d = img.data;
    let p = 0, o = 0, opaque = 0;
    for (let i = 0; i < w * h; i++) {
      const c = u8[p] | (u8[p + 1] << 8); p += 2;
      const r = expand5((c >> 10) & 31), g = expand5((c >> 5) & 31), b = expand5(c & 31);
      d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = 255; opaque++;
      o += 4;
    }
    ctx.putImageData(img, 0, 0);
    cv._opaque = opaque;
    return cv;
  }

  async function decodeMprTileRef(ref, header, index) {
    const start = header.headerSize + index * header.tileBytes;
    const ab = await ref.read(start, start + header.tileBytes);
    return decodeMprTileBytes(ab, header, index);
  }

  // ---------------- RSO / RFO / RBD (cOBJ_ANM) ----------------
  function matchReg(u8, reg) {
    for (let i = 0; i < reg.length; i++) if (u8[4 + i] !== reg[i]) return false;
    const o = 4 + reg.length;
    if (u8[o] === 0) return true;
    return u8[o] === 0x20 && u8[o + 1] === 0x32 && u8[o + 2] === 0;
  }

  function parseObject(buffer) {
    const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (u8.length < 64) throw new Error("オブジェクトヘッダが短すぎます");
    const isRod = matchReg(u8, REG_ROD), isRbd = matchReg(u8, REG_RBD);
    if (!isRod && !isRbd) throw new Error("MapSet オブジェクト形式ではありません");
    const sizeField = u32(u8, 0);
    if (sizeField !== u8.length) throw new Error("ファイルサイズがヘッダと一致しません");
    const bpp = u8[63];
    if (bpp !== 8) throw new Error("8bpp 以外のオブジェクトには未対応です (" + bpp + "bpp)");
    const imageCount = u16(u8, 56);
    if (!imageCount || imageCount > 4096) throw new Error("スプライト数が不正です");
    const anmCount = u8[54], byAlpha = u8[55], anmType = u8[58], crashType = u8[59];
    const hasOutline = !!u8[60], hasShadow = !!u8[61], half = !!u8[62];
    // Engine cOBJ_ANM::Load: byAlpha 0 = normal, else put effect = byAlpha - 1.
    // 8 = dPUT_HALF_BLENDING (50% blend), 9 = dPUT_COLOR, 7 = normal.
    const putEffect = byAlpha === 0 ? 7 : byAlpha - 1;

    let pos = 64;
    if (pos + 512 > u8.length) throw new Error("パレットがありません");
    const palette = new Uint8Array(256 * 3);
    for (let i = 0; i < 256; i++) {
      const c = rgb555(u16(u8, pos + i * 2));
      palette[i * 3] = c[0]; palette[i * 3 + 1] = c[1]; palette[i * 3 + 2] = c[2];
    }
    pos += 512;

    const offBytes = (imageCount + 1) * 4;
    if (pos + offBytes > u8.length) throw new Error("スプライトオフセット表がありません");
    const offsets = [];
    for (let i = 0; i <= imageCount; i++) offsets.push(i32(u8, pos + i * 4));
    pos += offBytes;
    const spriteBase = pos;
    if (offsets[imageCount] < 0 || spriteBase + offsets[imageCount] > u8.length) throw new Error("スプライトデータが範囲外です");

    const sprites = [];
    let repIndex = 0, bestArea = -1;
    for (let i = 0; i < imageCount; i++) {
      const off = offsets[i];
      if (off < 0 || spriteBase + off + 8 > u8.length) throw new Error("スプライト " + i + " のヘッダが不正です");
      const p = spriteBase + off;
      const width = i16(u8, p), height = i16(u8, p + 2), offsetX = i16(u8, p + 4), offsetY = i16(u8, p + 6);
      const empty = width === 0 && height === 0;
      if (!empty && (!(width > 0) || !(height > 0) || width > 16384 || height > 16384)) throw new Error("スプライト " + i + " のサイズが不正です");
      const nextOff = i + 1 < imageCount ? offsets[i + 1] : offsets[imageCount];
      const end = spriteBase + Math.max(off, nextOff);
      sprites.push({ width, height, offsetX, offsetY, dataStart: p + 8, dataEnd: end, empty });
      const area = width * height;
      if (area > bestArea) { bestArea = area; repIndex = i; }
    }

    // Shadow / outline sections (same layout as Engine cSPRITE::Load)
    pos = spriteBase + offsets[imageCount];
    if (hasShadow) {
      const need = (imageCount + 1) * 4;
      if (pos + need <= u8.length) {
        const last = i32(u8, pos + imageCount * 4);
        pos += need + Math.max(0, last);
      }
    }
    if (hasOutline) {
      const need = (imageCount + 1) * 4;
      if (pos + need <= u8.length) {
        const last = i32(u8, pos + imageCount * 4);
        pos += need + Math.max(0, last);
      }
    } else if (pos + imageCount * 4 + 4 <= u8.length) {
      const size = u32(u8, pos + imageCount * 4);
      pos += imageCount * 4 + 4 + size;
    }

    let putMethod = 0;
    if (pos + 4 <= u8.length) { putMethod = i32(u8, pos); pos += 4; }
    const animations = [];
    for (let a = 0; a < anmCount; a++) {
      if (pos + 2 > u8.length) break;
      const frames = u16(u8, pos); pos += 2;
      if (!frames) { animations.push({ frames: 0, alpha: 0, positions: [], spriteIndices: [] }); continue; }
      if (pos + 1 + frames * 6 > u8.length) break;
      const aAlpha = u8[pos++];
      const positions = [];
      for (let f = 0; f < frames; f++) { positions.push({ x: i16(u8, pos), y: i16(u8, pos + 2) }); pos += 4; }
      const spriteIndices = [];
      for (let f = 0; f < frames; f++) { spriteIndices.push(u16(u8, pos)); pos += 2; }
      animations.push({ frames, alpha: aAlpha, positions, spriteIndices });
    }
    const fpsRaw = u8.length >= 4 ? i32(u8, u8.length - 4) : 8;
    const fps = (fpsRaw <= 2 || fpsRaw >= 32) ? 8 : fpsRaw;
    const attr = u8.length >= 8 ? i32(u8, u8.length - 8) : 0;
    return {
      kind: isRbd ? "RBD" : "ROD", bpp, imageCount, anmCount, alpha: byAlpha, byAlpha, putEffect, anmType, crashType,
      hasOutline, hasShadow, half, putMethod, attr, fps, animations, sprites, repIndex, palette, u8
    };
  }

  function decodeSpriteCanvas(model, index) {
    const sp = model.sprites[index];
    if (!sp) throw new Error("スプライト番号が範囲外です");
    if (sp.empty) {
      const cv = document.createElement("canvas"); cv.width = 1; cv.height = 1;
      cv._empty = true; cv._opaque = 0; return cv;
    }
    const w = sp.width, h = sp.height, u8 = model.u8, pal = model.palette;
    const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
    const ctx = cv.getContext("2d");
    const img = ctx.createImageData(w, h);
    const d = img.data;
    let bp = sp.dataStart;
    const end = Math.min(sp.dataEnd, u8.length);
    // dPUT_HALF_BLENDING: engine blends sprite and screen 50/50.
    const halfBlend = model.putEffect === 8;
    const pixelAlpha = halfBlend ? 128 : 255;
    let opaque = 0;
    for (let y = 0; y < h; y++) {
      if (bp >= end) break;
      const count = u8[bp++];
      let x = 0;
      for (let i = 0; i < count; i++) {
        if (bp + 1 >= end) { bp = end; break; }
        const skip = u8[bp++], size = u8[bp++];
        x += skip;
        let n = size;
        if (bp + n > end) n = Math.max(0, end - bp);
        for (let j = 0; j < n; j++) {
          const ci = u8[bp++];
          if (x >= w) { x++; continue; }
          if (x >= 0) {
            const o = (y * w + x) * 4, c = ci * 3;
            d[o] = pal[c]; d[o + 1] = pal[c + 1]; d[o + 2] = pal[c + 2]; d[o + 3] = pixelAlpha; opaque++;
          }
          x++;
        }
        if (bp >= end) break;
      }
    }
    ctx.putImageData(img, 0, 0);
    cv._opaque = opaque;
    return cv;
  }

  return {
    MPR_MAGIC, parseMprHeaderBytes, readMprHeader, decodeMprTileBytes, decodeMprTileRef,
    parseObject, decodeSpriteCanvas
  };
})();
