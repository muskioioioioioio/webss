import {
  DEFAULT_CATEGORIES,
  TAB_GROUP_COLORS,
  normalizeCategories
} from "./categories.js";
import {
  VALUE_LABELS,
  classifyTabWithDecisionModel,
  testDecisionApiKey
} from "./decisions-api.js";
import {
  PROVIDER_PRESETS,
  buildTaxonomyPrompt,
  classifyBatchWithGenerativeProvider,
  detectProviderFromApiKey,
  generateTaxonomyWithProvider,
  parseManualTaxonomyJson,
  probeProviderAndRecommendModel
} from "./llm-providers.js";
import { scanAllChromeTabs } from "./scanner.js";
import {
  applyChromeTabGroups,
  buildMarkdownReport,
  buildNetscapeBookmarkHtml,
  closeDuplicateTabs,
  downloadTextFile,
  saveToChromeBookmarks
} from "./organizer.js";

const STORAGE_KEYS = {
  SETTINGS: "gdo_settings_v2",
  LEGACY_SETTINGS: "gdo_settings_v1",
  SESSION: "gdo_session_v1"
};

const PAGE_SIZE = 80;

const state = {
  providerId: "gemini",
  // 每个服务商独立保存 API Key / Base URL / 选中模型 / 已探测模型列表，切换服务商不丢失配置
  providerConfigs: {
    gemini: { apiKey: "", baseUrl: PROVIDER_PRESETS.gemini.baseUrl, model: PROVIDER_PRESETS.gemini.defaultGenModel, models: PROVIDER_PRESETS.gemini.fallbackModels },
    deepseek: { apiKey: "", baseUrl: PROVIDER_PRESETS.deepseek.baseUrl, model: PROVIDER_PRESETS.deepseek.defaultGenModel, models: PROVIDER_PRESETS.deepseek.fallbackModels },
    local_codex: { apiKey: "", baseUrl: PROVIDER_PRESETS.local_codex.baseUrl, model: PROVIDER_PRESETS.local_codex.defaultGenModel, models: PROVIDER_PRESETS.local_codex.fallbackModels },
    groq: { apiKey: "", baseUrl: PROVIDER_PRESETS.groq.baseUrl, model: PROVIDER_PRESETS.groq.defaultGenModel, models: PROVIDER_PRESETS.groq.fallbackModels },
    openrouter: { apiKey: "", baseUrl: PROVIDER_PRESETS.openrouter.baseUrl, model: PROVIDER_PRESETS.openrouter.defaultGenModel, models: PROVIDER_PRESETS.openrouter.fallbackModels },
    siliconflow: { apiKey: "", baseUrl: PROVIDER_PRESETS.siliconflow.baseUrl, model: PROVIDER_PRESETS.siliconflow.defaultGenModel, models: PROVIDER_PRESETS.siliconflow.fallbackModels },
    chrome_builtin: { apiKey: "", baseUrl: "", model: "gemini-nano", models: PROVIDER_PRESETS.chrome_builtin.fallbackModels },
    custom_openai: { apiKey: "", baseUrl: PROVIDER_PRESETS.custom_openai.baseUrl, model: PROVIDER_PRESETS.custom_openai.defaultGenModel, models: PROVIDER_PRESETS.custom_openai.fallbackModels }
  },
  classifyEngine: "gemini_decision", // "gemini_decision" | "active_provider_batch"
  confidenceThreshold: 0.7,
  concurrency: 2,
  categories: structuredClone(DEFAULT_CATEGORIES),
  tabs: [],
  scannedAt: null,
  windowCount: 0,
  totalInputTokens: 0,
  isRunning: false,
  abortController: null,
  activeFilter: "__all__",
  searchQuery: "",
  sortBy: "value_desc",
  page: 1
};

const el = {
  statTotal: document.getElementById("statTotal"),
  statUnique: document.getElementById("statUnique"),
  statDup: document.getElementById("statDup"),
  statDone: document.getElementById("statDone"),
  statTokens: document.getElementById("statTokens"),
  toast: document.getElementById("toast"),

  providerSelect: document.getElementById("providerSelect"),
  providerHelpLink: document.getElementById("providerHelpLink"),
  modelSelect: document.getElementById("modelSelect"),
  apiKeyRow: document.getElementById("apiKeyRow"),
  apiKeyLabel: document.getElementById("apiKeyLabel"),
  apiKeyInput: document.getElementById("apiKeyInput"),
  toggleKeyBtn: document.getElementById("toggleKeyBtn"),
  testKeyBtn: document.getElementById("testKeyBtn"),
  baseUrlRow: document.getElementById("baseUrlRow"),
  baseUrlLabel: document.getElementById("baseUrlLabel"),
  baseUrlInput: document.getElementById("baseUrlInput"),
  testLocalBtn: document.getElementById("testLocalBtn"),
  providerNoteBox: document.getElementById("providerNoteBox"),
  apiTestStatus: document.getElementById("apiTestStatus"),

  classifyEngineSelect: document.getElementById("classifyEngineSelect"),
  separateGeminiKeyBox: document.getElementById("separateGeminiKeyBox"),
  geminiDecisionKeyInput: document.getElementById("geminiDecisionKeyInput"),

  thresholdSlider: document.getElementById("thresholdSlider"),
  thresholdValue: document.getElementById("thresholdValue"),
  concurrencySelect: document.getElementById("concurrencySelect"),

  scanBtn: document.getElementById("scanBtn"),
  suggestCatsBtn: document.getElementById("suggestCatsBtn"),
  toggleWebGeminiBtn: document.getElementById("toggleWebGeminiBtn"),
  webGeminiSection: document.getElementById("webGeminiSection"),
  copyWebGeminiPromptBtn: document.getElementById("copyWebGeminiPromptBtn"),
  webGeminiReplyInput: document.getElementById("webGeminiReplyInput"),
  importWebGeminiCatsBtn: document.getElementById("importWebGeminiCatsBtn"),

  toggleCatsEditorBtn: document.getElementById("toggleCatsEditorBtn"),
  catCountBadge: document.getElementById("catCountBadge"),

  progressText: document.getElementById("progressText"),
  progressPercent: document.getElementById("progressPercent"),
  progressFill: document.getElementById("progressFill"),
  progressSub: document.getElementById("progressSub"),

  startClassifyBtn: document.getElementById("startClassifyBtn"),
  pauseClassifyBtn: document.getElementById("pauseClassifyBtn"),
  reclassifyAllBtn: document.getElementById("reclassifyAllBtn"),
  clearCacheBtn: document.getElementById("clearCacheBtn"),

  categoriesEditorSection: document.getElementById("categoriesEditorSection"),
  categoriesList: document.getElementById("categoriesList"),
  addCategoryBtn: document.getElementById("addCategoryBtn"),
  resetCategoriesBtn: document.getElementById("resetCategoriesBtn"),
  saveCategoriesBtn: document.getElementById("saveCategoriesBtn"),

  optDedup: document.getElementById("optDedup"),
  optCollapseGroups: document.getElementById("optCollapseGroups"),
  bookmarkParentSelect: document.getElementById("bookmarkParentSelect"),
  rootFolderNameInput: document.getElementById("rootFolderNameInput"),
  saveBookmarksBtn: document.getElementById("saveBookmarksBtn"),
  applyTabGroupsBtn: document.getElementById("applyTabGroupsBtn"),
  exportHtmlBtn: document.getElementById("exportHtmlBtn"),
  exportMdBtn: document.getElementById("exportMdBtn"),
  exportJsonBtn: document.getElementById("exportJsonBtn"),
  closeDuplicatesBtn: document.getElementById("closeDuplicatesBtn"),

  categoryNav: document.getElementById("categoryNav"),
  currentFilterTitle: document.getElementById("currentFilterTitle"),
  currentFilterCount: document.getElementById("currentFilterCount"),
  searchInput: document.getElementById("searchInput"),
  sortSelect: document.getElementById("sortSelect"),
  acceptAllSuggestionsBtn: document.getElementById("acceptAllSuggestionsBtn"),
  tabsList: document.getElementById("tabsList")
};

