/*
  RS_Viewer shared: SAD animation scene composition
    - LINK (ゲームと同じ 1 段 + 安全策) された ANM の合成 (PutMethod 0..11 / 実行時透過度 / AutoFadeOut)
    - 追加SAD (武器・武器効果・盾・盾効果・攻撃効果・追加効果) の重ね合わせ (閲覧用)
    - 標準 ANM 番号の参考ラベル
  シーン座標は「anchor (基準点) = (0,0)、y 下方向」。返り値の anchorX/anchorY は
  シーン canvas 内での基準点位置。
*/
window.RS = window.RS || {};
RS.SadScene = (() => {
  "use strict";

  const PUT_METHODS = {
    0: { name: "柔軟焼き", op: "source-over", alpha: 1, filter: "none" },
    1: { name: "階調反転", op: "source-over", alpha: 1, filter: "none" },
    2: { name: "覆焼/焼込", op: "source-over", alpha: 1, filter: "none" },
    3: { name: "軟調", op: "source-over", alpha: 1, filter: "none" },
    4: { name: "覆い焼き", op: "source-over", alpha: 1, filter: "none" },
    5: { name: "ライト", op: "source-over", alpha: 1, filter: "none" },
    6: { name: "ライトEX", op: "source-over", alpha: 1, filter: "none" },
    7: { name: "通常", op: "source-over", alpha: 1, filter: "none" },
    8: { name: "半透明", op: "source-over", alpha: 0.5, filter: "none" },
    9: { name: "COLOR", op: "source-over", alpha: 1, filter: "none" },
    10: { name: "ALPHA", op: "source-over", alpha: 1, filter: "none" },
    11: { name: "FLIP", op: "source-over", alpha: 1, filter: "none" }
  };

  // 追加SAD (衣装パーツ) の役割と描画順。ゲーム (cCostumeShopWindow.cpp) 準拠:
  //   背面パス = 盾 → 武器 → 翼 → 各FX / 本体 / 前面パス = 体型FX → 盾 → 武器 → 翼 → 各FX → SWING → front
  //   各パーツは自身の back フレームビットで背面/前面を行き来する (wingBehind は常に背面)。
  const ATTACH_ROLE_LABELS = {
    weapon: "武器", shield: "盾", wing: "翼", wingFx: "翼FX",
    bodyFx: "体型FX", weaponFx: "武器FX", shieldFx: "盾FX", swing: "攻撃エフェクト", front: "前面FX", manual: "追加SAD"
  };
  const ATTACH_BACK_ORDER = ["shield", "weapon", "wing", "shieldFx", "weaponFx", "wingFx", "manual"];
  const ATTACH_FRONT_ORDER = ["bodyFx", "shield", "weapon", "wing", "shieldFx", "weaponFx", "wingFx", "swing", "front", "manual"];

  // 標準番号の参考ラベル (一般的な標準番号。特殊なモンスター・職は固有番号あり)
  const ANM_HINTS = {
    0: "歩き (WALK)", 1: "走り (RUN)", 2: "待機 (READY)", 3: "被弾 (HIT)",
    4: "変身1 (CHANGE1)", 5: "変身2 (CHANGE2)", 6: "死亡 (DEAD)", 7: "座り (SITDOWN)",
    100: "通常攻撃 (DEFAULT_ATTACK)", 101: "通常魔法 (DEFAULT_MAGIC)"
  };
  for (let i = 8; i <= 23; i++) ANM_HINTS[i] = "アクション" + (i - 7) + " (ACTION_" + (i - 7) + ")";
  for (let i = 24; i <= 29; i++) ANM_HINTS[i] = "拡張アクション (職・キャラ固有)";
  function anmHint(index) { return ANM_HINTS[index] || null; }

  function eventFlags(v) {
    const a = [];
    if (v & 1) a.push("D");
    if (v & 2) a.push("T");
    if (v & 4) a.push("LS");
    if (v & 8) a.push("LE");
    if (v & 16) a.push("S");
    return a;
  }

  function runtimeTransparency(a, frame) {
    if (!a || !a.frameCount) return 0;
    let value = a.transparency | 0;
    if (value < 0 || value > 32) value = 0;
    if (a.autoFadeOut === 1) {
      const f = ((frame % a.frameCount) + a.frameCount) % a.frameCount;
      value = value + Math.trunc((32 - value) * (f + 1) / a.frameCount);
      if (value > 32) value = 32;
    }
    return value;
  }
  function anmOpacity(a, frame) {
    return Math.max(0, Math.min(1, 1 - runtimeTransparency(a, frame) / 32));
  }

  function spriteForAnm(model, anmIndex, frame, direction) {
    const a = model && model.animations[anmIndex];
    if (!a || !a.frameCount) return 0;
    const f = ((frame % a.frameCount) + a.frameCount) % a.frameCount;
    const dc = Math.max(1, a.directCount);
    const d = ((direction % dc) + dc) % dc;
    return a.sprite[d * a.frameCount + f] !== undefined ? a.sprite[d * a.frameCount + f] : 0;
  }

  function validLink(x, model) {
    return Number.isInteger(x) && x >= 0 && x < model.animations.length && x !== 0xFFFF;
  }
  // ゲーム (cANM::PutReg) は「メイン ANM + 直接の LinkAnm 1 件」だけを描く (リンク先のリンクは追わない)。
  // さらにビューアでは、フレーム数・方向数が一致しないリンクは無視する (別ポーズが重なって壊れるのを防ぐ)。
  function linkChain(model, startIndex, useLink) {
    const out = [];
    const a = model && model.animations && model.animations[startIndex];
    if (!a || !a.frameCount) return out;
    out.push(startIndex);
    if (useLink === false) return out;
    if (!validLink(a.linkAnm, model)) return out;
    const b = model.animations[a.linkAnm];
    if (!b || !b.frameCount) return out;
    if (b.frameCount !== a.frameCount) return out;
    if ((b.directCount || 0) !== (a.directCount || 0)) return out;
    out.push(a.linkAnm);
    return out;
  }

  // スプライトの色レイヤーが「白マスク」(不透明画素のほぼ全部が白一色) かどうか。
  // 例: 09_CH_Cos10.sad の #00..#13 は白一色のマスクで、色付きの絵は LINK 先 (#14..#27) にある。
  // 判定結果は renderer ごと・スプライト番号ごとにキャッシュ (パレット切替でクリアされる)。
  function colorLayerIsMask(renderer, sprite) {
    if (!renderer || sprite === undefined || sprite === 0xFFFF) return false;
    const cache = renderer._maskCache || (renderer._maskCache = new Map());
    if (cache.has(sprite)) return cache.get(sprite);
    let res = false;
    try {
      const layer = renderer.color(sprite);
      if (layer && layer.canvas && layer.canvas.width && layer.canvas.height) {
        const g = layer.canvas.getContext("2d", { willReadFrequently: true });
        const d = g.getImageData(0, 0, layer.canvas.width, layer.canvas.height).data;
        let n = 0, w = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] > 0) { n++; if (d[i] >= 235 && d[i + 1] >= 235 && d[i + 2] >= 235) w++; }
        }
        res = n > 0 && (w / n) >= 0.85;
      }
    } catch (e) { res = false; }
    cache.set(sprite, res);
    return res;
  }

  // LINK チェーンの解決 (1 段 + 白マスク上書き防止)。
  // リンク先が白マスクでメインが色付きの場合は、色付きの上にマスク効果が乗って潰れるためリンクを無視する。
  function resolveLinkChain(model, renderer, itemIndex, frame, dir, useLink) {
    const chain = linkChain(model, itemIndex, useLink);
    if (chain.length < 2 || !renderer) return chain;
    const main = model.animations[itemIndex];
    const sprMain = spriteForAnm(model, itemIndex, frame, dir);
    const sprLink = spriteForAnm(model, main.linkAnm, frame, dir);
    if (colorLayerIsMask(renderer, sprLink) && !colorLayerIsMask(renderer, sprMain)) return [itemIndex];
    return chain;
  }

  // ---- PutMethod -----------------------------------------------------------------
  function rgb8To5(v) { return Math.max(0, Math.min(31, v >> 3)); }
  function rgb5To8(v) { return (v << 3) | (v >> 2); }

  function legacyFxChannel(spr, bg, effect) {
    const hi = Math.max(bg, spr), lo = Math.min(bg, spr);
    const soft = Math.min(hi + Math.trunc(((32 - hi) * lo) / 32), 31);
    switch (effect) {
      case 0: return Math.min(Math.trunc((soft * 32) / (32 - spr)), 31);
      case 1: return hi - lo;
      case 2: return Math.min(Math.trunc((bg * (32 - spr)) / 32), 31);
      case 3: return soft;
      case 4: return Math.min(Math.trunc((bg * 32) / (32 - spr)), 31);
      case 5: return hi;
      case 6: return Math.min(spr + bg, 31);
      default: return spr;
    }
  }

  function legacyCompositeCanvas(g, srcCanvas, dx, dy, method, opacity) {
    const sw = srcCanvas.width | 0, sh = srcCanvas.height | 0;
    if (sw <= 0 || sh <= 0 || opacity <= 0) return;
    dx = Math.round(dx); dy = Math.round(dy);
    const x0 = Math.max(0, dx), y0 = Math.max(0, dy);
    const x1 = Math.min(g.canvas.width, dx + sw), y1 = Math.min(g.canvas.height, dy + sh);
    const w = x1 - x0, h = y1 - y0;
    if (w <= 0 || h <= 0) return;
    const sx = x0 - dx, sy = y0 - dy;
    const sg = srcCanvas.getContext("2d", { willReadFrequently: true });
    const src = sg.getImageData(sx, sy, w, h);
    const dst = g.getImageData(x0, y0, w, h);
    const sd = src.data, dd = dst.data;
    for (let i = 0; i < sd.length; i += 4) {
      if (sd[i + 3] === 0) continue;
      const coverage = (sd[i + 3] / 255) * opacity;
      if (coverage <= 0) continue;
      const sr = rgb8To5(sd[i]), sg5 = rgb8To5(sd[i + 1]), sb = rgb8To5(sd[i + 2]);
      const dr = rgb8To5(dd[i]), dg = rgb8To5(dd[i + 1]), db = rgb8To5(dd[i + 2]);
      const rr = legacyFxChannel(sr, dr, method);
      const rg = legacyFxChannel(sg5, dg, method);
      const rb = legacyFxChannel(sb, db, method);
      const or = Math.round(dr + (rr - dr) * coverage);
      const og = Math.round(dg + (rg - dg) * coverage);
      const ob = Math.round(db + (rb - db) * coverage);
      dd[i] = rgb5To8(or); dd[i + 1] = rgb5To8(og); dd[i + 2] = rgb5To8(ob); dd[i + 3] = 255;
    }
    g.putImageData(dst, x0, y0);
  }

  function resetCanvasState(g) {
    g.globalCompositeOperation = "source-over";
    g.globalAlpha = 1;
    g.filter = "none";
  }

  function drawPutCanvas(g, srcCanvas, dx, dy, method, opacity) {
    if (opacity == null) opacity = 1;
    if (!srcCanvas || opacity <= 0) return;
    if (method >= 0 && method <= 6) { legacyCompositeCanvas(g, srcCanvas, dx, dy, method, opacity); return; }
    const m = PUT_METHODS[method] || PUT_METHODS[7];
    g.globalCompositeOperation = m.op;
    g.globalAlpha = m.alpha * opacity;
    g.filter = m.filter;
    g.drawImage(srcCanvas, dx, dy);
    resetCanvasState(g);
  }

  // ---- attachments (閲覧用の重ね合わせ: 衣装パーツ) ---------------------------------------
  // attachments: [{ model, renderer, visible, role, wingBehind, roleLabel }]
  function attachmentFrameInfo(a, itemIndex, frame, dir, opts) {
    if (!a || a.visible === false || !a.model || !a.renderer) return null;
    const anm = a.model.animations[itemIndex];
    if (!anm || !anm.frameCount || !anm.directCount) return null;
    const f = ((frame % anm.frameCount) + anm.frameCount) % anm.frameCount;
    const dc = Math.max(1, anm.directCount);
    const d = ((dir % dc) + dc) % dc;
    const pos = d * anm.frameCount + f;
    const sprite = anm.sprite[pos];
    if (sprite === undefined || sprite === 0xFFFF) return null;
    const comp = a.renderer.compose(sprite, {
      color: opts.color !== false, blend: opts.blend !== false,
      shadow: false, layer: false, rawBlend: !!opts.rawBlend
    });
    const role = a.role || "manual";
    const back = !!(anm.backFrame[pos] || 0);
    const inBackOrder = ATTACH_BACK_ORDER.indexOf(role) >= 0;
    // 背面パスに含まれる役割だけが背面になれる (体型FX/SWING/front は常に前面)。
    const effectiveBack = inBackOrder ? (a.wingBehind ? true : back) : false;
    return {
      slot: role, role, roleLabel: a.roleLabel || ATTACH_ROLE_LABELS[role] || "追加SAD",
      model: a.model, renderer: a.renderer, anmIndex: itemIndex, anm,
      frame: f, direct: d, pos, sprite, back, effectiveBack,
      comp, opacity: anmOpacity(anm, frame)
    };
  }

  function sceneOrder(attachments, itemIndex, frame, dir, opts) {
    const layers = [];
    const list = Array.isArray(attachments) ? attachments : [];
    for (const a of list) {
      const info = attachmentFrameInfo(a, itemIndex, frame, dir, opts);
      if (info) layers.push(info);
    }
    const idx = (order, role) => { const i = order.indexOf(role); return i < 0 ? order.length : i; };
    const back = layers.filter(it => it.effectiveBack).sort((x, y) => idx(ATTACH_BACK_ORDER, x.role) - idx(ATTACH_BACK_ORDER, y.role));
    const front = layers.filter(it => !it.effectiveBack).sort((x, y) => idx(ATTACH_FRONT_ORDER, x.role) - idx(ATTACH_FRONT_ORDER, y.role));
    return { layers, back, front };
  }

  // display: {color, blend, rawBlend, shadow, layer, link}
  // attachments: {slot: {model, renderer, visible}} or null
  function composeFullScene(model, renderer, o) {
    const d = o.display || {};
    const opts = {
      color: d.color !== false, blend: d.blend !== false,
      shadow: d.shadow !== false, layer: d.layer !== false, rawBlend: !!d.rawBlend
    };
    const chain = resolveLinkChain(model, renderer, o.itemIndex, o.frame, o.dir, d.link !== false);
    const parts = chain.map(ai => {
      const anm = model.animations[ai];
      const sprite = spriteForAnm(model, ai, o.frame, o.dir);
      return {
        anmIndex: ai, sprite, anm, method: anm.putMethod,
        opacity: anmOpacity(anm, o.frame), comp: renderer.compose(sprite, opts)
      };
    });
    const ordered = sceneOrder(o.attachments || null, o.itemIndex, o.frame, o.dir, opts);

    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity, ok = false;
    function addBounds(c) {
      if (!c) return;
      ok = true;
      l = Math.min(l, -c.anchorX); t = Math.min(t, -c.anchorY);
      r = Math.max(r, c.canvas.width - c.anchorX); b = Math.max(b, c.canvas.height - c.anchorY);
    }
    for (const p of parts) addBounds(p.comp);
    for (const it of ordered.back) addBounds(it.comp);
    for (const it of ordered.front) addBounds(it.comp);
    if (!ok) { l = 0; t = 0; r = 1; b = 1; }

    const W = Math.max(1, Math.ceil(r - l)), H = Math.max(1, Math.ceil(b - t));
    const canvas = RS.Pixels.createCanvas(W, H);
    const g = canvas.getContext("2d", { willReadFrequently: true });
    g.imageSmoothingEnabled = false;
    const ox = -l, oy = -t;
    const drawItem = it => {
      const c = it.comp;
      drawPutCanvas(g, c.canvas, Math.round(ox - c.anchorX), Math.round(oy - c.anchorY), it.anm.putMethod, it.opacity);
    };
    for (const it of ordered.back) drawItem(it);
    for (const p of parts) {
      drawPutCanvas(g, p.comp.canvas, Math.round(ox - p.comp.anchorX), Math.round(oy - p.comp.anchorY), p.method, p.opacity);
    }
    for (const it of ordered.front) drawItem(it);

    return { canvas, width: W, height: H, anchorX: ox, anchorY: oy, parts, ordered, chain };
  }

  return {
    PUT_METHODS, ATTACH_ROLE_LABELS, ATTACH_BACK_ORDER, ATTACH_FRONT_ORDER, anmHint, eventFlags,
    runtimeTransparency, anmOpacity, spriteForAnm, validLink, linkChain, colorLayerIsMask, resolveLinkChain,
    drawPutCanvas, attachmentFrameInfo, sceneOrder, composeFullScene, legacyFxChannel
  };
})();
