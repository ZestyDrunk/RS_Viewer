/*
  RS_Viewer shared: lazy thumbnail queue.
  IntersectionObserver で画面内に入ったカードだけを順番に描画する。
  1 ジョブごとに処理を譲るので、数千枚の一覧でもスクロールやクリックが固まりにくい。
*/
window.RS = window.RS || {};
RS.Thumbs = class Thumbs {
  constructor(opts) {
    const o = opts || {};
    this.root = o.root || null;
    this.jobs = new Map(); // element -> job
    this.queue = [];
    this.running = false;
    this.io = new IntersectionObserver(entries => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        const job = this.jobs.get(en.target);
        this.io.unobserve(en.target);
        if (!job || job.started) continue;
        job.started = true;
        if (!job.cancelled) { this.queue.push(job); this._kick(); }
      }
    }, { root: this.root, rootMargin: o.rootMargin || "220px" });
  }

  // runFn: async () => { ...draw canvas... }  (job is cancelled if reset() is called before it runs)
  observe(el, runFn) {
    const job = { el, run: runFn, started: false, cancelled: false };
    this.jobs.set(el, job);
    this.io.observe(el);
    return job;
  }

  unobserve(el) {
    this.io.unobserve(el);
    this.jobs.delete(el);
  }

  _kick() { if (this.running) return; this._run(); }

  async _run() {
    this.running = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        if (job.cancelled) continue;
        if (job.el && job.el.isConnected === false) continue;
        try { await job.run(); }
        catch (e) { console.warn("thumb job failed:", e); }
        await new Promise(r => setTimeout(r, 0));
      }
    } finally {
      this.running = false;
      if (this.queue.length) this._kick();
    }
  }

  // Cancel everything and stop observing (call when rebuilding a grid / filmstrip).
  reset() {
    for (const job of this.jobs.values()) job.cancelled = true;
    for (const job of this.queue) job.cancelled = true;
    this.queue.length = 0;
    this.jobs.clear();
    this.io.disconnect();
  }
};
