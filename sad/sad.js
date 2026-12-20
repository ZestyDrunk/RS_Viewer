/* RS_Viewer — SAD ビューア ページロジック
   一覧: 2 段階 (1 SAD = 1 カードのファイル一覧 → 選択ファイルの ANM 一覧。空 ANM は既定で非表示)
   詳細ステージ: 大きなキャンバス + ボタンバー + フレームフィルムストリップ + 情報カード
   キーボードショートカットは一切使用しない (ボタン + クリック操作のみ)。 */
(() => {
  "use strict";
  const { $, el, clear, fmtBytes, fmtInt, pad, debounce, clamp } = RS.DOM;
  const SC = RS.SadScene;
  const TW = 220, TH = 165;
  const PARSE_CONCURRENCY = 6; // フォルダー解析の並列数 (ファイル読み込みの待ちを重ねる。表示順は入力順を維持)
  const PLT_CONCURRENCY = 8; // 外部パレット (.plt) の並列読み込み数
  const DEFAULT_DISPLAY = { color: true, blend: true, rawBlend: false, shadow: true, layer: true, link: true, anchor: true, info: true };
  const TOGGLE_DEFS = [
    { key: "color", label: "色", title: "色レイヤー (body)" },
    { key: "blend", label: "半透明", title: "半透明カラー層 (blend / alpha)" },
    { key: "rawBlend", label: "半透明α", title: "半透明層をαマスク (グレースケール) として表示" },
    { key: "shadow", label: "影", title: "影マスク" },
    { key: "layer", label: "輪郭", title: "輪郭レイヤー (outline / layer)" },
    { key: "link", label: "LINK", title: "LinkAnm (ゲームと同じ 1 段) を合成して表示" },
    { key: "anchor", label: "基準点", title: "基準点と ReleasePos を表示" },
    { key: "info", label: "情報", title: "キャンバス左上の情報オーバーレイ" }
  ];

  function loadDisplay() {
    try { const o = JSON.parse(localStorage.getItem("rs.sad.display") || "null"); return Object.assign({}, DEFAULT_DISPLAY, o && typeof o === "object" ? o : {}); }
    catch (e) { return Object.assign({}, DEFAULT_DISPLAY); }
  }
  function saveDisplay(d) { try { localStorage.setItem("rs.sad.display", JSON.stringify(d)); } catch (e) { /* ignore */ } }
  function loadHints() { try { return localStorage.getItem("rs.sad.hints") === "1"; } catch (e) { return false; } }
  function saveHints(v) { try { localStorage.setItem("rs.sad.hints", v ? "1" : "0"); } catch (e) { /* ignore */ } }
  // 再生速度 (全 ANM 共通): 1 = 通常 (データの FPS どおり) / 0.5 = 半分の速さ
  function loadSpeed() { try { return localStorage.getItem("rs.sad.speed") === "0.5" ? 0.5 : 1; } catch (e) { return 1; } }
  function saveSpeed(v) { try { localStorage.setItem("rs.sad.speed", v === 0.5 ? "0.5" : "1"); } catch (e) { /* ignore */ } }

  const state = {
    tables: { t308: RS.C4Tables.t308, t326: RS.C4Tables.t326 },
    entries: [], cards: [], filtered: [], filter: "all", query: "", page: 1, pageSize: 48,
    seriesFilter: "all", jobFilter: "all", bodyChipNamesSig: "",
    store: new RS.BufferStore(384 * 1024 * 1024), thumbs: null, busy: false, nextId: 1,
    view: { display: loadDisplay(), bg: "checker", hints: loadHints(), speed: loadSpeed() },
    attachments: [], attachFileId: null, attachPt: false, attachInfo: null, attachReeval: false,
    plts: [], nextPltId: 1, // 外部パレット (.plt) ライブラリ
    catalogMode: "files", activeFileId: null, filesPage: 1, filesQuery: "", showEmptyAnms: false, filteredFiles: [],
    parseRun: null, chipSig: "", fileShown: null,
    stage: null, savedScrollY: 0, preferredDir: null // ユーザーが選んだ向き (方向数が少ない ANM でも保持して次へ復元)
  };
  let parseSeq = 0;
  let pickToken = null; // フォルダー選別中〜解析開始前の「中止」用トークン
  let folderQueue = []; // 複数フォルダ読み込み: [{ name, entries }]
  let queueBusy = false;
  const els = {};
  let stageCanvas, stageCtx, stageCheckerCanvas = null, dragState = null;

  function init() {
    ["pageHead", "dropSection", "dropzone", "btnPick", "btnPickFolders", "progressCard", "progressLabel", "progressSub", "progressFill",
     "folderQueuePanel", "folderQueueSub", "folderQueueList", "folderQueueHint", "btnQueueAdd", "btnQueueLoad", "btnQueueCancel",
     "catalogSection", "summaryStats", "btnAdd", "btnAddFolder", "btnAddPlt", "btnClear", "searchInput", "formatChips", "pageSizeSelect",
     "parseStatus", "parseLabel", "parseSub", "parseFill",
     "fileBar", "btnBackToFiles", "fileBarBadges", "fileBarName", "fileBarSub", "btnEmptyAnms", "filterBar",
     "bodyFilter", "seriesChips", "jobSelect", "bodyTagStats",
     "resultInfo", "grid", "emptyMsg", "pager", "pagerTop",
     "stageSection", "btnBack", "stageBadges", "stageItemLabel", "stageFileLabel", "stagePos", "stageWrap", "stageCanvas",
     "stageOverlay", "stageEmpty", "btnZoomOut", "btnZoomIn", "btnZoomFit", "zoomLabel", "btnPrevItem", "btnNextItem",
     "anmNavRow", "btnAnmPrev", "btnAnmNext", "anmNavStrip",
     "btnPlay", "btnPrevFrame", "framePos", "btnNextFrame", "dirGroup", "btnPrevDir", "dirPos", "btnNextDir", "dirPills",
     "layerToggles", "speedGroup", "speedSeg", "btnSpeed1", "btnSpeedHalf", "palGroup", "palSelect", "btnPalPrev", "btnPalNext", "bgSelect", "filmWrap", "filmSub", "filmStrip", "stageInfo", "attachPanel", "attachCount", "attachGrid",
     "btnAutoAttach", "btnClearAttach", "saveRow", "btnSavePng", "btnSaveZip", "btnSaveGif"].forEach(id => { els[id] = $(id); });
    stageCanvas = els.stageCanvas; stageCtx = stageCanvas.getContext("2d");
    state.thumbs = new RS.Thumbs();

    els.btnPick.addEventListener("click", () => pick(false));
    els.btnPickFolders.addEventListener("click", () => startMultiFolderPick());
    els.btnQueueAdd.addEventListener("click", () => addFolderToQueue());
    els.btnQueueLoad.addEventListener("click", () => loadFolderQueue());
    els.btnQueueCancel.addEventListener("click", () => { if (queueBusy) return; folderQueue = []; renderFolderQueue(); });
    els.btnAdd.addEventListener("click", () => pick(false));
    els.btnAddFolder.addEventListener("click", () => pick(true));
    els.btnAddPlt.addEventListener("click", pickPlt);
    els.btnClear.addEventListener("click", clearAll);
    els.searchInput.addEventListener("input", debounce(() => {
      // ファイル一覧 ⇄ ANM 一覧の切替直後に古い入力が遅れて適用されないようにする
      if (els.searchInput.value === state.query) return;
      state.query = els.searchInput.value; state.page = 1; applyFilter();
    }, 140));
    els.pageSizeSelect.addEventListener("change", () => { state.pageSize = parseInt(els.pageSizeSelect.value, 10) || 48; state.page = 1; if (state.catalogMode === "files") state.filesPage = 1; renderCatalog(); });
    els.jobSelect.addEventListener("change", () => {
      state.jobFilter = els.jobSelect.value === "all" ? "all" : parseInt(els.jobSelect.value, 10);
      if (!Number.isFinite(state.jobFilter)) state.jobFilter = "all";
      if (state.catalogMode !== "files") return;
      applyFilter();
    });
    els.btnBackToFiles.addEventListener("click", requestBackToFiles);
    els.btnEmptyAnms.addEventListener("click", () => { state.showEmptyAnms = !state.showEmptyAnms; state.page = 1; renderCatalog(); });
    els.btnSavePng.addEventListener("click", () => openSaveDialog("png"));
    els.btnSaveZip.addEventListener("click", () => openSaveDialog("zip"));
    els.btnSaveGif.addEventListener("click", () => openSaveDialog("gif"));
    els.bgSelect.addEventListener("change", () => {
      state.view.bg = els.bgSelect.value;
      const st = state.stage; if (st) drawStageCanvas(st);
    });
    els.palSelect.addEventListener("change", () => {
      const st = state.stage; if (st) applyPaletteValue(st.entry, els.palSelect.value);
    });
    els.btnPalPrev.addEventListener("click", () => stepPalette(-1));
    els.btnPalNext.addEventListener("click", () => stepPalette(1));
    els.btnSpeed1.addEventListener("click", () => setSpeed(1));
    els.btnSpeedHalf.addEventListener("click", () => setSpeed(0.5));
    syncSpeedButtons();
    RS.UI.wireDrop(els.dropzone, handleDrop);

    // stage controls
    els.btnBack.addEventListener("click", requestBackFromStage);
    // ブラウザ / マウスの「戻る」でページを離れず、詳細ステージを閉じて一覧へ戻る
    window.addEventListener("popstate", onHistoryPop);
    try { history.replaceState({ rsView: "sadCatalog" }, ""); } catch (e) { /* file:// 等で履歴が使えない場合は無視 */ }
    els.btnPrevItem.addEventListener("click", () => stepItem(-1));
    els.btnNextItem.addEventListener("click", () => stepItem(1));
    // ANM 項目行: ボタンクリックで直接移動、◀ ▶ で横スクロール
    els.btnAnmPrev.addEventListener("click", () => scrollAnmNav(-1));
    els.btnAnmNext.addEventListener("click", () => scrollAnmNav(1));
    els.anmNavStrip.addEventListener("scroll", () => syncAnmNavScroll(), { passive: true });
    els.anmNavStrip.addEventListener("click", ev => {
      const b = ev.target && ev.target.closest ? ev.target.closest(".rs-anm-btn") : null;
      if (!b || !els.anmNavStrip.contains(b)) return;
      onAnmNavClick(parseInt(b.dataset.vi, 10));
    });
    window.addEventListener("resize", () => { if (state.stage) syncAnmNavScroll(); });
    els.btnPlay.addEventListener("click", togglePlay);
    els.btnPrevFrame.addEventListener("click", () => stepFrame(-1));
    els.btnNextFrame.addEventListener("click", () => stepFrame(1));
    els.btnPrevDir.addEventListener("click", () => stepDir(-1));
    els.btnNextDir.addEventListener("click", () => stepDir(1));
    els.btnZoomOut.addEventListener("click", () => zoomStep(-1));
    els.btnZoomIn.addEventListener("click", () => zoomStep(1));
    els.btnZoomFit.addEventListener("click", () => fitStage());
    els.btnClearAttach.addEventListener("click", () => {
      state.attachments = [];
      const st = state.stage;
      if (st) { buildAttachUI(st); applyStageChange(st, { fit: false, rebuildFilm: true }); }
      else updateAttachCount();
    });
    els.btnAutoAttach.addEventListener("click", () => {
      const st = state.stage;
      if (!st) return;
      state.attachPt = false;
      applyAutoAttach(st, { keepManual: false });
      buildAttachUI(st);
      applyStageChange(st, { fit: false, rebuildFilm: true });
    });

    // canvas interactions (mouse conveniences only; no keyboard handlers)
    stageCanvas.addEventListener("pointerdown", e => {
      const st = state.stage; if (!st || e.button !== 0 || !st.scene) return;
      dragState = { id: e.pointerId, x: e.clientX, y: e.clientY };
      try { stageCanvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      stageCanvas.classList.add("is-dragging");
    });
    stageCanvas.addEventListener("pointermove", e => {
      if (!dragState || e.pointerId !== dragState.id) return;
      const st = state.stage; if (!st) return;
      st.panX += e.clientX - dragState.x; st.panY += e.clientY - dragState.y;
      dragState.x = e.clientX; dragState.y = e.clientY;
      st.needsFit = false;
      drawStageCanvas(st);
    });
    const endDrag = e => {
      if (!dragState) return;
      dragState = null; stageCanvas.classList.remove("is-dragging");
      try { if (e && e.pointerId != null) stageCanvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    };
    stageCanvas.addEventListener("pointerup", endDrag);
    stageCanvas.addEventListener("pointercancel", endDrag);
    stageCanvas.addEventListener("wheel", e => {
      const st = state.stage; if (!st || !st.scene) return;
      e.preventDefault();
      zoomStageAt(st, st.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX, e.clientY);
    }, { passive: false });
    stageCanvas.addEventListener("dblclick", () => { const st = state.stage; if (st && st.scene) fitStage(); });

    new ResizeObserver(() => {
      const st = state.stage; if (!st || els.stageSection.hidden) return;
      ensureStageCanvasSize();
      if (st.scene && st.needsFit) computeFitZoom(st);
      drawStageCanvas(st);
    }).observe(els.stageWrap);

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

  // =====================================================================================
  // loading
  // =====================================================================================
  function pick(folder) {
    if (state.busy || RS.UI.isPicking()) { RS.UI.toast("読み込み中です"); return; }
    if (!folder) {
      RS.UI.pickFiles({ accept: ".sad,.sad1,.sad2,.plt,.dat", multiple: true }).then(files => {
        if (files.length) { pickToken = null; loadEntries(RS.Files.fromFileList(files), false); }
      });
      return;
    }
    // 一覧バーの「フォルダーを追加」: 1 フォルダーを即追加する。複数フォルダ読み込みと同じく
    // フォルダー名をパス先頭に付ける (同じフォルダーの再追加を重複として弾けるようにするため)。
    // Chrome/Edge は showDirectoryPicker (ダイアログで「開く」を押した瞬間に表示・非同期走査)、
    // 非対応環境は input (webkitdirectory) にフォールバックする。
    RS.UI.pickFolder({ id: "rs_sad_folder", exts: ["sad", "sad1", "sad2", "plt", "dat"], lazySize: true, prefixName: true }).then(res => {
      if (res.cancelled) return;
      loadEntries(res.entries, true);
    });
  }

  // ---- 複数フォルダをまとめて読み込む (ダイアログは1回に1フォルダしか選べないため順に追加する) ----------
  // フォルダー名はパス先頭に付く (cosbody/xx.sad, cosequipment/yy.sad) ので .plt の同フォルダー対応や
  // 衣装パーツ自動選択のフォルダ優先順がそのまま効く。案内はフォルダー名が一致したときだけ出す。
  function queueHintText() {
    const names = new Set(folderQueue.map(f => (f.name || "").toLowerCase()));
    const hasBody = names.has("cosbody"), hasEq = names.has("cosequipment");
    if (hasBody && hasEq) return "cosbody（衣装本体）と cosequipment（装備パーツ）をまとめて読み込みます。";
    if (hasBody) return "ヒント: cosbody は衣装本体用です。装備・羽・攻撃エフェクトは cosequipment に分かれている場合が多いので、必要なら「＋ フォルダーを追加」で cosequipment も追加してください。";
    if (hasEq) return "ヒント: cosequipment は武器・盾・翼・攻撃エフェクトの装備パーツ用です。衣装本体は cosbody に分かれている場合が多いです。";
    return "";
  }
  function renderFolderQueue() {
    const panel = els.folderQueuePanel;
    if (!folderQueue.length) {
      panel.classList.add("rs-hidden");
      els.dropzone.classList.remove("rs-hidden");
      return;
    }
    els.dropzone.classList.add("rs-hidden");
    panel.classList.remove("rs-hidden");
    const total = folderQueue.reduce((n, f) => n + f.entries.length, 0);
    els.folderQueueSub.textContent = folderQueue.length + " フォルダー / 対象 " + fmtInt(total) + " ファイル";
    clear(els.folderQueueList);
    folderQueue.forEach((f, i) => {
      const rm = el("button", { class: "rs-btn is-sm", type: "button", text: "削除" });
      rm.disabled = queueBusy;
      rm.addEventListener("click", () => { if (queueBusy) return; folderQueue.splice(i, 1); renderFolderQueue(); });
      els.folderQueueList.appendChild(el("div", { class: "rs-queue-row" },
        el("span", { class: "rs-queue-num", text: String(i + 1) }),
        el("span", { class: "rs-queue-name", text: f.name || "フォルダー", attrs: { title: f.name || "" } }),
        el("span", { class: "rs-queue-count", text: fmtInt(f.entries.length) + " ファイル" }),
        rm));
    });
    const hint = queueHintText();
    els.folderQueueHint.textContent = hint;
    els.folderQueueHint.hidden = !hint;
    els.btnQueueAdd.disabled = queueBusy;
    els.btnQueueCancel.disabled = queueBusy;
    els.btnQueueLoad.disabled = queueBusy || total === 0;
    els.btnQueueLoad.textContent = "読み込む（" + fmtInt(total) + " ファイル）";
  }
  async function addFolderToQueue() {
    if (state.busy || RS.UI.isPicking() || queueBusy) { RS.UI.toast("読み込み中です"); return; }
    queueBusy = true;
    renderFolderQueue();
    try {
      const res = await RS.UI.pickFolder({ id: "rs_sad_folder", exts: ["sad", "sad1", "sad2", "plt", "dat"], lazySize: true, prefixName: true });
      if (!res.cancelled) {
        if (!res.entries.length) RS.UI.toast("対象ファイルが見つかりませんでした");
        else folderQueue.push({ name: res.folderName || "", entries: res.entries });
      }
    } catch (ex) {
      RS.UI.toast("読み込めません: " + (ex.message || ex), "error");
    } finally {
      RS.UI.busyHide(); // 一時リスト表示中は busy バーを閉じる (単一フォルダーは直後の loadEntries が閉じる)
      queueBusy = false;
    }
    renderFolderQueue();
  }
  function startMultiFolderPick() {
    if (state.busy || RS.UI.isPicking() || queueBusy) { RS.UI.toast("読み込み中です"); return; }
    folderQueue = [];
    addFolderToQueue();
  }
  function loadFolderQueue() {
    if (queueBusy || !folderQueue.length) return;
    const entries = [];
    for (const f of folderQueue) for (const e of f.entries) entries.push(e);
    folderQueue = [];
    queueBusy = false;
    els.folderQueuePanel.classList.add("rs-hidden");
    els.dropzone.classList.remove("rs-hidden");
    if (!entries.length) return;
    loadEntries(entries, true);
  }

  // 外部パレット (.plt) だけを追加する (単体 SAD を開いた後に色を合わせる用)
  function pickPlt() {
    if (state.busy || RS.UI.isPicking()) { RS.UI.toast("読み込み中です"); return; }
    RS.UI.pickFiles({ accept: ".plt", multiple: true }).then(files => {
      if (files.length) loadEntries(RS.Files.fromFileList(files), false);
    });
  }

  async function handleDrop(dt) {
    if (state.busy || RS.UI.isPicking()) { RS.UI.toast("読み込み中です"); return; }
    const entries = await RS.Files.collectFromDrop(dt);
    const strict = entries.some(e => e.path.indexOf("/") >= 0);
    loadEntries(entries, strict);
  }

  // ---- 段階表示: フォルダー解析中に完了したファイルから一覧へ追記する ------------------------
  function updateParseStatus(run) {
    if (!run) return;
    const pct = run.total ? Math.round((run.done / run.total) * 100) : 100;
    els.parseLabel.textContent = "解析中… " + fmtInt(run.done) + " / " + fmtInt(run.total) + " ファイル";
    const bits = [];
    if (run.cards) bits.push(fmtInt(run.cards) + " ANM");
    if (run.err) bits.push("失敗 " + fmtInt(run.err) + " 件");
    els.parseSub.textContent = bits.join(" ・ ");
    els.parseFill.style.width = pct + "%";
    // 旧プログレスカード (ドロップ画面用・通常は非表示) も一応同期しておく
    els.progressLabel.textContent = "解析中: " + (run.currentRel || "…");
    els.progressSub.textContent = (run.done + 1 > run.total ? run.total : run.done) + " / " + run.total + (run.err ? "（失敗 " + run.err + "）" : "");
    els.progressFill.style.width = pct + "%";
  }
  function showParseStatus(run) {
    els.parseStatus.classList.remove("rs-hidden");
    updateParseStatus(run);
  }
  function hideParseStatus() {
    els.parseStatus.classList.add("rs-hidden");
    els.parseFill.style.width = "0%";
  }
  // 解析の進捗を画面へ反映する (150〜250ms 間隔で間引き呼び出し)
  function flushParseUI(run) {
    if (!run || run.cancelled || state.parseRun !== run) return;
    updateChipsLive();
    if (!state.stage) updateParseStatus(run);
    if (state.stage) return; // 詳細ステージ表示中は一覧 DOM に触らない
    if (state.catalogMode === "files") syncFileCatalogLive();
  }

  async function loadEntries(rawEntries, strict, token) {
    if (state.busy) { RS.UI.busyHide(); pickToken = null; RS.UI.toast("読み込み中です"); return; }
    if (token && token.cancelled) { RS.UI.busyHide(); pickToken = null; return; }
    // 復号テーブル上書き (308Table.dat / 326Table.dat)
    const prevTables = { t308: state.tables.t308, t326: state.tables.t326 };
    const tableEntries = rawEntries.filter(e => /^(308Table|326Table)\.dat$/i.test(e.name));
    let tableChanged = false;
    for (const te of tableEntries) {
      try {
        const tf = await RS.Files.ensureFile(te);
        if (!tf) continue;
        const buf = new Uint8Array(await tf.arrayBuffer());
        if (token && token.cancelled) { RS.UI.busyHide(); pickToken = null; return; }
        if (/^308/i.test(te.name) && buf.length >= 308) { state.tables.t308 = buf.slice(0, 308); tableChanged = true; }
        else if (/^326/i.test(te.name) && buf.length >= 326) { state.tables.t326 = buf.slice(0, 326); tableChanged = true; }
      } catch (e) { /* ignore */ }
    }
    const rest = rawEntries.filter(e => tableEntries.indexOf(e) < 0);
    // 外部パレット (.plt): SAD と同じ名前なら自動で対応付ける
    const pltEntries = rest.filter(e => e.ext === "plt");
    const sadRaw = rest.filter(e => e.ext !== "plt");
    let list = sadRaw;
    if (strict) list = list.filter(e => e.ext === "sad" || e.ext === "sad1" || e.ext === "sad2");
    // 重複除去: 同じ rel + 同じサイズは除外。lazySize のエントリは rel が新規なら size を読まずに通す
    // (File.size の初回取得は 1 件 ~0.2ms かかるため、8,500 件の事前取得で 1.5 秒止まるのを避ける)
    const seenByRel = new Map();
    const markSeen = (rel, size) => {
      let set = seenByRel.get(rel);
      if (!set) { set = new Set(); seenByRel.set(rel, set); }
      set.add(size);
    };
    for (const ent of state.entries) markSeen(ent.rel, ent.size);
    // FSA のハンドルエントリは、rel が既出のときだけ比較用のサイズを確定する (通常は読まない)
    for (const e of list) {
      if (e.size == null && seenByRel.has(e.rel)) {
        const f = await RS.Files.ensureFile(e);
        e.size = f ? (f.size || 0) : 0;
      }
    }
    list = list.filter(e => {
      const set = seenByRel.get(e.rel);
      if (!set) { markSeen(e.rel, e.size == null ? null : e.size); return true; }
      const sz = e.size != null ? e.size : (e.file ? (e.file.size || 0) : 0);
      e.size = sz;
      if (set.has(sz)) return false;
      set.add(sz); return true;
    });
    // 解析用の実行コンテキスト (plt 読み込み中も「中止」でキャンセルできるよう先に作る)
    const run = {
      id: ++parseSeq, total: list.length, done: 0, ok: 0, err: 0, cards: 0, cancelled: false,
      nextIssue: 0, nextCommit: 0, results: new Array(list.length), currentRel: "",
      prevTables, tableChanged, pltStart: null
    };
    let pltRes = { added: 0, failed: 0, firstError: "" };
    if (pltEntries.length) {
      // .plt の読み込み中も画面に進捗を出す。解析開始までは画面を切り替えず、busy バーの「中止」で
      // キャンセルできるようにする (追加しかけた .plt / テーブルは中止時に元へ戻す)。
      state.busy = true;
      state.parseRun = run;
      run.pltStart = state.plts.length;
      const showBar = pltEntries.length >= 8; // 少件数では進捗バーは出さず件数表示のみ
      const pltOpts = (done, total) => showBar ? { ratio: total ? done / total : 1, sub: fmtInt(done) + " / " + fmtInt(total) } : { sub: fmtInt(done) + " / " + fmtInt(total) };
      const onCancel = () => abortLoading(run);
      RS.UI.busy("外部パレット (.plt) を確認中…", Object.assign(pltOpts(0, pltEntries.length), { onCancel }));
      pltRes = await addPltEntries(pltEntries, run, (done, total) => {
        RS.UI.busy("外部パレット (.plt) を確認中…", Object.assign(pltOpts(done, total), { onCancel }));
      });
      if (run.cancelled || state.parseRun !== run) return; // 中止 / クリアでキャンセルされた
      state.parseRun = null;
      state.busy = false;
      RS.UI.busyHide();
      if (pltRes.failed && pltRes.firstError) RS.UI.toast("一部の .plt を読み込めません: " + pltRes.firstError, "error", 3600);
    }
    if (!list.length) {
      pickToken = null;
      RS.UI.busyHide();
      if (pltRes.added || pltRes.failed) {
        refreshPalettes();
        afterPaletteRefresh();
        RS.UI.toast("外部パレット .plt を " + pltRes.added + " 件読み込みました" + (pltRes.failed ? "（失敗 " + pltRes.failed + " 件）" : "") + "。同名の SAD を開くと自動で適用されます", pltRes.failed ? "info" : "success", 3600);
      } else if (tableChanged) RS.UI.toast("復号テーブルを更新しました");
      else RS.UI.toast(strict ? ".sad / .sad1 / .sad2 ファイルが見つかりません" : "読み込めるファイルがありません");
      return;
    }
    if (tableChanged) RS.UI.toast("復号テーブル (308Table / 326Table) を読み込みました");
    if (!state.entries.length) {
      state.filter = "all"; state.query = ""; state.filesQuery = ""; state.page = 1; state.filesPage = 1;
      state.seriesFilter = "all"; state.jobFilter = "all"; state.bodyChipNamesSig = "";
      state.catalogMode = "files"; state.activeFileId = null; state.showEmptyAnms = false;
      els.searchInput.value = "";
    }

    state.busy = true;
    state.parseRun = run;
    pickToken = null;
    RS.UI.busyHide(); // ここからは一覧内の解析中表示 (parseStatus) に切り替える
    els.progressCard.classList.remove("rs-hidden"); els.dropzone.classList.add("rs-hidden");
    // 解析開始と同時に一覧 (空または既存) へ切り替え、解析中表示を出す
    if (!state.stage) {
      rebuildChips();
      if (!state.entries.length) { state.page = 1; renderCatalog(); }
      else if (state.catalogMode === "files") syncFileCatalogLive();
      showParseStatus(run);
    }
    let lastYield = performance.now(), lastFlush = lastYield;
    // 入力順の先頭から連続して完了した分だけを state.entries へ反映する (並列でも表示順は入力順)
    const commitReady = () => {
      while (run.nextCommit < list.length && run.results[run.nextCommit]) {
        if (run.cancelled || state.parseRun !== run) return;
        const r = run.results[run.nextCommit]; run.results[run.nextCommit] = null; run.nextCommit++;
        const entry = r.entry;
        if (r.model) {
          const model = r.model;
          model.id = entry.id; model.name = entry.name; model.path = entry.rel; model.size = entry.size; model.ref = entry.ref;
          entry.model = model; run.ok++;
          for (let ai = 0; ai < model.animations.length; ai++) { state.cards.push({ entry, anmIndex: ai }); run.cards++; }
        } else { entry.error = r.error; run.err++; }
        state.entries.push(entry);
        if (entry.model) autoPairEntryPalette(entry);
        run.done++;
      }
    };
    const runWorker = async () => {
      while (true) {
        if (run.cancelled || state.parseRun !== run) return;
        const i = run.nextIssue++;
        if (i >= list.length) return;
        const e = list[i];
        const entry = {
          id: state.nextId++, name: e.name, rel: e.rel, path: e.path, size: e.size, ref: null,
          model: null, error: null, stageRenderer: null,
          plt: null, paletteMode: "embedded", pltBank: 0, paletteManual: false, paletteResolved: null
        };
        let res;
        try {
          // FSA のハンドルはここで初めて File 化する (lazySize の size もここで読む・ワーカー内で分散)
          const f = await RS.Files.ensureFile(e);
          if (!f) throw new Error("ファイルを取得できません");
          if (entry.size == null) entry.size = f.size || 0;
          e.size = entry.size;
          entry.ref = RS.Files.entryToRef(e);
          const model = await RS.SadDispatch.load(entry.ref, e.name, state.tables, { id: entry.id, path: e.rel });
          res = { entry, model, error: null };
        } catch (ex) { res = { entry, model: null, error: String(ex.message || ex) }; }
        if (run.cancelled || state.parseRun !== run) return; // 解析中にクリアされた
        run.results[i] = res;
        run.currentRel = e.rel;
        commitReady();
        const now = performance.now();
        // 最初のページが埋まるまでは短い間隔 (60ms) でカードを出し、その後は集計更新を 180ms 間隔に間引く
        const gap = run.done < state.pageSize ? 60 : 180;
        if (now - lastFlush >= gap || run.done === run.total) { flushParseUI(run); lastFlush = performance.now(); }
        if (now - lastYield > 24) { await new Promise(r => setTimeout(r, 0)); lastYield = performance.now(); }
      }
    };
    const workers = [];
    for (let w = 0; w < Math.min(PARSE_CONCURRENCY, list.length); w++) workers.push(runWorker());
    await Promise.all(workers);
    if (run.cancelled || state.parseRun !== run) return;
    commitReady();
    // 完了: パレット対応を最終確定して仕上げ
    state.parseRun = null;
    state.busy = false;
    els.progressCard.classList.add("rs-hidden"); els.progressFill.style.width = "0%";
    hideParseStatus();
    const palChanged = refreshPalettes();
    updateChipsLive();
    if (state.attachFileId != null) state.attachReeval = true; // ファイルが増えたので、次のステージ表示で衣装パーツの自動選択を再評価する
    if (!state.stage && state.catalogMode === "files") {
      if (palChanged) renderFileCatalog();
      else syncFileCatalogLive();
    }
    const pltApplied = state.entries.filter(e => e.model && e.model.info.bpp === 8 && e.plt && e.paletteMode === "plt").length;
    RS.UI.toast(run.ok + " ファイル / " + fmtInt(run.cards) + " ANM を追加" +
      (pltRes.added ? "・外部 .plt " + pltRes.added + " 件" + (pltApplied ? "（適用 " + pltApplied + " ファイル）" : "") : "") +
      (run.err ? "（失敗 " + run.err + " ファイル）" : ""), run.err ? "info" : "success");
  }

  // 解析開始前 (.plt 読み込み中) の「中止」: 実行をキャンセルし、追加しかけた .plt / テーブルを元に戻す
  function abortLoading(run) {
    if (!run) { RS.UI.busyHide(); return; }
    run.cancelled = true;
    if (run.pltStart != null && state.plts.length > run.pltStart) state.plts.length = run.pltStart;
    if (run.tableChanged && run.prevTables) {
      state.tables.t308 = run.prevTables.t308; state.tables.t326 = run.prevTables.t326;
    }
    if (state.parseRun === run) state.parseRun = null;
    state.busy = false;
    pickToken = null;
    RS.UI.busyHide();
    RS.UI.toast("読み込みを中止しました", "info", 2400);
  }

  // =====================================================================================
  // 外部パレット (.plt)
  //   - ファイル名 (拡張子を除く) が一致する SAD に対応付ける。同ディレクトリ優先。
  //   - 対応付いたら外部パレット バンク 1 を自動適用 (ステージの「パレット」で内蔵 / 各バンクへ切替可)
  // =====================================================================================
  // .plt を並列読み込みする (以前は 1 件ごとに setTimeout(0) で 2,357 件だと 10〜20 秒かかっていた)。
  // run がキャンセルされたら途中結果を残さず中断する。
  async function addPltEntries(entries, run, onProgress) {
    let added = 0, failed = 0, firstError = "";
    const total = entries.length;
    let idx = 0, done = 0, lastYield = performance.now(), lastReport = 0;
    const cancelled = () => !!(run && (run.cancelled || state.parseRun !== run));
    const pending = new Set();
    const worker = async () => {
      while (true) {
        if (cancelled()) return;
        const i = idx++; if (i >= total) return;
        const e = entries[i];
        const rel = e.rel || e.path || e.name;
        const dupKey = rel + "|" + e.name;
        if (!pending.has(dupKey) && !state.plts.some(p => p.rel === rel && p.name === e.name)) {
          pending.add(dupKey);
          const base = RS.Bin.stripExt(e.name).toLowerCase();
          // lazySize でも .plt は File.size を読まず、読み込んだバッファ長を使う
          const item = { id: state.nextPltId++, name: e.name, rel, basename: base, banks: null, bankCount: 0, layout: "", label: "", headerCount: null, size: e.size == null ? 0 : e.size, error: null };
          try {
            const f = await RS.Files.ensureFile(e);
            if (cancelled()) return;
            if (!f) throw new Error("ファイルを取得できません");
            const buf = await f.arrayBuffer();
            if (cancelled()) return;
            item.size = buf.byteLength;
            const plt = RS.Formats.Plt.parse(buf, rel);
            item.banks = plt.banks; item.bankCount = plt.bankCount; item.layout = plt.layout; item.label = plt.label;
            item.headerCount = plt.headerCount; item.size = plt.size;
            added++;
          } catch (ex) {
            if (cancelled()) return;
            item.error = String(ex.message || ex); failed++;
            if (!firstError) firstError = e.name + ": " + item.error;
          }
          if (cancelled()) return;
          state.plts.push(item);
        }
        done++;
        const now = performance.now();
        if (onProgress && now - lastReport >= 100) { lastReport = now; onProgress(done, total); }
        if (now - lastYield > 24) { await new Promise(r => setTimeout(r, 0)); lastYield = performance.now(); }
      }
    };
    const workers = [];
    for (let w = 0; w < Math.min(PLT_CONCURRENCY, total); w++) workers.push(worker());
    await Promise.all(workers);
    if (onProgress && !cancelled()) onProgress(done, total);
    return { added, failed, firstError };
  }

  function findPltFor(entry) {
    if (!entry.model || entry.model.info.bpp !== 8) return null;
    const base = RS.Bin.stripExt(entry.name).toLowerCase();
    const dir = RS.Bin.dirName(entry.rel).toLowerCase();
    const cands = state.plts.filter(p => !p.error && p.banks && p.banks.length && p.basename === base);
    if (!cands.length) return null;
    const same = cands.find(p => RS.Bin.dirName(p.rel).toLowerCase() === dir);
    if (same) return same;
    if (cands.length !== 1) return null;
    // ディレクトリ不明で同名 .plt が 1 件: 同名 SAD も 1 件のときだけ自動対応付け
    const sameNameSads = state.entries.filter(e => e.model && RS.Bin.stripExt(e.name).toLowerCase() === base);
    if (sameNameSads.length > 1) return null;
    return cands[0];
  }

  function applyEntryPalette(entry) {
    const m = entry.model;
    if (!m) { entry.paletteResolved = null; return; }
    if (m.info.bpp !== 8) {
      entry.paletteResolved = null;
      if (entry.stageRenderer) entry.stageRenderer.setPalette(null);
      return;
    }
    let pal = null;
    if (entry.plt && entry.paletteMode === "plt") {
      const banks = entry.plt.banks || [];
      const bi = Math.max(0, Math.min(banks.length - 1, entry.pltBank | 0));
      if (banks[bi]) pal = banks[bi];
    }
    entry.paletteResolved = pal;
    if (entry.stageRenderer) entry.stageRenderer.setPalette(pal);
  }

  // 1 ファイル分のパレット自動対応付け (段階表示でファイル到着ごとに呼ぶ)
  function autoPairEntryPalette(e) {
    if (!e.model) return;
    const prevPlt = e.plt;
    e.plt = findPltFor(e);
    if (e.plt !== prevPlt) {
      e.paletteManual = false;
      if (e.plt) { e.paletteMode = "plt"; e.pltBank = 0; }
      else { e.paletteMode = "embedded"; e.pltBank = 0; }
    }
    if (!e.plt || e.paletteMode !== "plt") { e.paletteMode = "embedded"; e.pltBank = 0; }
    else e.pltBank = Math.max(0, Math.min(e.plt.banks.length - 1, e.pltBank | 0));
    applyEntryPalette(e);
  }

  function refreshPalettes() {
    let anyChanged = false;
    for (const e of state.entries) {
      if (!e.model) continue;
      const prevPlt = e.plt;
      e.plt = findPltFor(e);
      if (e.plt !== prevPlt) {
        // 新しく対応付いた (または外れた): 自動選択に戻す
        anyChanged = true;
        e.paletteManual = false;
        if (e.plt) { e.paletteMode = "plt"; e.pltBank = 0; }
        else { e.paletteMode = "embedded"; e.pltBank = 0; }
      }
      if (!e.plt || e.paletteMode !== "plt") { e.paletteMode = "embedded"; e.pltBank = 0; }
      else e.pltBank = Math.max(0, Math.min(e.plt.banks.length - 1, e.pltBank | 0));
      applyEntryPalette(e);
    }
    return anyChanged;
  }

  function setPaletteChoice(entry, mode, bank) {
    entry.paletteManual = true;
    if (mode !== "plt" || !entry.plt) { entry.paletteMode = "embedded"; entry.pltBank = 0; }
    else {
      entry.paletteMode = "plt";
      entry.pltBank = Math.max(0, Math.min(entry.plt.banks.length - 1, bank | 0));
    }
    applyEntryPalette(entry);
  }

  // ---- 操作バーのパレット切替 (外部 .plt がある 8bpp SAD のみ表示) --------------------------------
  function paletteChoiceValues(e) {
    if (!e || !e.model || e.model.info.bpp !== 8 || !e.plt) return null;
    const out = ["embedded"];
    for (let bi = 0; bi < e.plt.bankCount; bi++) out.push("plt:" + bi);
    return out;
  }
  function paletteChoiceLabel(e, value) {
    if (value === "embedded") return "内蔵パレット";
    const bi = parseInt(value.split(":")[1], 10) || 0;
    return e.plt.bankCount === 1 ? "外部 .plt" : "外部 .plt " + (bi + 1) + "/" + e.plt.bankCount;
  }
  function currentPaletteValue(e) {
    return (e && e.plt && e.paletteMode === "plt") ? ("plt:" + e.pltBank) : "embedded";
  }
  function buildPaletteBar(st) {
    const e = st.entry, vals = paletteChoiceValues(e);
    if (!vals) { els.palGroup.hidden = true; clear(els.palSelect); return; }
    els.palGroup.hidden = false;
    clear(els.palSelect);
    for (const v of vals) els.palSelect.appendChild(el("option", { value: v, text: paletteChoiceLabel(e, v) }));
    syncPaletteBar(st);
  }
  function syncPaletteBar(st) {
    const e = st.entry, vals = paletteChoiceValues(e);
    if (!vals) { els.palGroup.hidden = true; return; }
    els.palGroup.hidden = false;
    const cur = currentPaletteValue(e);
    if (els.palSelect.value !== cur) els.palSelect.value = cur;
    const infoSel = els.stageInfo.querySelector("select.rs-pal-select");
    if (infoSel && infoSel.value !== cur) infoSel.value = cur;
  }
  function applyPaletteValue(e, value) {
    if (value === "embedded") setPaletteChoice(e, "embedded", 0);
    else setPaletteChoice(e, "plt", parseInt(value.split(":")[1], 10) || 0);
    const cur = state.stage;
    if (cur && cur.entry === e) {
      syncPaletteBar(cur);
      applyStageChange(cur, { fit: false, rebuildFilm: true });
    }
  }
  function stepPalette(delta) {
    const st = state.stage; if (!st) return;
    const e = st.entry, vals = paletteChoiceValues(e);
    if (!vals || vals.length < 2) return;
    const cur = currentPaletteValue(e);
    const i = Math.max(0, vals.indexOf(cur));
    const next = vals[((i + delta) % vals.length + vals.length) % vals.length];
    applyPaletteValue(e, next);
  }

  // .plt 追加後などに、表示中の一覧 / ステージへ反映する
  function afterPaletteRefresh() {
    rebuildChips();
    const st = state.stage;
    if (st) {
      applyEntryPalette(st.entry);
      buildPaletteBar(st);
      applyStageChange(st, { fit: false, rebuildFilm: true });
    } else if (state.entries.length) {
      renderCatalog();
    }
  }

  function clearAll() {
    // 解析中にクリアされた場合は解析をキャンセルしてから一覧を消す
    const wasParsing = !!state.parseRun;
    if (state.parseRun) { state.parseRun.cancelled = true; state.parseRun = null; }
    state.busy = false;
    pickToken = null;
    RS.UI.busyHide();
    hideParseStatus();
    els.progressCard.classList.add("rs-hidden"); els.progressFill.style.width = "0%";
    stopPlaybackInternal();
    if (state.stage && state.stage.filmThumbs) state.stage.filmThumbs.reset();
    state.stage = null; state.preferredDir = null;
    state.thumbs.reset();
    state.store.releaseAll();
    state.entries = []; state.cards = []; state.filtered = []; state.filteredFiles = []; state.filter = "all"; state.query = ""; state.page = 1;
    state.seriesFilter = "all"; state.jobFilter = "all"; state.bodyChipNamesSig = "";
    state.catalogMode = "files"; state.activeFileId = null; state.filesPage = 1; state.filesQuery = ""; state.showEmptyAnms = false;
    state.chipSig = ""; state.fileShown = null;
    state.attachments = []; state.attachFileId = null; state.attachPt = false; state.attachInfo = null; state.attachReeval = false;
    state.plts = [];
    state.tables = { t308: RS.C4Tables.t308, t326: RS.C4Tables.t326 };
    els.searchInput.value = "";
    els.stageSection.hidden = true; els.catalogSection.hidden = true; els.dropSection.hidden = false; els.dropzone.classList.remove("rs-hidden");
    els.pageHead.hidden = false; els.fileBar.hidden = true; els.formatChips.hidden = false;
    els.bodyFilter.hidden = true; els.jobSelect.replaceChildren(); els.jobSelect.dataset.sig = ""; els.bodyTagStats.textContent = "";
    clear(els.grid); clear(els.formatChips); clear(els.seriesChips); clear(els.summaryStats);
    els.resultInfo.replaceChildren();
    try { history.replaceState({ rsView: "sadCatalog" }, ""); } catch (e) { /* ignore */ }
    RS.UI.toast(wasParsing ? "解析を中止して一覧をクリアしました" : "一覧をクリアしました");
  }

  // =====================================================================================
  // catalog
  // =====================================================================================
  function chipData() {
    const counts = { OLD540: 0, C4: 0, ENC_V1: 0 };
    const okEntries = state.entries.filter(e => e.model);
    for (const e of okEntries) { const k = e.model.format.kind; counts[k] = (counts[k] || 0) + 1; }
    const errCount = state.entries.length - okEntries.length;
    const defs = [["all", "すべて", okEntries.length + errCount]];
    if (counts.OLD540) defs.push(["OLD540", "旧540", counts.OLD540]);
    if (counts.C4) defs.push(["C4", "!C4", counts.C4]);
    if (counts.ENC_V1) defs.push(["ENC_V1", "ENC_V1", counts.ENC_V1]);
    if (errCount) defs.push(["error", "エラー", errCount]);
    const pltOk = state.plts.filter(p => !p.error).length;
    const pltApplied = state.entries.filter(e => e.model && e.model.info.bpp === 8 && e.plt && e.paletteMode === "plt").length;
    return { defs, okCount: okEntries.length, errCount, pltOk, pltApplied };
  }
  function renderSummaryStats(cd) {
    const stats = [
      el("span", {}, el("span", { class: "rs-summary-strong", text: fmtInt(cd.okCount) }), " ファイル"),
      el("span", { class: "rs-stat-sep" }),
      el("span", {}, el("span", { class: "rs-summary-strong", text: fmtInt(state.cards.length) }), " ANM"),
      el("span", { class: "rs-stat-sep" }),
      el("span", { text: cd.errCount ? "読み込み失敗 " + cd.errCount + " 件" : "エラーなし" })
    ];
    if (cd.pltOk) {
      stats.push(el("span", { class: "rs-stat-sep" }));
      stats.push(el("span", { text: "外部 .plt " + cd.pltOk + " 件" + (cd.pltApplied ? "（適用 " + cd.pltApplied + " ファイル）" : "") }));
    }
    els.summaryStats.replaceChildren(...stats);
  }
  function rebuildChips() {
    const box = els.formatChips;
    clear(box);
    const cd = chipData();
    for (const [value, label, count] of cd.defs) {
      const b = el("button", { class: "rs-chip" + (state.filter === value ? " is-active" : ""), type: "button" }, label, el("span", { class: "rs-chip-count", text: fmtInt(count) }));
      b.addEventListener("click", () => { if (state.catalogMode !== "files") return; state.filter = value; state.page = 1; state.filesPage = 1; rebuildChips(); applyFilter(); });
      box.appendChild(b);
    }
    state.chipSig = cd.defs.map(d => d[0]).join("|");
    renderSummaryStats(cd);
  }
  // 解析中のライブ更新: チップの種類が変わらない限りボタンを作り直さず件数だけ書き換える
  function updateChipsLive() {
    const cd = chipData();
    const sig = cd.defs.map(d => d[0]).join("|");
    if (sig !== state.chipSig) { rebuildChips(); return; }
    const btns = els.formatChips.querySelectorAll(".rs-chip");
    for (let i = 0; i < btns.length && i < cd.defs.length; i++) {
      const cnt = btns[i].querySelector(".rs-chip-count");
      const txt = fmtInt(cd.defs[i][2]);
      if (cnt && cnt.textContent !== txt) cnt.textContent = txt;
    }
    renderSummaryStats(cd);
  }

  function applyFilter() {
    state.page = 1;
    if (state.catalogMode === "files") { state.filesQuery = state.query; state.filesPage = 1; }
    renderCatalog();
  }

  // =====================================================================================
  // costume body filter: cosbody の標準ファイル名の本体だけをシリーズ / 職種で絞り込む
  // =====================================================================================
  const COSBODY_PATH_RE = /(^|[\\/])cosbody([\\/]|$)/i;
  const BODY_NON_TARGET_RE = /_FX(?:_|\.|$)|_CHFX|_CH_FX|_PT(?:_|\.|$)|_CHPT|_CH_PT|_EFF(?:_|\.|$)|WP_EFF|SWING|WING|WEAPON|_CANNON|_SHIELD|_MW(?:_|\.|$)|_SW(?:_|\.|$)|_WG(?:_|\.|$)|SKIN_EFF|_FRONT|_BACK|_AVATAR/i;

  function entryIsCosbody(e) {
    return COSBODY_PATH_RE.test(String((e && (e.rel || e.path)) || ""));
  }
  function bodyTagOf(e) {
    if (!e) return null;
    if (e._bodyTag !== undefined) return e._bodyTag;
    let tag = null;
    if (entryIsCosbody(e) && RS.SadCostume && RS.SadCostume.lookupBody) {
      tag = RS.SadCostume.lookupBody(e.name || e.rel || "");
    }
    e._bodyTag = tag;
    return tag;
  }
  function looksLikeBodyFile(name) {
    const base = String(name || "").replace(/\.sad$/i, "");
    if (!base || BODY_NON_TARGET_RE.test(base)) return false;
    return true;
  }
  function bodySeriesOrder(key) {
    let m = /^Cos(\d+)$/.exec(key);
    if (m) return [0, parseInt(m[1], 10)];
    m = /^Collabo(\d+)$/.exec(key);
    if (m) return [1, parseInt(m[1], 10)];
    return [2, key];
  }
  function bodyFilterData() {
    const series = new Map(), jobs = new Set();
    let hasCosbody = false, tagged = 0, unmatched = 0;
    for (const e of state.entries) {
      const inCosbody = entryIsCosbody(e);
      if (inCosbody) hasCosbody = true;
      const t = bodyTagOf(e);
      if (t) {
        tagged++;
        series.set(t.series, (series.get(t.series) || 0) + 1);
        jobs.add(t.job);
      } else if (inCosbody && looksLikeBodyFile(e.name || e.rel)) {
        unmatched++;
      }
    }
    const seriesList = [...series.entries()].sort((a, b) => {
      const oa = bodySeriesOrder(a[0]), ob = bodySeriesOrder(b[0]);
      if (oa[0] !== ob[0]) return oa[0] - ob[0];
      return oa[1] < ob[1] ? -1 : (oa[1] > ob[1] ? 1 : 0);
    });
    return { hasCosbody, tagged, unmatched, seriesList, jobs: [...jobs].sort((a, b) => a - b) };
  }
  function updateBodyFilterUI() {
    const data = bodyFilterData();
    const visible = state.catalogMode === "files" && data.hasCosbody && data.tagged > 0;
    if (!visible) {
      els.bodyFilter.hidden = true;
      clear(els.seriesChips); els.jobSelect.replaceChildren(); els.jobSelect.dataset.sig = "";
      els.bodyTagStats.textContent = "";
      state.bodyChipNamesSig = "";
      if (state.catalogMode === "files") { state.seriesFilter = "all"; state.jobFilter = "all"; }
      return;
    }
    if (state.seriesFilter !== "all" && !data.seriesList.some(x => x[0] === state.seriesFilter)) state.seriesFilter = "all";
    if (state.jobFilter !== "all" && !data.jobs.includes(state.jobFilter)) state.jobFilter = "all";
    els.bodyFilter.hidden = false;

    const namesSig = data.seriesList.map(x => x[0]).join("|");
    if (state.bodyChipNamesSig !== namesSig || els.seriesChips.children.length !== data.seriesList.length + 1) {
      clear(els.seriesChips);
      const addChip = (value, label) => {
        const b = el("button", { class: "rs-chip", type: "button", dataset: { value } }, label, el("span", { class: "rs-chip-count" }));
        b.addEventListener("click", () => {
          if (state.catalogMode !== "files") return;
          state.seriesFilter = value;
          applyFilter();
        });
        els.seriesChips.appendChild(b);
      };
      addChip("all", "すべて");
      for (const [s] of data.seriesList) addChip(s, s);
      state.bodyChipNamesSig = namesSig;
    }
    const counts = [data.tagged, ...data.seriesList.map(x => x[1])];
    const chipEls = els.seriesChips.querySelectorAll(".rs-chip");
    for (let i = 0; i < chipEls.length; i++) {
      const b = chipEls[i];
      const cnt = b.querySelector(".rs-chip-count");
      if (cnt) cnt.textContent = fmtInt(counts[i] || 0);
      b.classList.toggle("is-active", b.dataset.value === state.seriesFilter);
    }

    const jobSig = data.jobs.join(",");
    if (els.jobSelect.dataset.sig !== jobSig) {
      const opts = [el("option", { value: "all", text: "すべての職種" })];
      for (const j of data.jobs) opts.push(el("option", { value: String(j), text: (RS.SadCostume.JOB_NAMES && RS.SadCostume.JOB_NAMES[j]) || ("職種 " + j) }));
      els.jobSelect.replaceChildren(...opts);
      els.jobSelect.dataset.sig = jobSig;
    }
    els.jobSelect.value = data.jobs.includes(state.jobFilter) ? String(state.jobFilter) : "all";
    if (els.jobSelect.value === "all" && state.jobFilter !== "all") state.jobFilter = "all";

    let stats = "本体判定: 標準ファイル名 " + fmtInt(data.tagged) + " 件 / 未判定 " + fmtInt(data.unmatched) + " 件";
    if (data.unmatched > 0) stats += "（未判定のファイルは「すべて」のときだけ表示されます）";
    els.bodyTagStats.textContent = stats;
  }

  // ANM 名: 韓国語の原名を日本語の対応表 (RS.AnmNames) で日本語に置き換えて表示する。
  // 対応表に無い名前は原名のまま。原文はカードの小さな併記・ツールチップ・情報カードに残す。
  function anmNameInfo(m, idx) {
    const nm = (m.animationNames && m.animationNames[idx]) || "";
    const ja = nm ? RS.AnmNames.translate(nm) : null;
    return { nm, ja: (ja != null && ja !== nm) ? ja : null };
  }
  // 「日本語（原文）」形式 (翻訳が無ければ原文のみ、空なら "")
  function anmDisplayName(m, idx) {
    return RS.AnmNames.withOriginal((m.animationNames && m.animationNames[idx]) || "");
  }
  function labelOfIndex(m, idx) {
    const nm = anmDisplayName(m, idx);
    return nm ? idx + " " + nm : "ANM " + idx;
  }
  function cardLabel(m, idx) {
    return anmDisplayName(m, idx) || ("ANM " + idx);
  }

  // 代表アニメ: 最初にフレームがある ANM (無ければ 0)
  function representativeAnmIndex(m) {
    for (let i = 0; i < m.animations.length; i++) {
      const a = m.animations[i];
      if (a.frameCount > 0) return i;
    }
    return 0;
  }
  // 正面方向: 8方向 (5方向以上) の ANM は 4 (S = 手前向き)。4方向などは 0。
  function frontDirection(a) {
    const dc = Math.max(1, (a && a.directCount) || 1);
    return dc > 4 ? 4 : 0;
  }

  // サムネイル用合成: ステージと同じ LINK ルール (1 段 + 安全策) を適用し、通常合成 (source-over) で描く。
  // メインが白マスクでリンク先が色付きの場合は、白フチを避けるため色付きのリンク先だけを使う。
  function composeThumbCanvas(model, renderer, anmIndex, dir, frame) {
    const chain = SC.resolveLinkChain(model, renderer, anmIndex, frame, dir, true);
    const layerOpts = { color: true, blend: true, rawBlend: false, shadow: false, layer: false };
    let parts = chain.map(ai => {
      const spr = SC.spriteForAnm(model, ai, frame, dir);
      return { ai, spr, comp: renderer.compose(spr, layerOpts) };
    });
    // 白マスク + 色付き LINK: 色付き側だけを通常の不透明スプライトとして描く (LINK 色側の FX も適用しない)
    const coloredOnly = parts.length >= 2 && SC.colorLayerIsMask(renderer, parts[0].spr) && !SC.colorLayerIsMask(renderer, parts[1].spr);
    if (coloredOnly) parts = [parts[1]];
    const live = [];
    for (const p of parts) {
      if (!p.comp || p.comp.empty || !p.comp.canvas) continue;
      // 透明背景の加算系 FX (PutMethod 0..6) はステージと同じ発光表示にする (黒背景付きの発光スプライト対策)。
      // LINK 色側 (他の ANM の linkAnm 先) は通常の不透明スプライトのまま。
      const anm = model.animations[p.ai];
      const pm = anm ? (anm.putMethod | 0) : 7;
      let c = p.comp;
      if (pm >= 0 && pm <= 6 && !coloredOnly && !SC.isLinkTargetAnm(model, p.ai)) {
        const cv = RS.Pixels.createCanvas(p.comp.canvas.width, p.comp.canvas.height);
        const fg = cv.getContext("2d");
        fg.imageSmoothingEnabled = false;
        SC.drawPutCanvas(fg, p.comp.canvas, 0, 0, pm, SC.anmOpacity(anm, frame));
        c = { canvas: cv, width: p.comp.width, height: p.comp.height, anchorX: p.comp.anchorX, anchorY: p.comp.anchorY, empty: false };
      }
      live.push(c);
    }
    if (!live.length) return null;
    if (live.length === 1) return live[0];
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const c of live) {
      l = Math.min(l, -c.anchorX); t = Math.min(t, -c.anchorY);
      r = Math.max(r, c.canvas.width - c.anchorX); b = Math.max(b, c.canvas.height - c.anchorY);
    }
    const w = Math.max(1, Math.round(r - l)), hh = Math.max(1, Math.round(b - t));
    const canvas = RS.Pixels.createCanvas(w, hh);
    const g = canvas.getContext("2d"); g.imageSmoothingEnabled = false;
    for (const c of live) g.drawImage(c.canvas, Math.round(-c.anchorX - l), Math.round(-c.anchorY - t));
    return { canvas, width: w, height: hh, anchorX: -l, anchorY: -t, empty: false };
  }

  function scrollToCatalogTop() {
    const y = els.catalogSection.getBoundingClientRect().top + window.scrollY - 72;
    window.scrollTo(0, Math.max(0, y));
  }
  function updatePagers(opts) {
    RS.UI.pager(els.pager, opts);
    RS.UI.pager(els.pagerTop, Object.assign({}, opts, { compact: true }));
  }

  // ---- 2 段階カタログ: ファイル一覧 (1 SAD = 1 カード) → ANM 一覧 (選択ファイル) --------------------
  function fileSearchHay(e) {
    if (e._hay) return e._hay;
    const m = e.model;
    let hay = e.rel + " " + e.name + " " + (e.error || "");
    if (m) {
      const names = (m.animationNames || []).filter(Boolean);
      const namesJa = names.map(n => RS.AnmNames.translate(n) || "").filter(Boolean);
      hay += " " + (m.sadName || "") + " " + names.join(" ") + " " + namesJa.join(" ") + " " + m.format.kind + " " + m.format.label;
    }
    e._hay = hay.toLowerCase();
    return e._hay;
  }

  function computeFileList() {
    const tokens = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const bodyOnly = state.seriesFilter !== "all" || state.jobFilter !== "all";
    const out = [];
    for (const e of state.entries) {
      const isErr = !!e.error;
      if (state.filter === "error") { if (!isErr) continue; }
      else if (isErr) { if (state.filter !== "all") continue; }
      else if (state.filter !== "all" && e.model.format.kind !== state.filter) continue;
      if (bodyOnly) {
        const t = bodyTagOf(e);
        if (!t) continue;
        if (state.seriesFilter !== "all" && t.series !== state.seriesFilter) continue;
        if (state.jobFilter !== "all" && t.job !== state.jobFilter) continue;
      }
      if (tokens.length) { const hay = fileSearchHay(e); if (!tokens.every(t => hay.indexOf(t) >= 0)) continue; }
      out.push({ entry: e, anmIndex: -1, error: isErr ? e.error : null, file: true });
    }
    return out;
  }

  function computeAnmList(entry) {
    const m = entry.model;
    const tokens = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];
    let emptyCount = 0;
    for (let i = 0; i < m.animations.length; i++) {
      const a = m.animations[i];
      const isEmpty = !(a.frameCount > 0);
      if (isEmpty) emptyCount++;
      if (tokens.length) {
        const nm = (m.animationNames && m.animationNames[i]) || "";
        const ja = nm ? (RS.AnmNames.translate(nm) || "") : "";
        const hay = (nm + " " + ja + " " + i + " " + pad(i, 2) + " " + pad(i, 3) + " #" + i + " anm" + i + " " + (a.sourceName || "")).toLowerCase();
        if (!tokens.every(t => hay.indexOf(t) >= 0)) continue;
      }
      if (isEmpty && !state.showEmptyAnms) continue;
      out.push({ entry, anmIndex: i, isEmpty });
    }
    return { list: out, emptyCount };
  }

  function renderCatalog() {
    els.catalogSection.hidden = false; els.dropSection.hidden = true; els.stageSection.hidden = true;
    if (state.catalogMode === "anms" && state.activeFileId != null) renderAnmCatalog();
    else renderFileCatalog();
  }

  // レベル 1: ファイル一覧
  function updateFileResultInfo(total, start, shownCount) {
    els.resultInfo.replaceChildren(
      el("span", { text: fmtInt(total) + " ファイル中 " + fmtInt(start + 1) + "–" + fmtInt(start + shownCount) + " を表示" }),
      el("span", { text: "カードをクリックすると、そのファイルの ANM 一覧を開きます" })
    );
  }
  function updateFilePager(pageCount) {
    updatePagers({
      page: state.page, pageCount,
      onChange: p => { state.page = p; state.filesPage = p; renderCatalog(); scrollToCatalogTop(); }
    });
  }
  function makeFileCard(item) {
    const e = item.entry;
    if (item.error) {
      const card = el("button", { class: "rs-card is-error", type: "button" },
        el("div", { class: "rs-card-thumb" }, el("div", { class: "rs-error-mark", text: "!" })),
        el("div", { class: "rs-card-body" },
          el("div", { class: "rs-card-title" }, el("span", { class: "rs-card-label", text: e.name })),
          el("div", { class: "rs-card-file", text: e.error }),
          el("div", { class: "rs-card-meta" }, RS.UI.formatBadge("ERROR"))));
      card.title = e.rel + "\n" + e.error;
      card.addEventListener("click", () => openErrorModal(e));
      return card;
    }
    const m = e.model, f = m.format;
    const rep = representativeAnmIndex(m);
    const repAnm = m.animations[rep];
    const nonEmpty = m.animations.filter(a => a.frameCount > 0).length;
    const cv = el("canvas", { width: TW, height: TH });
    const meta = el("div", { class: "rs-card-meta" }, RS.UI.formatBadge(f.kind));
    meta.appendChild(el("span", { text: fmtInt(m.animations.length) + " ANM" }));
    if (nonEmpty < m.animations.length) meta.appendChild(el("span", { class: "rs-card-note", text: "· 空 " + (m.animations.length - nonEmpty) }));
    if (e.plt && e.paletteMode === "plt" && m.info.bpp === 8) meta.appendChild(el("span", { class: "rs-card-note", text: "· 外部 .plt" }));
    const repLabel = repAnm && repAnm.frameCount > 0 ? ("#" + pad(rep, 2) + " " + cardLabel(m, rep)) : "フレームなし";
    const dirSub = RS.Bin.dirName(e.rel);
    const card = el("button", { class: "rs-card", type: "button" },
      el("div", { class: "rs-card-thumb" }, cv),
      el("div", { class: "rs-card-body" },
        el("div", { class: "rs-card-title" }, el("span", { class: "rs-card-label", text: e.name })),
        el("div", { class: "rs-card-file", text: (dirSub ? dirSub + " / " : "") + (m.sadName || "—") }),
        meta));
    card.title = e.rel + (m.sadName ? " ・ " + m.sadName : "") + "\n代表: " + repLabel + " — " + m.animations.length + " ANM（空 " + (m.animations.length - nonEmpty) + "）\n形式: " + f.label + (f.detail ? " (" + f.detail + ")" : "");
    card.addEventListener("click", () => enterFileView(e.id));
    const myEntry = e;
    state.thumbs.observe(card, async () => {
      if (cv.dataset.done) return; cv.dataset.done = "1";
      const mm = myEntry.model;
      const rIdx = representativeAnmIndex(mm);
      const aa = mm.animations[rIdx];
      if (!aa || !aa.frameCount) { if (cv.isConnected) RS.Pixels.drawText(cv, "フレームなし"); return; }
      try {
        await state.store.ensure(mm);
        if (!cv.isConnected) return;
        const tmp = new RS.Renderer.FrameRenderer(mm);
        if (myEntry.paletteResolved) tmp.setPalette(myEntry.paletteResolved);
        const dir = frontDirection(aa);
        const f0 = mm.info.imageMode === "raw" ? 0 : firstVisibleFrame(mm, tmp, rIdx, dir);
        const comp = composeThumbCanvas(mm, tmp, rIdx, dir, f0);
        if (!cv.isConnected) return;
        if (!comp) RS.Pixels.drawText(cv, "空フレーム");
        else RS.Pixels.drawFit(cv.getContext("2d"), comp.canvas, TW, TH, { padding: 10, maxScale: 4 });
      } catch (err) { if (cv.isConnected) RS.Pixels.drawText(cv, "描画エラー", "#b3261e"); }
    });
    return card;
  }

  function renderFileCatalog() {
    state.catalogMode = "files"; state.activeFileId = null;
    els.fileBar.hidden = true;
    els.formatChips.hidden = false;
    els.searchInput.placeholder = "ファイル名・セット名・ANM 名で絞り込み（例: ANGEL, 歩き, 待機）";
    updateBodyFilterUI();
    const list = computeFileList();
    state.filteredFiles = list;
    const pageCount = Math.max(1, Math.ceil(list.length / state.pageSize));
    state.page = clamp(state.page, 1, pageCount);
    state.filesPage = state.page;
    const start = (state.page - 1) * state.pageSize;
    const items = list.slice(start, start + state.pageSize);
    state.thumbs.reset();
    clear(els.grid);
    state.fileShown = { page: state.page, start, pageCount, items: items.slice(), listLen: list.length };

    if (!items.length) {
      if (state.busy && state.parseRun) {
        // 解析開始直後 (まだ 1 件も完了していない): 空メッセージは出さず解析中表示に任せる
        els.emptyMsg.classList.add("rs-hidden");
        els.resultInfo.replaceChildren(el("span", { text: "0 件" }));
      } else {
        const bodyOnly = state.seriesFilter !== "all" || state.jobFilter !== "all";
        els.emptyMsg.textContent = state.filter === "error" ? "読み込みに失敗したファイルはありません。"
          : (state.entries.length ? (bodyOnly ? "条件に一致する本体がありません。シリーズを「すべて」、職種を「すべての職種」に戻すと解除できます。" : "条件に一致する SAD ファイルがありません。") : "SAD ファイルがありません。");
        els.emptyMsg.classList.remove("rs-hidden");
        els.resultInfo.replaceChildren(el("span", { text: "0 件" }));
      }
      updatePagers({ page: 1, pageCount: 1, onChange: () => {} });
      return;
    }
    els.emptyMsg.classList.add("rs-hidden");
    updateFileResultInfo(list.length, start, items.length);

    const frag = document.createDocumentFragment();
    for (const item of items) frag.appendChild(makeFileCard(item));
    els.grid.appendChild(frag);

    updateFilePager(pageCount);
  }

  // 解析中の追記更新: 現在のページ / 絞り込みを保ったまま、増えたカードだけをグリッドへ追加する
  function syncFileCatalogLive() {
    if (state.stage || state.catalogMode !== "files" || els.catalogSection.hidden) return;
    updateBodyFilterUI();
    const list = computeFileList();
    state.filteredFiles = list;
    const pageCount = Math.max(1, Math.ceil(list.length / state.pageSize));
    state.page = clamp(state.page, 1, pageCount);
    state.filesPage = state.page;
    const start = (state.page - 1) * state.pageSize;
    const items = list.slice(start, start + state.pageSize);
    const shown = state.fileShown;
    if (shown && shown.page === state.page && shown.start === start && shown.listLen === list.length && shown.pageCount === pageCount) return;
    let prefixOk = !!(shown && shown.page === state.page && shown.start === start && shown.items.length <= items.length);
    if (prefixOk) {
      for (let k = 0; k < shown.items.length; k++) {
        if (shown.items[k].entry.id !== items[k].entry.id) { prefixOk = false; break; }
      }
    }
    if (!prefixOk) { renderFileCatalog(); return; }
    const from = shown.items.length;
    if (items.length > from) {
      const frag = document.createDocumentFragment();
      for (let k = from; k < items.length; k++) frag.appendChild(makeFileCard(items[k]));
      els.grid.appendChild(frag);
      shown.items = items.slice();
      els.emptyMsg.classList.add("rs-hidden");
    }
    shown.listLen = list.length;
    if (shown.items.length) updateFileResultInfo(list.length, start, shown.items.length);
    if (shown.pageCount !== pageCount) { shown.pageCount = pageCount; updateFilePager(pageCount); }
  }

  // レベル 2: 選択ファイルの ANM 一覧
  function renderAnmCatalog() {
    const e = state.entries.find(x => x.id === state.activeFileId);
    if (!e || !e.model) { showFilesLevel(); return; }
    const m = e.model, f = m.format;
    els.fileBar.hidden = false;
    clear(els.fileBarBadges);
    els.fileBarBadges.appendChild(RS.UI.formatBadge(f.kind));
    if (f.newLayout) els.fileBarBadges.appendChild(RS.UI.badgeEl("新レイアウト", "b540"));
    if (e.plt && e.paletteMode === "plt" && m.info.bpp === 8) els.fileBarBadges.appendChild(RS.UI.badgeEl("外部 .plt", "basset"));
    els.fileBarName.textContent = e.name;
    els.fileBarSub.textContent = [RS.Bin.dirName(e.rel), m.sadName, "ANM " + m.animations.length].filter(Boolean).join(" ・ ");
    const emptyTotal = m.animations.filter(a => !(a.frameCount > 0)).length;
    els.btnEmptyAnms.hidden = emptyTotal === 0;
    els.btnEmptyAnms.textContent = "空の ANM を表示 (" + emptyTotal + ")";
    els.btnEmptyAnms.setAttribute("aria-pressed", state.showEmptyAnms ? "true" : "false");
    els.formatChips.hidden = true;
    els.bodyFilter.hidden = true;
    els.searchInput.placeholder = "ANM 名・番号で絞り込み（例: 歩き, 待機, 攻撃, 2, #3）";

    const comp = computeAnmList(e);
    const list = comp.list, emptyCount = comp.emptyCount;
    state.filtered = list;
    const pageCount = Math.max(1, Math.ceil(list.length / state.pageSize));
    state.page = clamp(state.page, 1, pageCount);
    const start = (state.page - 1) * state.pageSize;
    const items = list.slice(start, start + state.pageSize);
    state.thumbs.reset();
    clear(els.grid);

    if (!items.length) {
      els.emptyMsg.textContent = m.animations.length === 0 ? "このファイルには ANM がありません。"
        : (state.query.trim() ? "条件に一致する ANM がありません。" : "表示できる ANM がありません。「空の ANM を表示」で空 ANM を表示できます。");
      els.emptyMsg.classList.remove("rs-hidden");
      els.resultInfo.replaceChildren(el("span", { text: "0 件" }));
      updatePagers({ page: 1, pageCount: 1, onChange: () => {} });
      return;
    }
    els.emptyMsg.classList.add("rs-hidden");
    const rightText = "全 " + m.animations.length + " ANM" + (emptyCount && !state.showEmptyAnms ? "（空 " + emptyCount + " 件は非表示）" : "") + " ・ カードをクリックすると詳細ステージ";
    els.resultInfo.replaceChildren(
      el("span", { text: fmtInt(list.length) + " 件中 " + fmtInt(start + 1) + "–" + fmtInt(Math.min(start + state.pageSize, list.length)) + " を表示" }),
      el("span", { text: rightText })
    );

    const frag = document.createDocumentFragment();
    for (let k = 0; k < items.length; k++) {
      const item = items[k], anm = m.animations[item.anmIndex];
      const nameInfo = anmNameInfo(m, item.anmIndex);
      const primaryName = nameInfo.ja || nameInfo.nm || ("ANM " + item.anmIndex);
      const cv = el("canvas", { width: TW, height: TH });
      const meta = el("div", { class: "rs-card-meta" }, RS.UI.formatBadge(f.kind));
      if (anm.frameCount > 0) meta.append(el("span", { text: anm.frameCount + "F" }), el("span", { text: anm.directCount + "方向" }));
      else meta.append(el("span", { class: "rs-card-note", text: "空 (0F)" }));
      if (anm.linkAnm !== 0xFFFF && SC.validLink(anm.linkAnm, m)) meta.appendChild(el("span", { class: "rs-card-note", text: "· LINK" }));
      const titleRow = el("div", { class: "rs-card-title" },
        el("span", { class: "rs-card-idx", text: "#" + pad(item.anmIndex, 2) }),
        el("span", { class: "rs-card-label", text: primaryName }));
      if (nameInfo.ja) titleRow.appendChild(el("span", { class: "rs-card-label-orig", text: nameInfo.nm }));
      const card = el("button", { class: "rs-card", type: "button" },
        el("div", { class: "rs-card-thumb" }, cv),
        el("div", { class: "rs-card-body" },
          titleRow,
          el("div", { class: "rs-card-file", text: e.rel }),
          meta));
      card.title = e.rel + "\n#" + item.anmIndex + " " + (anmDisplayName(m, item.anmIndex) || "(ANM 名なし)") + " — " + anm.frameCount + "F / " + anm.directCount + "方向";
      const absPos = start + k;
      card.addEventListener("click", () => openStage(absPos));
      frag.appendChild(card);
      const myItem = item;
      state.thumbs.observe(card, async () => {
        if (cv.dataset.done) return; cv.dataset.done = "1";
        const mm = myItem.entry.model, aa = mm.animations[myItem.anmIndex];
        if (!aa.frameCount) { if (cv.isConnected) RS.Pixels.drawText(cv, "フレームなし"); return; }
        try {
          await state.store.ensure(mm);
          if (!cv.isConnected) return;
          const tmp = new RS.Renderer.FrameRenderer(mm);
          if (myItem.entry.paletteResolved) tmp.setPalette(myItem.entry.paletteResolved);
          const dir = frontDirection(aa);
          const f0 = mm.info.imageMode === "raw" ? 0 : firstVisibleFrame(mm, tmp, myItem.anmIndex, dir);
          const comp = composeThumbCanvas(mm, tmp, myItem.anmIndex, dir, f0);
          if (!cv.isConnected) return;
          if (!comp) RS.Pixels.drawText(cv, "空フレーム");
          else RS.Pixels.drawFit(cv.getContext("2d"), comp.canvas, TW, TH, { padding: 10, maxScale: 4 });
        } catch (err) { if (cv.isConnected) RS.Pixels.drawText(cv, "描画エラー", "#b3261e"); }
      });
    }
    els.grid.appendChild(frag);

    updatePagers({ page: state.page, pageCount, onChange: p => { state.page = p; renderCatalog(); scrollToCatalogTop(); } });
  }

  // ---- レベル切替 ---------------------------------------------------------------------
  function showFilesLevel() {
    state.catalogMode = "files"; state.activeFileId = null;
    state.query = state.filesQuery || ""; els.searchInput.value = state.query;
    state.page = state.filesPage || 1;
    rebuildChips();
    renderCatalog();
  }

  function showAnmsLevel(fileId, opts) {
    const e = state.entries.find(x => x.id === fileId);
    if (!e || !e.model) { showFilesLevel(); return; }
    const o = opts || {};
    const wasSame = state.catalogMode === "anms" && state.activeFileId === fileId;
    if (!(wasSame && o.keepQuery)) {
      state.query = ""; els.searchInput.value = "";
      state.page = 1;
      state.showEmptyAnms = false;
      // フレームのある ANM が 1 つも無いファイルは空 ANM を表示しておく
      if (!e.model.animations.some(a => a.frameCount > 0)) state.showEmptyAnms = true;
    }
    state.catalogMode = "anms"; state.activeFileId = fileId;
    rebuildChips();
    renderCatalog();
  }

  // ファイルカードのクリック: 履歴を積んで ANM 一覧へ
  function enterFileView(fileId) {
    if (state.catalogMode === "files") { state.filesQuery = state.query; state.filesPage = state.page; }
    showAnmsLevel(fileId);
    try { history.pushState({ rsView: "sadAnms", fileId }, ""); } catch (err) { /* 履歴が使えない環境では無視 */ }
    scrollToCatalogTop();
  }

  // 「← ファイル一覧へ」
  function requestBackToFiles() {
    if (history.state && history.state.rsView === "sadAnms") {
      try { history.back(); return; } catch (err) { /* fall through */ }
    }
    showFilesLevel();
    scrollToCatalogTop();
  }

  function openErrorModal(entry) {
    const ctrl = RS.UI.openModal({ title: entry.name, subtitle: entry.rel + " — 読み込み失敗", size: "md" });
    ctrl.body.appendChild(kvList([["ファイル", entry.rel], ["パス", entry.path], ["サイズ", fmtBytes(entry.size)], ["エラー", entry.error]]));
    ctrl.body.appendChild(el("div", { class: "rs-info-note is-warn", text: "このファイルは一覧にエラーとして表示されています。形式・ヘッダ・鍵のいずれかが一致しませんでした。ファイル自体は変更していません。" }));
  }

  // =====================================================================================
  // stage: open / close / navigation
  // =====================================================================================
  function validCards() { return state.filtered.filter(c => !c.error && c.entry.model); }
  function currentAnm(st) { return st ? st.model.animations[st.anmIndex] : null; }

  // 先頭フレームが空 (w/h=0 のプレースホルダ) の ANM では、最初に絵があるフレームを代表にする。
  function firstVisibleFrame(model, renderer, anmIndex, dir) {
    const a = model.animations[anmIndex];
    if (!a || !a.frameCount) return 0;
    const unit = (model.info.bpp === 16 || model.info.bpp === 0x10) ? 2 : 1;
    const dc = Math.max(1, a.directCount || 1);
    const d = ((dir % dc) + dc) % dc;
    const limit = Math.min(a.frameCount, 300);
    for (let f = 0; f < limit; f++) {
      const sprite = a.sprite[d * a.frameCount + f];
      if (sprite === undefined || sprite === 0xFFFF) continue;
      try {
        const h = renderer.header(model.colorBase, model.colorOffsets, sprite, unit, false);
        if (h && h.width > 0 && h.height > 0) return f;
      } catch (e) { /* ignore */ }
    }
    return 0;
  }

  function openStage(filteredPos, opts) {
    const card = state.filtered[filteredPos];
    if (!card) return;
    if (card.error) { openErrorModal(card.entry); return; }
    const e = card.entry, m = e.model;
    const hadStage = !!state.stage;
    const prevHistoryPushed = hadStage ? !!state.stage.historyPushed : false;
    if (!hadStage) state.savedScrollY = window.scrollY;
    stopPlaybackInternal();
    if (state.stage && state.stage.filmThumbs) state.stage.filmThumbs.reset();
    state.stage = null;

    els.pageHead.hidden = true; els.dropSection.hidden = true; els.catalogSection.hidden = true; els.stageSection.hidden = false;
    const renderer = e.stageRenderer || (e.stageRenderer = new RS.Renderer.FrameRenderer(m));
    applyEntryPalette(e); // 新規作成した renderer にも外部 .plt パレットを反映
    const anm0 = m.animations[card.anmIndex];
    const dc0 = Math.max(1, (anm0 && anm0.directCount) || 1);
    const keep = (opts && opts.keepState) || null;
    if (!hadStage) state.preferredDir = null; // 一覧から開き直したら向きをリセット
    let dir0 = anm0 ? frontDirection(anm0) : 0; // 初期方向は正面 (8方向なら 4 = S)
    if (keep && keep.dir != null) {
      // 前/次項目へ移動しても、ユーザーが選んだ向き (preferredDir) を維持する。
      // 方向数が少ない ANM では表示だけ範囲内に丸め、次の ANM で元の向きに戻す。
      const raw = state.preferredDir != null ? state.preferredDir : (keep.dir | 0);
      dir0 = dc0 > 1 ? Math.min(Math.max(0, raw), dc0 - 1) : 0;
    }
    if (dc0 > 1 && state.preferredDir == null) state.preferredDir = dir0;
    const startFrame = m.info.imageMode === "raw" ? 0 : firstVisibleFrame(m, renderer, card.anmIndex, dir0);
    // 前/次・ANM 項目行の移動では拡大率と表示位置も維持する (一覧から開き直すと fit に戻る)
    const keepView = !!(keep && keep.zoom > 0);
    const st = {
      card, cardPos: filteredPos, entry: e, model: m, anmIndex: card.anmIndex, dir: dir0, frame: startFrame,
      zoom: keepView ? clamp(keep.zoom, 0.02, 32) : 1,
      panX: keepView && isFinite(keep.panX) ? keep.panX : 0,
      panY: keepView && isFinite(keep.panY) ? keep.panY : 0,
      needsFit: !keepView, playing: false, autoPlay: false, timer: null,
      renderer,
      scene: null, sceneKey: null, sceneError: null, filmThumbs: null, filmCards: [], live: null, liveEls: {}
    };
    state.stage = st;
    // 履歴: 一覧 → 詳細ステージで 1 つ積む。ステージ内で項目を切り替えたら replaceState。
    const histState = { rsView: "sadStage", fileId: e.id, anmIndex: card.anmIndex, pos: filteredPos };
    try {
      if (opts && opts.fromHistory) { st.historyPushed = true; }
      else if (hadStage && prevHistoryPushed) { history.replaceState(histState, ""); st.historyPushed = true; }
      else if (hadStage) { st.historyPushed = false; }
      else { history.pushState(histState, ""); st.historyPushed = true; }
    } catch (err) { st.historyPushed = hadStage ? prevHistoryPushed : false; }
    state.lastStage = { pos: filteredPos, fileId: e.id, anmIndex: card.anmIndex };
    setText(els.btnPlay, "▶ 再生");
    els.bgSelect.value = state.view.bg;
    window.scrollTo(0, 0);

    buildAnmNav(st);
    updateStageHeader(st);
    buildToggles(st);
    buildDirPills(st);
    buildAttachUI(st);
    buildPaletteBar(st);
    applyStageChange(st, { fit: !keepView, rebuildFilm: true });
    if (keep && keep.play) {
      // 再生中 (または再生の意思を保ったまま) 項目移動 → 新しい ANM でも自動再生を継続する
      if (anm0 && anm0.frameCount > 1) startPlayback(st);
      else { st.autoPlay = true; updateTransport(st); }
    }
    updateAttachCount();
  }

  // 「← 一覧へ戻る」: 履歴を積んでいれば history.back() で戻る (戻れない環境では直接閉じる)
  function requestBackFromStage() {
    const st = state.stage;
    if (st && st.historyPushed && history.state && history.state.rsView === "sadStage") {
      try { history.back(); return; } catch (e) { /* fall through */ }
    }
    backToCatalog();
  }

  // ブラウザ / マウスの戻る・進む (ファイル一覧 ⇄ ANM 一覧 ⇄ 詳細ステージ)
  function onHistoryPop(ev) {
    const s = ev.state || { rsView: "sadCatalog" };
    if (s.rsView === "sadStage") {
      // 「進む」で詳細ステージを再表示
      if (state.stage) return;
      const entry = state.entries.find(x => x.id === s.fileId && x.model);
      if (!entry) return;
      if (state.catalogMode !== "anms" || state.activeFileId !== entry.id) showAnmsLevel(entry.id, { fromHistory: true });
      let pos = state.filtered.findIndex(c => !c.error && c.entry && c.entry.id === s.fileId && c.anmIndex === s.anmIndex);
      if (pos < 0) {
        const a = entry.model.animations[s.anmIndex];
        if (a && !(a.frameCount > 0) && !state.showEmptyAnms) {
          state.showEmptyAnms = true; renderCatalog();
          pos = state.filtered.findIndex(c => c.entry.id === s.fileId && c.anmIndex === s.anmIndex);
        }
      }
      if (pos >= 0) openStage(pos, { fromHistory: true });
      return;
    }
    if (state.stage) backToCatalog({ fromHistory: true });
    if (s.rsView === "sadAnms") {
      const entry = state.entries.find(x => x.id === s.fileId && x.model);
      if (entry && (state.catalogMode !== "anms" || state.activeFileId !== entry.id)) showAnmsLevel(entry.id, { fromHistory: true });
      return;
    }
    if (state.catalogMode === "anms") showFilesLevel();
  }

  function backToCatalog() {
    stopPlaybackInternal();
    const st = state.stage;
    if (st && st.filmThumbs) st.filmThumbs.reset();
    state.stage = null; dragState = null; state.preferredDir = null;
    els.stageOverlay.hidden = true; els.stageEmpty.hidden = true;
    els.stageSection.hidden = true; els.pageHead.hidden = false;
    if (state.entries.length) { renderCatalog(); window.scrollTo(0, state.savedScrollY || 0); }
    else { els.catalogSection.hidden = true; els.dropSection.hidden = false; els.dropzone.classList.remove("rs-hidden"); }
  }

  function stepItem(delta) {
    const st = state.stage; if (!st) return;
    const valid = validCards();
    const i = valid.indexOf(st.card);
    if (i < 0) return;
    const next = valid[i + delta];
    if (!next) return;
    // 向き (preferredDir)・再生状態・拡大率/表示位置を次の項目へ引き継ぐ
    openStage(state.filtered.indexOf(next), { keepState: { dir: state.preferredDir != null ? state.preferredDir : st.dir, play: !!(st.playing || st.autoPlay), zoom: st.zoom, panX: st.panX, panY: st.panY } });
  }

  function updateStageHeader(st) {
    const e = st.entry, m = st.model, f = m.format, anm = currentAnm(st);
    clear(els.stageBadges);
    els.stageBadges.appendChild(RS.UI.formatBadge(f.kind));
    if (f.newLayout) els.stageBadges.appendChild(RS.UI.badgeEl("新レイアウト", "b540"));
    els.stageItemLabel.textContent = "#" + pad(st.anmIndex, 2) + " " + cardLabel(m, st.anmIndex);
    els.stageFileLabel.textContent = e.rel + (m.sadName ? " ・ " + m.sadName : "");
    els.stagePos.textContent = (st.cardPos + 1) + " / " + state.filtered.length;
    const valid = validCards();
    const vi = valid.indexOf(st.card);
    els.btnPrevItem.disabled = vi <= 0;
    els.btnNextItem.disabled = vi < 0 || vi >= valid.length - 1;
    syncAnmNav(st, valid, vi);
  }

  // ---- ANM 項目ナビ (操作枠の専用行): そのファイルの ANM をボタンで直接選ぶ ----------------------
  // 対象は 前の項目/次の項目 と同じ並び (validCards = ANM 一覧の内容。空 ANM は既定で除外、検索絞り込みは反映)。
  // 同じ並びのまま項目を移動したときはボタンを作り直さず、横スクロール位置も保つ。
  function buildAnmNav(st) {
    const row = els.anmNavRow, strip = els.anmNavStrip, valid = validCards();
    if (valid.length <= 1) {
      row.hidden = true;
      clear(strip);
      delete strip.dataset.sig;
      return;
    }
    row.hidden = false;
    const sig = valid.map(c => c.entry.id + ":" + c.anmIndex).join(",");
    if (strip.dataset.sig === sig && strip.childElementCount === valid.length) return;
    clear(strip);
    const m = st.model;
    const frag = document.createDocumentFragment();
    for (let vi = 0; vi < valid.length; vi++) {
      const idx = valid[vi].anmIndex;
      const anm = m.animations[idx];
      const info = anmNameInfo(m, idx);
      const primary = info.ja || info.nm || ("ANM " + idx);
      const empty = !(anm && anm.frameCount > 0);
      const b = el("button", { class: "rs-anm-btn" + (empty ? " is-empty" : ""), type: "button", attrs: { "aria-pressed": "false" } },
        el("span", { class: "rs-anm-btn-idx", text: "#" + pad(idx, 2) }),
        el("span", { class: "rs-anm-btn-name", text: primary }));
      b.dataset.vi = String(vi);
      b.title = "#" + pad(idx, 2) + " " + (anmDisplayName(m, idx) || "(ANM 名なし)") + " — " + (anm ? anm.frameCount : 0) + "F / " + (anm ? anm.directCount : 1) + "方向" + (empty ? "（空）" : "");
      frag.appendChild(b);
    }
    strip.appendChild(frag);
    strip.dataset.sig = sig;
    strip.scrollLeft = 0;
  }
  function syncAnmNav(st, valid, vi) {
    const row = els.anmNavRow;
    if (row.hidden) return;
    const strip = els.anmNavStrip;
    const list = valid || validCards();
    const at = vi == null ? list.indexOf(st.card) : vi;
    const btns = strip.children;
    for (let i = 0; i < btns.length; i++) {
      const b = btns[i], on = i === at;
      if (b.classList.contains("is-active") !== on) b.classList.toggle("is-active", on);
      const pressed = on ? "true" : "false";
      if (b.getAttribute("aria-pressed") !== pressed) b.setAttribute("aria-pressed", pressed);
      if (on) { if (b.getAttribute("aria-current") !== "true") b.setAttribute("aria-current", "true"); }
      else if (b.hasAttribute("aria-current")) b.removeAttribute("aria-current");
    }
    if (at >= 0 && at < btns.length) ensureAnmBtnVisible(strip, btns[at]);
    syncAnmNavScroll();
  }
  // 選択中の ANM ボタンが横スクロール領域の外なら見える位置へ寄せる
  function ensureAnmBtnVisible(strip, btn) {
    const sr = strip.getBoundingClientRect(), br = btn.getBoundingClientRect();
    if (!sr.width || !br.width) return;
    const pad = 8;
    if (br.left < sr.left + pad) strip.scrollLeft -= (sr.left + pad - br.left);
    else if (br.right > sr.right - pad) strip.scrollLeft += (br.right - (sr.right - pad));
  }
  // 横スクロールが必要なときだけ ◀ ▶ を表示し、端で disabled にする
  function syncAnmNavScroll() {
    const strip = els.anmNavStrip, row = els.anmNavRow;
    if (row.hidden) return;
    const max = Math.max(0, strip.scrollWidth - strip.clientWidth);
    const overflow = max > 1;
    if (els.btnAnmPrev.hidden !== !overflow) els.btnAnmPrev.hidden = !overflow;
    if (els.btnAnmNext.hidden !== !overflow) els.btnAnmNext.hidden = !overflow;
    if (!overflow) return;
    const atStart = strip.scrollLeft <= 1, atEnd = strip.scrollLeft >= max - 1;
    if (els.btnAnmPrev.disabled !== atStart) els.btnAnmPrev.disabled = atStart;
    if (els.btnAnmNext.disabled !== atEnd) els.btnAnmNext.disabled = atEnd;
  }
  function scrollAnmNav(delta) {
    const strip = els.anmNavStrip;
    if (els.anmNavRow.hidden) return;
    const step = Math.max(160, Math.round(strip.clientWidth * 0.8));
    try { strip.scrollBy({ left: delta * step, behavior: "smooth" }); }
    catch (e) { strip.scrollLeft += delta * step; }
  }
  function onAnmNavClick(vi) {
    const st = state.stage; if (!st) return;
    const target = validCards()[vi];
    if (!target || target === st.card) return;
    const pos = state.filtered.indexOf(target);
    if (pos < 0) return;
    // 向き (preferredDir)・再生状態・拡大率/表示位置を移動先へ引き継ぐ
    openStage(pos, { keepState: { dir: state.preferredDir != null ? state.preferredDir : st.dir, play: !!(st.playing || st.autoPlay), zoom: st.zoom, panX: st.panX, panY: st.panY } });
  }

  function stepPlayableCount(st) { const a = currentAnm(st); return a ? a.frameCount : 0; }

  // ---- layer toggle buttons ---------------------------------------------------------------
  function toggleAvailable(st, key) {
    const m = st.model;
    if (key === "color" || key === "anchor" || key === "info") return true;
    if (key === "blend" || key === "rawBlend") return !!(m.blendOffsets && m.blendOffsets.length);
    if (key === "shadow") return !!(m.shadowOffsets && m.shadowOffsets.length);
    if (key === "layer") return !!(m.layerOffsets && m.layerOffsets.length);
    if (key === "link") return m.animations.some(a => a.frameCount && SC.validLink(a.linkAnm, m));
    return false;
  }
  function buildToggles(st) {
    clear(els.layerToggles);
    for (const def of TOGGLE_DEFS) {
      const b = el("button", { class: "rs-toggle", type: "button", text: def.label, dataset: { key: def.key }, attrs: { "aria-pressed": "false" } });
      b.title = def.title;
      b.addEventListener("click", () => onToggleClick(def.key));
      els.layerToggles.appendChild(b);
    }
    syncToggleButtons(st);
  }
  function syncToggleButtons(st) {
    const d = state.view.display;
    els.layerToggles.querySelectorAll("button[data-key]").forEach(b => {
      const k = b.dataset.key;
      const avail = toggleAvailable(st, k);
      b.disabled = !avail;
      const on = k === "blend" ? (d.blend || d.rawBlend) : !!d[k];
      b.setAttribute("aria-pressed", on ? "true" : "false");
      if (!avail) b.title = TOGGLE_DEFS.find(x => x.key === k).title + "（このファイルにはありません）";
    });
  }
  function onToggleClick(key) {
    const st = state.stage; if (!st) return;
    const d = state.view.display;
    if (key === "blend") {
      const on = !(d.blend || d.rawBlend);
      d.blend = on; if (!on) d.rawBlend = false;
    } else {
      d[key] = !d[key];
      if (key === "rawBlend" && d.rawBlend) d.blend = true;
    }
    saveDisplay(d);
    syncToggleButtons(st);
    if (key === "anchor" || key === "info") { drawStageCanvas(st); updateOverlay(st); }
    else applyStageChange(st, { fit: false, rebuildFilm: true });
  }

  // ---- direction UI -------------------------------------------------------------------------
  function buildDirPills(st) {
    const a = currentAnm(st);
    const dc = a ? Math.max(1, a.directCount || 1) : 1;
    const show = !!(a && a.directCount > 1);
    els.dirGroup.hidden = !show;
    clear(els.dirPills);
    if (!show) { els.dirPos.textContent = "0 / 1"; return; }
    for (let d = 0; d < dc; d++) {
      const b = el("button", { class: "rs-dir-pill", type: "button", text: String(d), attrs: { "aria-label": "方向 " + d } });
      b.addEventListener("click", () => {
        const st = state.stage; if (!st || currentAnm(st) !== a) return;
        if (st.dir === d) return;
        st.dir = d; state.preferredDir = d; st.frame = 0;
        syncDirUI(st);
        applyStageChange(st, { fit: false, rebuildFilm: true });
      });
      els.dirPills.appendChild(b);
    }
    syncDirUI(st);
  }
  function syncDirUI(st) {
    const a = currentAnm(st);
    const dc = a ? Math.max(1, a.directCount || 1) : 1;
    els.dirPos.textContent = st.dir + " / " + dc;
    els.dirPills.querySelectorAll("button").forEach((b, i) => {
      const on = i === st.dir;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  // 再生中は毎フレーム呼ばれるため、値が変わったときだけ DOM を書き換える (ボタンの再描画ちらつき防止)
  function setText(node, text) { if (node && node.textContent !== text) node.textContent = text; }

  function updateTransport(st) {
    const a = currentAnm(st);
    const n = a ? a.frameCount : 0;
    const multi = n > 1;
    const dis = !multi;
    if (els.btnPlay.disabled !== dis) els.btnPlay.disabled = dis;
    if (els.btnPrevFrame.disabled !== dis) els.btnPrevFrame.disabled = dis;
    if (els.btnNextFrame.disabled !== dis) els.btnNextFrame.disabled = dis;
    setText(els.btnPlay, st.playing ? "■ 停止" : "▶ 再生");
    setText(els.framePos, n > 0 ? (((st.frame % n) + n) % n + 1) + " / " + n : "0 / 0");
  }

  // =====================================================================================
  // scene composition
  // =====================================================================================
  function resolvedAttachments(st) {
    const out = [];
    for (const a of state.attachments) {
      if (!a || !a.id) continue;
      if (a.id === st.entry.id) continue;
      const e = state.entries.find(x => x.id === a.id);
      if (!e || !e.model) continue;
      if (!e.stageRenderer) { e.stageRenderer = new RS.Renderer.FrameRenderer(e.model); applyEntryPalette(e); }
      out.push({
        model: e.model, renderer: e.stageRenderer, visible: a.visible !== false,
        role: a.role || "manual", roleLabel: a.roleLabel || (SC.ATTACH_ROLE_LABELS[a.role] || "追加SAD"),
        wingBehind: !!a.wingBehind, entry: e, id: a.id
      });
    }
    return out.length ? out : null;
  }

  function paletteSig(e) {
    if (!e || !e.model || e.model.info.bpp !== 8) return "np";
    return (e.plt && e.paletteMode === "plt") ? ("p" + e.plt.id + ":" + e.pltBank) : "emb";
  }

  function sceneKey(st) {
    const d = state.view.display;
    let k = st.anmIndex + "|" + st.dir + "|" + st.frame + "|" + (d.color ? 1 : 0) + (d.blend ? 1 : 0) + (d.rawBlend ? 1 : 0) + (d.shadow ? 1 : 0) + (d.layer ? 1 : 0) + (d.link ? 1 : 0) + "|pal:" + paletteSig(st.entry);
    for (const a of state.attachments) {
      if (a && a.id && a.id !== st.entry.id) {
        const ae = state.entries.find(x => x.id === a.id);
        k += "|" + a.role + ":" + a.id + ":" + (a.visible !== false ? 1 : 0) + ":" + (a.wingBehind ? 1 : 0) + ":" + (ae ? paletteSig(ae) : "");
      }
    }
    return k;
  }

  async function composeSceneAsync(st, frameIdx) {
    const m = st.model;
    await state.store.ensure(m);
    const atts = resolvedAttachments(st);
    if (atts) {
      for (const a of atts) await state.store.ensure(a.model);
      await state.store.ensure(m);
    }
    return SC.composeFullScene(m, st.renderer, {
      itemIndex: st.anmIndex, frame: frameIdx, dir: st.dir,
      display: state.view.display, attachments: atts
    });
  }

  async function ensureStageScene(st) {
    const key = sceneKey(st);
    if (st.sceneKey === key && st.scene && st.sceneError == null) return;
    const a = currentAnm(st);
    if (!a || !a.frameCount) { st.scene = null; st.sceneKey = key; st.sceneError = null; return; }
    const scene = await composeSceneAsync(st, st.frame);
    if (state.stage !== st) return;
    st.scene = scene; st.sceneKey = key; st.sceneError = null;
  }

  // =====================================================================================
  // stage: canvas drawing
  // =====================================================================================
  function ensureStageCanvasSize() {
    const r = els.stageWrap.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.max(1, Math.round(r.width * dpr)), ch = Math.max(1, Math.round(r.height * dpr));
    if (stageCanvas.width !== cw || stageCanvas.height !== ch) { stageCanvas.width = cw; stageCanvas.height = ch; }
    return { w: Math.max(1, r.width), h: Math.max(1, r.height), dpr };
  }

  function fillStageBg(g, w, h, bg) {
    if (bg === "checker") {
      if (!stageCheckerCanvas) {
        const c = document.createElement("canvas"); c.width = 28; c.height = 28;
        const x = c.getContext("2d");
        x.fillStyle = "#f4f0e8"; x.fillRect(0, 0, 28, 28);
        x.fillStyle = "#e6e0d3"; x.fillRect(0, 0, 14, 14); x.fillRect(14, 14, 14, 14);
        stageCheckerCanvas = c;
      }
      g.fillStyle = g.createPattern(stageCheckerCanvas, "repeat");
      g.fillRect(0, 0, w, h);
    } else {
      g.fillStyle = bg === "white" ? "#ffffff" : bg === "dark" ? "#1f232a" : "#dedad1";
      g.fillRect(0, 0, w, h);
    }
  }

  function drawStageCanvas(st) {
    if (!st) return;
    const size = ensureStageCanvasSize();
    const g = stageCtx;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, stageCanvas.width, stageCanvas.height);
    g.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
    fillStageBg(g, size.w, size.h, state.view.bg);
    const d = state.view.display;
    const cx = size.w / 2 + st.panX, cy = size.h / 2 + st.panY, z = st.zoom;
    if (st.scene) {
      g.imageSmoothingEnabled = z < 1;
      g.drawImage(st.scene.canvas, cx - st.scene.anchorX * z, cy - st.scene.anchorY * z, st.scene.width * z, st.scene.height * z);
    }
    if (st.scene && d.anchor) {
      g.save();
      g.lineWidth = 2;
      g.strokeStyle = state.view.bg === "dark" ? "#ff9a8c" : "#df422d";
      g.beginPath();
      g.moveTo(cx - 9, cy); g.lineTo(cx + 9, cy);
      g.moveTo(cx, cy - 9); g.lineTo(cx, cy + 9);
      g.stroke();
      const rel = releaseInfo(st);
      if (rel) {
        const rx = cx + rel.x * z, ry = cy + rel.y * z;
        g.strokeStyle = "#d02aa8"; g.fillStyle = "#d02aa8";
        g.beginPath();
        g.moveTo(rx - 8, ry); g.lineTo(rx + 8, ry);
        g.moveTo(rx, ry - 8); g.lineTo(rx, ry + 8);
        g.stroke();
        g.beginPath(); g.arc(rx, ry, 3.5, 0, Math.PI * 2); g.stroke();
        g.font = "600 11px 'Segoe UI', 'Yu Gothic UI', sans-serif";
        g.fillText("R D" + rel.d, rx + 10, ry - 8);
      }
      g.restore();
    }
  }

  function computeFitZoom(st) {
    const r = els.stageWrap.getBoundingClientRect();
    const cw = Math.max(200, r.width), ch = Math.max(160, r.height);
    const sc = st.scene;
    if (!sc) { st.zoom = 1; st.panX = 0; st.panY = 0; st.needsFit = false; return; }
    const z = Math.min((cw - 48) / sc.width, (ch - 48) / sc.height);
    st.zoom = clamp(z, 0.02, 4);
    st.panX = 0; st.panY = 0; st.needsFit = false;
  }

  function updateZoomLabel(st) { els.zoomLabel.textContent = Math.round((st ? st.zoom : 1) * 100) + "%"; }

  function fitStage() {
    const st = state.stage; if (!st) return;
    if (st.scene) { st.needsFit = true; computeFitZoom(st); drawStageCanvas(st); updateZoomLabel(st); }
  }

  function zoomStageAt(st, z, clientX, clientY) {
    const r = stageCanvas.getBoundingClientRect();
    const mx = clientX - r.left, my = clientY - r.top;
    const cx = r.width / 2 + st.panX, cy = r.height / 2 + st.panY;
    const wx = (mx - cx) / st.zoom, wy = (my - cy) / st.zoom;
    st.zoom = clamp(z, 0.02, 32);
    st.panX = mx - r.width / 2 - wx * st.zoom;
    st.panY = my - r.height / 2 - wy * st.zoom;
    st.needsFit = false;
    drawStageCanvas(st); updateZoomLabel(st);
  }

  function zoomStep(delta) {
    const st = state.stage; if (!st || !st.scene) return;
    const r = stageCanvas.getBoundingClientRect();
    zoomStageAt(st, st.zoom * (delta > 0 ? 1.25 : 0.8), r.left + r.width / 2, r.top + r.height / 2);
  }

  function setStageEmpty(text, sub) {
    if (!text) { els.stageEmpty.hidden = true; clear(els.stageEmpty); return; }
    clear(els.stageEmpty);
    els.stageEmpty.appendChild(el("span", { text }));
    if (sub) els.stageEmpty.appendChild(el("small", { text: sub }));
    els.stageEmpty.hidden = false;
  }

  // =====================================================================================
  // stage: live values / overlay / info cards
  // =====================================================================================
  function signed(n) { return n >= 0 ? "+" + n : String(n); }

  function releaseInfo(st) {
    const a = currentAnm(st);
    if (!a || !a.hasReleasePos || !a.directCount || !a.releasePos) return null;
    const d = ((st.dir % a.directCount) + a.directCount) % a.directCount;
    const pt = a.releasePos[d];
    if (!pt) return null;
    return { d, x: pt[0] | 0, y: pt[1] | 0 };
  }

  function buildLiveInfo(st) {
    const a = currentAnm(st);
    const scene = st.scene;
    const parts = scene ? scene.parts : [];
    const first = parts[0];
    const h = first && first.comp && first.comp.color ? first.comp.color.h : null;
    const rt = a ? SC.runtimeTransparency(a, st.frame) : 0;
    const op = a ? SC.anmOpacity(a, st.frame) : 1;
    return {
      rt, op,
      runtime: rt + " / 32", opacity: (op * 100).toFixed(1) + " %",
      spr: first ? String(first.sprite) : "—",
      size: h && h.width ? h.width + " × " + h.height + " px" : "—",
      anchor: h && h.width ? signed(h.anchorX) + " , " + signed(h.anchorY) : "—",
      link: parts.length > 1 ? parts.slice(1).map(p => p.anmIndex + " (SPR " + p.sprite + ")").join(" → ") : "なし"
    };
  }

  function infoCard(title, extra, ...children) {
    return el("section", { class: "rs-info-card" }, el("h3", {}, title, extra || null), ...children);
  }
  function kvList(pairs) {
    const dl = el("dl", { class: "rs-kv-list" });
    for (const [k, v] of pairs) {
      const dd = el("dd", { style: { whiteSpace: "pre-line" } });
      if (v && v.nodeType) dd.appendChild(v); else dd.textContent = String(v == null ? "—" : v);
      dl.append(el("dt", { text: k }), dd);
    }
    return dl;
  }
  function formatDefaultAnm(m, value) {
    if (value == null || value === 0xFFFF || !Number.isFinite(Number(value))) return "なし";
    const v = Number(value);
    if (v < 0 || v >= m.animations.length) return String(v) + "（範囲外）";
    return v + " (" + labelOfIndex(m, v) + ")";
  }

  function renderStageInfo(st) {
    const e = st.entry, m = st.model, f = m.format, info = m.info, a = currentAnm(st);
    const live = buildLiveInfo(st);
    st.live = live;
    st.liveEls = {};
    clear(els.stageInfo);

    // ---- file card
    const fb = RS.UI.BADGE[f.kind] || RS.UI.BADGE.PLAIN;
    const labelRest = String(f.label || "").replace(fb[0], "").trim();
    const filePairs = [
      ["ファイル", e.rel],
      ["セット名", m.sadName || "—"],
      ["形式", el("span", {}, RS.UI.formatBadge(f.kind), labelRest ? " " + labelRest : "")],
      ["デコード", m.decodeMethod || "—"]
    ];
    if (f.kind === "C4") {
      const rawVer = m.header.rawVersion != null ? m.header.rawVersion : f.rawVersion;
      filePairs.push(["バージョン", (f.versionLabel || ("v0x" + Number(f.version).toString(16).toUpperCase())) + "  (raw 0x" + Number(rawVer || 0).toString(16).toUpperCase() + ")"]);
      filePairs.push(["レイアウト", f.layoutLabel || (f.newLayout ? "新レイアウト (2表目=blend)" : "通常レイアウト")]);
      filePairs.push(["鍵", (f.keyDesc || "—") + "  (off=0x" + Number(f.keyOff || 0).toString(16) + (f.keyPhase ? ", phase=0x" + Number(f.keyPhase).toString(16) : "") + ")"]);
      filePairs.push(["ANM_INFO", "0x" + Number(m.header.anmInfoSize || 0).toString(16).toUpperCase()]);
    } else if (f.kind === "ENC_V1") {
      filePairs.push(["バージョン", "RS_SAD_ENC_V1 v0x" + Number(f.encVersion || 0).toString(16).toUpperCase() + " → 旧540"]);
    } else {
      filePairs.push(["バージョン", "旧540" + (info.bHalf ? " (bHalf=1)" : "")]);
    }
    filePairs.push(["BPP", info.bpp + "bpp" + (info.rawBppNote ? "（" + info.rawBppNote + "）" : "")]);

    // ---- パレット (8bpp): 内蔵 / 外部 .plt バンク切替
    let paletteNode = "—（16bpp はパレット不使用）";
    let pltNote = null;
    if (info.bpp === 8) {
      paletteNode = el("div", { class: "rs-pal-row" });
      const sel = el("select", { class: "rs-select rs-pal-select", attrs: { "aria-label": "パレット" } });
      sel.appendChild(el("option", { value: "embedded", text: "内蔵パレット（SAD 埋め込み）" }));
      if (e.plt) {
        for (let bi = 0; bi < e.plt.bankCount; bi++) {
          sel.appendChild(el("option", {
            value: "plt:" + bi,
            text: e.plt.bankCount === 1 ? "外部 .plt（" + e.plt.name + "）" : "外部 .plt バンク " + (bi + 1) + " / " + e.plt.bankCount
          }));
        }
        sel.value = e.paletteMode === "plt" ? "plt:" + e.pltBank : "embedded";
      } else sel.value = "embedded";
      sel.addEventListener("change", () => applyPaletteValue(e, sel.value));
      paletteNode.appendChild(sel);
      if (e.plt) {
        pltNote = el("div", { class: "rs-info-note", text: "外部パレット: " + e.plt.name + "（" + e.plt.label + "）。" + (e.plt.bankCount > 1 ? "バンクを切り替えると染色バリエーションを確認できます。" : "") });
      } else {
        pltNote = el("div", { class: "rs-info-note is-warn" }, "外部パレット (.plt) は未読込です。同じ名前の .plt をドロップするか、右のボタンで追加すると色を合わせられます。 ");
        pltNote.appendChild(el("button", { class: "rs-btn is-sm", type: "button", text: ".plt を追加", on: { click: pickPlt } }));
      }
    }
    filePairs.push(["パレット", paletteNode]);
    filePairs.push(["画像数 / ANM 数", fmtInt(info.imageCount) + " / " + fmtInt(info.anmCount)]);
    const layerNames = ["色"];
    if (info.hasBlend) layerNames.push("半透明");
    if (info.hasShadow) layerNames.push("影");
    if (info.hasLayer) layerNames.push("輪郭");
    filePairs.push(["レイヤー", layerNames.join(" / ")]);
    filePairs.push(["セクション", (info.sections || []).join(", ") || "—"]);
    filePairs.push(["サイズ", fmtBytes(e.size)]);
    if (f.extensionNote) filePairs.push(["拡張子メモ", f.extensionNote]);
    if (m.tailAccepted !== undefined) filePairs.push(["末尾メタデータ", m.tailAccepted ? "ANM 名を読込済み" : "なし（ファイル名で補完）"]);
    if (info.parseWarning) filePairs.push(["読込メモ", info.parseWarning + "（以降の ANM は空として表示）"]);
    const fileCard = infoCard("ファイル情報", null, kvList(filePairs));
    if (pltNote) fileCard.appendChild(pltNote);
    if (info.parseWarning) fileCard.appendChild(el("div", { class: "rs-info-note is-warn", text: "一部の ANM レコードが破損しているため、該当以降を空 ANM として読み込みました（ファイル自体は変更していません）。" }));
    els.stageInfo.appendChild(fileCard);

    if (!a) {
      els.stageInfo.appendChild(infoCard("項目情報", null, el("div", { class: "rs-info-note", text: "項目がありません。" })));
      return;
    }

    // ---- item card
    const pm = a.putMethod | 0;
    const pmName = (SC.PUT_METHODS[pm] && SC.PUT_METHODS[pm].name) || "?";
    const rel = releaseInfo(st);
    const hintBtn = el("button", { class: "rs-toggle is-accent", type: "button", text: "標準番号の参考", attrs: { "aria-pressed": state.view.hints ? "true" : "false" } });
    hintBtn.title = "標準的な ANM 番号の意味を参考表示します (ON/OFF)";
    hintBtn.addEventListener("click", () => {
      state.view.hints = !state.view.hints; saveHints(state.view.hints);
      const cur = state.stage; if (cur === st) renderStageInfo(cur);
    });
    const rtSpan = el("span", { text: live.runtime + "  (不透明度 " + live.opacity + ")" });
    st.liveEls.runtime = rtSpan;
    const itemPairs = [
      ["項目", "#" + st.anmIndex + "  " + (anmDisplayName(m, st.anmIndex) || "(ANM 名なし)")],
      ["フレーム数 / 方向数", a.frameCount + " / " + (a.directCount || 0)],
      ["PutMethod", el("span", {}, pm + " : " + pmName + "  ", el("span", { class: "rs-pill-view", text: "閲覧値" }))],
      ["FPS / PPS", a.fps + " / " + a.pps],
      ["LinkAnm", SC.validLink(a.linkAnm, m) ? a.linkAnm + " (" + labelOfIndex(m, a.linkAnm) + ")" : "なし"],
      ["Transparency", a.transparency + (a.rawTransparency !== undefined && a.rawTransparency !== a.transparency ? "  (raw=" + a.rawTransparency + " → 0)" : "")],
      ["AutoFadeOut", a.autoFadeOut + (a.rawAutoFadeOut !== undefined && a.rawAutoFadeOut !== a.autoFadeOut ? "  (raw=" + a.rawAutoFadeOut + " → 0)" : "")],
      ["実行時透明度", rtSpan],
      ["ReleasePos", rel ? "D" + rel.d + " (" + rel.x + ", " + rel.y + ")  [閲覧値]" : "なし"],
      ["DefaultAtk", formatDefaultAnm(m, info.defaultAttack) + "  [閲覧値]"],
      ["DefaultMag", formatDefaultAnm(m, info.defaultMagic) + "  [閲覧値]"],
      ["OccRest", (info.occasionallyRest ? "ON" : "OFF") + "  [閲覧値]"],
      ["全体補正 (Refit)", signed(info.refitX || 0) + " , " + signed(info.refitY || 0) + "  [閲覧値]"]
    ];
    if (state.view.hints) {
      const hint = SC.anmHint(st.anmIndex);
      itemPairs.push(["標準番号の参考", hint ? ("#" + st.anmIndex + " → " + hint + "（参考）") : "該当なし（参考）"]);
    }
    const itemCard = infoCard("項目情報", hintBtn, kvList(itemPairs));
    if (state.view.hints) itemCard.appendChild(el("div", { class: "rs-info-note", text: "※ 標準的な番号の意味の参考表示です。特殊なモンスター・職は固有番号があり、MiniPet は別体系（0=READY, 1=MOVE, 2=ACTION, 3=SUMMON, 4=RELEASE）です。" }));
    els.stageInfo.appendChild(itemCard);

    // ---- view card
    const sprSpan = el("span", { text: live.spr });
    const sizeSpan = el("span", { text: live.size });
    const anchorSpan = el("span", { text: live.anchor });
    const linkSpan = el("span", { text: live.link });
    st.liveEls.spr = sprSpan; st.liveEls.size = sizeSpan; st.liveEls.anchor = anchorSpan; st.liveEls.link = linkSpan;
    const viewCard = infoCard("表示中のフレーム", null, kvList([
      ["表示中の SPR", sprSpan],
      ["色レイヤー", sizeSpan],
      ["色レイヤー補正", anchorSpan],
      ["LINK チェーン", linkSpan]
    ]));
    const attItems = st.scene ? st.scene.ordered.layers.filter(Boolean) : [];
    if (attItems.length) {
      const txt = attItems.map(it => (it.roleLabel || SC.ATTACH_ROLE_LABELS[it.role] || "追加SAD") + "  " + it.model.name + "  / SPR " + it.sprite + "  / " + (it.effectiveBack ? "BACK" : "FRONT")).join("\n");
      viewCard.appendChild(el("div", { class: "rs-info-note" }, el("b", { text: "重ね合わせ:" }), el("div", { style: { whiteSpace: "pre-line", marginTop: "2px" }, text: txt })));
    }
    if (st.sceneError) viewCard.appendChild(el("div", { class: "rs-info-note is-warn", text: "描画エラー: " + st.sceneError }));
    els.stageInfo.appendChild(viewCard);
  }

  function updateLiveInfo(st) {
    const live = buildLiveInfo(st);
    st.live = live;
    const L = st.liveEls || {};
    setText(L.runtime, live.runtime + "  (不透明度 " + live.opacity + ")");
    setText(L.spr, live.spr);
    setText(L.size, live.size);
    setText(L.anchor, live.anchor);
    setText(L.link, live.link);
  }

  function updateOverlay(st) {
    const ov = els.stageOverlay;
    if (!st || !state.view.display.info) { ov.hidden = true; return; }
    const a = currentAnm(st);
    if (!a || !a.frameCount || !st.scene) { ov.hidden = true; return; }
    const live = st.live || buildLiveInfo(st);
    const lines = [];
    lines.push("項目   #" + pad(st.anmIndex, 2) + " " + cardLabel(st.model, st.anmIndex));
    lines.push("画像   SPR " + live.spr + "   " + live.size);
    lines.push("補正   " + live.anchor + "   全体補正 " + signed(st.model.info.refitX || 0) + " , " + signed(st.model.info.refitY || 0));
    const pm = a.putMethod | 0;
    lines.push("描画   " + pm + ":" + ((SC.PUT_METHODS[pm] && SC.PUT_METHODS[pm].name) || "?") + "   透過 " + live.runtime);
    const rel = releaseInfo(st);
    if (rel) lines.push("Release D" + rel.d + " (" + rel.x + ", " + rel.y + ")");
    if (live.link !== "なし") lines.push("LINK   " + live.link);
    const attItems = st.scene ? st.scene.ordered.layers.filter(Boolean) : [];
    for (const it of attItems) lines.push((it.roleLabel || SC.ATTACH_ROLE_LABELS[it.role] || "追加SAD") + "   " + it.model.name + " / SPR " + it.sprite + (it.effectiveBack ? " [BACK]" : ""));
    const text = lines.join("\n");
    if (st._overlayText !== text) { ov.textContent = text; st._overlayText = text; }
    ov.hidden = false;
  }

  // =====================================================================================
  // stage: filmstrip
  // =====================================================================================
  function buildFilmstrip(st) {
    if (st.filmThumbs) { st.filmThumbs.reset(); st.filmThumbs = null; }
    clear(els.filmStrip); st.filmCards = [];
    const a = currentAnm(st);
    if (!a || a.frameCount <= 1) { els.filmWrap.hidden = true; return; }
    els.filmWrap.hidden = false;
    els.filmSub.textContent = a.frameCount + " フレーム / " + (a.fps || 10) + " fps / 方向 D" + st.dir;
    st.filmThumbs = new RS.Thumbs({ root: els.filmStrip, rootMargin: "260px" });
    for (let f = 0; f < a.frameCount; f++) {
      const cv = el("canvas", { width: 86, height: 76 });
      const ev = SC.eventFlags(a.isEvent[f] || 0).join(" ");
      const card = el("button", { class: "rs-film-card", type: "button" },
        el("div", { class: "rs-film-thumb" }, cv),
        el("div", { class: "rs-film-idx", text: "F" + f }),
        el("div", { class: "rs-film-ev", text: ev || " " }));
      card.addEventListener("click", () => { const cur = state.stage; if (cur !== st) return; jumpToFrame(f); });
      els.filmStrip.appendChild(card);
      st.filmCards.push(card);
      st.filmThumbs.observe(card, async () => {
        if (cv.dataset.done) return; cv.dataset.done = "1";
        try {
          if (state.stage !== st) return;
          const scene = await composeSceneAsync(st, f);
          if (!cv.isConnected) return;
          const isEmpty = !scene.parts.some(p => !p.comp.empty) && !scene.ordered.back.length && !scene.ordered.front.length;
          if (isEmpty) RS.Pixels.drawText(cv, "空");
          else { const g = cv.getContext("2d"); g.clearRect(0, 0, 86, 76); RS.Pixels.drawFit(g, scene.canvas, 86, 76, { padding: 4, maxScale: 3 }); }
        } catch (err) { if (cv.isConnected) RS.Pixels.drawText(cv, "失敗", "#b3261e"); }
      });
    }
  }

  function updateFilmActive(st) {
    if (!st.filmCards.length) return;
    const idx = st.frame;
    for (let i = 0; i < st.filmCards.length; i++) st.filmCards[i].classList.toggle("is-active", i === idx);
    if (st.filmCards[idx] && !els.filmWrap.hidden) RS.UI.scrollToEl(els.filmStrip, st.filmCards[idx], "x");
  }

  // =====================================================================================
  // stage: apply changes / frame navigation / playback
  // =====================================================================================
  async function applyStageChange(st, opts) {
    const o = opts || {};
    if (state.stage !== st) return;
    const a = currentAnm(st);
    if (a) {
      const dc = Math.max(1, a.directCount || 1);
      st.dir = ((st.dir % dc) + dc) % dc;
      st.frame = a.frameCount > 0 ? (((st.frame % a.frameCount) + a.frameCount) % a.frameCount) : 0;
    } else { st.dir = 0; st.frame = 0; }
    if (o.fit) st.needsFit = true;
    try {
      await ensureStageScene(st);
    } catch (err) {
      if (state.stage !== st) return;
      st.scene = null; st.sceneError = String(err.message || err);
      setStageEmpty("描画できません", st.sceneError);
      drawStageCanvas(st); syncDirUI(st); updateTransport(st); updateZoomLabel(st);
      if (o.rebuildFilm) buildFilmstrip(st);
      renderStageInfo(st); updateOverlay(st);
      syncSaveButtons(st);
      return;
    }
    if (state.stage !== st) return;
    syncDirUI(st);
    updateTransport(st);
    if (a && a.frameCount > 0 && st.scene) {
      if (st.needsFit || !(st.zoom > 0)) computeFitZoom(st);
      setStageEmpty(null);
      drawStageCanvas(st);
      updateZoomLabel(st);
      if (o.rebuildFilm) buildFilmstrip(st);
      updateFilmActive(st);
      renderStageInfo(st);
      updateOverlay(st);
    } else {
      setStageEmpty(a ? "フレームがありません" : "項目がありません", a ? "この ANM は空です（frameCount = 0）" : "");
      drawStageCanvas(st);
      updateZoomLabel(st);
      if (o.rebuildFilm) buildFilmstrip(st);
      renderStageInfo(st);
      updateOverlay(st);
    }
    syncSaveButtons(st);
  }

  async function jumpToFrame(f) {
    const st = state.stage; if (!st) return;
    const a = currentAnm(st); if (!a || a.frameCount <= 0) return;
    st.frame = ((f % a.frameCount) + a.frameCount) % a.frameCount;
    await applyStageChange(st, { fit: false });
  }

  async function stepFrame(delta) {
    const st = state.stage; if (!st) return;
    const a = currentAnm(st); if (!a || a.frameCount <= 1) return;
    st.frame = (st.frame + delta + a.frameCount) % a.frameCount;
    await applyStageChange(st, { fit: false });
  }

  async function stepDir(delta) {
    const st = state.stage; if (!st) return;
    const a = currentAnm(st); if (!a || a.directCount <= 1) return;
    const dc = a.directCount;
    st.dir = ((st.dir + delta) % dc + dc) % dc;
    state.preferredDir = st.dir;
    st.frame = 0;
    await applyStageChange(st, { fit: false, rebuildFilm: true });
  }

  // ---- 再生速度 (全 ANM 共通): 通常 (1) / ×0.5 (0.5) -----------------------------------------
  // データの FPS に倍率を掛けた実効 FPS で 1 フレームずつ送る。×0.5 は 1 フレームの表示時間が 2 倍。
  function playbackFps(st) {
    const a = currentAnm(st);
    return clamp(a && a.fps || 10, 1, 60) * (state.view.speed || 1);
  }
  function syncSpeedButtons() {
    const half = state.view.speed === 0.5;
    els.btnSpeed1.classList.toggle("is-active", !half);
    els.btnSpeedHalf.classList.toggle("is-active", half);
    els.btnSpeed1.setAttribute("aria-pressed", half ? "false" : "true");
    els.btnSpeedHalf.setAttribute("aria-pressed", half ? "true" : "false");
  }
  function setSpeed(v) {
    const sp = v === 0.5 ? 0.5 : 1;
    if (state.view.speed === sp) return;
    state.view.speed = sp;
    saveSpeed(sp);
    syncSpeedButtons();
    const st = state.stage;
    if (st && st.playing) {
      // 再生中に切り替えたら、次のフレーム送りから新しい間隔にする (タイマーを張り直す)
      if (st.timer) { clearTimeout(st.timer); st.timer = null; }
      const fps = playbackFps(st);
      st.timer = setTimeout(() => playbackTick(st, performance.now()), Math.max(10, 1000 / fps));
    }
  }

  function stopPlaybackInternal() {
    const st = state.stage; if (!st) return;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    if (st.playing) { st.playing = false; setText(els.btnPlay, "▶ 再生"); }
  }

  function startPlayback(st) {
    const a = currentAnm(st); if (!a || a.frameCount <= 1) return;
    st.playing = true;
    st.autoPlay = true;
    updateTransport(st);
    const fps = playbackFps(st);
    st.timer = setTimeout(() => playbackTick(st, performance.now()), Math.max(10, 1000 / fps));
  }

  function togglePlay() {
    const st = state.stage; if (!st) return;
    const a = currentAnm(st); if (!a || a.frameCount <= 1) return;
    if (st.playing) { stopPlaybackInternal(); st.autoPlay = false; updateTransport(st); return; }
    startPlayback(st);
  }

  async function playbackTick(st, startedAt) {
    if (!st.playing || state.stage !== st) return;
    const a = currentAnm(st);
    const n = a ? a.frameCount : 0;
    if (n <= 1) { stopPlaybackInternal(); updateTransport(st); return; }
    st.frame = (st.frame + 1) % n;
    updateTransport(st);
    try {
      await ensureStageScene(st);
      if (!st.playing || state.stage !== st) return;
      drawStageCanvas(st);
      updateFilmActive(st);
      updateLiveInfo(st);
      updateOverlay(st);
    } catch (err) {
      stopPlaybackInternal(); updateTransport(st);
      RS.UI.toast("再生エラー: " + (err.message || err), "error", 3200);
      return;
    }
    if (!st.playing || state.stage !== st) return;
    const fps = playbackFps(st);
    const wait = Math.max(10, 1000 / fps - (performance.now() - startedAt));
    st.timer = setTimeout(() => playbackTick(st, performance.now()), wait);
  }

  // =====================================================================================
  // stage: attachments (追加SADの重ね合わせ: 衣装対応表による自動選択 + 手動追加)
  // =====================================================================================
  const ATTACH_FOLDER_ORDER = ["cosbody", "cosequipment", "equipment"];
  function attachPartLabel(part, e) {
    let label = SC.ATTACH_ROLE_LABELS[part.role] || "追加SAD";
    const lower = (e.name || "").toLowerCase();
    if (part.role === "wing") {
      if (/(^|[_\s])wing_?l(\.|_|$)|wingl(\.|_|$)|_wg_l(\.|_|$)/.test(lower)) label = "翼L";
      else if (/(^|[_\s])wing_?r(\.|_|$)|wingr(\.|_|$)|_wg_r(\.|_|$)/.test(lower)) label = "翼R";
    } else if (part.role === "weapon" || part.role === "weaponFx") {
      if (/weapon_?b(\.|_|$)|_mw_b(\.|_|$)|cannon_b(\.|_|$)/.test(lower)) label += "B";
      else if (/weapon_?f(\.|_|$)|_mw_f(\.|_|$)|cannon_f(\.|_|$)/.test(lower)) label += "F";
    }
    return label;
  }
  // ゲーム (resolveCostumePath) と同じく cosbody → cosequipment → equipment の順で優先
  // パスは「cosbody/x」「Data/cosbody/x」など階層が環境で違うため、含まれるフォルダー名で判定する。
  function attachFolderRank(rel) {
    const dirs = String(rel || "").toLowerCase().split("/").slice(0, -1);
    if (!dirs.length) return 50; // フォルダー名なし (単一フォルダー選択で直下のファイル等) も候補に残す
    let best = 98;
    for (let i = 0; i < dirs.length; i++) {
      const idx = ATTACH_FOLDER_ORDER.indexOf(dirs[i]);
      if (idx >= 0) best = Math.min(best, idx * 10 + i);
    }
    return best;
  }
  function findAttachEntry(baseLower, excludeId, excludeNameLower) {
    let best = null, bestRank = 99;
    for (const e of state.entries) {
      if (!e.model || e.id === excludeId) continue;
      const n = (e.name || "").toLowerCase();
      if (n !== baseLower || n === excludeNameLower) continue;
      const r = attachFolderRank(e.rel || e.path || "");
      if (r < bestRank) { best = e; bestRank = r; }
    }
    return best;
  }
  function applyAutoAttach(st, opts) {
    const o = opts || {};
    const info = (RS.SadCostume && typeof RS.SadCostume.lookup === "function") ? RS.SadCostume.lookup(st.entry.name) : null;
    state.attachInfo = info;
    const manual = o.keepManual ? state.attachments.filter(p => p.auto === false && p.id) : [];
    const parts = manual.slice();
    const used = new Set(parts.map(p => p.id));
    if (info) {
      const curLower = (st.entry.name || "").toLowerCase();
      const want = info.parts.concat(state.attachPt ? info.extra : []);
      const seen = new Set();
      for (const part of want) {
        if (part.role === "body") continue; // 本体はメイン表示 (追加パーツではない)
        if (seen.has(part.name) || part.name === curLower) continue;
        seen.add(part.name);
        const e = findAttachEntry(part.name, st.entry.id, curLower);
        if (!e || used.has(e.id)) continue;
        used.add(e.id);
        parts.push({ id: e.id, role: part.role, roleLabel: attachPartLabel(part, e), visible: true, auto: true, wingBehind: !!part.wingBehind });
      }
    }
    state.attachments = parts;
    state.attachFileId = st.entry.id;
    state.attachReeval = false;
  }
  function updateAttachCount() {
    let n = 0;
    for (const a of state.attachments) if (a && a.id && a.visible !== false) n++;
    els.attachCount.textContent = String(n);
  }
  function attachCandidates(st) {
    return state.entries.filter(e => e.model && e.id !== st.entry.id && !state.attachments.some(p => p.id === e.id));
  }
  function buildAttachUI(st) {
    // ファイルが変わったときだけ自動選択をやり直す (同じファイル内の ANM 移動ではユーザーの ON/OFF を保持)
    if (state.attachFileId !== st.entry.id) {
      state.attachPt = false;
      applyAutoAttach(st, { keepManual: false });
    } else if (state.attachReeval) {
      // 同じファイルのままフォルダー追加読み込みがあった場合: 手動追加と PT 切替は維持して自動パーツだけ再評価
      applyAutoAttach(st, { keepManual: true });
    }
    const grid = els.attachGrid;
    clear(grid);
    const info = state.attachInfo;
    const curLower = (st.entry.name || "").toLowerCase();
    if (info) {
      const want = info.parts.concat(state.attachPt ? info.extra : []);
      let loaded = 0, total = 0;
      const seen = new Set();
      for (const p of want) {
        if (p.role === "body" || p.name === curLower || seen.has(p.name)) continue;
        seen.add(p.name); total++;
        if (findAttachEntry(p.name, st.entry.id, curLower)) loaded++;
      }
      const missing = total - loaded;
      let msg = "衣装データの対応表に一致するシリーズです: 関連パーツ " + loaded + " / " + total + " 件を読み込み済みから自動選択しました。";
      if (missing > 0) msg += "未読み込みの関連パーツが " + missing + " 件あります（衣装本体は cosbody、武器・翼・攻撃エフェクトは cosequipment を追加読み込みすると自動選択されます。基本翼の一部は Equipment を追加読み込みすると自動選択されます）。";
      grid.appendChild(el("div", { class: "rs-attach-msg", attrs: { id: "attachAutoMsg" }, text: msg }));
    } else {
      grid.appendChild(el("div", { class: "rs-attach-msg is-warn", attrs: { id: "attachAutoMsg" },
        text: "このファイルは自動選択の対象外です（対応表にないため推測では付けません）。必要な場合は下の手動追加から選んでください。" }));
    }
    for (const part of state.attachments) {
      const e = state.entries.find(x => x.id === part.id);
      if (!e) continue;
      const chk = el("input", { type: "checkbox" });
      chk.checked = part.visible !== false;
      chk.addEventListener("change", () => {
        part.visible = chk.checked;
        updateAttachCount();
        const cur2 = state.stage; if (cur2 === st) applyStageChange(cur2, { fit: false, rebuildFilm: true });
      });
      const rm = el("button", { class: "rs-attach-remove", type: "button", text: "外す", attrs: { title: "このパーツを外す" } });
      rm.addEventListener("click", () => {
        state.attachments = state.attachments.filter(p => p !== part);
        buildAttachUI(st);
        const cur2 = state.stage; if (cur2 === st) applyStageChange(cur2, { fit: false, rebuildFilm: true });
      });
      grid.appendChild(el("div", { class: "rs-attach-slot" + (part.auto ? " is-auto" : " is-manual"), dataset: { role: part.role || "manual", auto: part.auto ? "1" : "0", entryId: String(part.id), visible: part.visible !== false ? "1" : "0" } },
        el("span", { class: "rs-attach-role", text: part.roleLabel || "追加SAD" }),
        el("span", { class: "rs-attach-file", text: e.rel || e.name, attrs: { title: e.rel || e.name } }),
        el("label", { class: "rs-attach-vis" }, chk, "表示"),
        rm));
    }
    if (info && info.extra && info.extra.length) {
      const pt = el("input", { type: "checkbox", attrs: { id: "attachPtToggle" } });
      pt.checked = !!state.attachPt;
      pt.addEventListener("change", () => {
        state.attachPt = pt.checked;
        applyAutoAttach(st, { keepManual: true });
        buildAttachUI(st);
        const cur2 = state.stage; if (cur2 === st) applyStageChange(cur2, { fit: false, rebuildFilm: true });
      });
      grid.appendChild(el("label", { class: "rs-attach-opt" }, pt, "強化パーツ（PT）も表示"));
    }
    const candidates = attachCandidates(st);
    const sel = el("select", { class: "rs-select", attrs: { "aria-label": "手動で重ねる SAD を追加" } });
    sel.appendChild(el("option", { value: "", text: "(手動で追加…)" }));
    for (const c of candidates) {
      const b = RS.UI.BADGE[c.model.format.kind] || RS.UI.BADGE.PLAIN;
      sel.appendChild(el("option", { value: String(c.id), text: c.rel + "  [" + b[0] + "]" }));
    }
    sel.value = "";
    sel.addEventListener("change", () => {
      if (!sel.value) return;
      const id = parseInt(sel.value, 10);
      if (!id || state.attachments.some(p => p.id === id)) return;
      state.attachments.push({ id, role: "manual", roleLabel: "追加SAD", visible: true, auto: false });
      buildAttachUI(st);
      const cur2 = state.stage; if (cur2 === st) applyStageChange(cur2, { fit: false, rebuildFilm: true });
    });
    grid.appendChild(el("div", { class: "rs-attach-slot is-manual-add" }, el("label", { text: "手動追加" }), sel));
    updateAttachCount();
  }

  // =====================================================================================
  // stage: image / GIF export (PNG, all-frame PNG ZIP, animated GIF)
  // =====================================================================================
  const SAVE_BG_OPTIONS = [
    ["transparent", "透明（既定）"], ["white", "白"], ["light", "グレー"], ["dark", "ダーク"], ["checker", "チェッカー"]
  ];
  let exportCheckerCanvas = null;

  function syncSaveButtons(st) {
    const a = st ? currentAnm(st) : null;
    const can = !!(st && a && a.frameCount > 0 && st.scene && !st.sceneError);
    if (els.btnSavePng) els.btnSavePng.disabled = !can;
    if (els.btnSaveZip) els.btnSaveZip.disabled = !can;
    if (els.btnSaveGif) els.btnSaveGif.disabled = !(can && a.frameCount > 1);
  }
  function exportSafeBase(st) {
    const n = String(st.entry.name || st.model.sadName || "sad").replace(/\.sad$/i, "");
    return n.replace(/[\\/:*?"<>|]+/g, "_");
  }
  function exportFrameStem(st) {
    return exportSafeBase(st) + "_anm" + pad(st.anmIndex, 2) + "_d" + pad(st.dir, 2);
  }
  function exportFillBackground(g, w, h, bg) {
    if (!bg || bg === "transparent") return;
    if (bg === "checker") {
      if (!exportCheckerCanvas) {
        const c = document.createElement("canvas"); c.width = 28; c.height = 28;
        const x = c.getContext("2d");
        x.fillStyle = "#f4f0e8"; x.fillRect(0, 0, 28, 28);
        x.fillStyle = "#e6e0d3"; x.fillRect(0, 0, 14, 14); x.fillRect(14, 14, 14, 14);
        exportCheckerCanvas = c;
      }
      g.fillStyle = g.createPattern(exportCheckerCanvas, "repeat");
      g.fillRect(0, 0, w, h);
    } else {
      g.fillStyle = bg === "white" ? "#ffffff" : bg === "dark" ? "#1f232a" : "#dedad1";
      g.fillRect(0, 0, w, h);
    }
  }
  function cancelledError() {
    const e = new Error("cancelled"); e.cancelled = true; return e;
  }
  function nextPaintTick() { return new Promise(resolve => setTimeout(resolve, 0)); }
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename; a.style.display = "none";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 15000);
  }
  function pngBytesFromCanvas(canvas) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(blob => {
        if (!blob) { reject(new Error("PNGの生成に失敗しました")); return; }
        blob.arrayBuffer().then(buf => resolve(new Uint8Array(buf)), reject);
      }, "image/png");
    });
  }
  async function computeExportLayout(st, onProgress, isCancelled) {
    const a = currentAnm(st);
    if (!a || a.frameCount <= 0) throw new Error("フレームがありません");
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, ok = false;
    for (let f = 0; f < a.frameCount; f++) {
      if ((isCancelled && isCancelled()) || state.stage !== st) throw cancelledError();
      const scene = await composeSceneAsync(st, f);
      if ((isCancelled && isCancelled()) || state.stage !== st) throw cancelledError();
      if (scene) {
        const l = -scene.anchorX, t = -scene.anchorY, r = scene.width - scene.anchorX, b = scene.height - scene.anchorY;
        if (isFinite(l) && isFinite(t) && isFinite(r) && isFinite(b)) {
          if (l < minX) minX = l; if (t < minY) minY = t;
          if (r > maxX) maxX = r; if (b > maxY) maxY = b;
          ok = true;
        }
      }
      if (onProgress) onProgress(f + 1, a.frameCount);
      if ((f & 1) === 1) await nextPaintTick();
    }
    if (!ok) { minX = 0; minY = 0; maxX = 1; maxY = 1; }
    const x0 = Math.floor(minX), y0 = Math.floor(minY), x1 = Math.ceil(maxX), y1 = Math.ceil(maxY);
    const width = Math.max(1, x1 - x0), height = Math.max(1, y1 - y0);
    return { width, height, anchorX: -x0, anchorY: -y0, frameCount: a.frameCount };
  }
  function renderExportCanvas(scene, layout, bg) {
    const cv = document.createElement("canvas");
    cv.width = layout.width; cv.height = layout.height;
    const g = cv.getContext("2d", { willReadFrequently: true });
    g.imageSmoothingEnabled = false;
    exportFillBackground(g, layout.width, layout.height, bg);
    if (scene) g.drawImage(scene.canvas, Math.round(layout.anchorX - scene.anchorX), Math.round(layout.anchorY - scene.anchorY));
    return cv;
  }
  async function renderExportFrame(st, frameIdx, layout, bg) {
    if (state.stage !== st) throw cancelledError();
    const scene = await composeSceneAsync(st, frameIdx);
    if (state.stage !== st) throw cancelledError();
    return renderExportCanvas(scene, layout, bg);
  }
  function saveDisplaySummary() {
    const d = state.view.display;
    return [["色", d.color], ["半透明", d.blend], ["半透明α", d.rawBlend], ["影", d.shadow], ["輪郭", d.layer], ["LINK", d.link]]
      .map(x => x[0] + " " + (x[1] ? "ON" : "OFF")).join(" / ");
  }
  function savePaletteSummary() {
    if (!els.palGroup || els.palGroup.hidden) return "埋め込み";
    const o = els.palSelect.selectedOptions && els.palSelect.selectedOptions[0];
    return o ? o.textContent : "埋め込み";
  }
  function openSaveDialog(kind) {
    const st = state.stage;
    const a = st ? currentAnm(st) : null;
    if (!st || !a || a.frameCount <= 0 || !st.scene || st.sceneError) return;
    if (kind === "gif" && a.frameCount <= 1) return;
    // 保存設定の確認中は再生を止める
    stopPlaybackInternal();
    st.autoPlay = false;
    updateTransport(st);

    let closed = false, running = false, cancelRequested = false, finished = false;
    let layout = null, gifWorker = null, gifPendingReject = null;

    function abortGif() {
      cancelRequested = true;
      if (gifWorker) { try { gifWorker.terminate(); } catch (e) { /* ignore */ } gifWorker = null; }
      if (gifPendingReject) {
        const r = gifPendingReject; gifPendingReject = null;
        try { r(cancelledError()); } catch (e) { /* ignore */ }
      }
    }
    const title = kind === "png" ? "PNG保存" : (kind === "zip" ? "全フレームPNG（ZIP）保存" : "GIF保存");
    const ctrl = RS.UI.openModal({
      title, subtitle: "保存設定を確認して実行します", size: "md",
      onClose: () => { closed = true; cancelRequested = true; abortGif(); }
    });

    const wrap = el("div", { class: "rs-save-dialog" });
    const sizeSpan = el("span", { text: "計算中…" });
    const dl = el("dl", { class: "rs-save-summary" });
    const addSummary = (label, content) => {
      const dd = el("dd");
      if (typeof content === "string") dd.textContent = content; else if (content) dd.appendChild(content);
      dl.append(el("dt", { text: label }), dd);
    };
    const dc = Math.max(1, a.directCount || 1);
    const anmName = anmDisplayName(st.model, st.anmIndex) || "(ANM 名なし)";
    const attCount = state.attachments.filter(p => p && p.id && p.visible !== false).length;
    addSummary("対象", st.entry.name + " / #" + pad(st.anmIndex, 2) + " " + anmName);
    addSummary("方向", st.dir + " / " + dc + "（D" + st.dir + "）");
    addSummary("フレーム数", a.frameCount + " フレーム");
    addSummary("出力サイズ", sizeSpan);
    addSummary("出力仕様", "原寸 1:1・全フレーム共通・基準点十字/情報オーバーレイなし・画面サイズ/ズーム/パン不使用");
    addSummary("表示設定", saveDisplaySummary());
    addSummary("パレット", savePaletteSummary());
    addSummary("追加SAD", attCount + " 件" + (state.attachPt && state.attachInfo && state.attachInfo.extra && state.attachInfo.extra.length ? "（PT ON）" : ""));
    wrap.appendChild(dl);

    const controls = el("div", { class: "rs-save-controls" });
    const bgSel = el("select", { class: "rs-select", attrs: { id: "saveBgSelect", "aria-label": "保存時の背景" } });
    for (const [v, label] of SAVE_BG_OPTIONS) bgSel.appendChild(el("option", { value: v, text: label }));
    bgSel.value = "transparent";
    const bgField = el("label", { class: "rs-save-field" }, el("span", { text: "背景" }), bgSel);
    controls.appendChild(bgField);

    let startSel = null, endSel = null, fpsSel = null;
    const baseFps = clamp(Number(a.fps) || 10, 1, 60);
    const effFps = playbackFps(st);
    if (kind === "gif") {
      startSel = el("select", { class: "rs-select", attrs: { id: "saveRangeStart", "aria-label": "開始フレーム" } });
      endSel = el("select", { class: "rs-select", attrs: { id: "saveRangeEnd", "aria-label": "終了フレーム" } });
      for (let f = 0; f < a.frameCount; f++) {
        startSel.appendChild(el("option", { value: String(f), text: "F" + f }));
        endSel.appendChild(el("option", { value: String(f), text: "F" + f }));
      }
      startSel.value = "0"; endSel.value = String(a.frameCount - 1);
      fpsSel = el("select", { class: "rs-select", attrs: { id: "saveGifFps", "aria-label": "GIFフレームレート" } });
      const vals = new Set([5, 8, 10, 12, 16, 20, 24, 30, 60, Math.round(baseFps * 100) / 100, Math.round(effFps * 100) / 100]);
      const fpsVals = [...vals].filter(v => isFinite(v) && v >= 1 && v <= 60).sort((x, y) => x - y);
      const defaultFps = Math.round(effFps * 100) / 100;
      for (const v of fpsVals) fpsSel.appendChild(el("option", { value: String(v), text: (Number.isInteger(v) ? String(v) : String(v)) + " fps" + (Math.abs(v - defaultFps) < 1e-9 ? "（現在の再生速度）" : "") }));
      fpsSel.value = String(defaultFps);
      if (fpsSel.value !== String(defaultFps)) fpsSel.value = String(fpsVals[0] || 10);
      const clampRange = () => {
        if (parseInt(startSel.value, 10) > parseInt(endSel.value, 10)) endSel.value = startSel.value;
        updateName();
      };
      startSel.addEventListener("change", clampRange);
      endSel.addEventListener("change", () => {
        if (parseInt(endSel.value, 10) < parseInt(startSel.value, 10)) startSel.value = endSel.value;
        updateName();
      });
      controls.append(
        el("label", { class: "rs-save-field" }, el("span", { text: "開始フレーム" }), startSel),
        el("label", { class: "rs-save-field" }, el("span", { text: "終了フレーム" }), endSel),
        el("label", { class: "rs-save-field" }, el("span", { text: "フレームレート" }), fpsSel)
      );
    }
    wrap.appendChild(controls);

    const fileNameEl = el("b");
    wrap.appendChild(el("div", { class: "rs-save-file" }, "保存ファイル名: ", fileNameEl));
    const errorEl = el("div", { class: "rs-save-error", hidden: true });
    wrap.appendChild(errorEl);
    const progressText = el("span", { text: "準備中…" });
    const progressPct = el("span", { text: "0%" });
    const progressFill = el("div", { class: "rs-save-progress-fill" });
    const progressEl = el("div", { class: "rs-save-progress", hidden: true },
      el("div", { class: "rs-save-progress-head" }, progressText, progressPct),
      el("div", { class: "rs-save-progress-bar" }, progressFill));
    wrap.appendChild(progressEl);
    ctrl.body.appendChild(wrap);

    function updateName() {
      if (closed) return;
      const stem = exportFrameStem(st);
      let name;
      if (kind === "png") name = stem + "_f" + pad(st.frame, 4) + ".png";
      else if (kind === "zip") name = stem + "_png.zip";
      else {
        const s = startSel ? parseInt(startSel.value, 10) : 0;
        const e = endSel ? parseInt(endSel.value, 10) : a.frameCount - 1;
        name = stem + "_" + s + "-" + e + ".gif";
      }
      fileNameEl.textContent = name;
    }
    function setProgress(done, total, text) {
      if (closed) return;
      progressEl.hidden = false;
      const pct = total > 0 ? Math.max(0, Math.min(100, Math.round(done * 100 / total))) : 0;
      progressFill.style.width = pct + "%";
      progressPct.textContent = pct + "%";
      if (text) progressText.textContent = text;
    }
    function showError(msg) {
      if (closed) return;
      errorEl.textContent = msg;
      errorEl.hidden = false;
    }

    const footWrap = el("div", { class: "rs-save-modal-foot" });
    const statusEl = el("span", { class: "rs-save-foot-status", text: "出力サイズを計算中…" });
    const cancelBtn = el("button", { class: "rs-btn is-sm", type: "button", text: "キャンセル" });
    const confirmBtn = el("button", { class: "rs-btn is-primary is-sm", type: "button", text: kind === "gif" ? "GIF生成" : (kind === "zip" ? "ZIP保存" : "PNG保存") });
    confirmBtn.disabled = true;
    footWrap.append(statusEl, el("span", { class: "rs-save-foot-actions" }, cancelBtn, confirmBtn));
    ctrl.footer.appendChild(footWrap);

    function setControlsDisabled(disabled) {
      bgSel.disabled = disabled;
      if (startSel) startSel.disabled = disabled;
      if (endSel) endSel.disabled = disabled;
      if (fpsSel) fpsSel.disabled = disabled;
    }
    function finishSuccess(msg) {
      if (closed) return;
      finished = true;
      running = false;
      gifWorker = null;
      ctrl.close();
      RS.UI.toast(msg, "success", 3600);
    }

    bgSel.addEventListener("change", updateName);
    cancelBtn.addEventListener("click", () => {
      if (running) {
        cancelRequested = true;
        statusEl.textContent = "キャンセル中…";
        abortGif();
      } else {
        ctrl.close();
      }
    });

    async function runExport() {
      if (running || !layout || closed) return;
      running = true; cancelRequested = false;
      errorEl.hidden = true;
      confirmBtn.disabled = true;
      setControlsDisabled(true);
      cancelBtn.textContent = "キャンセル";
      const bg = bgSel.value;
      try {
        if (kind === "png") {
          setProgress(0, 1, "PNGを生成中…");
          if (cancelRequested) throw cancelledError();
          const cv = await renderExportFrame(st, st.frame, layout, bg);
          if (closed) return;
          const bytes = await pngBytesFromCanvas(cv);
          if (cancelRequested) throw cancelledError();
          setProgress(1, 1, "PNGを生成しました");
          downloadBlob(new Blob([bytes], { type: "image/png" }), exportFrameStem(st) + "_f" + pad(st.frame, 4) + ".png");
          finishSuccess("PNGを保存しました");
        } else if (kind === "zip") {
          const files = [];
          const total = a.frameCount;
          for (let f = 0; f < total; f++) {
            if (cancelRequested || closed) throw cancelledError();
            setProgress(f, total, "全フレームPNGを生成中… (" + (f + 1) + " / " + total + ")");
            const cv = await renderExportFrame(st, f, layout, bg);
            if (closed) throw cancelledError();
            const bytes = await pngBytesFromCanvas(cv);
            if (cancelRequested) throw cancelledError();
            files.push({ name: exportFrameStem(st) + "_f" + pad(f, 4) + ".png", data: bytes });
            setProgress(f + 1, total, "全フレームPNGを生成中… (" + (f + 1) + " / " + total + ")");
            await nextPaintTick();
          }
          if (cancelRequested || closed) throw cancelledError();
          setProgress(total, total, "ZIPを作成中…");
          const zip = RS.ZipStore.create(files);
          downloadBlob(new Blob([zip], { type: "application/zip" }), exportFrameStem(st) + "_png.zip");
          finishSuccess("全フレームPNG（ZIP）を保存しました");
        } else {
          const start = parseInt(startSel.value, 10);
          const end = parseInt(endSel.value, 10);
          const fps = parseFloat(fpsSel.value);
          const total = end - start + 1;
          if (!(total > 0)) throw new Error("フレーム範囲が不正です");
          if (!Number.isFinite(fps) || fps < 1 || fps > 60) throw new Error("フレームレートが不正です");
          const transparent = bg === "transparent";
          const worker = new Worker("gif-worker.js");
          gifWorker = worker;
          let pending = null;
          worker.onmessage = ev => {
            const m = ev.data || {};
            if (!pending) return;
            const p = pending; pending = null; gifPendingReject = null;
            if (m.type === "error") p.reject(new Error(m.message || "GIF生成エラー")); else p.resolve(m);
          };
          worker.onerror = ev => {
            if (!pending) return;
            const p = pending; pending = null; gifPendingReject = null;
            p.reject(new Error(ev.message || "GIF Worker エラー"));
          };
          const callWorker = (msg, transfer) => new Promise((resolve, reject) => {
            if (closed || cancelRequested) { reject(cancelledError()); return; }
            pending = { resolve, reject }; gifPendingReject = reject;
            if (transfer) worker.postMessage(msg, transfer); else worker.postMessage(msg);
          });
          setProgress(0, total, "GIFを生成中… (0 / " + total + ")");
          await callWorker({ type: "start", width: layout.width, height: layout.height, frameCount: total, fps, transparent });
          if (closed || cancelRequested) throw cancelledError();
          let gifBuf = null;
          for (let i = 0; i < total; i++) {
            if (closed || cancelRequested) throw cancelledError();
            setProgress(i, total, "GIFを生成中… (" + i + " / " + total + ")");
            const cv = await renderExportFrame(st, start + i, layout, bg);
            if (closed || cancelRequested) throw cancelledError();
            const img = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height);
            const res = await callWorker({ type: "frame", index: i, buffer: img.data.buffer }, [img.data.buffer]);
            if (res.type === "done") gifBuf = res.buffer;
            setProgress(i + 1, total, "GIFを生成中… (" + (i + 1) + " / " + total + ")");
            await nextPaintTick();
          }
          if (closed || cancelRequested) throw cancelledError();
          if (!gifBuf) throw new Error("GIFの生成結果がありません");
          gifWorker = null;
          downloadBlob(new Blob([gifBuf], { type: "image/gif" }), exportFrameStem(st) + "_" + start + "-" + end + ".gif");
          finishSuccess("GIFを保存しました");
        }
      } catch (err) {
        if (closed) return;
        running = false;
        if (gifWorker) { try { gifWorker.terminate(); } catch (e) { /* ignore */ } gifWorker = null; }
        gifPendingReject = null;
        if (err && err.cancelled) {
          progressEl.hidden = true;
          statusEl.textContent = "キャンセルしました";
          setControlsDisabled(false);
          confirmBtn.disabled = !layout;
          cancelBtn.textContent = "キャンセル";
        } else {
          progressEl.hidden = true;
          showError(String(err && err.message || err));
          statusEl.textContent = "保存できませんでした";
          setControlsDisabled(false);
          confirmBtn.disabled = !layout;
        }
      }
    }
    confirmBtn.addEventListener("click", runExport);

    // 出力サイズの計算 (全フレーム共通・原寸)
    (async () => {
      try {
        layout = await computeExportLayout(st, (done, total) => {
          if (!closed) statusEl.textContent = "出力サイズを計算中… (" + done + " / " + total + ")";
        }, () => closed || cancelRequested);
        if (closed) return;
        sizeSpan.textContent = layout.width + " × " + layout.height + " px";
        updateName();
        if (closed) return;
        statusEl.textContent = "設定を確認して保存してください";
        confirmBtn.disabled = false;
      } catch (err) {
        if (closed) return;
        if (err && err.cancelled) { ctrl.close(); return; }
        showError("出力サイズの計算に失敗しました: " + String(err && err.message || err));
        statusEl.textContent = "保存できませんでした";
      }
    })();
  }

  init();
})();
