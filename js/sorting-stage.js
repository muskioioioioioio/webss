/**
 * webss — 真实数据驱动的非对称 3D Bento 决策分拣台（Apple × Linear）
 *
 * 100% 真实状态驱动（绝不伪造概率或哈希模拟）：
 * - 空数据：提示扫描 Chrome 标签页或导入书签
 * - 未分类：左侧展示真实待决策标签页（无虚假概率条），一键触发真实 AI 分类
 * - 实时分类中：每完成一条真实 AI 决策，卡片携带真实置信度与候选概率 3D 飞入目标 Bento 瓷砖
 * - 已决策审阅：展示全部真实一级分类瓷砖与「待人工确认」瓷砖，支持回放真实决策过程、
 *   实时拖动阈值重算路由、以及在居中浮层抽屉中跳转原页或跨分类 3D 跃迁重归类
 */

import { resolveEffectiveCategoryKey } from "./categories.js";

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
  ai_agent_eng: '<path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"/>',
  dev_code: '<polyline points="8 7 3 12 8 17"/><polyline points="16 7 21 12 16 17"/><line x1="14" y1="5" x2="10" y2="19"/>',
  official_docs: '<polyline points="8 7 3 12 8 17"/><polyline points="16 7 21 12 16 17"/><line x1="14" y1="5" x2="10" y2="19"/>',
  oss_repos: '<polyline points="8 7 3 12 8 17"/><polyline points="16 7 21 12 16 17"/><line x1="14" y1="5" x2="10" y2="19"/>',
  work_productivity: '<rect x="4" y="5" width="16" height="14" rx="2.5"/><path d="M4 10h16"/>',
  design_media: '<circle cx="12" cy="12" r="7.5"/><circle cx="9.5" cy="10" r="1.2" fill="currentColor" stroke="none"/><circle cx="14.5" cy="10" r="1.2" fill="currentColor" stroke="none"/><path d="M10 15.5c1 .8 3 .8 4 0"/>',
  learning_research: '<path d="M5 4.5h5.5A2.5 2.5 0 0 1 13 7v12.5a2 2 0 0 0-2-2H5z"/><path d="M19 4.5h-5.5A2.5 2.5 0 0 0 11 7v12.5a2 2 0 0 1 2-2h6z"/>',
  news_social: '<path d="M4 6h16v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6z"/><path d="M8 10h8M8 14h5"/>',
  video_entertainment: '<polygon points="6 4 20 12 6 20 6 4"/>',
  finance_business: '<polyline points="4 16 9 11 13 14 20 7"/><polyline points="15 7 20 7 20 12"/>',
  shopping_life: '<path d="M6 7h12l-1 12H7L6 7z"/><path d="M9 7a3 3 0 0 1 6 0"/>',
  other: '<rect x="4" y="5" width="16" height="14" rx="2.5"/><path d="M8 12h8"/>',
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
  if (ICON_MAP[key]) return ICON_MAP[key];
  if (/ai|llm|agent/i.test(key)) return ICON_MAP.ai_llm;
  if (/dev|code|doc|repo|cloud/i.test(key)) return ICON_MAP.dev_code;
  if (/design|visual|media/i.test(key)) return ICON_MAP.design_media;
  if (/read|learn|paper|course|study/i.test(key)) return ICON_MAP.learning_research;
  if (/work|ops|tool|prod/i.test(key)) return ICON_MAP.work_productivity;
  if (/news|social|topic/i.test(key)) return ICON_MAP.news_social;
  if (/video|leisure/i.test(key)) return ICON_MAP.video_entertainment;
  if (/fin|biz|monetize/i.test(key)) return ICON_MAP.finance_business;
  if (/shop|decision/i.test(key)) return ICON_MAP.shopping_life;
  return ICON_MAP.default;
}

