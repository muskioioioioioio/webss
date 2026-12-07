import {
  DEFAULT_CATEGORIES,
  SUBCATEGORY_SPLIT_MIN_TABS,
  SUBCATEGORY_SPLIT_RECOMMENDED_THRESHOLD,
  TAB_GROUP_COLORS,
  normalizeCategories
} from "./categories.js";
import {
  VALUE_LABELS,
  classifyTabSubcategoryWithDecisionModel,
  classifyTabWithDecisionModel,
  testDecisionApiKey
} from "./decisions-api.js";
import {
  PROVIDER_PRESETS,
  buildTaxonomyPrompt,
  callGenerativeChat,
  classifyBatchWithGenerativeProvider,
  classifySubcategoryBatchWithGenerativeProvider,
  detectProviderFromApiKey,
  generateSubcategoriesWithProvider,
  generateTaxonomyWithProvider,
  parseManualTaxonomyJson,
  probeProviderAndRecommendModel
} from "./llm-providers.js";
import { scanAllChromeTabs } from "./scanner.js";
import {
  getSourceStats,
  mergeTabCollections,
  parseImportFileContent,
  recomputeDuplicatesAndSources,
  removeTabsBySource
} from "./importer.js";
import {
  ARCHITECT_PROMPT_PRESETS,
  DECISION_MODEL_GUIDE,
  NAMING_STYLES,
  TAXONOMY_METHODOLOGIES,
  buildArchitectMessages,
  buildSingleTurnClipboardPrompt,
  diffCategories,
  getMethodologyById,
  getNamingStyleById,
  parseArchitectResponse
} from "./taxonomy-architect.js";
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
  SESSION: "gdo_session_v1",
  ARCHITECT: "gdo_architect_v1"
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
  currentSourceLabel: "Chrome-当前",
  methodologyId: "balanced_panorama",
  namingStyleId: "numbered_emoji",
  architectChat: [],
  architectBusy: false,
  previousCategoriesBackup: null,
  categories: normalizeCategories(structuredClone(DEFAULT_CATEGORIES)),
  tabs: [],
  scannedAt: null,
  windowCount: 0,
  totalInputTokens: 0,
  isRunning: false,
  runningLabel: "",
  splitProgress: null, // { categoryLabel, done, total }
  abortController: null,
  activeFilter: "__all__",
  activeSourceFilter: "__all__",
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
  toggleArchitectBtn: document.getElementById("toggleArchitectBtn"),
  architectSection: document.getElementById("architectSection"),
  toggleDecisionGuideBtn: document.getElementById("toggleDecisionGuideBtn"),
  undoArchitectApplyBtn: document.getElementById("undoArchitectApplyBtn"),
  clearArchitectChatBtn: document.getElementById("clearArchitectChatBtn"),
  decisionGuideBox: document.getElementById("decisionGuideBox"),
  methodologySelect: document.getElementById("methodologySelect"),
  namingStyleSelect: document.getElementById("namingStyleSelect"),
  applyMethodologyBtn: document.getElementById("applyMethodologyBtn"),
  askMethodologyBtn: document.getElementById("askMethodologyBtn"),
  methodologyHint: document.getElementById("methodologyHint"),
  architectChatLog: document.getElementById("architectChatLog"),
  architectPromptChips: document.getElementById("architectPromptChips"),
  architectInput: document.getElementById("architectInput"),
  sendArchitectBtn: document.getElementById("sendArchitectBtn"),
  copyArchitectPromptBtn: document.getElementById("copyArchitectPromptBtn"),
  architectStatusHint: document.getElementById("architectStatusHint"),

  toggleImportBtn: document.getElementById("toggleImportBtn"),
  importSection: document.getElementById("importSection"),
  optReuseImportedDecisions: document.getElementById("optReuseImportedDecisions"),
  currentSourceLabelInput: document.getElementById("currentSourceLabelInput"),
  importSourceLabelInput: document.getElementById("importSourceLabelInput"),
  importDropzone: document.getElementById("importDropzone"),
  importFileInput: document.getElementById("importFileInput"),
  chooseImportFilesBtn: document.getElementById("chooseImportFilesBtn"),
  sourcesSummaryBar: document.getElementById("sourcesSummaryBar"),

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
  optSourcePrefix: document.getElementById("optSourcePrefix"),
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
  splitCategoryBtn: document.getElementById("splitCategoryBtn"),
  clearSubcategoriesBtn: document.getElementById("clearSubcategoriesBtn"),
  splitBanner: document.getElementById("splitBanner"),
  sourceFilterSelect: document.getElementById("sourceFilterSelect"),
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

function parseActiveFilter(filter) {
  if (typeof filter === "string" && filter.startsWith("sub::")) {
    const rest = filter.slice(5);
    const sep = rest.indexOf("::");
    if (sep > 0) {
      return {
        type: "subcategory",
        categoryKey: rest.slice(0, sep),
        subcategoryKey: rest.slice(sep + 2)
      };
    }
  }
  const specials = new Set([
    "__all__",
    "__review__",
    "__high_value__",
    "__duplicates__",
    "__temp__",
    "__unclassified__"
  ]);
  if (specials.has(filter)) {
    return { type: "special", key: filter };
  }
  return { type: "category", categoryKey: filter };
}

function tabMatchesSourceFilter(tab, sourceFilter = state.activeSourceFilter) {
  if (!sourceFilter || sourceFilter === "__all__") return true;
  if (tab.sourceLabel === sourceFilter) return true;
  if (Array.isArray(tab.sources) && tab.sources.includes(sourceFilter)) return true;
  return false;
}

function shouldIncludeSourcePrefix() {
  if (!el.optSourcePrefix?.checked) return false;
  const stats = getSourceStats(state.tabs);
  return stats.length > 1 || state.tabs.some((t) => t.isExternal);
}

