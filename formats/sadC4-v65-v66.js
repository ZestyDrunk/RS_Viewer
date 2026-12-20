/*
  RS_Viewer — !C4 version 0x65 / 0x66 差分モジュール
    0x65: ANM レコードは 32B の ANM 情報 (8 × i32)
    0x66: ANM 情報の後ろに 8B 追加 (透過度 / 自動フェードアウト)
    鍵の優先順: ヘッダ鍵 (0x0C/0x14) → CRC32(filename) → ~CRC32(filename)
*/
window.RS = window.RS || {};
RS.Formats = RS.Formats || {};
RS.Formats.SadC4VersionHandlers = RS.Formats.SadC4VersionHandlers || [];
RS.Formats.SadC4VersionHandlers.push({
  id: "v65-v66",
  versions: [0x65, 0x66],
  label(version) { return "v0x" + version.toString(16).toUpperCase(); },
  describe(version) {
    return version === 0x65
      ? "v0x65 (32B ANM ヘッダ / ヘッダ鍵が主)"
      : "v0x66 (40B ANM ヘッダ + 透過度・AutoFade / ヘッダ鍵が主)";
  },
  headerSize(version) { return version >= 0x66 ? 40 : 32; },
  keyOrder() { return ["hdr", "crc", "notcrc"]; },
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
    if (version >= 0x66) {
      const rawTransparency = v.getInt32(h + 32, true);
      const rawAutoFadeOut = v.getInt32(h + 36, true);
      a.rawTransparency = rawTransparency;
      a.transparency = (rawTransparency >= 0 && rawTransparency <= 32) ? rawTransparency : 0;
      a.rawAutoFadeOut = rawAutoFadeOut;
      a.autoFadeOut = (rawAutoFadeOut === 1) ? 1 : 0;
      a.transparencyOffset = h + 32;
      a.autoFadeOutOffset = h + 36;
    }
  }
});
