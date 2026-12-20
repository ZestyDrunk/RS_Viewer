/* RS_Viewer shared: portal -> viewer handoff via IndexedDB */
window.RS = window.RS || {};
RS.Handoff = (() => {
  "use strict";
  const DB_NAME = "rs-viewer-handoff";
  const STORE = "handoff";
  const MAX_AGE_MS = 1000 * 60 * 60 * 2; // 2h

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) { reject(new Error("このブラウザでは IndexedDB を利用できません")); return; }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "token" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("IndexedDB を開けません"));
    });
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("IndexedDB エラー"));
      tx.onabort = () => reject(tx.error || new Error("IndexedDB 中断"));
    });
  }

  function newToken() { return "h" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

  // files: [{name, path, buffer(ArrayBuffer)}]
  async function put(files, target) {
    const db = await openDb();
    const token = newToken();
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put({ token, target, createdAt: Date.now(), files });
    await txDone(tx);
    db.close();
    return token;
  }

  async function take(token) {
    if (!token) return null;
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    const value = await new Promise((resolve, reject) => {
      const req = store.get(token);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    if (value) {
      try { store.delete(token); } catch (e) { /* ignore */ }
    }
    await txDone(tx).catch(() => {});
    db.close();
    return value;
  }

  async function purgeOld() {
    try {
      const db = await openDb();
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const req = store.openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return;
        if (Date.now() - (cur.value.createdAt || 0) > MAX_AGE_MS) cur.delete();
        cur.continue();
      };
      await txDone(tx).catch(() => {});
      db.close();
    } catch (e) { /* ignore */ }
  }

  // Target pages read ?handoff=<token> on startup.
  async function takeFromLocation() {
    const m = /[?&]handoff=([^&#]+)/.exec(location.search);
    if (!m) return null;
    const token = decodeURIComponent(m[1]);
    let value = null;
    try { value = await take(token); } catch (e) { return null; }
    try {
      const url = location.pathname + location.hash;
      // 各ビューアが init で設定した履歴状態 (例: { rsView: "sadCatalog" }) を消さない
      history.replaceState(history.state, "", url);
    } catch (e) { /* ignore */ }
    return value;
  }

  return { put, take, purgeOld, takeFromLocation };
})();