export class SortingStage {
  constructor(rootEl, options = {}) {
    this.root = rootEl;
    this.onManualAssign = options.onManualAssign || (() => {});
    this.onThresholdChange = options.onThresholdChange || (() => {});
    this.onOpenTab = options.onOpenTab || (() => {});
    this.onRequestClassify = options.onRequestClassify || (() => {});
    this.onRequestReverify = options.onRequestReverify || (() => {});
    this.onRequestReverifyDock = options.onRequestReverifyDock || (() => {});
    this.onRequestReverifyTab = options.onRequestReverifyTab || (() => {});
    this.onRequestPause = options.onRequestPause || (() => {});
    this.onRequestScan = options.onRequestScan || (() => {});
    this.onRequestImport = options.onRequestImport || (() => {});
    this.onRequestEngine = options.onRequestEngine || (() => {});
    this.onRequestSplitCategory = options.onRequestSplitCategory || (() => {});
    this.onStateChange = options.onStateChange || (() => {});
    this.onSpeedChange = options.onSpeedChange || (() => {});

    this.categories = [];
    this.validCategoryKeys = new Set();
    this.tabs = [];
    this.docks = [];
    this.dockItems = new Map();
    this.deck = [];
    this.replayQueue = [];
    this.liveQueue = [];

    this.threshold = 0.7;
    this.speed = 1;
    this.statusNotice = "";
    this.isLiveRunning = false;
    this.engineReady = false;
    this.categoriesChanged = false;
    this.isReplaying = false;
    this.isBusy = false;
    this.activeFlights = 0;
    this.selectedDockKey = null;

    this.stepTimer = null;
    this.evalTimer = null;
    this.livePumpTimer = null;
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
      <div class="sort-studio" data-sort-studio>
        <!-- 左侧 3D 决策主柱与集成控制台 -->
        <aside class="sort-studio-left">
          <div class="sort-aura-clip" aria-hidden="true">
            <div class="sort-aura" data-sort-aura></div>
          </div>

          <header class="sort-studio-head">
            <div class="sort-studio-title-row">
              <span class="sort-studio-title">智能分拣台</span>
              <span class="sort-stage-progress" data-sort-progress>就绪</span>
            </div>
            <div class="sort-progress-track" aria-hidden="true">
              <div class="sort-progress-fill" data-sort-progress-bar></div>
            </div>
            <div class="sort-rate-banner hidden" data-sort-rate-banner role="status" aria-live="polite"></div>
          </header>

          <section class="sort-deck-zone" aria-label="待分拣卡片叠层">
            <div class="sort-deck-pill" data-sort-deck-pill>
              <span class="sort-deck-pill-dot"></span>
              <span data-sort-deck-pill-prefix>待处理</span>
              <strong data-sort-deck-count>0</strong>
              <span>页</span>
            </div>

            <div class="sort-deck-viewport">
              <div class="sort-deck" data-sort-deck></div>
              <div class="sort-complete-card" data-sort-complete>
                <div class="sort-complete-badge is-idle" data-sort-complete-badge aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>
                </div>
                <div class="sort-complete-title" data-sort-complete-title>按步骤开始整理</div>
                <div class="sort-complete-sub" data-sort-complete-sub>1 收集标签 → 2 连 AI → 3 架构师定目录 → 4 实时分拣 → 5 保存</div>
                <div class="sort-complete-actions">
                  <button type="button" class="btn btn-primary-mono btn-sm hidden" data-sort-empty-scan>1. 扫描标签页</button>
                  <button type="button" class="btn btn-subtle btn-sm hidden" data-sort-empty-import>导入书签</button>
                  <button type="button" class="btn btn-subtle btn-sm hidden" data-sort-empty-engine>2. 配置 AI</button>
                  <button type="button" class="btn btn-primary-mono btn-sm hidden" data-sort-complete-reverify>重新验证分拣</button>
                  <button type="button" class="btn btn-subtle btn-sm hidden" data-sort-complete-reverify-review>仅重验待确认</button>
                  <button type="button" class="btn btn-subtle btn-sm hidden" data-sort-complete-replay>回放动画</button>
                </div>
              </div>
            </div>
          </section>

          <footer class="sort-control-pod">
            <div class="sort-pod-row">
              <button type="button" class="btn btn-primary-mono btn-sm" data-sort-act="toggle">开始分类</button>
              <button type="button" class="btn btn-subtle btn-sm" data-sort-act="replay" title="从头回放本轮分拣入槽动画">回放</button>
              <button type="button" class="btn btn-subtle btn-sm" data-sort-act="step" title="分类完成后可单步回放动效">单步</button>
              <button type="button" class="btn btn-ghost btn-sm" data-sort-act="reset" title="重置分拣台到当前真实分类状态">复位</button>
            </div>
            <div class="sort-pod-row is-params">
              <div class="sort-speed-group" role="group" aria-label="动效速度">
                <button type="button" class="sort-speed-btn" data-speed="0.55">慢速</button>
                <button type="button" class="sort-speed-btn active" data-speed="1">标准</button>
                <button type="button" class="sort-speed-btn" data-speed="2.2">极速</button>
              </div>
              <label class="sort-th-control" title="置信度低于此值自动归入「待人工确认」">
                <span>阈值</span>
                <input type="range" min="0.50" max="0.95" step="0.05" value="0.70" data-sort-th />
                <strong data-sort-th-val>70%</strong>
              </label>
            </div>
          </footer>
        </aside>

        <!-- 右侧全量真实分类 Bento 矩阵 -->
        <section class="sort-bento-grid" data-sort-docks aria-label="分类收纳矩阵"></section>

        <!-- 无连接线纯实体 3D 飞行叠加层 -->
        <div class="sort-fly-layer" data-sort-fly-layer aria-hidden="true"></div>
      </div>

      <!-- 居中 macOS 浮层分类明细抽屉 -->
      <div class="sort-sheet-backdrop" data-sort-sheet-backdrop></div>
      <aside class="sort-sheet" data-sort-sheet aria-label="分类明细">
        <div class="sort-sheet-head">
          <div class="sort-sheet-title-wrap">
            <span class="sort-dock-dot" data-sort-ins-dot></span>
            <strong data-sort-ins-title>分类明细</strong>
            <span class="toolbar-count" data-sort-ins-count>0</span>
          </div>
          <div class="sort-sheet-head-actions">
            <button type="button" class="btn btn-subtle btn-sm hidden" data-sort-ins-reverify title="用 AI 重新验证当前分组内的全部网页">重验本组</button>
            <button type="button" class="btn btn-subtle btn-sm hidden" data-sort-ins-split title="将该大类拆分为 4–8 个二级子目录">拆分二级目录</button>
            <button type="button" class="sort-sheet-close" data-sort-ins-close aria-label="关闭明细">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
            </button>
          </div>
        </div>
        <div class="sort-sheet-body" data-sort-ins-list></div>
      </aside>
    `;

    this.studioEl = this.root.querySelector("[data-sort-studio]");
    this.auraEl = this.root.querySelector("[data-sort-aura]");
    this.progressEl = this.root.querySelector("[data-sort-progress]");
    this.progressBarEl = this.root.querySelector("[data-sort-progress-bar]");
    this.rateBannerEl = this.root.querySelector("[data-sort-rate-banner]");

    this.deckPillEl = this.root.querySelector("[data-sort-deck-pill]");
    this.deckPillPrefixEl = this.root.querySelector("[data-sort-deck-pill-prefix]");
    this.deckCountEl = this.root.querySelector("[data-sort-deck-count]");
    this.deckEl = this.root.querySelector("[data-sort-deck]");
    this.completeEl = this.root.querySelector("[data-sort-complete]");
    this.completeBadgeEl = this.root.querySelector("[data-sort-complete-badge]");
    this.completeTitleEl = this.root.querySelector("[data-sort-complete-title]");
    this.completeSubEl = this.root.querySelector("[data-sort-complete-sub]");
    this.completeReverifyBtn = this.root.querySelector("[data-sort-complete-reverify]");
    this.completeReverifyReviewBtn = this.root.querySelector("[data-sort-complete-reverify-review]");
    this.completeReplayBtn = this.root.querySelector("[data-sort-complete-replay]");
    this.emptyScanBtn = this.root.querySelector("[data-sort-empty-scan]");
    this.emptyImportBtn = this.root.querySelector("[data-sort-empty-import]");
    this.emptyEngineBtn = this.root.querySelector("[data-sort-empty-engine]");

    this.docksGridEl = this.root.querySelector("[data-sort-docks]");
    this.flyLayerEl = this.root.querySelector("[data-sort-fly-layer]");

    this.toggleBtn = this.root.querySelector('[data-sort-act="toggle"]');
    this.replayBtn = this.root.querySelector('[data-sort-act="replay"]');
    this.stepBtn = this.root.querySelector('[data-sort-act="step"]');
    this.resetBtn = this.root.querySelector('[data-sort-act="reset"]');
    this.thSlider = this.root.querySelector("[data-sort-th]");
    this.thValEl = this.root.querySelector("[data-sort-th-val]");

    this.sheetBackdropEl = this.root.querySelector("[data-sort-sheet-backdrop]");
    this.sheetEl = this.root.querySelector("[data-sort-sheet]");
    this.insDotEl = this.root.querySelector("[data-sort-ins-dot]");
    this.insTitleEl = this.root.querySelector("[data-sort-ins-title]");
    this.insCountEl = this.root.querySelector("[data-sort-ins-count]");
    this.insReverifyBtn = this.root.querySelector("[data-sort-ins-reverify]");
    this.insSplitBtn = this.root.querySelector("[data-sort-ins-split]");
    this.insListEl = this.root.querySelector("[data-sort-ins-list]");
  }

  _bindEvents() {
    this.toggleBtn.addEventListener("click", () => {
      if (this.isLiveRunning) {
        this.onRequestPause();
        return;
      }
      const undecidedCount = this.tabs.filter((t) => !t.decision).length;
      if (this.isReplaying) {
        this.pauseReplay();
        return;
      }
      if (this.replayQueue.length > 0) {
        this.playReplay();
        return;
      }
      if (!this.engineReady) {
        this.onRequestEngine();
        return;
      }
      if (undecidedCount > 0) {
        this.onRequestClassify();
        return;
      }
      if (this.tabs.some((t) => Boolean(t.decision))) {
        this.onRequestReverify("all");
      }
    });

    this.replayBtn.addEventListener("click", () => {
      if (this.isReplaying) {
        this.pauseReplay();
      } else {
        this.startReplay();
      }
    });
    this.stepBtn.addEventListener("click", () => this.stepReplayOnce());
    this.resetBtn.addEventListener("click", () => this.resetToRealState());
    this.completeReverifyBtn.addEventListener("click", () => {
      if (!this.engineReady) {
        this.onRequestEngine();
      } else {
        this.onRequestReverify("all");
      }
    });
    this.completeReverifyReviewBtn.addEventListener("click", () => {
      if (!this.engineReady) {
        this.onRequestEngine();
      } else {
        this.onRequestReverify("review");
      }
    });
    this.completeReplayBtn.addEventListener("click", () => this.startReplay());
    this.emptyScanBtn.addEventListener("click", () => this.onRequestScan());
    this.emptyImportBtn.addEventListener("click", () => this.onRequestImport());
    this.emptyEngineBtn.addEventListener("click", () => this.onRequestEngine());

    this.insReverifyBtn.addEventListener("click", () => {
      if (!this.selectedDockKey) return;
      const key = this.selectedDockKey;
      this._closeSheet();
      if (!this.engineReady) {
        this.onRequestEngine();
      } else {
        this.onRequestReverifyDock(key);
      }
    });

    this.insSplitBtn.addEventListener("click", () => {
      if (!this.selectedDockKey) return;
      const key = this.selectedDockKey;
      this._closeSheet();
      this.onRequestSplitCategory(key);
    });

    this.root.querySelectorAll("[data-speed]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.speed = Number(btn.dataset.speed) || 1;
        this.root.querySelectorAll("[data-speed]").forEach((b) => b.classList.toggle("active", b === btn));
        this.onSpeedChange(this.speed);
      });
    });

    this.thSlider.addEventListener("input", () => {
      const next = Number(this.thSlider.value);
      this.threshold = next;
      this.thValEl.textContent = `${Math.round(next * 100)}%`;
      this.onThresholdChange(next);
    });

    this.root.querySelector("[data-sort-ins-close]").addEventListener("click", () => this._closeSheet());
    this.sheetBackdropEl.addEventListener("click", () => this._closeSheet());
    document.addEventListener("keydown", this._onKeyDown);
  }

  setStatusNotice(text = "") {
    this.statusNotice = String(text || "").trim();
    if (this.rateBannerEl) {
      this.rateBannerEl.textContent = this.statusNotice;
      this.rateBannerEl.classList.toggle("hidden", !this.statusNotice);
    }
    this.progressEl?.classList.toggle("is-rate-limit", Boolean(this.statusNotice));
  }

  openDockInspector(dockKey) {
    const d = this._dockDef(dockKey);
    if (!d || d.key !== dockKey) return;
    this.selectedDockKey = dockKey;
    this._syncDockSelection();
    this._renderInspector();
  }

  destroy() {
    this.pauseReplay();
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
    clearTimeout(this.livePumpTimer);
    this.liveQueue = [];
    for (const anim of this.activeAnims) {
      try { anim.cancel(); } catch {}
    }
    this.activeAnims.clear();
    this.flyLayerEl?.replaceChildren();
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
    this._renderDeck();
    if (this.selectedDockKey) {
      this._renderInspector();
    }
  }

  _wrapTabItem(tab, idx = 0) {
    return {
      id: tab.id ?? `tab_${idx}`,
      tab,
      title: tab.title || shortDomain(tab.url) || "未命名标签页",
      domain: shortDomain(tab.url),
      mono: domainMonogram(tab.url, tab.title)
    };
  }

  /**
   * 从真实 tab.decision 提取展示数据；未决策标签页返回 null（绝不模拟概率）
   */
  _extractRealDecisionInfo(tab) {
    if (!tab?.decision) return null;
    const dec = tab.decision;
    const targetKey = resolveEffectiveCategoryKey(dec, this.validCategoryKeys);
    const isManual = Boolean(dec.manualOverride);
    const isReview = targetKey === "__review__";
    const rawConf = Number(dec.categoryConfidence ?? dec.confidence ?? 0);
    const conf = isManual ? 1 : Math.max(0, Math.min(1, rawConf));

    const probs = [];
    if (Array.isArray(dec.topCandidates) && dec.topCandidates.length > 0) {
      for (const cand of dec.topCandidates) {
        if (!cand?.key) continue;
        const k = this.validCategoryKeys.has(cand.key) ? cand.key : "other";
        if (!probs.some(([pk]) => pk === k)) {
          probs.push([k, Math.max(0, Math.min(1, Number(cand.prob) || 0))]);
        }
        if (probs.length >= 2) break;
      }
    }
    if (probs.length === 0 && targetKey !== "__unclassified__") {
      const displayKey = isReview ? (this.validCategoryKeys.has(dec.predictedCategory) ? dec.predictedCategory : "other") : targetKey;
      probs.push([displayKey, conf]);
    }

    return {
      targetKey,
      topProb: conf,
      isReview,
      isManual,
      probs
    };
  }

  _buildDocksFromCategories(categories) {
    const list = Array.isArray(categories) ? categories : [];
    this.categories = list;
    this.validCategoryKeys = new Set(list.map((c) => c.key));

    const normalDocks = [];
    let otherCat = null;
    for (const c of list) {
      if (c.key === "other") {
        otherCat = c;
        continue;
      }
      normalDocks.push({
        key: c.key,
        label: c.label,
        color: c.color || "blue",
        isReview: false,
        icon: iconForKey(c.key)
      });
    }

    const docks = [
      ...normalDocks,
      {
        key: "__review__",
        label: "待人工确认",
        color: "orange",
        isReview: true,
        icon: iconForKey("__review__")
      }
    ];

    if (otherCat) {
      docks.push({
        key: "other",
        label: otherCat.label || "其他 / 暂未归类",
        color: otherCat.color || "grey",
        isReview: false,
        icon: iconForKey("other")
      });
    }

    this.docks = docks;
  }

  setData(
    categories,
    tabs,
    {
      threshold = this.threshold,
      isRunning = false,
      engineReady = this.engineReady,
      categoriesChanged = false,
      resetState = false
    } = {}
  ) {
    this.isLiveRunning = Boolean(isRunning);
    this.engineReady = Boolean(engineReady);
    this.categoriesChanged = Boolean(categoriesChanged);
    this.tabs = (Array.isArray(tabs) ? tabs : []).filter((t) => !t.isDuplicate);
    this.threshold = Number(threshold) || 0.7;

    if (this.thSlider) {
      this.thSlider.value = String(this.threshold);
      this.thValEl.textContent = `${Math.round(this.threshold * 100)}%`;
    }

    this._buildDocksFromCategories(categories);

    // 如果正在回放或仍有实时卡片在空中飞行（且非主动 reset），仅更新控制态避免打断飞行
    const canRebuildAll =
      resetState || (!this.isReplaying && this.activeFlights === 0 && this.liveQueue.length === 0);
    if (canRebuildAll) {
      this._syncFromRealTabs();
    } else {
      this._syncDockSelection();
      this._syncControls();
      if (this.deck.length === 0) this._renderDeck();
      if (this.selectedDockKey) this._renderInspector();
    }
  }

  _syncFromRealTabs() {
    this.isReplaying = false;
    this.replayQueue = [];
    this._clearRunningFlights();
    this.dockItems.clear();
    this.docks.forEach((d) => this.dockItems.set(d.key, []));

    const pendingDeck = [];
    for (let i = 0; i < this.tabs.length; i++) {
      const tab = this.tabs[i];
      const item = this._wrapTabItem(tab, i);
      const evalRes = this._extractRealDecisionInfo(tab);
      if (evalRes && evalRes.targetKey !== "__unclassified__") {
        const list = this.dockItems.get(evalRes.targetKey) || [];
        list.push({ item, conf: evalRes.topProb, evalRes });
        this.dockItems.set(evalRes.targetKey, list);
      } else {
        pendingDeck.push(item);
      }
    }

    this.deck = pendingDeck;
    this._setAura("#0A84FF");
    this._renderDocks();
    this._renderDeck();
    this._syncControls();
    if (this.selectedDockKey) {
      this._renderInspector();
    }
  }

  resetToRealState() {
    this.pauseReplay();
    this._syncFromRealTabs();
  }

  /**
   * 在真实分类运行过程中，接收一条刚完成决策的真实标签页，触发从左侧叠卡飞入真实目标磁贴
   */
  ingestRealDecision(tab) {
    if (!tab || tab.isDuplicate || !tab.decision) return;
    const evalRes = this._extractRealDecisionInfo(tab);
    if (!evalRes || evalRes.targetKey === "__unclassified__") return;

    const alreadyDocked = (this.dockItems.get(evalRes.targetKey) || []).some(
      (x) => x.item.id === tab.id
    );
    const alreadyQueued = this.liveQueue.some((x) => x.item.id === tab.id);
    if (alreadyDocked || alreadyQueued) return;

    // 批量拉取结果后保留足够队列深度（40），让批内条目按当前速度顺滑逐条飞入；超限时先行结算最早项避免拥堵
    if (this.liveQueue.length >= 40) {
      const dropped = this.liveQueue.shift();
      this._commitSettledItem(dropped.item, dropped.evalRes);
    }

    const deckIdx = this.deck.findIndex((d) => d.id === tab.id);
    const item = deckIdx >= 0 ? this.deck[deckIdx] : this._wrapTabItem(tab);
    this.liveQueue.push({ item, evalRes });
    this._pumpLiveQueue();
  }

  _pumpLiveQueue() {
    if (this.livePumpTimer || this.isBusy || this.liveQueue.length === 0) return;
    const next = this.liveQueue.shift();
    const deckIdx = this.deck.findIndex((d) => d.id === next.item.id);
    const gap = Math.max(40, Math.round(120 / (this.speed || 1)));

    // 若当前不在视口首张，将其提到首位以展示真实飞入动效
    if (deckIdx > 0) {
      const [found] = this.deck.splice(deckIdx, 1);
      this.deck.unshift(found);
      this._renderDeck();
    } else if (deckIdx === -1) {
      this.deck.unshift(next.item);
      this._renderDeck();
    }

    const frontEl = this.deckEl.querySelector('[data-slot="0"]');
    if (!frontEl) {
      if (this.deck[0]?.id === next.item.id) this.deck.shift();
      this._commitSettledItem(next.item, next.evalRes);
      if (this.liveQueue.length > 0) {
        this.livePumpTimer = setTimeout(() => {
          this.livePumpTimer = null;
          this._pumpLiveQueue();
        }, gap);
      }
      return;
    }

    this._animateDeckCardToDock(frontEl, next.item, next.evalRes, {
      onLaunched: () => {
        if (this.liveQueue.length > 0) {
          this.livePumpTimer = setTimeout(() => {
            this.livePumpTimer = null;
            this._pumpLiveQueue();
          }, gap);
        }
      }
    });
  }

  _commitSettledItem(item, evalRes) {
    const deckIdx = this.deck.findIndex((d) => d.id === item.id);
    if (deckIdx >= 0) {
      this.deck.splice(deckIdx, 1);
      if (this.deck.length > 0) this._renderDeck();
    }
    const list = this.dockItems.get(evalRes.targetKey) || [];
    if (!list.some((x) => x.item.id === item.id)) {
      list.unshift({ item, conf: evalRes.topProb, evalRes });
      this.dockItems.set(evalRes.targetKey, list);
      this._updateDockDom(evalRes.targetKey, { impact: true });
    }
    if (this.selectedDockKey === evalRes.targetKey) this._renderInspector();
    if (this.deck.length === 0) this._renderDeck();
    this._syncControls();
  }

  startReplay() {
    const decidedTabs = this.tabs.filter((t) => Boolean(t.decision));
    if (decidedTabs.length === 0 || this.isLiveRunning) return;

    this.pauseReplay();
    this._clearRunningFlights();
    this._closeSheet();
    this.dockItems.clear();
    this.docks.forEach((d) => this.dockItems.set(d.key, []));

    const replayItems = decidedTabs.map((tab, idx) => this._wrapTabItem(tab, idx));
    const undecidedItems = this.tabs
      .filter((t) => !t.decision)
      .map((tab, idx) => this._wrapTabItem(tab, idx));

    this.replayQueue = [...replayItems];
    this.deck = [...replayItems, ...undecidedItems];
    this.isReplaying = true;
    this._renderDocks();
    this._renderDeck();
    this.playReplay();
  }

  playReplay() {
    if (this.isLiveRunning || this.replayQueue.length === 0) return;
    this.isReplaying = true;
    this._syncControls();
    this.onStateChange({ isPlaying: true });
    clearTimeout(this.stepTimer);
    if (!this.isBusy) {
      this.stepTimer = setTimeout(() => this._dealNextReplayCard({ singleStep: false }), 120);
    }
  }

  pauseReplay() {
    this.isReplaying = false;
    clearTimeout(this.stepTimer);
    this._syncControls();
    this.onStateChange({ isPlaying: false });
  }

  stepReplayOnce() {
    if (this.isLiveRunning) return;
    const decidedTabs = this.tabs.filter((t) => Boolean(t.decision));
    if (decidedTabs.length === 0) return;

    if (this.replayQueue.length === 0 && this.activeFlights === 0) {
      this.pauseReplay();
      this._clearRunningFlights();
      this._closeSheet();
      this.dockItems.clear();
      this.docks.forEach((d) => this.dockItems.set(d.key, []));
      const replayItems = decidedTabs.map((tab, idx) => this._wrapTabItem(tab, idx));
      const undecidedItems = this.tabs
        .filter((t) => !t.decision)
        .map((tab, idx) => this._wrapTabItem(tab, idx));
      this.replayQueue = [...replayItems];
      this.deck = [...replayItems, ...undecidedItems];
      this._renderDocks();
      this._renderDeck();
    }

    this.pauseReplay();
    if (!this.isBusy && this.replayQueue.length > 0) {
      this._dealNextReplayCard({ singleStep: true });
    }
  }

  _dealNextReplayCard({ singleStep = false } = {}) {
    if (this.isBusy || this.replayQueue.length === 0) return;
    const nextItem = this.replayQueue[0];
    const evalRes = this._extractRealDecisionInfo(nextItem.tab);
    if (!evalRes) {
      this.replayQueue.shift();
      return;
    }

    const frontEl = this.deckEl.querySelector('[data-slot="0"]');
    if (!frontEl) return;

    this.replayQueue.shift();
    this._animateDeckCardToDock(frontEl, nextItem, evalRes, {
      onLaunched: () => {
        if (!singleStep && this.isReplaying) {
          this._scheduleNextReplay();
        }
      }
    });
  }

  _scheduleNextReplay() {
    clearTimeout(this.stepTimer);
    if (!this.isReplaying) return;
    if (this.replayQueue.length === 0) {
      this.isReplaying = false;
      this._syncControls();
      return;
    }
    const gap = Math.max(100, Math.round(210 / this.speed));
    this.stepTimer = setTimeout(() => this._dealNextReplayCard({ singleStep: false }), gap);
  }

  _animateDeckCardToDock(frontEl, item, evalRes, { onLaunched } = {}) {
    this.isBusy = true;
    const dst = this._dockDef(evalRes.targetKey);
    const col = this._dockColor(dst);

    // 将真实概率条补充进当前卡片视图再起飞
    const probsWrap = frontEl.querySelector(".sort-card-probs");
    if (probsWrap) {
      probsWrap.innerHTML = this._buildProbBarsHtml(evalRes);
    }

    frontEl.classList.add("is-scanning", "is-evaluated");
    frontEl.style.borderColor = hexRgba(col, 0.56);

    const monoEl = frontEl.querySelector(".sort-card-mono");
    if (monoEl) {
      monoEl.style.background = hexRgba(col, this._isDark() ? 0.22 : 0.14);
      monoEl.style.color = col;
    }

    const stampEl = frontEl.querySelector(".sort-card-stamp");
    if (stampEl) {
      const pctLabel = evalRes.isManual ? "手动" : `${Math.round(evalRes.topProb * 100)}%`;
      stampEl.textContent = evalRes.isReview ? `待人工确认 · ${pctLabel}` : `${dst.label} · ${pctLabel}`;
      stampEl.style.background = hexRgba(col, this._isDark() ? 0.22 : 0.14);
      stampEl.style.color = col;
    }

    this._setAura(col);
    const dstDockEl = this.docksGridEl.querySelector(`[data-dock="${CSS.escape(evalRes.targetKey)}"]`);
    if (dstDockEl) dstDockEl.classList.add("is-attracting");

    const hold = Math.max(140, Math.round(260 / this.speed));
    this.evalTimer = setTimeout(() => {
      this._launchCardFlight(frontEl, item, evalRes, dst, col);
      onLaunched?.();
    }, hold);
  }

  _launchCardFlight(sourceEl, item, evalRes, dst, col) {
    const studioRect = this.studioEl.getBoundingClientRect();
    const sr = sourceEl.getBoundingClientRect();
    const dstDockEl = this.docksGridEl.querySelector(`[data-dock="${CSS.escape(evalRes.targetKey)}"]`);
    const dr = (dstDockEl || this.docksGridEl).getBoundingClientRect();

    const ghost = sourceEl.cloneNode(true);
    ghost.classList.add("sort-fly-card");
    ghost.style.left = `${sr.left - studioRect.left}px`;
    ghost.style.top = `${sr.top - studioRect.top}px`;
    ghost.style.width = `${sr.width}px`;
    ghost.style.height = `${sr.height}px`;
    ghost.style.transition = "none";
    ghost.style.borderColor = hexRgba(col, 0.70);
    this.flyLayerEl.appendChild(ghost);

    const idx = this.deck.findIndex((d) => d.id === item.id);
    if (idx >= 0) this.deck.splice(idx, 1);
    else this.deck.shift();
    this._renderDeck();

    const srcCx = sr.left + sr.width / 2;
    const srcCy = sr.top + sr.height / 2;
    const dstCx = dr.left + dr.width / 2;
    const dstCy = dr.top + Math.min(126, Math.max(82, dr.height * 0.58));
    const dx = dstCx - srcCx;
    const dy = dstCy - srcCy;
    const tiltZ = Math.max(-12, Math.min(12, dx * 0.018));
    const yawY = Math.max(-18, Math.min(18, -dx * 0.028));
    const duration = Math.max(250, Math.round(480 / this.speed));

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
      this._commitSettledItem(item, evalRes);
    };
  }

  _setAura(hex) {
    if (!this.auraEl) return;
    const alpha = this._isDark() ? 0.22 : 0.14;
    this.auraEl.style.background = `radial-gradient(ellipse at 50% 42%, ${hexRgba(hex, alpha)} 0%, ${hexRgba(hex, 0.05)} 46%, transparent 74%)`;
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

  _buildProbBarsHtml(evalRes) {
    if (!evalRes || !Array.isArray(evalRes.probs) || evalRes.probs.length === 0) {
      return `<div class="sort-card-pending-note">等待调用 AI 模型进行真实分类与价值评估</div>`;
    }
    const thPct = Math.round(this.threshold * 100);
    const reviewCol = this._dockColor(this._dockDef("__review__"));
    return evalRes.probs.slice(0, 2).map(([k, p]) => {
      const def = this._dockDef(k);
      const bc = p < this.threshold ? reviewCol : this._dockColor(def);
      return `
        <div class="sort-prob-row">
          <span class="sort-prob-label">${escHtml(def?.label || k)}</span>
          <div class="sort-prob-track">
            <div class="sort-prob-fill" style="--p:${p};background:${bc}"></div>
            <span class="sort-prob-th" style="left:${thPct}%"></span>
          </div>
          <span class="sort-prob-pct">${Math.round(p * 100)}%</span>
        </div>
      `;
    }).join("");
  }

  _buildCardInner(item, evalRes) {
    const hasDecision = Boolean(evalRes);
    const stampText = hasDecision
      ? (evalRes.isManual ? "手动归入" : `${Math.round(evalRes.topProb * 100)}%`)
      : "待 AI 决策";

    return `
      <div class="sort-card-sheen"></div>
      <div class="sort-card-top">
        <div class="sort-card-id-wrap">
          <span class="sort-card-mono">${escHtml(item.mono)}</span>
          <div class="sort-card-titles">
            <div class="sort-card-title">${escHtml(item.title)}</div>
            <div class="sort-card-domain">${escHtml(item.domain)}</div>
          </div>
        </div>
        <span class="sort-card-stamp">${escHtml(stampText)}</span>
      </div>
      <div class="sort-card-probs">${this._buildProbBarsHtml(evalRes)}</div>
    `;
  }

  _renderDeck() {
    this.deckCountEl.textContent = String(this.deck.length);
    const done = this._countDone();
    const rev = (this.dockItems.get("__review__") || []).length;
    const hasDecided = this.tabs.some((t) => Boolean(t.decision));

    if (this.deck.length === 0) {
      this.deckEl.replaceChildren();
      this.deckPillEl.style.opacity = "0";
      if (this.tabs.length === 0) {
        this.completeBadgeEl?.classList.remove("is-drift");
        this.completeBadgeEl?.classList.add("is-idle");
        if (this.completeBadgeEl) {
          this.completeBadgeEl.innerHTML =
            '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>';
        }
        this.completeTitleEl.textContent = "按步骤开始整理";
        this.completeSubEl.textContent = "1 收集标签 → 2 连 AI → 3 架构师定目录 → 4 实时分拣 → 5 保存";
        this.emptyScanBtn.classList.remove("hidden");
        this.emptyImportBtn.classList.remove("hidden");
        this.emptyEngineBtn?.classList.remove("hidden");
        if (this.emptyEngineBtn) {
          this.emptyEngineBtn.textContent = this.engineReady ? "2. AI 已就绪" : "2. 配置 AI";
        }
        this.completeReverifyBtn?.classList.add("hidden");
        this.completeReverifyReviewBtn?.classList.add("hidden");
        this.completeReplayBtn.classList.add("hidden");
      } else {
        this.completeBadgeEl?.classList.remove("is-idle");
        this.completeBadgeEl?.classList.toggle("is-drift", this.categoriesChanged);
        if (this.completeBadgeEl) {
          this.completeBadgeEl.innerHTML = this.categoriesChanged
            ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>'
            : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
        }
        this.emptyScanBtn.classList.add("hidden");
        this.emptyImportBtn.classList.add("hidden");
        this.emptyEngineBtn?.classList.add("hidden");

        if (this.categoriesChanged) {
          this.completeTitleEl.textContent = "分类目录已更新";
          this.completeSubEl.textContent = "可按最新目录与规则重新验证分拣，或先回放当前结果";
        } else {
          this.completeTitleEl.textContent = "本轮智能分拣已完成";
          this.completeSubEl.textContent = rev > 0
            ? `已自动归类 ${Math.max(0, done - rev)} 页 · 待人工确认 ${rev} 页`
            : `已精准归类全部 ${done} 个唯一网页`;
        }

        if (this.completeReverifyBtn) {
          this.completeReverifyBtn.classList.toggle("hidden", !hasDecided);
          this.completeReverifyBtn.textContent = !this.engineReady
            ? "2. 先配置 AI"
            : this.categoriesChanged
              ? "按新目录重分"
              : "重新验证分拣";
        }
        if (this.completeReverifyReviewBtn) {
          this.completeReverifyReviewBtn.classList.toggle("hidden", !(hasDecided && rev > 0));
          this.completeReverifyReviewBtn.textContent = `仅重验待确认 (${rev})`;
        }
        this.completeReplayBtn.classList.toggle("hidden", !hasDecided);
      }
      this.completeEl.classList.add("is-visible");
      return;
    }

    this.completeEl.classList.remove("is-visible");
    this.deckPillEl.style.opacity = "1";
    this.deckPillPrefixEl.textContent = this.isReplaying ? "回放中" : "待分类";

    const visible = this.deck.slice(0, 4);
    this.deckEl.innerHTML = visible.map((item, idx) => {
      const evalRes = this._extractRealDecisionInfo(item.tab);
      const evalCls = evalRes ? "is-evaluated" : "";
      return `
        <div class="sort-deck-card ${evalCls}" data-slot="${idx}" data-card-id="${escHtml(String(item.id))}">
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
        ? `<div class="sort-dock-empty">暂无归入</div>`
        : items.slice(0, 3).map((entry) => `
            <div class="sort-dock-item">
              <div class="sort-dock-item-left">
                <span class="sort-dock-item-mono">${escHtml(entry.item.mono)}</span>
                <span class="sort-dock-item-title">${escHtml(entry.item.title)}</span>
              </div>
              <span class="sort-dock-item-pct" style="color:${col}">${this._formatEntryBadge(entry)}</span>
            </div>
          `).join("") + (items.length > 3 ? `<div class="sort-dock-more">还有 ${items.length - 3} 项已收纳</div>` : "");

      return `
        <button type="button" class="sort-dock ${revCls} ${selCls}" data-dock="${escHtml(d.key)}" style="--sort-dock-accent:${hexRgba(col, 0.72)};--sort-dock-soft:${hexRgba(col, 0.34)}">
          <div class="sort-dock-ripple" aria-hidden="true"></div>
          <div class="sort-dock-head">
            <div class="sort-dock-title-wrap">
              <span class="sort-dock-icon" style="background:${iconBg};color:${col}">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d.icon}</svg>
              </span>
              <span class="sort-dock-name">${escHtml(d.label)}</span>
            </div>
            <span class="sort-dock-count">${items.length}</span>
          </div>
          <div class="sort-dock-stack" data-dock-stack="${escHtml(d.key)}">${stackHtml}</div>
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

    const countEl = dockEl.querySelector(".sort-dock-count");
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
        ? `<div class="sort-dock-empty">暂无归入</div>`
        : items.slice(0, 3).map((entry) => `
            <div class="sort-dock-item">
              <div class="sort-dock-item-left">
                <span class="sort-dock-item-mono">${escHtml(entry.item.mono)}</span>
                <span class="sort-dock-item-title">${escHtml(entry.item.title)}</span>
              </div>
              <span class="sort-dock-item-pct" style="color:${col}">${this._formatEntryBadge(entry)}</span>
            </div>
          `).join("") + (items.length > 3 ? `<div class="sort-dock-more">还有 ${items.length - 3} 项已收纳</div>` : "");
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
    const decidedTotal = this.tabs.filter((t) => Boolean(t.decision)).length;
    const undecidedTotal = total - decidedTotal;
    const rev = (this.dockItems.get("__review__") || []).length;
    const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
    const isLiveAnimating =
      this.isLiveRunning || (!this.isReplaying && (this.liveQueue.length > 0 || this.activeFlights > 0));

    if (this.progressBarEl) {
      this.progressBarEl.style.transform = `scaleX(${ratio})`;
    }

    if (isLiveAnimating) {
      this.progressEl.textContent = `实时分拣 ${done} / ${total}`;
    } else if (this.isReplaying || this.activeFlights > 0) {
      this.progressEl.textContent = `回放中 ${done} / ${decidedTotal}`;
    } else if (total === 0) {
      this.progressEl.textContent = "等待数据";
    } else if (decidedTotal === 0) {
      this.progressEl.textContent = `待分类 ${total} 页`;
    } else if (undecidedTotal > 0) {
      this.progressEl.textContent = `已决策 ${done} / ${total}`;
    } else if (rev > 0) {
      this.progressEl.textContent = `已完成 ${done} 页 · 待确认 ${rev} 项`;
    } else {
      this.progressEl.textContent = `已归类 ${done} 页`;
    }

    if (this.isLiveRunning) {
      this.toggleBtn.textContent = "暂停分类";
      this.toggleBtn.title = "暂停当前实时分拣";
      this.toggleBtn.disabled = false;
      if (this.replayBtn) {
        this.replayBtn.textContent = "回放";
        this.replayBtn.disabled = true;
      }
      this.stepBtn.disabled = true;
      this.resetBtn.disabled = true;
    } else if (this.isReplaying) {
      this.toggleBtn.textContent = "暂停回放";
      this.toggleBtn.title = "暂停当前回放动画";
      this.toggleBtn.disabled = false;
      if (this.replayBtn) {
        this.replayBtn.textContent = "暂停";
        this.replayBtn.disabled = false;
      }
      this.stepBtn.disabled = false;
      this.resetBtn.disabled = false;
    } else if (this.replayQueue.length > 0) {
      this.toggleBtn.textContent = "继续回放";
      this.toggleBtn.title = "继续播放剩余回放动画";
      this.toggleBtn.disabled = false;
      if (this.replayBtn) {
        this.replayBtn.textContent = "继续";
        this.replayBtn.disabled = false;
      }
      this.stepBtn.disabled = false;
      this.resetBtn.disabled = false;
    } else if (total === 0) {
      this.toggleBtn.textContent = "开始分类";
      this.toggleBtn.title = "请先第 1 步收集标签页";
      this.toggleBtn.disabled = true;
      if (this.replayBtn) {
        this.replayBtn.textContent = "回放";
        this.replayBtn.disabled = true;
      }
      this.stepBtn.disabled = true;
      this.resetBtn.disabled = true;
    } else if (undecidedTotal > 0) {
      if (!this.engineReady) {
        this.toggleBtn.textContent = "2. 先配置 AI";
        this.toggleBtn.title = "请先在顶部灵动岛「2 引擎」填写 API Key 或选择本地模型";
      } else {
        this.toggleBtn.textContent = decidedTotal > 0 ? "继续分类" : "开始分类";
        this.toggleBtn.title = decidedTotal > 0 ? "继续未完成的实时分类" : "按当前目录开始 AI 实时分拣";
      }
      this.toggleBtn.disabled = false;
      if (this.replayBtn) {
        this.replayBtn.textContent = "回放";
        this.replayBtn.disabled = decidedTotal === 0;
      }
      this.stepBtn.disabled = decidedTotal === 0;
      this.resetBtn.disabled = decidedTotal === 0;
    } else {
      if (!this.engineReady) {
        this.toggleBtn.textContent = "2. 先配置 AI";
        this.toggleBtn.title = "配置 AI 引擎后可重新验证分拣";
      } else {
        this.toggleBtn.textContent = this.categoriesChanged ? "按新目录重分" : "重新分拣";
        this.toggleBtn.title = "用当前目录与规则重新验证已收集网页（可在「4 分类」设置是否保留手动归类）";
      }
      this.toggleBtn.disabled = decidedTotal === 0;
      if (this.replayBtn) {
        this.replayBtn.textContent = "回放";
        this.replayBtn.disabled = decidedTotal === 0;
      }
      this.stepBtn.disabled = decidedTotal === 0;
      this.resetBtn.disabled = false;
    }

    if (!this.isLiveRunning && isLiveAnimating) {
      if (this.replayBtn) this.replayBtn.disabled = true;
      this.stepBtn.disabled = true;
    }
  }

  _launchRerouteJump(entry, fromKey, toKey) {
    if (fromKey === toKey) return;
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
    ghost.className = "sort-deck-card sort-fly-card is-evaluated";
    const startX = fr.left - studioRect.left + fr.width / 2 - 140;
    const startY = fr.top - studioRect.top + 38;
    ghost.style.left = `${startX}px`;
    ghost.style.top = `${startY}px`;
    ghost.style.width = "280px";
    ghost.style.height = "112px";
    ghost.style.borderColor = hexRgba(col, 0.72);
    ghost.innerHTML = `
      <div class="sort-card-top">
        <div class="sort-card-id-wrap">
          <span class="sort-card-mono" style="background:${hexRgba(col, 0.18)};color:${col}">${escHtml(entry.item.mono)}</span>
          <div class="sort-card-titles">
            <div class="sort-card-title">${escHtml(entry.item.title)}</div>
            <div class="sort-card-domain">${escHtml(entry.item.domain)}</div>
          </div>
        </div>
        <span class="sort-card-stamp" style="opacity:1;transform:scale(1);background:${hexRgba(col, 0.18)};color:${col}">归入 ${escHtml(dst.label)}</span>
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
      isReview: toKey === "__review__",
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
    if (this.insReverifyBtn) {
      const canReverifyDock = items.length > 0 && !this.isLiveRunning;
      this.insReverifyBtn.classList.toggle("hidden", !canReverifyDock);
      this.insReverifyBtn.textContent = this.engineReady ? `重验本组 (${items.length})` : "2. 先配置 AI";
    }
    if (this.insSplitBtn) {
      const canSplit = !d.isReview && d.key !== "other" && items.length >= 6 && !this.isLiveRunning;
      this.insSplitBtn.classList.toggle("hidden", !canSplit);
    }

    if (items.length === 0) {
      this.insListEl.innerHTML = `<div class="sort-ins-empty">该分类暂无已归入标签页</div>`;
      return;
    }

    const normalDocks = this.docks.filter((x) => !x.isReview);
    const frag = document.createDocumentFragment();

    for (const entry of items) {
      const row = document.createElement("div");
      row.className = "sort-ins-row";

      const main = document.createElement("div");
      main.className = "sort-ins-main";

      const titleBtn = document.createElement("button");
      titleBtn.type = "button";
      titleBtn.className = "sort-ins-title-btn";
      titleBtn.textContent = entry.item.title;
      titleBtn.title = "点击打开或跳转到该网页";
      titleBtn.addEventListener("click", () => this.onOpenTab(entry.item.tab));

      const urlDiv = document.createElement("div");
      urlDiv.className = "sort-ins-url";
      urlDiv.textContent = entry.item.domain;

      main.appendChild(titleBtn);
      main.appendChild(urlDiv);
      row.appendChild(main);

      const actionsWrap = document.createElement("div");
      actionsWrap.className = "sort-ins-actions";

      if (d.isReview) {
        const candidateKeys = (entry.evalRes?.probs || [])
          .map(([k]) => k)
          .filter((k) => k !== "other" && normalDocks.some((nd) => nd.key === k));
        const buttonsSource = candidateKeys.length > 0
          ? candidateKeys.slice(0, 2).map((k) => this._dockDef(k))
          : normalDocks.filter((nd) => nd.key !== "other").slice(0, 2);

        for (const dst of buttonsSource) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "btn btn-subtle btn-sm";
          btn.textContent = `归入 ${dst.label}`;
          btn.addEventListener("click", () => {
            this._closeSheet();
            this._launchRerouteJump(entry, d.key, dst.key);
            this.onManualAssign(entry.item.tab, dst.key);
          });
          actionsWrap.appendChild(btn);
        }
      } else {
        const pct = document.createElement("span");
        pct.className = "sort-ins-pct";
        pct.style.color = col;
        pct.textContent = this._formatEntryBadge(entry);
        actionsWrap.appendChild(pct);
      }

      const reverifyBtn = document.createElement("button");
      reverifyBtn.type = "button";
      reverifyBtn.className = "btn btn-ghost btn-sm sort-ins-reverify-btn";
      reverifyBtn.textContent = "重验";
      reverifyBtn.disabled = this.isLiveRunning;
      reverifyBtn.title = this.engineReady ? "用 AI 重新验证这一页" : "请先配置 AI 引擎";
      reverifyBtn.addEventListener("click", () => {
        this._closeSheet();
        if (!this.engineReady) {
          this.onRequestEngine();
        } else {
          this.onRequestReverifyTab(entry.item.tab);
        }
      });
      actionsWrap.appendChild(reverifyBtn);

      const select = document.createElement("select");
      select.className = "sort-ins-select";
      select.title = "改归到其他分类";
      for (const optDock of this.docks) {
        const opt = document.createElement("option");
        opt.value = optDock.key;
        opt.textContent = optDock.label;
        if (optDock.key === d.key) opt.selected = true;
        select.appendChild(opt);
      }
      select.addEventListener("change", () => {
        const toKey = select.value;
        if (!toKey || toKey === d.key) return;
        this._closeSheet();
        this._launchRerouteJump(entry, d.key, toKey);
        this.onManualAssign(entry.item.tab, toKey);
      });
      actionsWrap.appendChild(select);

      row.appendChild(actionsWrap);
      frag.appendChild(row);
    }

    this.insListEl.replaceChildren(frag);
  }
}
