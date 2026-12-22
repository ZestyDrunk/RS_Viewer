/*
  RS_Viewer shared: ページ離脱ガード
    読み込み済みデータがある状態で、ブラウザの「戻る」やヘッダー内のページ移動リンクから
    ページを離れようとしたときに確認モーダルを表示し、誤操作で読み込み状態が失われるのを防ぐ。
    - ブラウザの「戻る」: 一覧の上にガード用の履歴エントリを置き、一覧より前へ戻る操作を止める。
      詳細ステージ / モーダルの「戻る」は各ページの既存処理に任せ、一覧へ戻った後の「もう一回戻る」だけを止める。
    - ページ移動リンク: ロゴ・ポータル・他ビューアなど、ページを離れる <a href> をクリックしたときに止める。
    - F5・タブを閉じる等のブラウザ操作は対象外。
    各ビューアは init で RS.LeaveGuard.init({ isActive }) を呼び、
    読み込み状態が変わったタイミングで RS.LeaveGuard.sync() を呼ぶ。
*/
window.RS = window.RS || {};
RS.LeaveGuard = (() => {
  "use strict";
  const TOKEN = "lg" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  let cfg = null;
  let armed = false;          // ガード用の履歴エントリを積んでいる
  let disarmPop = false;      // 無効化のため history.back() を実行した直後
  let pendingDisarm = false;  // 詳細ステージ / モーダル上で無効化されたため、ベースへ戻ったらエントリを外す
  let guardModal = null;
  let leaveAction = null;     // { type: "link", href } | { type: "back", fallback }
  let leaving = false;
  let unloading = false;

  function isActive() {
    try { return !!(cfg && typeof cfg.isActive === "function" && cfg.isActive()); }
    catch (e) { return false; }
  }
  function stateNow() { try { return history.state; } catch (e) { return null; } }
  function isSentinel(s) { return !!(s && s.__rsLeaveGuard === TOKEN); }
  function isSubState(s) {
    if (!s || typeof s !== "object") return false;
    if (s.rsModal != null) return true;
    if (typeof s.rsView === "string" && /Stage$/.test(s.rsView)) return true;
    return false;
  }
  function portalHref() {
    if (cfg && cfg.portalHref) return cfg.portalHref;
    try { return new URL("../index.html", location.href).href; } catch (e) { return "../index.html"; }
  }

  // ガード用の履歴エントリを現在位置の上に積む
  function pushSentinel() {
    try { history.pushState({ __rsLeaveGuard: TOKEN }, ""); armed = true; return true; }
    catch (e) { return false; }
  }

  // 有効化: ベース状態 (一覧 / ドロップ画面) にいるときだけ積む。
  // 詳細ステージ / モーダル表示中に有効化された場合は、ベースへ戻った popstate で積む。
  function armIfPossible() {
    if (armed) return;
    const s = stateNow();
    if (isSentinel(s)) { armed = true; return; }
    if (isSubState(s)) return;
    pushSentinel();
  }

  function closeModal() {
    const m = guardModal;
    guardModal = null;
    leaveAction = null;
    if (m) { try { m.close({ fromHistory: true }); } catch (e) { /* ignore */ } }
  }

  function openLeaveModal(action) {
    if (guardModal) { leaveAction = action; return; }
    leaveAction = action;
    const el = RS.DOM.el;
    const ctrl = RS.UI.openModal({
      title: "ページを離れますか？",
      subtitle: "読み込んだ内容は保持されません",
      size: "md",
      pushHistory: false,
      onClose: () => { if (guardModal === ctrl) { guardModal = null; leaveAction = null; } }
    });
    guardModal = ctrl;
    ctrl.body.appendChild(el("div", {
      class: "rs-info-note is-warn",
      text: "ページを離れると、読み込んだ内容は破棄され、戻った後は再度読み込みが必要になります。"
    }));
    const stayBtn = el("button", { class: "rs-btn is-primary", type: "button", text: "このまま留まる" });
    const leaveBtn = el("button", { class: "rs-btn", type: "button", text: "ページを離れる" });
    stayBtn.addEventListener("click", () => closeModal());
    leaveBtn.addEventListener("click", confirmLeave);
    ctrl.footer.appendChild(el("span", { class: "rs-modal-actions" }, stayBtn, leaveBtn));
  }

  function confirmLeave() {
    if (!leaveAction || leaving) return;
    const act = leaveAction;
    leaving = true;
    closeModal();
    if (act.type === "link") {
      try { location.href = act.href; } catch (e) { leaving = false; }
      return;
    }
    // ブラウザの「戻る」: ガードエントリ + 一覧ベースエントリの 2 つを戻る。
    // 直前の履歴が無い場合 (ビューアを直接開いた等) はポータルへ移動する。
    try { history.go(-2); } catch (e) { /* ignore */ }
    setTimeout(() => {
      if (unloading || !leaving) return;
      try { location.replace(act.fallback || portalHref()); } catch (e) { /* ignore */ }
    }, 450);
  }

  function onDocumentClick(ev) {
    if (!cfg || leaving) return;
    if (ev.defaultPrevented) return;
    if (ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
    const t = ev.target && ev.target.nodeType === 1 ? ev.target : (ev.target && ev.target.parentElement);
    const a = t && t.closest ? t.closest("a[href]") : null;
    if (!a) return;
    if (a.hasAttribute("download")) return;
    const target = String(a.getAttribute("target") || "").toLowerCase();
    if (target && target !== "_self") return;
    const rawHref = a.getAttribute("href") || "";
    if (!rawHref || /^\s*(#|javascript:|mailto:|tel:|data:)/i.test(rawHref)) return;
    let url;
    try { url = new URL(a.href, location.href); } catch (e) { return; }
    if (!/^(https?|file):$/i.test(url.protocol)) return;
    const curNoHash = location.href.split("#")[0];
    if (url.href.split("#")[0] === curNoHash && url.hash) return; // 同一ページ内アンカー
    if (!isActive()) return;
    ev.preventDefault();
    ev.stopPropagation();
    openLeaveModal({ type: "link", href: url.href });
  }

  function onPopState(ev) {
    if (!cfg || leaving) return;
    const s = ev.state;
    if (disarmPop) {
      disarmPop = false;
      if (!isActive()) return;
      if (isSentinel(s)) { armed = true; return; }
      if (!isSubState(s)) pushSentinel();
      return;
    }
    if (pendingDisarm) {
      pendingDisarm = false;
      if (isSentinel(s)) {
        armed = false;
        disarmPop = true;
        try { history.back(); } catch (e) { disarmPop = false; }
        return;
      }
    }
    if (isSentinel(s)) {
      // 無効化後に「進む」で残ったガードエントリへ来た場合は素通りさせる
      if (!isActive() && !armed) { try { history.back(); } catch (e) { /* ignore */ } }
      return;
    }
    if (isSubState(s)) return;
    // ベース状態 (一覧 / ドロップ画面)
    if (isActive()) {
      if (!armed) {
        // 詳細ステージ表示中に有効化された等: 一覧へ戻ったここでガードを積む
        pushSentinel();
        return;
      }
      // ガードエントリより前へ戻ろうとした → 積み直して確認モーダル
      if (pushSentinel() && !guardModal) openLeaveModal({ type: "back", fallback: portalHref() });
    }
  }

  function sync() {
    if (!cfg) return;
    const active = isActive();
    const s = stateNow();
    if (active) {
      if (!armed) armIfPossible();
      return;
    }
    // 無効化: ガード用エントリを履歴から外す
    if (guardModal) closeModal();
    if (armed) {
      if (isSentinel(s)) {
        armed = false;
        disarmPop = true;
        try { history.back(); } catch (e) { disarmPop = false; }
      } else if (isSubState(s)) {
        armed = false;
        pendingDisarm = true;
      } else {
        armed = false;
      }
    }
  }

  function init(options) {
    cfg = options || {};
    armed = false; disarmPop = false; pendingDisarm = false; leaving = false; unloading = false;
    document.addEventListener("click", onDocumentClick, true);
    window.addEventListener("popstate", onPopState);
    window.addEventListener("pagehide", () => { unloading = true; });
    sync();
  }

  return { init, sync, isArmed: () => armed, closeModal };
})();