let toastTimer = null;
function showToast(message, type = "info", duration = 4000) {
  el.toast.textContent = message;
  el.toast.className = `toast ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.classList.add("hidden");
  }, duration);
}

function getCurrentProviderConfig() {
  const pid = state.providerId;
  const preset = PROVIDER_PRESETS[pid] || PROVIDER_PRESETS.gemini;
  if (!state.providerConfigs[pid]) {
    state.providerConfigs[pid] = {
      apiKey: "",
      baseUrl: preset.baseUrl,
      model: preset.defaultGenModel,
      models: preset.fallbackModels
    };
  }
  return {
    providerId: pid,
    ...state.providerConfigs[pid]
  };
}

async function saveSettings() {
  await chrome.storage.local.set({
    [STORAGE_KEYS.SETTINGS]: {
      providerId: state.providerId,
      providerConfigs: state.providerConfigs,
      classifyEngine: state.classifyEngine,
      confidenceThreshold: state.confidenceThreshold,
      concurrency: state.concurrency,
      categories: state.categories
    }
  });
}

async function saveSession() {
  await chrome.storage.local.set({
    [STORAGE_KEYS.SESSION]: {
      tabs: state.tabs,
      scannedAt: state.scannedAt,
      windowCount: state.windowCount,
      totalInputTokens: state.totalInputTokens
    }
  });
}

async function loadState() {
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.SETTINGS,
    STORAGE_KEYS.LEGACY_SETTINGS,
    STORAGE_KEYS.SESSION
  ]);

  const settings = data[STORAGE_KEYS.SETTINGS];
  const legacy = data[STORAGE_KEYS.LEGACY_SETTINGS];

  if (settings) {
    state.providerId = PROVIDER_PRESETS[settings.providerId] ? settings.providerId : "gemini";
    if (settings.providerConfigs && typeof settings.providerConfigs === "object") {
      for (const pid of Object.keys(PROVIDER_PRESETS)) {
        if (settings.providerConfigs[pid]) {
          state.providerConfigs[pid] = {
            ...state.providerConfigs[pid],
            ...settings.providerConfigs[pid]
          };
        }
      }
    }
    state.classifyEngine = settings.classifyEngine || "gemini_decision";
    state.confidenceThreshold = Number(settings.confidenceThreshold ?? 0.7);
    state.concurrency = Number(settings.concurrency ?? 2);
    if (Array.isArray(settings.categories) && settings.categories.length >= 2) {
      state.categories = normalizeCategories(settings.categories);
    }
  } else if (legacy) {
    // 平滑迁移 v1 配置
    if (legacy.apiKey) state.providerConfigs.gemini.apiKey = legacy.apiKey;
    state.confidenceThreshold = Number(legacy.confidenceThreshold ?? 0.7);
    state.concurrency = Number(legacy.concurrency ?? 2);
    if (Array.isArray(legacy.categories) && legacy.categories.length >= 2) {
      state.categories = normalizeCategories(legacy.categories);
    }
  }

  const session = data[STORAGE_KEYS.SESSION];
  if (session && Array.isArray(session.tabs)) {
    state.tabs = session.tabs;
    state.scannedAt = session.scannedAt || null;
    state.windowCount = session.windowCount || 0;
    state.totalInputTokens = session.totalInputTokens || 0;
  }

  el.thresholdSlider.value = String(state.confidenceThreshold);
  el.thresholdValue.textContent = state.confidenceThreshold.toFixed(2);
  el.concurrencySelect.value = String(state.concurrency);
  renderProviderControls();
}

/**
 * 同步渲染当前选中的服务商 UI、模型列表与混搭 Gemini Decision Key 输入框
 */
function renderProviderControls() {
  const pid = state.providerId;
  const preset = PROVIDER_PRESETS[pid];
  const cfg = getCurrentProviderConfig();

  el.providerSelect.value = pid;

  // 帮助链接
  if (preset.keyHelpUrl) {
    el.providerHelpLink.href = preset.keyHelpUrl;
    el.providerHelpLink.textContent = preset.keyHelpText;
    el.providerHelpLink.classList.remove("hidden");
  } else {
    el.providerHelpLink.classList.add("hidden");
  }

  // API Key 行与 Base URL 行显隐
  const needsKey = pid !== "local_codex" && pid !== "chrome_builtin";
  const needsBaseUrl = pid === "local_codex" || pid === "custom_openai";

  el.apiKeyRow.classList.toggle("hidden", !needsKey);
  el.baseUrlRow.classList.toggle("hidden", !needsBaseUrl && pid !== "chrome_builtin");

  if (pid === "chrome_builtin") {
    el.baseUrlLabel.textContent = "端侧模型状态检测（无需 API Key / 无需本地脚本）";
    el.baseUrlInput.value = "Chrome Built-in LanguageModel (Gemini Nano)";
    el.baseUrlInput.disabled = true;
    el.testLocalBtn.textContent = "检测端侧 AI 是否可用";
  } else {
    el.baseUrlLabel.textContent =
      pid === "local_codex"
        ? "本地 Codex 桥接地址（运行 local-codex-bridge 后默认即可）"
        : "OpenAI 兼容接口 Base URL（例如本地 Ollama: http://127.0.0.1:11434/v1）";
    el.baseUrlInput.disabled = false;
    el.baseUrlInput.value = cfg.baseUrl || preset.baseUrl;
    el.testLocalBtn.textContent = "检测连接 & 推荐模型";
  }

  el.apiKeyInput.placeholder = preset.keyPlaceholder;
  el.apiKeyInput.value = cfg.apiKey || "";
  el.providerNoteBox.textContent = preset.note;

  // 填充模型下拉框
  const models = Array.isArray(cfg.models) && cfg.models.length > 0 ? cfg.models : preset.fallbackModels;
  el.modelSelect.innerHTML = "";
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = m.label || m.id;
    el.modelSelect.appendChild(opt);
  }
  if (models.some((m) => m.id === cfg.model)) {
    el.modelSelect.value = cfg.model;
  } else if (models.length > 0) {
    el.modelSelect.value = models[0].id;
    state.providerConfigs[pid].model = models[0].id;
  }

  // 阶段二执行引擎联动
  el.classifyEngineSelect.value = state.classifyEngine;
  const showSeparateGeminiKey =
    state.classifyEngine === "gemini_decision" && pid !== "gemini";
  el.separateGeminiKeyBox.classList.toggle("hidden", !showSeparateGeminiKey);
  el.geminiDecisionKeyInput.value = state.providerConfigs.gemini.apiKey || "";
}

function getCategoryMap() {
  const map = new Map();
  for (const c of state.categories) {
    map.set(c.key, c);
  }
  return map;
}

function getUniqueTabs() {
  return state.tabs.filter((t) => !t.isDuplicate);
}

function syncDuplicateDecisions() {
  const primaryMap = new Map();
  for (const t of state.tabs) {
    if (!t.isDuplicate) {
      primaryMap.set(t.id, t);
    }
  }
  for (const t of state.tabs) {
    if (t.isDuplicate && t.duplicateOfId) {
      const primary = primaryMap.get(t.duplicateOfId);
      if (primary?.decision) {
        t.decision = structuredClone(primary.decision);
      }
    }
  }
}

function applyThresholdToExistingDecisions() {
  const th = state.confidenceThreshold;
  for (const t of state.tabs) {
    if (!t.decision || t.decision.manualOverride) continue;
    if (t.decision.status === "safety_blocked") continue;
    const needsReview =
      t.decision.predictedCategory === "other" ||
      t.decision.categoryConfidence < th;
    t.decision.needsReview = needsReview;
    t.decision.finalCategory = needsReview
      ? "__review__"
      : t.decision.predictedCategory;
  }
}

function renderStatsAndProgress() {
  const total = state.tabs.length;
  const uniqueTabs = getUniqueTabs();
  const uniqueCount = uniqueTabs.length;
  const dupCount = total - uniqueCount;
  const doneUnique = uniqueTabs.filter((t) => Boolean(t.decision)).length;
  const doneTotal = state.tabs.filter((t) => Boolean(t.decision)).length;

  el.statTotal.textContent = String(total);
  el.statUnique.textContent = String(uniqueCount);
  el.statDup.textContent = String(dupCount);
  el.statDone.textContent = String(doneTotal);
  el.statTokens.textContent = state.totalInputTokens.toLocaleString();
  el.catCountBadge.textContent = String(state.categories.length);

  const pct = uniqueCount > 0 ? Math.round((doneUnique / uniqueCount) * 100) : 0;
  el.progressFill.style.width = `${pct}%`;
  el.progressPercent.textContent = `${pct}%`;

  const usingDecisionApi = state.classifyEngine === "gemini_decision";
  const cfg = getCurrentProviderConfig();
  const engineLabel = usingDecisionApi
    ? "gemini-decision-1（原生决策模型）"
    : `${PROVIDER_PRESETS[state.providerId].name} · ${cfg.model}（批量打包模式）`;

  if (total === 0) {
    el.progressText.textContent = "等待扫描标签页...";
    el.progressSub.textContent = "提示：扫描只读，不会关闭或修改你的任何标签页。";
  } else if (state.isRunning) {
    el.progressText.textContent = `正在使用 ${engineLabel}：已完成 ${doneUnique} / ${uniqueCount} 个唯一网页...`;
    el.progressSub.textContent = `累计输入 ${state.totalInputTokens.toLocaleString()} tokens（随时可暂停，进度自动保存）`;
  } else if (doneUnique === uniqueCount && uniqueCount > 0) {
    el.progressText.textContent = `全部分类完成！（${uniqueCount} 个唯一网页，共覆盖 ${total} 个标签页）`;
    el.progressSub.textContent = `引擎：${engineLabel} · 累计输入 ${state.totalInputTokens.toLocaleString()} tokens`;
  } else if (doneUnique > 0) {
    el.progressText.textContent = `断点已保存：已完成 ${doneUnique} / ${uniqueCount} 个唯一网页`;
    el.progressSub.textContent = `当前引擎：${engineLabel}，可随时继续处理剩余页面。`;
  } else {
    el.progressText.textContent = `已扫描 ${state.windowCount} 个窗口共 ${total} 个标签页（去重后 ${uniqueCount} 个待分类）`;
    el.progressSub.textContent = `当前分类引擎：${engineLabel}`;
  }

  const hasTabs = total > 0;
  const hasAnyDecision = doneUnique > 0;

  el.suggestCatsBtn.disabled = !hasTabs || state.isRunning;
  el.startClassifyBtn.disabled = !hasTabs || state.isRunning;
  el.startClassifyBtn.textContent =
    doneUnique > 0 && doneUnique < uniqueCount
      ? "▶ 继续未完成的分类"
      : "⚡ 开始智能分类";
  el.pauseClassifyBtn.classList.toggle("hidden", !state.isRunning);
  el.reclassifyAllBtn.disabled = !hasAnyDecision || state.isRunning;

  el.saveBookmarksBtn.disabled = !hasTabs || state.isRunning;
  el.applyTabGroupsBtn.disabled = !hasAnyDecision || state.isRunning;
  el.exportHtmlBtn.disabled = !hasTabs;
  el.exportMdBtn.disabled = !hasTabs;
  el.exportJsonBtn.disabled = !hasTabs;
  el.closeDuplicatesBtn.disabled = dupCount === 0 || state.isRunning;
}

function renderCategoryNav() {
  if (state.tabs.length === 0) {
    el.categoryNav.innerHTML = `<div class="empty-nav">请先点击「扫描全部 Chrome 窗口标签页」</div>`;
    return;
  }

  const counts = {
    __all__: state.tabs.length,
    __review__: 0,
    __high_value__: 0,
    __duplicates__: 0,
    __temp__: 0,
    __unclassified__: 0
  };
  for (const c of state.categories) counts[c.key] = 0;

  for (const t of state.tabs) {
    if (t.isDuplicate) counts.__duplicates__ += 1;
    if (!t.decision) {
      counts.__unclassified__ += 1;
      continue;
    }
    const fc = t.decision.finalCategory;
    if (fc === "__review__") counts.__review__ += 1;
    else if (counts[fc] !== undefined) counts[fc] += 1;
    else counts.other = (counts.other || 0) + 1;

    if (t.decision.valueLevel === 3) counts.__high_value__ += 1;
    if (t.decision.likelyTemporary) counts.__temp__ += 1;
  }

  const navFragment = document.createDocumentFragment();
  function addNavButton(key, label, count, dotColor = null) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `nav-item ${state.activeFilter === key ? "active" : ""}`;
    btn.dataset.filter = key;

    const left = document.createElement("span");
    left.className = "nav-item-left";
    if (dotColor) {
      const dot = document.createElement("span");
      dot.className = `color-dot dot-${dotColor}`;
      left.appendChild(dot);
    }
    const text = document.createElement("span");
    text.className = "nav-item-label";
    text.textContent = label;
    left.appendChild(text);

    const badge = document.createElement("span");
    badge.className = "count-badge";
    badge.textContent = String(count);

    btn.appendChild(left);
    btn.appendChild(badge);
    btn.addEventListener("click", () => {
      state.activeFilter = key;
      state.page = 1;
      renderCategoryNav();
      renderTabsList();
    });
    navFragment.appendChild(btn);
  }

  addNavButton("__all__", "全部标签页", counts.__all__);
  addNavButton("__review__", "⚠️ 待人工确认", counts.__review__, "orange");
  addNavButton("__high_value__", "★ 核心高价值资产", counts.__high_value__, "purple");
  addNavButton("__duplicates__", "🔁 重复标签页", counts.__duplicates__, "cyan");
  addNavButton("__temp__", "⏳ 疑似临时/登录页", counts.__temp__, "yellow");
  if (counts.__unclassified__ > 0) {
    addNavButton("__unclassified__", "尚未分类", counts.__unclassified__, "grey");
  }

  const divider = document.createElement("div");
  divider.className = "nav-divider";
  navFragment.appendChild(divider);

  for (const c of state.categories) {
    addNavButton(c.key, c.label, counts[c.key] || 0, c.color || "blue");
  }

  el.categoryNav.innerHTML = "";
  el.categoryNav.appendChild(navFragment);
}

function getFilteredTabs() {
  const q = state.searchQuery.trim().toLowerCase();
  const filter = state.activeFilter;

  const list = state.tabs.filter((t) => {
    if (filter === "__review__") {
      if (t.decision?.finalCategory !== "__review__") return false;
    } else if (filter === "__high_value__") {
      if (t.decision?.valueLevel !== 3) return false;
    } else if (filter === "__duplicates__") {
      if (!t.isDuplicate && t.duplicateCount <= 1) return false;
    } else if (filter === "__temp__") {
      if (!t.decision?.likelyTemporary) return false;
    } else if (filter === "__unclassified__") {
      if (t.decision) return false;
    } else if (filter !== "__all__") {
      if (t.decision?.finalCategory !== filter) return false;
    }

    if (q) {
      const hay = `${t.title} ${t.domain} ${t.url}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (state.sortBy === "value_desc") {
    list.sort((a, b) => (b.decision?.valueScore ?? -1) - (a.decision?.valueScore ?? -1));
  } else if (state.sortBy === "conf_asc") {
    list.sort(
      (a, b) => (a.decision?.categoryConfidence ?? 2) - (b.decision?.categoryConfidence ?? 2)
    );
  } else if (state.sortBy === "conf_desc") {
    list.sort(
      (a, b) => (b.decision?.categoryConfidence ?? -1) - (a.decision?.categoryConfidence ?? -1)
    );
  } else if (state.sortBy === "window") {
    list.sort((a, b) => a.windowIndex - b.windowIndex || a.index - b.index);
  }

  return list;
}

