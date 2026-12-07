/**
 * TabPrism — 非对称黄金比例空间分拣工作台（Apple × Linear）
 *
 * 36% 左侧 3D 决策主柱 + 64% 右侧 2×3 宽幅 Bento 分类矩阵（零连接线 / 零 `<canvas>` / 零虚线框）：
 * 1. 左侧决策主柱（.prism-studio-left）：标题与进度细条 + 3D 立体叠卡区（最多 4 张透视深浅叠放）+ 集成底栏控制台
 * 2. 右侧 2×3 Bento 矩阵（.prism-bento-grid）：宽幅收纳瓷砖（完整显示中文分类名、领域图标、3 行清晰明细）
 * 3. 纯 GPU 3D 斜飞入槽：卡片自左柱脱离，在 .prism-fly-layer 中按 WAAPI 5 关键帧斜向俯冲飞入右侧目标 Bento 瓷砖中腹
 * 4. 居中 macOS 浮层抽屉（.prism-sheet）：点击任意瓷砖原地居中弹出，不触发页面滚动跳动，支持一键 3D 跨格跃迁重归类
 */

const COLOR_MAP = {
  purple: { dark: "#BF5AF2", light: "#9333EA" },
  blue:   { dark: "#0A84FF", light: "#007AFF" },
  pink:   { dark: "#FF375F", light: "#E11D48" },
  cyan:   { dark: "#5AC8FA", light: "#0284C7" },
  green:  { dark: "#32D74B", light: "#16A34A" },
  orange: { dark: "#FF9F0A", light: "#D97706" },
  yellow: { dark: "#FFD60A", light: "#CA8A04" },
  red:    { dark: "#FF453A", light: "#DC2626" },
  grey:   { dark: "#8E8E93", light: "#71717A" }
};

const ICON_MAP = {
  ai_llm: '<path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"/>',
  dev_code: '<polyline points="8 7 3 12 8 17"/><polyline points="16 7 21 12 16 17"/><line x1="14" y1="5" x2="10" y2="19"/>',
  work_productivity: '<rect x="4" y="5" width="16" height="14" rx="2.5"/><path d="M4 10h16"/>',
  work: '<rect x="4" y="5" width="16" height="14" rx="2.5"/><path d="M4 10h16"/>',
  design_media: '<circle cx="12" cy="12" r="7.5"/><circle cx="9.5" cy="10" r="1.2" fill="currentColor" stroke="none"/><circle cx="14.5" cy="10" r="1.2" fill="currentColor" stroke="none"/><path d="M10 15.5c1 .8 3 .8 4 0"/>',
  design: '<circle cx="12" cy="12" r="7.5"/><circle cx="9.5" cy="10" r="1.2" fill="currentColor" stroke="none"/><circle cx="14.5" cy="10" r="1.2" fill="currentColor" stroke="none"/><path d="M10 15.5c1 .8 3 .8 4 0"/>',
  learning_research: '<path d="M5 4.5h5.5A2.5 2.5 0 0 1 13 7v12.5a2 2 0 0 0-2-2H5z"/><path d="M19 4.5h-5.5A2.5 2.5 0 0 0 11 7v12.5a2 2 0 0 1 2-2h6z"/>',
  reading: '<path d="M5 4.5h5.5A2.5 2.5 0 0 1 13 7v12.5a2 2 0 0 0-2-2H5z"/><path d="M19 4.5h-5.5A2.5 2.5 0 0 0 11 7v12.5a2 2 0 0 1 2-2h6z"/>',
  __review__: '<circle cx="12" cy="12" r="8"/><line x1="12" y1="8.5" x2="12" y2="12.5"/><circle cx="12" cy="15.7" r="0.8" fill="currentColor" stroke="none"/>',
  default: '<path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H10l2 2h5.5A2.5 2.5 0 0 1 20 9.5v7A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5z"/>'
};

function hexRgba(hex, alpha) {
  const clean = (hex || "#0A84FF").replace("#", "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  const n = parseInt(full, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function shortDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return String(url || "").replace(/^https?:\/\//, "").split("/")[0] || "web";
  }
}

function domainMonogram(url, title) {
  const host = shortDomain(url);
  const first = (host[0] || String(title || "T")[0] || "T").toUpperCase();
  return /[A-Z0-9]/.test(first) ? first : "T";
}

function escHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function iconForKey(key) {
  return ICON_MAP[key] || ICON_MAP.default;
}

export class PrismSortingStage {
  constructor(rootEl, options = {}) {
    this.root = rootEl;
    this.onManualAssign = options.onManualAssign || (() => {});
    this.onStateChange = options.onStateChange || (() => {});

    this.categories = [];
    this.tabs = [];
    this.docks = [];
    this.dockItems = new Map();
    this.deck = [];

    this.threshold = 0.72;
    this.speed = 1;
    this.isPlaying = false;
    this.isBusy = false;
    this.activeFlights = 0;
    this.selectedDockKey = null;

    this.stepTimer = null;
    this.evalTimer = null;
    this.impactTimers = new Map();
    this.activeAnims = new Set();

    this._onKeyDown = (e) => {
      if (e.key === "Escape" && this.selectedDockKey) {
        this._closeSheet();
      }
    };

    this._buildDom();
    this._bindEvents();
  }

