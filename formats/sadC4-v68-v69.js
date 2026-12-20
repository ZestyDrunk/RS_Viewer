/*
  RS_Viewer — !C4 version 0x68 / 0x69 差分モジュール
    現行レイアウト。ANM レコードは 40B (32B ANM 情報 + 透過度 / 自動フェードアウト 8B)。
    鍵の優先順: CRC32(filename) → ~CRC32(filename) → ヘッダ鍵 (0x0C/0x14)
    ※ 実データにはヘッダ鍵しか合わない例外ファイルもあるため、候補は全て構造検証する。
    ※ version 0x69 の新レイアウト (flag 0x100) の節構成は sadC4-v69-new.js が担当。
*/
window.RS = window.RS || {};
RS.Formats = RS.Formats || {};
RS.Formats.SadC4VersionHandlers = RS.Formats.SadC4VersionHandlers || [];
RS.Formats.SadC4VersionHandlers.push({
  id: "v68-v69",
  versions: [0x68, 0x69],
  label(version) { return "v0x" + version.toString(16).toUpperCase(); },
  describe(version) {
    return "v0x" + version.toString(16).toUpperCase() + " (40B ANM ヘッダ / CRC32 鍵が主)";
  },
  headerSize() { return 40; },
  keyOrder() { return ["crc", "notcrc", "hdr"]; },
  readAnim(v, h, a, version) {
    a.anmType = v.getInt32(h, true);
    a.directCount = v.getInt32(h + 4, true);
    a.putMethod = v.getInt32(h + 8, true);
    a.putMethodOffset = h + 8;
    a.fps = v.getInt32(h + 12, true);
    a.pps = v.getInt32(h + 16, true);
    a.hasReleasePos = v.getInt32(h + 20, true);
    a.hasRefitPos = v.getInt32(h + 24, true);
    a.linkAnm = v.getInt32(h + 28, true);
    a.linkOffset = h + 28;
    // v0x68 / 0x69 は常に 8B 拡張 (透過度 0..32 / autoFadeOut 0|1) を持つ
    const rawTransparency = v.getInt32(h + 32, true);
    const rawAutoFadeOut = v.getInt32(h + 36, true);
    a.rawTransparency = rawTransparency;
    a.transparency = (rawTransparency >= 0 && rawTransparency <= 32) ? rawTransparency : 0;
    a.rawAutoFadeOut = rawAutoFadeOut;
    a.autoFadeOut = (rawAutoFadeOut === 1) ? 1 : 0;
    a.transparencyOffset = h + 32;
    a.autoFadeOutOffset = h + 36;
  }
});
