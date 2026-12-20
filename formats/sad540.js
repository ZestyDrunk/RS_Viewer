/*
  RS_Viewer — 旧540 SAD パーサ (平文 540 / ENC_V1 復号後の 540 もここへ合流)
    ヘッダ 64B:
      0x00 u32 Size (= ファイル長) / 0x04 Reg[40] (CP949 "하늘 스프라이트 애니메이션 데이터")
      0x2C maxSpriteW/H, 0x30 maxShadowW/H, 0x34 buffer[0]=alpha bit, 0x36 AnmCount(u8),
      0x37 byAlpha, 0x38 ImageCount(u16), 0x3A AnmType, 0x3B CrashType,
      0x3C bOutline, 0x3D bShadow, 0x3E bHalf, 0x3F BPP(8/16, 1 は 16 扱い)
    構成: [palette 512B (8bpp)] → body offsets+RLE → [alpha offsets+RLE] → [shadow offsets+mask]
          → [outline offsets+mask | absent block] → 60B アニメヘッダ → ANM レコード × AnmCount
          → 末尾エディタ用メタデータ (40B セット名 + フラグ3 + i32×2 + 60B × AnmCount)
    bOutline=0 の absent block が実データより大きい _cap_test.sad 系は size 欄直後から読む救済あり。
*/
window.RS = window.RS || {};
RS.Formats = RS.Formats || {};
RS.Formats.Sad540 = (() => {
  "use strict";

  // 末尾メタデータからセット名・ANM 名を読む (ゲーム本体は読まない領域)。
  function readTailMetadata(u8, v, tailOff, anmCount, len) {
    const out = { sadName: "", names: new Array(anmCount).fill(""), accepted: false };
    if (tailOff + 51 > len) return out;
    const setName = RS.Bin.fixedString(u8, tailOff, 40);
    const tailCount = v.getInt32(tailOff + 47, true);
    if (tailCount !== anmCount) return out;
    const names = [];
    let q = tailOff + 51;
    for (let i = 0; i < anmCount; i++) {
      if (q + 60 > len) return out;
      names.push(RS.Bin.fixedString(u8, q, 40));
      q += 60;
    }
    if (!names.some(n => n.length > 0)) return out;
    out.sadName = setName; out.names = names; out.accepted = true;
    return out;
  }

  function parse(entry, plainArrayBuffer, opts) {
    const o = opts || {};
    const buffer = RS.Bin.asArrayBuffer(plainArrayBuffer);
    const len = buffer.byteLength;
    const v = new DataView(buffer), u8 = new Uint8Array(buffer);
    if (len < 64) throw new Error("旧540 ヘッダが短すぎます");
    const sizeField = v.getUint32(0, true);
    if (sizeField !== len) throw new Error("旧540 Size(" + sizeField + ") とファイル長(" + len + ") が一致しません");
    if (!RS.Sniff.isOld540Header(buffer)) throw new Error("旧540 ヘッダ (Reg) が一致しません");

    const rawBpp = u8[0x3F];
    const is16 = rawBpp === 16 || rawBpp === 1; // 16 / 1 は 16bpp 扱い
    const bpp = is16 ? 16 : 8;
    const unit = is16 ? 2 : 1;
    const anmCount = u8[0x36];
    const imageCount = v.getUint16(0x38, true);
    if (imageCount < 1) throw new Error("旧540 ImageCount が不正です (" + imageCount + ")");

    let p = 0x40;
    let palette = [];
    if (!is16) {
      if (p + 512 > len) throw new Error("旧540 パレット EOF");
      palette = new Array(256);
      for (let i = 0; i < 256; i++) palette[i] = v.getUint16(p + i * 2, true);
      p += 512;
    }

    function readOffsets(label) {
      const count = imageCount + 1;
      if (p + count * 4 > len) throw new Error("旧540 " + label + " オフセット表 EOF");
      const t = new Array(count);
      let prev = -1;
      for (let i = 0; i < count; i++) {
        const val = v.getUint32(p + i * 4, true);
        if (val > 0x7FFFFFFF) throw new Error("旧540 " + label + " オフセットが負です");
        if (i > 0 && val < prev) throw new Error("旧540 " + label + " オフセット表が単調ではありません");
        t[i] = val; prev = val;
      }
      p += count * 4;
      return t;
    }

    const bodyOffsets = readOffsets("body");
    const bodyBase = p;
    const bodySize = bodyOffsets[imageCount] * unit;
    if (p + bodySize > len) throw new Error("旧540 body データ EOF");
    p += bodySize;

    // alpha 層 (buffer[0]&1): size が実データに収まる時だけ採用 (クライアントと同じ巻き戻し)
    let alphaOffsets = [], alphaBase = 0, hasAlpha = false;
    if (u8[0x34] & 1) {
      const back = p;
      if (p + (imageCount + 1) * 4 > len) throw new Error("旧540 alpha オフセット表 EOF");
      const cand = [];
      let prev = -1;
      for (let i = 0; i <= imageCount; i++) {
        const val = v.getUint32(p + i * 4, true);
        if (i > 0 && val < prev) break;
        cand.push(val); prev = val;
      }
      const pAfterTable = p + (imageCount + 1) * 4;
      if (cand.length === imageCount + 1) {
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
    const bShadow = !!u8[0x3D];
    if (bShadow) {
      shadowOffsets = readOffsets("shadow");
      shadowBase = p;
      const ssize = shadowOffsets[imageCount];
      if (p + ssize > len) throw new Error("旧540 shadow データ EOF");
      p += ssize;
    }

    let layerOffsets = [], layerBase = 0;
    let absentLayerTruncated = false;
    const bOutline = !!u8[0x3C];
    if (bOutline) {
      layerOffsets = readOffsets("outline/layer");
      layerBase = p;
      const lsize = layerOffsets[imageCount];
      if (p + lsize > len) throw new Error("旧540 layer データ EOF");
      p += lsize;
    } else {
      // absent layer block: ImageCount*4 + u32 size + size bytes
      if (p + imageCount * 4 + 4 > len) throw new Error("旧540 absent layer block EOF");
      const lsize = v.getUint32(p + imageCount * 4, true);
      const afterHeader = p + imageCount * 4 + 4;
      if (afterHeader + lsize <= len) p = afterHeader + lsize;
      else { p = afterHeader; absentLayerTruncated = true; } // _cap_test.sad 救済
    }

    if (p + 60 > len) throw new Error("旧540 60バイトアニメーションヘッダ EOF");
    const common = p;
    const moveOval = v.getInt32(common, true);
    const kind = v.getInt32(common + 36, true);
    const refitX = v.getInt32(common + 40, true);
    const refitY = v.getInt32(common + 44, true);
    const crashSize = v.getInt32(common + 48, true);
    const defaultAttack = v.getInt32(common + 52, true);
    const defaultMagic = v.getUint16(common + 56, true);
    const occasionallyRest = v.getUint16(common + 58, true);
    p += 60;

    const animations = [];
    let parseWarning = "";
    function emptyAnim(ai) { const e = RS.Renderer.makeAnim(ai); e.frameCount = 0; return e; }
    for (let ai = 0; ai < anmCount; ai++) {
      // 破損した ANM レコードに当たったら、それ以降を空 ANM として扱い末尾まで読み飛ばす
      if (parseWarning) { animations.push(emptyAnim(ai)); continue; }
      if (p + 4 > len) { parseWarning = "ANM #" + ai + " の FrameCount が範囲外です"; animations.push(emptyAnim(ai)); continue; }
      const frameCount = v.getInt32(p, true); p += 4;
      if (frameCount === 0) { animations.push(emptyAnim(ai)); continue; }
      if (frameCount < 0 || frameCount > 20000) {
        parseWarning = "ANM #" + ai + " の FrameCount が不正です (" + frameCount + ")";
        animations.push(emptyAnim(ai)); continue;
      }
      const a = RS.Renderer.makeAnim(ai);
      if (p + 32 > len) { parseWarning = "ANM #" + ai + " のヘッダが範囲外です"; animations.push(emptyAnim(ai)); continue; }
      const h = p;
      a.frameCount = frameCount;
      a.anmType = v.getInt32(h, true);
      a.directCount = v.getInt32(h + 4, true);
      a.putMethod = v.getInt32(h + 8, true); a.putMethodOffset = h + 8;
      a.fps = v.getInt32(h + 12, true);
      a.pps = v.getInt32(h + 16, true);
      a.hasReleasePos = v.getInt32(h + 20, true);
      a.hasRefitPos = v.getInt32(h + 24, true);
      a.linkAnm = v.getInt32(h + 28, true); a.linkOffset = h + 28;
      p += 32;
      if (a.directCount < 1 || a.directCount > 64) {
        parseWarning = "ANM #" + ai + " の DirectCount が不正です (" + a.directCount + ")";
        animations.push(emptyAnim(ai)); continue;
      }
      const directCount = a.directCount;
      const sn = directCount * frameCount;
      const need = frameCount + sn * 2 + sn + (a.hasReleasePos ? directCount * 4 : 0) + (a.hasRefitPos ? sn * 4 : 0);
      if (p + need > len) { parseWarning = "ANM #" + ai + " のフレームデータが範囲外です"; animations.push(emptyAnim(ai)); continue; }
      a.isEvent = Array.from(u8.subarray(p, p + frameCount)); p += frameCount;
      a.sprite = new Array(sn);
      for (let j = 0; j < sn; j++) a.sprite[j] = v.getUint16(p + j * 2, true);
      p += sn * 2;
      a.backFrame = Array.from(u8.subarray(p, p + sn)); p += sn;
      if (a.hasReleasePos) {
        for (let d = 0; d < directCount; d++) {
          a.releasePosOffsets.push(p);
          a.releasePos.push([v.getInt16(p, true), v.getInt16(p + 2, true)]);
          p += 4;
        }
      }
      if (a.hasRefitPos) {
        for (let j = 0; j < sn; j++) {
          a.refitPos.push([v.getInt16(p, true), v.getInt16(p + 2, true)]);
          p += 4;
        }
      }
      animations.push(a);
    }

    // 末尾メタデータ (ANM 名)。破損警告がある場合は位置がずれているため読まない
    const tail = parseWarning ? { sadName: "", names: new Array(anmCount).fill(""), accepted: false } : readTailMetadata(u8, v, p, anmCount, len);
    const animationNames = tail.accepted ? tail.names : new Array(anmCount).fill("");
    const sadName = (tail.accepted && tail.sadName) ? tail.sadName : RS.Bin.baseName(entry && entry.name).replace(/\.sad\d?$/i, "");

    const kindTag = o.kind || "OLD540";
    const sections = ["body"];
    if (hasAlpha) sections.push("alpha(16bpp layer)");
    if (bShadow) sections.push("shadow");
    if (bOutline) sections.push("outline(layer)");
    else sections.push(absentLayerTruncated ? "outline(absent: data omitted)" : "outline(absent: not loaded by client)");

    const info = {
      bpp, rawBpp, rawBppNote: rawBpp === 1 ? "BPP=1 は 16bpp 扱い" : (rawBpp !== bpp ? "raw " + rawBpp : ""),
      imageDataOffset: bodyBase,
      refitX, refitY, crashType: u8[0x3B], crashSize, playerJob: 0,
      defaultAttack, defaultMagic, occasionallyRest, defaultAttackU32: true,
      maxSpriteWidth: v.getUint16(0x2C, true), maxSpriteHeight: v.getUint16(0x2E, true),
      maxShadowWidth: v.getUint16(0x30, true), maxShadowHeight: v.getUint16(0x32, true),
      anmCount, imageCount,
      anmType: u8[0x3A], kind, flipType: u8[0x3E],
      moveOval, flags: (bOutline ? 1 : 0) | (bShadow ? 2 : 0),
      byAlpha: u8[0x37], bHalf: u8[0x3E],
      buffer0: u8[0x34], buffer1: u8[0x35],
      hasLayer: bOutline, hasShadow: bShadow, hasBlend: hasAlpha, hasAlphaLayer: hasAlpha,
      sections, layout: "旧540", parseWarning
    };
    if (parseWarning) info.sections = sections.concat(["parse-warning"]);

    const extNote = /\.sad[12]$/i.test((entry && entry.name) || "") ? "拡張子 ." + entry.name.split(".").pop().toLowerCase() + " (中身は形式判定による)" : "";
    const baseDetail = bpp + "bpp / " + anmCount + " ANM / " + imageCount + " img" + (u8[0x3E] ? " / bHalf" : "");
    return {
      id: (entry && entry.id) || null,
      name: (entry && entry.name) || "",
      size: (entry && entry.size) || len,
      path: (entry && entry.path) || "",
      format: {
        kind: kindTag,
        label: o.label || "旧540",
        source: o.source || "色々なデータ環境の旧540 SAD（無暗号）",
        detail: o.detail || baseDetail,
        extensionNote: extNote,
        version: null, rawVersion: o.encVersion != null ? o.encVersion : null,
        encVersion: o.encVersion != null ? o.encVersion : null,
        sections, layout: "旧540"
      },
      header: {
        magic: 0, imageDataOffset: bodyBase, tailOffset: p, seedBase: 0, versionFlags: 0,
        rawVersion: 0, seedModifier: 0, anmInfoSize: 0, version: 0
      },
      info, animations, palette,
      colorOffsets: bodyOffsets, colorBase: bodyBase,
      blendOffsets: hasAlpha ? alphaOffsets : [], blendBase: hasAlpha ? alphaBase : 0,
      shadowOffsets, shadowBase,
      layerOffsets, layerBase,
      alphaOffsets, alphaBase,
      imageMode: "rle",
      sadName, animationNames,
      buffer: new Uint8Array(buffer), u8: new Uint8Array(buffer), view: v,
      tailAccepted: tail.accepted,
      decodeState: { type: "PLAIN540" }
    };
  }

  return { parse, readTailMetadata };
})();
