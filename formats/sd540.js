/*
  RS_Viewer — SD (.sd スプライトバンク: 8bpp パレット / 16bpp RGB555 + alpha 層 / 影 / 輪郭) パーサ
    ヘッダ 64B: Size / Reg[40] ("하늘 스프라이트 데이터" + optional " 2") /
      maxW,H,shadowW,H (0x2C..) / buffer[2] (0x34; bit0 = 16bpp alpha 層) /
      BPP (0x36; 16 か 1 を 16bpp 扱い) / ImageCount (0x38) / Alpha (0x3A) /
      bOutline (0x3B) / bShadow (0x3C)
    構成: [palette 512B (8bpp)] → body offsets+RLE → [alpha offsets+alpha データ]
          → [shadow offsets+mask] → [outline offsets+mask | absent block]
    描画は base540 の RLE / blend / mask をそのまま使う。
    1 sprite = 1 pseudo ANM (frameCount=1)。
*/
window.RS = window.RS || {};
RS.Formats = RS.Formats || {};
RS.Formats.Sd540 = (() => {
  "use strict";

  function parse(entry, buffer) {
    buffer = RS.Bin.asArrayBuffer(buffer);
    const len = buffer.byteLength;
    const v = new DataView(buffer), u8 = new Uint8Array(buffer);
    if (len < 64) throw new Error("SD ヘッダが短すぎます");
    const sizeField = v.getUint32(0, true);
    if (sizeField !== len) throw new Error("SD Size(" + sizeField + ") とファイル長(" + len + ") が一致しません");
    if (!RS.Sniff.isOldSdHeader(buffer)) throw new Error("SD ヘッダ (Reg) が一致しません");

    const rawBpp = u8[0x36];
    const is16 = rawBpp === 16 || rawBpp === 1; // BPP 1 は 16bpp 扱い
    const bpp = is16 ? 16 : 8;
    const unit = is16 ? 2 : 1;
    const imageCount = v.getUint16(0x38, true);
    if (imageCount < 1) throw new Error("SD ImageCount が不正です (" + imageCount + ")");
    const buffer0 = u8[0x34];
    const alphaFlag = !!(buffer0 & 1);
    const bOutline = !!u8[0x3B];
    const bShadow = !!u8[0x3C];
    const usesAlphaLayer = alphaFlag && is16;

    let p = 0x40;
    let palette = [];
    if (!is16) {
      if (p + 512 > len) throw new Error("SD パレット EOF");
      palette = new Array(256);
      for (let i = 0; i < 256; i++) palette[i] = v.getUint16(p + i * 2, true);
      p += 512;
    }

    function readOffsets(label) {
      const count = imageCount + 1;
      if (p + count * 4 > len) throw new Error("SD " + label + " オフセット表 EOF");
      const t = new Array(count);
      let prev = -1;
      for (let i = 0; i < count; i++) {
        const val = v.getUint32(p + i * 4, true);
        if (val > 0x7FFFFFFF) throw new Error("SD " + label + " オフセットが負です");
        if (i > 0 && val < prev) throw new Error("SD " + label + " オフセット表が単調ではありません");
        t[i] = val; prev = val;
      }
      p += count * 4;
      return t;
    }

    const bodyOffsets = readOffsets("body");
    const bodyBase = p;
    const bodySize = bodyOffsets[imageCount] * unit;
    if (p + bodySize > len) throw new Error("SD body データ EOF");
    p += bodySize;

    // alpha 層: size が実データに収まるときだけ採用 (クライアントと同じ巻き戻し)
    let alphaOffsets = [], alphaBase = 0, hasAlpha = false;
    if (alphaFlag) {
      const back = p;
      if (p + (imageCount + 1) * 4 > len) throw new Error("SD alpha オフセット表 EOF");
      const cand = [];
      let prev = -1, mono = true;
      for (let i = 0; i <= imageCount; i++) {
        const val = v.getUint32(p + i * 4, true);
        if (i > 0 && val < prev) mono = false;
        cand.push(val); prev = val;
      }
      const pAfterTable = p + (imageCount + 1) * 4;
      if (mono) {
        const iSize = cand[imageCount] * unit;
        const iMax = len - back;
        if (iSize > 0 && iSize <= iMax && pAfterTable + iSize <= len) {
          alphaOffsets = cand; alphaBase = pAfterTable; hasAlpha = true;
          p = pAfterTable + iSize;
        }
      }
      if (!hasAlpha) p = back;
    }

    let shadowOffsets = [], shadowBase = 0;
    if (bShadow) {
      shadowOffsets = readOffsets("shadow");
      shadowBase = p;
      const ssize = shadowOffsets[imageCount];
      if (p + ssize > len) throw new Error("SD shadow データ EOF");
      p += ssize;
    }

    let layerOffsets = [], layerBase = 0;
    let absentLayerTruncated = false;
    if (bOutline) {
      layerOffsets = readOffsets("outline/layer");
      layerBase = p;
      const lsize = layerOffsets[imageCount];
      if (p + lsize > len) throw new Error("SD layer データ EOF");
      p += lsize;
    } else {
      if (p + imageCount * 4 + 4 > len) throw new Error("SD absent layer block EOF");
      const lsize = v.getUint32(p + imageCount * 4, true);
      const afterHeader = p + imageCount * 4 + 4;
      if (afterHeader + lsize <= len) p = afterHeader + lsize;
      else { p = afterHeader; absentLayerTruncated = true; }
    }

    // 1 sprite = 1 pseudo ANM
    const animations = [];
    const animationNames = [];
    for (let i = 0; i < imageCount; i++) {
      const a = RS.Renderer.makeAnim(i);
      a.frameCount = 1; a.directCount = 1; a.putMethod = 7; a.fps = 10;
      a.linkAnm = 0xFFFF; a.sprite = [i]; a.backFrame = [0]; a.isEvent = [0];
      animations.push(a);
      const st = bodyBase + bodyOffsets[i] * unit;
      if (st + 4 <= len) {
        const w = v.getUint16(st, true), h = v.getUint16(st + 2, true);
        animationNames.push("SPR " + w + "x" + h);
      } else animationNames.push("SPR " + i);
    }

    const sections = ["body"];
    if (hasAlpha) sections.push(usesAlphaLayer ? "alpha(16bpp → blend)" : "alpha(8bpp: not drawn)");
    if (bShadow) sections.push("shadow");
    if (bOutline) sections.push("outline/layer");
    else sections.push(absentLayerTruncated ? "outline(absent: data omitted)" : "outline(absent: not loaded by client)");

    const sadName = RS.Bin.baseName(entry && entry.name).replace(/\.sd$/i, "");
    const detail = bpp + "bpp / " + imageCount + " sprites" +
      (usesAlphaLayer ? " / alpha" : "") + (bShadow ? " / shadow" : "") + (bOutline ? " / outline" : "") +
      (rawBpp === 1 ? " / BPP=1→16扱い" : "");
    const info = {
      bpp, rawBpp, rawBppNote: rawBpp === 1 ? "BPP=1 は 16bpp 扱い" : (rawBpp !== bpp ? "raw " + rawBpp : ""),
      imageDataOffset: bodyBase, refitX: 0, refitY: 0,
      crashType: 0, crashSize: 0, playerJob: 0,
      defaultAttack: 0xFFFF, defaultMagic: 0xFFFF, occasionallyRest: 0,
      maxSpriteWidth: v.getUint16(0x2C, true), maxSpriteHeight: v.getUint16(0x2E, true),
      maxShadowWidth: v.getUint16(0x30, true), maxShadowHeight: v.getUint16(0x32, true),
      anmCount: imageCount, imageCount,
      anmType: 0, kind: 0, flipType: 0, moveOval: 0,
      flags: (bOutline ? 1 : 0) | (bShadow ? 2 : 0),
      byAlpha: u8[0x3A], bHalf: 0, buffer0, buffer1: u8[0x35],
      hasLayer: bOutline, hasShadow: bShadow, hasBlend: usesAlphaLayer, hasAlphaLayer: hasAlpha,
      sections, layout: "SD"
    };

    return {
      id: (entry && entry.id) || null,
      name: (entry && entry.name) || "",
      size: (entry && entry.size) || len,
      path: (entry && entry.path) || "",
      format: {
        kind: "SD", label: "SD スプライトバンク（8bpp / 16bpp）",
        source: "色々なデータ環境の .sd スプライトバンク（Interface / Misc / event 等）",
        detail,
        extensionNote: "",
        version: null, rawVersion: null, encVersion: null,
        sections, layout: "SD"
      },
      header: { magic: 0, imageDataOffset: bodyBase, tailOffset: p, seedBase: 0, versionFlags: 0, rawVersion: 0, seedModifier: 0, anmInfoSize: 0, version: 0 },
      info, animations, palette,
      colorOffsets: bodyOffsets, colorBase: bodyBase,
      blendOffsets: usesAlphaLayer ? alphaOffsets : [], blendBase: usesAlphaLayer ? alphaBase : 0,
      shadowOffsets, shadowBase, layerOffsets, layerBase,
      alphaOffsets, alphaBase,
      imageMode: "rle",
      sadName, animationNames,
      buffer: new Uint8Array(buffer), u8: new Uint8Array(buffer), view: v,
      decodeState: { type: "PLAIN" }
    };
  }

  return { parse };
})();