async function saveSettings() {
  await chrome.storage.local.set({
    [STORAGE_KEYS.SETTINGS]: {
      providerId: state.providerId,
      providerConfigs: state.providerConfigs,
      classifyEngine: state.classifyEngine,
      confidenceThreshold: state.confidenceThreshold,
      concurrency: state.concurrency,
      currentSourceLabel: state.currentSourceLabel,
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

async function saveArchitectState() {
  await chrome.storage.local.set({
    [STORAGE_KEYS.ARCHITECT]: {
      methodologyId: state.methodologyId,
      namingStyleId: state.namingStyleId,
      chat: state.architectChat.slice(-24)
    }
  });
}

async function loadState() {
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.SETTINGS,
    STORAGE_KEYS.LEGACY_SETTINGS,
    STORAGE_KEYS.SESSION,
    STORAGE_KEYS.ARCHITECT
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
    state.currentSourceLabel = String(settings.currentSourceLabel || "Chrome-当前").trim() || "Chrome-当前";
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
    recomputeDuplicatesAndSources(state.tabs);
    state.scannedAt = session.scannedAt || null;
    state.windowCount = session.windowCount || 0;
    state.totalInputTokens = session.totalInputTokens || 0;
  }

  const architect = data[STORAGE_KEYS.ARCHITECT];
  if (architect && typeof architect === "object") {
    state.methodologyId = getMethodologyById(architect.methodologyId).id;
    state.namingStyleId = getNamingStyleById(architect.namingStyleId).id;
    if (Array.isArray(architect.chat)) {
      state.architectChat = architect.chat;
    }
  }

  el.thresholdSlider.value = String(state.confidenceThreshold);
  el.thresholdValue.textContent = state.confidenceThreshold.toFixed(2);
  el.concurrencySelect.value = String(state.concurrency);
  el.currentSourceLabelInput.value = state.currentSourceLabel;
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
    if (!t.decision) continue;
    if (!t.decision.manualOverride && t.decision.status !== "safety_blocked") {
      const needsReview =
        t.decision.predictedCategory === "other" ||
        t.decision.categoryConfidence < th;
      t.decision.needsReview = needsReview;
      t.decision.finalCategory = needsReview
        ? "__review__"
        : t.decision.predictedCategory;
    }
    if (t.decision.predictedSubcategory && !t.decision.subManualOverride) {
      const subNeedsReview =
        t.decision.predictedSubcategory === "other" ||
        (t.decision.subcategoryConfidence ?? 0) < th;
      t.decision.subNeedsReview = subNeedsReview;
      t.decision.finalSubcategory = subNeedsReview
        ? "other"
        : t.decision.predictedSubcategory;
    }
  }
}

function renderSourcesUi() {
  const stats = getSourceStats(state.tabs);

  // 1. 来源汇总条（在导入面板内）
  if (stats.length === 0) {
    el.sourcesSummaryBar.classList.add("hidden");
    el.sourcesSummaryBar.innerHTML = "";
  } else {
    el.sourcesSummaryBar.classList.remove("hidden");
    const frag = document.createDocumentFragment();
    const prefix = document.createElement("span");
    prefix.className = "micro-hint";
    prefix.textContent = `当前已加载 ${stats.length} 个来源：`;
    frag.appendChild(prefix);

    for (const s of stats) {
      const pill = document.createElement("span");
      pill.className = `source-pill ${s.isExternal ? "external" : ""}`;
      const labelSpan = document.createElement("span");
      labelSpan.textContent = `${s.isExternal ? "📁" : "🌐"} ${s.label} (${s.total}条 / 覆盖 ${s.uniqueHit} 唯一)`;
      pill.appendChild(labelSpan);

      if (s.isExternal) {
        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "source-pill-remove";
        rmBtn.title = `移除来源「${s.label}」的所有导入记录`;
        rmBtn.textContent = "×";
        rmBtn.disabled = state.isRunning;
        rmBtn.addEventListener("click", async () => {
          if (!confirm(`确定移除来源「${s.label}」的 ${s.total} 条导入记录吗？`)) return;
          const res = removeTabsBySource(state.tabs, s.label);
          state.tabs = res.tabs;
          if (state.activeSourceFilter === s.label) {
            state.activeSourceFilter = "__all__";
          }
          await saveSession();
          renderStatsAndProgress();
          renderSourcesUi();
          renderCategoryNav();
          renderTabsList();
          showToast(`已移除来源「${s.label}」（共 ${res.removedCount} 条）`, "info");
        });
        pill.appendChild(rmBtn);
      }
      frag.appendChild(pill);
    }

    el.sourcesSummaryBar.innerHTML = "";
    el.sourcesSummaryBar.appendChild(frag);
  }

  // 2. 右侧工具栏的来源筛选下拉框
  if (stats.length <= 1) {
    state.activeSourceFilter = "__all__";
    el.sourceFilterSelect.classList.add("hidden");
    el.sourceFilterSelect.innerHTML = '<option value="__all__">全部来源</option>';
  } else {
    if (
      state.activeSourceFilter !== "__all__" &&
      !stats.some((s) => s.label === state.activeSourceFilter)
    ) {
      state.activeSourceFilter = "__all__";
    }
    el.sourceFilterSelect.classList.remove("hidden");
    el.sourceFilterSelect.innerHTML = "";

    const allOpt = document.createElement("option");
    allOpt.value = "__all__";
    allOpt.textContent = `全部来源 (${stats.length})`;
    el.sourceFilterSelect.appendChild(allOpt);

    for (const s of stats) {
      const opt = document.createElement("option");
      opt.value = s.label;
      opt.textContent = `${s.isExternal ? "📁" : "🌐"} ${s.label} (${s.total})`;
      el.sourceFilterSelect.appendChild(opt);
    }
    el.sourceFilterSelect.value = state.activeSourceFilter;
  }
}

function renderStatsAndProgress() {
  const total = state.tabs.length;
  const uniqueTabs = getUniqueTabs();
  const uniqueCount = uniqueTabs.length;
  const dupCount = total - uniqueCount;
  const doneUnique = uniqueTabs.filter((t) => Boolean(t.decision)).length;
  const doneTotal = state.tabs.filter((t) => Boolean(t.decision)).length;
  const liveDupCount = state.tabs.filter((t) => !t.isExternal && t.chromeTabId != null && t.isDuplicate && !t.pinned).length;
  const liveClassifiedCount = state.tabs.filter((t) => !t.isExternal && t.chromeTabId != null && Boolean(t.decision)).length;
  const sourceStats = getSourceStats(state.tabs);

  el.statTotal.textContent = String(total);
  el.statUnique.textContent = String(uniqueCount);
  el.statDup.textContent = String(dupCount);
  el.statDone.textContent = String(doneTotal);
  el.statTokens.textContent = state.totalInputTokens.toLocaleString();
  el.catCountBadge.textContent = String(state.categories.length);

  let pct = uniqueCount > 0 ? Math.round((doneUnique / uniqueCount) * 100) : 0;
  if (state.isRunning && state.splitProgress && state.splitProgress.total > 0) {
    pct = Math.round((state.splitProgress.done / state.splitProgress.total) * 100);
  }
  el.progressFill.style.width = `${pct}%`;
  el.progressPercent.textContent = `${pct}%`;

  const usingDecisionApi = state.classifyEngine === "gemini_decision";
  const cfg = getCurrentProviderConfig();
  const engineLabel = usingDecisionApi
    ? "gemini-decision-1（原生决策模型）"
    : `${PROVIDER_PRESETS[state.providerId].name} · ${cfg.model}（批量打包模式）`;

  if (total === 0) {
    el.progressText.textContent = "等待扫描标签页或导入多浏览器书签...";
    el.progressSub.textContent = "提示：扫描只读，不会关闭或修改你的任何标签页；支持导入多份 JSON / 书签 HTML 合并去重。";
  } else if (state.isRunning && state.splitProgress) {
    el.progressText.textContent = `正在为「${state.splitProgress.categoryLabel}」细分二级子目录：${state.splitProgress.done} / ${state.splitProgress.total}...`;
    el.progressSub.textContent = `引擎：${engineLabel} · 累计输入 ${state.totalInputTokens.toLocaleString()} tokens（可随时暂停）`;
  } else if (state.isRunning) {
    el.progressText.textContent = state.runningLabel || `正在使用 ${engineLabel}：已完成 ${doneUnique} / ${uniqueCount} 个唯一网页...`;
    el.progressSub.textContent = `累计输入 ${state.totalInputTokens.toLocaleString()} tokens（随时可暂停，进度自动保存）`;
  } else if (doneUnique === uniqueCount && uniqueCount > 0) {
    const srcText = sourceStats.length > 1 ? ` · 已合并 ${sourceStats.length} 个来源` : "";
    el.progressText.textContent = `全部分类完成！（${uniqueCount} 个唯一网页，共覆盖 ${total} 条记录${srcText}）`;
    el.progressSub.textContent = `引擎：${engineLabel} · 累计输入 ${state.totalInputTokens.toLocaleString()} tokens`;
  } else if (doneUnique > 0) {
    el.progressText.textContent = `断点已保存：已完成 ${doneUnique} / ${uniqueCount} 个唯一网页`;
    el.progressSub.textContent = `当前引擎：${engineLabel}，可随时继续处理剩余页面。`;
  } else {
    const srcDesc =
      sourceStats.length > 1
        ? `已合并 ${sourceStats.length} 个来源共 ${total} 条记录`
        : state.windowCount > 0
          ? `已扫描 ${state.windowCount} 个窗口共 ${total} 个标签页`
          : `已导入 ${total} 条网页记录`;
    el.progressText.textContent = `${srcDesc}（去重后 ${uniqueCount} 个待分类）`;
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
  el.applyTabGroupsBtn.disabled = liveClassifiedCount === 0 || state.isRunning;
  el.exportHtmlBtn.disabled = !hasTabs;
  el.exportMdBtn.disabled = !hasTabs;
  el.exportJsonBtn.disabled = !hasTabs;
  el.closeDuplicatesBtn.disabled = liveDupCount === 0 || state.isRunning;
}

function renderCategoryNav() {
  if (state.tabs.length === 0) {
    el.categoryNav.innerHTML = `<div class="empty-nav">请先扫描标签页或导入多浏览器书签</div>`;
    return;
  }

  const visibleTabs = state.tabs.filter((t) => tabMatchesSourceFilter(t));
  const counts = {
    __all__: visibleTabs.length,
    __review__: 0,
    __high_value__: 0,
    __duplicates__: 0,
    __temp__: 0,
    __unclassified__: 0
  };
  const uniqueCountsByCat = {};
  const subCounts = {};

  for (const c of state.categories) {
    counts[c.key] = 0;
    uniqueCountsByCat[c.key] = 0;
    if (Array.isArray(c.children) && c.children.length > 0) {
      subCounts[c.key] = {};
      for (const sub of c.children) {
        subCounts[c.key][sub.key] = 0;
      }
    }
  }

  for (const t of visibleTabs) {
    if (t.isDuplicate) counts.__duplicates__ += 1;
    if (!t.decision) {
      counts.__unclassified__ += 1;
      continue;
    }
    const fc = t.decision.finalCategory;
    if (fc === "__review__") {
      counts.__review__ += 1;
    } else if (counts[fc] !== undefined) {
      counts[fc] += 1;
      if (!t.isDuplicate) uniqueCountsByCat[fc] += 1;

      if (subCounts[fc] && t.decision.finalSubcategory) {
        const sk = subCounts[fc][t.decision.finalSubcategory] !== undefined
          ? t.decision.finalSubcategory
          : "other";
        if (subCounts[fc][sk] !== undefined) {
          subCounts[fc][sk] += 1;
        }
      }
    } else {
      counts.other = (counts.other || 0) + 1;
    }

    if (t.decision.valueLevel === 3) counts.__high_value__ += 1;
    if (t.decision.likelyTemporary) counts.__temp__ += 1;
  }

  const navFragment = document.createDocumentFragment();
  function addNavButton(key, label, count, dotColor = null, { recommendSplit = false } = {}) {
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

    if (recommendSplit) {
      const splitTag = document.createElement("span");
      splitTag.className = "nav-split-tag";
      splitTag.textContent = "可拆分";
      splitTag.title = `该分类唯一网页数超过 ${SUBCATEGORY_SPLIT_RECOMMENDED_THRESHOLD}，建议拆分为二级子目录`;
      left.appendChild(splitTag);
    }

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
    const hasChildren = Array.isArray(c.children) && c.children.length > 0;
    const recommendSplit =
      c.key !== "other" &&
      !hasChildren &&
      (uniqueCountsByCat[c.key] || 0) > SUBCATEGORY_SPLIT_RECOMMENDED_THRESHOLD;

    addNavButton(c.key, c.label, counts[c.key] || 0, c.color || "blue", { recommendSplit });

    if (hasChildren) {
      const subList = document.createElement("div");
      subList.className = "nav-sub-list";
      for (const sub of c.children) {
        const subFilterKey = `sub::${c.key}::${sub.key}`;
        const subBtn = document.createElement("button");
        subBtn.type = "button";
        subBtn.className = `nav-sub-item ${state.activeFilter === subFilterKey ? "active" : ""}`;
        subBtn.dataset.filter = subFilterKey;

        const subLabel = document.createElement("span");
        subLabel.className = "nav-item-label";
        subLabel.textContent = sub.label;

        const subBadge = document.createElement("span");
        subBadge.className = "count-badge";
        subBadge.textContent = String(subCounts[c.key]?.[sub.key] || 0);

        subBtn.appendChild(subLabel);
        subBtn.appendChild(subBadge);
        subBtn.addEventListener("click", () => {
          state.activeFilter = subFilterKey;
          state.page = 1;
          renderCategoryNav();
          renderTabsList();
        });
        subList.appendChild(subBtn);
      }
      navFragment.appendChild(subList);
    }
  }

  el.categoryNav.innerHTML = "";
  el.categoryNav.appendChild(navFragment);
}

function getFilteredTabs() {
  const q = state.searchQuery.trim().toLowerCase();
  const parsedFilter = parseActiveFilter(state.activeFilter);

  const list = state.tabs.filter((t) => {
    if (!tabMatchesSourceFilter(t)) return false;

    if (parsedFilter.type === "special") {
      const filter = parsedFilter.key;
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
      }
    } else if (parsedFilter.type === "category") {
      if (t.decision?.finalCategory !== parsedFilter.categoryKey) return false;
    } else if (parsedFilter.type === "subcategory") {
      if (t.decision?.finalCategory !== parsedFilter.categoryKey) return false;
      if (t.decision?.finalSubcategory !== parsedFilter.subcategoryKey) return false;
    }

    if (q) {
      const srcStr = Array.isArray(t.sources) ? t.sources.join(" ") : t.sourceLabel || "";
      const hay = `${t.title} ${t.domain} ${t.url} ${srcStr} ${t.existingGroupTitle || ""}`.toLowerCase();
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
    list.sort((a, b) => (a.windowIndex || 0) - (b.windowIndex || 0) || (a.index || 0) - (b.index || 0));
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

  const parsed = parseActiveFilter(key);
  const catMap = getCategoryMap();
  if (parsed.type === "subcategory") {
    const parent = catMap.get(parsed.categoryKey);
    const sub = parent?.children?.find((s) => s.key === parsed.subcategoryKey);
    return `${parent?.label || parsed.categoryKey} / ${sub?.label || parsed.subcategoryKey}`;
  }
  const cat = catMap.get(parsed.categoryKey);
  return cat ? cat.label : key;
}

function renderSplitControls() {
  const parsed = parseActiveFilter(state.activeFilter);
  const catKey = parsed.type === "category" || parsed.type === "subcategory" ? parsed.categoryKey : null;
  const cat = catKey && catKey !== "other" ? getCategoryMap().get(catKey) : null;

  if (!cat) {
    el.splitCategoryBtn.classList.add("hidden");
    el.clearSubcategoriesBtn.classList.add("hidden");
    el.splitBanner.classList.add("hidden");
    el.splitBanner.innerHTML = "";
    return;
  }

  const uniqueInCat = getUniqueTabs().filter((t) => t.decision?.finalCategory === cat.key);
  const totalInCat = state.tabs.filter(
    (t) => tabMatchesSourceFilter(t) && t.decision?.finalCategory === cat.key
  );
  const hasChildren = Array.isArray(cat.children) && cat.children.length > 0;
  const validSubKeys = new Set((cat.children || []).map((s) => s.key));
  const unsplitCount = hasChildren
    ? uniqueInCat.filter((t) => !t.decision?.finalSubcategory || !validSubKeys.has(t.decision.finalSubcategory)).length
    : uniqueInCat.length;

  const isOverThreshold = uniqueInCat.length > SUBCATEGORY_SPLIT_RECOMMENDED_THRESHOLD;
  const canSplit = hasChildren || uniqueInCat.length >= SUBCATEGORY_SPLIT_MIN_TABS;

  el.splitCategoryBtn.classList.toggle("hidden", !canSplit);
  el.splitCategoryBtn.disabled = state.isRunning;
  el.splitCategoryBtn.dataset.categoryKey = cat.key;
  el.splitCategoryBtn.classList.remove("btn-split-highlight", "btn-secondary");

  if (!hasChildren) {
    if (isOverThreshold) {
      el.splitCategoryBtn.classList.add("btn-split-highlight");
      el.splitCategoryBtn.textContent = `✨ 自动拆分二级子目录（${uniqueInCat.length} > ${SUBCATEGORY_SPLIT_RECOMMENDED_THRESHOLD}）`;
    } else {
      el.splitCategoryBtn.classList.add("btn-secondary");
      el.splitCategoryBtn.textContent = "✨ 自动拆分二级子目录";
    }
  } else if (unsplitCount > 0) {
    el.splitCategoryBtn.classList.add("btn-split-highlight");
    el.splitCategoryBtn.textContent = `▶ 继续细分剩余 ${unsplitCount} 页`;
  } else {
    el.splitCategoryBtn.classList.add("btn-secondary");
    el.splitCategoryBtn.textContent = "↻ 重新拆分二级子目录";
  }

  el.clearSubcategoriesBtn.classList.toggle("hidden", !hasChildren);
  el.clearSubcategoriesBtn.disabled = state.isRunning;
  el.clearSubcategoriesBtn.dataset.categoryKey = cat.key;

  // 横幅：大分类超过阈值时给出明显引导，或已拆分时展示二级子目录快速切换 Chips
  if (!hasChildren && isOverThreshold) {
    el.splitBanner.classList.remove("hidden");
    el.splitBanner.innerHTML = "";

    const info = document.createElement("div");
    info.className = "split-banner-info";
    const title = document.createElement("div");
    title.className = "split-banner-title";
    title.textContent = `✨ 「${cat.label}」已有 ${uniqueInCat.length} 个唯一网页（超过 ${SUBCATEGORY_SPLIT_RECOMMENDED_THRESHOLD} 条阈值）`;
    const sub = document.createElement("div");
    sub.className = "micro-hint";
    sub.textContent = "一键抽取该分类摘要生成 4～8 个二级子目录，仅重跑本大类；保存书签与导出 HTML 将自动升级为三级目录树。";
    info.appendChild(title);
    info.appendChild(sub);

    const quickBtn = document.createElement("button");
    quickBtn.type = "button";
    quickBtn.className = "btn btn-split-highlight btn-sm";
    quickBtn.textContent = "✨ 一键裂变二级子目录";
    quickBtn.disabled = state.isRunning;
    quickBtn.addEventListener("click", () => runSubcategorySplit(cat.key, { forceRegenerate: false }));

    el.splitBanner.appendChild(info);
    el.splitBanner.appendChild(quickBtn);
  } else if (hasChildren) {
    el.splitBanner.classList.remove("hidden");
    el.splitBanner.innerHTML = "";

    const info = document.createElement("div");
    info.className = "split-banner-info";

    const title = document.createElement("div");
    title.className = "split-banner-title";
    title.textContent = `📂 「${cat.label}」二级子目录（${cat.children.length} 个 · 导出自动生成三级书签树）`;
    info.appendChild(title);

    const chips = document.createElement("div");
    chips.className = "split-banner-chips";

    const allChip = document.createElement("button");
    allChip.type = "button";
    allChip.className = `sub-chip ${state.activeFilter === cat.key ? "active" : ""}`;
    allChip.textContent = `全部 (${totalInCat.length})`;
    allChip.addEventListener("click", () => {
      state.activeFilter = cat.key;
      state.page = 1;
      renderCategoryNav();
      renderTabsList();
    });
    chips.appendChild(allChip);

    for (const subCat of cat.children) {
      const subFilterKey = `sub::${cat.key}::${subCat.key}`;
      const subCount = totalInCat.filter((t) => t.decision?.finalSubcategory === subCat.key).length;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `sub-chip ${state.activeFilter === subFilterKey ? "active" : ""}`;
      chip.title = subCat.description || "";
      chip.textContent = `${subCat.label} (${subCount})`;
      chip.addEventListener("click", () => {
        state.activeFilter = subFilterKey;
        state.page = 1;
        renderCategoryNav();
        renderTabsList();
      });
      chips.appendChild(chip);
    }

    info.appendChild(chips);
    el.splitBanner.appendChild(info);
  } else {
    el.splitBanner.classList.add("hidden");
    el.splitBanner.innerHTML = "";
  }
}

function renderTabsList() {
  const filtered = getFilteredTabs();
  el.currentFilterTitle.textContent = getFilterLabel(state.activeFilter);
  el.currentFilterCount.textContent = String(filtered.length);

  renderSplitControls();

  el.acceptAllSuggestionsBtn.classList.toggle(
    "hidden",
    state.activeFilter !== "__review__" || filtered.length === 0
  );

  if (state.tabs.length === 0) {
    el.tabsList.innerHTML = `
      <div class="empty-state">
        <div class="empty-emoji">🗂️</div>
        <h3>准备就绪</h3>
        <p>点击左上角 <strong>「扫描全部 Chrome 窗口标签页」</strong> 或 <strong>「多浏览器合并导入」</strong>，即可开始智能梳理。</p>
      </div>`;
    return;
  }

  if (filtered.length === 0) {
    el.tabsList.innerHTML = `
      <div class="empty-state">
        <div class="empty-emoji">✨</div>
        <h3>当前筛选下没有标签页</h3>
        <p>切换左侧分类、来源筛选或清空搜索关键词试试。</p>
      </div>`;
    return;
  }

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  if (state.page > totalPages) state.page = totalPages;
  const start = (state.page - 1) * PAGE_SIZE;
  const pageItems = filtered.slice(start, start + PAGE_SIZE);

  const catMap = getCategoryMap();
  const multiSourceActive = getSourceStats(state.tabs).length > 1 || state.tabs.some((t) => t.isExternal);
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
    titleBtn.title = tab.isExternal
      ? "点击在新标签页中打开该导入链接"
      : "点击直接跳转到该 Chrome 标签页";
    titleBtn.textContent = tab.title || tab.url;
    titleBtn.addEventListener("click", async () => {
      if (tab.isExternal || tab.chromeTabId == null) {
        await chrome.tabs.create({ url: tab.url });
        return;
      }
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

    if (multiSourceActive) {
      const srcs = Array.isArray(tab.sources) && tab.sources.length > 0
        ? tab.sources
        : [tab.sourceLabel || "Chrome-当前"];
      const srcBadge = document.createElement("span");
      srcBadge.className = "mini-badge source-badge";
      srcBadge.textContent = `[${srcs.join(" · ")}]`;
      badges.appendChild(srcBadge);
    }

    const winBadge = document.createElement("span");
    winBadge.className = "mini-badge";
    winBadge.textContent = tab.isExternal
      ? "外部导入"
      : `窗口 ${tab.windowIndex}${tab.discarded ? " · 休眠" : ""}`;
    badges.appendChild(winBadge);

    if (tab.existingGroupTitle) {
      const grpBadge = document.createElement("span");
      grpBadge.className = "mini-badge";
      grpBadge.textContent = `${tab.isExternal ? "原目录" : "原分组"}：${tab.existingGroupTitle}`;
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

      // 二级子目录标签与待确认候选芯片
      const parentCat = catMap.get(tab.decision.finalCategory);
      if (parentCat?.children?.length > 0 && tab.decision.finalSubcategory) {
        const subObj = parentCat.children.find((s) => s.key === tab.decision.finalSubcategory);
        if (subObj) {
          const subBadge = document.createElement("span");
          subBadge.className = "mini-badge subcat-badge";
          const subPct =
            tab.decision.subcategoryConfidence != null && !tab.decision.subManualOverride
              ? ` ${Math.round(tab.decision.subcategoryConfidence * 100)}%`
              : "";
          subBadge.textContent = `子目录：${subObj.label}${subPct}`;
          badges.appendChild(subBadge);
        }

        if (tab.decision.subNeedsReview && Array.isArray(tab.decision.subTopCandidates)) {
          for (const cand of tab.decision.subTopCandidates.slice(0, 2)) {
            if (cand.key === "other") continue;
            const sInfo = parentCat.children.find((s) => s.key === cand.key);
            if (!sInfo) continue;
            const chip = document.createElement("button");
            chip.type = "button";
            chip.className = "candidate-chip";
            chip.textContent = `细分至「${sInfo.label}」(${Math.round(cand.prob * 100)}%)`;
            chip.addEventListener("click", () => {
              manuallyAssignCategory(tab, `${parentCat.key}::${sInfo.key}`);
            });
            badges.appendChild(chip);
          }
        }
      }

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
    select.title = "手动调整此标签页的归属分类 / 二级子目录";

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

      if (Array.isArray(c.children) && c.children.length > 0) {
        for (const sub of c.children) {
          const subOpt = document.createElement("option");
          subOpt.value = `${c.key}::${sub.key}`;
          subOpt.textContent = `  ↳ ${sub.label}`;
          select.appendChild(subOpt);
        }
      }
    }

    let currentSelectVal = tab.decision?.finalCategory || "__unclassified__";
    if (tab.decision?.finalCategory && tab.decision?.finalSubcategory) {
      const pCat = catMap.get(tab.decision.finalCategory);
      if (pCat?.children?.some((s) => s.key === tab.decision.finalSubcategory)) {
        currentSelectVal = `${tab.decision.finalCategory}::${tab.decision.finalSubcategory}`;
      }
    }
    select.value = currentSelectVal;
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

async function manuallyAssignCategory(tab, newValue) {
  let newCategoryKey = newValue;
  let newSubcategoryKey = null;
  if (typeof newValue === "string" && newValue.includes("::")) {
    const sep = newValue.indexOf("::");
    newCategoryKey = newValue.slice(0, sep);
    newSubcategoryKey = newValue.slice(sep + 2);
  }

  if (newCategoryKey === "__unclassified__") {
    tab.decision = null;
  } else if (!tab.decision) {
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
      manualOverride: true,
      ...(newSubcategoryKey
        ? {
            predictedSubcategory: newSubcategoryKey,
            finalSubcategory: newSubcategoryKey,
            subcategoryConfidence: 1,
            subTopCandidates: [],
            subNeedsReview: false,
            subManualOverride: true
          }
        : {})
    };
  } else {
    const categoryChanged = tab.decision.finalCategory !== newCategoryKey;
    tab.decision.finalCategory = newCategoryKey;
    tab.decision.needsReview = newCategoryKey === "__review__";
    tab.decision.manualOverride = true;

    if (newSubcategoryKey) {
      tab.decision.predictedSubcategory = newSubcategoryKey;
      tab.decision.finalSubcategory = newSubcategoryKey;
      tab.decision.subcategoryConfidence = 1;
      tab.decision.subNeedsReview = false;
      tab.decision.subManualOverride = true;
    } else if (categoryChanged) {
      delete tab.decision.predictedSubcategory;
      delete tab.decision.finalSubcategory;
      delete tab.decision.subcategoryConfidence;
      delete tab.decision.subTopCandidates;
      delete tab.decision.subNeedsReview;
      delete tab.decision.subManualOverride;
    }
  }

  // 同步主记录与其重复副本
  const primaryId = tab.isDuplicate ? tab.duplicateOfId : tab.id;
  for (const other of state.tabs) {
    if (other.id === primaryId || other.duplicateOfId === primaryId) {
      if (other !== tab) {
        other.decision = tab.decision ? structuredClone(tab.decision) : null;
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

    if (Array.isArray(cat.children) && cat.children.length > 0) {
      const subHint = document.createElement("div");
      subHint.className = "micro-hint";
      subHint.textContent = `已含 ${cat.children.length} 个二级子目录：${cat.children.map((s) => s.label).join(" / ")}`;
      item.appendChild(subHint);
    }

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
    updated.push({
      key: prev.key || "",
      label,
      color,
      description,
      children: Array.isArray(prev.children) ? prev.children : []
    });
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

/**
 * P0-1：大分类一键自动裂变二级子目录（支持断点续跑、Gemini Decision 1 与多模型批量模式）
 */
async function runSubcategorySplit(categoryKey, { forceRegenerate = false } = {}) {
  if (state.isRunning) return;
  const cat = getCategoryMap().get(categoryKey);
  if (!cat || cat.key === "other") return;

  const uniqueInCat = getUniqueTabs().filter((t) => t.decision?.finalCategory === cat.key);
  if (uniqueInCat.length < SUBCATEGORY_SPLIT_MIN_TABS && !(cat.children?.length > 0)) {
    showToast(`该分类下仅有 ${uniqueInCat.length} 个唯一网页，至少需要 ${SUBCATEGORY_SPLIT_MIN_TABS} 个才适合拆分为二级子目录。`, "warning");
    return;
  }

  const needGenerateTaxonomy = forceRegenerate || !Array.isArray(cat.children) || cat.children.length === 0;
  const useDecisionApi = state.classifyEngine === "gemini_decision";
  const genCfg = getCurrentProviderConfig();
  const pid = state.providerId;

  if (needGenerateTaxonomy) {
    if (pid !== "local_codex" && pid !== "chrome_builtin" && pid !== "custom_openai" && !genCfg.apiKey.trim()) {
      showToast(`生成二级子目录需要先填写 ${PROVIDER_PRESETS[pid].name} 的 API Key`, "error", 5000);
      return;
    }
  }
  if (useDecisionApi) {
    if (!(state.providerConfigs.gemini?.apiKey || "").trim()) {
      showToast("阶段二使用 Gemini Decision 1 需要填写 Google AI Studio API Key（或切换为当前服务商批量模式）", "error", 5000);
      return;
    }
  } else if (pid !== "local_codex" && pid !== "chrome_builtin" && pid !== "custom_openai" && !genCfg.apiKey.trim()) {
    showToast(`请先填写 ${PROVIDER_PRESETS[pid].name} 的 API Key`, "error");
    return;
  }

  state.isRunning = true;
  state.runningLabel = `正在为「${cat.label}」生成二级子目录方案...`;
  state.splitProgress = null;
  state.abortController = new AbortController();
  const signal = state.abortController.signal;
  renderStatsAndProgress();
  renderTabsList();

  let fatalErrorMsg = "";
  let generatedCount = 0;

  try {
    // 阶段 A：若尚未生成二级目录或用户选择重新拆分，先抽取该大类摘要生成 4~8 个二级子目录
    if (needGenerateTaxonomy) {
      const { subcategories, inputTokens } = await generateSubcategoriesWithProvider(
        cat,
        uniqueInCat,
        genCfg
      );
      if (signal.aborted) return;

      cat.children = subcategories;
      generatedCount = subcategories.length;
      state.totalInputTokens += inputTokens || 0;

      // 清理该大类下旧的二级归属，准备重新细分
      for (const t of state.tabs) {
        if (t.decision?.finalCategory === cat.key) {
          delete t.decision.predictedSubcategory;
          delete t.decision.finalSubcategory;
          delete t.decision.subcategoryConfidence;
          delete t.decision.subTopCandidates;
          delete t.decision.subNeedsReview;
          delete t.decision.subManualOverride;
        }
      }
      await saveSettings();
      await saveSession();
      renderCategoryNav();
      showToast(`✨ 已为「${cat.label}」生成 ${subcategories.length} 个二级子目录，开始细分本大类 ${uniqueInCat.length} 个网页...`, "info", 4500);
    }

    const validSubKeys = new Set(cat.children.map((s) => s.key));
    const pendingSub = uniqueInCat.filter(
      (t) => !t.decision?.finalSubcategory || !validSubKeys.has(t.decision.finalSubcategory)
    );

    if (pendingSub.length === 0) {
      showToast(`「${cat.label}」下所有网页均已完成二级子目录细分！`, "info");
      return;
    }

    state.splitProgress = {
      categoryLabel: cat.label,
      done: uniqueInCat.length - pendingSub.length,
      total: uniqueInCat.length
    };
    renderStatsAndProgress();

    if (useDecisionApi) {
      await runSubcategoryDecisionLoop(cat, pendingSub, signal, (msg) => (fatalErrorMsg = msg));
    } else {
      await runSubcategoryGenerativeBatchLoop(cat, pendingSub, signal, (msg) => (fatalErrorMsg = msg));
    }
  } catch (err) {
    if (err.name !== "AbortError") {
      fatalErrorMsg = `二级拆分失败：${err.message}`;
    }
  } finally {
    state.isRunning = false;
    state.runningLabel = "";
    state.splitProgress = null;
    state.abortController = null;
    await saveSession();
    renderStatsAndProgress();
    renderSourcesUi();
    renderCategoryNav();
    renderTabsList();
  }

  if (fatalErrorMsg) {
    showToast(fatalErrorMsg, "error", 6500);
  } else if (signal.aborted) {
    showToast(`已暂停「${cat.label}」二级子目录细分，当前进度已自动保存，可随时继续。`, "warning", 5000);
  } else {
    showToast(
      `🎉 「${cat.label}」二级子目录拆分完成（${cat.children.length} 个子目录${
        generatedCount > 0 ? "，新生成" : ""
      }）！保存书签或导出 HTML 将自动生成三级目录树。`,
      "success",
      6000
    );
  }
}

async function runSubcategoryDecisionLoop(parentCat, pending, signal, onFatal) {
  const apiKey = state.providerConfigs.gemini.apiKey.trim();
  const concurrency = Math.max(1, Math.min(12, state.concurrency || 2));
  let cursor = 0;
  let completed = 0;
  let consecutiveErrors = 0;

  async function worker() {
    while (cursor < pending.length && !signal.aborted) {
      const tab = pending[cursor++];
      try {
        const subDecision = await classifyTabSubcategoryWithDecisionModel(
          tab,
          parentCat,
          parentCat.children,
          apiKey,
          { confidenceThreshold: state.confidenceThreshold, signal }
        );
        Object.assign(tab.decision, {
          predictedSubcategory: subDecision.predictedSubcategory,
          finalSubcategory: subDecision.finalSubcategory,
          subcategoryConfidence: subDecision.subcategoryConfidence,
          subTopCandidates: subDecision.subTopCandidates,
          subNeedsReview: subDecision.subNeedsReview,
          subManualOverride: false
        });
        state.totalInputTokens += subDecision.inputTokens || 0;
        consecutiveErrors = 0;
        completed += 1;
        if (state.splitProgress) state.splitProgress.done += 1;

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
        Object.assign(tab.decision, {
          predictedSubcategory: "other",
          finalSubcategory: "other",
          subcategoryConfidence: 0,
          subTopCandidates: [],
          subNeedsReview: true,
          subManualOverride: false
        });
        if (state.splitProgress) state.splitProgress.done += 1;
        syncDuplicateDecisions();
        renderStatsAndProgress();
        if (consecutiveErrors >= 5) {
          onFatal(`二级细分连续 5 次失败，已自动暂停：${err.message}`);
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

async function runSubcategoryGenerativeBatchLoop(parentCat, pending, signal, onFatal) {
  const pid = state.providerId;
  const preset = PROVIDER_PRESETS[pid];
  const cfg = getCurrentProviderConfig();
  const batchSize = preset.batchSize || 20;

  const batches = [];
  for (let i = 0; i < pending.length; i += batchSize) {
    batches.push(pending.slice(i, i + batchSize));
  }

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
        const subDecisions = await classifySubcategoryBatchWithGenerativeProvider(
          batch,
          parentCat,
          parentCat.children,
          cfg,
          { confidenceThreshold: state.confidenceThreshold, signal }
        );
        for (let i = 0; i < batch.length; i++) {
          const sd = subDecisions[i];
          Object.assign(batch[i].decision, {
            predictedSubcategory: sd.predictedSubcategory,
            finalSubcategory: sd.finalSubcategory,
            subcategoryConfidence: sd.subcategoryConfidence,
            subTopCandidates: sd.subTopCandidates,
            subNeedsReview: sd.subNeedsReview,
            subManualOverride: false
          });
          state.totalInputTokens += sd.inputTokens || 0;
        }
        consecutiveErrors = 0;
        if (state.splitProgress) state.splitProgress.done += batch.length;
        syncDuplicateDecisions();
        await saveSession();
        renderStatsAndProgress();
        renderCategoryNav();
        renderTabsList();
      } catch (err) {
        if (err.name === "AbortError") break;
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          onFatal(`二级细分批量分类连续出错，已暂停：${err.message}`);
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

async function clearCategorySubcategories(categoryKey) {
  const cat = getCategoryMap().get(categoryKey);
  if (!cat || !cat.children?.length) return;
  if (!confirm(`确定撤销「${cat.label}」的 ${cat.children.length} 个二级子目录拆分吗？（一级分类结果会完整保留）`)) {
    return;
  }
  cat.children = [];
  for (const t of state.tabs) {
    if (t.decision?.finalCategory === cat.key) {
      delete t.decision.predictedSubcategory;
      delete t.decision.finalSubcategory;
      delete t.decision.subcategoryConfidence;
      delete t.decision.subTopCandidates;
      delete t.decision.subNeedsReview;
      delete t.decision.subManualOverride;
    }
  }
  const parsed = parseActiveFilter(state.activeFilter);
  if (parsed.type === "subcategory" && parsed.categoryKey === cat.key) {
    state.activeFilter = cat.key;
  }
  await Promise.all([saveSettings(), saveSession()]);
  renderStatsAndProgress();
  renderCategoryNav();
  renderTabsList();
  showToast(`已撤销「${cat.label}」的二级子目录拆分`, "info");
}

/**
 * P0-2：处理多浏览器 / 多 Chrome Profile 的 JSON / 书签 HTML 导入与跨源去重合并
 */
async function handleImportFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  const customSource = el.importSourceLabelInput.value.trim();
  const reuseDecisions = el.optReuseImportedDecisions.checked;
  const validCategoryKeys = new Set(state.categories.map((c) => c.key));

  const incomingAll = [];
  const errors = [];
  let loadedFiles = 0;

  for (const file of files) {
    try {
      const text = await file.text();
      const sourceOverride =
        customSource && files.length === 1
          ? customSource
          : customSource
            ? `${customSource}-${file.name.replace(/\.(json|html?|txt)$/i, "").slice(0, 16)}`
            : "";

      const parsed = parseImportFileContent(file.name, text, {
        sourceLabel: sourceOverride,
        reuseDecisions,
        validCategoryKeys
      });
      incomingAll.push(...parsed.tabs);
      loadedFiles += 1;
    } catch (err) {
      errors.push(`${file.name}: ${err.message}`);
    }
  }

  if (incomingAll.length > 0) {
    const mergeRes = mergeTabCollections(state.tabs, incomingAll);
    state.tabs = mergeRes.tabs;
    state.page = 1;
    await saveSession();
    renderStatsAndProgress();
    renderSourcesUi();
    renderCategoryNav();
    renderTabsList();

    showToast(
      `📂 成功导入 ${loadedFiles} 份文件（共 ${mergeRes.addedTotal} 条：新增唯一 ${mergeRes.newUniqueAdded} 条，跨来源合并重复 ${mergeRes.crossDuplicateCount} 条）！`,
      errors.length > 0 ? "warning" : "success",
      6000
    );
  }

  if (errors.length > 0) {
    showToast(`部分文件解析失败：${errors.join("；")}`, "error", 7000);
  }
}

/**
 * v2.2：渲染「决策模型使用场景、5 条黄金法则与 4 步实操流程」指南面板
 */
function renderDecisionGuideBox() {
  const frag = document.createDocumentFragment();

  // 1. 4 大核心场景
  const sec1 = document.createElement("div");
  const t1 = document.createElement("div");
  t1.className = "guide-section-title";
  t1.textContent = "📌 决策模型（gemini-decision-1）4 大高频适用场景";
  sec1.appendChild(t1);

  const grid = document.createElement("div");
  grid.className = "guide-scenarios-grid";
  for (const s of DECISION_MODEL_GUIDE.scenarios) {
    const card = document.createElement("div");
    card.className = "guide-card";
    const badge = document.createElement("span");
    badge.className = "guide-card-badge";
    badge.textContent = s.badge;
    const title = document.createElement("strong");
    title.textContent = s.title;
    const detail = document.createElement("p");
    detail.textContent = s.detail;
    card.appendChild(badge);
    card.appendChild(title);
    card.appendChild(detail);
    grid.appendChild(card);
  }
  sec1.appendChild(grid);
  frag.appendChild(sec1);

  // 2. 5 条黄金法则
  const sec2 = document.createElement("div");
  const t2 = document.createElement("div");
  t2.className = "guide-section-title";
  t2.textContent = "🎯 决定按标题分类准确率的 5 条 Criteria 黄金法则";
  sec2.appendChild(t2);

  const ul = document.createElement("ol");
  ul.className = "guide-rules-list";
  for (const rule of DECISION_MODEL_GUIDE.goldenRules) {
    const li = document.createElement("li");
    li.textContent = rule;
    ul.appendChild(li);
  }
  sec2.appendChild(ul);
  frag.appendChild(sec2);

  // 3. 4 步标准整理流程
  const sec3 = document.createElement("div");
  const t3 = document.createElement("div");
  t3.className = "guide-section-title";
  t3.textContent = "🧭 推荐 4 步高效整理流程（多轮迭代闭环）";
  sec3.appendChild(t3);

  const stepsGrid = document.createElement("div");
  stepsGrid.className = "guide-steps-grid";
  for (const st of DECISION_MODEL_GUIDE.workflowSteps) {
    const item = document.createElement("div");
    item.className = "guide-step-item";
    const strong = document.createElement("strong");
    strong.textContent = `Step ${st.step} · ${st.title}`;
    const desc = document.createElement("span");
    desc.textContent = st.desc;
    item.appendChild(strong);
    item.appendChild(desc);
    stepsGrid.appendChild(item);
  }
  sec3.appendChild(stepsGrid);
  frag.appendChild(sec3);

  el.decisionGuideBox.innerHTML = "";
  el.decisionGuideBox.appendChild(frag);
}

/**
 * 渲染分类法预设下拉框、命名风格下拉框与预制场景快捷提示词胶囊
 */
function renderArchitectControls() {
  el.methodologySelect.innerHTML = "";
  for (const m of TAXONOMY_METHODOLOGIES) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = `${m.name}（${m.categories.length} 类）`;
    el.methodologySelect.appendChild(opt);
  }
  el.methodologySelect.value = state.methodologyId;

  el.namingStyleSelect.innerHTML = "";
  for (const s of NAMING_STYLES) {
    const opt = document.createElement("option");
    opt.value = s.id;
    opt.textContent = s.label;
    el.namingStyleSelect.appendChild(opt);
  }
  el.namingStyleSelect.value = state.namingStyleId;

  const currentMethod = getMethodologyById(state.methodologyId);
  el.methodologyHint.textContent = `${currentMethod.tagline} — ${currentMethod.guidance}`;

  el.undoArchitectApplyBtn.disabled = !state.previousCategoriesBackup || state.isRunning;

  // 预制快捷提示词胶囊
  const chipsFrag = document.createDocumentFragment();
  for (const preset of ARCHITECT_PROMPT_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "architect-chip";
    btn.textContent = preset.label;
    btn.title = preset.prompt;
    btn.disabled = state.architectBusy || state.isRunning;
    btn.addEventListener("click", () => {
      sendArchitectMessage(preset.prompt);
    });
    chipsFrag.appendChild(btn);
  }
  el.architectPromptChips.innerHTML = "";
  el.architectPromptChips.appendChild(chipsFrag);

  el.sendArchitectBtn.disabled = state.architectBusy || state.isRunning;
  el.askMethodologyBtn.disabled = state.architectBusy || state.isRunning;
  el.applyMethodologyBtn.disabled = state.architectBusy || state.isRunning;
}

/**
 * 将 AI 提案或预设分类法应用为当前工作台分类目录（自动备份上一版支持一键撤回）
 */
async function applyCategoriesDraft(newCategories, toastMessage) {
  state.previousCategoriesBackup = structuredClone(state.categories);

  // 如果新目录保留了旧目录中某个 key 且原本有二级子目录 children，平滑保留其 children
  const prevChildrenMap = new Map();
  for (const c of state.categories) {
    if (Array.isArray(c.children) && c.children.length > 0) {
      prevChildrenMap.set(c.key, c.children);
    }
  }

  const normalized = normalizeCategories(structuredClone(newCategories)).map((c) => {
    if ((!c.children || c.children.length === 0) && prevChildrenMap.has(c.key) && c.key !== "other") {
      return { ...c, children: structuredClone(prevChildrenMap.get(c.key)) };
    }
    return c;
  });

  state.categories = normalized;
  await saveSettings();
  renderCategoriesEditor();
  renderStatsAndProgress();
  renderCategoryNav();
  renderTabsList();
  renderArchitectControls();
  renderArchitectChat();
  showToast(toastMessage || `✓ 已应用新版分类目录（共 ${normalized.length} 个分类）！`, "success", 5200);
}

/**
 * 渲染多轮对话流与目录变更预览卡片
 */
function renderArchitectChat() {
  if (!state.architectChat || state.architectChat.length === 0) {
    el.architectChatLog.innerHTML = `
      <div class="chat-empty">
        <p><strong>👋 还没开始讨论</strong> — 可先在上方选一套分类法模板，或直接点击下方任意快捷提示词胶囊，和 AI 多轮迭代出最趁手的书签目录与判断标准。</p>
        <p>提示：即使还没扫描标签页也能先聊目录；若已扫描或刚跑完一轮分类，AI 会自动读取你的高频域名与「待人工确认」低置信度样本进行针对性优化！</p>
      </div>`;
    return;
  }

  const frag = document.createDocumentFragment();
  for (const turn of state.architectChat) {
    const bubble = document.createElement("div");
    bubble.className = `chat-bubble ${turn.role === "assistant" ? "assistant" : "user"}`;

    const roleLine = document.createElement("div");
    roleLine.className = "chat-role-line";
    const roleName = document.createElement("span");
    roleName.textContent =
      turn.role === "assistant"
        ? `🤖 AI 分类架构师${turn.model ? ` · ${turn.model}` : ""}`
        : "🧑 我";
    roleLine.appendChild(roleName);
    bubble.appendChild(roleLine);

    const textDiv = document.createElement("div");
    textDiv.className = "chat-reply-text";
    textDiv.textContent = turn.role === "assistant" ? turn.reply || "" : turn.content || "";
    bubble.appendChild(textDiv);

    if (turn.role === "assistant" && Array.isArray(turn.tips) && turn.tips.length > 0) {
      const tipsBox = document.createElement("div");
      tipsBox.className = "chat-tips-box";
      const tipsTitle = document.createElement("strong");
      tipsTitle.textContent = "💡 决策模型调优提示：";
      tipsBox.appendChild(tipsTitle);

      const ul = document.createElement("ul");
      for (const tip of turn.tips) {
        const li = document.createElement("li");
        li.textContent = tip;
        ul.appendChild(li);
      }
      tipsBox.appendChild(ul);
      bubble.appendChild(tipsBox);
    }

    if (turn.role === "assistant" && Array.isArray(turn.proposedCategories) && turn.proposedCategories.length >= 2) {
      const diff = diffCategories(state.categories, turn.proposedCategories);
      const card = document.createElement("div");
      card.className = "proposal-card";

      const head = document.createElement("div");
      head.className = "proposal-header";

      const badges = document.createElement("div");
      badges.className = "proposal-diff-badges";

      const totalTag = document.createElement("strong");
      totalTag.textContent = `📋 建议目录草案（共 ${turn.proposedCategories.length} 个分类）`;
      badges.appendChild(totalTag);

      if (diff.hasChanges) {
        if (diff.added.length > 0) {
          const b = document.createElement("span");
          b.className = "mini-badge conf-high";
          b.textContent = `+${diff.added.length} 新增`;
          badges.appendChild(b);
        }
        if (diff.modified.length > 0) {
          const b = document.createElement("span");
          b.className = "mini-badge conf-mid";
          b.textContent = `~${diff.modified.length} 调整`;
          badges.appendChild(b);
        }
        if (diff.removed.length > 0) {
          const b = document.createElement("span");
          b.className = "mini-badge conf-low";
          b.textContent = `-${diff.removed.length} 移除`;
          badges.appendChild(b);
        }
      } else {
        const b = document.createElement("span");
        b.className = "mini-badge conf-high";
        b.textContent = "✓ 与当前目录一致";
        badges.appendChild(b);
      }

      const applyBtn = document.createElement("button");
      applyBtn.type = "button";
      applyBtn.className = "btn btn-success btn-sm";
      applyBtn.textContent = diff.hasChanges ? "✓ 应用此版目录" : "✓ 已应用";
      applyBtn.disabled = !diff.hasChanges || state.isRunning;
      applyBtn.addEventListener("click", () => {
        applyCategoriesDraft(
          turn.proposedCategories,
          `✓ 已应用 AI 架构师方案（${turn.proposedCategories.length} 个分类）！可随时点「撤回上次应用」或继续对话微调。`
        );
      });

      head.appendChild(badges);
      head.appendChild(applyBtn);
      card.appendChild(head);

      const list = document.createElement("div");
      list.className = "proposal-list";
      for (const cat of turn.proposedCategories) {
        const item = document.createElement("div");
        item.className = "proposal-item";
        const itemHead = document.createElement("div");
        itemHead.className = "proposal-item-head";
        const dot = document.createElement("span");
        dot.className = `color-dot dot-${cat.color || "blue"}`;
        const lbl = document.createElement("span");
        lbl.textContent = cat.label;
        itemHead.appendChild(dot);
        itemHead.appendChild(lbl);

        const desc = document.createElement("div");
        desc.className = "proposal-item-desc";
        desc.textContent = cat.description;

        item.appendChild(itemHead);
        item.appendChild(desc);
        list.appendChild(item);
      }
      card.appendChild(list);
      bubble.appendChild(card);
    }

    frag.appendChild(bubble);
  }

  el.architectChatLog.innerHTML = "";
  el.architectChatLog.appendChild(frag);
  el.architectChatLog.scrollTop = el.architectChatLog.scrollHeight;
}

/**
 * 发送一轮多轮对话消息给当前生成式引擎（免费 Gemini 4 / Flash / DeepSeek / 本地 Codex / Groq / Chrome AI）
 */
async function sendArchitectMessage(rawText) {
  const text = String(rawText || "").trim();
  if (!text || state.architectBusy || state.isRunning) return;

  const pid = state.providerId;
  const cfg = getCurrentProviderConfig();
  if (pid !== "local_codex" && pid !== "chrome_builtin" && pid !== "custom_openai" && !cfg.apiKey.trim()) {
    showToast(
      `请先在上方填写 ${PROVIDER_PRESETS[pid].name} 的 API Key（或点击「复制带上下文提示词」零 Key 去网页版 Gemini 讨论）`,
      "warning",
      5800
    );
    return;
  }

  const messages = buildArchitectMessages(
    state.architectChat,
    text,
    state.tabs,
    state.categories,
    { methodologyId: state.methodologyId, namingStyleId: state.namingStyleId }
  );

  state.architectChat.push({ role: "user", content: text });
  state.architectBusy = true;
  el.architectInput.value = "";
  el.architectStatusHint.textContent = `⏳ 正在与 ${PROVIDER_PRESETS[pid].name} (${cfg.model}) 讨论目录方案...`;
  renderArchitectControls();
  renderArchitectChat();

  try {
    const { text: replyRaw, inputTokens } = await callGenerativeChat(messages, {
      ...cfg,
      expectJson: true
    });
    const parsed = parseArchitectResponse(replyRaw);
    state.totalInputTokens += inputTokens || 0;
    state.architectChat.push({
      role: "assistant",
      model: cfg.model,
      reply: parsed.reply,
      tips: parsed.tips,
      proposedCategories: parsed.proposedCategories
    });
    await Promise.all([saveArchitectState(), saveSession()]);
    el.architectStatusHint.textContent = parsed.proposedCategories
      ? `✓ 已生成 ${parsed.proposedCategories.length} 个分类草案，可预览后一键应用或继续追问微调`
      : "✓ 已回复，可继续追问调整细节";
  } catch (err) {
    state.architectChat.push({
      role: "assistant",
      model: cfg.model,
      reply: `请求失败：${err.message}\n\n提示：如果是免费模型限流，可稍后重试、切换其他免费模型，或点击下方「复制带上下文提示词」粘贴到网页版 Gemini 继续讨论。`,
      tips: [],
      proposedCategories: null
    });
    el.architectStatusHint.textContent = `✗ 对话出错：${err.message}`;
    showToast(`AI 分类架构师调用失败：${err.message}`, "error", 6000);
  } finally {
    state.architectBusy = false;
    renderStatsAndProgress();
    renderArchitectControls();
    renderArchitectChat();
  }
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

  // 多浏览器 / 多 Profile 合并导入面板交互
  el.toggleImportBtn.addEventListener("click", () => {
    el.importSection.classList.toggle("hidden");
    renderSourcesUi();
  });

  el.currentSourceLabelInput.addEventListener("input", async () => {
    const label = el.currentSourceLabelInput.value.trim() || "Chrome-当前";
    state.currentSourceLabel = label;
    // 同步更新当前已有实时标签页的来源名
    for (const t of state.tabs) {
      if (!t.isExternal) {
        t.sourceLabel = label;
      }
    }
    if (state.tabs.length > 0) {
      recomputeDuplicatesAndSources(state.tabs);
      await saveSession();
      renderSourcesUi();
      renderTabsList();
    }
    await saveSettings();
  });

  el.chooseImportFilesBtn.addEventListener("click", () => {
    el.importFileInput.value = "";
    el.importFileInput.click();
  });

  el.importFileInput.addEventListener("change", async () => {
    if (el.importFileInput.files?.length > 0) {
      await handleImportFiles(el.importFileInput.files);
      el.importFileInput.value = "";
    }
  });

  el.importDropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    el.importDropzone.classList.add("drag-over");
  });

  el.importDropzone.addEventListener("dragleave", () => {
    el.importDropzone.classList.remove("drag-over");
  });

  el.importDropzone.addEventListener("drop", async (e) => {
    e.preventDefault();
    el.importDropzone.classList.remove("drag-over");
    if (e.dataTransfer?.files?.length > 0) {
      await handleImportFiles(e.dataTransfer.files);
    }
  });

  el.sourceFilterSelect.addEventListener("change", () => {
    state.activeSourceFilter = el.sourceFilterSelect.value;
    state.page = 1;
    renderCategoryNav();
    renderTabsList();
  });

  // 大分类二级子目录裂变按钮
  el.splitCategoryBtn.addEventListener("click", async () => {
    const catKey = el.splitCategoryBtn.dataset.categoryKey;
    if (!catKey) return;
    const cat = getCategoryMap().get(catKey);
    if (!cat) return;

    const hasChildren = Array.isArray(cat.children) && cat.children.length > 0;
    const validSubKeys = new Set((cat.children || []).map((s) => s.key));
    const uniqueInCat = getUniqueTabs().filter((t) => t.decision?.finalCategory === cat.key);
    const unsplitCount = hasChildren
      ? uniqueInCat.filter((t) => !t.decision?.finalSubcategory || !validSubKeys.has(t.decision.finalSubcategory)).length
      : uniqueInCat.length;

    if (hasChildren && unsplitCount === 0) {
      if (!confirm(`「${cat.label}」已有 ${cat.children.length} 个二级子目录，确定重新生成子目录并重跑本大类细分吗？`)) {
        return;
      }
      await runSubcategorySplit(catKey, { forceRegenerate: true });
    } else {
      await runSubcategorySplit(catKey, { forceRegenerate: false });
    }
  });

  el.clearSubcategoriesBtn.addEventListener("click", async () => {
    const catKey = el.clearSubcategoriesBtn.dataset.categoryKey;
    if (catKey) {
      await clearCategorySubcategories(catKey);
    }
  });

  // 扫描 Chrome 标签页（保留已导入的其他浏览器记录并自动跨来源去重）
  el.scanBtn.addEventListener("click", async () => {
    el.scanBtn.disabled = true;
    try {
      const prevByUrl = new Map();
      for (const old of state.tabs) {
        if (old.decision && old.decision.status === "done") {
          prevByUrl.set(old.cleanUrl, old.decision);
        }
      }
      const preservedExternal = state.tabs.filter((t) => t.isExternal);

      const scan = await scanAllChromeTabs({
        sourceLabel: state.currentSourceLabel || "Chrome-当前"
      });
      let reusedCount = 0;
      for (const t of scan.tabs) {
        if (prevByUrl.has(t.cleanUrl)) {
          t.decision = structuredClone(prevByUrl.get(t.cleanUrl));
          reusedCount += 1;
        }
      }

      state.tabs = [...scan.tabs, ...preservedExternal];
      const mergedStats = recomputeDuplicatesAndSources(state.tabs);
      state.scannedAt = scan.scannedAt;
      state.windowCount = scan.windowCount;
      state.activeFilter = "__all__";
      state.page = 1;

      await saveSession();
      renderStatsAndProgress();
      renderSourcesUi();
      renderCategoryNav();
      renderTabsList();

      const externalHint =
        preservedExternal.length > 0
          ? `，并保留已合并的 ${preservedExternal.length} 条外部来源记录（合并后唯一 ${mergedStats.uniqueCount} 个）`
          : "";
      showToast(
        `扫描完成：共 ${scan.windowCount} 个窗口、${scan.totalScanned} 个标签页（去重后 ${scan.uniqueCount} 个${
          reusedCount > 0 ? `，自动复用 ${reusedCount} 条历史分类` : ""
        }${externalHint}）。`,
        "success",
        5200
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
      showToast("请先扫描标签页或导入书签文件", "warning");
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
      description: "请描述该分类涵盖的网站类型与主题特征。",
      children: []
    };
    if (otherIdx >= 0) state.categories.splice(otherIdx, 0, newItem);
    else state.categories.push(newItem);
    renderCategoriesEditor();
  });

  el.resetCategoriesBtn.addEventListener("click", async () => {
    state.categories = normalizeCategories(structuredClone(DEFAULT_CATEGORIES));
    await saveSettings();
    renderCategoriesEditor();
    renderStatsAndProgress();
    renderCategoryNav();
    renderTabsList();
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
    if (!confirm("确定清空工作台缓存（含已扫描与外部导入记录）？（不会删除你的 API Key、分类目录或浏览器标签页）")) return;
    state.tabs = [];
    state.scannedAt = null;
    state.windowCount = 0;
    state.totalInputTokens = 0;
    state.activeFilter = "__all__";
    state.activeSourceFilter = "__all__";
    await chrome.storage.local.remove(STORAGE_KEYS.SESSION);
    renderStatsAndProgress();
    renderSourcesUi();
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
        deduplicate: el.optDedup.checked,
        includeSourceTag: shouldIncludeSourcePrefix()
      });
      const subText = res.createdSubFolders > 0 ? `、${res.createdSubFolders} 个二级子目录` : "";
      showToast(
        `🔖 已创建书签文件夹「${res.rootFolderTitle}」：共 ${res.createdFolders} 个一级目录${subText}、${res.createdBookmarks} 条书签！`,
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
      const extNote = res.skippedExternal > 0 ? `（已自动跳过 ${res.skippedExternal} 条外部导入记录）` : "";
      showToast(
        `🎨 分组完成：已将 ${res.groupedTabsCount} 个标签页归入 ${res.createdGroupsCount} 个彩色标签组${extNote}！`,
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
      deduplicate: el.optDedup.checked,
      rootFolderName: el.rootFolderNameInput.value,
      includeSourceTag: shouldIncludeSourcePrefix()
    });
    downloadTextFile(
      `tabprism_bookmarks_${new Date().toISOString().slice(0, 10)}.html`,
      html,
      "text/html;charset=utf-8"
    );
    showToast("已导出标准书签 HTML（含多级目录树），可直接导入任意浏览器！", "success");
  });

  el.exportMdBtn.addEventListener("click", () => {
    const md = buildMarkdownReport(state.tabs, state.categories, {
      deduplicate: el.optDedup.checked,
      includeSourceTag: shouldIncludeSourcePrefix()
    });
    downloadTextFile(
      `tabprism_report_${new Date().toISOString().slice(0, 10)}.md`,
      md,
      "text/markdown;charset=utf-8"
    );
    showToast("已导出 Markdown 梳理报告", "success");
  });

  el.exportJsonBtn.addEventListener("click", () => {
    const sourceStats = getSourceStats(state.tabs);
    const safeSourceSlug = (state.currentSourceLabel || "chrome")
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "_")
      .slice(0, 24);
    const payload = {
      version: "2.2.0",
      exportedAt: new Date().toISOString(),
      sourceLabel: state.currentSourceLabel || "Chrome-当前",
      sources: sourceStats.map((s) => s.label),
      provider: state.providerId,
      classifyEngine: state.classifyEngine,
      categories: state.categories,
      tabs: state.tabs
    };
    downloadTextFile(
      `tabprism_${safeSourceSlug}_${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify(payload, null, 2),
      "application/json;charset=utf-8"
    );
    showToast("已导出完整 JSON 备份（可直接导入另一浏览器合并整理）", "success");
  });

  // v2.2：AI 分类架构师 & 决策模型实战指南交互
  el.toggleArchitectBtn.addEventListener("click", () => {
    const willOpen = el.architectSection.classList.contains("hidden");
    el.architectSection.classList.toggle("hidden");
    if (willOpen) {
      renderArchitectControls();
      renderArchitectChat();
      el.architectSection.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  });

  el.toggleDecisionGuideBtn.addEventListener("click", () => {
    el.decisionGuideBox.classList.toggle("hidden");
  });

  el.methodologySelect.addEventListener("change", async () => {
    state.methodologyId = el.methodologySelect.value;
    await saveArchitectState();
    renderArchitectControls();
  });

  el.namingStyleSelect.addEventListener("change", async () => {
    state.namingStyleId = el.namingStyleSelect.value;
    await saveArchitectState();
    renderArchitectControls();
  });

  el.applyMethodologyBtn.addEventListener("click", async () => {
    const method = getMethodologyById(state.methodologyId);
    await applyCategoriesDraft(
      method.categories,
      `⚡ 已直接套用「${method.name}」预设目录（${method.categories.length} 个分类），可随时在下方继续与 AI 多轮微调！`
    );
  });

  el.askMethodologyBtn.addEventListener("click", async () => {
    const method = getMethodologyById(state.methodologyId);
    const naming = getNamingStyleById(state.namingStyleId);
    const prompt = `请严格采用「${method.name}」（${method.guidance}）与「${naming.label}」命名规范，结合我当前扫描/导入的网页域名与标题分布，量身定制一套适合 gemini-decision-1 精准分类的互斥目录（8–14 类，含显式 other 兜底），并简要说明核心分组逻辑。`;
    await sendArchitectMessage(prompt);
  });

  el.sendArchitectBtn.addEventListener("click", () => {
    sendArchitectMessage(el.architectInput.value);
  });

  el.architectInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendArchitectMessage(el.architectInput.value);
    }
  });

  el.copyArchitectPromptBtn.addEventListener("click", async () => {
    const prompt = buildSingleTurnClipboardPrompt(
      el.architectInput.value.trim(),
      state.architectChat,
      state.tabs,
      state.categories,
      { methodologyId: state.methodologyId, namingStyleId: state.namingStyleId }
    );
    await navigator.clipboard.writeText(prompt);
    showToast(
      "📋 已复制含完整上下文与决策模型法则的提示词！可粘贴到网页版 Gemini / Ask Gemini 多轮讨论，再把最终 JSON 贴入「网页版协作」一键导入。",
      "success",
      6000
    );
  });

  el.undoArchitectApplyBtn.addEventListener("click", async () => {
    if (!state.previousCategoriesBackup) return;
    const backup = state.previousCategoriesBackup;
    state.previousCategoriesBackup = null;
    state.categories = normalizeCategories(backup);
    await saveSettings();
    renderCategoriesEditor();
    renderStatsAndProgress();
    renderCategoryNav();
    renderTabsList();
    renderArchitectControls();
    renderArchitectChat();
    showToast("↶ 已撤回并恢复上一版分类目录", "info");
  });

  el.clearArchitectChatBtn.addEventListener("click", async () => {
    if (state.architectChat.length === 0) return;
    if (!confirm("确定清空「AI 分类架构师」的对话历史吗？（不会影响已保存的分类目录或标签页）")) return;
    state.architectChat = [];
    el.architectStatusHint.textContent = "";
    await saveArchitectState();
    renderArchitectChat();
    showToast("已开启新的分类讨论会话", "info");
  });

  el.closeDuplicatesBtn.addEventListener("click", async () => {
    const dupCount = state.tabs.filter(
      (t) => !t.isExternal && t.chromeTabId != null && t.isDuplicate && !t.pinned
    ).length;
    if (dupCount === 0) return;
    if (
      !confirm(
        `确认仅关闭当前浏览器中 ${dupCount} 个完全重复的副本标签页吗？\n\n每个网址都会保留 1 个主标签页，且不会关闭任何固定（Pinned）标签页或影响外部导入记录。`
      )
    ) {
      return;
    }
    try {
      const closed = await closeDuplicateTabs(state.tabs);
      state.tabs = state.tabs.filter(
        (t) => !(!t.isExternal && t.chromeTabId != null && t.isDuplicate && !t.pinned)
      );
      recomputeDuplicatesAndSources(state.tabs);
      await saveSession();
      renderStatsAndProgress();
      renderSourcesUi();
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
  renderDecisionGuideBox();
  renderArchitectControls();
  renderArchitectChat();
  renderStatsAndProgress();
  renderSourcesUi();
  renderCategoryNav();
  renderTabsList();
}

init();
