/* RS_Viewer — ポータル (index.html) : 形式を自動判定して各ビューアへ引き継ぐ */
(() => {
  "use strict";
  const { $, el, clear, fmtBytes, fmtInt } = RS.DOM;
  const MAX_HANDOFF = 256 * 1024 * 1024; // 256 MB
  const ORDER = ["sad", "mapset", "sd", "smi", "asset", "images"];
  const TARGETS = {
    sad: { label: "SAD ビューア", href: "sad/index.html", badgeKind: "C4", short: "SAD", cls: "bc4" },
    mapset: { label: "MapSet ビューア", href: "mapset/index.html", badgeKind: "MAPSET", short: "MapSet", cls: "bmapset" },
    sd: { label: "SD ビューア", href: "sd/index.html", badgeKind: "SD", short: "SD", cls: "bsd" },
    smi: { label: "SMI ビューア", href: "smi/index.html", badgeKind: "SMI", short: "SMI", cls: "bsmi" },
    asset: { label: "Asset ビューア", href: "asset/index.html", badgeKind: "RAWASST", short: "ASSET", cls: "basset" },
    images: { label: "汎用画像ビューア", href: "images/index.html", badgeKind: "IMAGE", short: "画像", cls: "bimg" }
  };
  const els = {};
  let busy = false;

  function init() {
    els.dropzone = $("dropzone"); els.btnPick = $("btnPick"); els.routeResult = $("routeResult");
    els.btnPick.addEventListener("click", () => {
      RS.UI.pickFiles({ multiple: true }).then(files => {
        if (files.length) classify(RS.Files.fromFileList(files, { keepRoot: true }));
      });
    });
    RS.UI.wireDrop(els.dropzone, async dt => {
      const entries = await RS.Files.collectFromDrop(dt, { keepRoot: true });
      if (entries.length) classify(entries);
    });
  }

  async function classify(entries) {
    if (busy) { RS.UI.toast("判定中です"); return; }
    busy = true;
    const oldLabel = els.btnPick.textContent;
    els.btnPick.disabled = true; els.btnPick.textContent = "判定中…";
    const groups = { sad: [], mapset: [], sd: [], smi: [], asset: [], images: [] };
    const unsupported = [];
    for (const e of entries) {
      const item = { entry: e, name: e.name, path: e.path, rel: e.rel, size: e.size, label: "" };
      try {
        if (/^(308Table|326Table)\.dat$/i.test(e.name)) {
          item.label = "!C4 復号テーブル"; groups.sad.push(item); continue;
        }
        if (e.ext === "plt" || /\.plt$/i.test(e.name)) {
          item.label = "外部パレット (.plt)"; groups.sad.push(item); continue;
        }
        const head = new Uint8Array(await e.file.slice(0, Math.min(64, e.size)).arrayBuffer());
        const sn = RS.Sniff.detectHead(head, e.size, e.name);
        if (sn.kind === "OLD540" || sn.kind === "C4" || sn.kind === "ENC_V1") { item.label = sn.label; groups.sad.push(item); }
        else if (sn.kind === "MAPSET") { item.label = sn.label; groups.mapset.push(item); }
        else if (sn.kind === "SD") { item.label = sn.label; groups.sd.push(item); }
        else if (sn.kind === "SMI") { item.label = sn.label; groups.smi.push(item); }
        else if (sn.kind === "RAWASST") { item.label = sn.label + " v" + sn.version; groups.asset.push(item); }
        else if (sn.kind === "IMAGE") { item.label = sn.label; groups.images.push(item); }
        else { item.reason = "未対応の形式 [先頭: " + sn.headHex + "]"; unsupported.push(item); }
      } catch (ex) { item.reason = String(ex.message || ex); unsupported.push(item); }
    }
    busy = false;
    els.btnPick.disabled = false; els.btnPick.textContent = oldLabel;

    // 単一ファイルで対応ビューアが 1 つに決まり、引き継ぎ上限内なら自動で開く
    const routedTargets = ORDER.filter(t => groups[t].length > 0);
    if (entries.length === 1 && routedTargets.length === 1 && unsupported.length === 0) {
      const target = routedTargets[0], items = groups[target];
      const bytes = items.reduce((n, it) => n + it.size, 0);
      if (bytes <= MAX_HANDOFF) {
        const retryBtn = renderAutoOpen(target, items);
        handoffAndOpen(target, items, retryBtn);
        return;
      }
    }
    renderResult(groups, unsupported, entries.length);
  }

  // 単一ファイルの自動遷移中に表示するパネル（自動で移動しない場合の再試行ボタン付き）
  function renderAutoOpen(target, items) {
    const T = TARGETS[target];
    const box = els.routeResult;
    clear(box);
    box.hidden = false;
    const it = items[0];
    const retry = el("button", { class: "rs-btn is-primary", type: "button", text: T.label + "で開く →" });
    retry.addEventListener("click", () => handoffAndOpen(target, items, retry));
    const row = el("div", { class: "portal-route-row" },
      el("div", { class: "portal-route-info" },
        el("span", { class: "rs-badge rs-b-" + T.cls, text: T.short }),
        el("b", { text: "1 件" }),
        el("span", { text: fmtBytes(it.size) }),
        el("span", { text: "→ " + T.label + " へ自動で移動します" }),
        el("span", { class: "rs-small", text: it.label || "" })),
      retry,
      el("div", { class: "portal-route-files", text: (it.rel || it.name) + " を引き継いでいます…（自動で移動しない場合は右のボタン）" }));
    box.appendChild(el("div", { class: "portal-route-head" },
      el("h3", { text: "判定結果" }),
      el("span", { text: "単一ファイルのため、そのまま対応ビューアを開きます" })));
    const list = el("div", { class: "portal-route-list" });
    list.appendChild(row);
    box.appendChild(list);
    try { box.scrollIntoView({ block: "nearest" }); } catch (e) { /* ignore */ }
    return retry;
  }

  function filePreview(items) {
    const names = items.slice(0, 6).map(it => it.rel || it.name);
    return names.join("  /  ") + (items.length > 6 ? "  /  … 他 " + (items.length - 6) + " 件" : "");
  }

  function renderResult(groups, unsupported, total) {
    const box = els.routeResult;
    clear(box);
    box.hidden = false;
    const rows = [];
    let routed = 0;
    for (const target of ORDER) {
      const items = groups[target];
      if (!items.length) continue;
      routed += items.length;
      const T = TARGETS[target];
      const bytes = items.reduce((n, it) => n + it.size, 0);
      const labels = Array.from(new Set(items.map(it => it.label).filter(Boolean)));
      const tooBig = bytes > MAX_HANDOFF;
      const btn = el("button", { class: "rs-btn is-primary", type: "button", text: T.label + "で開く →" });
      if (tooBig) btn.disabled = true;
      btn.addEventListener("click", () => handoffAndOpen(target, items, btn));
      const info = el("div", { class: "portal-route-info" },
        el("span", { class: "rs-badge rs-b-" + T.cls, text: T.short }),
        el("b", { text: fmtInt(items.length) + " 件" }),
        el("span", { text: fmtBytes(bytes) }),
        el("span", { text: "→ " + T.label }),
        el("span", { class: "rs-small", text: labels.join(" / ") })
      );
      const row = el("div", { class: "portal-route-row" }, info, btn,
        el("div", { class: "portal-route-files", text: filePreview(items) }));
      if (tooBig) row.appendChild(el("div", { class: "portal-route-files", style: { color: "var(--danger)" }, text: "合計サイズが 256MB を超えるため、この画面からは引き継げません。" + T.label + "のページで直接開いてください。" }));
      rows.push(row);
    }
    if (unsupported.length) {
      const info = el("div", { class: "portal-route-info" },
        el("span", { class: "rs-badge rs-b-err", text: "未対応" }),
        el("b", { text: fmtInt(unsupported.length) + " 件" }),
        el("span", { text: "形式を判定できませんでした" }));
      const row = el("div", { class: "portal-route-row is-unsupported" }, info,
        el("div", { class: "portal-route-files", text: unsupported.map(it => (it.rel || it.name) + " — " + it.reason).slice(0, 8).join("\n") }));
      rows.push(row);
    }
    const head = el("div", { class: "portal-route-head" },
      el("h3", { text: "判定結果" }),
      el("span", { text: fmtInt(total) + " 件中 " + fmtInt(routed) + " 件を対応ビューアへ引き継げます" }));
    box.appendChild(head);
    if (!routed) {
      box.appendChild(el("div", { class: "rs-info-note is-warn", text: "対応するビューアへ引き継げるファイルがありませんでした。形式ごとのビューアページから直接開くこともできます。" }));
    }
    const list = el("div", { class: "portal-route-list" });
    for (const r of rows) list.appendChild(r);
    box.appendChild(list);
    box.scrollIntoView({ block: "nearest" });
  }

  async function handoffAndOpen(target, items, btn) {
    const T = TARGETS[target];
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = "引き継ぎ中…";
    try {
      const payload = [];
      for (const it of items) {
        const buffer = await it.entry.file.arrayBuffer();
        payload.push({ name: it.name, path: it.path, rel: it.rel, buffer });
      }
      const token = await RS.Handoff.put(payload, target);
      location.href = T.href + "?handoff=" + encodeURIComponent(token);
    } catch (ex) {
      btn.disabled = false; btn.textContent = old;
      RS.UI.toast("引き継ぎに失敗しました: " + (ex.message || ex) + "。" + T.label + "のページで直接開いてください", "error", 4600);
    }
  }

  init();
})();
