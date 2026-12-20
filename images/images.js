/* RS_Viewer — 汎用画像ビューア ページロジック */
(() => {
  "use strict";
  const { $, el, clear, fmtBytes, fmtInt, debounce, clamp } = RS.DOM;
  const Images = RS.Formats.Images;
  const TW = 220, TH = 165;

  const state = {
    entries: [], filtered: [], query: "", filter: "all", page: 1, pageSize: 60,
    thumbs: null, busy: false, viewer: null, nextId: 1,
    brightness: 1, viewerApplyBrightness: null // 表示用の明るさ補正 (1 / 1.5 / 2)
  };
  const els = {};

  function init() {
    ["dropSection", "dropzone", "btnPick", "btnPickFolder", "progressCard", "progressLabel", "progressSub", "progressFill",
     "catalogSection", "summaryStats", "btnAdd", "btnAddFolder", "btnClear", "searchInput", "formatChips",
     "brightnessGroup", "resultInfo", "grid", "emptyMsg", "pager"].forEach(id => { els[id] = $(id); });
    state.thumbs = new RS.Thumbs();

    els.btnPick.addEventListener("click", () => pick(false));
    els.btnPickFolder.addEventListener("click", () => pick(true));
    els.btnAdd.addEventListener("click", () => pick(false));
    els.btnAddFolder.addEventListener("click", () => pick(true));
    els.btnClear.addEventListener("click", clearAll);
    els.searchInput.addEventListener("input", debounce(() => { state.query = els.searchInput.value; state.page = 1; renderCatalog(true); }, 140));
    els.brightnessGroup.querySelectorAll("button[data-bright]").forEach(btn => {
      btn.addEventListener("click", () => setBrightness(parseFloat(btn.dataset.bright) || 1));
    });
    RS.UI.wireDrop(els.dropzone, dt => handleDrop(dt));

    RS.Handoff.purgeOld();
    RS.Handoff.takeFromLocation().then(value => {
      if (!value || !value.files || !value.files.length) return;
      const entries = value.files.map(f => ({
        file: RS.Files.fileFromBuffer(f.name, f.buffer), name: f.name, path: f.path || f.name, rel: f.rel || f.path || f.name,
        size: f.buffer.byteLength, ext: RS.Files.extOf(f.name)
      }));
      loadEntries(entries, false);
    });
  }

  function pick(folder) {
    if (state.busy || RS.UI.isPicking()) { RS.UI.toast("読み込み中です"); return; }
    // フォルダー選択はブラウザの列挙に時間がかかるため、ダイアログを開く前から busy バーに「選別中」を出す
    const opts = folder ? { directory: true, pickText: "フォルダーを選別中です…" } : { accept: Images.ACCEPT_ATTR, multiple: true };
    RS.UI.pickFiles(opts).then(files => {
      if (!files.length) return;
      if (state.busy) { RS.UI.toast("読み込み中です"); return; }
      let token = null;
      if (folder) {
        token = { cancelled: false };
        RS.UI.busy("フォルダー内のファイルを選別中です…", { onCancel: () => { token.cancelled = true; RS.UI.busyHide(); } });
      }
      let entries;
      try { entries = RS.Files.fromFileList(files, folder ? { exts: Images.ACCEPT_EXT, stripRootComponent: true } : undefined); }
      catch (ex) { RS.UI.busyHide(); RS.UI.toast("読み込めません: " + (ex.message || ex), "error"); return; }
      if (token && token.cancelled) return;
      loadEntries(entries, folder);
    });
  }

  async function handleDrop(dt) {
    if (state.busy || RS.UI.isPicking()) { RS.UI.toast("読み込み中です。完了後にもう一度ドロップしてください"); return; }
    const entries = await RS.Files.collectFromDrop(dt);
    const strict = entries.some(e => e.path.indexOf("/") >= 0);
    loadEntries(entries, strict);
  }

  async function loadEntries(entries, strict) {
    if (state.busy) { RS.UI.busyHide(); RS.UI.toast("読み込み中です"); return; }
    let list = entries;
    if (strict) list = list.filter(e => Images.ACCEPT_EXT.indexOf(e.ext) >= 0);
    const seen = new Set(state.entries.map(e => e.rel + "|" + e.size));
    list = list.filter(e => { const k = e.rel + "|" + e.size; if (seen.has(k)) return false; seen.add(k); return true; });
    if (!list.length) { RS.UI.busyHide(); RS.UI.toast(strict ? "対応画像 (.tga/.png/.jpg/.gif/.bmp/.webp) が見つかりません" : "読み込めるファイルがありません"); return; }

    state.busy = true;
    showProgress(true);
    RS.UI.busyHide();
    let ok = 0, err = 0;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      setProgress((i) / list.length, "確認中: " + e.rel, (i + 1) + " / " + list.length);
      if (i % 20 === 0) await new Promise(r => setTimeout(r, 0));
      const entry = {
        id: state.nextId++, name: e.name, rel: e.rel, path: e.path, size: e.size, ext: e.ext,
        ref: RS.Files.entryToRef(e), format: "", label: "", error: null, dims: ""
      };
      try {
        const head = new Uint8Array(await e.file.slice(0, Math.min(64, e.size)).arrayBuffer());
        const sn = RS.Sniff.detectHead(head, e.size, e.name);
        if (sn.kind !== "IMAGE") {
          const detail = sn.kind === "UNKNOWN" ? "" : " (" + sn.label + " 形式)";
          entry.error = "対応画像ではありません" + detail + " [先頭: " + sn.headHex + "]";
          err++;
        } else { entry.format = sn.imageFormat; entry.label = sn.imageLabel; entry.tga = sn.tga || null; ok++; }
      } catch (ex) { entry.error = String(ex.message || ex); err++; }
      state.entries.push(entry);
    }
    setProgress(1, "完了", "");
    showProgress(false);
    state.busy = false;
    rebuildChips();
    applyFilter();
    RS.UI.toast(ok + " 件の画像を追加しました" + (err ? "（エラー " + err + " 件）" : ""), err ? "info" : "success");
  }

  function showProgress(show) {
    els.progressCard.classList.toggle("rs-hidden", !show);
    els.dropzone.classList.toggle("rs-hidden", show);
  }
  function setProgress(ratio, label, sub) {
    els.progressFill.style.width = Math.round(clamp(ratio, 0, 1) * 100) + "%";
    if (label != null) els.progressLabel.textContent = label;
    if (sub != null) els.progressSub.textContent = sub;
  }

  function clearAll() {
    state.thumbs.reset();
    state.entries = []; state.filtered = []; state.filter = "all"; state.query = ""; state.page = 1;
    els.searchInput.value = "";
    els.catalogSection.hidden = true;
    els.dropSection.hidden = false;
    els.dropzone.classList.remove("rs-hidden");
    clear(els.grid);
    RS.UI.toast("一覧をクリアしました");
  }

  function rebuildChips() {
    const box = els.formatChips;
    clear(box);
    const counts = {};
    let errors = 0;
    for (const e of state.entries) { if (e.error) errors++; else counts[e.format] = (counts[e.format] || 0) + 1; }
    const add = (value, label, count) => {
      const b = el("button", { class: "rs-chip" + (state.filter === value ? " is-active" : ""), type: "button", dataset: { filter: value } },
        label, el("span", { class: "rs-chip-count", text: fmtInt(count) }));
      b.addEventListener("click", () => { state.filter = value; state.page = 1; rebuildChips(); applyFilter(); });
      box.appendChild(b);
    };
    add("all", "すべて", state.entries.length);
    for (const f of ["tga", "png", "jpg", "gif", "bmp", "webp"]) {
      if (counts[f]) add(f, Images.LABELS[f] || f.toUpperCase(), counts[f]);
    }
    if (errors) add("error", "エラー", errors);
    const okCount = state.entries.length - errors;
    els.summaryStats.replaceChildren(
      el("span", {}, el("span", { class: "rs-summary-strong", text: fmtInt(okCount) }), " 画像"),
      el("span", { class: "rs-stat-sep" }),
      el("span", { text: "ファイル " + fmtInt(state.entries.length) + " 件" + (errors ? "（エラー " + errors + "）" : "") })
    );
  }

  // 表示用の明るさ補正 (標準 / ×1.5 / ×2)。一覧のサムネイルと拡大モーダルに同じ設定を適用する。
  function setBrightness(b) {
    if (b !== 1.5 && b !== 2) b = 1;
    if (state.brightness === b) { syncBrightnessUI(); return; }
    state.brightness = b;
    syncBrightnessUI();
    if (state.filtered.length) renderCatalog();
    if (state.viewerApplyBrightness) state.viewerApplyBrightness();
  }

  function syncBrightnessUI() {
    document.querySelectorAll("button[data-bright]").forEach(btn => {
      const on = parseFloat(btn.dataset.bright) === state.brightness;
      btn.classList.toggle("is-active", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function applyFilter() {
    const tokens = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    state.filtered = state.entries.filter(e => {
      if (state.filter === "error") { if (!e.error) return false; }
      else if (state.filter !== "all" && e.format !== state.filter) return false;
      if (!tokens.length) return true;
      const hay = (e.rel + " " + e.name + " " + (e.label || "") + " " + (e.format || "") + " " + (e.error || "")).toLowerCase();
      return tokens.every(t => hay.indexOf(t) >= 0);
    });
    state.page = 1;
    renderCatalog();
  }

  function renderCatalog(scrollTop) {
    els.catalogSection.hidden = false;
    els.dropSection.hidden = true;
    const total = state.filtered.length;
    const pageCount = Math.max(1, Math.ceil(total / state.pageSize));
    state.page = clamp(state.page, 1, pageCount);
    const start = (state.page - 1) * state.pageSize;
    const items = state.filtered.slice(start, start + state.pageSize);

    state.thumbs.reset();
    clear(els.grid);
    els.emptyMsg.classList.toggle("rs-hidden", items.length > 0);
    els.resultInfo.replaceChildren(
      el("span", { text: total ? fmtInt(total) + " 件中 " + fmtInt(start + 1) + "–" + fmtInt(Math.min(start + state.pageSize, total)) + " を表示" : "0 件" }),
      el("span", { text: (state.brightness === 1 ? "" : "明るさ ×" + state.brightness + "（表示のみ） ・ ") + "画像をクリックすると拡大表示します" })
    );

    const frag = document.createDocumentFragment();
    for (let i = 0; i < items.length; i++) {
      const entry = items[i];
      const card = el("button", { class: "rs-card" + (entry.error ? " is-error" : ""), type: "button" });
      let thumb, cv = null;
      if (entry.error) {
        thumb = el("div", { class: "rs-card-thumb" }, el("div", { class: "rs-error-mark", text: "!" }));
      } else {
        cv = el("canvas", { width: TW, height: TH });
        thumb = el("div", { class: "rs-card-thumb" }, cv);
      }
      const meta = el("div", { class: "rs-card-meta" }, RS.UI.formatBadge(entry.error ? "ERROR" : "IMAGE", entry.error ? "エラー" : (entry.label || "画像")));
      if (!entry.error) {
        meta.appendChild(el("span", { text: fmtBytes(entry.size) }));
        entry._dimsEl = el("span", { text: entry.dims ? "· " + entry.dims : "" });
        meta.appendChild(entry._dimsEl);
      }
      card.append(thumb, el("div", { class: "rs-card-body" },
        el("div", { class: "rs-card-title" }, el("span", { class: "rs-card-label", text: entry.name })),
        el("div", { class: "rs-card-file", text: entry.error ? entry.error : entry.rel }),
        meta));
      card.title = entry.error ? entry.rel + "\n" + entry.error : entry.rel + "\n" + (entry.label || "") + " " + fmtBytes(entry.size);
      card.addEventListener("click", () => {
        if (entry.error) RS.UI.toast(entry.error, "error", 3600);
        else openViewer(entry);
      });
      frag.appendChild(card);
      if (cv) {
        state.thumbs.observe(card, async () => {
          if (cv.dataset.done) return;
          cv.dataset.done = "1";
          try {
            const res = await Images.decodeBlob(entry.ref.blob, entry.format);
            if (!cv.isConnected) return;
            RS.Pixels.drawFit(cv.getContext("2d"), res.canvas, TW, TH, { padding: 10, maxScale: 6, brightness: state.brightness });
            entry.dims = res.width + "×" + res.height;
            if (entry._dimsEl) entry._dimsEl.textContent = "· " + entry.dims;
          } catch (err) {
            if (cv.isConnected) RS.Pixels.drawText(cv, "デコード失敗", "#b3261e");
          }
        });
      }
    }
    els.grid.appendChild(frag);

    const pagerOpts = { page: state.page, pageCount, onChange: p => { state.page = p; renderCatalog(); scrollToCatalog(); } };
    RS.UI.pager(els.pager, pagerOpts);
    if (scrollTop) scrollToCatalog();
  }

  function scrollToCatalog() {
    const y = els.catalogSection.getBoundingClientRect().top + window.scrollY - 72;
    window.scrollTo(0, Math.max(0, y));
  }

  // ---- viewer modal -------------------------------------------------------------
  function openViewer(entry) {
    const list = state.filtered.filter(e => !e.error);
    let pos = list.indexOf(entry);
    if (pos < 0) { list.push(entry); pos = list.length - 1; }
    let closed = false, token = 0;
    let baseRes = null;
    const brightCache = new Map();

    const stageCanvas = el("canvas");
    const msg = el("div", { class: "rs-viewer-msg" });
    const stage = el("div", { class: "rs-viewer-stage" }, stageCanvas, msg);
    const zoomLabel = el("span", { class: "rs-zoom-label", text: "100%" });
    const btnOut = el("button", { class: "rs-btn is-sm", type: "button", text: "−", attrs: { "aria-label": "縮小" } });
    const btnIn = el("button", { class: "rs-btn is-sm", type: "button", text: "＋", attrs: { "aria-label": "拡大" } });
    const btnFit = el("button", { class: "rs-btn is-sm", type: "button", text: "全体表示" });
    const posLabel = el("span", { class: "rs-ctrl-value", text: (pos + 1) + " / " + list.length });
    const brightSeg = el("div", { class: "rs-seg", attrs: { role: "group", "aria-label": "表示の明るさ（閲覧用）" } });
    for (const b of [1, 1.5, 2]) {
      const btn = el("button", { class: "rs-seg-btn", type: "button", text: b === 1 ? "標準" : "×" + b, dataset: { bright: String(b) } });
      btn.addEventListener("click", () => setBrightness(b));
      brightSeg.appendChild(btn);
    }
    const bar = el("div", { class: "rs-viewer-bar" },
      el("div", { class: "rs-ctrl-group" }, el("span", { class: "rs-ctrl-label", text: "ズーム" }), btnOut, zoomLabel, btnIn, btnFit),
      el("div", { class: "rs-ctrl-group" }, el("span", { class: "rs-ctrl-label", text: "明るさ" }), brightSeg),
      el("span", { class: "rs-ctrl-label", text: "画像" }), posLabel);
    const meta = el("div", { class: "rs-viewer-meta" });
    const wrap = el("div", {}, stage, bar, meta);
    const prevBtn = el("button", { class: "rs-btn is-sm", type: "button", text: "◀ 前の画像" });
    const nextBtn = el("button", { class: "rs-btn is-sm", type: "button", text: "次の画像 ▶" });
    const footCount = el("span", { class: "rs-ctrl-value", text: (pos + 1) + " / " + list.length });

    function sourceForBrightness() {
      if (!baseRes) return null;
      if (state.brightness === 1) return baseRes.canvas;
      if (!brightCache.has(state.brightness)) brightCache.set(state.brightness, RS.Pixels.brightenCanvas(baseRes.canvas, state.brightness));
      return brightCache.get(state.brightness);
    }
    function applyBrightness() {
      if (closed || !baseRes) return;
      vp.replaceContent({ source: sourceForBrightness(), width: baseRes.width, height: baseRes.height });
    }

    const ctrl = RS.UI.openModal({
      title: entry.rel, subtitle: "汎用画像ビューア", size: "lg",
      onClose: () => {
        closed = true; token++; baseRes = null; brightCache.clear();
        if (vp) vp.destroy();
        state.viewer = null; state.viewerApplyBrightness = null;
      }
    });
    ctrl.body.appendChild(wrap);
    ctrl.footer.append(prevBtn, footCount, nextBtn);

    const vp = new RS.Viewport(stageCanvas, {
      fitMax: 6, bg: "checker",
      onChange: z => { zoomLabel.textContent = Math.round(z * 100) + "%"; }
    });
    state.viewer = ctrl;
    state.viewerApplyBrightness = applyBrightness;
    syncBrightnessUI();
    btnOut.addEventListener("click", () => vp.zoomStep(-1));
    btnIn.addEventListener("click", () => vp.zoomStep(1));
    btnFit.addEventListener("click", () => vp.fit());

    function infoItem(label, value) {
      return el("div", { class: "rs-viewer-info" }, el("b", { text: label + "：" }), value);
    }
    function renderMeta(en, res) {
      clear(meta);
      meta.append(infoItem("ファイル", en.rel), infoItem("形式", (res.label || en.label) + (res.format ? " (" + res.format + ")" : "")),
        infoItem("サイズ", res.width + " × " + res.height + " px"), infoItem("ファイルサイズ", fmtBytes(en.size)));
      if (res.format === "tga" && res.info) {
        const inf = res.info;
        meta.append(
          infoItem("TGA", (inf.compression || "") + " / " + inf.depth + "bpp / 原点 " + (inf.origin || "?")),
          infoItem("カラーマップ", inf.colormap ? "あり" : "なし")
        );
      }
    }
    function load() {
      const en = list[pos];
      const my = ++token;
      ctrl.setTitle(en.rel, "汎用画像ビューア");
      posLabel.textContent = (pos + 1) + " / " + list.length;
      footCount.textContent = (pos + 1) + " / " + list.length;
      prevBtn.disabled = pos <= 0;
      nextBtn.disabled = pos >= list.length - 1;
      baseRes = null; brightCache.clear();
      vp.setContent(null);
      clear(meta);
      clear(msg);
      msg.append(el("span", { text: "読込中…" }), el("small", { text: en.name }));
      msg.hidden = false;
      Images.decodeBlob(en.ref.blob, en.format).then(res => {
        if (closed || my !== token) return;
        baseRes = res;
        msg.hidden = true;
        vp.setContent({ source: sourceForBrightness(), width: res.width, height: res.height });
        renderMeta(en, res);
      }).catch(err => {
        if (closed || my !== token) return;
        clear(msg);
        msg.append(el("span", { text: "デコードできません" }), el("small", { text: String(err.message || err) }));
      });
    }
    prevBtn.addEventListener("click", () => { if (pos > 0) { pos--; load(); } });
    nextBtn.addEventListener("click", () => { if (pos < list.length - 1) { pos++; load(); } });
    load();
  }

  init();
})();