  _buildDom() {
    this.root.innerHTML = `
      <div class="prism-studio" data-prism-studio>
        <!-- 左侧 36%：3D 决策主柱与集成控制台 -->
        <aside class="prism-studio-left">
          <div class="prism-aura-clip" aria-hidden="true">
            <div class="prism-aura" data-prism-aura></div>
          </div>

          <header class="prism-studio-head">
            <div class="prism-studio-title-row">
              <span class="prism-studio-title">智能分拣台</span>
              <span class="prism-stage-progress" data-prism-progress>就绪</span>
            </div>
            <div class="prism-progress-track" aria-hidden="true">
              <div class="prism-progress-fill" data-prism-progress-bar></div>
            </div>
          </header>

          <section class="prism-deck-zone" aria-label="待分拣卡片叠层">
            <div class="prism-deck-pill" data-prism-deck-pill>
              <span class="prism-deck-pill-dot"></span>
              <span>剩余</span>
              <strong data-prism-deck-count>0</strong>
              <span>页</span>
            </div>

            <div class="prism-deck-viewport">
              <div class="prism-deck" data-prism-deck></div>
              <div class="prism-complete-card" data-prism-complete>
                <div class="prism-complete-badge" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
                </div>
                <div class="prism-complete-title" data-prism-complete-title>本轮智能分拣已完成</div>
                <div class="prism-complete-sub" data-prism-complete-sub></div>
                <div class="prism-complete-actions">
                  <button type="button" class="btn btn-primary-mono btn-sm" data-prism-complete-replay>再次分拣</button>
                </div>
              </div>
            </div>
          </section>

          <footer class="prism-control-pod">
            <div class="prism-pod-row">
              <button type="button" class="btn btn-primary-mono btn-sm" data-prism-act="toggle">开始分拣</button>
              <button type="button" class="btn btn-subtle btn-sm" data-prism-act="step">单步</button>
              <button type="button" class="btn btn-ghost btn-sm" data-prism-act="reset">重放</button>
            </div>
            <div class="prism-pod-row is-params">
              <div class="prism-speed-group" role="group" aria-label="分拣速度">
                <button type="button" class="prism-speed-btn" data-speed="0.55">慢速</button>
                <button type="button" class="prism-speed-btn active" data-speed="1">标准</button>
                <button type="button" class="prism-speed-btn" data-speed="2.2">极速</button>
              </div>
              <label class="prism-th-control">
                <span>阈值</span>
                <input type="range" min="0.50" max="0.95" step="0.05" value="0.72" data-prism-th />
                <strong data-prism-th-val>72%</strong>
              </label>
            </div>
          </footer>
        </aside>

        <!-- 右侧 64%：2×3 宽幅 Bento 分类矩阵 -->
        <section class="prism-bento-grid" data-prism-docks aria-label="分类收纳矩阵"></section>

        <!-- 无连接线纯实体 3D 飞行叠加层 -->
        <div class="prism-fly-layer" data-prism-fly-layer aria-hidden="true"></div>
      </div>

      <!-- 居中 macOS 浮层分类明细抽屉（零页面滚动跳动） -->
      <div class="prism-sheet-backdrop" data-prism-sheet-backdrop></div>
      <aside class="prism-sheet" data-prism-sheet aria-label="分类明细">
        <div class="prism-sheet-head">
          <div class="prism-sheet-title-wrap">
            <span class="prism-dock-dot" data-prism-ins-dot></span>
            <strong data-prism-ins-title>分类明细</strong>
            <span class="toolbar-count" data-prism-ins-count>0</span>
          </div>
          <button type="button" class="prism-sheet-close" data-prism-ins-close aria-label="关闭明细">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </button>
        </div>
        <div class="prism-sheet-body" data-prism-ins-list></div>
      </aside>
    `;

    this.studioEl = this.root.querySelector("[data-prism-studio]");
    this.auraEl = this.root.querySelector("[data-prism-aura]");
    this.progressEl = this.root.querySelector("[data-prism-progress]");
    this.progressBarEl = this.root.querySelector("[data-prism-progress-bar]");

    this.deckPillEl = this.root.querySelector("[data-prism-deck-pill]");
    this.deckCountEl = this.root.querySelector("[data-prism-deck-count]");
    this.deckEl = this.root.querySelector("[data-prism-deck]");
    this.completeEl = this.root.querySelector("[data-prism-complete]");
    this.completeTitleEl = this.root.querySelector("[data-prism-complete-title]");
    this.completeSubEl = this.root.querySelector("[data-prism-complete-sub]");
    this.completeReplayBtn = this.root.querySelector("[data-prism-complete-replay]");

    this.docksGridEl = this.root.querySelector("[data-prism-docks]");
    this.flyLayerEl = this.root.querySelector("[data-prism-fly-layer]");

    this.toggleBtn = this.root.querySelector('[data-prism-act="toggle"]');
    this.stepBtn = this.root.querySelector('[data-prism-act="step"]');
    this.resetBtn = this.root.querySelector('[data-prism-act="reset"]');
    this.thSlider = this.root.querySelector("[data-prism-th]");
    this.thValEl = this.root.querySelector("[data-prism-th-val]");

    this.sheetBackdropEl = this.root.querySelector("[data-prism-sheet-backdrop]");
    this.sheetEl = this.root.querySelector("[data-prism-sheet]");
    this.insDotEl = this.root.querySelector("[data-prism-ins-dot]");
    this.insTitleEl = this.root.querySelector("[data-prism-ins-title]");
    this.insCountEl = this.root.querySelector("[data-prism-ins-count]");
    this.insListEl = this.root.querySelector("[data-prism-ins-list]");
  }

