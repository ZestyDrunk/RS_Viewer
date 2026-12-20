/* RS_Viewer shared: format sniffing (header based, no dependencies) */
window.RS = window.RS || {};
RS.Sniff = (() => {
  "use strict";
  const H = RS.Bin.hexToBytes;
  // CP949 "하늘 스프라이트 애니메이션 데이터" (+ optional " 2")
  const REG_SAD = H("c7cfb4c320bdbac7c1b6f3c0ccc6ae20bfa1b4cfb8dec0ccbcc720b5a5c0ccc5cd");
  // CP949 "하늘 스프라이트 데이터" (+ optional " 2")
  const REG_SD = H("c7cfb4c320bdbac7c1b6f3c0ccc6ae20b5a5c0ccc5cd");
  // CP949 "이미지 데이터" + NUL
  const SMI_HEAD = H("c0ccb9ccc1f620b5a5c0ccc5cd00");
  const ENC_MAGIC = "RS_SAD_ENC_V1";
  const RAWASST_MAGIC = "RAWASST";
  const MPR_MAGIC = "MPR File Version";
  // CP949 "붉은 보석 오브젝트 데이터" (+ optional " 2")
  const REG_ROD = H("bad3c0ba20bab8bcae20bfc0baeac1a7c6ae20b5a5c0ccc5cd");
  // CP949 "붉은 보석 건물 데이터" (+ optional " 2")
  const REG_RBD = H("bad3c0ba20bab8bcae20b0c7b9b020b5a5c0ccc5cd");

  const LABELS = {
    OLD540: "旧540 SAD",
    C4: "!C4 SAD",
    ENC_V1: "ENC_V1 (RS_SAD_ENC_V1)",
    SD: "SD スプライトバンク",
    SMI: "SMI 画像バンク",
    RAWASST: "RAWASST .asset",
    MAPSET_MPR: "MPR タイル",
    MAPSET_RSO: "RSO 固定オブジェクト",
    MAPSET_RFO: "RFO 自由オブジェクト",
    MAPSET_RBD: "RBD 建物",
    IMAGE: "画像",
    UNKNOWN: "不明"
  };

  function bytesEqual(u8, off, arr) {
    if (u8.length < off + arr.length) return false;
    for (let i = 0; i < arr.length; i++) if (u8[off + i] !== arr[i]) return false;
    return true;
  }

  function matchReg(u8, off, reg) {
    if (!bytesEqual(u8, off, reg)) return false;
    const c0 = u8[off + reg.length], c1 = u8[off + reg.length + 1], c2 = u8[off + reg.length + 2];
    return c0 === 0 || (c0 === 0x20 && c1 === 0x32 && c2 === 0);
  }

  function u32(u8, off) {
    return (u8[off] | (u8[off + 1] << 8) | (u8[off + 2] << 16) | (u8[off + 3] << 24)) >>> 0;
  }
  function u16(u8, off) { return u8[off] | (u8[off + 1] << 8); }

  // head: first >= 64 bytes of the file, size: total file size.
  function matchOld540Head(head, size) {
    if (!(size >= 64) || head.length < 64) return false;
    if (u32(head, 0) !== size) return false;
    return matchReg(head, 4, REG_SAD);
  }
  function matchOldSdHead(head, size) {
    if (!(size >= 64) || head.length < 64) return false;
    if (u32(head, 0) !== size) return false;
    return matchReg(head, 4, REG_SD);
  }
  function matchSmiHead(head, size) {
    if (!(size >= 68) || head.length < 13) return false;
    return bytesEqual(head, 0, SMI_HEAD);
  }
  function matchMagicAscii(head, off, ascii) {
    if (head.length < off + ascii.length) return false;
    for (let i = 0; i < ascii.length; i++) if (head[off + i] !== ascii.charCodeAt(i)) return false;
    return true;
  }

  // TGA has no magic number: validate header fields + data size against file size.
  function tgaInfo(head, size) {
    if (head.length < 18) return null;
    const idLen = head[0], cmType = head[1], imgType = head[2];
    if (cmType !== 0 && cmType !== 1) return null;
    if (!(imgType === 1 || imgType === 2 || imgType === 3 || imgType === 9 || imgType === 10 || imgType === 11)) return null;
    const cmLen = u16(head, 5), cmDepth = head[7];
    const w = u16(head, 12), h = u16(head, 14), depth = head[16], desc = head[17];
    if (!w || !h || w > 16384 || h > 16384) return null;
    if (!(depth === 8 || depth === 15 || depth === 16 || depth === 24 || depth === 32)) return null;
    const indexed = imgType === 1 || imgType === 9;
    if (indexed) {
      if (cmType !== 1 || cmLen < 1 || !(cmDepth === 15 || cmDepth === 16 || cmDepth === 24 || cmDepth === 32)) return null;
      if (depth !== 8) return null;
    } else if (imgType === 3 || imgType === 11) {
      if (depth !== 8 && depth !== 16) return null;
    } else if (depth !== 15 && depth !== 16 && depth !== 24 && depth !== 32) return null;
    const bpp = (depth + 7) >> 3;
    const cmBytes = cmType === 1 ? cmLen * ((cmDepth + 7) >> 3) : 0;
    const dataStart = 18 + idLen + cmBytes;
    if (dataStart >= size) return null;
    const pixels = w * h;
    const rle = imgType >= 9;
    if (!rle) {
      const need = dataStart + pixels * bpp;
      if (need > size) return null;
      // allow a TGA footer (26 bytes) or small padding, but reject obvious mismatches
      if (size - need > 4096) return null;
    }
    return { width: w, height: h, depth, imageType: imgType, rle, descriptor: desc, colormap: cmType === 1 };
  }

  function imageInfo(head, size) {
    if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47 &&
        head[4] === 0x0D && head[5] === 0x0A && head[6] === 0x1A && head[7] === 0x0A) return { format: "png", label: "PNG" };
    if (head.length >= 3 && head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF) return { format: "jpg", label: "JPEG" };
    if (head.length >= 6 && (matchMagicAscii(head, 0, "GIF87a") || matchMagicAscii(head, 0, "GIF89a"))) return { format: "gif", label: "GIF" };
    if (head.length >= 12 && matchMagicAscii(head, 0, "RIFF") && matchMagicAscii(head, 8, "WEBP")) return { format: "webp", label: "WebP" };
    if (head.length >= 26 && matchMagicAscii(head, 0, "BM")) return { format: "bmp", label: "BMP" };
    const t = tgaInfo(head, size);
    if (t) return { format: "tga", label: "TGA", tga: t };
    return null;
  }

  // Classify from head bytes (first ~64 bytes) + total size.
  function detectHead(head, size, name) {
    const out = { kind: "UNKNOWN", label: LABELS.UNKNOWN, headHex: RS.Bin.hex(head, 16), name: name || "" };
    if (matchMagicAscii(head, 0, ENC_MAGIC)) {
      out.kind = "ENC_V1"; out.label = LABELS.ENC_V1;
      out.encVersion = head.length > 13 ? head[13] : 0;
      return out;
    }
    if (head.length >= 4 && u32(head, 0) === 0x12344321) {
      out.kind = "C4"; out.label = LABELS.C4;
      if (head.length >= 0x12) {
        const rawVer = u16(head, 0x10);
        out.version = rawVer & 0x3FF; out.rawVersion = rawVer;
      }
      return out;
    }
    if (matchOld540Head(head, size)) { out.kind = "OLD540"; out.label = LABELS.OLD540; return out; }
    if (matchOldSdHead(head, size)) { out.kind = "SD"; out.label = LABELS.SD; return out; }
    if (matchSmiHead(head, size)) { out.kind = "SMI"; out.label = LABELS.SMI; return out; }
    if (size >= 44 && matchMagicAscii(head, 0, RAWASST_MAGIC) && head[7] === 0) {
      out.kind = "RAWASST"; out.label = LABELS.RAWASST;
      out.version = u32(head, 8);
      return out;
    }
    if (size >= 46 && matchMagicAscii(head, 0, MPR_MAGIC)) {
      out.kind = "MAPSET"; out.mapsetType = "MPR"; out.label = LABELS.MAPSET_MPR;
      return out;
    }
    if (size >= 64 && u32(head, 0) === size) {
      if (matchReg(head, 4, REG_RBD)) {
        out.kind = "MAPSET"; out.mapsetType = "RBD"; out.label = LABELS.MAPSET_RBD;
        return out;
      }
      if (matchReg(head, 4, REG_ROD)) {
        const isRfo = /\.rfo$/i.test(String(name || ""));
        out.kind = "MAPSET"; out.mapsetType = isRfo ? "RFO" : "RSO";
        out.label = isRfo ? LABELS.MAPSET_RFO : LABELS.MAPSET_RSO;
        return out;
      }
    }
    const img = imageInfo(head, size);
    if (img) {
      out.kind = "IMAGE"; out.label = "画像 (" + img.label + ")";
      out.imageFormat = img.format; out.imageLabel = img.label; out.tga = img.tga || null;
      return out;
    }
    return out;
  }

  function detect(buffer, name) {
    const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    return detectHead(u8.subarray(0, Math.min(64, u8.length)), u8.length, name);
  }

  return {
    REG_SAD, REG_SD, SMI_HEAD, ENC_MAGIC, LABELS,
    detect, detectHead, imageInfo, tgaInfo,
    isOld540Header(buffer) {
      const u8 = new Uint8Array(buffer);
      return matchOld540Head(u8.subarray(0, 64), u8.length);
    },
    isOldSdHeader(buffer) {
      const u8 = new Uint8Array(buffer);
      return matchOldSdHead(u8.subarray(0, 64), u8.length);
    },
    isSmiHeader(buffer) {
      const u8 = new Uint8Array(buffer);
      return u8.length >= 68 && bytesEqual(u8, 0, SMI_HEAD);
    }
  };
})();
