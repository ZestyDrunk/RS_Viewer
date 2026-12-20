/* RS_Viewer — SD スプライトバンクビューア ページロジック */
(() => {
  "use strict";
  const { $, el, clear, fmtInt, pad, debounce, clamp } = RS.DOM;
  const TW = 220, TH = 165;

  const state = {
    entries: [], cards: [], filtered: [], activeFile: "all", query: "", page: 1, pageSize: 120,
    store: new RS.BufferStore(384 * 1024 * 1024), thumbs: null, busy: false, viewer: null, nextId: 1,
    thumbDisplay: { color: true, blend: true, rawBlend: false, shadow: true, layer: true }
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
    const opts = folder ? { directory: true, pickText: "フォルダーを選別中です…" } : { accept: ".sd", multiple: true };
    RS.UI.pickFiles(opts).then(files => {
      if (!files.length) return;
      if (state.busy) { RS.UI.toast("読み込み中です"); return; }
      let token = null;
      if (folder) {
        token = { cancelled: false };
        RS.UI.busy("フォルダー内のファイルを選別中です…", { onCancel: () => { token.cancelled = true; RS.UI.busyHide(); } });
      }
      let entries;
      try { entries = RS.Files.fromFileList(files, folder ? { exts: ["sd"], stripRootComponent: true } : undefined); }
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
    if (strict) list = list.filter(e => e.ext === "sd");
    const seen = new Set(state.entries.map(e => e.rel + "|" + e.size));
    list = list.filter(e => { const k = e.rel + "|" + e.size; if (seen.has(k)) return false; seen.add(k); return true; });
    if (!list.length) { RS.UI.busyHide(); RS.UI.toast(strict ? ".sd ファイルが見つかりません" : "読み込めるファイルがありません"); return; }

    if (!state.entries.length) { state.activeFile = "all"; state.query = ""; els.searchInput.value = ""; }
    state.busy = true;
    els.progressCard.classList.remove("rs-hidden"); els.dropzone.classList.add("rs-hidden");
    RS.UI.busyHide();
    let ok = 0, err = 0;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      els.progressFill.style.width = Math.round((i / list.length) * 100) + "%";
      els.progressLabel.textContent = "解析中: " + e.rel;
      els.progressSub.textContent = (i + 1) + " / " + list.length;
      await new Promise(r => setTimeout(r, 0));
      const entry = { id: state.nextId++, name: e.name, rel: e.rel, path: e.path, size: e.size, ref: RS.Files.entryToRef(e), model: null, error: null, thumbRenderer: null, stageRenderer: null };
      try {
        const head = new Uint8Array(await e.file.slice(0, Math.min(64, e.size)).arrayBuffer());
        const sn = RS.Sniff.detectHead(head, e.size, e.name);
        if (sn.kind !== "SD") {
          throw new Error(sn.kind === "UNKNOWN" ? "SD 形式ではありません [先頭: " + sn.headHex + "]" : sn.label + " 形式です（SD ではありません）");
        }
        const buf = await e.file.arrayBuffer();
        const model = RS.Formats.Sd540.parse({ id: entry.id, name: e.name, path: e.path, size: e.size }, buf);
        model.id = entry.id; model.ref = entry.ref; model.path = e.path; model.name = e.name; model.size = e.size;
        model.hydrate = raw => new Uint8Array(raw);
        model.buffer = null; model.u8 = null; model.view = null;
        entry.model = model; ok++;
      } catch (ex) { entry.error = String(ex.message || ex); err++; }
      state.entries.push(entry);
    }
    els.progressCard.classList.add("rs-hidden"); els.progressFill.style.width = "0%";
    state.busy = false;
    rebuildChips();
    applyFilter();
    RS.UI.toast(ok + " ファイルを追加しました" + (err ? "（エラー " + err + " 件）" : ""), err ? "info" : "success");
  }

  function clearAll() {
    if (state.viewer) state.viewer.close();
    state.thumbs.reset(); state.store.releaseAll();
    state.entries = []; state.cards = []; state.filtered = []; state.activeFile = "all"; state.query = ""; state.page = 1;
    els.searchInput.value = "";
    els.catalogSection.hidden = true; els.dropSection.hidden = false; els.dropzone.classList.remove("rs-hidden");
    clear(els.grid); clear(els.fileChips);
    RS.UI.toast("一覧をクリアしました");
  }

  function layerSummary(m) {
    const tags = [];
    if (m.info.hasBlend) tags.push("α");
    if (m.info.hasShadow) tags.push("影");
    if (m.info.hasLayer) tags.push("輪郭");
    return tags;
  }

  function rebuildChips() {
    const box = els.fileChips;
    clear(box);
    const okEntries = state.entries.filter(e => e.model);
    const totalSpr = okEntries.reduce((n, e) => n + e.model.animations.length, 0);
    const errs = state.entries.length - okEntries.length;
    box.appendChild(el("span", { class: "rs-filechips-label", text: "ファイル" }));
    const addChip = (value, label, count, isErr) => {
      const b = el("button", { class: "rs-chip rs-filechip" + (state.activeFile === value ? " is-active" : ""), type: "button" },
        label, count != null ? el("span", { class: "rs-chip-count", text: fmtInt(count) }) : null);
      if (isErr) b.title = label + "（読み込み失敗）";
      b.addEventListener("click", () => { state.activeFile = value; state.page = 1; rebuildChips(); applyFilter(); });
      box.appendChild(b);
    };
    addChip("all", "すべて", totalSpr, false);
    for (const e of state.entries) {
      if (e.model) addChip(String(e.id), e.rel, e.model.animations.length, false);
      else addChip(String(e.id), "⚠ " + e.rel, null, true);
    }
    els.summaryStats.replaceChildren(
      el("span", {}, el("span", { class: "rs-summary-strong", text: fmtInt(okEntries.length) }), " ファイル"),
      el("span", { class: "rs-stat-sep" }),
      el("span", {}, el("span", { class: "rs-summary-strong", text: fmtInt(totalSpr) }), " スプライト"),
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
      for (let i = 0; i < m.animations.length; i++) {
        if (tokens.length) {
          const nm = (m.animationNames[i] || "");
          const sz = nm.replace(/^SPR\s*/i, "").replace("x", "×");
          const hay = (e.rel + " " + e.name + " " + i + " " + pad(i, 4) + " #" + i + " " + nm + " " + sz + " " + nm.replace("x", "×")).toLowerCase();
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

  function renderCatalog() {
    els.catalogSection.hidden = false; els.dropSection.hidden = true;
    const list = state.filtered;
    const pageCount = Math.max(1, Math.ceil(list.length / state.pageSize));
    state.page = clamp(state.page, 1, pageCount);
    const start = (state.page - 1) * state.pageSize;
    const items = list.slice(start, start + state.pageSize);
    state.thumbs.reset();
    clear(els.grid);

    const activeEntry = state.activeFile !== "all" ? state.entries.find(e => String(e.id) === state.activeFile) : null;
    let emptyHTML = "該当するスプライトがありません。";
    if (activeEntry && activeEntry.error) emptyHTML = "読み込み失敗：" + activeEntry.error;
    else if (!getScopeEntries().length) emptyHTML = ".sd ファイルがありません。";

    if (!items.length) {
      els.emptyMsg.textContent = emptyHTML;
      els.emptyMsg.classList.remove("rs-hidden");
      els.resultInfo.replaceChildren(el("span", { text: "0 件" }));
      RS.UI.pager(els.pager, { page: 1, pageCount: 1, onChange: () => {} });
      return;
    }
    els.emptyMsg.classList.add("rs-hidden");
    els.resultInfo.replaceChildren(
      el("span", { text: fmtInt(list.length) + " スプライト中 " + fmtInt(start + 1) + "–" + fmtInt(Math.min(start + state.pageSize, list.length)) + " を表示" }),
      el("span", { text: "クリックで拡大表示（色 / 半透明 / α / 影 / 輪郭の切替つき）" })
    );

    const showFile = state.activeFile === "all";
    const frag = document.createDocumentFragment();
    for (let k = 0; k < items.length; k++) {
      const card = items[k], e = card.entry, m = e.model;
      const cv = el("canvas", { width: TW, height: TH });
      const nm = (m.animationNames[card.index] || "").replace(/^SPR\s*/i, "").replace("x", "×");
      const title = el("div", { class: "rs-card-title" }, el("span", { class: "rs-card-idx", text: "#" + pad(card.index, 3) }), el("span", { class: "rs-card-label", text: nm || "SPR" }));
      const meta = el("div", { class: "rs-card-meta" }, RS.UI.formatBadge("SD", "SD"), el("span", { text: m.info.bpp + "bpp" }));
      for (const t of layerSummary(m)) meta.appendChild(el("span", { class: "rs-card-note", text: "· " + t }));
      const fileEl = el("div", { class: "rs-card-file", text: showFile ? e.rel : e.name });
      const btn = el("button", { class: "rs-card", type: "button" }, el("div", { class: "rs-card-thumb" }, cv), el("div", { class: "rs-card-body" }, title, fileEl, meta));
      btn.title = e.rel + " — SPR #" + card.index + " " + (nm || "");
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
          const comp = e.thumbRenderer.compose(myCard.index, state.thumbDisplay);
          if (!cv.isConnected) return;
          if (comp.empty) RS.Pixels.drawText(cv, "空フレーム");
          else RS.Pixels.drawFit(cv.getContext("2d"), comp.canvas, TW, TH, { padding: 10, maxScale: 4 });
        } catch (err) { if (cv.isConnected) RS.Pixels.drawText(cv, "読込失敗", "#b3261e"); }
      });
    }
    els.grid.appendChild(frag);
    const pagerOpts = { page: state.page, pageCount, onChange: p => { state.page = p; renderCatalog(); window.scrollTo(0, Math.max(0, els.catalogSection.getBoundingClientRect().top + window.scrollY - 72)); } };
    RS.UI.pager(els.pager, pagerOpts);
  }

  // ---- modal viewer ------------------------------------------------------------------
  function openViewer(startPos) {
    if (state.viewer) state.viewer.close();
    const list = state.filtered;
    let pos = startPos;
    let closed = false, token = 0;
    const disp = { color: true, blend: true, rawBlend: false, shadow: true, layer: true };

    const stageCanvas = el("canvas");
    const msg = el("div", { class: "rs-viewer-msg" });
    const stage = el("div", { class: "rs-viewer-stage" }, stageCanvas, msg);
    const zoomLabel = el("span", { class: "rs-zoom-label", text: "100%" });
    const btnOut = el("button", { class: "rs-btn is-sm", type: "button", text: "−", attrs: { "aria-label": "縮小" } });
    const btnIn = el("button", { class: "rs-btn is-sm", type: "button", text: "＋", attrs: { "aria-label": "拡大" } });
    const btnFit = el("button", { class: "rs-btn is-sm", type: "button", text: "全体表示" });
    const togglesBox = el("div", { class: "rs-toggles" });
    const bar = el("div", { class: "rs-viewer-bar" },
      el("div", { class: "rs-ctrl-group" }, el("span", { class: "rs-ctrl-label", text: "ズーム" }), btnOut, zoomLabel, btnIn, btnFit),
      el("div", { class: "rs-ctrl-group" }, el("span", { class: "rs-ctrl-label", text: "レイヤー" }), togglesBox));
    const meta = el("div", { class: "rs-viewer-meta" });
    const wrap = el("div", {}, stage, bar, meta);
    const prevBtn = el("button", { class: "rs-btn is-sm", type: "button", text: "◀ 前のスプライト" });
    const nextBtn = el("button", { class: "rs-btn is-sm", type: "button", text: "次のスプライト ▶" });
    const footCount = el("span", { class: "rs-ctrl-value", text: "" });

    const ctrl = RS.UI.openModal({
      title: "", subtitle: "SD スプライトバンク", size: "lg",
      onClose: () => { closed = true; token++; if (vp) vp.destroy(); state.viewer = null; }
    });
    ctrl.body.appendChild(wrap);
    ctrl.footer.append(prevBtn, footCount, nextBtn);
    state.viewer = ctrl;

    const vp = new RS.Viewport(stageCanvas, { fitMax: 6, bg: "checker", onChange: z => { zoomLabel.textContent = Math.round(z * 100) + "%"; } });
    btnOut.addEventListener("click", () => vp.zoomStep(-1));
    btnIn.addEventListener("click", () => vp.zoomStep(1));
    btnFit.addEventListener("click", () => vp.fit());

    const TOGGLE_DEFS = [
      { key: "color", label: "色", avail: () => true },
      { key: "blend", label: "半透明", avail: m => !!(m.blendOffsets && m.blendOffsets.length) && !!(m.info.hasAlphaLayer && m.info.bpp === 16) },
      { key: "rawBlend", label: "半透明α", avail: m => !!(m.blendOffsets && m.blendOffsets.length) && !!(m.info.hasAlphaLayer && m.info.bpp === 16) },
      { key: "shadow", label: "影", avail: m => !!(m.shadowOffsets && m.shadowOffsets.length) },
      { key: "layer", label: "輪郭", avail: m => !!(m.layerOffsets && m.layerOffsets.length) }
    ];
    function buildToggles(m) {
      clear(togglesBox);
      for (const def of TOGGLE_DEFS) {
        const avail = def.avail(m);
        if (!avail) continue;
        if (def.key === "blend" && m.info.bpp !== 16) continue;
        const b = el("button", { class: "rs-toggle", type: "button", text: def.label, attrs: { "aria-pressed": disp[def.key] ? "true" : "false" } });
        b.addEventListener("click", () => {
          if (def.key === "blend") {
            const on = !(disp.blend || disp.rawBlend);
            disp.blend = on; if (!on) disp.rawBlend = false;
          } else {
            disp[def.key] = !disp[def.key];
            if (def.key === "rawBlend" && disp.rawBlend) disp.blend = true; // α表示は blend 層の描画モード
          }
          syncToggles();
          renderCurrent();
        });
        b.dataset.key = def.key;
        togglesBox.appendChild(b);
      }
      // 半透明α を押した時は 半透明 も ON のまま表示
      syncToggles();
    }
    function syncToggles() {
      togglesBox.querySelectorAll("button[data-key]").forEach(b => {
        const k = b.dataset.key;
        const on = k === "blend" ? (disp.blend || disp.rawBlend) : !!disp[k];
        b.setAttribute("aria-pressed", on ? "true" : "false");
      });
    }

    let currentEntry = null, currentIndex = 0;
    function infoItem(label, value) { return el("div", { class: "rs-viewer-info" }, el("b", { text: label + "：" }), value); }

    function renderCurrent() {
      const e = currentEntry; if (!e) return;
      const m = e.model, anm = m.animations[currentIndex];
      if (!e.stageRenderer) e.stageRenderer = new RS.Renderer.FrameRenderer(m);
      const my = token;
      let comp;
      try {
        comp = e.stageRenderer.compose(anm.sprite[0], { color: disp.color, blend: disp.blend, rawBlend: disp.rawBlend, shadow: disp.shadow, layer: disp.layer });
      } catch (err) {
        clear(msg); msg.append(el("span", { text: "表示できません" }), el("small", { text: String(err.message || err) })); msg.hidden = false; return;
      }
      if (closed || my !== token) return;
      clear(meta);
      const activeLayers = [];
      if (disp.color && comp.color && comp.color.canvas) activeLayers.push("色");
      if (disp.blend && comp.blend && comp.blend.canvas) activeLayers.push(disp.rawBlend ? "半透明(α)" : "半透明");
      if (disp.shadow && comp.shadow && comp.shadow.canvas) activeLayers.push("影");
      if (disp.layer && comp.layer && comp.layer.canvas) activeLayers.push("輪郭");
      meta.append(
        infoItem("ファイル", e.rel),
        infoItem("スプライト番号", "#" + currentIndex + " (0x" + currentIndex.toString(16).toUpperCase() + ")"),
        infoItem("表示サイズ", comp.empty ? "0 × 0" : comp.width + " × " + comp.height + " px"),
        infoItem("BPP", m.info.bpp + "bpp" + (m.info.rawBppNote ? "（" + m.info.rawBppNote + "）" : "")),
        infoItem("レイヤー", activeLayers.length ? activeLayers.join(" / ") : "なし"),
        infoItem("構成", (m.info.sections || []).join(", "))
      );
      if (comp.empty) {
        clear(msg); msg.append(el("span", { text: "空フレームです" })); msg.hidden = false;
        vp.setContent(null);
      } else {
        msg.hidden = true;
        vp.setContent({ source: comp.canvas, width: comp.canvas.width, height: comp.canvas.height });
      }
    }

    async function load() {
      const card = list[pos];
      if (!card) return;
      const e = card.entry, m = e.model;
      const my = ++token;
      currentEntry = null;
      ctrl.setTitle("#" + pad(card.index, 3) + "  " + (m.animationNames[card.index] || "SPR"), e.rel);
      footCount.textContent = (pos + 1) + " / " + list.length;
      prevBtn.disabled = pos <= 0;
      nextBtn.disabled = pos >= list.length - 1;
      vp.setContent(null);
      clear(meta); clear(msg); msg.append(el("span", { text: "読込中…" })); msg.hidden = false;
      try {
        await state.store.ensure(m);
        if (closed || my !== token) return;
        currentEntry = e; currentIndex = card.index;
        buildToggles(m);
        renderCurrent();
      } catch (err) {
        if (closed || my !== token) return;
        clear(msg); msg.append(el("span", { text: "読込失敗" }), el("small", { text: String(err.message || err) }));
      }
    }
    prevBtn.addEventListener("click", () => { if (pos > 0) { pos--; load(); } });
    nextBtn.addEventListener("click", () => { if (pos < list.length - 1) { pos++; load(); } });
    load();
  }

  init();
})();