  _bindEvents() {
    this.toggleBtn.addEventListener("click", () => {
      if (this.isPlaying) this.pause();
      else this.play();
    });

    this.stepBtn.addEventListener("click", () => this.stepOnce());
    this.resetBtn.addEventListener("click", () => this.resetReplay());
    this.completeReplayBtn.addEventListener("click", () => this.resetReplay());

    this.root.querySelectorAll("[data-speed]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.speed = Number(btn.dataset.speed) || 1;
        this.root.querySelectorAll("[data-speed]").forEach((b) => b.classList.toggle("active", b === btn));
      });
    });

    this.thSlider.addEventListener("input", () => {
      this.threshold = Number(this.thSlider.value);
      this.thValEl.textContent = `${Math.round(this.threshold * 100)}%`;
      if (!this.isBusy && this.deck.length > 0) {
        this._renderDeck();
      }
    });

    this.root.querySelector("[data-prism-ins-close]").addEventListener("click", () => this._closeSheet());
    this.sheetBackdropEl.addEventListener("click", () => this._closeSheet());
    document.addEventListener("keydown", this._onKeyDown);
  }

  destroy() {
    this.pause();
    this._clearRunningFlights();
    for (const t of this.impactTimers.values()) clearTimeout(t);
    this.impactTimers.clear();
    document.removeEventListener("keydown", this._onKeyDown);
  }

  _isDark() {
    return document.documentElement.dataset.theme === "dark";
  }

  _dockColor(dock) {
    const pair = COLOR_MAP[dock?.color] || COLOR_MAP.blue;
    return this._isDark() ? pair.dark : pair.light;
  }

  _dockDef(key) {
    return this.docks.find((d) => d.key === key) || this.docks[0];
  }

  _clearRunningFlights() {
    clearTimeout(this.stepTimer);
    clearTimeout(this.evalTimer);
    for (const anim of this.activeAnims) {
      try { anim.cancel(); } catch {}
    }
    this.activeAnims.clear();
    if (this.flyLayerEl) this.flyLayerEl.innerHTML = "";
    this.activeFlights = 0;
    this.isBusy = false;
  }

  _closeSheet() {
    this.selectedDockKey = null;
    this.sheetBackdropEl?.classList.remove("is-open");
    this.sheetEl?.classList.remove("is-open");
    this._syncDockSelection();
  }

  _scheduleDraw() {
    this._renderDocks();
    if (!this.isBusy && this.deck.length > 0) {
      this._renderDeck();
    }
    if (this.selectedDockKey) {
      this._renderInspector();
    }
  }

  setData(categories, tabs, { threshold = this.threshold, resetState = false } = {}) {
    this.categories = (categories || []).slice(0, 5);
    this.tabs = Array.isArray(tabs) ? tabs : [];
    this.threshold = Number(threshold) || 0.72;

    if (this.thSlider) {
      this.thSlider.value = String(this.threshold);
      this.thValEl.textContent = `${Math.round(this.threshold * 100)}%`;
    }

    this.docks = this.categories.map((c) => ({
      key: c.key,
      label: c.label,
      color: c.color || "blue",
      isReview: false,
      icon: iconForKey(c.key)
    }));
    this.docks.push({
      key: "__review__",
      label: "待人工确认",
      color: "orange",
      isReview: true,
      icon: iconForKey("__review__")
    });

    if (resetState || this.dockItems.size === 0) {
      this._prepareReplayDeck();
      requestAnimationFrame(() => {
        if (this.deck.length > 0) this.play();
      });
    } else {
      this._renderDeck();
      this._renderDocks();
      this._syncControls();
    }
  }

  _prepareReplayDeck() {
    this.isPlaying = false;
    this._clearRunningFlights();
    this.dockItems.clear();
    this.docks.forEach((d) => this.dockItems.set(d.key, []));

    this.deck = this.tabs.map((tab, idx) => ({
      id: tab.id ?? `tab_${idx}`,
      tab,
      title: tab.title || shortDomain(tab.url) || "未命名标签页",
      domain: shortDomain(tab.url),
      mono: domainMonogram(tab.url, tab.title)
    }));

    this._closeSheet();
    this._setAura("#0A84FF");
    this._renderDeck();
    this._renderDocks();
    this._syncControls();
  }

  resetReplay() {
    if (this.tabs.length === 0) return;
    this._prepareReplayDeck();
    this.play();
  }

  play() {
    if (this.tabs.length === 0) return;
    if (this.deck.length === 0 && this.activeFlights === 0) {
      this._prepareReplayDeck();
    }
    if (this.deck.length === 0) return;
    this.isPlaying = true;
    this._syncControls();
    this.onStateChange({ isPlaying: true });
    clearTimeout(this.stepTimer);
    if (!this.isBusy) {
      this.stepTimer = setTimeout(() => this._dealNextCard({ singleStep: false }), 150);
    }
  }

  pause() {
    this.isPlaying = false;
    clearTimeout(this.stepTimer);
    this._syncControls();
    this.onStateChange({ isPlaying: false });
  }

  stepOnce() {
    if (this.tabs.length === 0) return;
    if (this.deck.length === 0 && this.activeFlights === 0) {
      this._prepareReplayDeck();
    }
    this.pause();
    if (!this.isBusy && this.deck.length > 0) {
      this._dealNextCard({ singleStep: true });
    }
  }

  _setAura(hex) {
    if (!this.auraEl) return;
    const alpha = this._isDark() ? 0.22 : 0.14;
    this.auraEl.style.background = `radial-gradient(ellipse at 50% 42%, ${hexRgba(hex, alpha)} 0%, ${hexRgba(hex, 0.05)} 46%, transparent 74%)`;
  }

  _evaluateTab(item) {
    const tab = item.tab || item;
    const normalDocks = this.docks.filter((d) => !d.isReview);
    const fallback = normalDocks[0] || this.docks[0];
    const validKeys = new Set(normalDocks.map((d) => d.key));

    let probs = [];
    if (tab.decision?.topCandidates?.length) {
      probs = tab.decision.topCandidates
        .filter((c) => validKeys.has(c.key))
        .slice(0, 2)
        .map((c) => [c.key, Math.min(0.99, Math.max(0.01, Number(c.prob) || 0.5))]);
    }

    if (probs.length === 0) {
      const fc = tab.decision?.finalCategory;
      const rawConf = tab.decision?.categoryConfidence ?? tab.decision?.confidence;
      if (fc && validKeys.has(fc)) {
        const conf = Math.min(0.98, Math.max(0.35, Number(rawConf) || 0.91));
        const alt = normalDocks.find((d) => d.key !== fc) || fallback;
        probs = [
          [fc, conf],
          [alt.key, Number(Math.max(0.03, (1 - conf) * 0.72).toFixed(2))]
        ];
      } else if (normalDocks.length >= 2) {
        const conf = Number(rawConf) || 0.58;
        const hash = String(item.title || "").split("").reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
        const first = normalDocks[hash % normalDocks.length];
        const second = normalDocks[(hash + 1) % normalDocks.length];
        probs = [
          [first.key, conf],
          [second.key, Number(Math.min(0.38, Math.max(0.05, (1 - conf) * 0.68)).toFixed(2))]
        ];
      } else if (fallback) {
        probs = [[fallback.key, 0.88]];
      }
    }

    if (probs.length === 1 && normalDocks.length > 1) {
      const alt = normalDocks.find((d) => d.key !== probs[0][0]);
      if (alt) {
        probs.push([alt.key, Number(Math.max(0.02, (1 - probs[0][1]) * 0.65).toFixed(2))]);
      }
    }

    const top = probs[0] || [fallback?.key || "__review__", 0.85];
    const isManual = Boolean(tab.decision?.manualOverride);
    const isReview = !isManual && (top[1] < this.threshold || tab.decision?.finalCategory === "__review__");
    const targetKey = isReview ? "__review__" : (validKeys.has(top[0]) ? top[0] : (fallback?.key || "__review__"));

    return {
      targetKey,
      topProb: top[1],
      isReview,
      isManual,
      probs
    };
  }

  _countDone() {
    let n = 0;
    for (const list of this.dockItems.values()) n += list.length;
    return n;
  }

  _formatEntryBadge(entry) {
    if (entry.evalRes?.isManual || entry.item?.tab?.decision?.manualOverride) return "手动";
    return `${Math.round(entry.conf * 100)}%`;
  }

  _buildCardInner(item, evalRes) {
    const thPct = Math.round(this.threshold * 100);
    const reviewCol = this._dockColor(this._dockDef("__review__"));
    const barsHtml = evalRes.probs.slice(0, 2).map(([k, p]) => {
      const def = this._dockDef(k);
      const bc = p < this.threshold ? reviewCol : this._dockColor(def);
      return `
        <div class="prism-prob-row">
          <span class="prism-prob-label">${escHtml(def?.label || k)}</span>
          <div class="prism-prob-track">
            <div class="prism-prob-fill" style="--p:${p};background:${bc}"></div>
            <span class="prism-prob-th" style="left:${thPct}%"></span>
          </div>
          <span class="prism-prob-pct">${Math.round(p * 100)}%</span>
        </div>
      `;
    }).join("");

    return `
      <div class="prism-card-sheen"></div>
      <div class="prism-card-top">
        <div class="prism-card-id-wrap">
          <span class="prism-card-mono">${escHtml(item.mono)}</span>
          <div class="prism-card-titles">
            <div class="prism-card-title">${escHtml(item.title)}</div>
            <div class="prism-card-domain">${escHtml(item.domain)}</div>
          </div>
        </div>
        <span class="prism-card-stamp">解析中</span>
      </div>
      <div class="prism-card-probs">${barsHtml}</div>
    `;
  }

  _renderDeck() {
    this.deckCountEl.textContent = String(this.deck.length);
    const done = this._countDone();
    const rev = (this.dockItems.get("__review__") || []).length;

    if (this.deck.length === 0) {
      this.deckEl.innerHTML = "";
      this.deckPillEl.style.opacity = "0";
      if (this.tabs.length === 0) {
        this.completeTitleEl.textContent = "暂无待整理标签页";
        this.completeSubEl.textContent = "请先从灵动岛扫描当前窗口或导入数据";
        this.completeReplayBtn.classList.add("hidden");
      } else {
        this.completeTitleEl.textContent = "本轮智能分拣已完成";
        this.completeSubEl.textContent = rev > 0
          ? `已自动归类 ${done - rev} 页 · 待人工确认 ${rev} 页`
          : `已精准归类全部 ${done} 页`;
        this.completeReplayBtn.classList.remove("hidden");
      }
      this.completeEl.classList.add("is-visible");
      return;
    }

    this.completeEl.classList.remove("is-visible");
    this.deckPillEl.style.opacity = "1";

    const visible = this.deck.slice(0, 4);
    this.deckEl.innerHTML = visible.map((item, idx) => {
      const evalRes = this._evaluateTab(item);
      return `
        <div class="prism-deck-card" data-slot="${idx}" data-card-id="${escHtml(String(item.id))}">
          ${this._buildCardInner(item, evalRes)}
        </div>
      `;
    }).join("");
  }

  _renderDocks() {
    this.docksGridEl.innerHTML = this.docks.map((d) => {
      const items = this.dockItems.get(d.key) || [];
      const col = this._dockColor(d);
      const revCls = d.isReview && items.length > 0 ? "is-review-active" : "";
      const selCls = this.selectedDockKey === d.key ? "is-selected" : "";
      const iconBg = hexRgba(col, this._isDark() ? 0.18 : 0.12);

      const stackHtml = items.length === 0
        ? `<div class="prism-dock-empty">暂无归入</div>`
        : items.slice(0, 3).map((entry) => `
            <div class="prism-dock-item">
              <div class="prism-dock-item-left">
                <span class="prism-dock-item-mono">${escHtml(entry.item.mono)}</span>
                <span class="prism-dock-item-title">${escHtml(entry.item.title)}</span>
              </div>
              <span class="prism-dock-item-pct" style="color:${col}">${this._formatEntryBadge(entry)}</span>
            </div>
          `).join("") + (items.length > 3 ? `<div class="prism-dock-more">还有 ${items.length - 3} 项已收纳</div>` : "");

      return `
        <button type="button" class="prism-dock ${revCls} ${selCls}" data-dock="${escHtml(d.key)}" style="--prism-dock-accent:${hexRgba(col, 0.72)};--prism-dock-soft:${hexRgba(col, 0.34)}">
          <div class="prism-dock-ripple" aria-hidden="true"></div>
          <div class="prism-dock-head">
            <div class="prism-dock-title-wrap">
              <span class="prism-dock-icon" style="background:${iconBg};color:${col}">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d.icon}</svg>
              </span>
              <span class="prism-dock-name">${escHtml(d.label)}</span>
            </div>
            <span class="prism-dock-count">${items.length}</span>
          </div>
          <div class="prism-dock-stack" data-dock-stack="${escHtml(d.key)}">${stackHtml}</div>
        </button>
      `;
    }).join("");

    this.docksGridEl.querySelectorAll("[data-dock]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.dock;
        if (this.selectedDockKey === key) {
          this._closeSheet();
        } else {
          this.selectedDockKey = key;
          this._syncDockSelection();
          this._renderInspector();
        }
      });
    });
  }

  _syncDockSelection() {
    this.docksGridEl.querySelectorAll("[data-dock]").forEach((el) => {
      el.classList.toggle("is-selected", el.dataset.dock === this.selectedDockKey);
    });
  }

  _updateDockDom(key, { impact = true } = {}) {
    const dockEl = this.docksGridEl.querySelector(`[data-dock="${CSS.escape(key)}"]`);
    if (!dockEl) return;
    const d = this._dockDef(key);
    const col = this._dockColor(d);
    const items = this.dockItems.get(key) || [];

    const countEl = dockEl.querySelector(".prism-dock-count");
    if (countEl) {
      countEl.textContent = String(items.length);
      if (impact) {
        countEl.classList.remove("is-bump");
        void countEl.offsetWidth;
        countEl.classList.add("is-bump");
      }
    }

    dockEl.classList.toggle("is-review-active", Boolean(d.isReview && items.length > 0));
    const stack = dockEl.querySelector("[data-dock-stack]");
    if (stack) {
      stack.innerHTML = items.length === 0
        ? `<div class="prism-dock-empty">暂无归入</div>`
        : items.slice(0, 3).map((entry) => `
            <div class="prism-dock-item">
              <div class="prism-dock-item-left">
                <span class="prism-dock-item-mono">${escHtml(entry.item.mono)}</span>
                <span class="prism-dock-item-title">${escHtml(entry.item.title)}</span>
              </div>
              <span class="prism-dock-item-pct" style="color:${col}">${this._formatEntryBadge(entry)}</span>
            </div>
          `).join("") + (items.length > 3 ? `<div class="prism-dock-more">还有 ${items.length - 3} 项已收纳</div>` : "");
    }

    if (impact) {
      clearTimeout(this.impactTimers.get(key));
      dockEl.classList.remove("is-attracting", "is-catching", "is-rippling");
      void dockEl.offsetWidth;
      dockEl.classList.add("is-catching", "is-rippling");
      this.impactTimers.set(key, setTimeout(() => {
        dockEl.classList.remove("is-catching", "is-rippling");
      }, 480));
    }
  }

  _syncControls() {
    const done = this._countDone();
    const total = this.tabs.length;
    const rev = (this.dockItems.get("__review__") || []).length;
    const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;

    if (this.progressBarEl) {
      this.progressBarEl.style.transform = `scaleX(${ratio})`;
    }

    if (this.isPlaying || this.activeFlights > 0) {
      this.progressEl.textContent = `分拣中 ${done} / ${total}`;
    } else if (rev > 0 && done > 0) {
      this.progressEl.textContent = `已完成 ${done} 页 · 待确认 ${rev} 项`;
    } else if (done > 0) {
      this.progressEl.textContent = `已完成 ${done} 页`;
    } else {
      this.progressEl.textContent = `待整理 ${this.deck.length} 页`;
    }

    this.toggleBtn.textContent = this.isPlaying ? "暂停" : (this.deck.length > 0 ? "开始分拣" : "重新分拣");
  }

  _dealNextCard({ singleStep = false } = {}) {
    if (this.isBusy || this.deck.length === 0) return;
    const frontEl = this.deckEl.querySelector('[data-slot="0"]');
    if (!frontEl) return;

    this.isBusy = true;
    const item = this.deck[0];
    const evalRes = this._evaluateTab(item);
    const dst = this._dockDef(evalRes.targetKey);
    const col = this._dockColor(dst);

    frontEl.classList.add("is-scanning", "is-evaluated");
    frontEl.style.borderColor = hexRgba(col, 0.56);

    const monoEl = frontEl.querySelector(".prism-card-mono");
    if (monoEl) {
      monoEl.style.background = hexRgba(col, this._isDark() ? 0.22 : 0.14);
      monoEl.style.color = col;
    }

    const stampEl = frontEl.querySelector(".prism-card-stamp");
    if (stampEl) {
      const pctLabel = evalRes.isManual ? "手动" : `${Math.round(evalRes.topProb * 100)}%`;
      stampEl.textContent = evalRes.isReview ? `待人工确认 · ${pctLabel}` : `${dst.label} · ${pctLabel}`;
      stampEl.style.background = hexRgba(col, this._isDark() ? 0.22 : 0.14);
      stampEl.style.color = col;
    }

    this._setAura(col);

    const dstDockEl = this.docksGridEl.querySelector(`[data-dock="${CSS.escape(evalRes.targetKey)}"]`);
    if (dstDockEl) dstDockEl.classList.add("is-attracting");

    const hold = Math.max(160, Math.round(300 / this.speed));
    this.evalTimer = setTimeout(() => {
      this._launchCardFlight(frontEl, item, evalRes, dst, col, singleStep);
    }, hold);
  }

  _launchCardFlight(sourceEl, item, evalRes, dst, col, singleStep) {
    const studioRect = this.studioEl.getBoundingClientRect();
    const sr = sourceEl.getBoundingClientRect();
    const dstDockEl = this.docksGridEl.querySelector(`[data-dock="${CSS.escape(evalRes.targetKey)}"]`);
    const dr = (dstDockEl || this.docksGridEl).getBoundingClientRect();

    const ghost = sourceEl.cloneNode(true);
    ghost.classList.add("prism-fly-card");
    ghost.style.left = `${sr.left - studioRect.left}px`;
    ghost.style.top = `${sr.top - studioRect.top}px`;
    ghost.style.width = `${sr.width}px`;
    ghost.style.height = `${sr.height}px`;
    ghost.style.transition = "none";
    ghost.style.borderColor = hexRgba(col, 0.70);
    this.flyLayerEl.appendChild(ghost);

    this.deck.shift();
    this._renderDeck();

    const srcCx = sr.left + sr.width / 2;
    const srcCy = sr.top + sr.height / 2;
    const dstCx = dr.left + dr.width / 2;
    const dstCy = dr.top + Math.min(126, Math.max(82, dr.height * 0.58));
    const dx = dstCx - srcCx;
    const dy = dstCy - srcCy;
    const tiltZ = Math.max(-12, Math.min(12, dx * 0.018));
    const yawY = Math.max(-18, Math.min(18, -dx * 0.028));
    const duration = Math.max(270, Math.round(520 / this.speed));

    this.activeFlights += 1;
    this.isBusy = false;
    this._syncControls();

    const anim = ghost.animate([
      { transform: "translate3d(0, 0, 0) perspective(1000px) rotateX(0deg) rotateY(0deg) rotateZ(0deg) scale(1)", opacity: 1 },
      { transform: `translate3d(${dx * 0.16}px, ${dy * 0.12 - 22}px, 0) perspective(1000px) rotateX(10deg) rotateY(${yawY * 0.6}deg) rotateZ(${tiltZ * 0.7}deg) scale(0.92)`, opacity: 1, offset: 0.24 },
      { transform: `translate3d(${dx * 0.58}px, ${dy * 0.52}px, 0) perspective(1000px) rotateX(18deg) rotateY(${yawY}deg) rotateZ(${tiltZ}deg) scale(0.66)`, opacity: 0.98, offset: 0.58 },
      { transform: `translate3d(${dx * 0.94}px, ${dy * 0.94}px, 0) perspective(1000px) rotateX(6deg) rotateY(${yawY * 0.25}deg) rotateZ(${tiltZ * 0.2}deg) scale(0.46)`, opacity: 0.88, offset: 0.88 },
      { transform: `translate3d(${dx}px, ${dy}px, 0) perspective(1000px) rotateX(0deg) rotateY(0deg) rotateZ(0deg) scale(0.36)`, opacity: 0 }
    ], {
      duration,
      easing: "cubic-bezier(0.22, 0.85, 0.32, 1)",
      fill: "forwards"
    });

    this.activeAnims.add(anim);
    anim.onfinish = () => {
      this.activeAnims.delete(anim);
      ghost.remove();
      this.activeFlights = Math.max(0, this.activeFlights - 1);

      const list = this.dockItems.get(evalRes.targetKey) || [];
      list.unshift({ item, conf: evalRes.topProb, evalRes });
      this.dockItems.set(evalRes.targetKey, list);
      this._updateDockDom(evalRes.targetKey, { impact: true });
      if (this.selectedDockKey === evalRes.targetKey) this._renderInspector();
      if (this.deck.length === 0) this._renderDeck();
      this._syncControls();
    };

    if (!singleStep) {
      this._scheduleNextDeal();
    }
  }

  _launchRerouteJump(entry, fromKey, toKey) {
    const fromList = this.dockItems.get(fromKey) || [];
    this.dockItems.set(fromKey, fromList.filter((x) => x.item.id !== entry.item.id));
    this._updateDockDom(fromKey, { impact: false });

    const studioRect = this.studioEl.getBoundingClientRect();
    const fromEl = this.docksGridEl.querySelector(`[data-dock="${CSS.escape(fromKey)}"]`);
    const toEl = this.docksGridEl.querySelector(`[data-dock="${CSS.escape(toKey)}"]`);
    const fr = (fromEl || this.docksGridEl).getBoundingClientRect();
    const tr = (toEl || this.docksGridEl).getBoundingClientRect();
    const dst = this._dockDef(toKey);
    const col = this._dockColor(dst);

    if (toEl) toEl.classList.add("is-attracting");
    this._setAura(col);

    const ghost = document.createElement("div");
    ghost.className = "prism-deck-card prism-fly-card is-evaluated";
    const startX = fr.left - studioRect.left + fr.width / 2 - 140;
    const startY = fr.top - studioRect.top + 38;
    ghost.style.left = `${startX}px`;
    ghost.style.top = `${startY}px`;
    ghost.style.width = "280px";
    ghost.style.height = "112px";
    ghost.style.borderColor = hexRgba(col, 0.72);
    ghost.innerHTML = `
      <div class="prism-card-top">
        <div class="prism-card-id-wrap">
          <span class="prism-card-mono" style="background:${hexRgba(col, 0.18)};color:${col}">${escHtml(entry.item.mono)}</span>
          <div class="prism-card-titles">
            <div class="prism-card-title">${escHtml(entry.item.title)}</div>
            <div class="prism-card-domain">${escHtml(entry.item.domain)}</div>
          </div>
        </div>
        <span class="prism-card-stamp" style="opacity:1;transform:scale(1);background:${hexRgba(col, 0.18)};color:${col}">归入 ${escHtml(dst.label)}</span>
      </div>
    `;
    this.flyLayerEl.appendChild(ghost);

    const dx = (tr.left + tr.width / 2) - (fr.left + fr.width / 2);
    const dy = (tr.top + 88) - (fr.top + 88);
    const tilt = Math.max(-14, Math.min(14, dx * 0.025));

    this.activeFlights += 1;
    this._syncControls();

    const nextEval = {
      targetKey: toKey,
      topProb: 1,
      isReview: false,
      isManual: true,
      probs: entry.evalRes?.probs || []
    };

    const anim = ghost.animate([
      { transform: "translate3d(0, 0, 0) perspective(1000px) scale(0.76)", opacity: 0.96 },
      { transform: `translate3d(${dx * 0.5}px, ${dy * 0.5 - 110}px, 0) perspective(1000px) rotateX(-14deg) rotateY(${-tilt}deg) rotateZ(${tilt}deg) scale(1)`, opacity: 1, offset: 0.45 },
      { transform: `translate3d(${dx}px, ${dy}px, 0) perspective(1000px) rotateX(0deg) rotateY(0deg) rotateZ(0deg) scale(0.55)`, opacity: 0 }
    ], {
      duration: 500,
      easing: "cubic-bezier(0.22, 0.9, 0.32, 1)",
      fill: "forwards"
    });

    this.activeAnims.add(anim);
    anim.onfinish = () => {
      this.activeAnims.delete(anim);
      ghost.remove();
      this.activeFlights = Math.max(0, this.activeFlights - 1);

      const list = this.dockItems.get(toKey) || [];
      list.unshift({ item: entry.item, conf: 1, evalRes: nextEval });
      this.dockItems.set(toKey, list);
      this._updateDockDom(toKey, { impact: true });
      if (this.selectedDockKey) this._renderInspector();
      if (this.deck.length === 0) this._renderDeck();
      this._syncControls();
    };
  }

  _scheduleNextDeal() {
    clearTimeout(this.stepTimer);
    if (!this.isPlaying) return;
    if (this.deck.length === 0) {
      this.isPlaying = false;
      this._syncControls();
      return;
    }
    const gap = Math.max(110, Math.round(230 / this.speed));
    this.stepTimer = setTimeout(() => this._dealNextCard({ singleStep: false }), gap);
  }

  _renderInspector() {
    if (!this.selectedDockKey) {
      this._closeSheet();
      return;
    }

    const d = this._dockDef(this.selectedDockKey);
    if (!d) return;
    const items = this.dockItems.get(d.key) || [];
    const col = this._dockColor(d);

    this.sheetBackdropEl.classList.add("is-open");
    this.sheetEl.classList.add("is-open");
    this.insDotEl.style.background = col;
    this.insTitleEl.textContent = d.label;
    this.insCountEl.textContent = String(items.length);

    if (items.length === 0) {
      this.insListEl.innerHTML = `<div class="prism-ins-empty">该分类暂无已归入标签页</div>`;
      return;
    }

    const normalDocks = this.docks.filter((x) => !x.isReview);
    this.insListEl.innerHTML = items.map((entry) => {
      const candidateKeys = (entry.evalRes?.probs || [])
        .map(([k]) => k)
        .filter((k) => normalDocks.some((nd) => nd.key === k));
      const buttonsSource = candidateKeys.length > 0
        ? candidateKeys.slice(0, 2).map((k) => this._dockDef(k))
        : normalDocks.slice(0, 2);

      const actionsHtml = d.isReview
        ? `<div class="prism-ins-actions">${buttonsSource.map((dst) => `
            <button type="button" class="btn btn-subtle btn-sm" data-assign-id="${escHtml(String(entry.item.id))}" data-assign-to="${escHtml(dst.key)}">
              归入 ${escHtml(dst.label)}
            </button>
          `).join("")}</div>`
        : `<span class="prism-ins-pct" style="color:${col}">${this._formatEntryBadge(entry)}</span>`;

      return `
        <div class="prism-ins-row">
          <div class="prism-ins-main">
            <div class="prism-ins-title">${escHtml(entry.item.title)}</div>
            <div class="prism-ins-url">${escHtml(entry.item.domain)}</div>
          </div>
          ${actionsHtml}
        </div>
      `;
    }).join("");

    this.insListEl.querySelectorAll("[data-assign-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.assignId;
        const toKey = btn.dataset.assignTo;
        const target = items.find((x) => String(x.item.id) === id);
        if (!target) return;
        this._closeSheet();
        this._launchRerouteJump(target, "__review__", toKey);
        this.onManualAssign(target.item.tab, toKey);
      });
    });
  }
}
