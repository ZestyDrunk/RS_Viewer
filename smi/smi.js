/* RS_Viewer — SMI 画像バンクビューア ページロジック */
(() => {
  "use strict";
  const { $, el, clear, fmtBytes, fmtInt, pad, debounce, clamp } = RS.DOM;
  const TW = 200, TH = 160;

  const state = {
    entries: [], cards: [], filtered: [], activeFile: "all", query: "", page: 1, pageSize: 120,
    store: new RS.BufferStore(384 * 1024 * 1024), thumbs: null, busy: false, viewer: null, nextId: 1
  };
  const els = {};

  function init() {
    ["dropSection", "dropzone", "btnPick", "btnPickFolder", "progressCard", "progressLabel", "progressSub", "progressFill",
     "catalogSection", "summaryStats", "btnAdd", "btnAddFolder", "btnClear", "fileChips", "searchInput", "pageSizeSelect",
     "resultInfo", "grid", "emptyMsg", "pager"].forEach(id => { els[id] = $(id); });
    state.thumbs = new RS.Thumbs();

    els.btnPick.addEventListener("click", () => pick(false));
    els.btnPickFolder.addEventListener("click", () => pick(true));
    els.btnAdd.addEventListener("click", () => pick(false));
    els.btnAddFolder.addEventListener("click", () => pick(true));
    els.btnClear.addEventListener("click", clearAll);
    els.searchInput.addEventListener("input", debounce(() => { state.query = els.searchInput.value; state.page = 1; applyFilter(); }, 140));
    els.pageSizeSelect.addEventListener("change", () => { state.pageSize = parseInt(els.pageSizeSelect.value, 10) || 120; state.page = 1; renderCatalog(); });
    RS.UI.wireDrop(els.dropzone, handleDrop);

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
    const opts = folder ? { directory: true, pickText: "フォルダーを選別中です…" } : { accept: ".smi", multiple: true };
    RS.UI.pickFiles(opts).then(files => {
      if (!files.length) return;
      if (state.busy) { RS.UI.toast("読み込み中です"); return; }
      let token = null;
      if (folder) {
        token = { cancelled: false };
        RS.UI.busy("フォルダー内のファイルを選別中です…", { onCancel: () => { token.cancelled = true; RS.UI.busyHide(); } });
      }
      let entries;
      try { entries = RS.Files.fromFileList(files, folder ? { exts: ["smi"], stripRootComponent: true } : undefined); }
      catch (ex) { RS.UI.busyHide(); RS.UI.toast("読み込めません: " + (ex.message || ex), "error"); return; }
      if (token && token.cancelled) return;
      loadEntries(entries, folder);
    });
  }

  async function handleDrop(dt) {
    if (state.busy || RS.UI.isPicking()) { RS.UI.toast("読み込み中です"); return; }
    const entries = await RS.Files.collectFromDrop(dt);
    const strict = entries.some(e => e.path.indexOf("/") >= 0);
    loadEntries(entries, strict);
  }

  async function loadEntries(rawEntries, strict) {
    if (state.busy) { RS.UI.busyHide(); RS.UI.toast("読み込み中です"); return; }
    let list = rawEntries;
    if (strict) list = list.filter(e => e.ext === "smi");
    const seen = new Set(state.entries.map(e => e.rel + "|" + e.size));
    list = list.filter(e => { const k = e.rel + "|" + e.size; if (seen.has(k)) return false; seen.add(k); return true; });
    if (!list.length) { RS.UI.busyHide(); RS.UI.toast(strict ? ".smi ファイルが見つかりません" : "読み込めるファイルがありません"); return; }

    if (!state.entries.length) { state.activeFile = "all"; state.query = ""; els.searchInput.value = ""; }
    state.busy = true;
    showProgress(true);
    RS.UI.busyHide();
    let ok = 0, err = 0, added = 0;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      setProgress(i / list.length, "解析中: " + e.rel, (i + 1) + " / " + list.length);
      await new Promise(r => setTimeout(r, 0));
      const entry = { id: state.nextId++, name: e.name, rel: e.rel, path: e.path, size: e.size, ref: RS.Files.entryToRef(e), model: null, error: null, thumbRenderer: null, stageRenderer: null };
      try {
        const head = new Uint8Array(await e.file.slice(0, Math.min(64, e.size)).arrayBuffer());
        const sn = RS.Sniff.detectHead(head, e.size, e.name);
        if (sn.kind !== "SMI") {
          throw new Error(sn.kind === "UNKNOWN" ? "SMI 形式ではありません [先頭: " + sn.headHex + "]" : sn.label + " 形式です（SMI ではありません）");
        }
        const buf = await e.file.arrayBuffer();
        const model = RS.Formats.Smi.parse({ id: entry.id, name: e.name, path: e.path, size: e.size }, buf);
        model.id = entry.id; model.ref = entry.ref; model.path = e.path; model.name = e.name; model.size = e.size;
        model.hydrate = raw => new Uint8Array(raw);
        model.buffer = null; model.u8 = null; model.view = null;
        entry.model = model; ok++; added++;
      } catch (ex) { entry.error = String(ex.message || ex); err++; }
      state.entries.push(entry);
    }
    setProgress(1, "完了", "");
    showProgress(false);
    state.busy = false;
    rebuildChips();
    if (added || !state.entries.some(e => e.model)) { /* keep filter */ }
    applyFilter();
    RS.UI.toast(ok + " ファイルを追加しました" + (err ? "（エラー " + err + " 件）" : ""), err ? "info" : "success");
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
    if (state.viewer) state.viewer.close();
    state.thumbs.reset();
    state.store.releaseAll();
    state.entries = []; state.cards = []; state.filtered = []; state.activeFile = "all"; state.query = ""; state.page = 1;
    els.searchInput.value = "";
    els.catalogSection.hidden = true; els.dropSection.hidden = false; els.dropzone.classList.remove("rs-hidden");
    clear(els.grid); clear(els.fileChips);
    RS.UI.toast("一覧をクリアしました");
  }

  function rebuildChips() {
    const box = els.fileChips;
    clear(box);
    const okEntries = state.entries.filter(e => e.model);
    const totalImgs = okEntries.reduce((n, e) => n + e.model.animations.length, 0);
    const errs = state.entries.length - okEntries.length;
    box.appendChild(el("span", { class: "rs-filechips-label", text: "ファイル" }));
    const addChip = (value, label, count, isErr) => {
      const b = el("button", { class: "rs-chip rs-filechip" + (state.activeFile === value ? " is-active" : ""), type: "button" },
        label, count != null ? el("span", { class: "rs-chip-count", text: fmtInt(count) }) : null);
      if (isErr) b.title = label + "（読み込み失敗）";
      b.addEventListener("click", () => { state.activeFile = value; state.page = 1; rebuildChips(); applyFilter(); });
      box.appendChild(b);
    };
    addChip("all", "すべて", totalImgs, false);
    for (const e of state.entries) {
      if (e.model) addChip(String(e.id), e.rel, e.model.animations.length, false);
      else addChip(String(e.id), "⚠ " + e.rel, null, true);
    }
    els.summaryStats.replaceChildren(
      el("span", {}, el("span", { class: "rs-summary-strong", text: fmtInt(okEntries.length) }), " ファイル"),
      el("span", { class: "rs-stat-sep" }),
      el("span", {}, el("span", { class: "rs-summary-strong", text: fmtInt(totalImgs) }), " 画像"),
      el("span", { class: "rs-stat-sep" }),
      el("span", { text: errs ? "読み込み失敗 " + errs + " 件" : "エラーなし" })
    );
  }

  function getScopeEntries() {
    return state.entries.filter(e => e.model && (state.activeFile === "all" || String(e.id) === state.activeFile));
  }

  function applyFilter() {
    const q = state.query.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const cards = [];
    for (const e of getScopeEntries()) {
      const m = e.model;
      const names = m.animationNames || [];
      for (let i = 0; i < m.animations.length; i++) {
        if (tokens.length) {
          const anm = m.animations[i];
          const hay = (e.rel + " " + e.name + " " + i + " " + pad(i, 4) + " #" + i + " " + (names[i] || "") + " " + (anm.sourceName || "")).toLowerCase();
          if (!tokens.every(t => hay.indexOf(t) >= 0)) continue;
        }
        cards.push({ entry: e, index: i });
      }
    }
    state.cards = cards;
    state.filtered = cards;
    state.page = 1;
    renderCatalog();
  }

  function drawCardThumb(cv, comp) {
    const g = cv.getContext("2d");
    if (comp.empty) { RS.Pixels.drawText(cv, "画像なし"); return; }
    g.clearRect(0, 0, cv.width, cv.height);
    RS.Pixels.drawFit(g, comp.canvas, cv.width, cv.height, { padding: 10, maxScale: 8 });
  }

  function renderCatalog(scrollTop) {
    els.catalogSection.hidden = false; els.dropSection.hidden = true;
    const list = state.filtered;
    const pageCount = Math.max(1, Math.ceil(list.length / state.pageSize));
    state.page = clamp(state.page, 1, pageCount);
    const start = (state.page - 1) * state.pageSize;
    const items = list.slice(start, start + state.pageSize);

    state.thumbs.reset();
    clear(els.grid);
    const activeEntry = state.activeFile !== "all" ? state.entries.find(e => String(e.id) === state.activeFile) : null;
    let emptyHTML = "該当する画像がありません。";
    if (activeEntry && activeEntry.error) emptyHTML = "読み込み失敗：" + activeEntry.error;
    else if (!getScopeEntries().length) emptyHTML = ".smi ファイルがありません。";

    if (!items.length) {
      els.emptyMsg.textContent = emptyHTML;
      els.emptyMsg.classList.remove("rs-hidden");
      els.resultInfo.replaceChildren(el("span", { text: "0 件" }));
      RS.UI.pager(els.pager, { page: 1, pageCount: 1, onChange: () => {} });
      return;
    }
    els.emptyMsg.classList.add("rs-hidden");
    els.resultInfo.replaceChildren(
      el("span", { text: fmtInt(list.length) + " 枚中 " + fmtInt(start + 1) + "–" + fmtInt(Math.min(start + state.pageSize, list.length)) + " を表示" }),
      el("span", { text: "画像をクリックすると拡大表示します" })
    );

    const showFile = state.activeFile === "all";
    const frag = document.createDocumentFragment();
    for (let k = 0; k < items.length; k++) {
      const card = items[k], e = card.entry, m = e.model, anm = m.animations[card.index];
      const cv = el("canvas", { width: TW, height: TH });
      const title = el("div", { class: "rs-card-title" }, el("span", { class: "rs-card-idx", text: "#" + pad(card.index, 4) }),
        el("span", { class: "rs-card-label", text: (m.animationNames[card.index] || "SPR").replace("SPR ", "") }));
      const fileEl = el("div", { class: "rs-card-file", text: anm.sourceName || (showFile ? e.rel : e.name) });
      const meta = el("div", { class: "rs-card-meta" },
        RS.UI.formatBadge("SMI", "SMI"),
        el("span", { text: m.info.bpp + "bpp" })
      );
      if (showFile) meta.appendChild(el("span", { class: "rs-card-note", text: e.name }));
      const btn = el("button", { class: "rs-card", type: "button" }, el("div", { class: "rs-card-thumb" }, cv), el("div", { class: "rs-card-body" }, title, fileEl, meta));
      btn.title = e.rel + " — #" + card.index + " " + (m.animationNames[card.index] || "") + (anm.sourceName ? "\n元名: " + anm.sourceName : "");
      const absPos = start + k;
      btn.addEventListener("click", () => openViewer(absPos));
      frag.appendChild(btn);
      const myCard = card;
      state.thumbs.observe(btn, async () => {
        if (cv.dataset.done) return;
        cv.dataset.done = "1";
        try {
          await state.store.ensure(m);
          if (!e.thumbRenderer) e.thumbRenderer = new RS.Renderer.FrameRenderer(m);
          const comp = e.thumbRenderer.compose(m.animations[myCard.index].sprite[0], { color: true, blend: false, shadow: false, layer: false });
          if (cv.isConnected) drawCardThumb(cv, comp);
        } catch (err) { if (cv.isConnected) RS.Pixels.drawText(cv, "読込失敗", "#b3261e"); }
      });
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

  // ---- modal viewer ------------------------------------------------------------------
  function openViewer(startPos) {
    if (state.viewer) state.viewer.close();
    const list = state.filtered;
    let pos = startPos;
    let closed = false, token = 0;

    const stageCanvas = el("canvas");
    const msg = el("div", { class: "rs-viewer-msg" });
    const stage = el("div", { class: "rs-viewer-stage" }, stageCanvas, msg);
    const zoomLabel = el("span", { class: "rs-zoom-label", text: "100%" });
    const btnOut = el("button", { class: "rs-btn is-sm", type: "button", text: "−", attrs: { "aria-label": "縮小" } });
    const btnIn = el("button", { class: "rs-btn is-sm", type: "button", text: "＋", attrs: { "aria-label": "拡大" } });
    const btnFit = el("button", { class: "rs-btn is-sm", type: "button", text: "全体表示" });
    const barInfo = el("span", { class: "rs-ctrl-label", text: "" });
    const bar = el("div", { class: "rs-viewer-bar" },
      el("div", { class: "rs-ctrl-group" }, el("span", { class: "rs-ctrl-label", text: "ズーム" }), btnOut, zoomLabel, btnIn, btnFit), barInfo);
    const meta = el("div", { class: "rs-viewer-meta" });
    const wrap = el("div", {}, stage, bar, meta);
    const prevBtn = el("button", { class: "rs-btn is-sm", type: "button", text: "◀ 前の画像" });
    const nextBtn = el("button", { class: "rs-btn is-sm", type: "button", text: "次の画像 ▶" });
    const footCount = el("span", { class: "rs-ctrl-value", text: "" });

    const ctrl = RS.UI.openModal({
      title: "", subtitle: "SMI 画像バンク", size: "lg",
      onClose: () => { closed = true; token++; if (vp) vp.destroy(); state.viewer = null; }
    });
    ctrl.body.appendChild(wrap);
    ctrl.footer.append(prevBtn, footCount, nextBtn);
    state.viewer = ctrl;

    const vp = new RS.Viewport(stageCanvas, {
      fitMax: 10, bg: "checker",
      onChange: z => { zoomLabel.textContent = Math.round(z * 100) + "%"; }
    });
    btnOut.addEventListener("click", () => vp.zoomStep(-1));
    btnIn.addEventListener("click", () => vp.zoomStep(1));
    btnFit.addEventListener("click", () => vp.fit());

    function infoItem(label, value) { return el("div", { class: "rs-viewer-info" }, el("b", { text: label + "：" }), value); }

    async function load() {
      const card = list[pos];
      if (!card) return;
      const e = card.entry, m = e.model, anm = m.animations[card.index];
      const my = ++token;
      ctrl.setTitle("#" + pad(card.index, 4) + (m.animationNames[card.index] ? "  " + m.animationNames[card.index] : ""), e.rel + (anm.sourceName ? " / " + anm.sourceName : ""));
      barInfo.textContent = "SPR " + (m.animationNames[card.index] || "").replace("SPR ", "");
      footCount.textContent = (pos + 1) + " / " + list.length;
      prevBtn.disabled = pos <= 0;
      nextBtn.disabled = pos >= list.length - 1;
      vp.setContent(null);
      clear(meta);
      clear(msg);
      msg.append(el("span", { text: "読込中…" }));
      msg.hidden = false;
      try {
        await state.store.ensure(m);
        if (closed || my !== token) return;
        if (!e.stageRenderer) e.stageRenderer = new RS.Renderer.FrameRenderer(m);
        const comp = e.stageRenderer.compose(anm.sprite[0], { color: true, blend: false, shadow: false, layer: false });
        clear(meta);
        meta.append(
          infoItem("ファイル", e.rel),
          infoItem("画像番号", "#" + card.index + " (0x" + card.index.toString(16).toUpperCase() + ")"),
          infoItem("サイズ", (comp.empty ? "0 × 0" : comp.width + " × " + comp.height + " px")),
          infoItem("BPP", m.info.bpp + "bpp" + (m.info.rawBppNote ? "（" + m.info.rawBppNote + "）" : "")),
          infoItem("元ファイル名", anm.sourceName || "（記載なし）"),
          infoItem("SMI 仕様", m.format.detail)
        );
        if (comp.empty) {
          clear(msg); msg.append(el("span", { text: "画像データがありません" })); msg.hidden = false;
          vp.setContent(null);
        } else {
          msg.hidden = true;
          vp.setContent({ source: comp.canvas, width: comp.canvas.width, height: comp.canvas.height });
        }
      } catch (err) {
        if (closed || my !== token) return;
        clear(msg); msg.append(el("span", { text: "表示できません" }), el("small", { text: String(err.message || err) }));
      }
    }
    prevBtn.addEventListener("click", () => { if (pos > 0) { pos--; load(); } });
    nextBtn.addEventListener("click", () => { if (pos < list.length - 1) { pos++; load(); } });
    load();
  }

  init();
})();
