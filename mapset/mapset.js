/* RS_Viewer — MapSet ビューア ページロジック
   素材: .mpr (64x32 RGB555 タイル) / .rso (固定オブジェクト) / .rfo (自由オブジェクト) / .rbd (建物)
   閲覧専用: 画像の書き換え・保存は行わない。 */
(() => {
  "use strict";
  const { $, el, clear, fmtBytes, fmtInt, pad, debounce, clamp } = RS.DOM;
  const ALLOWED = ["mpr", "rso", "rfo", "rbd"];
  const TYPE_INFO = {
    rbd: { label: "建物", short: "建物", badge: "RBD", order: 0 },
    rso: { label: "固定オブジェクト", short: "固定", badge: "RSO", order: 1 },
    rfo: { label: "自由オブジェクト", short: "自由", badge: "RFO", order: 2 },
    mpr: { label: "タイル", short: "タイル", badge: "MPR", order: 3 }
  };
  const els = {};
  const state = {
    entries: [], nextId: 1,
    groups: [], activeGroupKey: null,
    items: [], filtered: [], typeCounts: {},
    selectedKey: null,
    page: 1, pageSize: 28, typeFilter: "all", query: "",
    busy: false,
    thumbs: null, viewport: null,
    previewItem: null, previewFrame: 0, previewToken: 0, previewModel: null,
    autoPlay: true, playing: false, playTimer: null,
    modelCache: new Map()
  };

  function init() {
    ["dropSection", "dropzone", "btnPick", "btnPickFolder", "catalogSection", "summaryStats",
     "btnAdd", "btnAddFolder", "btnClear", "folderChips", "btnFolderPrev", "btnFolderNext", "searchInput", "typeChips", "pageSizeSelect",
     "resultInfo", "pagerTop", "thumbGrid", "emptyMsg", "pager",
     "previewBadges", "previewName", "btnPrevItem", "btnNextItem", "itemPos",
     "previewWrap", "previewCanvas", "previewMsg", "btnZoomOut", "btnZoomIn", "btnZoomFit", "btnZoomOne",
     "zoomLabel", "frameGroup", "btnPrevFrame", "framePos", "btnNextFrame", "btnPlay", "bgSelect", "previewInfo"
    ].forEach(id => { els[id] = $(id); });

    state.thumbs = new RS.Thumbs();
    state.viewport = new RS.Viewport(els.previewCanvas, {
      wrap: els.previewWrap, fitMax: 32, fitPad: 0.94, smooth: false, bg: "checker",
      onChange: z => { els.zoomLabel.textContent = Math.round(z * 100) + "%"; }
    });

    els.btnPick.addEventListener("click", pickFiles);
    els.btnPickFolder.addEventListener("click", pickFolder);
    els.btnAdd.addEventListener("click", pickFiles);
    els.btnAddFolder.addEventListener("click", pickFolder);
    els.btnClear.addEventListener("click", clearAll);
    els.btnFolderPrev.addEventListener("click", () => scrollFolderChips(-1));
    els.btnFolderNext.addEventListener("click", () => scrollFolderChips(1));
    els.folderChips.addEventListener("scroll", syncFolderChipsScroll, { passive: true });
    window.addEventListener("resize", debounce(() => {
      const active = els.folderChips.querySelector(".rs-chip.is-active");
      if (active) ensureFolderChipVisible(active);
      syncFolderChipsScroll();
    }, 120));
    els.searchInput.addEventListener("input", debounce(() => {
      state.query = els.searchInput.value;
      state.page = 1;
      applyFilter({ forceFirst: true });
    }, 140));
    els.pageSizeSelect.addEventListener("change", () => {
      state.pageSize = parseInt(els.pageSizeSelect.value, 10) || 28;
      const idx = state.filtered.findIndex(it => it.key === state.selectedKey);
      state.page = idx >= 0 ? Math.floor(idx / state.pageSize) + 1 : 1;
      renderList();
      keepSelectionOnPage();
    });
    els.btnPrevItem.addEventListener("click", () => stepPreview(-1));
    els.btnNextItem.addEventListener("click", () => stepPreview(1));
    els.btnZoomOut.addEventListener("click", () => { if (state.viewport.content) state.viewport.zoomStep(-1); });
    els.btnZoomIn.addEventListener("click", () => { if (state.viewport.content) state.viewport.zoomStep(1); });
    els.btnZoomFit.addEventListener("click", () => { if (state.viewport.content) state.viewport.fit(); });
    els.btnZoomOne.addEventListener("click", zoomOne);
    els.bgSelect.addEventListener("change", () => state.viewport.setBackground(els.bgSelect.value));
    els.btnPrevFrame.addEventListener("click", () => stepFrame(-1));
    els.btnNextFrame.addEventListener("click", () => stepFrame(1));
    els.btnPlay.addEventListener("click", () => {
      const model = state.previewModel;
      if (!model || model.imageCount <= 1) return;
      if (state.playing) stopPlayback(true);
      else startPlayback(true);
    });

    RS.UI.wireDrop(els.dropzone, handleDrop);
    RS.Handoff.purgeOld();
    RS.Handoff.takeFromLocation().then(value => {
      if (!value || !value.files || !value.files.length) return;
      const entries = value.files.map(f => ({
        file: RS.Files.fileFromBuffer(f.name, f.buffer), name: f.name,
        path: f.path || f.name, rel: f.rel || f.path || f.name,
        size: f.buffer.byteLength, ext: RS.Files.extOf(f.name)
      }));
      addEntries(entries);
    });
  }

  function extAllowed(ext) { return ALLOWED.indexOf(String(ext || "").toLowerCase()) >= 0; }

  async function ensureEntryFile(entry) {
    if (entry.file) return entry.file;
    if (entry._file) return entry._file;
    const f = await RS.Files.ensureFile(entry);
    if (!f) throw new Error("ファイルを開けません");
    entry._file = f; entry.file = f; entry.size = f.size;
    return f;
  }

  // ---------------- entries / groups ----------------
  function canonRoot(s) { return /^mapset2$/i.test(s) ? "Mapset2" : "Mapset"; }

  function groupInfoForRel(rel) {
    const seg = String(rel || "").split("/").filter(Boolean);
    for (let i = 0; i <= seg.length - 3; i++) {
      if (/^mapset2?$/i.test(seg[i])) {
        const root = canonRoot(seg[i]); const map = seg[i + 1];
        const label = root + " / " + map;
        return { key: label, label, order: root === "Mapset2" ? 1 : 0, map };
      }
    }
    const subIdx = seg.findIndex(s => /^(objects|buildings)$/i.test(s));
    if (subIdx >= 1) {
      const map = seg[subIdx - 1];
      return { key: map, label: map, order: 0, map };
    }
    if (seg.length >= 2 && /^tile\.mpr$/i.test(seg[seg.length - 1])) {
      const map = seg[seg.length - 2];
      return { key: map, label: map, order: 0, map };
    }
    if (seg.length <= 1) return { key: "__files__", label: "選択ファイル", order: 9, map: "選択ファイル" };
    const dir = seg.slice(0, -1).join(" / ");
    return { key: dir, label: dir, order: 5, map: seg[seg.length - 2] };
  }

  function normalizeInputEntries(rawEntries) {
    const out = [];
    for (const e of rawEntries || []) {
      const name = e.name || RS.Bin.baseName(e.path || "") || "";
      const ext = RS.Files.extOf(name);
      if (!extAllowed(ext)) continue;
      const rel = RS.Files.norm(e.rel || e.path || name);
      out.push({
        id: state.nextId++, name, rel, path: RS.Files.norm(e.path || rel),
        size: e.size == null ? null : e.size, ext,
        file: e.file || null, handle: e.handle || null,
        _file: null, _mpr: null, error: null
      });
    }
    return out;
  }

  function rebuildGroups() {
    const map = new Map();
    for (const e of state.entries) {
      const gi = groupInfoForRel(e.rel);
      let g = map.get(gi.key);
      if (!g) { g = Object.assign({}, gi, { entries: [] }); map.set(gi.key, g); }
      g.entries.push(e);
    }
    const groups = Array.from(map.values());
    for (const g of groups) {
      g.typeCounts = { rbd: 0, rso: 0, rfo: 0, mpr: 0 };
      g.itemCount = 0;
      for (const e of g.entries) {
        if (e.error) continue;
        if (e.ext === "mpr") {
          const n = e._mpr ? e._mpr.count : 0;
          g.typeCounts.mpr += n; g.itemCount += n;
        } else if (TYPE_INFO[e.ext]) {
          g.typeCounts[e.ext]++; g.itemCount++;
        }
      }
    }
    state.groups = groups.filter(g => g.itemCount > 0).sort((a, b) =>
      (a.order - b.order) || a.label.localeCompare(b.label, "ja", { numeric: true }));
  }

  function renderSummary() {
    let files = 0, items = 0;
    for (const g of state.groups) { items += g.itemCount; files += g.entries.filter(e => !e.error).length; }
    els.summaryStats.replaceChildren(
      el("span", {}, el("span", { class: "rs-summary-strong", text: fmtInt(state.groups.length) }), " フォルダー"),
      el("span", { class: "rs-stat-sep" }),
      el("span", {}, el("span", { class: "rs-summary-strong", text: fmtInt(files) }), " ファイル"),
      el("span", { class: "rs-stat-sep" }),
      el("span", {}, el("span", { class: "rs-summary-strong", text: fmtInt(items) }), " 素材")
    );
  }

  function rebuildFolderChips() {
    clear(els.folderChips);
    for (const g of state.groups) {
      const b = el("button", {
        class: "rs-chip" + (g.key === state.activeGroupKey ? " is-active" : ""),
        type: "button", title: g.label + "（" + fmtInt(g.itemCount) + " 素材）",
        attrs: { "aria-pressed": g.key === state.activeGroupKey ? "true" : "false" }
      }, g.label, el("span", { class: "rs-chip-count", text: fmtInt(g.itemCount) }));
      b.addEventListener("click", () => { if (g.key !== state.activeGroupKey) selectGroup(g.key, { resetTools: true }); });
      els.folderChips.appendChild(b);
    }
    const active = els.folderChips.querySelector(".rs-chip.is-active");
    if (active) ensureFolderChipVisible(active);
    syncFolderChipsScroll();
  }

  // 選択中のフォルダーチップが横スクロール領域の外なら見える位置へ寄せる
  function ensureFolderChipVisible(btn) {
    const strip = els.folderChips, sr = strip.getBoundingClientRect(), br = btn.getBoundingClientRect();
    if (!sr.width || !br.width) return;
    const pad = 8;
    if (br.left < sr.left + pad) strip.scrollLeft -= (sr.left + pad - br.left);
    else if (br.right > sr.right - pad) strip.scrollLeft += (br.right - (sr.right - pad));
  }
  // 横スクロールが必要なときだけ ◀ ▶ を表示し、端で disabled にする
  function syncFolderChipsScroll() {
    const strip = els.folderChips;
    const max = Math.max(0, strip.scrollWidth - strip.clientWidth);
    const overflow = max > 1;
    if (els.btnFolderPrev.hidden !== !overflow) els.btnFolderPrev.hidden = !overflow;
    if (els.btnFolderNext.hidden !== !overflow) els.btnFolderNext.hidden = !overflow;
    if (!overflow) return;
    const atStart = strip.scrollLeft <= 1, atEnd = strip.scrollLeft >= max - 1;
    if (els.btnFolderPrev.disabled !== atStart) els.btnFolderPrev.disabled = atStart;
    if (els.btnFolderNext.disabled !== atEnd) els.btnFolderNext.disabled = atEnd;
  }
  function scrollFolderChips(delta) {
    const strip = els.folderChips;
    const step = Math.max(160, Math.round(strip.clientWidth * 0.8));
    try { strip.scrollBy({ left: delta * step, behavior: "smooth" }); }
    catch (e) { strip.scrollLeft += delta * step; }
  }

  async function addEntries(rawEntries) {
    if (state.busy || RS.UI.isPicking()) { RS.UI.busyHide(); RS.UI.toast("読み込み中です"); return; }
    const seen = new Set(state.entries.map(e => e.rel));
    const list = normalizeInputEntries(rawEntries).filter(e => {
      if (seen.has(e.rel)) return false;
      seen.add(e.rel); return true;
    });
    if (!list.length) { RS.UI.busyHide(); RS.UI.toast("追加できる MapSet 素材がありません", "info"); return; }

    state.busy = true;
    RS.UI.busyHide();
    const mprs = list.filter(e => e.ext === "mpr");
    if (mprs.length) RS.UI.busy("MapSet 素材を確認中です…", { sub: "0 / " + mprs.length + " ファイル" });
    let invalid = 0;
    for (let i = 0; i < mprs.length; i++) {
      const e = mprs[i];
      try {
        const file = await ensureEntryFile(e);
        e._mpr = await RS.MapSetFmt.readMprHeader(RS.Files.makeRef(file, file.size));
      } catch (ex) { e.error = String(ex.message || ex); invalid++; }
      if (i % 4 === 0 || i === mprs.length - 1) {
        RS.UI.busy("MapSet 素材を確認中です…", { sub: (i + 1) + " / " + mprs.length + " ファイル" });
        await RS.UI.nextPaint();
      }
    }
    const added = list.filter(e => !e.error);
    if (!added.length) { state.busy = false; RS.UI.busyHide(); RS.UI.toast("読み込める MapSet 素材がありません", "info"); return; }
    for (const e of added) state.entries.push(e);
    state.busy = false;
    RS.UI.busyHide();

    els.dropSection.hidden = true; els.dropzone.classList.add("rs-hidden");
    els.catalogSection.hidden = false;
    const prevActive = state.activeGroupKey;
    rebuildGroups();
    renderSummary();
    rebuildFolderChips();
    await RS.UI.nextPaint();
    await RS.UI.nextPaint();

    if (prevActive && state.groups.some(g => g.key === prevActive)) {
      state.activeGroupKey = prevActive;
      buildGroupItems(prevActive);
      rebuildFolderChips();
      rebuildTypeChips();
      applyFilter({ keepSelection: true });
    } else if (state.groups.length) {
      await selectGroup(state.groups[0].key, { resetTools: true });
    }
    if (invalid) RS.UI.toast("一部の .mpr を読み込めませんでした（" + invalid + " 件）", "info");
    RS.UI.toast(fmtInt(added.length) + " ファイルを追加しました", "success");
  }

  function pickFiles() {
    if (state.busy || RS.UI.isPicking()) { RS.UI.toast("読み込み中です"); return; }
    RS.UI.pickFiles({ accept: ".mpr,.rso,.rfo,.rbd", multiple: true }).then(files => {
      if (files.length) addEntries(RS.Files.fromFileList(files));
    });
  }

  function pickFolder() {
    if (state.busy || RS.UI.isPicking()) { RS.UI.toast("読み込み中です"); return; }
    RS.UI.pickFolder({
      id: "rs_mapset_folder", exts: ALLOWED, lazySize: true, prefixName: true,
      pickText: "フォルダーを選別中です…", noteText: "大量のファイルがある場合、内部処理でフリーズしたように見えますが処理中です。少しお待ちください"
    }).then(res => {
      if (res.cancelled) return;
      addEntries(res.entries);
    });
  }

  async function collectDropFiltered(dt) {
    const items = dt && dt.items ? Array.from(dt.items) : [];
    const roots = [];
    for (const it of items) {
      if (it.kind !== "file") continue;
      const en = it.webkitGetAsEntry ? it.webkitGetAsEntry() : null;
      if (en) roots.push(en);
    }
    if (!roots.length) return RS.Files.fromFileList((dt && dt.files) || []);
    const out = [];
    async function walk(en) {
      if (en.isFile) {
        const ext = RS.Files.extOf(en.name);
        if (!extAllowed(ext)) return;
        try {
          const f = await new Promise((res, rej) => en.file(res, rej));
          const path = RS.Files.norm(en.fullPath || f.name);
          out.push({ file: f, name: f.name, path, rel: path, size: f.size, ext });
        } catch (e) { /* skip unreadable */ }
      } else if (en.isDirectory) {
        const reader = en.createReader();
        for (;;) {
          const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          if (!batch || !batch.length) break;
          for (const k of batch) await walk(k);
        }
      }
    }
    for (const r of roots) await walk(r);
    return out;
  }

  async function handleDrop(dt) {
    if (state.busy || RS.UI.isPicking()) { RS.UI.toast("読み込み中です"); return; }
    RS.UI.busy("ドロップされたファイルを確認中です…");
    try {
      const entries = await collectDropFiltered(dt);
      RS.UI.busyHide();
      if (entries.length) addEntries(entries);
      else RS.UI.toast("対象ファイルがありません（.mpr / .rso / .rfo / .rbd）", "info");
    } catch (ex) { RS.UI.busyHide(); RS.UI.toast("読み込めません: " + (ex.message || ex), "error"); }
  }

  function clearAll() {
    state.entries = []; state.groups = []; state.activeGroupKey = null;
    state.items = []; state.filtered = []; state.typeCounts = {};
    state.selectedKey = null; state.page = 1; state.typeFilter = "all"; state.query = "";
    state.modelCache.clear(); state.previewToken++;
    clearPlayTimer(); state.playing = false; state.previewItem = null; state.previewModel = null;
    updatePlayButton();
    state.thumbs.reset();
    state.viewport.setContent(null);
    els.searchInput.value = "";
    els.catalogSection.hidden = true; els.dropSection.hidden = false; els.dropzone.classList.remove("rs-hidden");
    clear(els.folderChips); clear(els.typeChips); clear(els.thumbGrid); clear(els.previewBadges);
    clear(els.previewInfo); els.previewMsg.hidden = true;
    els.previewName.textContent = "素材を選択してください";
    els.frameGroup.hidden = true; els.zoomLabel.textContent = "100%";
    els.summaryStats.replaceChildren();
    RS.UI.toast("一覧をクリアしました");
  }

  // ---------------- group / list ----------------
  function buildGroupItems(key) {
    const g = state.groups.find(x => x.key === key);
    if (!g) { state.items = []; return; }
    const ents = g.entries.filter(e => !e.error).slice().sort((a, b) =>
      (TYPE_INFO[a.ext].order - TYPE_INFO[b.ext].order) || a.rel.localeCompare(b.rel, "ja", { numeric: true }));
    const items = [];
    for (const e of ents) {
      if (e.ext === "mpr") {
        const h = e._mpr; if (!h) continue;
        for (let i = 0; i < h.count; i++) {
          const idx = pad(i, 4);
          items.push({
            key: "m:" + e.id + ":" + i, entry: e, type: "mpr", typeLabel: "タイル", shortLabel: "#" + idx,
            tileIndex: i, width: h.width, height: h.height,
            hay: (e.rel + " " + e.name + " タイル tile mpr #" + i + " " + idx + " " + i).toLowerCase()
          });
        }
      } else if (TYPE_INFO[e.ext]) {
        const ti = TYPE_INFO[e.ext];
        items.push({
          key: "o:" + e.id, entry: e, type: e.ext, typeLabel: ti.label, shortLabel: ti.short,
          hay: (e.rel + " " + e.name + " " + ti.label + " " + ti.badge + " " + e.ext).toLowerCase()
        });
      }
    }
    state.items = items;
    state.typeCounts = { rbd: 0, rso: 0, rfo: 0, mpr: 0 };
    for (const it of items) state.typeCounts[it.type]++;
  }

  function rebuildTypeChips() {
    clear(els.typeChips);
    const add = (value, label, count) => {
      const b = el("button", {
        class: "rs-chip" + (state.typeFilter === value ? " is-active" : ""),
        type: "button", attrs: { "aria-pressed": state.typeFilter === value ? "true" : "false" }
      }, label, el("span", { class: "rs-chip-count", text: fmtInt(count) }));
      b.addEventListener("click", () => {
        if (state.typeFilter === value) return;
        state.typeFilter = value; state.page = 1;
        rebuildTypeChips();
        applyFilter({ forceFirst: true });
      });
      els.typeChips.appendChild(b);
    };
    add("all", "すべて", state.items.length);
    for (const k of ["rbd", "rso", "rfo", "mpr"]) {
      if (state.typeCounts[k]) add(k, TYPE_INFO[k].label, state.typeCounts[k]);
    }
  }

  async function selectGroup(key, opts) {
    const g = state.groups.find(x => x.key === key);
    if (!g) return;
    state.activeGroupKey = key;
    if (opts && opts.resetTools) {
      state.typeFilter = "all"; state.query = ""; els.searchInput.value = "";
      state.pageSize = parseInt(els.pageSizeSelect.value, 10) || state.pageSize;
    }
    state.page = 1; state.selectedKey = null; state.previewFrame = 0;
    rebuildFolderChips();
    buildGroupItems(key);
    rebuildTypeChips();
    renderSummary();
    applyFilter({ forceFirst: true });
  }

  function applyFilter(opts) {
    const o = opts || {};
    const tokens = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list = state.items.filter(it => {
      if (state.typeFilter !== "all" && it.type !== state.typeFilter) return false;
      if (tokens.length && !tokens.every(t => it.hay.indexOf(t) >= 0)) return false;
      return true;
    });
    state.filtered = list;
    const pageCount = Math.max(1, Math.ceil(list.length / state.pageSize));
    state.page = clamp(state.page, 1, pageCount);
    const keep = o.keepSelection && state.selectedKey && list.some(it => it.key === state.selectedKey);
    if (!keep) { state.page = 1; state.selectedKey = null; }
    renderList();
    if (!list.length) { clearPreview(); return; }
    if (keep) {
      syncSelectedCard(); updateItemPos(); updateNavButtons();
    } else {
      const first = list[0];
      state.selectedKey = first.key; state.previewFrame = 0;
      syncSelectedCard();
      updateItemPos(); updateNavButtons();
      loadPreview(first, { autoFrame: true });
    }
  }

  function pageBounds() {
    const pageCount = Math.max(1, Math.ceil(state.filtered.length / state.pageSize));
    state.page = clamp(state.page, 1, pageCount);
    const start = (state.page - 1) * state.pageSize;
    return { pageCount, start, items: state.filtered.slice(start, start + state.pageSize) };
  }

  function renderList() {
    state.thumbs.reset();
    clear(els.thumbGrid);
    const { pageCount, start, items } = pageBounds();
    if (!state.filtered.length) {
      els.emptyMsg.textContent = state.items.length ? "条件に一致する素材がありません。" : "素材がありません。";
      els.emptyMsg.classList.remove("rs-hidden");
      els.resultInfo.replaceChildren(el("span", { text: "0 件" }));
      RS.UI.pager(els.pager, { page: 1, pageCount: 1, onChange: () => {} });
      RS.UI.pager(els.pagerTop, { page: 1, pageCount: 1, onChange: () => {} });
      updateItemPos(); updateNavButtons();
      return;
    }
    els.emptyMsg.classList.add("rs-hidden");
    const pageText = pageCount > 1 ? "（" + state.page + " / " + pageCount + " ページ）" : "";
    els.resultInfo.replaceChildren(
      el("span", { text: fmtInt(state.filtered.length) + " 素材中 " + fmtInt(start + 1) + "–" + fmtInt(Math.min(start + state.pageSize, state.filtered.length)) + " を表示" + pageText })
    );
    const onChange = p => { state.page = p; renderList(); keepSelectionOnPage(); };
    RS.UI.pager(els.pager, { page: state.page, pageCount, compact: true, hideInfo: true, onChange });
    RS.UI.pager(els.pagerTop, { page: state.page, pageCount, compact: true, hideInfo: true, onChange });

    const frag = document.createDocumentFragment();
    for (const item of items) {
      const cv = el("canvas", { width: 80, height: 80 });
      const tag = el("span", { class: "ms-thumb-tag", text: item.type === "mpr" ? "#" + pad(item.tileIndex, 4) : item.shortLabel });
      const btn = el("button", {
        class: "ms-thumb-card" + (item.key === state.selectedKey ? " is-selected" : ""),
        type: "button", title: item.entry.rel + (item.type === "mpr" ? " — タイル #" + pad(item.tileIndex, 4) : ""),
        dataset: { key: item.key }, attrs: { "aria-pressed": item.key === state.selectedKey ? "true" : "false" }
      }, cv, tag);
      btn.addEventListener("click", () => chooseItem(item.key));
      frag.appendChild(btn);
      const myItem = item;
      state.thumbs.observe(btn, async () => {
        if (cv.dataset.done) return;
        cv.dataset.done = "1";
        try {
          const src = await decodeThumbSource(myItem);
          if (!cv.isConnected) return;
          if (!src) { RS.Pixels.drawText(cv, "空", "#7c8592"); return; }
          drawContain(cv, src, 80, 80, 4, 16);
          if (src._opaque === 0) RS.Pixels.drawText(cv, "空", "#7c8592");
        } catch (err) {
          if (cv.isConnected) RS.Pixels.drawText(cv, "読込失敗", "#b3261e");
        }
      });
    }
    els.thumbGrid.appendChild(frag);
    updateItemPos(); updateNavButtons();
  }

  function goPage(p) { state.page = p; renderList(); keepSelectionOnPage(); }

  function keepSelectionOnPage() {
    const { items } = pageBounds();
    if (!items.length) return;
    if (!items.some(it => it.key === state.selectedKey)) {
      const first = items[0];
      state.selectedKey = first.key; state.previewFrame = 0;
      syncSelectedCard();
      loadPreview(first, { autoFrame: true });
      updateItemPos(); updateNavButtons();
    } else syncSelectedCard();
  }

  function syncSelectedCard() {
    els.thumbGrid.querySelectorAll(".ms-thumb-card").forEach(b => {
      const on = b.dataset.key === state.selectedKey;
      b.classList.toggle("is-selected", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function chooseItem(key, opts) {
    const idx = state.filtered.findIndex(it => it.key === key);
    if (idx < 0) return;
    const item = state.filtered[idx];
    const targetPage = Math.floor(idx / state.pageSize) + 1;
    const changed = state.selectedKey !== key;
    state.selectedKey = key;
    if (changed) state.previewFrame = 0;
    if (opts && opts.ensurePage && targetPage !== state.page) {
      state.page = targetPage;
      renderList();
    } else {
      syncSelectedCard();
      if (changed && opts && opts.ensurePage) {
        const card = Array.from(els.thumbGrid.querySelectorAll(".ms-thumb-card")).find(b => b.dataset.key === key);
        if (card) { try { card.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (e) { /* ignore */ } }
      }
    }
    updateItemPos(); updateNavButtons();
    if (changed) loadPreview(item, { autoFrame: true });
  }

  function stepPreview(delta) {
    const list = state.filtered;
    if (!list.length) return;
    const idx = list.findIndex(it => it.key === state.selectedKey);
    if (idx < 0) return;
    const next = list[(idx + delta + list.length) % list.length];
    chooseItem(next.key, { ensurePage: true });
  }

  function updateItemPos() {
    const idx = state.filtered.findIndex(it => it.key === state.selectedKey);
    els.itemPos.textContent = idx >= 0 ? (idx + 1) + " / " + state.filtered.length : "0 / 0";
  }

  function updateNavButtons() {
    const dis = state.filtered.length <= 1;
    els.btnPrevItem.disabled = dis || !state.selectedKey;
    els.btnNextItem.disabled = dis || !state.selectedKey;
  }

  // ---------------- thumbnails ----------------
  function drawContain(cv, src, W, H, pad, maxScale) {
    const ctx = cv.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const sw = src.width, sh = src.height;
    if (!sw || !sh) return;
    let scale = Math.min((W - pad * 2) / sw, (H - pad * 2) / sh);
    if (maxScale && scale > maxScale) scale = maxScale;
    const dw = Math.max(1, Math.round(sw * scale)), dh = Math.max(1, Math.round(sh * scale));
    const dx = Math.round((W - dw) / 2), dy = Math.round((H - dh) / 2);
    ctx.imageSmoothingEnabled = scale < 1;
    ctx.drawImage(src, dx, dy, dw, dh);
  }

  async function decodeThumbSource(item) {
    if (item.type === "mpr") {
      const file = await ensureEntryFile(item.entry);
      return await RS.MapSetFmt.decodeMprTileRef(RS.Files.makeRef(file, file.size), item.entry._mpr, item.tileIndex);
    }
    const model = await getObjectModel(item.entry);
    const idx = model.repIndex != null ? model.repIndex : 0;
    const sp = model.sprites[idx];
    if (!sp || sp.empty) return null;
    return RS.MapSetFmt.decodeSpriteCanvas(model, idx);
  }

  async function getObjectModel(entry) {
    const hit = state.modelCache.get(entry.id);
    if (hit) {
      const model = await hit;
      if (state.modelCache.get(entry.id) === hit) { state.modelCache.delete(entry.id); state.modelCache.set(entry.id, hit); }
      return model;
    }
    const p = (async () => {
      const file = await ensureEntryFile(entry);
      const buf = await file.arrayBuffer();
      return RS.MapSetFmt.parseObject(buf);
    })();
    state.modelCache.set(entry.id, p);
    try {
      const model = await p;
      if (state.modelCache.get(entry.id) === p) {
        state.modelCache.delete(entry.id); state.modelCache.set(entry.id, model);
        while (state.modelCache.size > 4) { const k = state.modelCache.keys().next().value; state.modelCache.delete(k); }
      }
      return model;
    } catch (err) {
      if (state.modelCache.get(entry.id) === p) state.modelCache.delete(entry.id);
      throw err;
    }
  }

  // ---------------- preview ----------------
  function clearPlayTimer() {
    if (state.playTimer != null) { clearTimeout(state.playTimer); state.playTimer = null; }
  }
  function updatePlayButton() {
    if (!els.btnPlay) return;
    const on = !!state.playing;
    els.btnPlay.textContent = on ? "■ 停止" : "▶ 再生";
    els.btnPlay.setAttribute("aria-pressed", on ? "true" : "false");
  }
  function stopPlayback(remember) {
    clearPlayTimer();
    state.playing = false;
    if (remember) state.autoPlay = false;
    updatePlayButton();
  }
  function startPlayback(remember) {
    clearPlayTimer();
    const model = state.previewModel;
    if (!model || model.imageCount <= 1) { state.playing = false; updatePlayButton(); return; }
    if (remember) state.autoPlay = true;
    state.playing = true;
    updatePlayButton();
    schedulePlayTick();
  }
  function schedulePlayTick() {
    clearPlayTimer();
    const model = state.previewModel;
    if (!state.playing || !state.autoPlay || !model || model.imageCount <= 1) return;
    const fps = model.fps > 0 ? model.fps : 8;
    const delay = Math.max(33, Math.round(1000 / fps));
    state.playTimer = setTimeout(() => {
      state.playTimer = null;
      if (!state.playing || !state.autoPlay) return;
      const item = state.previewItem, m = state.previewModel;
      if (!item || !m || m.imageCount <= 1) { state.playing = false; updatePlayButton(); return; }
      state.previewFrame = (state.previewFrame + 1) % m.imageCount;
      loadPreview(item);
    }, delay);
  }

  function clearPreview() {
    state.previewToken++;
    clearPlayTimer(); state.playing = false; updatePlayButton();
    state.previewItem = null; state.previewModel = null; state.previewFrame = 0;
    state.viewport.setContent(null);
    clear(els.previewBadges); clear(els.previewInfo);
    els.previewName.textContent = "素材を選択してください";
    els.previewMsg.hidden = true; els.frameGroup.hidden = true;
    els.zoomLabel.textContent = "100%";
    updateItemPos(); updateNavButtons();
  }

  function showPreviewMsg(title, sub) {
    clear(els.previewMsg);
    els.previewMsg.appendChild(el("span", { text: title }));
    if (sub) els.previewMsg.appendChild(el("small", { text: sub }));
    els.previewMsg.hidden = false;
  }

  function setPreviewHeader(item) {
    clear(els.previewBadges);
    els.previewBadges.appendChild(RS.UI.badgeEl("MapSet", "bmapset"));
    els.previewBadges.appendChild(RS.UI.badgeEl(item.typeLabel, "bplain"));
    els.previewName.textContent = item.type === "mpr" ? item.entry.name + " #" + pad(item.tileIndex, 4) : item.entry.name;
  }

  function renderPreviewInfo(item, w, h, frameIndex, frameCount, size, extra) {
    const g = state.groups.find(x => x.key === state.activeGroupKey);
    const rows = [];
    rows.push(["フォルダー", g ? g.label : "—"]);
    rows.push(["種類", item.typeLabel]);
    rows.push(["実寸", w != null && h != null ? w + " × " + h + " px" : "—"]);
    if (item.type === "mpr") {
      rows.push(["タイル番号", "#" + pad(item.tileIndex, 4) + " / " + fmtInt(item.entry._mpr.count)]);
      rows.push(["色形式", "16bit RGB555（不透明）"]);
    } else {
      rows.push(["フレーム", (frameIndex + 1) + " / " + frameCount]);
    }
    rows.push(["元ファイル", item.type === "mpr" ? item.entry.name + " #" + pad(item.tileIndex, 4) : item.entry.name]);
    rows.push(["パス", item.entry.rel]);
    rows.push(["ファイルサイズ", size != null ? fmtBytes(size) : "—"]);
    if (extra) for (const r of extra) rows.push([r[0], r[1]]);
    clear(els.previewInfo);
    for (const [k, v] of rows) {
      els.previewInfo.appendChild(el("div", { class: "ms-info-row" },
        el("span", { class: "ms-info-k", text: k }), el("span", { class: "ms-info-v", text: String(v) })));
    }
  }

  async function loadPreview(item, opts) {
    const o = opts || {};
    const token = ++state.previewToken;
    clearPlayTimer();
    state.previewItem = item; state.previewModel = null;
    setPreviewHeader(item);
    els.frameGroup.hidden = true; els.previewMsg.hidden = true;
    try {
      let src = null, w = 0, h = 0, frameCount = 1, frameIndex = 0, emptyFrame = false, extra = [];
      if (item.type === "mpr") {
        const file = await ensureEntryFile(item.entry);
        src = await RS.MapSetFmt.decodeMprTileRef(RS.Files.makeRef(file, file.size), item.entry._mpr, item.tileIndex);
        w = src.width; h = src.height;
        extra.push(["タイル数", fmtInt(item.entry._mpr.count) + " 枚（" + item.entry._mpr.width + "×" + item.entry._mpr.height + "）"]);
      } else {
        const model = await getObjectModel(item.entry);
        if (token !== state.previewToken) return;
        frameCount = model.imageCount;
        frameIndex = o.autoFrame ? (model.repIndex || 0) : clamp(state.previewFrame, 0, frameCount - 1);
        state.previewFrame = frameIndex;
        state.previewModel = model;
        const sp = model.sprites[frameIndex];
        if (sp && sp.empty) { emptyFrame = true; w = 0; h = 0; }
        else { src = RS.MapSetFmt.decodeSpriteCanvas(model, frameIndex); w = src.width; h = src.height; }
        extra.push(["スプライト数", fmtInt(frameCount) + " 枚"]);
        extra.push(["ANM 定義", fmtInt(model.anmCount) + " 件"]);
        extra.push(["属性", "FPS " + model.fps + (model.hasShadow ? " ・ 影あり" : "") + (model.hasOutline ? " ・ 輪郭あり" : "")]);
      }
      if (token !== state.previewToken) return;
      els.frameGroup.hidden = frameCount <= 1;
      els.framePos.textContent = frameCount > 1 ? (frameIndex + 1) + " / " + frameCount : "1 / 1";
      if (src) {
        state.viewport.setContent({ source: src, width: w, height: h });
        state.viewport.resize();
        if (state.viewport.content && !state.viewport.userAdjusted) state.viewport.fit();
      } else {
        state.viewport.setContent(null);
      }
      let size = item.entry.size;
      try { const f = await ensureEntryFile(item.entry); size = f.size; } catch (e) { /* ignore */ }
      if (token !== state.previewToken) return;
      renderPreviewInfo(item, w, h, frameIndex, frameCount, size, extra);
      if (emptyFrame) showPreviewMsg("空フレーム", "このスプライトは 0 × 0 です");
      else if (src && src._opaque === 0) showPreviewMsg("描画画素がありません", "透明なスプライトです");
      else els.previewMsg.hidden = true;
      if (token !== state.previewToken) return;
      const canPlay = item.type !== "mpr" && frameCount > 1;
      if (canPlay && state.autoPlay) startPlayback(false);
      else { state.playing = false; updatePlayButton(); }
    } catch (err) {
      if (token !== state.previewToken) return;
      clearPlayTimer(); state.playing = false; updatePlayButton();
      state.viewport.setContent(null);
      els.frameGroup.hidden = true;
      setPreviewHeader(item);
      showPreviewMsg("表示できません", String(err.message || err));
      renderPreviewInfo(item, null, null, 0, 1, item.entry.size, []);
    }
  }

  function stepFrame(delta) {
    const item = state.previewItem, model = state.previewModel;
    if (!item || !model || model.imageCount <= 1) return;
    if (state.playing) stopPlayback(true);
    state.previewFrame = (state.previewFrame + delta + model.imageCount) % model.imageCount;
    loadPreview(item);
  }

  function zoomOne() {
    if (!state.viewport.content) return;
    const r = els.previewCanvas.getBoundingClientRect();
    state.viewport.zoomAt(1, r.left + r.width / 2, r.top + r.height / 2);
  }

  init();
})();
