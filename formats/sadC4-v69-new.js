/*
  RS_Viewer — !C4 v0x69 新レイアウト (ヘッダ flag 0x100) モジュール
    オフセット表の 2 番目が半透明カラー層 (blend) になる。
      k=1: [body]
      k=2: [body, blend]
      k=3: [body, blend, outline]
      k=4: [body, blend, shadow, outline]
    bpp16 では先頭 2 表 (body, blend) のオフセットが 16bit ワード単位。
    blend の画素形式は base540 の alpha 層と同じ:
      16bpp = (u16 alpha 0..31, u16 RGB555) / 8bpp = (u8 alpha, u8 palette index)
*/
window.RS = window.RS || {};
RS.Formats = RS.Formats || {};
RS.Formats.SadC4NewLayout = {
  id: "v69-new",
  isNew: true,
  flagMask: 0x100,
  label: "新レイアウト (2表目=blend / flag 0x100)",
  matches(headerFlag) { return !!(headerFlag & this.flagMask); },
  tableUnit(bpp, tableIndex) {
    return (bpp === 16 && (tableIndex === 0 || tableIndex === 1)) ? 2 : 1;
  },
  sectionRoles(k) {
    const roles = ["body"];
    if (k === 1) return roles; // flag 0x100 でも表が body だけのファイルがある
    if (k === 2) roles.push("blend");
    else if (k === 3) roles.push("blend", "outline");
    else if (k === 4) roles.push("blend", "shadow", "outline");
    else throw new Error("!C4 新レイアウトのオフセット表本数が不正です (k=" + k + ")");
    return roles;
  }
};
