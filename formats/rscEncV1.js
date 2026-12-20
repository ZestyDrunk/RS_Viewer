/*
  RS_Viewer — ENC_V1 (RS_SAD_ENC_V1) モジュール
    46B ヘッダ:
      0x00 "RS_SAD_ENC_V1" (13B) / 0x0D version (0x01)
      0x0E u32 sizeDec / 0x12 u32 sizeEnc / 0x16 key[16B] / 0x2E.. 暗号文
    本文: XTEA-CTR (32 round / カスタム鍵スケジュール) → 復号結果は旧540 SAD。
    復号後は RS.Formats.Sad540 に委譲する。
*/
window.RS = window.RS || {};
RS.Formats = RS.Formats || {};
RS.Formats.RscEncV1 = (() => {
  "use strict";

  function rol(x, n) {
    x = x >>> 0; n &= 31;
    return n === 0 ? x : (((x << n) | (x >>> (32 - n))) >>> 0);
  }

  function keySchedule(keyRaw, size) {
    const CONST = [0xc47a92e1, 0x71b39d54, 0x5f28c36b, 0xa19e047d];
    const out = [0, 0, 0, 0];
    let acc = size >>> 0;
    for (let i = 0; i < 4; i++) {
      const r = rol(acc, i + 3);
      out[i] = (r ^ CONST[i] ^ (keyRaw[i] >>> 0)) >>> 0;
      acc = (acc + 0x045D9F3B) >>> 0;
    }
    out[0] = (out[0] ^ 0xb7e15162) >>> 0;
    out[1] = (out[1] ^ 0x8aed2a6b) >>> 0;
    out[2] = (out[2] ^ 0x9e3779b9) >>> 0;
    out[3] = (out[3] ^ 0x7f4a7c15) >>> 0;
    return out;
  }

  function xteaEncrypt(v0, v1, key) {
    v0 = v0 >>> 0; v1 = v1 >>> 0;
    let s = 0;
    for (let r = 0; r < 32; r++) {
      const mix1 = ((((v1 << 4) ^ (v1 >>> 5)) >>> 0) + v1) >>> 0;
      const ks1 = (s + key[s & 3]) >>> 0;
      v0 = (v0 + ((mix1 ^ ks1) >>> 0)) >>> 0;
      s = (s + 0x9E3779B9) >>> 0;
      const mix2 = ((((v0 << 4) ^ (v0 >>> 5)) >>> 0) + v0) >>> 0;
      const ks2 = (s + key[(s >>> 11) & 3]) >>> 0;
      v1 = (v1 + ((mix2 ^ ks2) >>> 0)) >>> 0;
    }
    return [v0, v1];
  }

  // CTR 本体: 8 バイトごとの XTEA ブロックをインライン展開して高速化 (xteaEncrypt と同一結果)。
  function decrypt(buffer) {
    const data = new Uint8Array(buffer);
    if (data.length < 0x2E) throw new Error("ENC_V1 (RS_SAD_ENC_V1) ヘッダが短すぎます");
    const dv = new DataView(buffer);
    const ver = data[13];
    if (ver !== 0x01) throw new Error("ENC_V1 (RS_SAD_ENC_V1) のバージョン 0x" + ver.toString(16) + " は未対応です");
    const sizeDec = dv.getUint32(0x0E, true);
    const sizeEnc = dv.getUint32(0x12, true);
    if (sizeEnc > data.length - 0x2E) throw new Error("ENC_V1 (RS_SAD_ENC_V1) の本体サイズがファイル範囲外です (enc=" + sizeEnc + ")");
    const keyView = new DataView(buffer, 0x16, 16);
    const keyRaw = [keyView.getUint32(0, true), keyView.getUint32(4, true), keyView.getUint32(8, true), keyView.getUint32(12, true)];
    const e = keySchedule(keyRaw, sizeDec);
    const e0 = e[0], e1 = e[1], e2 = e[2], e3 = e[3];
    const enc = data.subarray(0x2E, 0x2E + sizeEnc);
    const out = new Uint8Array(sizeEnc);
    const KEY0 = keyRaw[0] >>> 0, KEY2 = keyRaw[2] >>> 0;
    const delta = 0x9E3779B9;
    let processed = 0, block = 0;
    while (processed < sizeEnc) {
      let v0 = (KEY0 ^ block) >>> 0;
      let v1 = (rol(block, 13) ^ KEY2 ^ sizeDec) >>> 0;
      let s = 0;
      for (let r = 0; r < 32; r++) {
        const mix1 = ((((v1 << 4) ^ (v1 >>> 5)) >>> 0) + v1) >>> 0;
        let ks = (s + (s & 3 ? (s & 3) === 1 ? e1 : (s & 3) === 2 ? e2 : e3 : e0)) >>> 0;
        v0 = (v0 + ((mix1 ^ ks) >>> 0)) >>> 0;
        s = (s + delta) >>> 0;
        const mix2 = ((((v0 << 4) ^ (v0 >>> 5)) >>> 0) + v0) >>> 0;
        const k = (s >>> 11) & 3;
        ks = (s + (k ? k === 1 ? e1 : k === 2 ? e2 : e3 : e0)) >>> 0;
        v1 = (v1 + ((mix2 ^ ks) >>> 0)) >>> 0;
      }
      const n = Math.min(8, sizeEnc - processed);
      if (n === 8) {
        out[processed] = enc[processed] ^ (v0 & 0xFF);
        out[processed + 1] = enc[processed + 1] ^ ((v0 >>> 8) & 0xFF);
        out[processed + 2] = enc[processed + 2] ^ ((v0 >>> 16) & 0xFF);
        out[processed + 3] = enc[processed + 3] ^ ((v0 >>> 24) & 0xFF);
        out[processed + 4] = enc[processed + 4] ^ (v1 & 0xFF);
        out[processed + 5] = enc[processed + 5] ^ ((v1 >>> 8) & 0xFF);
        out[processed + 6] = enc[processed + 6] ^ ((v1 >>> 16) & 0xFF);
        out[processed + 7] = enc[processed + 7] ^ ((v1 >>> 24) & 0xFF);
      } else {
        for (let j = 0; j < n; j++) {
          const word = j < 4 ? v0 : v1;
          out[processed + j] = enc[processed + j] ^ ((word >>> ((j & 3) * 8)) & 0xFF);
        }
      }
      processed += 8; block++;
    }
    return { plain: out, encVersion: ver, sizeDec, sizeEnc };
  }

  function plainBufferOf(plain) {
    return plain.buffer.byteLength === plain.byteLength ? plain.buffer : plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength);
  }

  // 復号 → 旧540 パーサへ委譲。返るモデルは旧540の構造 + format.kind = "ENC_V1"。
  function parse(entry, buffer) {
    const dec = decrypt(buffer);
    const plainAB = plainBufferOf(dec.plain);
    if (!RS.Sniff.isOld540Header(plainAB)) {
      throw new Error("ENC_V1 (RS_SAD_ENC_V1) を復号しましたが、旧540形式として認識できません");
    }
    const inner = RS.Formats.Sad540.parse(entry, plainAB, {
      kind: "ENC_V1",
      label: "ENC_V1 (RS_SAD_ENC_V1)",
      source: "RS_SAD_ENC_V1 (XTEA-CTR) → 旧540",
      encVersion: dec.encVersion
    });
    const base = "ENC_V1 v0x" + dec.encVersion.toString(16).toUpperCase() + " → 540 / " + inner.info.bpp + "bpp / " + inner.info.anmCount + " ANM / " + inner.info.imageCount + " img";
    inner.format.detail = base;
    inner.format.decodeMethod = "ENC_V1 (RS_SAD_ENC_V1) XTEA-CTR → 旧540";
    inner.decodeMethod = inner.format.decodeMethod;
    inner.decodeState = { type: "ENC_V1", encVersion: dec.encVersion };
    return inner;
  }

  function hydrate(model, rawBuffer) {
    const dec = decrypt(rawBuffer);
    if (!RS.Sniff.isOld540Header(plainBufferOf(dec.plain))) throw new Error("ENC_V1 復号結果が旧540形式ではありません");
    return dec.plain;
  }

  return { rol, keySchedule, xteaEncrypt, decrypt, parse, hydrate };
})();
