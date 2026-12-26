/* RS_Viewer — RAWASST .asset ビューア ページロジック
   texture / animation_texture / ui / sprite_collection / 旧 dgui テクスチャ を遅延読込
   (メタは先頭スライス、画素は表示時に読込) で閲覧する。 */
(() => {
  "use strict";
  const { $, el, clear, fmtBytes, fmtInt, debounce, clamp } = RS.DOM;
  const RA = RS.Formats.RawAsst;
  const SC = RS.Formats.SprColl;
  const TW = 220, TH = 165;
  const TYPE_LABEL = {
    texture: "テクスチャ", animation_texture: "アニメーション", ui: "UIシーン",
    sprite_collection: "スプライトコレクション", legacy_ui: "旧UI (CBOR)"
  };

  function makeCache(budget) {
    return {
      budget, bytes: 0, map: new Map(),
      get(key) { const v = this.map.get(key); if (!v) return null; this.map.delete(key); this.map.set(key, v); return v; },
      put(key, canvas, bytes) {
        if (this.map.has(key)) { this.bytes -= this.map.get(key).bytes; this.map.delete(key); }
        this.map.set(key, { canvas, bytes }); this.bytes += bytes;
        while (this.bytes > this.budget && this.map.size > 1) {
          const k0 = this.map.keys().next().value; this.bytes -= this.map.get(k0).bytes; this.map.delete(k0);
        }
      },
      clear() { this.map.clear(); this.bytes = 0; }
    };
  }

  const state = {
    files: new Map(), order: [], cards: [], filtered: [], query: "", category: "all", page: 1, pageSize: 48,
    thumbs: null, busy: false, savedScrollY: 0,
    texSmall: makeCache(64 * 1024 * 1024), texFull: makeCache(320 * 1024 * 1024), texPending: new Map(),
    objCache: makeCache(96 * 1024 * 1024), objPending: new Map(),
    vp: null, stage: null, playMode: false, textMode: false, detailsMode: false
  };
  const els = {};

  function init() {
    ["dropSection", "dropzone", "btnPickAsset", "btnPickFolder", "progressCard", "progressLabel", "progressSub", "progressFill",
     "catalogSection", "summaryStats", "btnAddAsset", "btnAddFolder", "btnClear", "searchInput", "categoryChips",
     "resultInfo", "grid", "emptyMsg", "pager", "pagerTop",
     "stageSection", "btnBack", "stageBadges", "stageTitle", "stageSub", "assetStageWrap", "assetCanvas", "assetMsg",
     "stageNavPrev", "stageNavNext", "btnToggleText", "btnToggleDetails",
     "btnZoomOut", "btnZoomIn", "btnFit", "zoomLabel", "animGroup", "btnPlay", "btnPrevFrame", "frameLabel", "btnNextFrame",
     "bgSelect", "filmWrap", "filmSub", "filmStrip", "stageInfo"].forEach(id => { els[id] = $(id); });
    state.thumbs = new RS.Thumbs();

    els.btnPickAsset.addEventListener("click", () => pick(false));
    els.btnPickFolder.addEventListener("click", () => pick(true));
    els.btnAddAsset.addEventListener("click", () => pick(false));
    els.btnAddFolder.addEventListener("click", () => pick(true));
    els.btnClear.addEventListener("click", clearAll);
    els.searchInput.addEventListener("input", debounce(() => { state.query = els.searchInput.value; state.page = 1; applyFilter(); }, 140));
    RS.UI.wireDrop(els.dropzone, handleDrop);

    els.btnBack.addEventListener("click", requestBackFromStage);
    els.stageNavPrev.addEventListener("click", () => navigateStage(-1));
    els.stageNavNext.addEventListener("click", () => navigateStage(1));
    els.btnToggleText.addEventListener("click", () => {
      state.textMode = !state.textMode;
      updateStageToggles(state.stage);
      if (state.stage && state.stage.type === "ui") showStageFrame(state.stage);
    });
    els.btnToggleDetails.addEventListener("click", () => {
      state.detailsMode = !state.detailsMode;
      updateStageToggles(state.stage);
      if (state.stage && state.stage.type === "ui") showStageFrame(state.stage);
    });
    // ブラウザ / マウスの「戻る」でページを離れず、詳細ステージを閉じて一覧へ戻る
    window.addEventListener("popstate", onHistoryPop);
    try { history.replaceState({ rsView: "assetCatalog" }, ""); } catch (e) { /* 履歴が使えない環境では無視 */ }
    RS.LeaveGuard.init({ isActive: () => state.files.size > 0 || state.busy });
    els.btnZoomOut.addEventListener("click", () => { if (state.vp) state.vp.zoomStep(-1); });
    els.btnZoomIn.addEventListener("click", () => { if (state.vp) state.vp.zoomStep(1); });
    els.btnFit.addEventListener("click", () => { if (state.vp) state.vp.fit(); });
    els.btnPlay.addEventListener("click", togglePlay);
    els.btnPrevFrame.addEventListener("click", () => stepStageFrame(-1));
    els.btnNextFrame.addEventListener("click", () => stepStageFrame(1));
    els.bgSelect.addEventListener("change", () => { if (state.vp) state.vp.setBackground(els.bgSelect.value); });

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
    if (!folder) {
      RS.UI.pickFiles({ accept: ".asset", multiple: true }).then(files => {
        if (files.length) loadEntries(RS.Files.fromFileList(files), false);
      });
      return;
    }
    // Chrome/Edge は showDirectoryPicker (開くを押した瞬間に表示・非同期走査)、非対応環境は input にフォールバック
    RS.UI.pickFolder({ id: "rs_asset_folder", exts: ["asset"] }).then(res => {
      if (res.cancelled) return;
      loadEntries(res.entries, true);
    });
  }

  async function handleDrop(dt) {
    if (state.busy || RS.UI.isPicking()) { RS.UI.toast("読み込み中です"); return; }
    const entries = await RS.Files.collectFromDrop(dt);
    const strict = entries.some(e => e.path.indexOf("/") >= 0);
    loadEntries(entries, strict);
  }

  function keyOfEntry(e) {
    return RA.normalizeRef(e.path || e.name) || e.name;
  }

  async function loadEntries(rawEntries, strict) {
    if (state.busy) { RS.UI.busyHide(); RS.UI.toast("読み込み中です"); return; }
    let list = rawEntries;
    if (strict) list = list.filter(e => e.ext === "asset");
    const seen = new Set();
    list = list.filter(e => {
      const k = keyOfEntry(e);
      if (state.files.has(k) || seen.has(k)) return false;
      seen.add(k); return true;
    });
    if (!list.length) { RS.UI.busyHide(); RS.UI.toast(strict ? ".asset ファイルが見つかりません" : "読み込めるファイルがありません"); return; }

    state.busy = true;
    RS.LeaveGuard.sync();
    els.progressCard.classList.remove("rs-hidden"); els.dropzone.classList.add("rs-hidden");
    RS.UI.busyHide();
    let ok = 0, err = 0;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      els.progressFill.style.width = Math.round((i / list.length) * 100) + "%";
      els.progressLabel.textContent = "読み込み中: " + (e.rel || e.name);
      els.progressSub.textContent = (i + 1) + " / " + list.length;
      if (i % 4 === 0) await new Promise(r => setTimeout(r, 0));
      const key = keyOfEntry(e);
      const entry = {
        path: key, name: RS.Bin.baseName(e.name || e.rel || e.path), rel: e.rel, size: e.size,
        ref: RS.Files.entryToRef(e), type: "", error: null, version: 0, meta: null, spec: null, anim: null, uiRoot: null
      };
      try {
        const head = new Uint8Array(await e.file.slice(0, Math.min(64, e.size)).arrayBuffer());
        const sn = RS.Sniff.detectHead(head, e.size, e.name);
        if (sn.kind !== "RAWASST") {
          throw new Error(sn.kind === "UNKNOWN" ? "RAWASST ファイルではありません [先頭: " + sn.headHex + "]" : sn.label + " 形式です（RAWASST ではありません）");
        }
        const meta = await RA.loadMetaFromRef(entry.ref);
        entry.version = meta.version; entry.meta = meta.meta; entry.type = meta.type;
        entry.legacyDgui = !!meta.legacyDgui;
        entry.payloadOffset = meta.payloadOffset; entry.payloadLength = meta.payloadLength;
        if (meta.type === "texture") {
          entry.spec = RA.textureSpec({ meta: meta.meta, bytes: { length: meta.payloadLength } });
        } else if (meta.type === "animation_texture" || meta.type === "ui") {
          if (meta.payloadLength > 0) {
            const raw = await entry.ref.read(meta.payloadOffset, meta.payloadOffset + meta.payloadLength);
            const payload = (meta.encoding === "cbor" ? RA.cbor : RA.msgpack)(new Uint8Array(raw));
            if (meta.type === "animation_texture") {
              const frames = Array.isArray(payload && payload.frames) ? payload.frames : [];
              const list = frames.map(f => {
                const path = RA.framePath(f);
                return path ? { path, rect: RA.frameRect(f) } : null;
              }).filter(Boolean);
              entry.anim = {
                frames: list.map(x => x.path), rects: list.map(x => x.rect),
                frameRate: Number(payload && payload.frameRate) || 10, payload
              };
            } else entry.uiRoot = payload;
          } else entry.error = "ペイロードが空です";
        }
        // sprite_collection (v2 / 旧 dgui SPRCOLL) と legacy_ui はここではペイロードを読まない
        ok++;
      } catch (ex) { entry.error = String(ex.message || ex); err++; }
      state.files.set(key, entry); state.order.push(key);
    }
    els.progressCard.classList.add("rs-hidden"); els.progressFill.style.width = "0%";
    state.busy = false;
    RS.LeaveGuard.sync();
    rebuildIndex();
    RS.UI.toast(ok + " ファイルを読み込みました" + (err ? "（エラー " + err + " 件）" : ""), err ? "info" : "success");
  }

  function clearAll() {
    stopStagePlayback();
    state.playMode = false;
    if (state.stage && state.stage.filmThumbs) state.stage.filmThumbs.reset();
    state.stage = null;
    if (state.vp) state.vp.setContent(null);
    state.thumbs.reset();
    state.files.clear(); state.order = []; state.cards = []; state.filtered = [];
    state.query = ""; state.category = "all"; state.page = 1;
    state.texSmall.clear(); state.texFull.clear(); state.texPending.clear();
    state.objCache.clear(); state.objPending.clear();
    els.searchInput.value = "";
    els.stageSection.hidden = true; els.catalogSection.hidden = true; els.dropSection.hidden = false; els.dropzone.classList.remove("rs-hidden");
    clear(els.grid); clear(els.categoryChips);
    RS.LeaveGuard.sync();
    RS.UI.toast("一覧をクリアしました");
  }

  // ---- index / cards ---------------------------------------------------------------
  function categoryOf(e) {
    if (e.error) return "error";
    if (e.type === "ui") return "ui";
    if (e.type === "animation_texture") return "animation";
    if (e.type === "texture") return "texture";
    return "other";
  }
  function typeLabelOf(e) { return e.error ? "エラー" : (TYPE_LABEL[e.type] || e.type || "不明"); }
  function typeBadge(e) {
    if (e.error) return RS.UI.badgeEl("エラー", "berr");
    if (e.type === "texture") return RS.UI.badgeEl("テクスチャ", "bimg");
    if (e.type === "animation_texture") return RS.UI.badgeEl("アニメーション", "bc4");
    if (e.type === "ui") return RS.UI.badgeEl("UIシーン", "bsd");
    if (e.type === "sprite_collection") return RS.UI.badgeEl("スプライト", "basset");
    if (e.type === "legacy_ui") return RS.UI.badgeEl("旧UI", "bplain");
    return RS.UI.badgeEl(e.type || "不明", "bplain");
  }

  function rebuildIndex() {
    for (const e of state.files.values()) { e.isFrameChild = false; e.parentPath = null; }
    const lowerMap = new Map();
    for (const k of state.files.keys()) lowerMap.set(k.toLowerCase(), k);
    for (const e of state.files.values()) {
      if (e.error || e.type !== "texture") continue;
      const m = /^(.*\/)?([^/]+)_frames\/[^/]+\.asset$/i.exec(e.path);
      if (!m) continue;
      const dir = m[1] || "";
      const parentWant = (dir + m[2] + ".asset").toLowerCase();
      const pk = lowerMap.get(parentWant);
      const parent = pk ? state.files.get(pk) : null;
      if (parent && !parent.error && parent.type === "animation_texture") { e.isFrameChild = true; e.parentPath = parent.path; }
    }
    const cards = [];
    for (const e of state.files.values()) {
      if (e.isFrameChild) continue;
      cards.push({ entry: e });
    }
    cards.sort((a, b) => {
      const ea = a.entry, eb = b.entry;
      if (!!ea.error !== !!eb.error) return ea.error ? 1 : -1;
      return ea.path.localeCompare(eb.path, undefined, { numeric: true, sensitivity: "base" });
    });
    state.cards = cards;
    rebuildChips();
    applyFilter();
  }

  function rebuildChips() {
    const box = els.categoryChips;
    clear(box);
    const counts = { all: 0, ui: 0, animation: 0, texture: 0, other: 0, error: 0 };
    for (const c of state.cards) { counts.all++; counts[categoryOf(c.entry)]++; }
    const defs = [["all", "すべて"], ["ui", "UIシーン"], ["animation", "アニメーション"], ["texture", "テクスチャ"]];
    if (counts.other) defs.push(["other", "その他"]);
    if (counts.error) defs.push(["error", "エラー"]);
    for (const [val, label] of defs) {
      const b = el("button", { class: "rs-chip" + (state.category === val ? " is-active" : ""), type: "button" },
        label, el("span", { class: "rs-chip-count", text: fmtInt(counts[val]) }));
      b.addEventListener("click", () => { state.category = val; state.page = 1; rebuildChips(); applyFilter(); });
      box.appendChild(b);
    }
    const valid = counts.all - counts.error;
    const totalFiles = state.files.size;
    els.summaryStats.replaceChildren(
      el("span", {}, el("span", { class: "rs-summary-strong", text: fmtInt(valid) }), " アセット"),
      el("span", { class: "rs-stat-sep" }),
      el("span", { text: "UI " + counts.ui + " / アニメ " + counts.animation + " / テクスチャ " + counts.texture }),
      el("span", { class: "rs-stat-sep" }),
      el("span", { text: "読み込みファイル " + fmtInt(totalFiles) + " 件" + (counts.error ? "（エラー " + counts.error + "）" : "") })
    );
  }

  function applyFilter() {
    const tokens = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    state.filtered = state.cards.filter(c => {
      const e = c.entry;
      const cat = categoryOf(e);
      if (state.category !== "all" && cat !== state.category) return false;
      if (!tokens.length) return true;
      let hay = e.path + " " + e.name + " " + typeLabelOf(e) + " " + (e.error || "");
      if (e.spec) hay += " " + e.spec.width + "x" + e.spec.height + " " + e.spec.width + "×" + e.spec.height;
      if (e.anim) hay += " " + e.anim.frames.length + " frames";
      return tokens.every(t => hay.toLowerCase().indexOf(t) >= 0);
    });
    state.page = 1;
    renderCatalog();
  }

  // ---- path resolution & texture loading ------------------------------------------------
  function resolvePath(refPath) {
    const norm = RA.normalizeRef(refPath);
    if (!norm) return null;
    if (state.files.has(norm)) return norm;
    const normLower = norm.toLowerCase();
    for (const k of state.files.keys()) if (k.toLowerCase() === normLower) return k;
    const suffix = "/" + normLower;
    for (const k of state.files.keys()) if (k.toLowerCase().endsWith(suffix)) return k;
    const base = norm.split("/").pop().toLowerCase();
    let found = null, count = 0;
    for (const k of state.files.keys()) { const kl = k.toLowerCase(); if (kl === base || kl.endsWith("/" + base)) { found = k; count++; } }
    if (count === 1) return found;
    // 文字化けした非 ASCII ファイル名 (例: CP949 名が CP932 として展開されたもの) の救済。
    // 同じディレクトリ内で、非 ASCII 部分をワイルドカードにした名前が一意に一致する場合だけ採用する。
    if (/[^\x00-\x7f]/.test(norm)) {
      const slash = norm.lastIndexOf("/");
      const dir = slash >= 0 ? norm.slice(0, slash).toLowerCase() : "";
      const baseRaw = norm.slice(slash + 1);
      const rxSrc = baseRaw.split(/([^\x00-\x7f]+)/).map(part =>
        /[^\x00-\x7f]/.test(part) ? "[\\s\\S]*?" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      ).join("");
      let rx = null;
      try { rx = new RegExp("^" + rxSrc + "$", "i"); } catch (e) { rx = null; }
      if (rx) {
        const hits = [];
        for (const k of state.files.keys()) {
          const kl = k.toLowerCase();
          if (dir) {
            if (!kl.startsWith(dir + "/")) continue;
            if (kl.slice(dir.length + 1).includes("/")) continue;
          }
          const kb = k.split("/").pop();
          if (rx.test(kb)) hits.push(k);
        }
        if (hits.length === 1) return hits[0];
      }
    }
    return null;
  }

  function thumbScaleForSpec(spec) { return Math.max(0.02, Math.min(1, 440 / Math.max(spec.width, spec.height))); }
  function frameScaleForRect(rect, spec) {
    const m = rect ? Math.max(rect.width, rect.height) : Math.max(spec.width, spec.height);
    return Math.max(0.02, Math.min(1, 440 / Math.max(1, m)));
  }
  function rectKey(rect) {
    return rect ? "|r" + rect.x + "," + rect.y + "," + rect.width + "," + rect.height : "";
  }

  async function getTextureCanvas(path, scale, kind, rect) {
    const e = state.files.get(path);
    if (!e || e.error || e.type !== "texture") return null;
    const s = Math.max(0.01, Math.min(1, scale));
    const cache = (kind === "full" && !rect) ? state.texFull : state.texSmall;
    const key = path + "|" + s.toFixed(3) + rectKey(rect);
    const hit = cache.get(key);
    if (hit) return hit.canvas;
    const pkey = kind + "|" + key;
    if (state.texPending.has(pkey)) return await state.texPending.get(pkey);
    const pr = (async () => {
      const buf = await e.ref.readFull();
      const asset = RA.parse(buf);
      if (asset.type !== "texture") throw new Error("テクスチャではありません: " + path);
      const res = RA.decodeTexture(asset, { scale: s, rect: rect || undefined });
      cache.put(key, res.canvas, res.dispW * res.dispH * 4);
      return res.canvas;
    })();
    state.texPending.set(pkey, pr);
    try { return await pr; } finally { state.texPending.delete(pkey); }
  }

  function getAnimForScene(ref) {
    const p = resolvePath(ref);
    const e = p ? state.files.get(p) : null;
    if (!e || e.error || e.type !== "animation_texture") return null;
    if (!e.anim) return { frames: [], rects: [], frameRate: 10, path: p };
    return { frames: e.anim.frames.slice(), rects: (e.anim.rects || []).slice(), frameRate: e.anim.frameRate, path: p };
  }

  // ---- sprite_collection (SPRCOLL) --------------------------------------------------------
  function getCollection(path) {
    const e = state.files.get(path);
    if (!e || e.error || e.type !== "sprite_collection") return Promise.resolve(null);
    if (!e._collPromise) {
      e._collPromise = (async () => {
        const coll = await SC.parseFromRef(e.ref, e.payloadOffset, e.payloadLength);
        e.spriteCount = coll.n; e.collection = coll;
        return coll;
      })().catch(err => { e._collPromise = null; throw err; });
    }
    return e._collPromise;
  }

  async function getObjectCanvas(collectionRef, objectGuid) {
    const p = resolvePath(collectionRef);
    const e = p ? state.files.get(p) : null;
    if (!e || e.error || e.type !== "sprite_collection") return null;
    let coll; try { coll = await getCollection(p); } catch (err) { return null; }
    const ent = SC.findEntry(coll, objectGuid);
    if (!ent) return null;
    const key = p + "|obj|" + ent.i;
    const hit = state.objCache.get(key);
    if (hit) return hit.canvas;
    if (state.objPending.has(key)) return await state.objPending.get(key);
    const pr = (async () => {
      const res = await SC.entryCanvas(coll, ent);
      state.objCache.put(key, res.canvas, Math.max(1, res.width * res.height * 4));
      return res.canvas;
    })();
    state.objPending.set(key, pr);
    try { return await pr; } catch (err) { return null; } finally { state.objPending.delete(key); }
  }

  async function getUiRootPayload(refPath) {
    const p = resolvePath(refPath);
    const e = p ? state.files.get(p) : null;
    if (!e || e.error || e.type !== "ui" || !e.uiRoot) return null;
    return e.uiRoot;
  }

  function combinedRoots(path) {
    const e = state.files.get(path);
    if (!e || e.error || e.type !== "ui" || !e.uiRoot) return [];
    const base = RS.Bin.baseName(path).toLowerCase();
    const otherName = base === "login.asset" ? "UI/LoginBg.asset" : (base === "loginbg.asset" ? "UI/Login.asset" : null);
    if (otherName) {
      const op = resolvePath(otherName);
      const oe = op ? state.files.get(op) : null;
      if (oe && !oe.error && oe.type === "ui" && oe.uiRoot) {
        return base === "login.asset" ? [oe.uiRoot, e.uiRoot] : [e.uiRoot, oe.uiRoot];
      }
    }
    return [e.uiRoot];
  }

  function cropCanvasAlpha(canvas) {
    const w = canvas.width, h = canvas.height;
    if (!w || !h) return canvas;
    let data;
    try { data = canvas.getContext("2d").getImageData(0, 0, w, h).data; } catch (e) { return canvas; }
    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let y = 0; y < h; y++) {
      const row = y * w * 4;
      for (let x = 0; x < w; x++) {
        if (data[row + x * 4 + 3] !== 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < minX || maxY < minY) return canvas;
    if (minX === 0 && minY === 0 && maxX === w - 1 && maxY === h - 1) return canvas;
    const cw = maxX - minX + 1, ch = maxY - minY + 1;
    const out = RS.Pixels.createCanvas(cw, ch);
    out.getContext("2d").drawImage(canvas, minX, minY, cw, ch, 0, 0, cw, ch);
    return out;
  }

  async function renderUiToCanvas(path, frameIndex, scale, kind, crop) {
    const roots = combinedRoots(path);
    const w = Math.max(1, Math.round(1920 * scale)), h = Math.max(1, Math.round(1080 * scale));
    const canvas = RS.Pixels.createCanvas(w, h);
    const ctx = canvas.getContext("2d");
    const res = await RA.renderUiScene(roots, ctx, {
      scale, frameIndex, smooth: true,
      showText: state.textMode, showDetails: state.detailsMode,
      getAnim: async ref => getAnimForScene(ref),
      getTex: async (ref, rect) => {
        const p = resolvePath(ref);
        if (!p) return null;
        try { return await getTextureCanvas(p, scale, kind, rect || null); } catch (e) { return null; }
      },
      getObject: async (ref, guid) => await getObjectCanvas(ref, guid),
      getUiRoot: async ref => await getUiRootPayload(ref)
    });
    const out = crop ? cropCanvasAlpha(canvas) : canvas;
    return { canvas: out, width: out.width, height: out.height, anims: res.anims, missing: res.missing, roots };
  }

  async function computeUiAnimInfo(roots) {
    const refs = RA.animationSources(roots);
    const sources = [];
    let maxFrames = 0, fps = 0;
    for (const ref of refs) {
      const p = resolvePath(ref);
      const e = p ? state.files.get(p) : null;
      if (e && !e.error && e.type === "animation_texture" && e.anim && e.anim.frames.length) {
        sources.push({ ref, path: p, frames: e.anim.frames.length, fps: e.anim.frameRate, ok: true });
        maxFrames = Math.max(maxFrames, e.anim.frames.length);
        fps = Math.max(fps, e.anim.frameRate || 0);
      } else sources.push({ ref, path: null, frames: 0, fps: 0, ok: false });
    }
    return { sources, maxFrames, fps: fps || 10 };
  }

  function drawTag(ctx, text, w, h) {
    ctx.save();
    ctx.font = "600 11px 'Segoe UI', 'Yu Gothic UI', sans-serif";
    const tw = ctx.measureText(text).width;
    const bw = tw + 14, bh = 20, x = 8, y = h - bh - 8;
    ctx.fillStyle = "rgba(249, 237, 213, .95)"; ctx.strokeStyle = "#e2c58e"; ctx.lineWidth = 1;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, bw, bh, 6); else ctx.rect(x, y, bw, bh);
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = "#71490a"; ctx.textBaseline = "middle"; ctx.textAlign = "left";
    ctx.fillText(text, x + 7, y + bh / 2 + 0.5);
    ctx.restore();
  }

  // ---- catalog ---------------------------------------------------------------------------
  function renderCatalog() {
    els.catalogSection.hidden = false; els.dropSection.hidden = true; els.stageSection.hidden = true;
    const list = state.filtered;
    const pageCount = Math.max(1, Math.ceil(list.length / state.pageSize));
    state.page = clamp(state.page, 1, pageCount);
    const start = (state.page - 1) * state.pageSize;
    const items = list.slice(start, start + state.pageSize);

    state.thumbs.reset();
    clear(els.grid);

    if (!items.length) {
      els.emptyMsg.textContent = state.files.size ? "該当する Asset がありません。" : ".asset ファイルがありません。";
      els.emptyMsg.classList.remove("rs-hidden");
      els.resultInfo.replaceChildren(el("span", { text: "0 件" }));
      const po = { page: 1, pageCount: 1, onChange: () => {} };
      RS.UI.pager(els.pager, po);
      RS.UI.pager(els.pagerTop, Object.assign({}, po, { compact: true }));
      return;
    }
    els.emptyMsg.classList.add("rs-hidden");
    els.resultInfo.replaceChildren(
      el("span", { text: fmtInt(list.length) + " 件中 " + fmtInt(start + 1) + "–" + fmtInt(Math.min(start + state.pageSize, list.length)) + " を表示" }),
      el("span", { text: "クリックすると詳細ビュー（シーン描画・アニメ再生・配置ツリー）を開きます" })
    );

    const frag = document.createDocumentFragment();
    for (let k = 0; k < items.length; k++) {
      const e = items[k].entry;
      const cv = e.error ? null : el("canvas", { width: TW, height: TH });
      const thumb = e.error ? el("div", { class: "rs-card-thumb" }, el("div", { class: "rs-error-mark", text: "!" })) : el("div", { class: "rs-card-thumb" }, cv);
      const title = el("div", { class: "rs-card-title" }, el("span", { class: "rs-card-label", text: e.name }));
      const meta = el("div", { class: "rs-card-meta" }, typeBadge(e));
      if (!e.error) {
        if (e.type === "texture" && e.spec) meta.append(el("span", { text: e.spec.width + "×" + e.spec.height }), el("span", { class: "rs-card-note", text: "· " + (e.spec.alphaMode || "BGRA8") }));
        else if (e.type === "animation_texture" && e.anim) meta.append(el("span", { text: e.anim.frames.length + " フレーム" }), el("span", { class: "rs-card-note", text: "· " + e.anim.frameRate + " fps" }));
        else if (e.type === "ui") meta.append(el("span", { text: "1920×1080" }));
      }
      const card = el("button", { class: "rs-card" + (e.error ? " is-error" : ""), type: "button" },
        thumb, el("div", { class: "rs-card-body" }, title, el("div", { class: "rs-card-file", text: e.error ? e.error : e.path }), meta));
      card.title = e.error ? e.path + "\n" + e.error : e.path + "\n" + typeLabelOf(e);
      card.addEventListener("click", () => {
        if (e.error) RS.UI.toast(e.error, "error", 3600);
        else openStage(e.path);
      });
      frag.appendChild(card);

      if (cv) {
        const myEntry = e;
        state.thumbs.observe(card, async () => {
          if (cv.dataset.done) return;
          cv.dataset.done = "1";
          try {
            if (myEntry.type === "texture") {
              const tex = await getTextureCanvas(myEntry.path, thumbScaleForSpec(myEntry.spec), "small");
              if (!tex) throw new Error("no texture");
              if (!cv.isConnected) return;
              const g = cv.getContext("2d"); g.clearRect(0, 0, TW, TH);
              RS.Pixels.drawFit(g, tex, TW, TH, { padding: 10, maxScale: 4 });
            } else if (myEntry.type === "animation_texture") {
              const frames = myEntry.anim ? myEntry.anim.frames : [];
              if (!frames.length) { if (cv.isConnected) RS.Pixels.drawText(cv, "フレームなし"); return; }
              const fp = resolvePath(frames[0]); const fe = fp ? state.files.get(fp) : null;
              if (!fe || fe.error || fe.type !== "texture") { if (cv.isConnected) RS.Pixels.drawText(cv, "参照テクスチャ未選択"); return; }
              const rect = myEntry.anim && myEntry.anim.rects ? myEntry.anim.rects[0] : null;
              const tex = await getTextureCanvas(fp, frameScaleForRect(rect, fe.spec), "small", rect);
              if (!tex) throw new Error("no texture");
              if (!cv.isConnected) return;
              const g = cv.getContext("2d"); g.clearRect(0, 0, TW, TH);
              RS.Pixels.drawFit(g, tex, TW, TH, { padding: 10, maxScale: 4 });
            } else if (myEntry.type === "ui") {
              const res = await renderUiToCanvas(myEntry.path, 0, 0.25, "small", true);
              if (!cv.isConnected) return;
              const g = cv.getContext("2d"); g.clearRect(0, 0, TW, TH);
              RS.Pixels.drawFit(g, res.canvas, TW, TH, { padding: 4, maxScale: 4 });
              if (res.missing.length) drawTag(g, "参照未選択 " + res.missing.length, TW, TH);
            } else if (myEntry.type === "sprite_collection") {
              const coll = await getCollection(myEntry.path).catch(() => null);
              if (!coll || !coll.entries.length) { if (cv.isConnected) RS.Pixels.drawText(cv, "スプライトなし"); return; }
              let pick = null;
              for (const s of coll.entries) { if (s.w > 0 && s.h > 0 && s.w * s.h <= 256 * 256) { pick = s; break; } }
              if (!pick) pick = coll.entries.reduce((a, b) => (a.w * a.h <= b.w * b.h ? a : b));
              const res = await SC.entryCanvas(coll, pick);
              if (!cv.isConnected) return;
              const g = cv.getContext("2d"); g.clearRect(0, 0, TW, TH);
              RS.Pixels.drawFit(g, res.canvas, TW, TH, { padding: 10, maxScale: 4 });
            } else if (myEntry.type === "legacy_ui") {
              if (cv.isConnected) RS.Pixels.drawText(cv, "旧UI (CBOR)");
            } else {
              if (cv.isConnected) RS.Pixels.drawText(cv, "プレビュー未対応");
            }
          } catch (err) { if (cv.isConnected) RS.Pixels.drawText(cv, "読込失敗", "#b3261e"); }
        });
      }
    }
    els.grid.appendChild(frag);
    const pagerOpts = { page: state.page, pageCount, onChange: p => { state.page = p; renderCatalog(); window.scrollTo(0, Math.max(0, els.catalogSection.getBoundingClientRect().top + window.scrollY - 72)); } };
    RS.UI.pager(els.pager, pagerOpts);
    RS.UI.pager(els.pagerTop, Object.assign({}, pagerOpts, { compact: true }));
  }

  // ---- stage ---------------------------------------------------------------------------------
  function setStageMsg(text, show, soft) {
    const m = els.assetMsg;
    if (!show || !text) { if (!m.hidden) m.hidden = true; if (m.textContent) m.textContent = ""; m.classList.remove("is-soft"); return; }
    if (!m.hidden && m.textContent === text && m.classList.contains("is-soft") === !!soft) return;
    m.hidden = false; m.textContent = text; m.classList.toggle("is-soft", !!soft);
  }

  function navigableCards() {
    return state.filtered.filter(c => c.entry && !c.entry.error);
  }

  function applyNavButton(btn, target, label, endNote) {
    if (!btn) return;
    const enable = !!target;
    btn.disabled = !enable;
    if (enable) {
      const text = label + ": " + target.name;
      btn.title = text;
      btn.setAttribute("aria-label", text);
    } else {
      const text = label + "（" + endNote + "）";
      btn.title = text;
      btn.setAttribute("aria-label", text);
    }
  }

  function updateStageToggles(st) {
    const isUi = !!(st && st.type === "ui");
    els.btnToggleText.hidden = !isUi;
    els.btnToggleText.setAttribute("aria-pressed", state.textMode ? "true" : "false");
    let hasDetails = false;
    if (isUi) {
      const roots = st.roots && st.roots.length ? st.roots : (st.entry && st.entry.uiRoot ? [st.entry.uiRoot] : []);
      hasDetails = roots.length > 0 && RA.hasDetailOverlay(roots);
    }
    els.btnToggleDetails.hidden = !hasDetails;
    els.btnToggleDetails.setAttribute("aria-pressed", state.detailsMode ? "true" : "false");
  }

  function updateStageNav(st) {
    const list = navigableCards();
    const idx = st ? list.findIndex(c => c.entry.path === st.path) : -1;
    const prev = idx > 0 ? list[idx - 1].entry : null;
    const next = idx >= 0 && idx + 1 < list.length ? list[idx + 1].entry : null;
    const endNote = idx < 0 ? "一覧に含まれていません" : null;
    applyNavButton(els.stageNavPrev, prev, "前へ", endNote || "先頭です");
    applyNavButton(els.stageNavNext, next, "次へ", endNote || "末尾です");
    if (st) { st.navIndex = idx; st.navTotal = list.length; }
  }

  function navigateStage(delta) {
    const st = state.stage;
    if (!st) return;
    const list = navigableCards();
    const idx = list.findIndex(c => c.entry.path === st.path);
    if (idx < 0) return;
    const target = list[idx + delta];
    if (!target) return;
    openStage(target.entry.path);
  }

  function openStage(path, opts) {
    const entry = state.files.get(path);
    if (!entry) { RS.UI.toast("参照ファイルがありません: " + path, "error"); return; }
    if (entry.error) { RS.UI.toast(entry.error, "error", 3600); return; }
    const hadStage = !!state.stage;
    const prevHistoryPushed = hadStage ? !!state.stage.historyPushed : false;
    const prevZoomRatio = (hadStage && state.vp && state.vp.content && state.vp.userAdjusted) ? state.vp.zoomRatio() : null;
    if (!hadStage) state.savedScrollY = window.scrollY;
    stopStagePlayback();
    if (state.stage && state.stage.filmThumbs) state.stage.filmThumbs.reset();
    state.stage = null;
    els.dropSection.hidden = true; els.catalogSection.hidden = true; els.stageSection.hidden = false;
    window.scrollTo(0, 0);

    const st = {
      path, entry, type: entry.type, frameIndex: 0, playing: false, timer: null,
      seq: 0, showSeq: 0, shownOnce: false, filmThumbs: null, filmCards: [], roots: null, animInfo: null,
      lastMissing: [], dynFrameEl: null, dynRefsEl: null, keepZoomRatio: prevZoomRatio
    };
    state.stage = st;
    updateStageNav(st);
    updateStageToggles(st);
    // 履歴: 一覧 → 詳細ステージで 1 つ積む。ステージ内で別 Asset を開いたら replaceState。
    const histState = { rsView: "assetStage", path };
    try {
      if (opts && opts.fromHistory) { st.historyPushed = true; }
      else if (hadStage && prevHistoryPushed) { history.replaceState(histState, ""); st.historyPushed = true; }
      else if (hadStage) { st.historyPushed = false; }
      else { history.pushState(histState, ""); st.historyPushed = true; }
    } catch (err) { st.historyPushed = hadStage ? prevHistoryPushed : false; }
    state.lastStage = { path };

    clear(els.stageBadges);
    els.stageBadges.append(RS.UI.badgeEl("ASSET", "basset"), typeBadge(entry));
    els.stageTitle.textContent = entry.name;
    els.stageSub.textContent = entry.path + " ・ " + fmtBytes(entry.size);
    els.filmWrap.hidden = true; clear(els.filmStrip); els.filmSub.textContent = "";
    setText(els.btnPlay, "▶ 再生");
    els.animGroup.hidden = true;
    clear(els.stageInfo);

    if (!state.vp) {
      state.vp = new RS.Viewport(els.assetCanvas, {
        fitMax: 6, bg: els.bgSelect.value || "checker",
        onChange: z => { els.zoomLabel.textContent = Math.round(z * 100) + "%"; }
      });
    }
    state.vp.fitMax = entry.type === "ui" ? 2.5 : 6;
    state.vp.setBackground(els.bgSelect.value || "checker");
    state.vp.setContent(null);

    loadStageInitial(st);
  }

  // 「← 一覧へ戻る」: 履歴を積んでいれば history.back() で戻る
  function requestBackFromStage() {
    const st = state.stage;
    if (st && st.historyPushed && history.state && history.state.rsView === "assetStage") {
      try { history.back(); return; } catch (e) { /* fall through */ }
    }
    backToCatalog();
  }

  // ブラウザ / マウスの戻る・進む
  function onHistoryPop(ev) {
    const s = ev.state;
    if (s && s.rsView === "assetStage" && !state.stage) {
      const target = (state.lastStage && state.lastStage.path) || s.path;
      if (target && state.files.has(target)) { openStage(target, { fromHistory: true }); return; }
    }
    if (state.stage) backToCatalog({ fromHistory: true });
  }

  function backToCatalog() {
    stopStagePlayback();
    state.playMode = false;
    if (state.stage && state.stage.filmThumbs) state.stage.filmThumbs.reset();
    state.stage = null;
    setStageMsg(null, false);
    els.stageNavPrev.disabled = true;
    els.stageNavNext.disabled = true;
    els.btnToggleText.hidden = true;
    els.btnToggleDetails.hidden = true;
    if (state.vp) state.vp.setContent(null);
    els.stageSection.hidden = true;
    if (state.files.size) renderCatalog(); else { els.catalogSection.hidden = true; els.dropSection.hidden = false; els.dropzone.classList.remove("rs-hidden"); }
    window.scrollTo(0, state.savedScrollY || 0);
  }

  function stageTotalFrames(st) {
    if (!st) return 1;
    if (st.type === "animation_texture") return st.frames ? st.frames.length : (st.entry.anim ? st.entry.anim.frames.length : 0);
    if (st.type === "ui") return st.animInfo ? Math.max(1, st.animInfo.maxFrames) : 1;
    return 1;
  }

  // 再生中は毎フレーム呼ばれるため、値が変わったときだけ DOM を書き換える (ボタンの再描画ちらつき防止)
  function setText(node, text) { if (node && node.textContent !== text) node.textContent = text; }

  function updateFrameUI(st) {
    const total = stageTotalFrames(st);
    const canStep = total > 1;
    if (els.animGroup.hidden !== !canStep) els.animGroup.hidden = !canStep;
    const idx = total > 0 ? (((st.frameIndex % total) + total) % total) : 0;
    setText(els.frameLabel, (canStep ? idx + 1 : 1) + " / " + Math.max(1, total));
    setText(els.btnPlay, st.playing ? "■ 停止" : "▶ 再生");
    const dis = !canStep;
    if (els.btnPlay.disabled !== dis) els.btnPlay.disabled = dis;
    if (els.btnPrevFrame.disabled !== dis) els.btnPrevFrame.disabled = dis;
    if (els.btnNextFrame.disabled !== dis) els.btnNextFrame.disabled = dis;
  }

  function setFilmActive(st) {
    const idx = ((st.frameIndex % Math.max(1, st.filmCards.length)) + Math.max(1, st.filmCards.length)) % Math.max(1, st.filmCards.length);
    for (let i = 0; i < st.filmCards.length; i++) st.filmCards[i].classList.toggle("is-active", i === idx);
    if (st.filmCards[idx]) RS.UI.scrollToEl(els.filmStrip, st.filmCards[idx], "x");
  }

  function frameDescription(st) {
    if (st.type === "animation_texture") {
      const frames = st.frames || [];
      if (!frames.length) return "フレームがありません";
      const i = ((st.frameIndex % frames.length) + frames.length) % frames.length;
      return "フレーム " + (i + 1) + " / " + frames.length + " — " + frames[i];
    }
    if (st.type === "ui") {
      const total = Math.max(1, st.animInfo ? st.animInfo.maxFrames : 1);
      const i = ((st.frameIndex % total) + total) % total;
      return total > 1 ? "アニメーションフレーム " + (i + 1) + " / " + total + "（全アニメーション共通の通し番号）" : "静止シーン (フレーム 1 / 1)";
    }
    return "";
  }

  function updateStageIndicators(st) {
    updateFrameUI(st);
    setText(st.dynFrameEl, frameDescription(st));
    if (st.type === "animation_texture") setFilmActive(st);
  }

  function buildFilmstrip(st) {
    if (st.filmThumbs) { st.filmThumbs.reset(); st.filmThumbs = null; }
    clear(els.filmStrip); st.filmCards = [];
    const frames = st.frames || [];
    if (st.type !== "animation_texture" || frames.length < 2) { els.filmWrap.hidden = true; return; }
    els.filmWrap.hidden = false;
    els.filmSub.textContent = frames.length + " フレーム / " + ((st.entry.anim && st.entry.anim.frameRate) || 10) + " fps";
    st.filmThumbs = new RS.Thumbs({ root: els.filmStrip, rootMargin: "300px" });
    frames.forEach((ref, i) => {
      const cv = el("canvas", { width: 86, height: 68 });
      const card = el("button", { class: "rs-film-card", type: "button" },
        el("div", { class: "rs-film-thumb" }, cv), el("div", { class: "rs-film-idx", text: String(i + 1) }));
      card.title = ref;
      card.addEventListener("click", () => {
        if (state.stage !== st) return;
        st.frameIndex = i;
        showStageFrame(st);
      });
      els.filmStrip.appendChild(card);
      st.filmCards.push(card);
      st.filmThumbs.observe(card, async () => {
        if (cv.dataset.done) return; cv.dataset.done = "1";
        try {
          const fp = resolvePath(ref); const fe = fp ? state.files.get(fp) : null;
          if (!fe || fe.error || fe.type !== "texture") { if (cv.isConnected) RS.Pixels.drawText(cv, "未選択", "#9a6410"); return; }
          const rect = st.frameRects && st.frameRects[i] ? st.frameRects[i] : null;
          const fScale = Math.min(1, 200 / Math.max(1, rect ? Math.max(rect.width, rect.height) : Math.max(fe.spec.width, fe.spec.height)));
          const tex = await getTextureCanvas(fp, fScale, "small", rect);
          if (!tex) throw new Error("no texture");
          if (!cv.isConnected) return;
          const g = cv.getContext("2d"); g.clearRect(0, 0, 86, 68);
          RS.Pixels.drawFit(g, tex, 86, 68, { padding: 4, maxScale: 4 });
        } catch (err) { if (cv.isConnected) RS.Pixels.drawText(cv, "失敗", "#b3261e"); }
      });
    });
  }

  async function showSpriteCollectionStage(st, my) {
    let coll;
    try { coll = await getCollection(st.path); }
    catch (err) { if (state.stage === st) { setStageMsg("読込失敗: " + (err.message || err), true); renderStageInfo(st, null); } return; }
    if (state.stage !== st || my !== st.seq) return;
    if (!coll || !coll.entries.length) { setStageMsg("スプライトがありません", true); renderStageInfo(st, null); return; }
    const usable = coll.entries.filter(s => s.w > 0 && s.h > 0);
    const small = usable.filter(s => s.w * s.h <= 512 * 512);
    const chosen = (small.length ? small : usable.slice().sort((a, b) => a.w * a.h - b.w * b.h)).slice(0, 48);
    const cols = Math.min(8, Math.max(1, chosen.length)), rows = Math.ceil(chosen.length / cols), cell = 128;
    const canvas = RS.Pixels.createCanvas(cols * cell, Math.max(1, rows) * cell);
    const g = canvas.getContext("2d"); g.imageSmoothingEnabled = false;
    g.fillStyle = "#2e323a"; g.fillRect(0, 0, canvas.width, canvas.height);
    let drawn = 0;
    for (let i = 0; i < chosen.length; i++) {
      try {
        const res = await SC.entryCanvas(coll, chosen[i]);
        const cx = (i % cols) * cell, cy = Math.floor(i / cols) * cell;
        g.save(); g.translate(cx, cy);
        RS.Pixels.drawFit(g, res.canvas, cell, cell, { maxScale: 4, padding: 8 });
        g.restore();
        drawn++;
      } catch (e) { /* skip broken sprite */ }
      if (state.stage !== st || my !== st.seq) return;
    }
    st.sheetInfo = { total: coll.n, shown: chosen.length, drawn };
    st.shownOnce = true;
    setStageMsg("スプライトコレクション: " + fmtInt(coll.n) + " 件中 " + drawn + " 件を抜粋表示", true, true);
    updateStageIndicators(st);
    renderStageInfo(st, null);
    state.vp.setContent({ source: canvas, width: canvas.width, height: canvas.height }, { zoomRatio: st.keepZoomRatio });
  }

  async function loadStageInitial(st) {
    const my = ++st.seq;
    setStageMsg("読込中…", true);
    try {
      if (st.type === "texture") {
        const tex = await getTextureCanvas(st.path, 1, "full");
        if (state.stage !== st || my !== st.seq) return;
        setStageMsg(null, false);
        state.vp.fitMax = 6;
        state.vp.setContent({ source: tex, width: tex.width, height: tex.height }, { zoomRatio: st.keepZoomRatio });
        st.shownOnce = true;
        updateStageIndicators(st);
        renderStageInfo(st, null);
      } else if (st.type === "animation_texture") {
        st.frames = st.entry.anim ? st.entry.anim.frames.slice() : [];
        st.frameRects = st.entry.anim && st.entry.anim.rects ? st.entry.anim.rects.slice() : [];
        updateStageIndicators(st);
        buildFilmstrip(st);
        renderStageInfo(st, null);
        await showStageFrame(st);
      } else if (st.type === "ui") {
        st.roots = combinedRoots(st.path);
        updateStageToggles(st);
        st.animInfo = await computeUiAnimInfo(st.roots);
        if (state.stage !== st || my !== st.seq) return;
        updateStageIndicators(st);
        renderStageInfo(st, null);
        await showStageFrame(st);
      } else if (st.type === "sprite_collection") {
        await showSpriteCollectionStage(st, my);
      } else if (st.type === "legacy_ui") {
        setStageMsg("旧 CBOR 形式の UI Asset はプレビュー未対応です", true);
        renderStageInfo(st, null);
      } else {
        setStageMsg("この Asset 種別のプレビューは未対応です: " + st.type, true);
        renderStageInfo(st, null);
      }
      resumeStagePlaybackIfNeeded(st);
    } catch (err) {
      if (state.stage !== st || my !== st.seq) return;
      setStageMsg("表示できません: " + (err.message || err), true);
    }
  }

  // Render the current frame / scene and update the viewport.
  async function showStageFrame(st) {
    const my = ++st.showSeq;
    try {
      if (st.type === "animation_texture") {
        const frames = st.frames || [];
        if (!frames.length) {
          setStageMsg("フレームがありません", true); state.vp.setContent(null); st.shownOnce = false;
          setText(st.dynFrameEl, frameDescription(st));
          updateFrameUI(st); return;
        }
        const idx = ((st.frameIndex % frames.length) + frames.length) % frames.length;
        st.frameIndex = idx;
        const frameRef = frames[idx];
        const frameRect = st.frameRects && st.frameRects[idx] ? st.frameRects[idx] : null;
        const fp = resolvePath(frameRef);
        const fe = fp ? state.files.get(fp) : null;
        if (!fe || fe.error || fe.type !== "texture") {
          setStageMsg("参照テクスチャが見つかりません（未選択）: " + frameRef, true, true);
          state.vp.setContent(null); st.shownOnce = false;
          updateStageIndicators(st); updateDynRefs(st, [frameRef]); return;
        }
        const tex = await getTextureCanvas(fp, 1, "full", frameRect);
        if (!tex) throw new Error("参照テクスチャを読み込めません: " + frameRef);
        if (state.stage !== st || my !== st.showSeq) return;
        setStageMsg(null, false);
        const content = { source: tex, width: tex.width, height: tex.height };
        if (!st.shownOnce) { state.vp.setContent(content, { zoomRatio: st.keepZoomRatio }); st.shownOnce = true; }
        else state.vp.replaceContent(content);
        updateStageIndicators(st);
        updateDynFrameOnly(st);
      } else if (st.type === "ui") {
        const total = Math.max(1, st.animInfo ? st.animInfo.maxFrames : 1);
        const idx = ((st.frameIndex % total) + total) % total;
        st.frameIndex = idx;
        const res = await renderUiToCanvas(st.path, idx, 1, "full", total <= 1);
        if (state.stage !== st || my !== st.showSeq) return;
        st.lastMissing = res.missing;
        if (res.missing.length) setStageMsg("参照ファイル未選択: " + res.missing.length + " 件（Assets フォルダーを開くと解決します）", true, true);
        else setStageMsg(null, false);
        const content = { source: res.canvas, width: res.width, height: res.height };
        if (!st.shownOnce) { state.vp.setContent(content, { zoomRatio: st.keepZoomRatio }); st.shownOnce = true; }
        else state.vp.replaceContent(content);
        updateStageIndicators(st);
        updateDynRefs(st, res.missing);
        updateDynFrameOnly(st);
      }
    } catch (err) {
      if (state.stage !== st || my !== st.showSeq) return;
      setStageMsg("表示できません: " + (err.message || err), true);
      st.shownOnce = false;
    }
  }

  function updateDynFrameOnly(st) {
    setText(st.dynFrameEl, frameDescription(st));
  }
  function updateDynRefs(st, missing) {
    if (!st.dynRefsEl) return;
    const m = missing || [];
    const key = m.join("|");
    if (st._dynRefsKey === key) return; // 再生中に同じ内容を毎フレーム作り直さない
    st._dynRefsKey = key;
    const box = st.dynRefsEl;
    clear(box);
    if (!m.length) { box.textContent = "すべて解決済み"; return; }
    box.appendChild(el("span", { class: "rs-info-note is-warn", text: "未選択: " + m.join(" / ") }));
  }

  // ---- stage info cards ------------------------------------------------------------------------
  function infoCard(title, tag, ...children) {
    return el("section", { class: "rs-info-card" }, el("h3", {}, title, tag ? el("span", { class: "rs-info-tag", text: tag }) : null), ...children);
  }
  function kvList(pairs) {
    const dl = el("dl", { class: "rs-kv-list" });
    for (const [k, v] of pairs) dl.append(el("dt", { text: k }), el("dd", {}, v));
    return dl;
  }
  function refRow(refPath, prefix) {
    const p = resolvePath(refPath);
    const e = p ? state.files.get(p) : null;
    const ok = !!(e && !e.error);
    const row = el("div", { class: "rs-ref-row" + (ok ? "" : " is-missing") },
      el("span", { class: "rs-ref-path", text: (prefix || "") + refPath }),
      ok ? el("button", { class: "rs-btn is-sm", type: "button", text: "開く", on: { click: () => openStage(p) } }) : el("span", { class: "rs-small", text: "未選択" }));
    return row;
  }
  function refsBox(title, refPaths) {
    const wrap = el("div", {});
    wrap.appendChild(el("h4", { text: title + "（" + refPaths.length + "）" }));
    const list = el("div", { class: "rs-refs" });
    for (const r of refPaths) list.appendChild(refRow(r));
    wrap.appendChild(list);
    return wrap;
  }

  function renderStageInfo(st, extra) {
    const e = st.entry;
    clear(els.stageInfo);
    st.dynFrameEl = null; st.dynRefsEl = null; st._dynRefsKey = null;
    const spec = e.spec;
    const filePairs = [
      ["パス", e.path], ["種別", typeLabelOf(e)], ["RAWASST", "v" + e.version + (e.legacyDgui ? " (CBOR)" : "")], ["ファイルサイズ", fmtBytes(e.size)],
      ["メタ", fmtInt(e.payloadOffset) + " B から " + fmtInt(e.payloadLength) + " B のペイロード"]
    ];
    if (e.meta && e.meta.fileName) filePairs.push(["fileName (meta)", e.meta.fileName]);
    els.stageInfo.appendChild(infoCard("Asset 情報", null, kvList(filePairs)));

    if (st.type === "texture" && spec) {
      els.stageInfo.appendChild(infoCard("テクスチャ", null, kvList([
        ["サイズ", spec.width + " × " + spec.height + " px"],
        ["エンコード", spec.encoding], ["フォーマット", spec.format],
        ["アルファ", spec.alphaMode || "—"], ["画素データ", fmtBytes(e.payloadLength)]
      ]), el("div", { class: "rs-info-note", text: (e.legacyDgui ? "旧 CBOR 形式の BGRA8 テクスチャとして読み込んでいます。" : "") + (spec.alphaMode === "Premultiplied" ? "Premultiplied BGRA8 を非乗算 (straight alpha) に変換して表示しています。" : "raw_bgra8 をそのまま RGBA に並べ替えて表示しています。") })));
    } else if (st.type === "animation_texture") {
      const frames = st.frames || [];
      const dyn = el("dd", { text: frameDescription(st) });
      st.dynFrameEl = dyn;
      const resolvedCount = frames.filter(r => resolvePath(r)).length;
      const pairs = [["フレーム数", frames.length + "（参照解決 " + resolvedCount + " / " + frames.length + "）"], ["frameRate", (e.anim ? e.anim.frameRate : 10) + " fps"], ["表示中", dyn]];
      els.stageInfo.appendChild(infoCard("アニメーション", null, kvList(pairs),
        el("div", { class: "rs-info-note", text: "フレームは Assets 内の個別テクスチャ (.asset) を参照します。「開く」でそのテクスチャ単体を表示できます。" })));
      const refCard = infoCard("参照フレーム", null);
      const list = el("div", { class: "rs-refs" });
      frames.forEach((r, i) => list.appendChild(refRow(r, "#" + (i + 1) + "  ")));
      if (!frames.length) list.appendChild(el("div", { class: "rs-small rs-muted", text: "フレーム参照がありません" }));
      refCard.appendChild(list);
      if (resolvedCount < frames.length) {
        refCard.appendChild(el("div", { class: "rs-info-note is-warn" }, "未選択のフレームがあります。",
          el("button", { class: "rs-btn is-sm", type: "button", text: "Assetsフォルダーを開く", style: { marginLeft: "8px" }, on: { click: () => pick(true) } })));
      }
      els.stageInfo.appendChild(refCard);
    } else if (st.type === "ui") {
      const roots = st.roots || [];
      const combined = roots.length > 1;
      const anims = st.animInfo || { sources: [], maxFrames: 0, fps: 10 };
      const dyn = el("dd", { text: frameDescription(st) });
      st.dynFrameEl = dyn;
      st.dynRefsEl = el("div", {});
      const sceneCard = infoCard("UI シーン", combined ? "Login + LoginBg 合成" : null, kvList([
        ["キャンバス", "1920 × 1080 px"], ["ルート", (combined ? 2 : 1) + " シーン" + (combined ? "（LoginBg.asset を背面に合成）" : "")],
        ["表示中", dyn], ["アニメーション", anims.sources.length ? anims.sources.length + " 本 / 最長 " + anims.maxFrames + "F / " + anims.fps + " fps" : "なし"]
      ]));
      if (anims.sources.length) {
        const srcList = el("div", { class: "rs-refs", style: { marginTop: "8px" } });
        for (const s of anims.sources) {
          const row = el("div", { class: "rs-ref-row" + (s.ok ? "" : " is-missing") },
            el("span", { class: "rs-ref-path", text: s.ref + (s.ok ? "  (" + s.frames + "F / " + s.fps + "fps)" : "  (未選択)") }),
            s.ok && s.path ? el("button", { class: "rs-btn is-sm", type: "button", text: "開く", on: { click: () => openStage(s.path) } }) : null);
          srcList.appendChild(row);
        }
        sceneCard.appendChild(el("h4", { text: "参照アニメーション", style: { marginTop: "10px" } }));
        sceneCard.appendChild(srcList);
      }
      sceneCard.appendChild(el("h4", { text: "描画状態", style: { marginTop: "10px" } }));
      sceneCard.appendChild(st.dynRefsEl);
      updateDynRefs(st, st.lastMissing);
      els.stageInfo.appendChild(sceneCard);

      // refs
      const refs = Array.from(RA.refs({ payload: e.uiRoot }, RA.refs(roots.length ? { r: roots } : {}))).sort();
      const refCard = infoCard("参照一覧", null);
      if (refs.length) {
        const list = el("div", { class: "rs-refs" });
        for (const r of refs) list.appendChild(refRow(r));
        refCard.appendChild(list);
      } else refCard.appendChild(el("div", { class: "rs-small rs-muted", text: "参照なし" }));
      els.stageInfo.appendChild(refCard);

      // layout tree
      const treeCard = infoCard("配置ツリー", "zOrder 順");
      const ul = el("ul", { class: "rs-tree" });
      for (const root of roots) {
        for (const it of RA.layoutTree(root, 0)) {
          const li = el("li", { style: { paddingLeft: (it.depth * 14) + "px" } },
            el("span", { class: "rs-tree-type", text: it.type }),
            el("span", { class: "rs-tree-name", text: it.name }),
            it.label ? el("span", { class: "rs-context-label", text: "「" + String(it.label).trim() + "」" }) : null,
            it.ref ? el("span", { class: "rs-tree-ref", text: it.ref }) : null);
          ul.appendChild(li);
        }
      }
      if (!ul.children.length) ul.appendChild(el("li", { class: "rs-small rs-muted", text: "要素なし" }));
      treeCard.appendChild(ul);
      els.stageInfo.appendChild(treeCard);
    } else if (st.type === "sprite_collection") {
      const info = st.sheetInfo || { total: 0, shown: 0, drawn: 0 };
      els.stageInfo.appendChild(infoCard("スプライトコレクション", null, kvList([
        ["収録スプライト", info.total ? fmtInt(info.total) + " 件" : "読込中"],
        ["表示", info.shown ? fmtInt(info.drawn) + " / " + fmtInt(info.shown) + " 件（抜粋）" : "—"]
      ]), el("div", { class: "rs-info-note", text: "小型のスプライトを優先して最大48件を一覧表示しています。全件の一覧・個別拡大は今後の対応です。" })));
    } else if (st.type === "legacy_ui") {
      els.stageInfo.appendChild(infoCard("旧UI (CBOR)", null, el("div", { class: "rs-info-note", text: "旧 CBOR 形式の UI Asset です。現在のビューアではプレビュー未対応です。" })));
    } else {
      els.stageInfo.appendChild(infoCard("プレビュー", null, el("div", { class: "rs-info-note", text: "type=" + JSON.stringify(e.type) + " は未対応です。" })));
    }
  }

  // ---- playback ------------------------------------------------------------------------------------
  function stopStagePlayback() {
    const st = state.stage;
    if (!st) return;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    if (st.playing) { st.playing = false; setText(els.btnPlay, "▶ 再生"); }
  }

  function startStagePlayback(st) {
    if (!st || state.stage !== st || st.playing) return;
    const total = stageTotalFrames(st);
    if (total <= 1) return;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    st.playing = true;
    updateFrameUI(st);
    const fps = st.type === "ui" ? ((st.animInfo && st.animInfo.fps) || 10) : ((st.entry.anim && st.entry.anim.frameRate) || 10);
    const interval = 1000 / clamp(fps, 1, 60);
    const tick = async () => {
      if (!st.playing || state.stage !== st) return;
      const totalNow = stageTotalFrames(st);
      if (totalNow <= 1) { stopStagePlayback(); return; }
      const start = performance.now();
      st.frameIndex = (st.frameIndex + 1) % totalNow;
      updateFrameUI(st);
      await showStageFrame(st);
      if (!st.playing || state.stage !== st) return;
      st.timer = setTimeout(tick, Math.max(10, interval - (performance.now() - start)));
    };
    st.timer = setTimeout(tick, interval);
  }

  function resumeStagePlaybackIfNeeded(st) {
    if (!st || state.stage !== st || !state.playMode || !st.shownOnce) return;
    if (stageTotalFrames(st) <= 1) return;
    startStagePlayback(st);
  }

  function togglePlay() {
    const st = state.stage; if (!st) return;
    const total = stageTotalFrames(st);
    if (total <= 1) return;
    if (st.playing) {
      stopStagePlayback();
      state.playMode = false;
      updateFrameUI(st);
      return;
    }
    state.playMode = true;
    startStagePlayback(st);
  }

  function stepStageFrame(delta) {
    const st = state.stage; if (!st) return;
    const total = stageTotalFrames(st);
    if (total <= 1) return;
    st.frameIndex = (st.frameIndex + delta + total) % total;
    updateFrameUI(st);
    showStageFrame(st);
  }

  init();
})();
