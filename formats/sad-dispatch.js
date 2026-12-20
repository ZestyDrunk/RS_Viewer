/*
  RS_Viewer — SAD 形式ディスパッチ
    旧540 / !C4 / ENC_V1 (RS_SAD_ENC_V1) を先頭ヘッダで判定し、各形式モジュールへ振り分ける。
    !C4 はヘッダ領域 + 末尾メタデータだけを部分読込 (画素本体は描画時に hydrate)。
*/
window.RS = window.RS || {};
RS.SadDispatch = (() => {
  "use strict";

  const SAD_KINDS = { OLD540: 1, C4: 1, ENC_V1: 1 };

  async function sniffRef(ref, name) {
    const head = new Uint8Array(await ref.read(0, Math.min(64, ref.size)));
    return RS.Sniff.detectHead(head, ref.size, name);
  }

  function defaultHydrate(raw) { return new Uint8Array(raw); }

  // ref: RS.Files ref ({size, read, readFull})
  // returns metadata-only model with model.ref / model.hydrate
  async function load(ref, name, tables, opts) {
    const o = opts || {};
    const meta = { id: o.id != null ? o.id : null, name, path: o.path || name, size: ref.size };
    const sn = await sniffRef(ref, name);
    let model;
    if (sn.kind === "C4") {
      model = await RS.Formats.SadC4.loadFromRef(ref, name, tables, { id: meta.id, path: meta.path });
      const ds = model.decodeState;
      model.decodeMethod = "!C4 " + ds.keyDesc + " (off=0x" + ds.off.toString(16) + (ds.phase ? ", phase=0x" + ds.phase.toString(16) : "") + ")";
      model.format.keyMethod = model.decodeMethod;
      model.hydrate = (rawAB) => RS.Formats.SadC4.hydrate(model, rawAB);
    } else if (sn.kind === "ENC_V1") {
      const raw = await ref.readFull();
      model = RS.Formats.RscEncV1.parse(meta, raw);
      model.hydrate = (rawAB) => RS.Formats.RscEncV1.hydrate(model, rawAB);
      // メタデータのみ保持
      model.buffer = null; model.u8 = null; model.view = null;
    } else if (sn.kind === "OLD540") {
      const raw = await ref.readFull();
      model = RS.Formats.Sad540.parse(meta, raw, {});
      model.decodeMethod = "旧540 (無暗号)";
      model.format.keyMethod = "—";
      model.hydrate = defaultHydrate;
      model.buffer = null; model.u8 = null; model.view = null;
    } else {
      const detail = sn.kind === "UNKNOWN" ? "" : " (" + sn.label + " 形式: 別ビューアで開いてください)";
      throw new Error("SAD 形式ではありません" + detail + " [先頭: " + sn.headHex + "]");
    }
    model.id = meta.id;
    model.name = name;
    model.path = meta.path;
    model.size = ref.size;
    model.ref = ref;
    model.sniffKind = sn.kind;
    return model;
  }

  return { SAD_KINDS, sniffRef, load };
})();
