/* RS_Viewer shared: DOM helpers (no dependencies) */
window.RS = window.RS || {};
RS.DOM = (() => {
  "use strict";

  function $(id, root) { return (root || document).getElementById(id); }

  function append(node, kid) {
    if (kid == null || kid === false) return;
    if (Array.isArray(kid)) { for (const k of kid) append(node, k); return; }
    node.appendChild(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }

  // el("button", { class: "btn", text: "OK", on: { click: fn } }, child1, child2...)
  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    if (props) {
      for (const k of Object.keys(props)) {
        const v = props[k];
        if (v == null || v === false) continue;
        if (k === "class") n.className = v;
        else if (k === "text") n.textContent = v;
        else if (k === "dataset") Object.assign(n.dataset, v);
        else if (k === "style" && typeof v === "object") Object.assign(n.style, v);
        else if (k === "on") { for (const ev of Object.keys(v)) n.addEventListener(ev, v[ev]); }
        else if (k === "attrs") { for (const a of Object.keys(v)) { if (v[a] != null && v[a] !== false) n.setAttribute(a, v[a]); } }
        else if (k in n) { try { n[k] = v; } catch (e) { n.setAttribute(k, v); } }
        else n.setAttribute(k, v);
      }
    }
    for (const kid of kids) append(n, kid);
    return n;
  }

  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); return node; }

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB";
    if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(n < 10485760 ? 2 : 1) + " MB";
    return (n / 1073741824).toFixed(2) + " GB";
  }

  function fmtInt(n) { return (Number(n) || 0).toLocaleString("ja-JP"); }

  function pad(n, width) {
    let s = String(n);
    while (s.length < width) s = "0" + s;
    return s;
  }

  function debounce(fn, ms) {
    let t = null;
    return function (...args) {
      if (t) clearTimeout(t);
      t = setTimeout(() => { t = null; fn.apply(this, args); }, ms);
    };
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function tick() { return new Promise(resolve => setTimeout(resolve, 0)); }

  return { $, el, clear, fmtBytes, fmtInt, pad, debounce, clamp, tick, append };
})();
