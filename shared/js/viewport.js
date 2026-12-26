/*
  RS_Viewer shared: zoom / pan canvas viewport (buttons primary; wheel & drag are mouse conveniences)
    content: { source|canvas, width, height }
    - fit(): 全体表示 (fitMax で拡大上限)
    - zoomStep(+1 / -1), zoomAt(zoom, clientX, clientY), setBackground(bg), setContent(content)
    - 背景: "checker" | "white" | "light" | "dark"
*/
window.RS = window.RS || {};
RS.Viewport = class Viewport {
  constructor(canvas, opts) {
    const o = opts || {};
    this.canvas = canvas;
    this.wrap = o.wrap || canvas.parentElement;
    this.ctx = canvas.getContext("2d");
    this.fitMax = o.fitMax || 4;
    this.fitMin = o.fitMin == null ? 0.02 : o.fitMin;
    this.fitPad = o.fitPad == null ? 0.94 : o.fitPad;
    this.bg = o.bg || "checker";
    this.smooth = !!o.smooth;
    this.onChange = o.onChange || null;
    this.content = null;
    this.zoom = 1; this.panX = 0; this.panY = 0;
    this.userAdjusted = false;
    this.dpr = 1; this.vw = 1; this.vh = 1;
    this._checkerCanvas = null;
    this._ac = new AbortController();
    const sig = this._ac.signal;
    const cv = this.canvas;
    cv.addEventListener("wheel", e => {
      if (!this.content) return;
      e.preventDefault();
      this.zoomAt(this.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX, e.clientY);
    }, { passive: false, signal: sig });
    cv.addEventListener("pointerdown", e => {
      if (e.button !== 0 || !this.content) return;
      this._drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
      try { cv.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      cv.classList.add("is-dragging");
    }, { signal: sig });
    cv.addEventListener("pointermove", e => {
      if (!this._drag || e.pointerId !== this._drag.id) return;
      this.panX += e.clientX - this._drag.x;
      this.panY += e.clientY - this._drag.y;
      this._drag.x = e.clientX; this._drag.y = e.clientY;
      this.userAdjusted = true;
      this.draw();
    }, { signal: sig });
    const endDrag = e => {
      if (!this._drag || (e && e.pointerId !== this._drag.id)) return;
      this._drag = null;
      cv.classList.remove("is-dragging");
      try { if (e) cv.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    };
    cv.addEventListener("pointerup", endDrag, { signal: sig });
    cv.addEventListener("pointercancel", endDrag, { signal: sig });
    cv.addEventListener("dblclick", () => { if (this.content) this.fit(); }, { signal: sig });
    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(this.wrap);
    this.resize();
  }

  _checkerPattern() {
    if (!this._checkerCanvas) {
      const c = document.createElement("canvas"); c.width = 24; c.height = 24;
      const g = c.getContext("2d");
      g.fillStyle = "#f4f0e8"; g.fillRect(0, 0, 24, 24);
      g.fillStyle = "#e6e0d3"; g.fillRect(0, 0, 12, 12); g.fillRect(12, 12, 12, 12);
      this._checkerCanvas = c;
    }
    return this.ctx.createPattern(this._checkerCanvas, "repeat");
  }

  setBackground(bg) { this.bg = bg; this.draw(); }

  fitZoom() {
    const c = this.content;
    if (!c || this.vw <= 1 || this.vh <= 1) return this.zoom;
    const z = Math.min((this.vw * this.fitPad) / c.width, (this.vh * this.fitPad) / c.height);
    return RS.DOM.clamp(z, this.fitMin, this.fitMax);
  }

  zoomRatio() {
    if (!this.content) return 1;
    const fz = this.fitZoom();
    return fz > 0 ? this.zoom / fz : 1;
  }

  zoomTo(z) {
    if (!this.content) return;
    this.zoom = RS.DOM.clamp(z, this.fitMin, 32);
    this.panX = 0; this.panY = 0; this.userAdjusted = true;
    this.draw(); this._notify();
  }

  setContent(content, opts) {
    this.content = content || null;
    this.panX = 0; this.panY = 0; this.userAdjusted = false;
    if (!this.content) { this.draw(); this._notify(); return; }
    this.zoom = this.fitZoom();
    const ratio = opts && Number(opts.zoomRatio) > 0 ? Number(opts.zoomRatio) : 1;
    if (ratio !== 1) {
      this.zoom = RS.DOM.clamp(this.zoom * ratio, this.fitMin, 32);
      this.userAdjusted = true;
    }
    this.draw(); this._notify();
  }

  // Swap the displayed image while keeping the user's zoom / pan when possible.
  replaceContent(content) {
    const prev = this.content;
    this.content = content || null;
    if (!prev || !this.content) { this.setContent(content); return; }
    if (!this.userAdjusted) this.fit();
    else { this.draw(); this._notify(); }
  }

  resize() {
    const rect = this.wrap.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.max(1, Math.round(rect.width * dpr)), ch = Math.max(1, Math.round(rect.height * dpr));
    if (this.canvas.width !== cw || this.canvas.height !== ch) { this.canvas.width = cw; this.canvas.height = ch; }
    this.dpr = dpr; this.vw = rect.width; this.vh = rect.height;
    if (this.content && !this.userAdjusted && this.vw > 1 && this.vh > 1) this.fit();
    else this.draw();
  }

  fit() {
    this.panX = 0; this.panY = 0; this.userAdjusted = false;
    if (this.content) this.zoom = this.fitZoom();
    this.draw(); this._notify();
  }

  zoomAt(z, clientX, clientY) {
    if (!this.content) return;
    const nz = RS.DOM.clamp(z, 0.02, 32);
    const rect = this.canvas.getBoundingClientRect();
    const mx = clientX - rect.left, my = clientY - rect.top;
    const cx = rect.width / 2 + this.panX, cy = rect.height / 2 + this.panY;
    const nx = (mx - cx) / this.zoom, ny = (my - cy) / this.zoom;
    this.zoom = nz;
    this.panX = mx - rect.width / 2 - nx * nz;
    this.panY = my - rect.height / 2 - ny * nz;
    this.userAdjusted = true;
    this.draw(); this._notify();
  }

  zoomStep(dir) {
    if (!this.content) return;
    const rect = this.canvas.getBoundingClientRect();
    this.zoomAt(this.zoom * (dir > 0 ? 1.25 : 0.8), rect.left + rect.width / 2, rect.top + rect.height / 2);
  }

  _notify() { if (this.onChange) this.onChange(this.zoom); }

  draw() {
    const ctx = this.ctx;
    if (!ctx) return;
    const dpr = this.dpr || 1, vw = this.vw, vh = this.vh;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (vw < 1 || vh < 1) return;
    if (this.bg === "checker") {
      ctx.fillStyle = this._checkerPattern();
      ctx.fillRect(0, 0, vw, vh);
    } else {
      ctx.fillStyle = this.bg === "white" ? "#ffffff" : this.bg === "dark" ? "#1f232a" : "#dedad1";
      ctx.fillRect(0, 0, vw, vh);
    }
    const c = this.content;
    if (!c) return;
    const dw = c.width * this.zoom, dh = c.height * this.zoom;
    const dx = vw / 2 + this.panX - dw / 2, dy = vh / 2 + this.panY - dh / 2;
    ctx.imageSmoothingEnabled = this.smooth || this.zoom < 1;
    try { ctx.drawImage(c.source || c.canvas, dx, dy, dw, dh); } catch (e) { /* ignore */ }
  }

  destroy() {
    try { this._ac.abort(); } catch (e) { /* ignore */ }
    try { this._ro.disconnect(); } catch (e) { /* ignore */ }
    this.content = null;
  }
};
