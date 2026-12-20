/*
  RS_Viewer shared: lazy pixel-buffer store with LRU eviction.
  8GB 規模のフォルダーでも全画素をメモリに載せないため、モデルはメタデータのみ保持し、
  描画直前に File から再読込して hydrate する。合計バイト数が上限を超えたら古い順に解放。
*/
window.RS = window.RS || {};
RS.BufferStore = class BufferStore {
  constructor(budgetBytes) {
    this.budget = budgetBytes || (384 * 1024 * 1024);
    this.map = new Map(); // key -> {bytes}
    this.bytes = 0;
  }

  _touch(key) {
    const v = this.map.get(key);
    if (!v) return;
    this.map.delete(key); this.map.set(key, v);
  }

  _dropKey(key) {
    const v = this.map.get(key);
    if (!v) return;
    if (v.model.buffer) {
      this.bytes -= v.bytes;
      v.model.buffer = null; v.model.u8 = null; v.model.view = null;
    }
    this.map.delete(key);
  }

  release(model) {
    const key = model.id;
    if (this.map.has(key)) this._dropKey(key);
  }

  releaseAll() {
    for (const key of Array.from(this.map.keys())) this._dropKey(key);
    this.bytes = 0;
  }

  async ensure(model) {
    if (model.buffer) { this._touch(model.id); return model; }
    if (model._loadPromise) return model._loadPromise;
    if (!model.ref) throw new Error("ファイル参照がありません");
    model._loadPromise = (async () => {
      const raw = await model.ref.readFull();
      const out = model.hydrate ? model.hydrate(raw) : new Uint8Array(raw);
      model.buffer = out;
      model.u8 = out;
      model.view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const bytes = out.byteLength;
      if (!this.map.has(model.id)) this.map.set(model.id, { model, bytes });
      this.bytes += bytes;
      // 使用中モデルを残して古い順に解放
      const keys = Array.from(this.map.keys());
      for (const k of keys) {
        if (this.bytes <= this.budget) break;
        if (k === model.id) continue;
        const entry = this.map.get(k);
        if (entry && entry.model._pinned) continue;
        this._dropKey(k);
      }
    })();
    try {
      await model._loadPromise;
      return model;
    } finally {
      model._loadPromise = null;
    }
  }
};