function getFilterLabel(key) {
  const specials = {
    __all__: "全部标签页",
    __review__: "⚠️ 待人工确认（低置信度 / 兜底类）",
    __high_value__: "★ 核心高价值资产",
    __duplicates__: "🔁 重复标签页",
    __temp__: "⏳ 疑似临时 / 登录 / 报错页",
    __unclassified__: "尚未分类"
  };
  if (specials[key]) return specials[key];
  const cat = getCategoryMap().get(key);
  return cat ? cat.label : key;
}

function renderTabsList() {
  const filtered = getFilteredTabs();
  el.currentFilterTitle.textContent = getFilterLabel(state.activeFilter);
  el.currentFilterCount.textContent = String(filtered.length);

  el.acceptAllSuggestionsBtn.classList.toggle(
    "hidden",
    state.activeFilter !== "__review__" || filtered.length === 0
  );

  if (state.tabs.length === 0) {
    el.tabsList.innerHTML = `
      <div class="empty-state">
        <div class="empty-emoji">🗂️</div>
        <h3>准备就绪</h3>
        <p>点击左上角 <strong>「扫描全部 Chrome 窗口标签页」</strong>，即可开始智能梳理。</p>
      </div>`;
    return;
  }

  if (filtered.length === 0) {
    el.tabsList.innerHTML = `
      <div class="empty-state">
        <div class="empty-emoji">✨</div>
        <h3>当前筛选下没有标签页</h3>
        <p>切换左侧分类或清空搜索关键词试试。</p>
      </div>`;
    return;
  }

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  if (state.page > totalPages) state.page = totalPages;
  const start = (state.page - 1) * PAGE_SIZE;
  const pageItems = filtered.slice(start, start + PAGE_SIZE);

  const catMap = getCategoryMap();
  const frag = document.createDocumentFragment();

  for (const tab of pageItems) {
    const row = document.createElement("div");
    const isReview = tab.decision?.finalCategory === "__review__";
    row.className = `tab-row ${isReview ? "needs-review" : ""}`;

    const main = document.createElement("div");
    main.className = "tab-main";

    const icon = document.createElement("img");
    icon.className = "tab-favicon";
    icon.src = tab.favIconUrl || "icons/icon16.png";
    icon.alt = "";
    icon.addEventListener("error", () => {
      icon.src = "icons/icon16.png";
    });

    const info = document.createElement("div");
    info.className = "tab-info";

    const titleLine = document.createElement("div");
    titleLine.className = "tab-title-line";

    const titleBtn = document.createElement("button");
    titleBtn.type = "button";
    titleBtn.className = "tab-title-btn";
    titleBtn.title = "点击直接跳转到该 Chrome 标签页";
    titleBtn.textContent = tab.title || tab.url;
    titleBtn.addEventListener("click", async () => {
      try {
        await chrome.tabs.update(tab.chromeTabId, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
      } catch {
        await chrome.tabs.create({ url: tab.url });
      }
    });
    titleLine.appendChild(titleBtn);

    const urlDiv = document.createElement("div");
    urlDiv.className = "tab-url";
    urlDiv.textContent = tab.url;

    const badges = document.createElement("div");
    badges.className = "tab-badges";

    const winBadge = document.createElement("span");
    winBadge.className = "mini-badge";
    winBadge.textContent = `窗口 ${tab.windowIndex}${tab.discarded ? " · 休眠" : ""}`;
    badges.appendChild(winBadge);

    if (tab.existingGroupTitle) {
      const grpBadge = document.createElement("span");
      grpBadge.className = "mini-badge";
      grpBadge.textContent = `原分组：${tab.existingGroupTitle}`;
      badges.appendChild(grpBadge);
    }

    if (tab.isDuplicate) {
      const dupBadge = document.createElement("span");
      dupBadge.className = "mini-badge dup";
      dupBadge.textContent = "重复副本";
      badges.appendChild(dupBadge);
    } else if (tab.duplicateCount > 1) {
      const dupBadge = document.createElement("span");
      dupBadge.className = "mini-badge dup";
      dupBadge.textContent = `相同网址 ×${tab.duplicateCount}`;
      badges.appendChild(dupBadge);
    }

    if (tab.decision) {
      const confPct = Math.round(tab.decision.categoryConfidence * 100);
      const confBadge = document.createElement("span");
      confBadge.className = `mini-badge ${
        confPct >= 80 ? "conf-high" : confPct >= 60 ? "conf-mid" : "conf-low"
      }`;
      confBadge.textContent = tab.decision.manualOverride
        ? "已手动指定"
        : `置信度 ${confPct}%`;
      badges.appendChild(confBadge);

      const valBadge = document.createElement("span");
      valBadge.className = `mini-badge ${tab.decision.valueLevel === 3 ? "val-high" : ""}`;
      valBadge.textContent = `${VALUE_LABELS[tab.decision.valueLevel] || "参考"} · ${Number(
        tab.decision.valueScore
      ).toFixed(2)}`;
      badges.appendChild(valBadge);

      if (tab.decision.likelyTemporary) {
        const tempBadge = document.createElement("span");
        tempBadge.className = "mini-badge temp";
        tempBadge.textContent = `有效内容概率 ${Math.round(tab.decision.usefulProb * 100)}%`;
        badges.appendChild(tempBadge);
      }

      if (tab.decision.errorMessage) {
        const errBadge = document.createElement("span");
        errBadge.className = "mini-badge conf-low";
        errBadge.textContent = tab.decision.errorMessage;
        badges.appendChild(errBadge);
      }

      if (isReview && Array.isArray(tab.decision.topCandidates)) {
        for (const cand of tab.decision.topCandidates.slice(0, 2)) {
          if (cand.key === "other") continue;
          const cInfo = catMap.get(cand.key);
          if (!cInfo) continue;
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "candidate-chip";
          chip.textContent = `归入「${cInfo.label}」(${Math.round(cand.prob * 100)}%)`;
          chip.addEventListener("click", () => {
            manuallyAssignCategory(tab, cand.key);
          });
          badges.appendChild(chip);
        }
      }
    }

    info.appendChild(titleLine);
    info.appendChild(urlDiv);
    info.appendChild(badges);
    main.appendChild(icon);
    main.appendChild(info);

    const controls = document.createElement("div");
    controls.className = "tab-controls";

    const select = document.createElement("select");
    select.className = "tab-cat-select";
    select.title = "手动调整此标签页的归属分类";

    const optUn = document.createElement("option");
    optUn.value = "__unclassified__";
    optUn.textContent = "— 尚未分类 —";
    select.appendChild(optUn);

    const optRev = document.createElement("option");
    optRev.value = "__review__";
    optRev.textContent = "⚠️ 待人工确认";
    select.appendChild(optRev);

    for (const c of state.categories) {
      const opt = document.createElement("option");
      opt.value = c.key;
      opt.textContent = c.label;
      select.appendChild(opt);
    }

    select.value = tab.decision?.finalCategory || "__unclassified__";
    select.addEventListener("change", () => {
      manuallyAssignCategory(tab, select.value);
    });

    controls.appendChild(select);
    row.appendChild(main);
    row.appendChild(controls);
    frag.appendChild(row);
  }

  if (totalPages > 1) {
    const pager = document.createElement("div");
    pager.className = "pagination-bar";

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "btn btn-ghost btn-sm";
    prevBtn.textContent = "← 上一页";
    prevBtn.disabled = state.page <= 1;
    prevBtn.addEventListener("click", () => {
      state.page -= 1;
      renderTabsList();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

    const pageInfo = document.createElement("span");
    pageInfo.className = "micro-hint";
    pageInfo.textContent = `第 ${state.page} / ${totalPages} 页（共 ${filtered.length} 条）`;

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "btn btn-ghost btn-sm";
    nextBtn.textContent = "下一页 →";
    nextBtn.disabled = state.page >= totalPages;
    nextBtn.addEventListener("click", () => {
      state.page += 1;
      renderTabsList();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

    pager.appendChild(prevBtn);
    pager.appendChild(pageInfo);
    pager.appendChild(nextBtn);
    frag.appendChild(pager);
  }

  el.tabsList.innerHTML = "";
  el.tabsList.appendChild(frag);
}

async function manuallyAssignCategory(tab, newCategoryKey) {
  if (!tab.decision) {
    tab.decision = {
      predictedCategory: newCategoryKey,
      finalCategory: newCategoryKey,
      categoryConfidence: 1,
      topCandidates: [],
      valueScore: 2,
      valueLevel: 2,
      usefulProb: 0.9,
      usefulConfidence: 0.9,
      needsReview: newCategoryKey === "__review__",
      likelyTemporary: false,
      inputTokens: 0,
      status: "done",
      errorMessage: "",
      manualOverride: true
    };
  } else {
    tab.decision.finalCategory = newCategoryKey;
    tab.decision.needsReview = newCategoryKey === "__review__";
    tab.decision.manualOverride = true;
  }

  if (!tab.isDuplicate) {
    for (const other of state.tabs) {
      if (other.duplicateOfId === tab.id) {
        other.decision = structuredClone(tab.decision);
      }
    }
  }

  await saveSession();
  renderStatsAndProgress();
  renderCategoryNav();
  renderTabsList();
}

function renderCategoriesEditor() {
  const frag = document.createDocumentFragment();
  state.categories.forEach((cat, idx) => {
    const item = document.createElement("div");
    item.className = "cat-edit-item";
    item.dataset.index = String(idx);

    const top = document.createElement("div");
    top.className = "cat-edit-top";

    const labelInput = document.createElement("input");
    labelInput.type = "text";
    labelInput.value = cat.label;
    labelInput.placeholder = "分类名称（如：AI 与大模型）";
    labelInput.dataset.field = "label";

    const colorSelect = document.createElement("select");
    colorSelect.dataset.field = "color";
    for (const color of TAB_GROUP_COLORS) {
      const opt = document.createElement("option");
      opt.value = color;
      opt.textContent = color;
      if (color === cat.color) opt.selected = true;
      colorSelect.appendChild(opt);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn btn-ghost btn-sm";
    delBtn.textContent = "删除";
    delBtn.disabled = cat.key === "other";
    delBtn.addEventListener("click", () => {
      state.categories.splice(idx, 1);
      renderCategoriesEditor();
    });

    top.appendChild(labelInput);
    top.appendChild(colorSelect);
    top.appendChild(delBtn);

    const descInput = document.createElement("textarea");
    descInput.value = cat.description;
    descInput.placeholder = "判断标准描述（越具体，分类越精准）";
    descInput.dataset.field = "description";

    item.appendChild(top);
    item.appendChild(descInput);
    frag.appendChild(item);
  });

  el.categoriesList.innerHTML = "";
  el.categoriesList.appendChild(frag);
}

function readCategoriesFromEditor() {
  const cards = el.categoriesList.querySelectorAll(".cat-edit-item");
  const updated = [];
  cards.forEach((card, i) => {
    const prev = state.categories[i] || {};
    const label = card.querySelector('[data-field="label"]').value;
    const color = card.querySelector('[data-field="color"]').value;
    const description = card.querySelector('[data-field="description"]').value;
    updated.push({ key: prev.key || "", label, color, description });
  });
  return normalizeCategories(updated);
}

/**
 * 探测模型 & 测试连通（统一处理所有服务商 + Gemini Decision 1 实时连通测试）
 */
async function handleProbeAndTest() {
  const pid = state.providerId;
  const cfg = getCurrentProviderConfig();
  el.testKeyBtn.disabled = true;
  el.testLocalBtn.disabled = true;
  el.apiTestStatus.className = "hint-text";
  el.apiTestStatus.textContent = `正在探测 ${PROVIDER_PRESETS[pid].name} 并自动推荐最优模型...`;

  try {
    const probeRes = await probeProviderAndRecommendModel(pid, {
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl
    });

    state.providerConfigs[pid].models = probeRes.models;
    state.providerConfigs[pid].model = probeRes.recommendedModel;

    let extraMsg = "";
    if (pid === "gemini") {
      try {
        const decTest = await testDecisionApiKey(cfg.apiKey);
        extraMsg = ` | gemini-decision-1 实测响应 ${decTest.latencyMs}ms (0 output tokens)`;
      } catch (e) {
        extraMsg = ` | 注意：gemini-decision-1 测通异常 (${e.message})`;
      }
    }

    await saveSettings();
    renderProviderControls();
    renderStatsAndProgress();

    el.apiTestStatus.className = "hint-text ok";
    el.apiTestStatus.textContent = `${probeRes.message}${extraMsg}`;
    showToast(`✓ 已自动推荐最优模型：${probeRes.recommendedModel}`, "success", 4800);
  } catch (err) {
    el.apiTestStatus.className = "hint-text err";
    el.apiTestStatus.textContent = `✗ 探测失败：${err.message}`;
    showToast(err.message, "error", 6000);
  } finally {
    el.testKeyBtn.disabled = false;
    el.testLocalBtn.disabled = false;
  }
}

/**
 * 执行分类：
 * - 模式 A (gemini_decision)：使用 Google Gemini Decisions API (gemini-decision-1) 逐页校准概率决策
 * - 模式 B (active_provider_batch)：使用当前服务商（DeepSeek / 本地 Codex / Groq / OpenRouter / 硅基流动 / Chrome 内置 AI）每批 20~25 页打包分类
 */
async function runClassification() {
  const pending = getUniqueTabs().filter((t) => !t.decision);
  if (pending.length === 0) {
    showToast("所有唯一标签页都已完成分类！如需重跑请点击「清空结果重跑」。", "info");
    return;
  }

  const useDecisionApi = state.classifyEngine === "gemini_decision";
  if (useDecisionApi) {
    const geminiKey = (state.providerConfigs.gemini?.apiKey || "").trim();
    if (!geminiKey) {
      showToast("请先填写 Google AI Studio API Key（或在下方切换为当前服务商批量模式）", "error", 5000);
      return;
    }
  } else {
    const pid = state.providerId;
    const cfg = getCurrentProviderConfig();
    if (pid !== "local_codex" && pid !== "chrome_builtin" && pid !== "custom_openai" && !cfg.apiKey.trim()) {
      showToast(`请先填写 ${PROVIDER_PRESETS[pid].name} 的 API Key`, "error");
      return;
    }
  }

  state.isRunning = true;
  state.abortController = new AbortController();
  const signal = state.abortController.signal;
  renderStatsAndProgress();

  let fatalErrorMsg = "";

  try {
    if (useDecisionApi) {
      await runGeminiDecisionLoop(pending, signal, (msg) => (fatalErrorMsg = msg));
    } else {
      await runGenerativeBatchLoop(pending, signal, (msg) => (fatalErrorMsg = msg));
    }
  } finally {
    state.isRunning = false;
    state.abortController = null;
    await saveSession();
    renderStatsAndProgress();
    renderCategoryNav();
    renderTabsList();
  }

  if (fatalErrorMsg) {
    showToast(fatalErrorMsg, "error", 6500);
  } else if (signal.aborted) {
    showToast("已暂停分类，当前进度已自动保存到本地。", "warning");
  } else {
    showToast("🎉 全部标签页智能分类完成！请检查结果并一键收藏或分组。", "success", 5000);
  }
}

async function runGeminiDecisionLoop(pending, signal, onFatal) {
  const apiKey = state.providerConfigs.gemini.apiKey.trim();
  const concurrency = Math.max(1, Math.min(12, state.concurrency || 2));
  let cursor = 0;
  let completed = 0;
  let consecutiveErrors = 0;

  async function worker() {
    while (cursor < pending.length && !signal.aborted) {
      const tab = pending[cursor++];
      try {
        const decision = await classifyTabWithDecisionModel(
          tab,
          state.categories,
          apiKey,
          { confidenceThreshold: state.confidenceThreshold, signal }
        );
        tab.decision = decision;
        state.totalInputTokens += decision.inputTokens || 0;
        consecutiveErrors = 0;
        completed += 1;

        syncDuplicateDecisions();
        if (completed % 5 === 0) await saveSession();
        renderStatsAndProgress();
        if (completed % 3 === 0 || cursor >= pending.length) {
          renderCategoryNav();
          renderTabsList();
        }
      } catch (err) {
        if (err.name === "AbortError") break;
        if (err.status === 401 || err.status === 403) {
          onFatal(`Gemini API Key 认证失败：${err.message}`);
          state.abortController.abort();
          break;
        }
        consecutiveErrors += 1;
        tab.decision = {
          predictedCategory: "other",
          finalCategory: "__review__",
          categoryConfidence: 0,
          topCandidates: [],
          valueScore: 1,
          valueLevel: 1,
          usefulProb: 0.5,
          usefulConfidence: 0.5,
          needsReview: true,
          likelyTemporary: false,
          inputTokens: 0,
          status: "error",
          errorMessage: err.message.slice(0, 90)
        };
        syncDuplicateDecisions();
        renderStatsAndProgress();
        if (consecutiveErrors >= 5) {
          onFatal(`连续 5 次请求失败，已自动暂停：${err.message}`);
          state.abortController.abort();
          break;
        }
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, pending.length) }, () => worker())
  );
}

async function runGenerativeBatchLoop(pending, signal, onFatal) {
  const pid = state.providerId;
  const preset = PROVIDER_PRESETS[pid];
  const cfg = getCurrentProviderConfig();
  const batchSize = preset.batchSize || 20;

  // 将待分类列表切成每批 20~25 个标签页
  const batches = [];
  for (let i = 0; i < pending.length; i += batchSize) {
    batches.push(pending.slice(i, i + batchSize));
  }

  // 本地 Codex / 端侧 AI 强制单并发，云端 API 按用户并发上限跑
  const maxConc =
    pid === "local_codex" || pid === "chrome_builtin"
      ? 1
      : Math.max(1, Math.min(5, state.concurrency || 2));

  let cursor = 0;
  let consecutiveErrors = 0;

  async function worker() {
    while (cursor < batches.length && !signal.aborted) {
      const batch = batches[cursor++];
      try {
        const decisions = await classifyBatchWithGenerativeProvider(
          batch,
          state.categories,
          cfg,
          { confidenceThreshold: state.confidenceThreshold, signal }
        );
        for (let i = 0; i < batch.length; i++) {
          batch[i].decision = decisions[i];
          state.totalInputTokens += decisions[i].inputTokens || 0;
        }
        consecutiveErrors = 0;
        syncDuplicateDecisions();
        await saveSession();
        renderStatsAndProgress();
        renderCategoryNav();
        renderTabsList();
      } catch (err) {
        if (err.name === "AbortError") break;
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          onFatal(`批量分类连续出错，已暂停：${err.message}`);
          state.abortController.abort();
          break;
        }
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(maxConc, batches.length) }, () => worker())
  );
}

function bindEvents() {
  // 切换服务商
  el.providerSelect.addEventListener("change", async () => {
    state.providerId = el.providerSelect.value;
    const preset = PROVIDER_PRESETS[state.providerId];
    // 如果切换为非 Gemini 且尚未填写 Gemini Key，则自动切为当前服务商批量模式，开箱即用
    if (state.providerId === "gemini") {
      state.classifyEngine = "gemini_decision";
    } else if (!state.providerConfigs.gemini?.apiKey) {
      state.classifyEngine = "active_provider_batch";
    }
    if (preset.defaultConcurrency) {
      state.concurrency = preset.defaultConcurrency;
      el.concurrencySelect.value = String(state.concurrency);
    }
    await saveSettings();
    renderProviderControls();
    renderStatsAndProgress();
  });

  // 切换模型
  el.modelSelect.addEventListener("change", async () => {
    state.providerConfigs[state.providerId].model = el.modelSelect.value;
    await saveSettings();
    renderStatsAndProgress();
  });

  // 粘贴 API Key 自动识别厂商！
  el.apiKeyInput.addEventListener("input", async () => {
    const val = el.apiKeyInput.value.trim();
    const detected = detectProviderFromApiKey(val);

    // 若用户输入的新前缀明确指向另一个厂商（且不是同为 sk- 的硅基流动/自定义），自动切换
    if (
      detected &&
      detected.providerId !== state.providerId &&
      !(detected.providerId === "deepseek" && (state.providerId === "siliconflow" || state.providerId === "custom_openai"))
    ) {
      state.providerId = detected.providerId;
      state.providerConfigs[state.providerId].apiKey = val;
      state.classifyEngine =
        state.providerId === "gemini" ? "gemini_decision" : "active_provider_batch";
      await saveSettings();
      renderProviderControls();
      renderStatsAndProgress();
      showToast(detected.reason, "info", 4200);
      return;
    }

    state.providerConfigs[state.providerId].apiKey = val;
    await saveSettings();
  });

  el.baseUrlInput.addEventListener("input", async () => {
    state.providerConfigs[state.providerId].baseUrl = el.baseUrlInput.value.trim();
    await saveSettings();
  });

  el.geminiDecisionKeyInput.addEventListener("input", async () => {
    state.providerConfigs.gemini.apiKey = el.geminiDecisionKeyInput.value.trim();
    await saveSettings();
  });

  el.classifyEngineSelect.addEventListener("change", async () => {
    state.classifyEngine = el.classifyEngineSelect.value;
    await saveSettings();
    renderProviderControls();
    renderStatsAndProgress();
  });

  el.toggleKeyBtn.addEventListener("click", () => {
    const isPwd = el.apiKeyInput.type === "password";
    el.apiKeyInput.type = isPwd ? "text" : "password";
    el.toggleKeyBtn.textContent = isPwd ? "隐藏" : "显示";
  });

  el.testKeyBtn.addEventListener("click", handleProbeAndTest);
  el.testLocalBtn.addEventListener("click", handleProbeAndTest);

  el.thresholdSlider.addEventListener("input", async () => {
    state.confidenceThreshold = Number(el.thresholdSlider.value);
    el.thresholdValue.textContent = state.confidenceThreshold.toFixed(2);
    applyThresholdToExistingDecisions();
    await Promise.all([saveSettings(), saveSession()]);
    renderCategoryNav();
    renderTabsList();
  });

  el.concurrencySelect.addEventListener("change", async () => {
    state.concurrency = Number(el.concurrencySelect.value);
    await saveSettings();
  });

  // 扫描 Chrome 标签页
  el.scanBtn.addEventListener("click", async () => {
    el.scanBtn.disabled = true;
    try {
      const prevByUrl = new Map();
      for (const old of state.tabs) {
        if (old.decision && old.decision.status === "done") {
          prevByUrl.set(old.cleanUrl, old.decision);
        }
      }

      const scan = await scanAllChromeTabs();
      let reusedCount = 0;
      for (const t of scan.tabs) {
        if (prevByUrl.has(t.cleanUrl)) {
          t.decision = structuredClone(prevByUrl.get(t.cleanUrl));
          reusedCount += 1;
        }
      }

      state.tabs = scan.tabs;
      state.scannedAt = scan.scannedAt;
      state.windowCount = scan.windowCount;
      state.activeFilter = "__all__";
      state.page = 1;

      await saveSession();
      renderStatsAndProgress();
      renderCategoryNav();
      renderTabsList();

      showToast(
        `扫描完成：共 ${scan.windowCount} 个窗口、${scan.totalScanned} 个标签页（去重后 ${scan.uniqueCount} 个${
          reusedCount > 0 ? `，自动复用 ${reusedCount} 条历史分类` : ""
        }）。`,
        "success",
        4800
      );
    } catch (err) {
      showToast(`扫描失败：${err.message}`, "error");
    } finally {
      el.scanBtn.disabled = false;
    }
  });

  // AI 自动定制分类目录（支持所有已选引擎：Gemini Free / DeepSeek / 本地 Codex / Groq / OpenRouter / 硅基流动 / Chrome 内置 AI）
  el.suggestCatsBtn.addEventListener("click", async () => {
    const cfg = getCurrentProviderConfig();
    el.suggestCatsBtn.disabled = true;
    const prevText = el.suggestCatsBtn.textContent;
    el.suggestCatsBtn.textContent = `⏳ 正在用 ${PROVIDER_PRESETS[state.providerId].name} 规划目录...`;
    try {
      const suggested = await generateTaxonomyWithProvider(getUniqueTabs(), cfg);
      state.categories = suggested;
      await saveSettings();
      renderCategoriesEditor();
      el.categoriesEditorSection.classList.remove("hidden");
      renderStatsAndProgress();
      renderCategoryNav();
      showToast(
        `✨ 已用 ${cfg.model} 为你的 ${getUniqueTabs().length} 个网页定制 ${suggested.length} 个分类目录！`,
        "success",
        5500
      );
    } catch (err) {
      showToast(err.message, "error", 6000);
    } finally {
      el.suggestCatsBtn.textContent = prevText;
      el.suggestCatsBtn.disabled = false;
    }
  });

  // 网页版 Gemini / 右上角 Ask Gemini 剪贴板零风控协作
  el.toggleWebGeminiBtn.addEventListener("click", () => {
    el.webGeminiSection.classList.toggle("hidden");
  });

  el.copyWebGeminiPromptBtn.addEventListener("click", async () => {
    if (state.tabs.length === 0) {
      showToast("请先点击「扫描全部 Chrome 窗口标签页」", "warning");
      return;
    }
    const prompt = buildTaxonomyPrompt(getUniqueTabs());
    await navigator.clipboard.writeText(prompt);
    showToast(
      "📋 已复制提示词！现在可直接粘贴到网页版 Gemini 或 Chrome 右上角「问问 Gemini」，再把回复贴回下方。",
      "success",
      5500
    );
  });

  el.importWebGeminiCatsBtn.addEventListener("click", async () => {
    try {
      const cats = parseManualTaxonomyJson(el.webGeminiReplyInput.value);
      state.categories = cats;
      await saveSettings();
      renderCategoriesEditor();
      el.categoriesEditorSection.classList.remove("hidden");
      renderStatsAndProgress();
      renderCategoryNav();
      showToast(`✓ 已成功导入 ${cats.length} 个定制分类目录！接下来直接点击「开始智能分类」即可。`, "success", 5000);
    } catch (err) {
      showToast(`导入失败：${err.message}`, "error", 5500);
    }
  });

  // 分类编辑器交互
  el.toggleCatsEditorBtn.addEventListener("click", () => {
    const isHidden = el.categoriesEditorSection.classList.contains("hidden");
    if (isHidden) renderCategoriesEditor();
    el.categoriesEditorSection.classList.toggle("hidden");
  });

  el.addCategoryBtn.addEventListener("click", () => {
    state.categories = readCategoriesFromEditor();
    const otherIdx = state.categories.findIndex((c) => c.key === "other");
    const newItem = {
      key: `custom_${Date.now().toString(36)}`,
      label: "新分类",
      color: TAB_GROUP_COLORS[state.categories.length % TAB_GROUP_COLORS.length],
      description: "请描述该分类涵盖的网站类型与主题特征。"
    };
    if (otherIdx >= 0) state.categories.splice(otherIdx, 0, newItem);
    else state.categories.push(newItem);
    renderCategoriesEditor();
  });

  el.resetCategoriesBtn.addEventListener("click", async () => {
    state.categories = structuredClone(DEFAULT_CATEGORIES);
    await saveSettings();
    renderCategoriesEditor();
    renderStatsAndProgress();
    renderCategoryNav();
    showToast("已恢复默认分类目录", "info");
  });

  el.saveCategoriesBtn.addEventListener("click", async () => {
    state.categories = readCategoriesFromEditor();
    await saveSettings();
    renderCategoriesEditor();
    renderStatsAndProgress();
    renderCategoryNav();
    renderTabsList();
    showToast(`已保存 ${state.categories.length} 个分类目录`, "success");
  });

  el.startClassifyBtn.addEventListener("click", runClassification);
  el.pauseClassifyBtn.addEventListener("click", () => state.abortController?.abort());

  el.reclassifyAllBtn.addEventListener("click", async () => {
    if (!confirm("确定清空所有已生成的分类结果并重新跑一遍吗？（不会影响你的任何标签页）")) return;
    for (const t of state.tabs) t.decision = null;
    state.totalInputTokens = 0;
    await saveSession();
    renderStatsAndProgress();
    renderCategoryNav();
    renderTabsList();
    showToast("已清空分类结果，可重新开始分类。", "info");
  });

  el.clearCacheBtn.addEventListener("click", async () => {
    if (!confirm("确定清空工作台缓存？（不会删除你的 API Key、分类目录或浏览器标签页）")) return;
    state.tabs = [];
    state.scannedAt = null;
    state.windowCount = 0;
    state.totalInputTokens = 0;
    state.activeFilter = "__all__";
    await chrome.storage.local.remove(STORAGE_KEYS.SESSION);
    renderStatsAndProgress();
    renderCategoryNav();
    renderTabsList();
    showToast("工作台缓存已清空", "info");
  });

  el.searchInput.addEventListener("input", () => {
    state.searchQuery = el.searchInput.value;
    state.page = 1;
    renderTabsList();
  });

  el.sortSelect.addEventListener("change", () => {
    state.sortBy = el.sortSelect.value;
    state.page = 1;
    renderTabsList();
  });

  el.acceptAllSuggestionsBtn.addEventListener("click", async () => {
    let accepted = 0;
    for (const t of state.tabs) {
      if (t.decision?.finalCategory === "__review__") {
        const best = t.decision.topCandidates?.find((c) => c.key !== "other");
        if (best) {
          t.decision.finalCategory = best.key;
          t.decision.needsReview = false;
          t.decision.manualOverride = true;
          accepted += 1;
        }
      }
    }
    await saveSession();
    renderStatsAndProgress();
    renderCategoryNav();
    renderTabsList();
    showToast(`已采纳 ${accepted} 个标签页的 AI 首选建议`, "success");
  });

  el.saveBookmarksBtn.addEventListener("click", async () => {
    el.saveBookmarksBtn.disabled = true;
    try {
      const res = await saveToChromeBookmarks(state.tabs, state.categories, {
        parentId: el.bookmarkParentSelect.value,
        rootFolderName: el.rootFolderNameInput.value,
        deduplicate: el.optDedup.checked
      });
      showToast(
        `🔖 已创建书签文件夹「${res.rootFolderTitle}」：共 ${res.createdFolders} 个子目录、${res.createdBookmarks} 条书签！`,
        "success",
        6500
      );
    } catch (err) {
      showToast(`保存书签失败：${err.message}`, "error");
    } finally {
      el.saveBookmarksBtn.disabled = false;
    }
  });

  el.applyTabGroupsBtn.addEventListener("click", async () => {
    el.applyTabGroupsBtn.disabled = true;
    try {
      const res = await applyChromeTabGroups(state.tabs, state.categories, {
        collapseGroups: el.optCollapseGroups.checked
      });
      showToast(
        `🎨 分组完成：已将 ${res.groupedTabsCount} 个标签页归入 ${res.createdGroupsCount} 个彩色标签组！`,
        "success",
        5500
      );
    } catch (err) {
      showToast(`创建标签页分组失败：${err.message}`, "error");
    } finally {
      el.applyTabGroupsBtn.disabled = false;
    }
  });

  el.exportHtmlBtn.addEventListener("click", () => {
    const html = buildNetscapeBookmarkHtml(state.tabs, state.categories, {
      deduplicate: el.optDedup.checked
    });
    downloadTextFile(
      `chrome_bookmarks_gemini_${new Date().toISOString().slice(0, 10)}.html`,
      html,
      "text/html;charset=utf-8"
    );
    showToast("已导出标准书签 HTML，可直接导入任意浏览器！", "success");
  });

  el.exportMdBtn.addEventListener("click", () => {
    const md = buildMarkdownReport(state.tabs, state.categories, {
      deduplicate: el.optDedup.checked
    });
    downloadTextFile(
      `chrome_tabs_report_${new Date().toISOString().slice(0, 10)}.md`,
      md,
      "text/markdown;charset=utf-8"
    );
    showToast("已导出 Markdown 梳理报告", "success");
  });

  el.exportJsonBtn.addEventListener("click", () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      provider: state.providerId,
      classifyEngine: state.classifyEngine,
      categories: state.categories,
      tabs: state.tabs
    };
    downloadTextFile(
      `chrome_tabs_backup_${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify(payload, null, 2),
      "application/json;charset=utf-8"
    );
    showToast("已导出完整 JSON 备份", "success");
  });

  el.closeDuplicatesBtn.addEventListener("click", async () => {
    const dupCount = state.tabs.filter((t) => t.isDuplicate && !t.pinned).length;
    if (dupCount === 0) return;
    if (
      !confirm(
        `确认仅关闭 ${dupCount} 个完全重复的副本标签页吗？\n\n每个网址都会保留 1 个主标签页，且不会关闭任何固定（Pinned）标签页。`
      )
    ) {
      return;
    }
    try {
      const closed = await closeDuplicateTabs(state.tabs);
      state.tabs = state.tabs.filter((t) => !t.isDuplicate || t.pinned);
      for (const t of state.tabs) t.duplicateCount = 1;
      await saveSession();
      renderStatsAndProgress();
      renderCategoryNav();
      renderTabsList();
      showToast(`🧹 已安全关闭 ${closed} 个重复标签页，所有主页面均完好保留！`, "success");
    } catch (err) {
      showToast(`关闭重复标签页失败：${err.message}`, "error");
    }
  });
}

async function init() {
  await loadState();
  bindEvents();
  renderStatsAndProgress();
  renderCategoryNav();
  renderTabsList();
}

init();
