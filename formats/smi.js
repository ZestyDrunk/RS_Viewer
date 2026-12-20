/*
  RS_Viewer — SMI (.smi 画像バンク) パーサ
    60B ヘッダ (CP949 "이미지 데이터" 等) + i32 BPP + i32 ImageCount + i32 offsets[count+1]
      - 16bpp: offsets は WORD 単位。各画像 = WORD w,h + w*h の RGB555 生画素 (+ 末尾 32B 元ファイル名)
      - 8bpp : offsets は BYTE 単位。各画像 = WORD w,h + w*h のパレット index。全画像の後ろに 512B パレット (RGB565)
      - BPP が 8/16 以外なら 16 扱い (cSMI::load と同じ)
    1 画像 = 1 pseudo ANM。画像中央を anchor として描画する。
    末尾 32B の元ファイル名 (例: icon_A.bmp0000) は描画では未使用だが、検索・情報表示用に拾う。
*/
window.RS = window.RS || {};
RS.Formats = RS.Formats || {};
RS.Formats.Smi = (() => {
  "use strict";

  function parse(entry, buffer) {
    buffer = RS.Bin.asArrayBuffer(buffer);
    const len = buffer.byteLength;
    const v = new DataView(buffer), u8 = new Uint8Array(buffer);
    if (len < 68 || !RS.Sniff.isSmiHeader(buffer)) throw new Error("SMI ヘッダが一致しません");
    const rawBpp = v.getInt32(60, true);
    const bpp = rawBpp === 8 ? 8 : 16; // cSMI::load: 8/16 以外は 16 扱い
    const bppFallback = rawBpp !== 8 && rawBpp !== 16;
    const count = v.getInt32(64, true);
    if (count < 1 || count > 200000) throw new Error("SMI ImageCount が不正です (" + count + ")");
    const tableEnd = 68 + (count + 1) * 4;
    if (tableEnd > len) throw new Error("SMI オフセット表 EOF");
    const offsets = new Array(count + 1);
    let prev = -1;
    for (let i = 0; i <= count; i++) {
      const val = v.getInt32(68 + i * 4, true);
      if (val < 0 || (i === 0 && val !== 0) || (i > 0 && val < prev)) throw new Error("SMI オフセット表が不正です (index " + i + ")");
      offsets[i] = val; prev = val;
    }
    const unit = bpp === 16 ? 2 : 1;
    const dataBase = tableEnd;
    const dataSize = offsets[count] * unit;
    if (dataBase + dataSize > len) throw new Error("SMI 画像データ EOF");

    let palette = [];
    if (bpp === 8) {
      const palStart = dataBase + dataSize;
      if (palStart + 512 > len) throw new Error("SMI 8bpp パレット EOF");
      palette = new Array(256);
      for (let i = 0; i < 256; i++) {
        const c = v.getUint16(palStart + i * 2, true);
        // cSMI::load: RGB565 → RGB555
        palette[i] = (((c & 0xF800) >> 1) | ((c & 0x07C0) >> 1) | (c & 0x1F)) & 0x7FFF;
      }
    }

    const animations = [], animationNames = [];
    for (let i = 0; i < count; i++) {
      const st = dataBase + offsets[i] * unit;
      const blockEnd = dataBase + offsets[i + 1] * unit;
      if (st + 4 > len) throw new Error("SMI #" + i + ": 画像ヘッダ EOF");
      const w = v.getUint16(st, true), h = v.getUint16(st + 2, true);
      const need = 4 + w * h * unit;
      if (st + need > len) throw new Error("SMI #" + i + ": 画素データ EOF (" + w + "x" + h + ")");
      if (blockEnd > len) throw new Error("SMI #" + i + ": ブロック終端が範囲外です");
      const a = RS.Renderer.makeAnim(i);
      a.frameCount = 1; a.directCount = 1; a.putMethod = 7; a.fps = 10;
      a.linkAnm = 0xFFFF; a.sprite = [i]; a.backFrame = [0]; a.isEvent = [0];
      // 画素データ直後の 32B 元ファイル名 (任意)
      if (st + need + 4 <= blockEnd) {
        const nameLen = Math.min(32, blockEnd - (st + need));
        a.sourceName = RS.Bin.fixedString(u8, st + need, nameLen);
      }
      animations.push(a);
      animationNames.push("SPR " + w + "x" + h);
    }

    const sadName = RS.Bin.baseName(entry && entry.name).replace(/\.smi$/i, "");
    const sections = bpp === 16 ? ["images(16bpp RGB555 raw)"] : ["images(8bpp indexed raw)", "palette(RGB565→RGB555)"];
    const detail = bpp + "bpp / " + count + " images" +
      (bppFallback ? " (header bpp 0x" + (rawBpp >>> 0).toString(16).toUpperCase() + " → 16扱い)" : "");
    const info = {
      bpp, rawBpp: bppFallback ? bpp : rawBpp, rawBppNote: bppFallback ? "header bpp 0x" + (rawBpp >>> 0).toString(16).toUpperCase() + " → 16扱い" : "",
      imageDataOffset: dataBase, refitX: 0, refitY: 0,
      crashType: 0, crashSize: 0, playerJob: 0,
      defaultAttack: 0xFFFF, defaultMagic: 0xFFFF, occasionallyRest: 0,
      maxSpriteWidth: 0, maxSpriteHeight: 0, maxShadowWidth: 0, maxShadowHeight: 0,
      anmCount: count, imageCount: count,
      anmType: 0, kind: 0, flipType: 0, moveOval: 0, flags: 0, byAlpha: 0, bHalf: 0,
      hasLayer: false, hasShadow: false, hasBlend: false, hasAlphaLayer: false,
      sections, layout: "SMI"
    };

    return {
      id: (entry && entry.id) || null,
      name: (entry && entry.name) || "",
      size: (entry && entry.size) || len,
      path: (entry && entry.path) || "",
      format: {
        kind: "SMI", label: "SMI (画像バンク)",
        source: "色々なデータ環境の .smi 画像バンク（Misc / Interface / event のアイコン・画像）",
        detail, extensionNote: "",
        version: null, rawVersion: null, encVersion: null,
        sections, layout: "SMI"
      },
      header: { magic: 0, imageDataOffset: dataBase, tailOffset: dataBase + dataSize, seedBase: 0, versionFlags: 0, rawVersion: 0, seedModifier: 0, anmInfoSize: 0, version: 0 },
      info, animations, palette,
      colorOffsets: offsets, colorBase: dataBase,
      blendOffsets: [], blendBase: 0, shadowOffsets: [], shadowBase: 0, layerOffsets: [], layerBase: 0,
      imageMode: "raw",
      sadName, animationNames,
      buffer: new Uint8Array(buffer), u8: new Uint8Array(buffer), view: v,
      decodeState: { type: "PLAIN" }
    };
  }

  return { parse };
})();
