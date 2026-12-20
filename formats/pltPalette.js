/*
  RS_Viewer — 外部パレット (.plt) モジュール
    SAD (8bpp) の埋め込みパレットを上書きする外部パレット。3 レイアウトに対応:
      (1) カウントヘッダ + N × 512B : 先頭 2B = バンク数 (u16)、各 512B は RGB555 (size % 512 == 2)
      (2) 1280B ブロック × N        : 各ブロック先頭 512B がパレット (RGB565)、残り 768B は未使用。
                                      コスチューム系 (cosbody / cosequipment) の .plt。
                                      size が 512 の倍数でもある場合 (2560 等) は、
                                      パスがコスチューム系のときだけブロック扱いにする。
      (3) N × 512B                  : RGB565 ヘッダなし (size % 512 == 0)
    RGB565 → RGB555 変換: ((c & 0xF800) >> 1) | ((c & 0x07C0) >> 1) | (c & 0x1F)
    バンク 1 (index 0) が基本色。複数バンクは染色バリエーション。
*/
window.RS = window.RS || {};
RS.Formats = RS.Formats || {};
RS.Formats.Plt = (() => {
  "use strict";

  function rgb565to555(c) {
    return (((c & 0xF800) >> 1) | ((c & 0x07C0) >> 1) | (c & 0x1F)) & 0x7FFF;
  }
  function read555Bank(dv, off) {
    const p = new Array(256);
    for (let i = 0; i < 256; i++) p[i] = dv.getUint16(off + i * 2, true) & 0x7FFF;
    return p;
  }
  function read565Bank(dv, off) {
    const p = new Array(256);
    for (let i = 0; i < 256; i++) p[i] = rgb565to555(dv.getUint16(off + i * 2, true));
    return p;
  }
  function isCostumePath(path) {
    return /(^|[\\/])(cosbody|cosequipment)([\\/]|$)/i.test(String(path || ""));
  }

  // buffer: ArrayBuffer / Uint8Array; hintPath: SAD / .plt の相対パス (2560 等の曖昧サイズの判定用)
  function parse(buffer, hintPath) {
    const ab = RS.Bin.asArrayBuffer(buffer);
    const u8 = new Uint8Array(ab), dv = new DataView(ab), n = u8.length;
    if (n < 512) throw new Error(".plt が短すぎます (" + n + "B)");
    let layout = "", label = "", headerCount = null;
    const banks = [];
    if (n % 512 === 2) {
      const nb = (n - 2) / 512;
      headerCount = dv.getUint16(0, true);
      layout = "header555";
      label = "カウントヘッダ + RGB555 ×" + nb + " バンク";
      for (let i = 0; i < nb; i++) banks.push(read555Bank(dv, 2 + i * 512));
    } else if (n % 1280 === 0 && (isCostumePath(hintPath) || n % 512 !== 0)) {
      const nb = n / 1280;
      layout = "blocks565";
      label = "1280B ブロック ×" + nb + "（各ブロック先頭 512B = RGB565）";
      for (let i = 0; i < nb; i++) banks.push(read565Bank(dv, i * 1280));
    } else if (n % 512 === 0) {
      const nb = n / 512;
      layout = "raw565";
      label = "RGB565 ×" + nb + " バンク";
      for (let i = 0; i < nb; i++) banks.push(read565Bank(dv, i * 512));
    } else {
      throw new Error("未対応の .plt 形式です (" + n + "B)");
    }
    if (!banks.length) throw new Error(".plt にパレットがありません");
    return { size: n, layout, label, banks, bankCount: banks.length, headerCount };
  }

  return { rgb565to555, parse, isCostumePath };
})();
