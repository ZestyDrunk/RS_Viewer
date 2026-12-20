/* RS_Viewer shared: file / folder collection (input, drag & drop, handoff buffers) */
window.RS = window.RS || {};
RS.Files = (() => {
  "use strict";

  function norm(path) { return String(path || "").replace(/\\/g, "/").replace(/^\/+/, ""); }

  // [{file, name, path, rel, size, ext}]
  // opts.exts: 許可する拡張子 (小文字の配列/Set)。エントリを作る前に絞り込む (大量フォルダー対策)
  // opts.stripRootComponent: ディレクトリ選択時、先頭の選択フォルダ名だけを取り除く (全件 split を回避)
  // opts.lazySize: size を null のままにする (大量フォルダーでは File.size の初回取得が 1 件 ~0.2ms かかるため、
  //   利用側が必要になった時点で e.file.size を読む。呼び出し側は size==null を許容すること)
  function fromFileList(list, opts) {
    const o = opts || {};
    const allow = o.exts ? (o.exts instanceof Set ? o.exts : new Set(Array.from(o.exts, x => String(x).toLowerCase()))) : null;
    const out = [];
    for (const f of (list || [])) {
      const name = f.name;
      const ext = extOf(name);
      if (allow && !allow.has(ext)) continue;
      const path = norm(f.webkitRelativePath || name);
      out.push({ file: f, name, path, rel: path, size: o.lazySize ? null : f.size, ext });
    }
    if (o.stripRootComponent) {
      for (const e of out) { const i = e.path.indexOf("/"); if (i >= 0) e.rel = e.path.slice(i + 1); }
      return out;
    }
    return stripCommonRoot(out, !!o.keepRoot);
  }

  function extOf(name) {
    const m = /\.([^.\\/]+)$/.exec(String(name || ""));
    return m ? m[1].toLowerCase() : "";
  }

  // Remove a shared leading directory (e.g. "Data/") from rel paths for display.
  function stripCommonRoot(entries, keep) {
    if (keep || entries.length < 1) return entries;
    const split = entries.map(e => e.path.split("/"));
    if (entries.length === 1) {
      // Single file through a directory input: drop the folder name.
      if (split[0].length > 1) entries[0].rel = entries[0].path;
      return entries;
    }
    let common = split[0].slice(0, -1);
    for (let i = 1; i < split.length; i++) {
      const dirs = split[i].slice(0, -1);
      let k = 0;
      while (k < common.length && k < dirs.length && common[k] === dirs[k]) k++;
      common = common.slice(0, k);
      if (!common.length) break;
    }
    const prefix = common.length ? common.join("/") + "/" : "";
    if (!prefix) return entries;
    for (const e of entries) e.rel = e.path.startsWith(prefix) ? e.path.slice(prefix.length) : e.path;
    return entries;
  }

  function entryFile(entry) {
    return new Promise((resolve, reject) => entry.file(resolve, reject));
  }

  async function readAllEntries(reader) {
    const out = [];
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch || !batch.length) break;
      out.push(...batch);
    }
    return out;
  }

  async function walkEntry(entry, out) {
    if (entry.isFile) { out.push(entry); return; }
    if (entry.isDirectory) {
      let kids = [];
      try { kids = await readAllEntries(entry.createReader()); } catch (e) { kids = []; }
      for (const k of kids) await walkEntry(k, out);
    }
  }

  // Collect dropped files and directories. webkitGetAsEntry must be called synchronously.
  async function collectFromDrop(dt, opts) {
    const items = dt && dt.items ? Array.from(dt.items) : [];
    const roots = [];
    for (const it of items) {
      if (it.kind !== "file") continue;
      const en = it.webkitGetAsEntry ? it.webkitGetAsEntry() : null;
      if (en) roots.push(en);
    }
    if (!roots.length) return fromFileList(dt && dt.files, opts);
    const flat = [];
    for (const r of roots) await walkEntry(r, flat);
    const out = [];
    for (const en of flat) {
      try {
        const f = await entryFile(en);
        const path = norm(en.fullPath || ("/" + f.name));
        out.push({ file: f, name: f.name, path, rel: path, size: f.size, ext: extOf(f.name) });
      } catch (e) { /* unreadable entry */ }
    }
    if (!out.length) return fromFileList(dt && dt.files, opts);
    return stripCommonRoot(out, false);
  }

  // Wrap a File/Blob as a random-access source for lazy loading.
  function makeRef(blob, size) {
    const sz = size == null ? blob.size : size;
    return {
      size: sz,
      blob,
      async read(start, end) { return await blob.slice(start, end).arrayBuffer(); },
      async readFull() { return await blob.arrayBuffer(); }
    };
  }

  function entryToRef(e) { return makeRef(e.file, e.size); }

  // File System Access API のハンドル (showDirectoryPicker) から File を遅延取得する。
  // 取得済み (従来の input / ドロップ) ならそのまま返す。SAD の lazySize 用。
  async function ensureFile(entry) {
    if (entry.file) return entry.file;
    if (entry.handle && typeof entry.handle.getFile === "function") {
      const f = await entry.handle.getFile();
      entry.file = f;
      return f;
    }
    return null;
  }

  // Create a File from a transferred ArrayBuffer (handoff).
  function fileFromBuffer(name, buffer) {
    try { return new File([buffer], RS.Bin.baseName(name)); }
    catch (e) { const b = new Blob([buffer]); b.name = RS.Bin.baseName(name); return b; }
  }

  function refFromEntry(e) { return { id: e.id, name: e.name, rel: e.rel, path: e.path, size: e.size, ref: entryToRef(e) }; }

  return { fromFileList, collectFromDrop, stripCommonRoot, makeRef, entryToRef, ensureFile, refFromEntry, fileFromBuffer, extOf, norm };
})();
