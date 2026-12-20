/*
  RS_Viewer — !C4 SAD 共通モジュール
    - ヘッダ情報 (limit / end / version)
    - 復号鍵候補 (ヘッダ鍵 / CRC32 / ~CRC32) とフォールバック探索 (off, phase)
    - ヘッダ領域 [0, limit) の復号・ANM 読取・オフセット表特定・セクション分割
    - バージョン差分は RS.Formats.SadC4VersionHandlers (v65-v66 / v68-v69)
    - 新レイアウト (flag 0x100) は RS.Formats.SadC4NewLayout (v69-new)
    - 画素セクション [limit, end) はメタデータ解析では読まず、hydrate 時に復号する
      → 大きなファイルでもヘッダ領域 (実測最大 56KB) + 末尾メタデータだけの読み込みで済む
*/
window.RS = window.RS || {};
RS.Formats = RS.Formats || {};
RS.Formats.SadC4 = (() => {
  "use strict";
  const C4_MAGIC = 0x12344321;

  function getTables(tables) {
    const t308 = (tables && tables.t308) || (RS.C4Tables && RS.C4Tables.t308);
    const t326 = (tables && tables.t326) || (RS.C4Tables && RS.C4Tables.t326);
    if (!t308 || !t326 || t308.length < 308 || t326.length < 326) {
      throw new Error("!C4 復号テーブル (t308=308B / t326=326B) が見つかりません");
    }
    return { t308, t326 };
  }

  // ---- key derivation -----------------------------------------------------
  function seedOffsetFromMaterial(dv, keyMaterial) {
    const v4 = dv.getInt32(0x14, true);
    const seed = (Math.imul(((v4 + 3) | 0), 23) + (keyMaterial | 0)) | 0;
    return ((Math.abs(seed) % 317) * 17) >> 4;
  }

  function xorC4(out, absStart, length, off, phase, t308, t326) {
    let ph = phase | 0;
    for (let k = 0; k < length; k++) {
      const i = absStart + k;
      const keyByte = (t326[(ph + off + 0x71) % 326] + t308[(ph + 0x5F) % 308]) & 0xFF;
      out[i] ^= keyByte;
      ph++;
      if (ph >= 326) ph = 0;
    }
  }

  function probe(raw, off, phase, t308, t326) {
    let ph = phase | 0;
    let val = 0;
    for (let i = 0; i < 4; i++) {
      const b = raw[0x1C + i] ^ ((t326[(ph + off + 0x71) % 326] + t308[(ph + 0x5F) % 308]) & 0xFF);
      val |= b << (8 * i);
      ph++;
      if (ph >= 326) ph = 0;
    }
    return val === 8 || val === 16;
  }

  function headerInfo(raw) {
    if (raw.length < 0x20) throw new Error("!C4 ヘッダが短すぎます");
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const limit = dv.getUint32(0x04, true);
    const end = dv.getUint32(0x08, true);
    if (limit < 0x1D) throw new Error("!C4 limit が不正です (0x" + limit.toString(16) + ")");
    if (end < limit) throw new Error("!C4 データ終端が limit より前です");
    const rawVersion = dv.getUint16(0x10, true);
    return { dv, limit, end, rawVersion, version: rawVersion & 0x3FF };
  }

  function pickHandler(version) {
    const list = RS.Formats.SadC4VersionHandlers || [];
    for (const h of list) if (h.versions.indexOf(version) >= 0) return h;
    // 未分類バージョン: 0x68 以降は 40B ヘッダ、それ以前は 0x66 と同じ扱い
    const id = version >= 0x68 ? "v68-v69" : "v65-v66";
    return list.find(h => h.id === id) || list[0] || null;
  }

  // ---- key candidates -------------------------------------------------------
  function namedCandidates(raw, filename, t308, t326) {
    const { dv, limit, end, rawVersion, version } = headerInfo(raw);
    const handler = pickHandler(version);
    const sp = dv.getUint32(0x0C, true);
    const crc = RS.CRC32.filename(filename);
    const notCrc = (~crc) >>> 0;
    const defs = {
      hdr: { material: sp, desc: "ヘッダ鍵(0x0C/0x14)", tag: "hdr" },
      crc: { material: crc, desc: "CRC32(filename)", tag: "crc" },
      notcrc: { material: notCrc, desc: "~CRC32(filename)", tag: "notcrc" }
    };
    const order = handler ? handler.keyOrder(version) : ["hdr", "crc", "notcrc"];
    const out = [], seen = new Set();
    for (const tag of order) {
      const d = defs[tag];
      const off = seedOffsetFromMaterial(dv, d.material);
      if (seen.has(off)) continue;
      seen.add(off);
      if (!probe(raw, off, 0, t308, t326)) continue;
      out.push({
        off, phase: 0, keyTag: d.tag, keyDesc: d.desc,
        method: "!C4 " + d.desc + " (off=0x" + off.toString(16) + ")",
        rawVersion, version, limit, end
      });
    }
    return out;
  }

  function fallbackCandidates(raw, filename, t308, t326) {
    const { limit, end, rawVersion, version } = headerInfo(raw);
    const out = [];
    for (let off = 0; off <= 0x160; off++) {
      const phMax = off < 0x150 ? 0 : 0x145;
      for (let ph = 0; ph <= phMax; ph++) {
        if (!probe(raw, off, ph, t308, t326)) continue;
        out.push({
          off, phase: ph, keyTag: "fallback", keyDesc: "fallback key search",
          method: "!C4 fallback key (off=0x" + off.toString(16) + ", phase=0x" + ph.toString(16) + ")",
          rawVersion, version, limit, end
        });
        if (out.length >= 8) return out;
      }
    }
    return out;
  }

  // ---- layout ---------------------------------------------------------------
  function normalLayout() {
    return {
      id: "normal", isNew: false, label: "通常レイアウト",
      tableUnit(bpp, j) { return (bpp === 16 && j === 0) ? 2 : 1; },
      sectionRoles(k) {
        const r = ["body"];
        if (k === 1) return r; // body のみ (オフセット表 1 本) のファイル
        if (k === 2) r.push("outline");
        else if (k === 3) r.push("shadow", "outline");
        else if (k === 4) r.push("shadow", "outline", "layer");
        else throw new Error("!C4 オフセット表の本数が不正です (k=" + k + ")");
        return r;
      }
    };
  }
  function layoutFor(headerFlag) {
    const NL = RS.Formats.SadC4NewLayout;
    if (NL && NL.matches(headerFlag)) return NL;
    return normalLayout();
  }

  // ---- core parse (decrypted header region) ---------------------------------
  function parseDecrypted(dec, cand, handler, opts) {
    const limit = cand.limit, end = cand.end;
    const len = dec.byteLength;
    const v = new DataView(dec.buffer, dec.byteOffset, dec.byteLength);
    const u8 = dec;
    if (limit > len) throw new Error("!C4 limit が復号バッファ範囲外です");
    const rawVersion = v.getUint16(0x10, true);
    const version = rawVersion & 0x3FF;

    const anmOffsetField = v.getUint32(0x18, true);
    const anmStart = anmOffsetField + 0x1C;
    if (anmStart < 0x1C || anmStart > limit) throw new Error("!C4 ANM 開始位置が範囲外です");

    const io = 0x1C, is = anmOffsetField;
    const U16 = o => (o + 2 <= limit - io ? v.getUint16(io + o, true) : 0);
    const U32 = o => (o + 4 <= limit - io ? v.getUint32(io + o, true) : 0);
    const I32 = o => (o + 4 <= limit - io ? v.getInt32(io + o, true) : 0);

    const info = {
      bpp: 0, rawBpp: 0,
      imageDataOffset: U32(4), boundary1: U32(8), boundary2: U32(12),
      refitX: I32(0x10), refitY: I32(0x14),
      crashType: U16(0x18), crashSize: U16(0x1A), playerJob: U16(0x1C),
      defaultAttack: U16(0x1E), defaultMagic: U16(0x20), occasionallyRest: U16(0x22),
      defaultAttackU32: false,
      maxSpriteWidth: U16(0x44), maxSpriteHeight: U16(0x46),
      maxShadowWidth: U16(0x48), maxShadowHeight: U16(0x4A),
      anmCount: U16(0x4C), imageCount: U16(0x4E),
      anmType: U16(0x50), kind: U16(0x52), flipType: U16(0x54), moveOval: U16(0x56),
      flags: U16(0x58), paletteCycleStart: U16(0x5A), paletteCycleEnd: U16(0x5C),
      paletteCyclePeriod: U16(0x5E),
      extension60: is >= 0x64 ? U32(0x60) : null
    };
    const rawBpp = U32(0);
    if (rawBpp !== 8 && rawBpp !== 16) throw new Error("!C4 BPP が不正です (" + rawBpp + ")");
    info.rawBpp = rawBpp; info.bpp = rawBpp;
    const bpp = rawBpp;
    const anmCount = info.anmCount, imageCount = info.imageCount;
    if (anmCount < 1 || anmCount > 4096) throw new Error("!C4 AnmCount が不正です (" + anmCount + ")");
    if (imageCount < 1 || imageCount > 60000) throw new Error("!C4 ImageCount が不正です (" + imageCount + ")");

    if (!handler) throw new Error("!C4 version 0x" + version.toString(16) + " のハンドラがありません");
    const hs = handler.headerSize(version);
    const animations = [];
    let cur = anmStart;
    for (let ai = 0; ai < anmCount; ai++) {
      if (cur + 4 > limit) throw new Error("!C4 ANM #" + ai + ": FrameCount EOF");
      const frameCount = v.getInt32(cur, true); cur += 4;
      const a = RS.Renderer.makeAnim(ai);
      if (frameCount <= 0) { a.frameCount = 0; animations.push(a); continue; }
      if (frameCount > 20000) throw new Error("!C4 ANM #" + ai + ": FrameCount が不正です (" + frameCount + ")");
      if (cur + hs > limit) throw new Error("!C4 ANM #" + ai + ": ヘッダ EOF");
      const h = cur;
      a.frameCount = frameCount;
      handler.readAnim(v, h, a, version);
      cur += hs;
      if (a.directCount < 1 || a.directCount > 64) {
        // 不正なレコードは表示不可 (空 ANM) として扱う
        a.frameCount = 0;
        animations.push(a);
        continue;
      }
      const sn = a.directCount * frameCount;
      const need = frameCount + sn * 2 + sn +
        (a.hasReleasePos ? a.directCount * 4 : 0) + (a.hasRefitPos ? sn * 4 : 0);
      if (cur + need > limit) throw new Error("!C4 ANM #" + ai + ": フレームデータがヘッダ領域を超えます");
      a.isEvent = Array.from(u8.subarray(cur, cur + frameCount)); cur += frameCount;
      a.sprite = new Array(sn);
      for (let j = 0; j < sn; j++) a.sprite[j] = v.getUint16(cur + j * 2, true);
      cur += sn * 2;
      a.backFrame = Array.from(u8.subarray(cur, cur + sn)); cur += sn;
      if (a.hasReleasePos) {
        for (let d = 0; d < a.directCount; d++) {
          a.releasePosOffsets.push(cur);
          a.releasePos.push([v.getInt16(cur, true), v.getInt16(cur + 2, true)]);
          cur += 4;
        }
      }
      if (a.hasRefitPos) {
        for (let j = 0; j < sn; j++) {
          a.refitPos.push([v.getInt16(cur, true), v.getInt16(cur + 2, true)]);
          cur += 4;
        }
      }
      animations.push(a);
    }

    // u16@0x74: 下位ワードは MoveOval 名だが flag 0x100 = 新レイアウト
    const hdrFlag = limit >= 0x76 ? v.getUint16(0x74, true) : 0;
    const layout = layoutFor(hdrFlag);

    const stride = (imageCount + 1) * 4;
    function tableUnit(j) { return layout.tableUnit(bpp, j); }
    function readTablesAt(startPos, k) {
      if (startPos < 0x1C || startPos + k * stride > limit) return null;
      const tabs = [];
      for (let j = 0; j < k; j++) {
        const base = startPos + j * stride;
        const t = new Array(imageCount + 1);
        let prev = -1;
        for (let i = 0; i <= imageCount; i++) {
          const val = v.getInt32(base + i * 4, true);
          if (val < 0) return null;
          if (i === 0 && val !== 0) return null;
          if (i > 0 && val < prev) return null;
          t[i] = val; prev = val;
        }
        tabs.push(t);
      }
      let pos = limit;
      for (let j = 0; j < k; j++) pos += tabs[j][imageCount] * tableUnit(j);
      if (pos !== end) return null;
      return tabs;
    }

    let k = 0, tableStart = -1, tables = null;
    const mainStart = cur + (bpp === 8 ? 0x200 : 0);
    if (mainStart >= 0x7C && (limit - mainStart) % stride === 0) {
      const kk = (limit - mainStart) / stride;
      if (kk >= 1 && kk <= 4) {
        const tabs = readTablesAt(mainStart, kk);
        if (tabs) { k = kk; tableStart = mainStart; tables = tabs; }
      }
    }
    if (!tables) {
      for (let kk = 4; kk >= 1; kk--) {
        const pos = limit - kk * stride;
        if (pos <= 0x7C) continue;
        const tabs = readTablesAt(pos, kk);
        if (tabs) { k = kk; tableStart = pos; tables = tabs; break; }
      }
    }
    if (!tables) throw new Error("!C4 オフセット表を特定できません (k=1..4)");

    let palette = [];
    if (bpp === 8) {
      const palStart = tableStart - 0x200;
      if (palStart < 0x1C || palStart + 0x200 > limit) throw new Error("!C4 パレット位置が範囲外です");
      palette = new Array(256);
      for (let i = 0; i < 256; i++) palette[i] = v.getUint16(palStart + i * 2, true);
    }

    const roles = layout.sectionRoles(k);
    if (roles.length !== k) throw new Error("!C4 セクション構成が一致しません");
    const secBase = new Array(k), secSize = new Array(k);
    let pos = limit;
    for (let j = 0; j < k; j++) {
      const unit = tableUnit(j);
      const size = tables[j][imageCount] * unit;
      if (pos + size > end) throw new Error("!C4 セクション " + j + " がデータ終端を超えます");
      secBase[j] = pos; secSize[j] = size; pos += size;
    }
    if (pos !== end) throw new Error("!C4 セクション終端がヘッダ end と一致しません");

    const byRole = {};
    const pixelSections = [];
    roles.forEach((role, j) => {
      byRole[role] = { tab: tables[j], base: secBase[j], size: secSize[j], index: j };
      pixelSections.push({ role, base: secBase[j], unit: tableUnit(j), tab: tables[j] });
    });
    const bodySec = byRole.body, blendSec = byRole.blend || null;
    const shadowSec = byRole.shadow || null, outlineSec = byRole.outline || null, layerSec = byRole.layer || null;
    const maskSec = outlineSec || layerSec || null;

    info.hasLayer = !!(outlineSec || layerSec);
    info.hasShadow = !!shadowSec;
    info.hasBlend = !!blendSec;
    info.imageDataEncrypted = !!(rawVersion & 0x400);
    info.sections = roles.slice();
    info.layout = layout.label;

    const extNote = /\.sad[12]$/i.test(opts.name || "")
      ? "拡張子 " + String(opts.name).split(".").pop().toLowerCase() + " (中身は形式判定による)" : "";
    const verLabel = handler.label(version), verDesc = handler.describe(version);

    return {
      id: opts.id || null,
      name: opts.name || "",
      size: opts.fileSize != null ? opts.fileSize : limit,
      path: opts.path || "",
      format: {
        kind: "C4", label: "!C4",
        source: "色々なデータ環境の !C4 SAD",
        detail: verLabel + (layout.isNew ? " / " + layout.label : ""),
        extensionNote: extNote,
        version, rawVersion, newLayout: !!layout.isNew, layoutId: layout.id, layoutLabel: layout.label,
        versionLabel: verLabel, versionDesc: verDesc, handlerId: handler.id,
        imageDataEncrypted: !!(rawVersion & 0x400),
        keyTag: cand.keyTag, keyDesc: cand.keyDesc, keyOff: cand.off, keyPhase: cand.phase,
        sections: roles.slice()
      },
      header: {
        magic: C4_MAGIC, imageDataOffset: limit, tailOffset: end,
        seedBase: v.getUint32(0x0C, true), versionFlags: rawVersion, rawVersion,
        seedModifier: v.getUint32(0x14, true), anmInfoSize: anmOffsetField, version
      },
      info, animations, palette,
      colorOffsets: bodySec.tab, blendOffsets: blendSec ? blendSec.tab : [],
      shadowOffsets: shadowSec ? shadowSec.tab : [], layerOffsets: maskSec ? maskSec.tab : [],
      colorBase: bodySec.base, blendBase: blendSec ? blendSec.base : 0,
      shadowBase: shadowSec ? shadowSec.base : 0, layerBase: maskSec ? maskSec.base : 0,
      imageMode: "rle",
      sadName: "", animationNames: new Array(anmCount).fill(""),
      // lazy loading info
      buffer: null, u8: null, view: null,
      pixelSections,
      decodeState: {
        type: "C4", off: cand.off, phase: cand.phase, limit, end, rawVersion, version,
        keyTag: cand.keyTag, keyDesc: cand.keyDesc,
        tables: { t308: opts.t308, t326: opts.t326 }
      }
    };
  }

  function parseCore(raw, filename, tables, opts) {
    const o = opts || {};
    const { t308, t326 } = getTables(tables);
    const info = headerInfo(raw);
    const { dv, limit, end, rawVersion, version } = info;
    if (raw.length < limit) throw new Error("!C4 ヘッダ領域が短すぎます (limit=0x" + limit.toString(16) + ")");
    if (o.fileSize != null) {
      if (limit > o.fileSize) throw new Error("!C4 limit がファイル長を超えています (limit=0x" + limit.toString(16) + ", size=0x" + o.fileSize.toString(16) + ")");
      if (end > o.fileSize) throw new Error("!C4 データ終端がファイル長を超えています (end=0x" + end.toString(16) + ", size=0x" + o.fileSize.toString(16) + ")");
    } else if (!o.coreOnly && end > raw.length) {
      throw new Error("!C4 データ終端が範囲外です");
    }
    const handler = pickHandler(version);
    const parseOpts = Object.assign({}, o, { name: filename || o.name || "", t308, t326 });
    let lastErr = null;

    function tryCandidates(list) {
      for (const c of list) {
        const dec = new Uint8Array(raw.subarray(0, limit));
        xorC4(dec, 0x1C, limit - 0x1C, c.off, c.phase, t308, t326);
        try {
          return parseDecrypted(dec, c, handler, parseOpts);
        } catch (e) { lastErr = e; }
      }
      return null;
    }

    const named = namedCandidates(raw, filename, t308, t326);
    let model = tryCandidates(named);
    if (!model) {
      const fallback = fallbackCandidates(raw, filename, t308, t326);
      model = tryCandidates(fallback);
    }
    if (!model) {
      throw new Error("!C4 を解析できません" + (lastErr ? ": " + (lastErr.message || lastErr) : " (有効な鍵候補なし)"));
    }
    return model;
  }

  // 末尾メタデータ (u32@0x08 以降): 40B セット名 + 40B × AnmCount のアクション名 (CP949)
  function applyTail(model, tailU8) {
    const names = new Array(model.animations.length).fill("");
    let sadName = "";
    if (tailU8 && tailU8.length >= 40) {
      sadName = RS.Bin.fixedString(tailU8, 0, 40);
      let p = 40;
      for (let i = 0; i < names.length && p + 40 <= tailU8.length; i++, p += 40) {
        names[i] = RS.Bin.fixedString(tailU8, p, 40);
      }
    }
    model.sadName = sadName;
    model.animationNames = names;
    return model;
  }

  // File からヘッダ領域 + 末尾メタデータだけを読んでメタデータモデルを作る。
  async function loadFromRef(ref, name, tables, opts) {
    const o = opts || {};
    const size = ref.size;
    if (size < 0x20) throw new Error("!C4 ヘッダが短すぎます");
    const head = new Uint8Array(await ref.read(0, 0x20));
    if (head.length < 0x20) throw new Error("!C4 ヘッダが短すぎます");
    const hdv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const limit = hdv.getUint32(4, true), end = hdv.getUint32(8, true);
    if (limit < 0x1D || limit > size) throw new Error("!C4 limit が範囲外です (limit=0x" + limit.toString(16) + ", size=0x" + size.toString(16) + ")");
    if (end < limit || end > size) throw new Error("!C4 データ終端が範囲外です (end=0x" + end.toString(16) + ", limit=0x" + limit.toString(16) + ")");
    const core = new Uint8Array(await ref.read(0, limit));
    const model = parseCore(core, name, tables, { fileSize: size, id: o.id, path: o.path, fileSizePassed: true });
    model.id = o.id || model.id;
    model.path = o.path || "";
    // 末尾メタデータ (40B セット名 + 40B × ANM 数)
    const tailWant = 40 * (1 + model.animations.length);
    const tailEnd = Math.min(size, end + tailWant);
    if (tailEnd > end) {
      const tail = new Uint8Array(await ref.read(end, tailEnd));
      applyTail(model, tail);
    }
    return model;
  }

  // 画素セクションを含む生ファイルバッファから描画用バッファを作る (暗号化領域を復号)。
  function hydrate(model, rawBuffer) {
    const ds = model.decodeState;
    const { t308, t326 } = getTables(ds.tables);
    const out = new Uint8Array(rawBuffer.slice(0));
    const limit = ds.limit;
    if (out.length < limit) throw new Error("!C4 ファイルが途中で切れています");
    xorC4(out, 0x1C, limit - 0x1C, ds.off, ds.phase, t308, t326);
    if (model.format.imageDataEncrypted) {
      const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const spHeader = dv.getUint32(0x0C, true);
      const imageKeyOff = seedOffsetFromMaterial(dv, spHeader);
      for (const sec of model.pixelSections || []) {
        const unit = sec.unit;
        for (let i = 0; i < model.info.imageCount; i++) {
          const st = sec.base + sec.tab[i] * unit;
          const sz = (sec.tab[i + 1] - sec.tab[i]) * unit;
          if (sz > 0 && st + sz <= out.length) xorC4(out, st, sz, imageKeyOff, 0, t308, t326);
        }
      }
    }
    return out;
  }

  return {
    C4_MAGIC, getTables, seedOffsetFromMaterial, xorC4, probe, headerInfo,
    pickHandler, namedCandidates, fallbackCandidates, layoutFor, normalLayout,
    parseCore, applyTail, loadFromRef, hydrate
  };
})();
