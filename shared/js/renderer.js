/*
  RS_Viewer shared: frame renderer for SAD / SD / SMI models
    model: { info.bpp (8|16), palette[], colorOffsets/colorBase, blendOffsets/blendBase,
             shadowOffsets/shadowBase, layerOffsets/layerBase, imageMode: "rle"|"raw",
             view/u8 (hydrated pixel buffer) }
  各レイヤーを ImageData から Canvas 化して LRU キャッシュし、レイヤー合成結果を返す。
*/
window.RS = window.RS || {};
RS.Renderer = (() => {
  "use strict";

  class LRU {
    constructor(limit) { this.limit = limit; this.map = new Map(); }
    get(k) {
      if (!this.map.has(k)) return undefined;
      const v = this.map.get(k); this.map.delete(k); this.map.set(k, v); return v;
    }
    set(k, v) {
      if (this.map.has(k)) this.map.delete(k);
      this.map.set(k, v);
      while (this.map.size > this.limit) this.map.delete(this.map.keys().next().value);
    }
    clear() { this.map.clear(); }
  }

  function makeAnim(index) {
    return {
      index,
      frameCount: 0, anmType: 0, directCount: 0, putMethod: 0, fps: 0, pps: 0,
      hasReleasePos: 0, hasRefitPos: 0, linkAnm: 0xFFFF,
      transparency: 0, autoFadeOut: 0, rawTransparency: 0, rawAutoFadeOut: 0,
      isEvent: [], sprite: [], backFrame: [],
      releasePos: [], releasePosOffsets: [], refitPos: [],
      putMethodOffset: null, linkOffset: null,
      transparencyOffset: null, autoFadeOutOffset: null,
      sourceName: ""
    };
  }

  const ZERO_H = Object.freeze({ width: 0, height: 0, anchorX: 0, anchorY: 0, start: 0, end: 0 });

  class FrameRenderer {
    constructor(model) {
      this.model = model;
      this.layers = new LRU(64);
      this.composed = new LRU(12);
      this._pal = null;
      this.paletteOverride = null;
      this._maskCache = new Map(); // スプライトが白マスクかどうかの判定キャッシュ (パレット切替でクリア)
    }

    // 外部 .plt パレット (256 色の RGB555 配列) を適用する。null で SAD 埋め込みパレットに戻す。
    setPalette(palette) {
      const next = (palette && palette.length) ? palette : null;
      if (next === this.paletteOverride) return;
      this.paletteOverride = next;
      this._pal = null;
      this.layers.clear();
      this.composed.clear();
      this._maskCache.clear();
    }

    _is16() { const b = this.model.info.bpp; return b === 16 || b === 0x10; }
    _unit() { return this._is16() ? 2 : 1; }
    _bpp() { return this._is16() ? 16 : 8; }
    _pal32() {
      if (!this._pal) this._pal = RS.Pixels.palette32(this.paletteOverride || this.model.palette);
      return this._pal;
    }
    _ready() {
      const m = this.model;
      if (!m.view || !m.u8) throw new Error("ファイルデータが読み込まれていません");
      return m;
    }
    _empty(h) { return { h: h || ZERO_H, canvas: null }; }

    // Frame header at base + offs[idx]*unit. Returns null when out of table range.
    header(base, offs, idx, unit, isMask) {
      if (!offs || !offs.length || idx < 0 || idx + 1 >= offs.length) return null;
      const m = this.model;
      const v = m.view;
      const st = base + offs[idx] * unit, en = base + offs[idx + 1] * unit;
      if (st === en) return { width: 0, height: 0, anchorX: 0, anchorY: 0, start: st, end: en };
      if (en - st < 0) return null;
      // 4-byte empty frame (shadow/outline: w,h only; new-layout mask can be "02 00 02 00").
      if (en - st === 4) return { width: 0, height: 0, anchorX: 0, anchorY: 0, start: st + 4, end: en };
      if (st + 2 > v.byteLength) return null;
      const w = v.getUint16(st, true), h = v.getUint16(st + 2, true);
      if (isMask && (w === 0 || h === 0)) return { width: 0, height: 0, anchorX: 0, anchorY: 0, start: st + 4, end: en };
      if (st + 8 > v.byteLength) return null;
      return {
        width: w, height: h,
        anchorX: v.getInt16(st + 4, true), anchorY: v.getInt16(st + 6, true),
        start: st + 8, end: en
      };
    }

    // ---- layers ---------------------------------------------------------
    color(idx) {
      const key = "c:" + idx;
      const hit = this.layers.get(key); if (hit !== undefined) return hit;
      let out;
      if (this.model.imageMode === "raw") out = this._rawColor(idx);
      else out = this._rleColor(idx);
      this.layers.set(key, out);
      return out;
    }

    _rleColor(idx) {
      const m = this._ready();
      const h = this.header(m.colorBase, m.colorOffsets, idx, this._unit(), false);
      if (!h) return this._empty();
      if (!h.width || !h.height) return this._empty(h);
      const img = RS.Base540.decodeRle(m.view, m.u8, h.start, h.width, h.height, this._bpp(), this._pal32());
      return { h, canvas: RS.Pixels.canvasFromImage(img) };
    }

    _rawColor(idx) {
      const m = this._ready();
      if (!m.colorOffsets || idx < 0 || idx + 1 >= m.colorOffsets.length) return this._empty();
      const unit = this._unit();
      const st = m.colorBase + m.colorOffsets[idx] * unit;
      const v = m.view;
      if (st + 4 > v.byteLength) return this._empty();
      const w = v.getUint16(st, true), hh = v.getUint16(st + 2, true);
      const ax = Math.floor(w / 2), ay = Math.floor(hh / 2);
      if (!w || !hh) return this._empty({ width: w, height: hh, anchorX: ax, anchorY: ay, start: st + 4, end: st + 4 });
      const img = RS.Base540.decodeRaw(v, m.u8, st + 4, w, hh, this._bpp(), this._pal32());
      return {
        h: { width: w, height: hh, anchorX: ax, anchorY: ay, start: st + 4, end: st + 4 + w * hh * unit },
        canvas: RS.Pixels.canvasFromImage(img)
      };
    }

    blend(idx, raw) {
      const m = this.model;
      if (!m.blendOffsets || !m.blendOffsets.length) return null;
      const key = "b:" + idx + ":" + (raw ? 1 : 0);
      const hit = this.layers.get(key); if (hit !== undefined) return hit;
      let out;
      const mm = this._ready();
      const h = this.header(mm.blendBase, mm.blendOffsets, idx, this._unit(), false);
      if (!h) out = this._empty();
      else if (!h.width || !h.height) out = this._empty(h);
      else {
        const img = RS.Base540.decodeBlend(mm.view, mm.u8, h.start, h.width, h.height, this._bpp(), this._pal32(), !!raw);
        out = { h, canvas: RS.Pixels.canvasFromImage(img) };
      }
      this.layers.set(key, out);
      return out;
    }

    mask(idx, base, offs, packed, keyp) {
      if (!offs || !offs.length) return null;
      const key = keyp + ":" + idx;
      const hit = this.layers.get(key); if (hit !== undefined) return hit;
      const m = this._ready();
      const h = this.header(base, offs, idx, 1, true);
      let out;
      if (!h) out = this._empty();
      else if (!h.width || !h.height) out = this._empty(h);
      else {
        const img = RS.Base540.decodeMask(m.u8, h.start, h.width, h.height, packed);
        out = { h, canvas: RS.Pixels.canvasFromImage(img) };
      }
      this.layers.set(key, out);
      return out;
    }

    shadow(idx) {
      const m = this.model;
      if (!m.shadowOffsets || !m.shadowOffsets.length) return null;
      return this.mask(idx, m.shadowBase, m.shadowOffsets, RS.Pixels.rgba32(0, 0, 0, 120), "s");
    }
    layer(idx) {
      const m = this.model;
      if (!m.layerOffsets || !m.layerOffsets.length) return null;
      return this.mask(idx, m.layerBase, m.layerOffsets, RS.Pixels.rgba32(255, 255, 255, 220), "l");
    }

    // ---- compose ----------------------------------------------------------
    // opt: {color, blend, rawBlend, shadow, layer} (all default true except rawBlend)
    compose(idx, opt) {
      const o = opt || {};
      const flags = (o.color !== false ? 1 : 0) | (o.blend !== false ? 2 : 0) | (o.rawBlend ? 4 : 0) |
                    (o.shadow !== false ? 8 : 0) | (o.layer !== false ? 16 : 0);
      const key = idx + ":" + flags;
      const hit = this.composed.get(key);
      if (hit) return hit;

      const shadow = (flags & 8) ? this.shadow(idx) : null;
      const color = (flags & 1) ? this.color(idx) : null;
      const blend = (flags & 2) ? this.blend(idx, !!(flags & 4)) : null;
      const layer = (flags & 16) ? this.layer(idx) : null;
      const list = [shadow, color, blend, layer];
      let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity, any = false;
      for (const f of list) {
        if (!f || !f.canvas) continue;
        const h = f.h;
        if (!h || !h.width || !h.height) continue;
        any = true;
        l = Math.min(l, -h.anchorX); t = Math.min(t, -h.anchorY);
        r = Math.max(r, h.width - h.anchorX); b = Math.max(b, h.height - h.anchorY);
      }
      if (!any) { l = 0; t = 0; r = 1; b = 1; }
      const w = Math.max(1, Math.round(r - l)), hh = Math.max(1, Math.round(b - t));
      const canvas = RS.Pixels.createCanvas(w, hh);
      const g = canvas.getContext("2d");
      g.imageSmoothingEnabled = false;
      for (const f of list) {
        if (!f || !f.canvas) continue;
        g.drawImage(f.canvas, Math.round(-f.h.anchorX - l), Math.round(-f.h.anchorY - t));
      }
      const out = {
        canvas, width: w, height: hh, anchorX: -l, anchorY: -t,
        color, blend, shadow, layer, empty: !any
      };
      this.composed.set(key, out);
      return out;
    }
  }

  return { LRU, makeAnim, FrameRenderer };
})();
