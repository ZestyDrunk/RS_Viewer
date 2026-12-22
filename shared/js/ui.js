/* RS_Viewer shared: UI parts (toast, drop zone wiring, file picker, modal, pager, badges) */
window.RS = window.RS || {};
RS.UI = (() => {
  "use strict";
  const { el, clear } = RS.DOM;

  // ---- toast (non-blocking; never alert()) -----------------------------------
  let toastHost = null;
  function toast(message, kind, ms) {
    if (!toastHost) {
      toastHost = el("div", { class: "rs-toasts", attrs: { "aria-live": "polite" } });
      document.body.appendChild(toastHost);
    }
    const t = el("div", { class: "rs-toast" + (kind ? " is-" + kind : ""), text: String(message) });
    toastHost.appendChild(t);
    const life = ms == null ? 2800 : ms;
    setTimeout(() => { t.classList.add("is-leaving"); setTimeout(() => { if (t.parentNode) t.parentNode.removeChild(t); }, 260); }, life);
  }

  // ---- drag & drop (drop anywhere on the page) --------------------------------
  function wireDrop(zone, onDataTransfer) {
    let depth = 0;
    const hasFiles = e => {
      const dt = e.dataTransfer;
      if (!dt) return false;
      if (dt.types && Array.from(dt.types).indexOf("Files") >= 0) return true;
      return !!(dt.files && dt.files.length);
    };
    const clearState = () => { depth = 0; if (zone) zone.classList.remove("is-dragover"); document.body.classList.remove("is-dragging-files"); };
    window.addEventListener("dragenter", e => {
      if (!hasFiles(e)) return;
      e.preventDefault(); depth++;
      if (zone) zone.classList.add("is-dragover");
      document.body.classList.add("is-dragging-files");
    });
    window.addEventListener("dragover", e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    });
    window.addEventListener("dragleave", e => {
      if (!hasFiles(e)) return;
      if (e.relatedTarget === null) { clearState(); return; }
      depth = Math.max(0, depth - 1);
      if (depth === 0 && zone) zone.classList.remove("is-dragover");
    });
    window.addEventListener("drop", e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      clearState();
      onDataTransfer(e.dataTransfer);
    });
  }

  // ---- file pickers ---------------------------------------------------------------
  // opts.pickText: ダイアログを開く前に busy バーで表示する文言 (フォルダー選択用)。
  //   ブラウザはフォルダー選択後に change イベントを返すまで中身を列挙するため、その間 (大量フォルダーでは
  //   数秒〜十数秒) 何も表示されないのを防ぐ。中止ボタン / ダイアログの cancel で表示を消して空配列を返す。
  //   キャンセルを検知できる環境 ("oncancel" in input) でのみ事前表示する。
  // isPicking(): フォルダー選別中 (ダイアログ表示〜change 到着まで)。他の読み込み・ドロップをブロックする用。
  let picking = false;
  function isPicking() { return picking; }
  function pickFiles(opts) {
    const o = opts || {};
    return new Promise(resolve => {
      const input = el("input", { type: "file", style: { display: "none" }, attrs: { "aria-hidden": "true" } });
      if (o.multiple !== false) input.multiple = true;
      if (o.accept) input.accept = o.accept;
      if (o.directory) { input.webkitdirectory = true; input.setAttribute("webkitdirectory", ""); }
      let settled = false, preBusy = false;
      const cleanup = () => {
        input.removeEventListener("change", onChange);
        input.removeEventListener("cancel", onCancel);
        if (input.parentNode) input.parentNode.removeChild(input);
      };
      let settle = null;
      function onChange() {
        // FileList のまま返す (大量フォルダーで重い Array.from を、呼び出し側が状態表示を出した後に回すため)。
        // 事前表示は呼び出し側が「フォルダー内のファイルを選別中…」等へ更新してから隠す。
        settle(input.files || [], false);
      }
      function onCancel() {
        // ダイアログでキャンセル: 事前表示を消して空で返す
        settle([], true);
      }
      function abortFromBusy() {
        // busy バーの「中止」: 表示を閉じ、後から届く change は無視する (settled 済みのため)
        settle([], true);
      }
      settle = (files, hideBusy) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (preBusy) picking = false;
        if (hideBusy && preBusy) busyHide();
        resolve(files);
      };
      input.addEventListener("change", onChange);
      input.addEventListener("cancel", onCancel);
      if (o.pickText && "oncancel" in input) {
        preBusy = true;
        picking = true;
        busy(o.pickText, { note: o.note, onCancel: abortFromBusy });
      }
      document.body.appendChild(input);
      try { input.click(); } catch (err) { settle([], true); }
    });
  }

  // ---- folder picker (File System Access API + legacy input fallback) ----------------------
  // Chrome/Edge: showDirectoryPicker() はダイアログで「開く」を押した瞬間に解決する。
  //   そこからディレクトリを非同期に走査し、拡張子で絞ってから必要なファイルだけ getFile() する
  //   (大量フォルダーでも File を一括生成しないので速く、走査中も件数を表示できる)。中止で走査を中断。
  // 非対応環境 / 使えない場合は input (webkitdirectory) にフォールバックし、ボタンを押した瞬間から
  //   「選別中」を表示する (ブラウザの列挙は change まで無表示になるため)。
  // opts: { id, exts, lazySize, prefixName, pickText, noteText }
  //   prefixName: true で選択したフォルダー名をパス先頭に付ける (cosbody/xx.sad の形。複数フォルダ読み込み用)
  // 返り値: Promise<{ entries, cancelled, folderName }>。成功時は busy バーを表示したまま返す
  //   (呼び出し側の loadEntries が切替。一時リストに積むだけなら呼び出し側で busyHide する)。
  const FOLDER_NOTE = "大量のファイルがある場合、内部処理でフリーズしたように見えますが処理中です。少しお待ちください";
  const fmtCount = (n) => Number(n || 0).toLocaleString("ja-JP");

  async function pickFolderInput(o) {
    const pickText = o.pickText || "フォルダーを選別中です…";
    const note = o.noteText == null ? FOLDER_NOTE : o.noteText;
    const files = await pickFiles({ directory: true, pickText, note });
    if (!files.length) return { entries: [], cancelled: true, folderName: "" }; // キャンセル / 中止 (pickFiles が表示を閉じる)
    const token = { cancelled: false };
    busy("フォルダー内のファイルを選別中です…", { note, onCancel: () => { token.cancelled = true; busyHide(); } });
    let entries, folderName = "";
    try {
      if (o.prefixName) {
        // 先頭の選択フォルダー名を残す (webkitRelativePath = "cosbody/xx.sad" の形)
        entries = RS.Files.fromFileList(files, { exts: o.exts, keepRoot: true, lazySize: !!o.lazySize });
        for (const e of entries) { const i = e.path.indexOf("/"); if (i > 0) { folderName = e.path.slice(0, i); break; } }
      } else {
        entries = RS.Files.fromFileList(files, { exts: o.exts, stripRootComponent: true, lazySize: !!o.lazySize });
      }
    }
    catch (ex) { busyHide(); toast("読み込めません: " + (ex.message || ex), "error"); return { entries: [], cancelled: true, folderName: "" }; }
    if (token.cancelled) return { entries: [], cancelled: true, folderName: "" };
    return { entries, cancelled: false, folderName };
  }

  async function pickFolderFsa(o) {
    const pickText = o.pickText || "フォルダーを選別中です…";
    const note = o.noteText == null ? FOLDER_NOTE : o.noteText;
    picking = true;
    let dir;
    try {
      dir = await window.showDirectoryPicker({ id: o.id || "rs_folder", mode: "read" });
    } catch (ex) {
      picking = false;
      const n = ex && ex.name;
      if (n === "AbortError" || n === "NotAllowedError") return { entries: [], cancelled: true, folderName: "" };
      return pickFolderInput(o); // この環境では使えない → 従来の input にフォールバック
    }
    const folderName = dir.name || "";
    const namePrefix = (o.prefixName && folderName) ? folderName + "/" : "";
    // ここからが「ダイアログで開くを押した瞬間」。走査中も busy バーで件数を更新する。
    const allow = new Set(Array.from(o.exts || [], x => String(x).toLowerCase()));
    const extOfName = (name) => { const i = name.lastIndexOf("."); return i >= 0 ? name.slice(i + 1).toLowerCase() : ""; };
    const st = { cancelled: false };
    const cnt = { files: 0, matched: 0 };
    const cancelWalk = () => { st.cancelled = true; busyHide(); };
    const showWalk = () => busy(pickText, { note, sub: fmtCount(cnt.files) + " 件 / 対象 " + fmtCount(cnt.matched) + " 件", onCancel: cancelWalk });
    showWalk();
    const matched = [];
    let lastTick = performance.now(), lastPaint = lastTick;
    try {
      const walk = async (dh, prefix) => {
        for await (const ent of dh.values()) {
          if (st.cancelled) return;
          if (ent.kind === "directory") {
            await walk(ent, prefix + ent.name + "/");
            if (st.cancelled) return;
          } else {
            cnt.files++;
            const ext = extOfName(ent.name);
            if (allow.has(ext)) {
              cnt.matched++;
              const rel = prefix + ent.name;
              matched.push({ handle: ent, name: ent.name, path: rel, rel, ext });
            }
          }
          const now = performance.now();
          if (now - lastPaint >= 80) { lastPaint = now; showWalk(); }
          if (now - lastTick >= 24) { lastTick = now; await new Promise(r => setTimeout(r, 0)); if (st.cancelled) return; }
        }
      };
      await walk(dir, "");
    } catch (ex) {
      busyHide(); picking = false;
      toast("フォルダーを読み込めません: " + (ex.message || ex), "error");
      return { entries: [], cancelled: true, folderName: "" };
    }
    if (st.cancelled) { busyHide(); picking = false; return { entries: [], cancelled: true, folderName: "" }; }
    showWalk(); // 最終件数を表示してから次 (getFile / .plt / 解析) へ
    // 表示順をパス順 (大文字小文字を無視) に揃える
    matched.sort((a, b) => { const ra = a.rel.toLowerCase(), rb = b.rel.toLowerCase(); return ra < rb ? -1 : ra > rb ? 1 : 0; });
    const entries = [];
    if (o.lazySize) {
      // SAD: File 化・size 取得は解析ワーカー内で必要になった時点で行う (ここでは読まない)
      for (const m of matched) { const p = namePrefix + m.rel; entries.push({ file: null, handle: m.handle, name: m.name, path: p, rel: p, size: null, ext: m.ext }); }
    } else {
      // SD/SMI/Asset/画像: 対象ファイルだけ getFile して size を確定する (件数は少ない)
      const total = matched.length;
      for (let i = 0; i < total; i++) {
        if (st.cancelled) { busyHide(); picking = false; return { entries: [], cancelled: true, folderName: "" }; }
        const m = matched[i];
        try {
          const f = await m.handle.getFile();
          const p = namePrefix + m.rel;
          entries.push({ file: f, handle: m.handle, name: m.name, path: p, rel: p, size: f.size, ext: m.ext });
        } catch (ex) { /* 読めないファイルはスキップ */ }
        if (i % 32 === 0 || i === total - 1) busy(pickText, { note, sub: fmtCount(i + 1) + " / " + fmtCount(total) + " 件", onCancel: cancelWalk });
      }
      if (st.cancelled) { busyHide(); picking = false; return { entries: [], cancelled: true, folderName: "" }; }
    }
    picking = false;
    return { entries, cancelled: false, folderName };
  }

  function pickFolder(opts) {
    const o = opts || {};
    if (typeof window.showDirectoryPicker === "function") return pickFolderFsa(o);
    return pickFolderInput(o);
  }

  // ---- badges -----------------------------------------------------------------------
  const BADGE = {
    OLD540: ["旧540", "b540"], C4: ["!C4", "bc4"], ENC_V1: ["ENC_V1", "benc"],
    SD: ["SD", "bsd"], SMI: ["SMI", "bsmi"], RAWASST: ["ASSET", "basset"],
    MAPSET: ["MapSet", "bmapset"],
    IMAGE: ["画像", "bimg"], ERROR: ["エラー", "berr"], PLAIN: ["—", "bplain"]
  };
  function badgeEl(text, cls) { return el("span", { class: "rs-badge rs-b-" + (cls || "bplain"), text }); }
  function formatBadge(kind, textOverride) {
    const b = BADGE[kind] || BADGE.PLAIN;
    return badgeEl(textOverride || b[0], b[1]);
  }

  // ---- modal ------------------------------------------------------------------------
  // モーダルを開くと履歴を 1 つ積み、ブラウザの「戻る」でページを離れずモーダルだけ閉じる。
  const openModals = [];
  let modalSeq = 0;
  window.addEventListener("popstate", () => {
    if (!openModals.length) return;
    const top = openModals[openModals.length - 1];
    // 履歴を積まないモーダル (ページ離脱ガード等) は popstate で閉じない
    if (!top.historyPushed) return;
    top.close({ fromHistory: true });
  });
  function openModal(opts) {
    const o = opts || {};
    const titleEl = el("h2", { class: "rs-modal-title", text: o.title || "" });
    const subEl = el("p", { class: "rs-modal-sub", text: o.subtitle || "" });
    const bodyEl = el("div", { class: "rs-modal-body" });
    const footEl = el("div", { class: "rs-modal-foot" });
    const closeBtn = el("button", { class: "rs-btn rs-btn-ghost rs-modal-close", type: "button", text: "✕ 閉じる", on: { click: () => ctrl.close() } });
    const dialog = el("div", { class: "rs-modal rs-modal-" + (o.size || "md"), attrs: { role: "dialog", "aria-modal": "true" } },
      el("header", { class: "rs-modal-head" }, el("div", { class: "rs-modal-titles" }, titleEl, subEl), closeBtn),
      bodyEl, footEl);
    const backdrop = el("div", { class: "rs-modal-backdrop" }, dialog);
    backdrop.addEventListener("mousedown", e => { if (e.target === backdrop) ctrl.close(); });
    let closed = false;
    const ctrl = {
      id: ++modalSeq, historyPushed: false,
      backdrop, dialog, body: bodyEl, footer: footEl,
      setTitle(t, sub) { titleEl.textContent = t || ""; subEl.textContent = sub || ""; },
      close(closeOpts) {
        if (closed) return;
        const fromHistory = !!(closeOpts && closeOpts.fromHistory);
        // 「✕ 閉じる」等からの通常クローズは履歴を 1 つ戻す (popstate 側で実際に閉じる)
        if (!fromHistory && ctrl.historyPushed && history.state && history.state.rsModal === ctrl.id) {
          try { history.back(); return; } catch (e) { /* 履歴が使えない場合はそのまま閉じる */ }
        }
        closed = true;
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
        const i = openModals.indexOf(ctrl); if (i >= 0) openModals.splice(i, 1);
        if (!openModals.length) document.body.classList.remove("rs-modal-open");
        if (o.onClose) { try { o.onClose(); } catch (e) { console.warn(e); } }
      }
    };
    document.body.appendChild(backdrop);
    document.body.classList.add("rs-modal-open");
    openModals.push(ctrl);
    // pushHistory: false のモーダルは履歴を増やさない (戻る操作をページ側で処理する)
    if (o.pushHistory !== false) {
      try { history.pushState({ rsModal: ctrl.id }, ""); ctrl.historyPushed = true; }
      catch (e) { ctrl.historyPushed = false; }
    }
    return ctrl;
  }

  // ---- pager ------------------------------------------------------------------------
  function pager(container, o) {
    clear(container);
    container.classList.remove("rs-pager", "is-compact");
    const pages = Math.max(1, o.pageCount | 0), page = Math.min(pages, Math.max(1, o.page | 0));
    if (pages <= 1) { container.hidden = true; return; }
    container.hidden = false;
    container.classList.add("rs-pager");
    if (o.compact) container.classList.add("is-compact");
    const btn = (label, target, opt) => {
      const b = el("button", { class: "rs-page-btn" + ((opt && opt.cls) ? " " + opt.cls : ""), type: "button", text: label });
      if (opt && opt.disabled) b.disabled = true;
      if (opt && opt.current) b.setAttribute("aria-current", "page");
      if (!opt || !opt.disabled) b.addEventListener("click", () => { if (target !== page) o.onChange(target); });
      return b;
    };
    container.appendChild(btn("‹ 前へ", page - 1, { cls: "rs-page-nav", disabled: page <= 1 }));
    const numsWrap = el("div", { class: "rs-page-nums" });
    const set = new Set([1, pages, page - 2, page - 1, page, page + 1, page + 2]);
    const nums = Array.from(set).filter(n => n >= 1 && n <= pages).sort((a, b) => a - b);
    let prev = 0;
    for (const n of nums) {
      if (prev && n - prev > 1) numsWrap.appendChild(el("span", { class: "rs-page-gap", text: "…" }));
      numsWrap.appendChild(btn(String(n), n, { current: n === page, cls: n === page ? "is-current" : "" }));
      prev = n;
    }
    if (!o.hideInfo) numsWrap.appendChild(el("span", { class: "rs-page-info", text: page + " / " + pages + " ページ" }));
    container.appendChild(numsWrap);
    container.appendChild(btn("次へ ›", page + 1, { cls: "rs-page-nav", disabled: page >= pages }));
  }

  function scrollToEl(container, target, axis) {
    // Scroll only along one axis so the page itself does not jump.
    if (!container || !target) return;
    if (axis === "x") {
      const left = target.offsetLeft, right = left + target.offsetWidth;
      const sl = container.scrollLeft, sr = sl + container.clientWidth;
      if (left < sl) container.scrollLeft = Math.max(0, left - 16);
      else if (right > sr) container.scrollLeft = right - container.clientWidth + 16;
    }
  }

  // ---- busy status bar (フォルダー選別中・.plt 読み込みなども画面に出す) ----------------------
  let busyEl = null, busyCancelCb = null;
  function ensureBusy() {
    if (busyEl) return busyEl;
    busyEl = el("div", { class: "rs-busy", attrs: { id: "rsBusy", role: "status", "aria-live": "polite", hidden: "" } },
      el("div", { class: "rs-busy-head" },
        el("span", { class: "rs-busy-spin", attrs: { "aria-hidden": "true" } }),
        el("span", { class: "rs-busy-text" }),
        el("span", { class: "rs-busy-sub" }),
        el("button", { class: "rs-busy-cancel", type: "button", text: "中止", attrs: { hidden: "", "aria-label": "読み込みを中止" } })),
      el("div", { class: "rs-busy-note", attrs: { hidden: "" } }),
      el("div", { class: "rs-progress-bar rs-busy-bar" }, el("div", { class: "rs-progress-fill rs-busy-fill" })));
    busyEl.querySelector(".rs-busy-cancel").addEventListener("click", () => {
      const cb = busyCancelCb;
      if (typeof cb === "function") cb();
      else busyHide();
    });
    document.body.appendChild(busyEl);
    return busyEl;
  }
  // text: 表示文言 (null/"" で非表示), opts: { ratio: 0..1 | null, sub: "n / N", note: "注記", onCancel: fn }
  // onCancel を渡すと「中止」ボタンを表示する (渡さない呼び出しでは非表示)
  function busy(text, opts) {
    if (text == null || text === "") { busyHide(); return; }
    const o = opts || {};
    const box = ensureBusy();
    const tx = box.querySelector(".rs-busy-text"), sb = box.querySelector(".rs-busy-sub");
    const bar = box.querySelector(".rs-busy-bar"), fill = box.querySelector(".rs-busy-fill");
    const cancel = box.querySelector(".rs-busy-cancel");
    const noteEl = box.querySelector(".rs-busy-note");
    const t = String(text), sub = o.sub == null ? "" : String(o.sub);
    const nt = o.note == null ? "" : String(o.note);
    if (tx.textContent !== t) tx.textContent = t;
    if (sb.textContent !== sub) sb.textContent = sub;
    if (noteEl.textContent !== nt) noteEl.textContent = nt;
    if (noteEl.hidden !== !nt) noteEl.hidden = !nt;
    if (typeof o.onCancel === "function") {
      busyCancelCb = o.onCancel;
      if (cancel.hidden) cancel.hidden = false;
    } else {
      busyCancelCb = null;
      if (!cancel.hidden) cancel.hidden = true;
    }
    if (typeof o.ratio === "number" && isFinite(o.ratio)) {
      if (bar.hidden) bar.hidden = false;
      const w = Math.round(Math.max(0, Math.min(1, o.ratio)) * 100) + "%";
      if (fill.style.width !== w) fill.style.width = w;
    } else {
      if (!bar.hidden) bar.hidden = true;
      if (fill.style.width !== "0%") fill.style.width = "0%";
    }
    if (box.hidden) box.hidden = false;
  }
  function busyHide() {
    if (!busyEl) return;
    busyCancelCb = null;
    if (!busyEl.hidden) busyEl.hidden = true;
    const fill = busyEl.querySelector(".rs-busy-fill"); if (fill) fill.style.width = "0%";
    const cancel = busyEl.querySelector(".rs-busy-cancel"); if (cancel && !cancel.hidden) cancel.hidden = true;
  }
  // 1 フレーム描画させてから重い同期処理へ進むための待ち (背景タブでは setTimeout で保険)
  function nextPaint() {
    return new Promise(resolve => {
      let done = false;
      const fin = () => { if (done) return; done = true; resolve(); };
      try { requestAnimationFrame(() => setTimeout(fin, 0)); } catch (e) { setTimeout(fin, 0); }
      setTimeout(fin, 120);
    });
  }

  return { toast, wireDrop, pickFiles, pickFolder, isPicking, badgeEl, formatBadge, BADGE, openModal, pager, scrollToEl, busy, busyHide, nextPaint };
})();
