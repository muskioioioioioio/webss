import { prepareCompactTabItem } from "./rate-limiter.js";
import { portableTabs } from "./portable.js";
import { sessionQueue } from "./session-queue.js";
import { replaceDecision, probability, ambiguousInputs } from "./integrity.js";
import {
  CUSTOM_TAG_PRESETS,
  DEFAULT_CATEGORIES,
  SUBCATEGORY_SPLIT_MIN_TABS,
  SUBCATEGORY_SPLIT_RECOMMENDED_THRESHOLD,
  TAB_GROUP_COLORS,
  TAB_GROUP_COLOR_META,
  computeCategoriesFingerprint,
  countCategoryTreeNodes,
  findCategoryNodeByPath,
  formatCategoryPath,
  getCategoryTreeMaxDepth,
  normalizeCategories,
  normalizeSubcategories,
  resolveEffectiveCategoryKey,
  walkCategoryTree
} from "./categories.js";
import {
  DECISION_BATCH_SIZE,
  DECISIONS_ENDPOINT,
  DECISION_MODEL_ID,
  resolveDecisionProfile,
  VALUE_LABELS,
  classifySubcategoryBatchWithDecisionModel,
  classifyTabBatchWithDecisionModel,
  testDecisionApiKey
} from "./decisions-api.js";
import {
  GEMINI_STUDIO_BASE_URL,
  PROVIDER_PRESETS,
  buildTaxonomyPrompt,
  callGenerativeChat,
  classifyBatchWithGenerativeProvider,
  classifySubcategoryBatchWithGenerativeProvider,
  detectProviderFromApiKey,
  generateSubcategoriesWithProvider,
  generateTaxonomyWithProvider,
  parseManualTaxonomyJson,
  probeProviderAndRecommendModel,
  sanitizeApiKey
} from "./llm-providers.js";
import { sanitizeFavIconUrl, scanAllChromeTabs } from "./scanner.js";
import { SortingStage } from "./sorting-stage.js";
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
import { computeTagPillColors } from "./bookmarks-store.js";
import { createBookmarksWorkspace } from "./bookmarks-ui.js";
import { createRoundsWorkspace } from "./rounds-view.js";

const STORAGE_KEYS = {
  SETTINGS: "webss_settings_v2",
  LEGACY_SETTINGS: "webss_settings_v1",
  SESSION: "webss_session_v1",
  ARCHITECT: "webss_architect_v1",
  THEME: "webss_theme_v1",
  ISLAND_POS: "webss_island_pos_v1"
};

const LEGACY_STORAGE_KEYS = {
  SETTINGS: "gdo_settings_v2",
  LEGACY_SETTINGS: "gdo_settings_v1",
  SESSION: "gdo_session_v1",
  ARCHITECT: "gdo_architect_v1",
  THEME: "gdo_theme_v1"
};

const PAGE_SIZE = 80;

const ISLAND_PANEL_META = {
  import: {
    title: "1. 收集标签",
    subtitle: "扫描当前 Chrome 标签页，或拖入书签文件合并去重",
    wide: false
  },
  engine: {
    title: "2. 连接 AI",
    subtitle: "粘贴 API Key 自动识别，优先实测免费 Gemini 4",
    wide: false
  },
  architect: {
    title: "3. 信息架构师",
    subtitle: "个人信息架构（PARA / GTD / 主题库）与分类标准（Criteria）调优",
    wide: true
  },
  classify: {
    title: "4. 智能分类",
    subtitle: "批量归类并自动保存进度，低置信度项进入待确认",
    wide: false
  },
  output: {
    title: "5. 保存结果",
    subtitle: "新建独立书签夹、标签组或导出，绝不覆盖旧书签",
    wide: false
  },
  views: {
    title: "筛选视图",
    subtitle: "按队列或分类目录快速切换",
    wide: false
  },
  categories: {
    title: "分类目录",
    subtitle: "点选目录编辑，拖到另一个目录下可调整层级",
    wide: true
  }
};

const hasChromeStorage = typeof chrome !== "undefined" && Boolean(chrome?.storage?.local);

async function storageGet(keys) {
  if (hasChromeStorage) {
    try {
      return await chrome.storage.local.get(keys);
    } catch {
      return {};
    }
  }
  const result = {};
  const list = Array.isArray(keys) ? keys : [keys];
  for (const k of list) {
    try {
      const raw = localStorage.getItem(k);
      if (raw != null) result[k] = JSON.parse(raw);
    } catch {
      // ignore corrupted localStorage entries
    }
  }
  return result;
}

async function storageSet(obj) {
  if (hasChromeStorage) {
    try {
      await chrome.storage.local.set(obj);
      return true;
    } catch (err) {
      console.error("chrome.storage.local.set failed:", err);
      return false;
    }
  }
  let ok = true;
  for (const [k, v] of Object.entries(obj)) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {
      ok = false;
    }
  }
  return ok;
}

async function storageRemove(keyOrKeys) {
  if (hasChromeStorage) {
    try {
      await chrome.storage.local.remove(keyOrKeys);
    } catch {
      // ignore
    }
    return;
  }
  const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
  for (const k of keys) {
    try {
      localStorage.removeItem(k);
    } catch {
      // ignore
    }
  }
}

const state = {
  theme: "light", // "light" | "obsidian" | "dark"
  hasManualTheme: false,
  islandPos: { x: 0, y: 0 },
  isDraggingIsland: false,
  activeIslandPanel: null,
  lastIslandPanel: "import",
  quickActionMode: "classify", // "engine" | "classify" | "pause" | "review" | "reverify" | "output"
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
  decisionProfile: "google",
  jevDecision: { endpoint: DECISIONS_ENDPOINT, model: DECISION_MODEL_ID, apiKey: "" },
  decisionApiKey: "", // 决策模型专用 API Key（与对话模型 providerConfigs 严格物理隔离）
  confidenceThreshold: 0.7,
  concurrency: 2,
  currentSourceLabel: "Chrome-当前",
  methodologyId: "balanced_panorama",
  namingStyleId: "tag_concise",
  architectSessions: [],
  activeArchitectSessionId: null,
  architectChat: [],
  architectBusy: false,
  architectAbortController: null,
  previousCategoriesBackup: null,
  editorDraftCategories: null,
  newCatColor: "blue",
  categories: normalizeCategories(structuredClone(DEFAULT_CATEGORIES)),
  lastClassifiedFingerprint: "",
  tabs: [],
  scannedAt: null,
  windowCount: 0,
  totalInputTokens: 0,
  isRunning: false,
  runningLabel: "",
  sortingSpeed: 1,
  rateLimitNotice: "",
  splitProgress: null, // { categoryLabel, done, total }
  abortController: null,
  activeFilter: "__all__",
  activeSourceFilter: "__all__",
  searchQuery: "",
  sortBy: "value_desc",
  viewMode: "sorting",
  page: 1,
  catEditorSearch: "",
  catMergeOpen: false,
  catEditorMode: "create",
  catEditorSelectedPath: null,
  catEditorParentPath: [],
  catEditorCollapsed: new Set(),
  pendingCatMerges: []
};

const el = {
  // Dynamic Island Shell & Controls
  islandBackdrop: document.getElementById("islandBackdrop"),
  dynamicIsland: document.getElementById("dynamicIsland"),
  islandCompactBar: document.getElementById("islandCompactBar"),
  islandDragHandle: document.getElementById("islandDragHandle"),
  islandViewTriggerBtn: document.getElementById("islandViewTriggerBtn"),
  islandActiveViewLabel: document.getElementById("islandActiveViewLabel"),
  islandActiveViewCount: document.getElementById("islandActiveViewCount"),
  islandBrandBtn: document.getElementById("islandBrandBtn"),
  islandStatusDot: document.getElementById("islandStatusDot"),
  islandNav: document.getElementById("islandNav"),
  islandNavGlider: document.getElementById("islandNavGlider"),
  islandTabViews: document.getElementById("islandTabViews"),
  islandTabEngine: document.getElementById("islandTabEngine"),
  islandTabClassify: document.getElementById("islandTabClassify"),
  islandTabOutput: document.getElementById("islandTabOutput"),
  islandQuickScanBtn: document.getElementById("islandQuickScanBtn"),
  islandQuickClassifyBtn: document.getElementById("islandQuickClassifyBtn"),
  islandResetPosBtn: document.getElementById("islandResetPosBtn"),
  themeSwitcher: document.getElementById("themeSwitcher"),
  themeLightBtn: document.getElementById("themeLightBtn"),
  themeObsidianBtn: document.getElementById("themeObsidianBtn"),
  themeDarkBtn: document.getElementById("themeDarkBtn"),
  islandLiveStrip: document.getElementById("islandLiveStrip"),
  islandLiveOpenBtn: document.getElementById("islandLiveOpenBtn"),
  islandLiveText: document.getElementById("islandLiveText"),
  islandLivePercent: document.getElementById("islandLivePercent"),
  islandLiveFill: document.getElementById("islandLiveFill"),
  islandLivePauseBtn: document.getElementById("islandLivePauseBtn"),
  islandDrawer: document.getElementById("islandDrawer"),
  islandDrawerTitle: document.getElementById("islandDrawerTitle"),
  islandDrawerSubtitle: document.getElementById("islandDrawerSubtitle"),
  islandCloseBtn: document.getElementById("islandCloseBtn"),
  viewsPanel: document.getElementById("viewsPanel"),
  enginePanel: document.getElementById("enginePanel"),
  classifyPanel: document.getElementById("classifyPanel"),
  outputBar: document.getElementById("outputBar"),
  workspaceEngineBadge: document.getElementById("workspaceEngineBadge"),
  workspaceEngineLabel: document.getElementById("workspaceEngineLabel"),
  sidebarManageCatsBtn: document.getElementById("sidebarManageCatsBtn"),
  viewsToArchitectBtn: document.getElementById("viewsToArchitectBtn"),
  catsToArchitectBtn: document.getElementById("catsToArchitectBtn"),
  toolbarViewTriggerBtn: document.getElementById("toolbarViewTriggerBtn"),
  toolbarViewDot: document.getElementById("toolbarViewDot"),

  statsStrip: document.getElementById("statsStrip"),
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

  engineAdvancedDetails: document.getElementById("engineAdvancedDetails"),
  classifyEngineSelect: document.getElementById("classifyEngineSelect"),
  separateGeminiKeyBox: document.getElementById("separateGeminiKeyBox"),
  decisionProfile: document.getElementById("decisionProfile"),
  jevEndpoint: document.getElementById("jevEndpoint"),
  jevModel: document.getElementById("jevModel"),
  geminiDecisionKeyInput: document.getElementById("geminiDecisionKeyInput"),
  toggleDecisionKeyBtn: document.getElementById("toggleDecisionKeyBtn"),
  testDecisionKeyBtn: document.getElementById("testDecisionKeyBtn"),
  decisionKeyTestStatus: document.getElementById("decisionKeyTestStatus"),
  engineToArchitectBtn: document.getElementById("engineToArchitectBtn"),
  engineToClassifyBtn: document.getElementById("engineToClassifyBtn"),

  thresholdSlider: document.getElementById("thresholdSlider"),
  thresholdValue: document.getElementById("thresholdValue"),
  concurrencySelect: document.getElementById("concurrencySelect"),

  scanBtn: document.getElementById("scanBtn"),
  suggestCatsBtn: document.getElementById("suggestCatsBtn"),
  toggleArchitectBtn: document.getElementById("toggleArchitectBtn"),
  architectSection: document.getElementById("architectSection"),
  newArchitectSessionBtn: document.getElementById("newArchitectSessionBtn"),
  architectSessionsList: document.getElementById("architectSessionsList"),
  architectContextCard: document.getElementById("architectContextCard"),
  architectSessionTitle: document.getElementById("architectSessionTitle"),
  architectEngineBadge: document.getElementById("architectEngineBadge"),
  toggleDecisionGuideBtn: document.getElementById("toggleDecisionGuideBtn"),
  architectToCatsBtn: document.getElementById("architectToCatsBtn"),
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
  stopArchitectBtn: document.getElementById("stopArchitectBtn"),
  sendArchitectBtn: document.getElementById("sendArchitectBtn"),
  copyArchitectPromptBtn: document.getElementById("copyArchitectPromptBtn"),
  architectStatusHint: document.getElementById("architectStatusHint"),
  architectNextStepBtn: document.getElementById("architectNextStepBtn"),

  toggleImportBtn: document.getElementById("toggleImportBtn"),
  importSection: document.getElementById("importSection"),
  importStepStatus: document.getElementById("importStepStatus"),
  importNextStepBtn: document.getElementById("importNextStepBtn"),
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
  catUnsavedBadge: document.getElementById("catUnsavedBadge"),

  classifyDriftHint: document.getElementById("classifyDriftHint"),
  progressText: document.getElementById("progressText"),
  progressPercent: document.getElementById("progressPercent"),
  progressFill: document.getElementById("progressFill"),
  progressSub: document.getElementById("progressSub"),

  optPreserveManual: document.getElementById("optPreserveManual"),
  startClassifyBtn: document.getElementById("startClassifyBtn"),
  reverifyReviewBtn: document.getElementById("reverifyReviewBtn"),
  pauseClassifyBtn: document.getElementById("pauseClassifyBtn"),
  reclassifyAllBtn: document.getElementById("reclassifyAllBtn"),
  clearCacheBtn: document.getElementById("clearCacheBtn"),
  classifyNextStepBtn: document.getElementById("classifyNextStepBtn"),

  categoriesEditorSection: document.getElementById("categoriesEditorSection"),
  catSubCountHint: document.getElementById("catSubCountHint"),
  newCategoryForm: document.getElementById("newCategoryForm"),
  catFormModeTitle: document.getElementById("catFormModeTitle"),
  catFormPathHint: document.getElementById("catFormPathHint"),
  catNewChildQuickBtn: document.getElementById("catNewChildQuickBtn"),
  newCatPreviewPill: document.getElementById("newCatPreviewPill"),
  catFormNameWarn: document.getElementById("catFormNameWarn"),
  newCatSwatches: document.getElementById("newCatSwatches"),
  newCatLabelInput: document.getElementById("newCatLabelInput"),
  catParentSelect: document.getElementById("catParentSelect"),
  newCatDescInput: document.getElementById("newCatDescInput"),
  catQuickTagChips: document.getElementById("catQuickTagChips"),
  catEditorSearchInput: document.getElementById("catEditorSearchInput"),
  toggleCatMergeBtn: document.getElementById("toggleCatMergeBtn"),
  catNewRootBtn: document.getElementById("catNewRootBtn"),
  catMergeBar: document.getElementById("catMergeBar"),
  catMergeSourceSelect: document.getElementById("catMergeSourceSelect"),
  catMergeTargetSelect: document.getElementById("catMergeTargetSelect"),
  confirmCatMergeBtn: document.getElementById("confirmCatMergeBtn"),
  categoriesList: document.getElementById("categoriesList"),
  addCategoryBtn: document.getElementById("addCategoryBtn"),
  resetCategoriesBtn: document.getElementById("resetCategoriesBtn"),
  saveCategoriesBtn: document.getElementById("saveCategoriesBtn"),
  saveAndReverifyCatsBtn: document.getElementById("saveAndReverifyCatsBtn"),

  outputPreviewSummary: document.getElementById("outputPreviewSummary"),
  optDedup: document.getElementById("optDedup"),
  optSkipTemp: document.getElementById("optSkipTemp"),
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
  listSubbar: document.getElementById("listSubbar"),
  splitCategoryBtn: document.getElementById("splitCategoryBtn"),
  clearSubcategoriesBtn: document.getElementById("clearSubcategoriesBtn"),
  workflowGuideBar: document.getElementById("workflowGuideBar"),
  splitBanner: document.getElementById("splitBanner"),
  sourceFilterSelect: document.getElementById("sourceFilterSelect"),
  searchInput: document.getElementById("searchInput"),
  sortSelect: document.getElementById("sortSelect"),
  modeSortBtn: document.getElementById("modeSortBtn"),
  modeListBtn: document.getElementById("modeListBtn"),
  modeChatBtn: document.getElementById("modeChatBtn"),
  modeRoundsBtn: document.getElementById("modeRoundsBtn"),
  modeBookmarksBtn: document.getElementById("modeBookmarksBtn"),
  openRoundsBtn: document.getElementById("openRoundsBtn"),
  chatToolbarTitle: document.getElementById("chatToolbarTitle"),
  roundsToolbarTitle: document.getElementById("roundsToolbarTitle"),
  islandTabBookmarks: document.getElementById("islandTabBookmarks"),
  bookmarksToolbarTitle: document.getElementById("bookmarksToolbarTitle"),
  sortingStageContainer: document.getElementById("sortingStageContainer"),
  acceptAllSuggestionsBtn: document.getElementById("acceptAllSuggestionsBtn"),
  tabsList: document.getElementById("tabsList"),
  roundsSection: document.getElementById("roundsSection"),
  bookmarksSection: document.getElementById("bookmarksSection"),

  confirmDialog: document.getElementById("confirmDialog"),
  confirmDialogTitle: document.getElementById("confirmDialogTitle"),
  confirmDialogMessage: document.getElementById("confirmDialogMessage"),
  confirmDialogCancelBtn: document.getElementById("confirmDialogCancelBtn"),
  confirmDialogOkBtn: document.getElementById("confirmDialogOkBtn"),
  roundsDialog: document.getElementById("roundsDialog")
};

let sortingStage = null;
let roundsWorkspace = null;
let bookmarksWorkspace = null;

function ensureBookmarksWorkspace() {
  if (bookmarksWorkspace) return bookmarksWorkspace;
  if (!el.bookmarksSection) return null;
  bookmarksWorkspace = createBookmarksWorkspace({
    container: el.bookmarksSection,
    showConfirmDialog,
    showToast,
    getWebssTabsSnapshot: () => ({ tabs: state.tabs, categories: state.categories }),
    storage: { get: storageGet, set: storageSet }
  });
  return bookmarksWorkspace;
}

function openBookmarksWorkspace() {
  closeIsland();
  setWorkspaceMode("bookmarks");
}

async function openTabInBrowser(tab) {
  if (!tab?.url) return;
  const canChromeTabs = typeof chrome !== "undefined" && Boolean(chrome?.tabs);
  if (!canChromeTabs) {
    window.open(tab.url, "_blank", "noopener,noreferrer");
    return;
  }
  if (tab.isExternal || tab.chromeTabId == null) {
    await chrome.tabs.create({ url: tab.url });
    return;
  }
  try {
    await chrome.tabs.update(tab.chromeTabId, { active: true });
    if (tab.windowId != null) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
  } catch {
    await chrome.tabs.create({ url: tab.url });
  }
}

let confirmFallbackBound = false;
function setupConfirmDialogFallback() {
  const dlg = el.confirmDialog;
  if (!dlg || confirmFallbackBound) return;
  confirmFallbackBound = true;
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dlg.addEventListener("pointerdown", (e) => {
      pressedOutside = outside(e);
    });
    dlg.addEventListener("pointerup", (e) => {
      if (pressedOutside && outside(e)) dlg.close();
    });
  }
}

function showConfirmDialog({
  title = "确认操作",
  message = "",
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = false
} = {}) {
  const dlg = el.confirmDialog;
  if (!dlg || typeof dlg.showModal !== "function") {
    return Promise.resolve(false);
  }
  setupConfirmDialogFallback();

  if (dlg.open) {
    dlg.close();
  }

  el.confirmDialogTitle.textContent = title;
  el.confirmDialogMessage.textContent = message;
  el.confirmDialogCancelBtn.textContent = cancelLabel;
  el.confirmDialogOkBtn.textContent = confirmLabel;
  el.confirmDialogOkBtn.className = danger ? "btn btn-danger-solid" : "btn btn-primary-mono";
  dlg.returnValue = "";

  return new Promise((resolve) => {
    dlg.addEventListener(
      "close",
      () => {
        const confirmed = dlg.returnValue === "confirm";
        dlg.returnValue = "";
        resolve(confirmed);
      },
      { once: true }
    );
    dlg.showModal();
  });
}

async function copyTextToClipboard(text) {
  if (!navigator?.clipboard?.writeText) {
    throw new Error("当前浏览器环境不允许自动写入剪贴板，请手动复制");
  }
  await navigator.clipboard.writeText(text);
}

/**
 * 同步用户手势内调用：当 custom_openai 指向非本机域名时，按需申请该 Origin 的主机权限
 */
function requestCustomOriginPermissionIfNeeded(providerId, baseUrl) {
  if (providerId !== "custom_openai") return Promise.resolve(true);
  if (typeof chrome === "undefined" || !chrome?.permissions?.request) return Promise.resolve(true);

  let u;
  try {
    u = new URL(String(baseUrl || "").trim());
  } catch {
    return Promise.resolve(true);
  }
  if (!/^https?:$/i.test(u.protocol)) return Promise.resolve(true);
  if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return Promise.resolve(true);

  try {
    return chrome.permissions.request({ origins: [`${u.origin}/*`] }).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

function validateActiveFilter() {
  const parsed = parseActiveFilter(state.activeFilter);
  if (parsed.type === "special") return;
  const cat = state.categories.find((c) => c.key === parsed.categoryKey);
  if (!cat) {
    state.activeFilter = "__all__";
    return;
  }
  if (parsed.type === "path" && parsed.pathKeys.length > 1) {
    if (!findCategoryNodeByPath(state.categories, parsed.pathKeys)) {
      for (let len = parsed.pathKeys.length - 1; len >= 1; len--) {
        const prefix = parsed.pathKeys.slice(0, len);
        if (findCategoryNodeByPath(state.categories, prefix)) {
          state.activeFilter = len === 1 ? prefix[0] : `path::${prefix.join("::")}`;
          return;
        }
      }
      state.activeFilter = cat.key;
    }
  }
}

function classificationStamp() {
  const model = state.classifyEngine === "gemini_decision"
    ? [state.decisionProfile,resolveDecisionProfile(state).model]
    : [state.providerId,getCurrentProviderConfig().model];
  return JSON.stringify([state.classifyEngine,...model,document.getElementById("includeNotes")?.checked || false]);
}
function getReverifyStats() {
  const uniqueTabs = getUniqueTabs().filter(t => /^(https?|file):/i.test(t.url));
  const catMap = getCategoryMap();
  const currentFp = computeCategoriesFingerprint(state.categories);
  const stamp = classificationStamp();

  const undecided = [];
  const reviewOrStale = [];
  let doneUnique = 0;
  let manualCount = 0;

  for (const t of uniqueTabs) {
    if (!t.decision || t.retryNeeded || t.decision.status === "error") {
      undecided.push(t);
      reviewOrStale.push(t);
      continue;
    }
    doneUnique += 1;
    if (t.decision.manualOverride) {
      manualCount += 1;
    }
    const effective = resolveEffectiveCategoryKey(t.decision, catMap);
    const hasMissingCat =
      t.decision.finalCategory &&
      t.decision.finalCategory !== "__review__" &&
      !catMap.has(t.decision.finalCategory);
    if ((t.decision.modelStamp && t.decision.modelStamp !== stamp) ||
        (t.decision.categoriesFingerprint && t.decision.categoriesFingerprint !== currentFp) ||
        t.decision.status === "error" || effective === "__review__" || hasMissingCat) {
      reviewOrStale.push(t);
    }
  }

  const categoriesChanged = Boolean(
    uniqueTabs.some(t=>t.decision?.modelStamp && t.decision.modelStamp !== stamp) ||
    doneUnique > 0 && state.lastClassifiedFingerprint && state.lastClassifiedFingerprint !== currentFp
  );

  return {
    currentFp,
    uniqueTabs,
    undecided,
    reviewOrStale,
    doneUnique,
    manualCount,
    categoriesChanged
  };
}

function getDockUniqueTabs(dockKey) {
  const catMap = getCategoryMap();
  return getUniqueTabs().filter((t) => {
    if (!t.decision) return false;
    return resolveEffectiveCategoryKey(t.decision, catMap) === dockKey;
  });
}

function syncSortingStage({ resetState = false } = {}) {
  if (state.viewMode !== "sorting" || !sortingStage) return;
  const visibleTabs = state.tabs.filter((t) => tabMatchesSourceFilter(t));
  const stats = getReverifyStats();
  sortingStage.setData(state.categories, visibleTabs, {
    threshold: state.confidenceThreshold,
    isRunning: state.isRunning,
    engineReady: isEngineConfigured(),
    categoriesChanged: stats.categoriesChanged,
    resetState
  });
}

function ensureSortingStage() {
  if (sortingStage || !el.sortingStageContainer) return sortingStage;
  sortingStage = new SortingStage(el.sortingStageContainer, {
    onManualAssign: async (tab, toKey) => {
      if (!tab) return;
      await manuallyAssignCategory(tab, toKey, { skipSortingSync: true });
      const cat = state.categories.find((c) => c.key === toKey);
      const label = toKey === "__review__" ? "待人工确认" : cat?.label || toKey;
      showToast(`已归入「${label}」`, "success");
    },
    onThresholdChange: (val) => {
      state.confidenceThreshold = Number(val);
      el.thresholdSlider.value = String(state.confidenceThreshold);
      el.thresholdValue.textContent = state.confidenceThreshold.toFixed(2);
      applyThresholdToExistingDecisions();
      scheduleSaveSettings();
      scheduleSaveSession();
      renderStatsAndProgress();
      renderCategoryNav();
      renderTabsList();
      syncSortingStage();
    },
    onOpenTab: (tab) => openTabInBrowser(tab),
    onRequestClassify: () => runClassification({ scope: "auto" }),
    onRequestReverify: (scope = "all") => runClassification({ scope }),
    onRequestReverifyDock: (dockKey) => {
      const dockTabs = getDockUniqueTabs(dockKey);
      if (dockTabs.length === 0) {
        showToast("当前分组暂无可重新验证的网页", "info");
        return;
      }
      const catLabel =
        dockKey === "__review__"
          ? "待人工确认"
          : getCategoryMap().get(dockKey)?.label || dockKey;
      runClassification({
        targetTabs: dockTabs,
        scope: "custom",
        preserveManual: false,
        label: `重验「${catLabel}」中...`
      });
    },
    onRequestReverifyTab: (tab) => {
      if (!tab) return;
      runClassification({
        targetTabs: [tab],
        scope: "custom",
        preserveManual: false,
        label: "单页重新验证中..."
      });
    },
    onRequestPause: () => state.abortController?.abort(),
    onRequestScan: () => el.scanBtn.click(),
    onRequestImport: () => openIslandPanel("import"),
    onRequestEngine: () => openIslandPanel("engine", { focusEl: getEngineFocusTarget() }),
    onRequestSplitCategory: (catKey) => runSubcategorySplit(catKey, { forceRegenerate: false }),
    onSpeedChange: (speed) => {
      state.sortingSpeed = Number(speed) || 1;
    }
  });
  return sortingStage;
}

function ensureRoundsWorkspace() {
  if (!roundsWorkspace && el.roundsSection) {
    roundsWorkspace = createRoundsWorkspace({
      rootEl: el.roundsSection,
      dialogEl: el.roundsDialog,
      getAppContext: () => ({
        tabs: state.tabs,
        categories: state.categories,
        settings: {
          providerId: state.providerId,
          providerConfigs: state.providerConfigs,
          classifyEngine: state.classifyEngine,
          decisionProfile: state.decisionProfile,
          jevDecision: state.jevDecision,
          decisionApiKey: state.decisionApiKey,
          confidenceThreshold: state.confidenceThreshold,
          concurrency: state.concurrency
        }
      }),
      onToast: (msg, type, ms, action) => showToast(msg, type, ms, action),
      requestCustomOriginPermission: (baseUrl) => requestCustomOriginPermissionIfNeeded("custom_openai", baseUrl),
      onSyncToMain: async ({ categories, assignmentsByKey }) => {
        state.categories = normalizeCategories(categories);
        state.editorDraftCategories = structuredClone(state.categories);
        const currentFp = computeCategoriesFingerprint(state.categories);
        let updatedCount = 0;

        for (const tab of getUniqueTabs()) {
          const k = tab.cleanUrl || tab.url || "";
          const mapped = assignmentsByKey?.[k];
          if (!mapped || (tab.decision?.manualOverride && !mapped.manualOverride)) continue;
          const conf = Number(mapped.confidence) || 0;
          const isManual = Boolean(mapped.manualOverride);
          const nextDec = {
            ...(tab.decision || {
              topCandidates: [],
              valueScore: 2,
              valueLevel: 2,
              usefulProb: null,
              usefulConfidence: null,
              likelyTemporary: false,
              inputTokens: 0
            }),
            predictedCategory: mapped.finalCategory,
            finalCategory: mapped.finalCategory,
            categoryConfidence: conf || (isManual ? 1 : 0),
            needsReview: false,
            status: "done",
            errorMessage: "",
            manualOverride: isManual,
            categoriesFingerprint: currentFp
          };
          if (mapped.finalSubcategory) {
            nextDec.predictedSubcategory = mapped.finalSubcategory;
            nextDec.finalSubcategory = mapped.finalSubcategory;
            nextDec.subcategoryConfidence = conf || (isManual ? 1 : 0);
            nextDec.subTopCandidates = [];
            nextDec.subNeedsReview = false;
            nextDec.subManualOverride = isManual;
          } else {
            delete nextDec.predictedSubcategory;
            delete nextDec.finalSubcategory;
            delete nextDec.subcategoryConfidence;
            delete nextDec.subTopCandidates;
            delete nextDec.subNeedsReview;
            delete nextDec.subManualOverride;
          }
          if (Array.isArray(mapped.finalCategoryPath) && mapped.finalCategoryPath.length > 0) {
            nextDec.finalCategoryPath = [...mapped.finalCategoryPath];
          } else {
            delete nextDec.finalCategoryPath;
          }
          tab.decision = nextDec;
          updatedCount += 1;
        }

        syncDuplicateDecisions();
        state.lastClassifiedFingerprint = currentFp;
        validateActiveFilter();
        await saveSettings();
        await saveSession();
        renderCategoriesEditor();
        renderStatsAndProgress();
        renderCategoryNav();
        renderTabsList();
        syncSortingStage({ resetState: true });
        showToast(
          `已同步回主工作台：${state.categories.length} 个目录、${updatedCount} 条已分类网页`,
          "success",
          5000
        );
      }
    });
  }
  return roundsWorkspace;
}

function setWorkspaceMode(mode) {
  const next =
    mode === "sorting" || mode === "chat" || mode === "rounds" || mode === "bookmarks"
      ? mode
      : "list";
  state.viewMode = next;
  el.modeSortBtn?.classList.toggle("active", next === "sorting");
  el.modeListBtn?.classList.toggle("active", next === "list");
  el.modeChatBtn?.classList.toggle("active", next === "chat");
  el.modeRoundsBtn?.classList.toggle("active", next === "rounds");
  el.modeBookmarksBtn?.classList.toggle("active", next === "bookmarks");
  el.modeSortBtn?.setAttribute("aria-pressed", next === "sorting" ? "true" : "false");
  el.modeListBtn?.setAttribute("aria-pressed", next === "list" ? "true" : "false");
  el.modeChatBtn?.setAttribute("aria-pressed", next === "chat" ? "true" : "false");
  el.modeRoundsBtn?.setAttribute("aria-pressed", next === "rounds" ? "true" : "false");
  el.modeBookmarksBtn?.setAttribute("aria-pressed", next === "bookmarks" ? "true" : "false");
  el.toggleArchitectBtn?.classList.toggle("active", next === "chat" && !state.activeIslandPanel);
  el.openRoundsBtn?.classList.toggle("active", next === "rounds" && !state.activeIslandPanel);
  el.islandTabBookmarks?.classList.toggle("active", next === "bookmarks" && !state.activeIslandPanel);

  el.sortingStageContainer?.classList.toggle("hidden", next !== "sorting");
  el.listSubbar?.classList.toggle("hidden", next !== "list");
  el.tabsList?.classList.toggle("hidden", next !== "list");
  el.architectSection?.classList.toggle("hidden", next !== "chat");
  el.roundsSection?.classList.toggle("hidden", next !== "rounds");
  el.bookmarksSection?.classList.toggle("hidden", next !== "bookmarks");
  el.chatToolbarTitle?.classList.toggle("hidden", next !== "chat");
  el.roundsToolbarTitle?.classList.toggle("hidden", next !== "rounds");
  el.bookmarksToolbarTitle?.classList.toggle("hidden", next !== "bookmarks");

  const resultsPane = document.querySelector(".results-pane");
  resultsPane?.classList.toggle("is-sorting-mode", next === "sorting");
  resultsPane?.classList.toggle("is-list-mode", next === "list");
  resultsPane?.classList.toggle("is-chat-mode", next === "chat");
  resultsPane?.classList.toggle("is-rounds-mode", next === "rounds");
  resultsPane?.classList.toggle("is-bookmarks-mode", next === "bookmarks");

  if (next === "sorting") {
    bookmarksWorkspace?.unmount?.();
    const stage = ensureSortingStage();
    const visibleTabs = state.tabs.filter((t) => tabMatchesSourceFilter(t));
    const stats = getReverifyStats();
    stage?.setData(state.categories, visibleTabs, {
      threshold: state.confidenceThreshold,
      isRunning: state.isRunning,
      engineReady: isEngineConfigured(),
      categoriesChanged: stats.categoriesChanged,
      resetState: false
    });
  } else {
    if (sortingStage) {
      sortingStage.pauseReplay();
    }
    if (next === "bookmarks") {
      ensureBookmarksWorkspace()?.mount();
    } else {
      bookmarksWorkspace?.unmount?.();
      if (next === "chat") {
        renderArchitectControls();
        renderArchitectChat();
        syncArchitectEngineBadge();
      } else if (next === "rounds") {
        ensureRoundsWorkspace()?.activate();
      }
    }
  }
  renderWorkflowGuideBar();
}

function getIslandPanelsMap() {
  return {
    views: el.viewsPanel,
    engine: el.enginePanel,
    classify: el.classifyPanel,
    categories: el.categoriesEditorSection,
    import: el.importSection,
    output: el.outputBar
  };
}

function getIslandTabsMap() {
  return {
    views: el.islandTabViews,
    engine: el.islandTabEngine,
    classify: el.islandTabClassify,
    categories: el.toggleCatsEditorBtn,
    import: el.toggleImportBtn,
    output: el.islandTabOutput
  };
}

function moveIslandNavGlider(panelId, { instant = false } = {}) {
  const glider = el.islandNavGlider;
  const tabBtn = getIslandTabsMap()[panelId];
  if (!glider || !tabBtn) return;

  tabBtn.scrollIntoView({ inline: "nearest", block: "nearest" });

  const left = tabBtn.offsetLeft;
  const width = tabBtn.offsetWidth;
  if (width <= 0) return;

  if (instant) {
    glider.style.transition = "none";
    glider.style.width = `${width}px`;
    glider.style.transform = `translate3d(${left}px, 0, 0)`;
    glider.classList.add("is-ready");
    void glider.offsetWidth;
    glider.style.transition = "";
  } else {
    glider.style.width = `${width}px`;
    glider.style.transform = `translate3d(${left}px, 0, 0)`;
    glider.classList.add("is-ready");
  }
}

function applyTheme(theme) {
  const next = theme === "dark" || theme === "obsidian" ? theme : "light";
  state.theme = next;
  document.documentElement.dataset.theme = next;
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) {
    meta.setAttribute("content", next === "dark" ? "dark" : "light");
  }
  for (const btn of [el.themeLightBtn, el.themeObsidianBtn, el.themeDarkBtn]) {
    if (!btn) continue;
    const active = btn.dataset.themeValue === next;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  sortingStage?._scheduleDraw();
  renderNewCategoryComposer();
  if (state.activeIslandPanel === "categories") {
    renderCategoriesEditor();
  }
}

const ISLAND_DRAG_IGNORE_SELECTOR =
  "button, input, select, textarea, a, label, summary, [contenteditable='true'], .island-nav, .island-view-pill";

function clampIslandOffset(x, y, width, height) {
  const vw = window.innerWidth || 1440;
  const vh = window.innerHeight || 900;
  const w = Math.max(180, width || el.dynamicIsland?.offsetWidth || 320);
  const h = Math.max(36, height || el.dynamicIsland?.offsetHeight || 36);
  const padX = 12;
  const minY = -2;
  const maxY = Math.max(minY, vh - h - 12);
  const maxX = Math.max(0, vw / 2 - w / 2 - padX);
  return {
    x: Math.round(Math.max(-maxX, Math.min(maxX, Number(x) || 0))),
    y: Math.round(Math.max(minY, Math.min(maxY, Number(y) || 0)))
  };
}

function syncIslandResetBtn() {
  if (!el.islandResetPosBtn) return;
  const moved = Math.abs(state.islandPos.x) >= 2 || Math.abs(state.islandPos.y) >= 2;
  el.islandResetPosBtn.classList.toggle("hidden", !moved);
}

function applyIslandPosition({
  x = state.islandPos.x,
  y = state.islandPos.y,
  clamp = true,
  animate = false,
  commitState = false
} = {}) {
  const island = el.dynamicIsland;
  if (!island) return { x: 0, y: 0 };
  const rect = island.getBoundingClientRect();
  const next = clamp
    ? clampIslandOffset(x, y, rect.width || island.offsetWidth, rect.height || island.offsetHeight)
    : { x: Math.round(Number(x) || 0), y: Math.round(Number(y) || 0) };

  if (animate) {
    island.classList.add("is-snapping");
    setTimeout(() => island.classList.remove("is-snapping"), 340);
  }
  island.style.setProperty("--island-x", `${next.x}px`);
  island.style.setProperty("--island-y", `${next.y}px`);
  if (commitState) {
    state.islandPos = next;
    syncIslandResetBtn();
  } else if (el.islandResetPosBtn) {
    const moved = Math.abs(next.x) >= 2 || Math.abs(next.y) >= 2;
    el.islandResetPosBtn.classList.toggle("hidden", !moved);
  }
  return next;
}

async function saveIslandPosition() {
  try {
    await storageSet({ [STORAGE_KEYS.ISLAND_POS]: state.islandPos });
  } catch {
    // ignore
  }
}

async function resetIslandPosition() {
  state.islandPos = { x: 0, y: 0 };
  applyIslandPosition({ x: 0, y: 0, clamp: false, animate: true, commitState: true });
  await saveIslandPosition();
}

function initIslandDragging() {
  const island = el.dynamicIsland;
  if (!island) return;

  let suppressNextClick = false;
  let dragCtx = null;

  const isInteractiveTarget = (target) => {
    if (!target || !(target instanceof Element)) return true;
    if (target.closest("#islandDragHandle")) return false;
    return Boolean(target.closest(ISLAND_DRAG_IGNORE_SELECTOR));
  };

  island.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const onHandle = Boolean(e.target.closest("#islandDragHandle"));
    const onCompactBar = Boolean(e.target.closest("#islandCompactBar"));
    const onExpandedDragZone = Boolean(
      e.target.closest(".island-expanded-topbar, .island-drawer-header")
    );
    if (!onHandle && !onCompactBar && !onExpandedDragZone) return;
    if (isInteractiveTarget(e.target)) return;

    const rect = island.getBoundingClientRect();
    dragCtx = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPosX: state.islandPos.x,
      startPosY: state.islandPos.y,
      width: rect.width || island.offsetWidth,
      height: rect.height || island.offsetHeight,
      threshold: onHandle ? 3 : 6,
      active: false
    };
  });

  window.addEventListener("pointermove", (e) => {
    if (!dragCtx || e.pointerId !== dragCtx.pointerId) return;
    const dx = e.clientX - dragCtx.startClientX;
    const dy = e.clientY - dragCtx.startClientY;
    if (!dragCtx.active) {
      if (Math.hypot(dx, dy) < dragCtx.threshold) return;
      dragCtx.active = true;
      state.isDraggingIsland = true;
      island.classList.add("is-dragging");
    }
    const clamped = clampIslandOffset(
      dragCtx.startPosX + dx,
      dragCtx.startPosY + dy,
      dragCtx.width,
      dragCtx.height
    );
    applyIslandPosition({ x: clamped.x, y: clamped.y, clamp: false, commitState: true });
  });

  const endDrag = async (e) => {
    if (!dragCtx || e.pointerId !== dragCtx.pointerId) return;
    const wasActive = dragCtx.active;
    dragCtx = null;
    if (!wasActive) return;

    state.isDraggingIsland = false;
    island.classList.remove("is-dragging");
    suppressNextClick = true;
    setTimeout(() => {
      suppressNextClick = false;
    }, 80);
    await saveIslandPosition();
  };

  window.addEventListener("pointerup", endDrag);
  window.addEventListener("pointercancel", endDrag);

  island.addEventListener(
    "click",
    (e) => {
      if (suppressNextClick) {
        e.preventDefault();
        e.stopPropagation();
        suppressNextClick = false;
      }
    },
    true
  );

  island.addEventListener("dblclick", (e) => {
    if (e.target.closest("#islandDragHandle, .island-expanded-brand")) {
      resetIslandPosition();
    }
  });
}

let islandMorphTimer = null;
let islandSheenTimer = null;
let islandMorphEndHandler = null;

function triggerIslandSheen() {
  const island = el.dynamicIsland;
  if (!island) return;
  clearTimeout(islandSheenTimer);
  island.classList.remove("is-sheening");
  void island.offsetWidth;
  island.classList.add("is-sheening");
  islandSheenTimer = setTimeout(() => {
    island.classList.remove("is-sheening");
  }, 440);
}

function morphDynamicIsland(mutateFn) {
  const island = el.dynamicIsland;
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  if (!island || reducedMotion) {
    mutateFn();
    applyIslandPosition({ x: state.islandPos.x, y: state.islandPos.y, clamp: true });
    return;
  }

  clearTimeout(islandMorphTimer);
  if (islandMorphEndHandler) {
    island.removeEventListener("transitionend", islandMorphEndHandler);
    islandMorphEndHandler = null;
  }

  const startRect = island.getBoundingClientRect();

  // 暂时卸载动画类并释放内联尺寸，测量目标真实宽高
  island.classList.remove("is-morphing");
  island.style.width = "";
  island.style.height = "";

  mutateFn();

  const endRect = island.getBoundingClientRect();
  applyIslandPosition({
    x: state.islandPos.x,
    y: state.islandPos.y,
    clamp: true
  });

  if (
    Math.abs(endRect.width - startRect.width) < 1 &&
    Math.abs(endRect.height - startRect.height) < 1
  ) {
    return;
  }

  // 锁定起始几何 → 强制回流 → 物理弹簧形变至目标几何 + 高光掠影
  island.style.width = `${startRect.width}px`;
  island.style.height = `${startRect.height}px`;
  void island.offsetWidth;

  island.classList.add("is-morphing");
  triggerIslandSheen();
  island.style.width = `${endRect.width}px`;
  island.style.height = `${endRect.height}px`;

  const finish = () => {
    clearTimeout(islandMorphTimer);
    if (islandMorphEndHandler) {
      island.removeEventListener("transitionend", islandMorphEndHandler);
      islandMorphEndHandler = null;
    }
    island.classList.remove("is-morphing");
    island.style.width = "";
    island.style.height = "";
    applyIslandPosition({ x: state.islandPos.x, y: state.islandPos.y, clamp: true });
    if (state.activeIslandPanel) {
      moveIslandNavGlider(state.activeIslandPanel, { instant: true });
    }
  };

  islandMorphEndHandler = (e) => {
    if (e.target === island && (e.propertyName === "width" || e.propertyName === "height")) {
      finish();
    }
  };
  island.addEventListener("transitionend", islandMorphEndHandler);
  islandMorphTimer = setTimeout(finish, 400);
}

function openIslandPanel(panelId, { focusEl = null } = {}) {
  if (panelId === "architect") {
    openArchitectWorkspace({ focusInput: true });
    return;
  }
  if (panelId === "bookmarks") {
    openBookmarksWorkspace();
    return;
  }

  const panels = getIslandPanelsMap();
  const tabs = getIslandTabsMap();
  const meta = ISLAND_PANEL_META[panelId];
  if (!meta || !panels[panelId]) return;

  if (state.activeIslandPanel === "categories") {
    if (panelId === "categories") return;
    closeIsland();
  }
  const wasOpen = Boolean(state.activeIslandPanel);
  state.activeIslandPanel = panelId;
  state.lastIslandPanel = panelId;

  morphDynamicIsland(() => {
    for (const [id, section] of Object.entries(panels)) {
      section?.classList.toggle("hidden", id !== panelId);
    }
    for (const [id, tabBtn] of Object.entries(tabs)) {
      tabBtn?.classList.toggle("active", id === panelId);
    }
    el.toggleArchitectBtn?.classList.remove("active");
    el.openRoundsBtn?.classList.remove("active");
    el.islandTabBookmarks?.classList.remove("active");

    el.islandDrawerTitle.textContent = meta.title;
    el.islandDrawerSubtitle.textContent = meta.subtitle;
    el.dynamicIsland.dataset.expanded = "true";
    el.dynamicIsland.dataset.wide = meta.wide ? "true" : "false";
    el.islandDrawer.classList.remove("hidden");

    if (panelId === "views") {
      renderCategoryNav();
    } else if (panelId === "categories") {
    resetDirectorySheet();
      state.editorDraftCategories = structuredClone(state.categories);
      state.catEditorSearch = "";
      state.catMergeOpen = false;
      state.catEditorMode = "create";
      state.catEditorSelectedPath = null;
      state.catEditorParentPath = [];
      state.catEditorCollapsed = new Set();
      state.pendingCatMerges = [];
      if (el.catEditorSearchInput) el.catEditorSearchInput.value = "";
      if (el.newCatLabelInput) el.newCatLabelInput.value = "";
      if (el.newCatDescInput) el.newCatDescInput.value = "";
      renderCategoriesEditor();
    } else if (panelId === "import") {
      renderSourcesUi();
      renderStepFootersAndOutputPreview();
    } else if (panelId === "output") {
      renderStepFootersAndOutputPreview();
    }
  });

  el.islandBackdrop.classList.add("is-open");

  // 滑动玻璃指示器跟随当前激活 Tab（首次展开即时定位，切换面板时物理弹性滑动）
  requestAnimationFrame(() => moveIslandNavGlider(panelId, { instant: !wasOpen }));

  if (focusEl && typeof focusEl.focus === "function") {
    setTimeout(() => focusEl.focus(), wasOpen ? 40 : 120);
  }
}

function closeIsland({ discardDraft = false } = {}) {
  if (!state.activeIslandPanel) return;
  const closingPanel = state.activeIslandPanel;
  if (closingPanel === "categories") {
    if (previousTree && state.catEditorMode === "edit" && !el.newCatLabelInput.value.trim()) returnToTree(true);
    else resetDirectorySheet();
  }
  const shouldAutoSaveCats =
    closingPanel === "categories" &&
    discardDraft !== true &&
    !state.isRunning &&
    hasUnsavedCategoryChanges();
  let autoSaveNextCats = null;
  let autoSavePrevTabs = null;
  if (shouldAutoSaveCats) {
    autoSaveNextCats = readCategoriesFromEditor();
    if (state.pendingCatMerges.length > 0) {
      autoSavePrevTabs = structuredClone(state.tabs);
      applyPendingCategoryMergesToTabs(state.pendingCatMerges);
    }
  }

  const panels = getIslandPanelsMap();
  const tabs = getIslandTabsMap();
  state.activeIslandPanel = null;
  state.editorDraftCategories = null;
  state.catEditorSearch = "";
  state.catMergeOpen = false;
  state.catEditorMode = "create";
  state.catEditorSelectedPath = null;
  state.catEditorParentPath = [];
  state.catEditorCollapsed = new Set();
  state.pendingCatMerges = [];

  el.islandNavGlider?.classList.remove("is-ready");

  morphDynamicIsland(() => {
    for (const section of Object.values(panels)) {
      section?.classList.add("hidden");
    }
    for (const tabBtn of Object.values(tabs)) {
      tabBtn?.classList.remove("active");
    }
    el.toggleArchitectBtn?.classList.toggle("active", state.viewMode === "chat");
    el.openRoundsBtn?.classList.toggle("active", state.viewMode === "rounds");
    el.islandTabBookmarks?.classList.toggle("active", state.viewMode === "bookmarks");

    el.dynamicIsland.dataset.expanded = "false";
    el.dynamicIsland.dataset.wide = "false";
    el.islandDrawer.classList.add("hidden");
  });

  el.islandBackdrop.classList.remove("is-open");

  if (autoSaveNextCats) {
    applyCategoriesDraft(
      autoSaveNextCats,
      `已自动保存目录修改（共 ${countCategoryTreeNodes(autoSaveNextCats)} 个目录）`,
      {
        preserveMissingChildren: false,
        enableUndo: true,
        undoTabsSnapshot: autoSavePrevTabs
      }
    );
  }
}

function toggleIslandPanel(panelId) {
  if (state.activeIslandPanel === panelId) {
    closeIsland();
  } else {
    openIslandPanel(panelId);
  }
}

function getEngineFocusTarget() {
  return state.classifyEngine === "gemini_decision"
    ? el.geminiDecisionKeyInput
    : el.apiKeyInput;
}

function isEngineConfigured() {
  if (state.classifyEngine === "gemini_decision") {
    const profile = resolveDecisionProfile(state);
    return Boolean(profile.apiKey && !profile.error);
  }
  const pid = state.providerId;
  if (pid === "local_codex" || pid === "chrome_builtin") {
    return true;
  }
  if (pid === "custom_openai") {
    return Boolean((state.providerConfigs.custom_openai?.baseUrl || "").trim());
  }
  return Boolean((state.providerConfigs[pid]?.apiKey || "").trim());
}

let toastTimer = null;
let toastHideTimer = null;
function showToast(message, type = "info", duration = 3800, action = null) {
  clearTimeout(toastTimer);
  clearTimeout(toastHideTimer);

  if (action && typeof action.onUndo === "function") {
    const msgSpan = document.createElement("span");
    msgSpan.textContent = message;
    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "bm-toast-undo";
    undoBtn.textContent = action.label || "撤回";
    undoBtn.addEventListener("click", () => {
      clearTimeout(toastTimer);
      clearTimeout(toastHideTimer);
      el.toast.classList.remove("is-visible");
      action.onUndo();
    });
    el.toast.replaceChildren(msgSpan, undoBtn);
  } else {
    el.toast.textContent = message;
  }

  el.toast.className = `toast ${type}`;
  requestAnimationFrame(() => {
    el.toast.classList.add("is-visible");
  });
  toastTimer = setTimeout(() => {
    el.toast.classList.remove("is-visible");
    toastHideTimer = setTimeout(() => {
      el.toast.classList.add("hidden");
    }, 240);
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
  if (typeof filter === "string" && filter.startsWith("path::")) {
    const pathKeys = filter.slice(6).split("::").filter(Boolean);
    if (pathKeys.length > 0) {
      return {
        type: "path",
        pathKeys,
        categoryKey: pathKeys[0],
        subcategoryKey: pathKeys[1] || ""
      };
    }
  }
  if (typeof filter === "string" && filter.startsWith("sub::")) {
    const rest = filter.slice(5);
    const sep = rest.indexOf("::");
    if (sep > 0) {
      const catKey = rest.slice(0, sep);
      const subKey = rest.slice(sep + 2);
      return {
        type: "path",
        pathKeys: [catKey, subKey],
        categoryKey: catKey,
        subcategoryKey: subKey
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
  return { type: "category", categoryKey: filter, pathKeys: [filter] };
}

function getTabEffectivePath(tab, catMap = getCategoryMap()) {
  const effRoot = resolveEffectiveCategoryKey(tab?.decision, catMap);
  if (!effRoot || effRoot === "__unclassified__" || effRoot === "__review__") {
    return [];
  }
  const decPath = Array.isArray(tab?.decision?.finalCategoryPath)
    ? tab.decision.finalCategoryPath.filter(Boolean)
    : null;
  if (decPath && decPath.length > 0 && decPath[0] === effRoot) {
    const valid = [];
    let list = state.categories;
    for (const seg of decPath) {
      const hit = Array.isArray(list) ? list.find((item) => item && item.key === seg) : null;
      if (!hit) break;
      valid.push(hit.key);
      list = hit.children || [];
    }
    if (valid.length > 0) return valid;
  }
  if (tab?.decision?.finalSubcategory) {
    const twoLevel = [effRoot, tab.decision.finalSubcategory];
    if (findCategoryNodeByPath(state.categories, twoLevel)) {
      return twoLevel;
    }
  }
  return [effRoot];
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

let settingsSaveTimer = null;
let sessionSaveTimer = null;

async function saveSettings() {
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = null;
  const ok = await storageSet({
    [STORAGE_KEYS.SETTINGS]: {
      providerId: state.providerId,
      providerConfigs: state.providerConfigs,
      classifyEngine: state.classifyEngine,
      decisionProfile: state.decisionProfile,
      jevDecision: state.jevDecision,
      decisionApiKey: state.decisionApiKey,
      confidenceThreshold: state.confidenceThreshold,
      concurrency: state.concurrency,
      currentSourceLabel: state.currentSourceLabel,
      categories: state.categories
    }
  });
  if (!ok) {
    showToast("保存设置至本地存储失败，请检查浏览器存储空间", "error");
  }
}

const sessions = sessionQueue(snapshot => storageSet({[STORAGE_KEYS.SESSION]: snapshot}));
let saveFailed = false;
async function saveSession() {
  clearTimeout(sessionSaveTimer);
  sessionSaveTimer = null;
  try {
    const result = await sessions.save({
      tabs: state.tabs,
      scannedAt: state.scannedAt,
      windowCount: state.windowCount,
      totalInputTokens: state.totalInputTokens,
      lastClassifiedFingerprint: state.lastClassifiedFingerprint
    });
    saveFailed = false;
    if (result === "recovery") showToast("常规存储写入失败，已保存到本机恢复区。", "warning");
  } catch {
    saveFailed = true;
    showToast("存储失败，请先导出 JSON，暂勿关闭工作台。", "error", 15000);
  }
  roundsWorkspace?.syncFromApp();
}

function scheduleSaveSettings() {
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = setTimeout(() => {
    saveSettings();
  }, 240);
}

function scheduleSaveSession() {
  clearTimeout(sessionSaveTimer);
  sessionSaveTimer = setTimeout(() => {
    saveSession();
  }, 240);
}

function flushPendingSaves() {
  if (settingsSaveTimer) {
    saveSettings();
  }
  if (sessionSaveTimer) {
    saveSession();
  }
  bookmarksWorkspace?.flushSave?.();
  roundsWorkspace?.flushSave();
}

async function saveArchitectState() {
  const active = ensureArchitectSessions();
  await storageSet({
    [STORAGE_KEYS.ARCHITECT]: {
      methodologyId: state.methodologyId,
      namingStyleId: state.namingStyleId,
      activeSessionId: state.activeArchitectSessionId || active.id,
      sessions: state.architectSessions.slice(0, 20).map((s) => ({
        id: s.id,
        title: s.title,
        updatedAt: s.updatedAt,
        messages: (s.messages || []).slice(-30)
      })),
      chat: (active.messages || []).slice(-30)
    }
  });
}

async function saveTheme(theme) {
  state.hasManualTheme = true;
  applyTheme(theme);
  await storageSet({ [STORAGE_KEYS.THEME]: state.theme });
}

async function loadState() {
  const data = await storageGet([
    ...Object.values(STORAGE_KEYS),
    ...Object.values(LEGACY_STORAGE_KEYS)
  ]);

  const savedTheme = data[STORAGE_KEYS.THEME] ?? data[LEGACY_STORAGE_KEYS.THEME];
  state.hasManualTheme =
    savedTheme === "dark" || savedTheme === "light" || savedTheme === "obsidian";
  const initialTheme = state.hasManualTheme ? savedTheme : "light";
  applyTheme(initialTheme);

  const savedPos = data[STORAGE_KEYS.ISLAND_POS];
  if (savedPos && typeof savedPos === "object") {
    applyIslandPosition({
      x: Number(savedPos.x) || 0,
      y: Number(savedPos.y) || 0,
      clamp: true,
      commitState: true
    });
  } else {
    syncIslandResetBtn();
  }

  const settings = data[STORAGE_KEYS.SETTINGS] ?? data[LEGACY_STORAGE_KEYS.SETTINGS];
  const legacy = data[STORAGE_KEYS.LEGACY_SETTINGS] ?? data[LEGACY_STORAGE_KEYS.LEGACY_SETTINGS];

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
    if (
      state.providerConfigs.gemini?.model === "gemini-3.8-flash" &&
      !(state.providerConfigs.gemini?.apiKey || "").trim()
    ) {
      state.providerConfigs.gemini.model = "gemini-4-hydrogen";
    }
    state.classifyEngine = settings.classifyEngine || "gemini_decision";
    state.decisionProfile = settings.decisionProfile === "jev" ? "jev" : "google";
    if (settings.jevDecision) state.jevDecision = { ...state.jevDecision, ...settings.jevDecision };
    state.decisionApiKey = String(settings.decisionApiKey || "").trim();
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

  const original = data[STORAGE_KEYS.SESSION] ?? data[LEGACY_STORAGE_KEYS.SESSION];
  const session = await sessions.load(original).catch(() => {
    showToast("无法读取备用恢复区，已尝试加载常规会话。","warning");
    return original;
  });
  if (session && session !== original) showToast("已恢复上次未正常保存的会话。","warning");
  if (session && Array.isArray(session.tabs)) {
    state.tabs = session.tabs;
    recomputeDuplicatesAndSources(state.tabs);
    state.scannedAt = session.scannedAt || null;
    state.windowCount = session.windowCount || 0;
    state.totalInputTokens = session.totalInputTokens || 0;
    state.lastClassifiedFingerprint = String(session.lastClassifiedFingerprint || "");
  }

  const architect = data[STORAGE_KEYS.ARCHITECT] ?? data[LEGACY_STORAGE_KEYS.ARCHITECT];
  if (architect && typeof architect === "object") {
    state.methodologyId = getMethodologyById(architect.methodologyId).id;
    state.namingStyleId = getNamingStyleById(architect.namingStyleId).id;
    if (Array.isArray(architect.sessions) && architect.sessions.length > 0) {
      state.architectSessions = architect.sessions
        .filter((s) => s && typeof s === "object")
        .slice(0, 20)
        .map((s) => ({
          id: String(s.id || makeArchitectSessionId()),
          title: String(s.title || "新分类对话"),
          updatedAt: Number(s.updatedAt) || Date.now(),
          messages: Array.isArray(s.messages) ? s.messages.slice(-30) : []
        }));
      state.activeArchitectSessionId = String(architect.activeSessionId || "");
    } else if (Array.isArray(architect.chat)) {
      state.architectChat = architect.chat;
      state.architectSessions = [];
      state.activeArchitectSessionId = null;
    }
  }
  ensureArchitectSessions();

  validateActiveFilter();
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
  el.testLocalBtn.classList.toggle("hidden", needsKey);

  if (el.apiKeyLabel) {
    el.apiKeyLabel.textContent =
      pid === "custom_openai"
        ? "对话模型专用 API Key（本地 Ollama 可留空）"
        : "对话模型专用 API Key（与决策模型严格隔离）";
  }

  if (pid === "chrome_builtin") {
    el.baseUrlLabel.textContent = "端侧模型状态检测（无需 API Key）";
    el.baseUrlInput.value = "Chrome Built-in LanguageModel (Gemini Nano)";
    el.baseUrlInput.disabled = true;
    el.testLocalBtn.textContent = "检测端侧 AI";
  } else {
    el.baseUrlLabel.textContent =
      pid === "local_codex"
        ? "本地 Codex 桥接地址"
        : "OpenAI 兼容接口 Base URL（如 http://127.0.0.1:11434/v1）";
    el.baseUrlInput.disabled = false;
    el.baseUrlInput.value = cfg.baseUrl || preset.baseUrl;
    el.testLocalBtn.textContent = "检测连接";
  }

  el.apiKeyInput.placeholder = preset.keyPlaceholder;
  el.apiKeyInput.value = cfg.apiKey || "";
  el.providerNoteBox.textContent = preset.note;

  // 填充模型下拉框
  const models = Array.isArray(cfg.models) && cfg.models.length > 0 ? cfg.models : preset.fallbackModels;
  const modelOpts = models.map((m) => {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = m.label || m.id;
    return opt;
  });
  el.modelSelect.replaceChildren(...modelOpts);
  if (models.some((m) => m.id === cfg.model)) {
    el.modelSelect.value = cfg.model;
  } else if (models.length > 0) {
    el.modelSelect.value = models[0].id;
    state.providerConfigs[pid].model = models[0].id;
  }

  // 物理隔离：分类引擎与决策模型 Key 始终独立展示并独立绑定
  el.classifyEngineSelect.value = state.classifyEngine;
  if (el.separateGeminiKeyBox) {
    el.separateGeminiKeyBox.classList.remove("hidden");
  }
  renderDecisionProfile();
}

function renderDecisionProfile() {
  const backup = state.decisionProfile === "jev";
  el.decisionProfile.value = state.decisionProfile;
  el.jevEndpoint.value = state.jevDecision.endpoint;
  el.jevModel.value = state.jevDecision.model;
  document.getElementById("jevFields").classList.toggle("hidden", !backup);
  document.getElementById("decisionKeyLabel").textContent = backup ? "JEV 备用决策 Key" : "Google 官方决策 Key";
  el.geminiDecisionKeyInput.placeholder = backup ? "仅用于上方备用地址" : "Google AI Studio 决策模型专用 Key";
  el.geminiDecisionKeyInput.type = "password";
  el.toggleDecisionKeyBtn.textContent = "显示";
  el.geminiDecisionKeyInput.value = resolveDecisionProfile(state).apiKey;
  el.decisionKeyTestStatus.textContent = "";
}

function setDecisionKey(key) {
  if (state.decisionProfile === "jev") state.jevDecision.apiKey = key;
  else state.decisionApiKey = key;
}

async function allowDecisionProfile(profile) {
  if (profile.error) {
    showToast(profile.error, "error");
    return false;
  }
  if (profile.endpoint !== DECISIONS_ENDPOINT &&
      !await requestCustomOriginPermissionIfNeeded("custom_openai", profile.endpoint)) {
    showToast("未授予备用决策接口访问权限", "warning");
    return false;
  }
  return true;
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
      if (primary?.decision?.status === "done" && !primary.retryNeeded && !primary.decision.manualOverride && !t.decision?.manualOverride &&
          !t.decision?.subManualOverride && !t.archivedDecision) {
        t.decision = structuredClone(primary.decision);
      }
    }
  }
}

function applyThresholdToExistingDecisions() {
  const th = state.confidenceThreshold;
  for (const t of state.tabs) {
    if (!t.decision) continue;
    if (!t.decision.manualOverride && t.decision.status === "done") {
      const needsReview =
        t.ambiguousInput || t.decision.predictedCategory === "other" ||
        !probability(t.decision.categoryConfidence) || t.decision.categoryConfidence < th;
      t.decision.needsReview = needsReview;
      t.decision.finalCategory = needsReview
        ? "__review__"
        : t.decision.predictedCategory;
    }
    if (t.decision.predictedSubcategory && !t.decision.subManualOverride) {
      const subNeedsReview =
        t.decision.predictedSubcategory === "other" ||
        !probability(t.decision.subcategoryConfidence) || t.decision.subcategoryConfidence < th;
      t.decision.subNeedsReview = subNeedsReview;
      t.decision.finalSubcategory = subNeedsReview
        ? "other"
        : t.decision.predictedSubcategory;
      if (t.decision.finalCategoryPath?.[1] !== t.decision.finalSubcategory) {
        t.decision.finalCategoryPath = [t.decision.finalCategory, t.decision.finalSubcategory];
      }
    }
  }
}

function renderSourcesUi() {
  const stats = getSourceStats(state.tabs);

  // 1. 来源汇总条（在导入面板内）
  if (stats.length === 0) {
    el.sourcesSummaryBar.classList.add("hidden");
    el.sourcesSummaryBar.replaceChildren();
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
          const ok = await showConfirmDialog({
            title: "移除外部导入来源",
            message: `确定移除来源「${s.label}」的 ${s.total} 条导入记录吗？（仅移除当前工作台导入数据，不会改动原始文件）`,
            confirmLabel: "移除来源",
            danger: true
          });
          if (!ok) return;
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
          syncSortingStage({ resetState: true });
          showToast(`已移除来源「${s.label}」（共 ${res.removedCount} 条）`, "info");
        });
        pill.appendChild(rmBtn);
      }
      frag.appendChild(pill);
    }

    el.sourcesSummaryBar.replaceChildren(frag);
  }

  // 2. 右侧工具栏的来源筛选下拉框
  if (stats.length <= 1) {
    state.activeSourceFilter = "__all__";
    el.sourceFilterSelect.classList.add("hidden");
    const allOnlyOpt = document.createElement("option");
    allOnlyOpt.value = "__all__";
    allOnlyOpt.textContent = "全部来源";
    el.sourceFilterSelect.replaceChildren(allOnlyOpt);
  } else {
    if (
      state.activeSourceFilter !== "__all__" &&
      !stats.some((s) => s.label === state.activeSourceFilter)
    ) {
      state.activeSourceFilter = "__all__";
    }
    el.sourceFilterSelect.classList.remove("hidden");

    const opts = [];
    const allOpt = document.createElement("option");
    allOpt.value = "__all__";
    allOpt.textContent = `全部来源 (${stats.length})`;
    opts.push(allOpt);

    for (const s of stats) {
      const opt = document.createElement("option");
      opt.value = s.label;
      opt.textContent = `${s.isExternal ? "📁" : "🌐"} ${s.label} (${s.total})`;
      opts.push(opt);
    }
    el.sourceFilterSelect.replaceChildren(...opts);
    el.sourceFilterSelect.value = state.activeSourceFilter;
  }
}

function renderWorkflowGuideBar() {
  if (!el.workflowGuideBar) return;
  const total = state.tabs.length;
  if (total === 0 || state.isRunning || state.viewMode === "rounds" || state.viewMode === "bookmarks") {
    el.workflowGuideBar.classList.add("hidden");
    el.workflowGuideBar.replaceChildren();
    return;
  }

  const rStats = getReverifyStats();
  const uniqueCount = rStats.uniqueTabs.length;
  const doneUnique = rStats.doneUnique;
  const allClassified = uniqueCount > 0 && doneUnique === uniqueCount;
  const catMap = getCategoryMap();
  const reviewCount = rStats.uniqueTabs.filter(
    (t) => resolveEffectiveCategoryKey(t.decision, catMap) === "__review__"
  ).length;
  const engineReady = isEngineConfigured();

  const left = document.createElement("div");
  left.className = "workflow-guide-left";

  const pill = document.createElement("span");
  const text = document.createElement("span");
  text.className = "workflow-guide-text";

  const actions = document.createElement("div");
  actions.className = "workflow-guide-actions";

  if (!allClassified && !engineReady) {
    pill.className = "mac-pill is-amber";
    pill.textContent = "第 2 步";
    text.textContent = `已收集 ${total} 条（去重 ${uniqueCount} 条）。下一步：连接 AI 引擎（优先实测 Gemini 4）`;

    const primaryBtn = document.createElement("button");
    primaryBtn.type = "button";
    primaryBtn.className = "btn btn-primary-mono btn-sm";
    primaryBtn.textContent = "配置 AI 引擎";
    primaryBtn.addEventListener("click", () => {
      openIslandPanel("engine", {
        focusEl:
          state.classifyEngine === "gemini_decision"
            ? el.geminiDecisionKeyInput
            : el.apiKeyInput
      });
    });
    actions.append(primaryBtn);
  } else if (!allClassified && engineReady) {
    pill.className = "mac-pill is-blue";
    pill.textContent = "第 4 步";
    text.textContent =
      doneUnique > 0
        ? `已分类 ${doneUnique} / ${uniqueCount} 条，可继续完成剩余网页`
        : `AI 已就绪（${uniqueCount} 条待分类）。可先用信息架构师定目录，或直接开始分类`;

    const primaryBtn = document.createElement("button");
    primaryBtn.type = "button";
    primaryBtn.className = "btn btn-primary-mono btn-sm";
    primaryBtn.textContent = doneUnique > 0 ? "继续分类" : "开始分类";
    primaryBtn.addEventListener("click", () => {
      el.startClassifyBtn.click();
    });

    const archBtn = document.createElement("button");
    archBtn.type = "button";
    archBtn.className = "btn btn-subtle btn-sm";
    archBtn.textContent = "3. 信息架构师";
    archBtn.addEventListener("click", () => {
      openArchitectWorkspace();
    });
    actions.append(primaryBtn, archBtn);
  } else if (allClassified && rStats.categoriesChanged) {
    pill.className = "mac-pill is-amber";
    pill.textContent = "目录已更新";
    text.textContent = "分类目录或判断标准已调整，可按新目录重新验证分拣";

    const reverifyBtn = document.createElement("button");
    reverifyBtn.type = "button";
    reverifyBtn.className = "btn btn-primary-mono btn-sm";
    reverifyBtn.textContent = "按新目录重分";
    reverifyBtn.addEventListener("click", () => {
      runClassification({ scope: "all" });
    });

    const outputBtn = document.createElement("button");
    outputBtn.type = "button";
    outputBtn.className = "btn btn-subtle btn-sm";
    outputBtn.textContent = "5. 保存结果";
    outputBtn.addEventListener("click", () => {
      openIslandPanel("output");
    });
    actions.append(reverifyBtn, outputBtn);
  } else if (allClassified && reviewCount > 0) {
    pill.className = "mac-pill is-amber";
    pill.textContent = "待确认";
    text.textContent = `${uniqueCount} 条已分类，其中 ${reviewCount} 条低置信度项待确认`;

    const reviewBtn = document.createElement("button");
    reviewBtn.type = "button";
    reviewBtn.className = "btn btn-primary-mono btn-sm";
    reviewBtn.textContent = "查看待确认";
    reviewBtn.addEventListener("click", () => {
      if (state.viewMode === "sorting") {
        closeIsland();
        ensureSortingStage()?.openDockInspector("__review__");
      } else {
        state.activeFilter = "__review__";
        state.page = 1;
        if (state.viewMode !== "list") setWorkspaceMode("list");
        renderCategoryNav();
        renderTabsList();
      }
    });

    const outputBtn = document.createElement("button");
    outputBtn.type = "button";
    outputBtn.className = "btn btn-subtle btn-sm";
    outputBtn.textContent = "5. 保存结果";
    outputBtn.addEventListener("click", () => {
      openIslandPanel("output");
    });
    actions.append(reviewBtn, outputBtn);
  } else {
    pill.className = "mac-pill is-green";
    pill.textContent = "第 5 步";
    text.textContent = `${uniqueCount} 条已全部分类，可写入 Chrome 书签、生成标签组或重新验证分拣`;

    const outputBtn = document.createElement("button");
    outputBtn.type = "button";
    outputBtn.className = "btn btn-primary-mono btn-sm";
    outputBtn.textContent = "5. 保存 / 导出";
    outputBtn.addEventListener("click", () => {
      openIslandPanel("output");
    });

    const reverifyBtn = document.createElement("button");
    reverifyBtn.type = "button";
    reverifyBtn.className = "btn btn-subtle btn-sm";
    reverifyBtn.textContent = "重新分拣";
    reverifyBtn.addEventListener("click", () => {
      runClassification({ scope: "all" });
    });

    const viewBtn = document.createElement("button");
    viewBtn.type = "button";
    viewBtn.className = "btn btn-subtle btn-sm";
    viewBtn.textContent = state.viewMode === "sorting" ? "明细清单" : "分拣视图";
    viewBtn.addEventListener("click", () => {
      setWorkspaceMode(state.viewMode === "sorting" ? "list" : "sorting");
    });
    actions.append(outputBtn, reverifyBtn, viewBtn);
  }

  left.append(pill, text);
  el.workflowGuideBar.replaceChildren(left, actions);
  el.workflowGuideBar.classList.remove("hidden");
}

function renderStepFootersAndOutputPreview() {
  const total = state.tabs.length;
  const uniqueTabs = getUniqueTabs();
  const uniqueCount = uniqueTabs.length;
  const sourceStats = getSourceStats(state.tabs);
  const engineReady = isEngineConfigured();
  const liveDupCount = state.tabs.filter(
    (t) => !t.isExternal && t.chromeTabId != null && t.isDuplicate && !t.pinned
  ).length;
  const liveClassifiedCount = state.tabs.filter(
    (t) => !t.isExternal && t.chromeTabId != null && Boolean(t.decision)
  ).length;

  if (el.importStepStatus) {
    if (total === 0) {
      el.importStepStatus.textContent = "尚未收集标签页";
    } else {
      const srcNote = sourceStats.length > 1 ? ` · ${sourceStats.length} 个来源` : "";
      el.importStepStatus.textContent = `已收集 ${total} 条（去重后 ${uniqueCount} 条${srcNote}）`;
    }
  }
  if (el.importNextStepBtn) {
    el.importNextStepBtn.textContent = engineReady
      ? "2. 查看 AI 引擎 →"
      : "下一步：2. 连接 AI →";
  }

  if (el.outputPreviewSummary) {
    if (total === 0) {
      el.outputPreviewSummary.textContent = "收集标签页后将在此显示预计输出条数";
    } else {
      const dedup = Boolean(el.optDedup?.checked);
      const skipTemp = Boolean(el.optSkipTemp?.checked);
      const rows = state.tabs.filter(t=>!skipTemp || !t.decision?.likelyTemporary);
      const keptTabs = dedup ? [...new Set(rows.map(t=>t.cleanUrl || t.url))] : rows;
      const skippedTempCount = state.tabs.length - rows.length;
      const parts = [`预计输出 ${keptTabs.length} 条${dedup ? "（已去重）" : ""}`];
      if (skipTemp && skippedTempCount > 0) {
        parts.push(`已跳过 ${skippedTempCount} 条临时页`);
      }
      if (liveDupCount > 0) {
        parts.push(`浏览器中还有 ${liveDupCount} 个可安全关闭的重复副本`);
      }
      el.outputPreviewSummary.textContent = parts.join(" · ");
    }
  }

  if (el.closeDuplicatesBtn) {
    el.closeDuplicatesBtn.textContent =
      liveDupCount > 0 ? `关闭重复副本页 (${liveDupCount})` : "关闭重复副本页";
    el.closeDuplicatesBtn.title =
      liveDupCount > 0
        ? `安全关闭当前浏览器中 ${liveDupCount} 个未固定的重复副本`
        : "当前浏览器暂无未固定的重复副本";
  }

  const noTabsTip = total === 0 ? "请先第 1 步收集标签页" : "";
  if (el.saveBookmarksBtn) el.saveBookmarksBtn.title = noTabsTip;
  if (el.exportHtmlBtn) el.exportHtmlBtn.title = noTabsTip;
  if (el.exportMdBtn) el.exportMdBtn.title = noTabsTip;
  if (el.exportJsonBtn) el.exportJsonBtn.title = noTabsTip;
  if (el.applyTabGroupsBtn) {
    el.applyTabGroupsBtn.title =
      liveClassifiedCount === 0 ? "请先扫描本机活动标签页并完成分类" : "";
  }
}

function renderStatsAndProgress() {
  const total = state.tabs.length;
  const rStats = getReverifyStats();
  const uniqueTabs = rStats.uniqueTabs;
  const uniqueCount = uniqueTabs.length;
  const dupCount = state.tabs.filter(t=>t.isDuplicate).length;
  const doneUnique = rStats.doneUnique;
  const doneTotal = state.tabs.filter(t => !t.retryNeeded && t.decision?.status === "done").length;
  const drift = rStats.categoriesChanged;
  const reverifyReviewCount = rStats.reviewOrStale.length;
  const liveDupCount = state.tabs.filter((t) => !t.isExternal && t.chromeTabId != null && t.isDuplicate && !t.pinned).length;
  const liveClassifiedCount = state.tabs.filter((t) => !t.isExternal && t.chromeTabId != null && Boolean(t.decision)).length;
  const sourceStats = getSourceStats(state.tabs);

  el.statsStrip?.classList.toggle("hidden", total === 0);
  el.statTotal.textContent = String(total);
  el.statUnique.textContent = String(total - dupCount);
  el.statUnique.title = `其中 ${uniqueCount} 个独立页面参与模型分类，其余仅保留在备份中`;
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

  const decisionName = state.decisionProfile === "jev" ? "JEV · " + state.jevDecision.model : DECISION_MODEL_ID;
  el.decisionProfile.disabled = el.jevEndpoint.disabled = el.jevModel.disabled = state.isRunning;
  const usingDecisionApi = state.classifyEngine === "gemini_decision";
  const cfg = getCurrentProviderConfig();
  const engineLabel = usingDecisionApi
    ? decisionName + "（批量决策 · 18页/批）"
    : `${PROVIDER_PRESETS[state.providerId].name} · ${cfg.model}`;

  if (total === 0) {
    el.progressText.textContent = "等待收集标签页";
    el.progressSub.textContent = "第 1 步收集标签页后，一键开始实时分拣";
  } else if (state.isRunning && state.splitProgress) {
    el.progressText.textContent = `正在细分「${state.splitProgress.categoryLabel}」：${state.splitProgress.done} / ${state.splitProgress.total}`;
    el.progressSub.textContent =
      state.rateLimitNotice || `${engineLabel} · 已输入 ${state.totalInputTokens.toLocaleString()} tokens`;
  } else if (state.isRunning) {
    el.progressText.textContent = state.runningLabel || `分类中：${doneUnique} / ${uniqueCount}`;
    el.progressSub.textContent =
      state.rateLimitNotice || `${engineLabel} · 已输入 ${state.totalInputTokens.toLocaleString()} tokens`;
  } else if (doneUnique === uniqueCount && uniqueCount > 0) {
    const srcText = sourceStats.length > 1 ? ` · ${sourceStats.length} 个来源` : "";
    el.progressText.textContent = drift
      ? `分类设置已更新（${uniqueCount} 唯一 / 共 ${total} 条 · 可重验）`
      : `分类完成（${uniqueCount} 唯一 / 共 ${total} 条${srcText}）`;
    el.progressSub.textContent = `${engineLabel} · 消耗 ${state.totalInputTokens.toLocaleString()} tokens`;
  } else if (doneUnique > 0) {
    el.progressText.textContent = `已保存断点：${doneUnique} / ${uniqueCount}`;
    el.progressSub.textContent = `${engineLabel} · 可随时继续`;
  } else {
    const srcDesc =
      sourceStats.length > 1
        ? `已合并 ${sourceStats.length} 个来源共 ${total} 条`
        : state.windowCount > 0
          ? `已扫描 ${state.windowCount} 个窗口共 ${total} 条`
          : `已导入 ${total} 条记录`;
    el.progressText.textContent = `${srcDesc} · 待分类 ${uniqueCount} 条`;
    el.progressSub.textContent = `当前引擎：${engineLabel}`;
  }

  const hasTabs = total > 0;
  const hasAnyDecision = doneUnique > 0;
  const allClassified = hasTabs && uniqueCount > 0 && doneUnique === uniqueCount;
  const catMap = getCategoryMap();
  const reviewCount = uniqueTabs.filter(
    (t) => resolveEffectiveCategoryKey(t.decision, catMap) === "__review__"
  ).length;
  const engineReady = isEngineConfigured();

  // Sync workspace engine badge & readiness LED
  if (el.workspaceEngineLabel && el.workspaceEngineBadge) {
    const shortEngine = usingDecisionApi
      ? decisionName
      : `${PROVIDER_PRESETS[state.providerId].name} · ${cfg.model}`;
    el.workspaceEngineLabel.textContent = engineReady ? shortEngine : `${shortEngine} · 待配 Key`;
    el.workspaceEngineBadge.classList.toggle("needs-key", !engineReady);
  }

  // Sync Dynamic Island status dot
  if (el.islandStatusDot) {
    el.islandStatusDot.classList.toggle("is-running", state.isRunning);
    el.islandStatusDot.classList.toggle("is-review", !state.isRunning && (reviewCount > 0 || drift));
    el.islandStatusDot.classList.toggle("is-ready", !state.isRunning && allClassified && reviewCount === 0 && !drift);
  }

  // Sync Dynamic Island Live Activity strip (with FLIP height morph on enter/exit)
  if (el.islandLiveStrip && el.dynamicIsland) {
    const wasLive = el.dynamicIsland.dataset.live === "true";
    const willLive = Boolean(state.isRunning);
    if (wasLive !== willLive) {
      morphDynamicIsland(() => {
        el.islandLiveStrip.classList.toggle("hidden", !willLive);
        el.dynamicIsland.dataset.live = willLive ? "true" : "false";
      });
    }
    if (willLive) {
      el.islandLiveText.textContent = state.rateLimitNotice || el.progressText.textContent;
      el.islandLivePercent.textContent = `${pct}%`;
      el.islandLiveFill.style.width = `${pct}%`;
    }
  }

  // 智能流转分段快捷按钮：扫描 → 配 AI → 分类 / 继续 → 暂停 → 重分拣 / 复核(N) → 保存
  if (el.islandQuickScanBtn && el.islandQuickClassifyBtn) {
    el.islandQuickScanBtn.disabled = state.isRunning;
    el.islandQuickScanBtn.classList.toggle("active", !hasTabs && !state.isRunning);

    el.islandQuickClassifyBtn.classList.remove("active", "running", "review-mode");
    el.islandQuickClassifyBtn.disabled = false;

    if (state.isRunning) {
      state.quickActionMode = "pause";
      el.islandQuickClassifyBtn.textContent = "暂停";
      el.islandQuickClassifyBtn.title = "暂停当前分类任务（进度自动保存）";
      el.islandQuickClassifyBtn.classList.add("running");
    } else if (!hasTabs) {
      state.quickActionMode = "classify";
      el.islandQuickClassifyBtn.textContent = "分类";
      el.islandQuickClassifyBtn.title = "请先第 1 步扫描标签页或导入书签";
    } else if (allClassified && drift) {
      state.quickActionMode = "reverify";
      el.islandQuickClassifyBtn.textContent = "重分拣";
      el.islandQuickClassifyBtn.title = "分类目录或规则已更新，点击按新目录重新验证分拣";
      el.islandQuickClassifyBtn.classList.add("review-mode");
    } else if (allClassified && reviewCount > 0) {
      state.quickActionMode = "review";
      el.islandQuickClassifyBtn.textContent = `复核 ${reviewCount}`;
      el.islandQuickClassifyBtn.title = `查看 ${reviewCount} 个待人工确认标签页`;
      el.islandQuickClassifyBtn.classList.add("review-mode");
    } else if (allClassified) {
      state.quickActionMode = "output";
      el.islandQuickClassifyBtn.textContent = "5 保存";
      el.islandQuickClassifyBtn.title = "第 5 步：保存书签、创建标签组或导出备份";
      el.islandQuickClassifyBtn.classList.add("active");
    } else if (!engineReady) {
      state.quickActionMode = "engine";
      el.islandQuickClassifyBtn.textContent = "配 AI";
      el.islandQuickClassifyBtn.title = "第 2 步：填写 API Key 或启用本地 Codex 后即可开始分类";
      el.islandQuickClassifyBtn.classList.add("active");
    } else {
      state.quickActionMode = "classify";
      el.islandQuickClassifyBtn.textContent = doneUnique > 0 ? "继续" : "分类";
      el.islandQuickClassifyBtn.title = doneUnique > 0 ? "继续未完成的分类" : "第 4 步：开始 AI 实时分拣";
      el.islandQuickClassifyBtn.classList.add("active");
    }
  }

  if (total === 0) {
    const step2El = el.tabsList?.querySelector('.onboarding-step[data-step="2"]');
    if (step2El) {
      step2El.classList.toggle("is-done", engineReady);
      const pill = step2El.querySelector(".onboarding-step-pill");
      if (pill) pill.classList.toggle("hidden", !engineReady);
    }
    const emptyEngineBtn = document.getElementById("emptyEngineBtn");
    if (emptyEngineBtn) {
      emptyEngineBtn.textContent = engineReady ? "2. AI 已就绪" : "2. 配置 AI";
    }
  }

  el.suggestCatsBtn.disabled = !hasTabs || state.isRunning || state.architectBusy;
  el.suggestCatsBtn.title = hasTabs
    ? "根据已收集标签页一键生成推荐目录"
    : "请先第 1 步收集标签页";

  el.classifyDriftHint?.classList.toggle("hidden", !drift);

  el.startClassifyBtn.disabled = !hasTabs || state.isRunning;
  el.startClassifyBtn.textContent =
    doneUnique > 0 && doneUnique < uniqueCount
      ? "继续分类"
      : drift
        ? "按新目录重分"
        : allClassified
          ? "重新验证分拣"
          : "开始分类";
  el.startClassifyBtn.title = !hasTabs
    ? "请先第 1 步收集标签页"
    : allClassified
      ? "用当前目录与规则重新验证已收集网页（可在上方勾选是否保留手动归类）"
      : "开始 AI 实时分拣";

  if (el.reverifyReviewBtn) {
    el.reverifyReviewBtn.disabled = !hasTabs || state.isRunning || reverifyReviewCount === 0;
    el.reverifyReviewBtn.textContent =
      reverifyReviewCount > 0 ? `仅重验待确认 (${reverifyReviewCount})` : "仅重验待确认";
    el.reverifyReviewBtn.title =
      reverifyReviewCount > 0
        ? `仅重新验证 ${reverifyReviewCount} 条待确认 / 失效分类 / 尚未分类网页`
        : "当前没有待确认或失效分类网页";
  }

  el.pauseClassifyBtn.classList.toggle("hidden", !state.isRunning);
  el.reclassifyAllBtn.disabled = !hasAnyDecision || state.isRunning;
  el.clearCacheBtn.disabled = !hasTabs || state.isRunning;

  if (el.saveCategoriesBtn) {
    el.saveCategoriesBtn.disabled = state.isRunning;
  }
  if (el.resetCategoriesBtn) {
    el.resetCategoriesBtn.disabled = state.isRunning;
  }
  el.saveAndReverifyCatsBtn?.classList.toggle("hidden", doneUnique === 0);
  if (el.saveAndReverifyCatsBtn) {
    el.saveAndReverifyCatsBtn.disabled = state.isRunning;
  }

  el.saveBookmarksBtn.disabled = !hasTabs || state.isRunning;
  el.applyTabGroupsBtn.disabled = liveClassifiedCount === 0 || state.isRunning;
  el.exportHtmlBtn.disabled = !hasTabs;
  el.exportMdBtn.disabled = !hasTabs;
  el.exportJsonBtn.disabled = !hasTabs;
  el.closeDuplicatesBtn.disabled = liveDupCount === 0 || state.isRunning;

  renderWorkflowGuideBar();
  renderStepFootersAndOutputPreview();
  syncArchitectEngineBadge();
}

function renderCategoryNav() {
  if (state.tabs.length === 0) {
    const emptyNav = document.createElement("div");
    emptyNav.className = "empty-nav";
    emptyNav.textContent = "点击「扫描」或「导入」获取标签页后，将在此呈现智能视图与层级分类树";
    el.categoryNav.replaceChildren(emptyNav);
    if (el.islandActiveViewLabel) el.islandActiveViewLabel.textContent = "全部标签页";
    if (el.islandActiveViewCount) el.islandActiveViewCount.textContent = "0";
    if (el.toolbarViewDot) el.toolbarViewDot.className = "color-dot dot-grey";
    return;
  }

  const catMap = getCategoryMap();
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
  const pathCounts = new Map();

  for (const c of state.categories) {
    counts[c.key] = 0;
    uniqueCountsByCat[c.key] = 0;
  }

  for (const t of visibleTabs) {
    if (t.isDuplicate) counts.__duplicates__ += 1;
    const fc = resolveEffectiveCategoryKey(t.decision, catMap);
    if (fc === "__unclassified__") {
      counts.__unclassified__ += 1;
      continue;
    }
    if (fc === "__review__") {
      counts.__review__ += 1;
    } else if (counts[fc] !== undefined) {
      counts[fc] += 1;
      if (!t.isDuplicate) uniqueCountsByCat[fc] += 1;

      const effPath = getTabEffectivePath(t, catMap);
      for (let d = 1; d <= effPath.length; d++) {
        const prefixKey = effPath.slice(0, d).join("::");
        pathCounts.set(prefixKey, (pathCounts.get(prefixKey) || 0) + 1);
      }
    }

    if (t.decision.valueLevel === 3) counts.__high_value__ += 1;
    if (t.decision.likelyTemporary) counts.__temp__ += 1;
  }

  // 同步收起态灵动岛当前视图胶囊与工具栏色点
  let activeLabel = "全部标签页";
  let activeCount = counts.__all__;
  let activeDotColor = "grey";

  const specialViews = [
    { key: "__all__", label: "全部标签页", count: counts.__all__, color: "grey" },
    { key: "__review__", label: "待人工确认", count: counts.__review__, color: "orange" },
    { key: "__high_value__", label: "核心高价值资产", count: counts.__high_value__, color: "purple" },
    { key: "__duplicates__", label: "重复标签页", count: counts.__duplicates__, color: "cyan" },
    { key: "__temp__", label: "疑似临时 / 登录页", count: counts.__temp__, color: "yellow" }
  ];
  if (counts.__unclassified__ > 0) {
    specialViews.push({ key: "__unclassified__", label: "尚未分类", count: counts.__unclassified__, color: "grey" });
  }

  const parsedActive = parseActiveFilter(state.activeFilter);
  const matchedSpecial = specialViews.find((v) => v.key === state.activeFilter);
  if (matchedSpecial) {
    activeLabel = matchedSpecial.label;
    activeCount = matchedSpecial.count;
    activeDotColor = matchedSpecial.color;
  } else if (parsedActive.type === "path" && parsedActive.pathKeys.length > 0) {
    const node = findCategoryNodeByPath(state.categories, parsedActive.pathKeys);
    const rootCat = state.categories.find((c) => c.key === parsedActive.pathKeys[0]);
    if (node && rootCat) {
      activeLabel = formatCategoryPath(state.categories, parsedActive.pathKeys);
      activeCount = pathCounts.get(parsedActive.pathKeys.join("::")) || 0;
      activeDotColor = node.color || rootCat.color || "blue";
    }
  } else {
    const matchedCat = state.categories.find((c) => c.key === state.activeFilter);
    if (matchedCat) {
      activeLabel = matchedCat.label;
      activeCount = counts[matchedCat.key] || 0;
      activeDotColor = matchedCat.color || "blue";
    }
  }

  if (el.islandActiveViewLabel) el.islandActiveViewLabel.textContent = activeLabel;
  if (el.islandActiveViewCount) el.islandActiveViewCount.textContent = String(activeCount);
  if (el.toolbarViewDot) el.toolbarViewDot.className = `color-dot dot-${activeDotColor}`;

  function createColumn(title, countText) {
    const col = document.createElement("div");
    col.className = "island-views-col";
    const head = document.createElement("div");
    head.className = "island-views-col-head";
    const titleSpan = document.createElement("span");
    titleSpan.textContent = title;
    const countSpan = document.createElement("span");
    countSpan.className = "island-views-col-count";
    countSpan.textContent = countText;
    head.appendChild(titleSpan);
    head.appendChild(countSpan);
    const list = document.createElement("div");
    list.className = "island-views-list";
    col.appendChild(head);
    col.appendChild(list);
    return { col, list };
  }

  function appendNavButton(container, key, label, count, dotColor = null, { recommendSplit = false } = {}) {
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
      splitTag.title = `该分类唯一网页数超过 ${SUBCATEGORY_SPLIT_RECOMMENDED_THRESHOLD}，建议拆分为多级子目录`;
      left.appendChild(splitTag);
    }

    const badge = document.createElement("span");
    badge.className = "count-badge";
    badge.textContent = String(count);

    btn.appendChild(left);
    btn.appendChild(badge);
    btn.addEventListener("click", () => {
      if (
        state.viewMode === "sorting" &&
        (key === "__review__" || state.categories.some((c) => c.key === key))
      ) {
        if (state.activeIslandPanel) closeIsland();
        ensureSortingStage()?.openDockInspector(key);
        return;
      }
      if (state.viewMode === "sorting" && key === "__all__") {
        state.activeFilter = "__all__";
        state.page = 1;
        if (state.activeIslandPanel) closeIsland();
        renderCategoryNav();
        return;
      }
      state.activeFilter = key;
      state.page = 1;
      if (state.activeIslandPanel) closeIsland();
      if (state.viewMode !== "list") setWorkspaceMode("list");
      renderCategoryNav();
      renderTabsList();
    });
    container.appendChild(btn);
  }

  const smartCol = createColumn("智能视图", `${counts.__all__} 页`);
  for (const v of specialViews) {
    appendNavButton(smartCol.list, v.key, v.label, v.count, v.color);
  }

  const totalTreeNodes = countCategoryTreeNodes(state.categories);
  const catCol = createColumn(
    "分类目录树",
    totalTreeNodes > state.categories.length
      ? `${state.categories.length} 组 · ${totalTreeNodes} 节点`
      : `${state.categories.length} 组`
  );

  const appendSubTree = (subListEl, nodes, parentKeys, depth) => {
    for (const sub of Array.isArray(nodes) ? nodes : []) {
      const subPath = [...parentKeys, sub.key];
      const joined = subPath.join("::");
      const subCount = pathCounts.get(joined) || 0;
      if (sub.key === "other" && subCount === 0) continue;

      const subFilterKey = `path::${joined}`;
      const isSelected =
        state.activeFilter === subFilterKey ||
        (subPath.length === 2 && state.activeFilter === `sub::${joined}`);

      const subBtn = document.createElement("button");
      subBtn.type = "button";
      subBtn.className = `nav-sub-item ${isSelected ? "active" : ""}`;
      subBtn.style.setProperty("--nav-depth", String(depth));
      subBtn.dataset.filter = subFilterKey;

      const subLabel = document.createElement("span");
      subLabel.className = "nav-item-label";
      subLabel.textContent = sub.label;

      const subBadge = document.createElement("span");
      subBadge.className = "count-badge";
      subBadge.textContent = String(subCount);

      subBtn.appendChild(subLabel);
      subBtn.appendChild(subBadge);
      subBtn.addEventListener("click", () => {
        state.activeFilter = subFilterKey;
        state.page = 1;
        if (state.activeIslandPanel) closeIsland();
        if (state.viewMode !== "list") setWorkspaceMode("list");
        renderCategoryNav();
        renderTabsList();
      });
      subListEl.appendChild(subBtn);

      if (Array.isArray(sub.children) && sub.children.length > 0) {
        appendSubTree(subListEl, sub.children, subPath, depth + 1);
      }
    }
  };

  for (const c of state.categories) {
    const visibleChildren = (c.children || []).filter(
      (s) => s.key !== "other" || (pathCounts.get(`${c.key}::${s.key}`) || 0) > 0
    );
    const hasChildren = visibleChildren.length > 0;
    const recommendSplit =
      c.key !== "other" &&
      !hasChildren &&
      (uniqueCountsByCat[c.key] || 0) > SUBCATEGORY_SPLIT_RECOMMENDED_THRESHOLD;

    appendNavButton(catCol.list, c.key, c.label, counts[c.key] || 0, c.color || "blue", { recommendSplit });

    if (hasChildren) {
      const subList = document.createElement("div");
      subList.className = "nav-sub-list";
      appendSubTree(subList, c.children, [c.key], 1);
      if (subList.childElementCount > 0) {
        catCol.list.appendChild(subList);
      }
    }
  }

  el.categoryNav.replaceChildren(smartCol.col, catCol.col);
}

function getFilteredTabs() {
  const q = state.searchQuery.trim().toLowerCase();
  const parsedFilter = parseActiveFilter(state.activeFilter);
  const catMap = getCategoryMap();

  const list = state.tabs.filter((t) => {
    if (!tabMatchesSourceFilter(t)) return false;

    const effectiveCat = resolveEffectiveCategoryKey(t.decision, catMap);

    if (parsedFilter.type === "special") {
      const filter = parsedFilter.key;
      if (filter === "__review__") {
        if (effectiveCat !== "__review__") return false;
      } else if (filter === "__high_value__") {
        if (t.decision?.valueLevel !== 3) return false;
      } else if (filter === "__duplicates__") {
        if (!t.isDuplicate && t.duplicateCount <= 1) return false;
      } else if (filter === "__temp__") {
        if (!t.decision?.likelyTemporary) return false;
      } else if (filter === "__unclassified__") {
        if (effectiveCat !== "__unclassified__") return false;
      }
    } else if (parsedFilter.type === "category") {
      if (effectiveCat !== parsedFilter.categoryKey) return false;
    } else if (parsedFilter.type === "path") {
      const effPath = getTabEffectivePath(t, catMap);
      const target = parsedFilter.pathKeys;
      if (effPath.length < target.length) return false;
      for (let i = 0; i < target.length; i++) {
        if (effPath[i] !== target[i]) return false;
      }
    }

    if (q) {
      const srcStr = Array.isArray(t.sources) ? t.sources.join(" ") : t.sourceLabel || "";
      const hay = `${t.title} ${t.domain} ${t.url} ${(t.manualTags || []).join(" ")} ${t.description || ""} ${t.decision?.reason || ""} ${srcStr} ${t.existingGroupTitle || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (state.activeFilter === "__duplicates__") {
    list.sort((a, b) => a.cleanUrl.localeCompare(b.cleanUrl) || Number(a.isDuplicate) - Number(b.isDuplicate));
  } else if (state.sortBy === "value_desc") {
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
    __review__: "待人工确认",
    __high_value__: "核心高价值资产",
    __duplicates__: "重复标签页",
    __temp__: "疑似临时 / 登录页",
    __unclassified__: "尚未分类"
  };
  if (specials[key]) return specials[key];

  const parsed = parseActiveFilter(key);
  if (parsed.type === "path") {
    return formatCategoryPath(state.categories, parsed.pathKeys) || key;
  }
  const catMap = getCategoryMap();
  const cat = catMap.get(parsed.categoryKey);
  return cat ? cat.label : key;
}

function renderSplitControls() {
  const catMap = getCategoryMap();
  const parsed = parseActiveFilter(state.activeFilter);
  const catKey =
    parsed.type === "category" || parsed.type === "path" ? parsed.categoryKey : null;
  const cat = catKey && catKey !== "other" ? catMap.get(catKey) : null;

  if (!cat) {
    el.splitCategoryBtn.classList.add("hidden");
    el.clearSubcategoriesBtn.classList.add("hidden");
    el.splitBanner.classList.add("hidden");
    el.splitBanner.replaceChildren();
    return;
  }

  const uniqueInCat = getUniqueTabs().filter(
    (t) => resolveEffectiveCategoryKey(t.decision, catMap) === cat.key
  );
  const totalInCat = state.tabs.filter(
    (t) => tabMatchesSourceFilter(t) && resolveEffectiveCategoryKey(t.decision, catMap) === cat.key
  );
  const customRootChildren = (cat.children || []).filter((s) => s.key !== "other");
  const hasChildren = customRootChildren.length > 0;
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
      el.splitCategoryBtn.textContent = `拆分二级子目录 (${uniqueInCat.length})`;
    } else {
      el.splitCategoryBtn.classList.add("btn-secondary");
      el.splitCategoryBtn.textContent = "拆分二级子目录";
    }
  } else if (unsplitCount > 0) {
    el.splitCategoryBtn.classList.add("btn-split-highlight");
    el.splitCategoryBtn.textContent = `继续细分剩余 ${unsplitCount} 页`;
  } else {
    el.splitCategoryBtn.classList.add("btn-secondary");
    el.splitCategoryBtn.textContent = "重新拆分二级目录";
  }

  el.clearSubcategoriesBtn.classList.toggle("hidden", !hasChildren);
  el.clearSubcategoriesBtn.disabled = state.isRunning;
  el.clearSubcategoriesBtn.dataset.categoryKey = cat.key;

  const currentPath = parsed.type === "path" ? parsed.pathKeys : [cat.key];
  const currentNode = findCategoryNodeByPath(state.categories, currentPath) || cat;
  const drillNode =
    Array.isArray(currentNode.children) && currentNode.children.some((c) => c.key !== "other")
      ? currentNode
      : findCategoryNodeByPath(state.categories, currentPath.slice(0, -1)) || cat;
  const drillBasePath =
    drillNode === currentNode
      ? currentPath
      : currentPath.length > 1
        ? currentPath.slice(0, -1)
        : [cat.key];
  const drillCustomChildren = (drillNode.children || []).filter((c) => c.key !== "other");

  const matchPathPrefix = (tabsList, prefix) =>
    tabsList.filter((t) => {
      const p = getTabEffectivePath(t, catMap);
      if (p.length < prefix.length) return false;
      for (let i = 0; i < prefix.length; i++) {
        if (p[i] !== prefix[i]) return false;
      }
      return true;
    });

  // 横幅：大分类超过阈值时给出明显引导，或已拆分时展示子目录快速切换 Chips
  if (!hasChildren && isOverThreshold) {
    el.splitBanner.classList.remove("hidden");

    const info = document.createElement("div");
    info.className = "split-banner-info";
    const title = document.createElement("div");
    title.className = "split-banner-title";
    title.textContent = `「${cat.label}」已有 ${uniqueInCat.length} 个唯一网页（超过 ${SUBCATEGORY_SPLIT_RECOMMENDED_THRESHOLD} 条阈值）`;
    const sub = document.createElement("div");
    sub.className = "micro-hint";
    sub.textContent = "一键生成 4–8 个子目录并定向细分；保存书签与导出 HTML 自动支持多级目录树。";
    info.appendChild(title);
    info.appendChild(sub);

    const quickBtn = document.createElement("button");
    quickBtn.type = "button";
    quickBtn.className = "btn btn-split-highlight btn-sm";
    quickBtn.textContent = "拆分二级子目录";
    quickBtn.disabled = state.isRunning;
    quickBtn.addEventListener("click", () => runSubcategorySplit(cat.key, { forceRegenerate: false }));

    el.splitBanner.replaceChildren(info, quickBtn);
  } else if (hasChildren || drillCustomChildren.length > 0) {
    el.splitBanner.classList.remove("hidden");

    const info = document.createElement("div");
    info.className = "split-banner-info";

    const title = document.createElement("div");
    title.className = "split-banner-title";
    const baseLabel = formatCategoryPath(state.categories, drillBasePath) || cat.label;
    title.textContent = `「${baseLabel}」子目录 (${drillCustomChildren.length})`;
    info.appendChild(title);

    const chips = document.createElement("div");
    chips.className = "split-banner-chips";

    if (drillBasePath.length > 1) {
      const parentPath = drillBasePath.slice(0, -1);
      const backKey = parentPath.length === 1 ? parentPath[0] : `path::${parentPath.join("::")}`;
      const backBtn = document.createElement("button");
      backBtn.type = "button";
      backBtn.className = "sub-chip";
      backBtn.textContent = "← 上一级";
      backBtn.addEventListener("click", () => {
        state.activeFilter = backKey;
        state.page = 1;
        renderCategoryNav();
        renderTabsList();
      });
      chips.appendChild(backBtn);
    }

    const baseFilterKey = drillBasePath.length === 1 ? drillBasePath[0] : `path::${drillBasePath.join("::")}`;
    const allChip = document.createElement("button");
    allChip.type = "button";
    allChip.className = `sub-chip ${state.activeFilter === baseFilterKey ? "active" : ""}`;
    const baseTotalCount = matchPathPrefix(totalInCat, drillBasePath).length;
    allChip.textContent = `全部 (${baseTotalCount})`;
    allChip.addEventListener("click", () => {
      state.activeFilter = baseFilterKey;
      state.page = 1;
      renderCategoryNav();
      renderTabsList();
    });
    chips.appendChild(allChip);

    for (const subCat of drillNode.children || []) {
      const childPath = [...drillBasePath, subCat.key];
      const childCount = matchPathPrefix(totalInCat, childPath).length;
      if (subCat.key === "other" && childCount === 0) continue;
      const subFilterKey = `path::${childPath.join("::")}`;
      const isAct =
        state.activeFilter === subFilterKey ||
        (childPath.length === 2 && state.activeFilter === `sub::${childPath.join("::")}`);
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `sub-chip ${isAct ? "active" : ""}`;
      chip.title = subCat.description || "";
      chip.textContent = `${subCat.label} (${childCount})`;
      chip.addEventListener("click", () => {
        state.activeFilter = subFilterKey;
        state.page = 1;
        renderCategoryNav();
        renderTabsList();
      });
      chips.appendChild(chip);
    }

    info.appendChild(chips);
    el.splitBanner.replaceChildren(info);
  } else {
    el.splitBanner.classList.add("hidden");
    el.splitBanner.replaceChildren();
  }
}

function resetListFilters(filter = "__all__") {
  state.activeFilter = filter;
  state.activeSourceFilter = "__all__";
  state.searchQuery = el.searchInput.value = "";
  state.page = 1;
  el.tabsList.scrollTop = 0;
}

async function editTabTags(tab) {
  const dialog = document.getElementById("tabTagsDialog");
  const input = document.getElementById("tabTagInput");
  const choices = document.getElementById("tabTagChoices");
  const selected = new Set(tab.manualTags || []);
  const names = new Set([...selected, ...state.tabs.flatMap(t => t.manualTags || [])]);
  for (const name of await ensureBookmarksWorkspace().getTagNames()) names.add(name);
  function draw() {
    choices.replaceChildren();
    for (const name of names) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn btn-subtle btn-sm";
      button.textContent = name;
      button.setAttribute("aria-pressed", String(selected.has(name)));
      button.onclick = () => {
        if (selected.has(name)) selected.delete(name);
        else selected.add(name);
        button.setAttribute("aria-pressed", String(selected.has(name)));
      };
      choices.appendChild(button);
    }
  }
  function add() {
    const name = input.value.trim();
    if (!name) return;
    const existing = [...names].find(n => n.toLowerCase() === name.toLowerCase()) || name;
    selected.add(existing);
    names.add(existing);
    input.value = "";
    draw();
  }
  input.value = "";
  input.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      add();
    }
  };
  document.getElementById("tabTagAdd").onclick = add;
  document.getElementById("tagTarget").textContent = tab.title || tab.url;
  draw();
  dialog.returnValue = "";
  dialog.onclose = async () => {
    if (dialog.returnValue !== "save") return;
    add();
    tab.manualTags = [...selected];
    await saveSession();
    renderTabsList();
  };
  dialog.showModal();
}

async function removeListEntries(tab, keepGroup = false) {
  const group = state.tabs.filter(t => t.cleanUrl === tab.cleanUrl);
  const remove = new Set(keepGroup ? group.filter(t => t !== tab) : [tab]);
  if (!remove.size || state.isRunning) return;
  const ok = await showConfirmDialog({
    title: keepGroup ? "只保留这一条？" : "从清单删除？",
    message: [tab.title, tab.url, keepGroup ? `合并手动标签，移除同组其余 ${remove.size} 条（含筛选外记录）。` : "",
      "仅修改工作台清单，不会关闭网页或删除原始书签。重新扫描时，仍打开的网页会再次出现。"].filter(Boolean).join("\n"),
    confirmLabel: keepGroup ? "保留此条" : "从清单删除",
    danger: true
  });
  if (!ok) return;
  if (keepGroup) tab.manualTags = [...new Set(group.flatMap(t => t.manualTags || []))];
  state.tabs = state.tabs.filter(t => !remove.has(t));
  recomputeDuplicatesAndSources(state.tabs);
  await saveSession();
  renderStatsAndProgress();
  renderSourcesUi();
  renderCategoryNav();
  renderTabsList();
  syncSortingStage({ resetState: true });
}

function tabIcon(tab) {
  const icon = document.createElement("img");
  icon.className = "tab-favicon";
  icon.alt = "";
  icon.referrerPolicy = "no-referrer";
  const cached = globalThis.chrome?.runtime?.id && /^https?:/i.test(tab.url)
    ? chrome.runtime.getURL(`_favicon/?pageUrl=${encodeURIComponent(tab.url)}&size=32`) : "";
  const src = sanitizeFavIconUrl(tab.favIconUrl);
  const fallback = () => {
    const badge = document.createElement("span");
    badge.className = "tab-favicon tab-initial";
    badge.textContent = (tab.domain?.replace(/^www\./, "") || tab.title || "?").charAt(0).toUpperCase();
    icon.replaceWith(badge);
  };
  // Never fetch an arbitrary remote image from imported data.
  const urls = [!tab.isExternal || src.startsWith("data:") ? src : "", cached].filter(Boolean);
  icon.onerror = () => {
    if (urls.length) icon.src = urls.shift();
    else fallback();
  };
  if (urls.length) icon.src = urls.shift();
  else queueMicrotask(fallback);
  return icon;
}

function renderTabsList() {
  const comparing = state.activeFilter === "__duplicates__";
  const toggle = document.getElementById("duplicateListBtn");
  const copies = state.tabs.filter(t => t.isDuplicate).length;
  toggle.textContent = comparing ? "返回全部" : `重复对比 · ${copies}`;
  toggle.setAttribute("aria-pressed", String(comparing));
  el.sortSelect.disabled = comparing;
  document.getElementById("listCloseCopies").hidden = !comparing || el.closeDuplicatesBtn.disabled;
  const filtered = getFilteredTabs();
  el.currentFilterTitle.textContent = getFilterLabel(state.activeFilter);
  el.currentFilterCount.textContent = String(filtered.length);

  renderSplitControls();

  el.acceptAllSuggestionsBtn.classList.toggle(
    "hidden",
    state.activeFilter !== "__review__" || filtered.length === 0
  );

  if (state.tabs.length === 0) {
    const engineConfigured = isEngineConfigured();
    const card = document.createElement("div");
    card.className = "onboarding-card";

    const title = document.createElement("h2");
    title.className = "onboarding-title";
    title.textContent = "5 步完成浏览器标签页整理";

    const lead = document.createElement("p");
    lead.className = "onboarding-lead";
    lead.textContent = "只读扫描，绝不自动关页或覆盖旧书签";

    const ol = document.createElement("ol");
    ol.className = "onboarding-steps";

    const stepsSpec = [
      {
        step: "1",
        title: "收集标签",
        desc: "扫描当前全部窗口标签页，或导入多浏览器书签",
        isActive: true,
        isDone: false
      },
      {
        step: "2",
        title: "连接 AI",
        desc: "填写 Key（优先实测免费 Gemini 4）或本地 Codex",
        isActive: false,
        isDone: engineConfigured,
        hasReadyPill: true
      },
      {
        step: "3",
        title: "信息架构师",
        desc: "可选：用 6 套分类法与 AI 定制你的专属目录和 Criteria",
        isActive: false,
        isDone: false
      },
      {
        step: "4",
        title: "自动分拣",
        desc: "AI 实时将网页归入 Bento 分拣台，低置信度项进待确认",
        isActive: false,
        isDone: false
      },
      {
        step: "5",
        title: "保存结果",
        desc: "写入 Chrome 书签树、彩色标签组或导出备份",
        isActive: false,
        isDone: false
      }
    ];

    for (const item of stepsSpec) {
      const li = document.createElement("li");
      li.className = "onboarding-step";
      if (item.isActive) li.classList.add("is-active");
      if (item.isDone) li.classList.add("is-done");
      li.dataset.step = item.step;

      const num = document.createElement("span");
      num.className = "onboarding-step-num";
      num.textContent = item.step;

      const body = document.createElement("div");
      body.className = "onboarding-step-body";

      const strong = document.createElement("strong");
      strong.append(document.createTextNode(item.title));
      if (item.hasReadyPill) {
        const pill = document.createElement("span");
        pill.className = "mac-pill is-green onboarding-step-pill";
        if (!item.isDone) pill.classList.add("hidden");
        pill.textContent = "已就绪";
        strong.append(" ", pill);
      }

      const span = document.createElement("span");
      span.textContent = item.desc;

      body.append(strong, span);
      li.append(num, body);
      ol.appendChild(li);
    }

    const actions = document.createElement("div");
    actions.className = "empty-actions";

    const scanBtn = document.createElement("button");
    scanBtn.type = "button";
    scanBtn.id = "emptyScanBtn";
    scanBtn.className = "btn btn-primary-mono";
    scanBtn.dataset.emptyAction = "scan";
    scanBtn.textContent = "1. 扫描标签页";

    const importBtn = document.createElement("button");
    importBtn.type = "button";
    importBtn.id = "emptyImportBtn";
    importBtn.className = "btn btn-subtle";
    importBtn.dataset.emptyAction = "import";
    importBtn.textContent = "导入书签";

    const engineBtn = document.createElement("button");
    engineBtn.type = "button";
    engineBtn.id = "emptyEngineBtn";
    engineBtn.className = "btn btn-subtle";
    engineBtn.dataset.emptyAction = "engine";
    engineBtn.textContent = engineConfigured ? "2. AI 已就绪" : "2. 配置 AI";

    actions.append(scanBtn, importBtn, engineBtn);
    card.append(title, lead, ol, actions);
    el.tabsList.replaceChildren(card);
    return;
  }

  if (filtered.length === 0) {
    const hasActiveQuery = Boolean(state.searchQuery.trim() || state.activeSourceFilter !== "__all__" || state.activeFilter !== "__all__");
    const empty = document.createElement("div");
    empty.className = "empty-state";

    const iconWrap = document.createElement("div");
    iconWrap.className = "empty-icon";
    iconWrap.setAttribute("aria-hidden", "true");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "20");
    svg.setAttribute("height", "20");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.6");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    circle.setAttribute("cx", "11");
    circle.setAttribute("cy", "11");
    circle.setAttribute("r", "7");
    const pathEl = document.createElementNS("http://www.w3.org/2000/svg", "path");
    pathEl.setAttribute("d", "M20 20l-3.5-3.5");
    svg.append(circle, pathEl);
    iconWrap.appendChild(svg);

    const emptyHeading = document.createElement("h2");
    emptyHeading.textContent = "当前筛选下没有标签页";
    const p = document.createElement("p");
    p.textContent = "切换顶部灵动岛分类视图、来源筛选或清空搜索关键词试试。";

    empty.append(iconWrap, emptyHeading, p);
    if (hasActiveQuery) {
      const actions = document.createElement("div");
      actions.className = "empty-actions";
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "btn btn-subtle";
      clearBtn.dataset.emptyAction = "clear-filter";
      clearBtn.textContent = "清空筛选条件";
      actions.appendChild(clearBtn);
      empty.appendChild(actions);
    }

    el.tabsList.replaceChildren(empty);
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
    const effectiveCat = resolveEffectiveCategoryKey(tab.decision, catMap);
    const isReview = effectiveCat === "__review__";
    row.className = `tab-row ${isReview ? "needs-review" : ""}`;

    const main = document.createElement("div");
    main.className = "tab-main";

    const icon = tabIcon(tab);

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
    titleBtn.textContent = String(tab.title || "").trim() || tab.domain || tab.url;
    titleBtn.title = titleBtn.textContent + "\n" + titleBtn.title;
    titleBtn.addEventListener("click", () => openTabInBrowser(tab));
    titleLine.appendChild(titleBtn);

    // Line 1 仅放 1~2 颗克制语义微药丸（macOS HIG 点睛不堆砌）
    if (tab.decision) {
      if (isReview) {
        const revPill = document.createElement("span");
        revPill.className = "mac-pill is-amber";
        revPill.textContent = "待确认";
        titleLine.appendChild(revPill);
      } else if (tab.decision.valueLevel === 3) {
        const valPill = document.createElement("span");
        valPill.className = "mac-pill is-purple";
        valPill.textContent = "核心";
        titleLine.appendChild(valPill);
      }

      const confPct = Math.round(tab.decision.categoryConfidence * 100);
      const confPill = document.createElement("span");
      confPill.className = `mac-pill ${
        tab.decision.manualOverride
          ? "is-blue"
          : confPct >= 80
            ? "is-green"
            : confPct >= 60
              ? "is-amber"
              : "is-red"
      }`;
      confPill.textContent = tab.decision.manualOverride ? "手动" : `${confPct}%`;
      titleLine.appendChild(confPill);

      const effPath = getTabEffectivePath(tab, catMap);
      if (effPath.length > 1) {
        const parentCat = catMap.get(effPath[0]);
        const subPathText = parentCat ? formatCategoryPath(parentCat.children, effPath.slice(1)) : "";
        if (subPathText) {
          const subPill = document.createElement("span");
          subPill.className = "mac-pill is-blue";
          subPill.textContent = subPathText;
          titleLine.appendChild(subPill);
        }
      }
    }

    if (tab.isDuplicate || tab.duplicateCount > 1) {
      const dupPill = document.createElement("span");
      dupPill.className = "mac-pill is-neutral";
      dupPill.textContent = tab.isDuplicate ? "重复" : `×${tab.duplicateCount}`;
      titleLine.appendChild(dupPill);
    }

    // Line 2：纯实色静谧辅文（精简 URL + 中点分隔次级元数据，绝不堆叠胶囊）
    const metaLine = document.createElement("div");
    metaLine.className = "tab-meta-line";

    const urlDiv = document.createElement("span");
    urlDiv.className = "tab-url";
    urlDiv.textContent = tab.url.replace(/^https?:\/\//i, "");
    urlDiv.title = tab.url;
    metaLine.appendChild(urlDiv);

    const metaParts = [];
    if (comparing) {
      metaParts.push(tab.sourceLabel, tab.isExternal ? "导入" : `窗口 ${tab.windowIndex} · 第 ${tab.index + 1} 页`);
      if (tab.pinned) metaParts.push("已固定");
    } else if (multiSourceActive) {
      const srcs = Array.isArray(tab.sources) && tab.sources.length > 0
        ? tab.sources
        : [tab.sourceLabel || "Chrome-当前"];
      metaParts.push(srcs.join(" / "));
    } else if (!tab.isExternal) {
      metaParts.push(`窗口 ${tab.windowIndex}${tab.discarded ? " · 休眠" : ""}`);
    }
    if (tab.existingGroupTitle) {
      metaParts.push(tab.existingGroupTitle);
    }
    if (tab.decision) {
      if (tab.decision.valueLevel !== 3) {
        metaParts.push(`${VALUE_LABELS[tab.decision.valueLevel] || "参考"} ${Number(tab.decision.valueScore).toFixed(1)}`);
      }
      if (tab.ambiguousInput && !tab.decision.manualOverride) metaParts.push("模型输入相同，需核对");
      if (tab.decision.likelyTemporary) {
        metaParts.push("疑似临时页");
      }
      if (tab.decision.errorMessage) {
        metaParts.push(tab.decision.errorMessage);
      }
    }
    if (metaParts.length > 0) {
      const metaText = document.createElement("span");
      metaText.className = "tab-meta-text";
      metaText.textContent = `· ${metaParts.join(" · ")}`;
      metaLine.appendChild(metaText);
    }

    // 仅在需要人工快捷采纳时渲染操作行（候选快速归类按钮）
    const actionsLine = document.createElement("div");
    actionsLine.className = "tab-badges";
    let hasQuickActions = false;

    if (tab.decision) {
      const parentCat = catMap.get(effectiveCat);
      if (parentCat?.children?.length > 0 && tab.decision.subNeedsReview && Array.isArray(tab.decision.subTopCandidates)) {
        for (const cand of tab.decision.subTopCandidates.slice(0, 2)) {
          if (cand.key === "other") continue;
          const sInfo = parentCat.children.find((s) => s.key === cand.key);
          if (!sInfo) continue;
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "candidate-chip";
          chip.textContent = `细分至 ${sInfo.label} (${Math.round(cand.prob * 100)}%)`;
          chip.addEventListener("click", async () => {
            await manuallyAssignCategory(tab, `${parentCat.key}::${sInfo.key}`);
            showToast(`已细分至「${sInfo.label}」`, "success", 2400);
          });
          actionsLine.appendChild(chip);
          hasQuickActions = true;
        }
      }

      if (isReview && Array.isArray(tab.decision.topCandidates)) {
        for (const cand of tab.decision.topCandidates.slice(0, 2)) {
          if (cand.key === "other") continue;
          const cInfo = catMap.get(cand.key);
          if (!cInfo) continue;
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "candidate-chip";
          chip.textContent = `归入 ${cInfo.label} (${Math.round(cand.prob * 100)}%)`;
          chip.addEventListener("click", async () => {
            await manuallyAssignCategory(tab, cand.key);
            showToast(`已归入「${cInfo.label}」`, "success", 2400);
          });
          actionsLine.appendChild(chip);
          hasQuickActions = true;
        }
      }
    }

    info.appendChild(titleLine);
    info.appendChild(metaLine);
    const description = document.createElement("div");
    description.className = "tab-description";
    description.textContent = description.title = String(tab.description || tab.decision?.reason || "").trim()
      || [tab.existingGroupTitle, tab.domain, tab.decision ? "已分类" : "尚未分类"].filter(Boolean).join(" · ");
    info.appendChild(description);
    if (comparing) {
      row.classList.add("tab-compare");
      urlDiv.textContent = tab.url;
    }
    for (const name of tab.manualTags || []) {
      const tag = document.createElement("span");
      tag.className = "mac-pill is-blue";
      tag.textContent = name;
      actionsLine.appendChild(tag);
      hasQuickActions = true;
    }
    if (hasQuickActions) {
      info.appendChild(actionsLine);
    }
    main.appendChild(icon);
    main.appendChild(info);

    const controls = document.createElement("div");
    controls.className = "tab-controls";

    const reverifyRowBtn = document.createElement("button");
    reverifyRowBtn.type = "button";
    reverifyRowBtn.className = "btn btn-ghost btn-sm tab-reverify-btn";
    reverifyRowBtn.textContent = "重验";
    reverifyRowBtn.disabled = state.isRunning;
    reverifyRowBtn.title = "用 AI 重新验证这一页";
    reverifyRowBtn.addEventListener("click", () => {
      runClassification({
        targetTabs: [tab],
        scope: "custom",
        preserveManual: false,
        label: "单页重新验证中..."
      });
    });
    controls.appendChild(reverifyRowBtn);

    const select = document.createElement("select");
    select.className = "tab-cat-select";
    select.title = "手动调整归属目录 / 多级子目录";
    select.setAttribute("aria-label", `调整「${tab.title || tab.url}」的归属目录`);

    const optUn = document.createElement("option");
    optUn.value = "__unclassified__";
    optUn.textContent = "尚未分类";
    select.appendChild(optUn);

    const optRev = document.createElement("option");
    optRev.value = "__review__";
    optRev.textContent = "待人工确认";
    select.appendChild(optRev);

    const rowEffPath = getTabEffectivePath(tab, catMap);
    const currentSelectVal = rowEffPath.length > 0 ? rowEffPath.join("::") : effectiveCat;

    walkCategoryTree(
      state.categories,
      ({ node, pathKeys, depth }) => {
        const opt = document.createElement("option");
        opt.value = pathKeys.join("::");
        opt.textContent = depth === 0 ? node.label : `${"  ".repeat(depth)}↳ ${node.label}`;
        select.appendChild(opt);
      },
      { includeFallbackChildren: false }
    );

    if (
      rowEffPath.length >= 2 &&
      rowEffPath[rowEffPath.length - 1] === "other" &&
      !Array.from(select.options).some((o) => o.value === currentSelectVal)
    ) {
      const fbNode = findCategoryNodeByPath(state.categories, rowEffPath);
      const fbOpt = document.createElement("option");
      fbOpt.value = currentSelectVal;
      fbOpt.textContent = `${"  ".repeat(rowEffPath.length - 1)}↳ ${fbNode?.label || "其他"}`;
      select.appendChild(fbOpt);
    }

    select.value = currentSelectVal;
    select.addEventListener("change", () => {
      manuallyAssignCategory(tab, select.value);
    });

    controls.appendChild(select);
    const action = (label, onClick, extra = "") => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-subtle btn-sm " + extra;
      btn.textContent = label;
      btn.disabled = state.isRunning;
      btn.addEventListener("click", onClick);
      controls.appendChild(btn);
    };
    action(tab.manualTags?.length ? "编辑标签" : "+ 标签", () => editTabTags(tab));
    if (comparing) action("保留此条", () => removeListEntries(tab, true));
    action("删除", () => removeListEntries(tab), "tab-remove");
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
      el.tabsList.scrollTo({ top: 0, behavior: "smooth" });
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
      el.tabsList.scrollTo({ top: 0, behavior: "smooth" });
    });

    pager.appendChild(prevBtn);
    pager.appendChild(pageInfo);
    pager.appendChild(nextBtn);
    frag.appendChild(pager);
  }

  el.tabsList.replaceChildren(frag);
}

async function manuallyAssignCategory(tab, newValue, { skipSortingSync = false } = {}) {
  const pathKeys =
    typeof newValue === "string" && newValue.includes("::")
      ? newValue.split("::").filter(Boolean)
      : [newValue];
  const newCategoryKey = pathKeys[0] || "__unclassified__";
  const newSubcategoryKey = pathKeys.length >= 2 ? pathKeys[1] : null;
  const isSpecial = newCategoryKey === "__unclassified__" || newCategoryKey === "__review__";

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
      usefulProb: null,
      usefulConfidence: null,
      needsReview: newCategoryKey === "__review__",
      likelyTemporary: false,
      inputTokens: 0,
      status: "done",
      errorMessage: "",
      manualOverride: true,
      ...(isSpecial ? {} : { finalCategoryPath: pathKeys }),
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

    if (isSpecial) {
      delete tab.decision.finalCategoryPath;
    } else {
      tab.decision.finalCategoryPath = pathKeys;
    }

    if (newSubcategoryKey) {
      tab.decision.predictedSubcategory = newSubcategoryKey;
      tab.decision.finalSubcategory = newSubcategoryKey;
      tab.decision.subcategoryConfidence = 1;
      tab.decision.subNeedsReview = false;
      tab.decision.subManualOverride = true;
    } else if (categoryChanged || pathKeys.length <= 1) {
      delete tab.decision.predictedSubcategory;
      delete tab.decision.finalSubcategory;
      delete tab.decision.subcategoryConfidence;
      delete tab.decision.subTopCandidates;
      delete tab.decision.subNeedsReview;
      delete tab.decision.subManualOverride;
    }
  }

  if (tab.decision) {
    tab.decision.status = "done";
    tab.decision.errorMessage = "";
  }
  delete tab.retryNeeded;

  await saveSession();
  renderStatsAndProgress();
  renderCategoryNav();
  renderTabsList();
  if (!skipSortingSync) {
    syncSortingStage();
  }
}

function buildAsciiKeyFromLabel(label, draft) {
  const ascii = String(label || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  let candidate = ascii || `tag_${Date.now().toString(36).slice(-5)}`;
  const existing = new Set((draft || []).map((c) => c.key));
  let n = 2;
  const base = candidate;
  while (existing.has(candidate)) {
    candidate = `${base}_${n++}`.slice(0, 48);
  }
  return candidate;
}

function createColorSwatchRow({ selectedColor, compact = false, ariaLabel = "标签颜色", onSelect }) {
  const row = document.createElement("div");
  row.className = compact ? "cat-swatch-row is-compact" : "cat-swatch-row";
  row.setAttribute("role", "radiogroup");
  row.setAttribute("aria-label", ariaLabel);

  for (const color of TAB_GROUP_COLORS) {
    const meta = TAB_GROUP_COLOR_META[color] || { id: color, name: color, hex: "#007AFF" };
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `cat-swatch-btn ${color === selectedColor ? "active" : ""}`;
    btn.style.setProperty("--swatch-color", meta.hex);
    btn.dataset.swatchColor = color;
    btn.title = meta.name;
    btn.setAttribute("aria-label", meta.name);
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", color === selectedColor ? "true" : "false");
    btn.addEventListener("click", () => onSelect(color, row));
    row.appendChild(btn);
  }
  return row;
}

function isIslandDarkPill() {
  return state.theme === "dark" || state.theme === "obsidian";
}

function catPathKey(pathKeys) {
  return Array.isArray(pathKeys) ? pathKeys.filter(Boolean).join("::") : "";
}

function sameCatPath(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function isCatPathPrefix(prefix, pathKeys) {
  if (!Array.isArray(prefix) || !Array.isArray(pathKeys) || prefix.length > pathKeys.length) {
    return false;
  }
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== pathKeys[i]) return false;
  }
  return true;
}

function getCatEditorDraft() {
  if (!Array.isArray(state.editorDraftCategories)) {
    state.editorDraftCategories = structuredClone(state.categories);
  }
  return state.editorDraftCategories;
}

function getDraftNodeInfo(draft, pathKeys) {
  if (!Array.isArray(draft) || !Array.isArray(pathKeys) || pathKeys.length === 0) return null;
  let siblings = draft;
  let parent = null;
  for (let i = 0; i < pathKeys.length; i++) {
    const seg = pathKeys[i];
    const idx = Array.isArray(siblings) ? siblings.findIndex((item) => item && item.key === seg) : -1;
    if (idx < 0) return null;
    const node = siblings[idx];
    if (i === pathKeys.length - 1) {
      return {
        node,
        parent,
        siblings,
        index: idx,
        parentPath: pathKeys.slice(0, -1)
      };
    }
    parent = node;
    if (!Array.isArray(node.children)) node.children = [];
    siblings = node.children;
  }
  return null;
}

function getSiblingsAtParentPath(draft, parentPath) {
  if (!Array.isArray(parentPath) || parentPath.length === 0) return draft;
  const pInfo = getDraftNodeInfo(draft, parentPath);
  if (!pInfo) return null;
  if (!Array.isArray(pInfo.node.children)) pInfo.node.children = [];
  return pInfo.node.children;
}

function getRootAccentColorForPath(draft, pathKeys, fallback = "blue") {
  if (!Array.isArray(pathKeys) || pathKeys.length === 0) return fallback;
  let list = draft;
  let resolved = fallback;
  for (const seg of pathKeys) {
    const hit = Array.isArray(list) ? list.find((item) => item && item.key === seg) : null;
    if (!hit) break;
    if (hit.color && TAB_GROUP_COLOR_META[hit.color]) {
      resolved = hit.color;
    }
    list = hit.children || [];
  }
  return resolved;
}

function buildUniqueNodeKey(preferredKey, label, siblings, ignoreKey = "") {
  const used = new Set(
    (Array.isArray(siblings) ? siblings : [])
      .map((s) => s?.key)
      .filter((k) => k && k !== ignoreKey)
  );
  used.add("other");
  const cleanPref = String(preferredKey || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  if (cleanPref && !used.has(cleanPref)) {
    return cleanPref;
  }
  return buildAsciiKeyFromLabel(label, [...used].map((k) => ({ key: k })));
}

function renderNewCategoryPreview() {
  if (!el.newCatPreviewPill) return;
  const labelText = el.newCatLabelInput?.value?.trim() || "标签预览";
  const hex = (TAB_GROUP_COLOR_META[state.newCatColor] || TAB_GROUP_COLOR_META.blue).hex;
  const colors = computeTagPillColors(hex, { selected: false, isDark: isIslandDarkPill() });
  el.newCatPreviewPill.textContent = labelText;
  Object.assign(el.newCatPreviewPill.style, colors);
}

function syncCatFormNameWarning() {
  if (!el.catFormNameWarn) return;
  const draft = getCatEditorDraft();
  const rawVal = el.newCatLabelInput?.value || "";
  const norm = rawVal.trim().toLowerCase();

  let siblings = draft;
  let selfKey = "";
  if (state.catEditorMode === "edit" && Array.isArray(state.catEditorSelectedPath)) {
    const info = getDraftNodeInfo(draft, state.catEditorSelectedPath);
    if (info) {
      siblings = info.siblings;
      selfKey = info.node.key;
    }
  } else {
    siblings = getSiblingsAtParentPath(draft, state.catEditorParentPath) || draft;
  }

  const isDup =
    Boolean(norm) &&
    siblings.some(
      (s) => s && s.key !== selfKey && String(s.label || "").trim().toLowerCase() === norm
    );
  const tooLong = rawVal.trim().length > 10;

  if (isDup) {
    el.catFormNameWarn.textContent = "同级重名";
    el.catFormNameWarn.title = "当前同级已有同名目录，建议改名或合并";
    el.catFormNameWarn.classList.remove("hidden");
  } else if (tooLong) {
    el.catFormNameWarn.textContent = "建议≤10字";
    el.catFormNameWarn.title = "精简短名有助于列表与分拣台清晰展示，详细规则可写在下方 AI 判断标准中";
    el.catFormNameWarn.classList.remove("hidden");
  } else {
    el.catFormNameWarn.classList.add("hidden");
  }
}

function serializeCategoryBranchCanonical(nodes, depth = 0) {
  return (Array.isArray(nodes) ? nodes : [])
    .filter((n) => n && !(depth > 0 && n.key === "other"))
    .map((n) => [
      String(n.key || ""),
      String(n.label || "").trim(),
      String(n.color || "blue"),
      String(n.description || "").trim(),
      serializeCategoryBranchCanonical(n.children, depth + 1)
    ]);
}

function hasUnsavedCategoryChanges() {
  if (Array.isArray(state.pendingCatMerges) && state.pendingCatMerges.length > 0) return true;
  const draft = Array.isArray(state.editorDraftCategories) ? state.editorDraftCategories : null;
  if (!draft) return false;
  return (
    JSON.stringify(serializeCategoryBranchCanonical(draft, 0)) !==
    JSON.stringify(serializeCategoryBranchCanonical(state.categories, 0))
  );
}

function syncCategoriesEditorMeta() {
  const draft = Array.isArray(state.editorDraftCategories)
    ? state.editorDraftCategories
    : state.categories;
  if (el.catCountBadge) {
    el.catCountBadge.textContent = String(draft.length);
  }
  if (el.catSubCountHint) {
    const totalNodes = countCategoryTreeNodes(draft);
    const subCount = Math.max(0, totalNodes - draft.length);
    const maxDepth = getCategoryTreeMaxDepth(draft);
    el.catSubCountHint.textContent =
      subCount > 0 ? ` · ${subCount} 个子目录（${maxDepth} 级）` : "";
  }
  if (el.catUnsavedBadge) {
    el.catUnsavedBadge.classList.toggle("hidden", !hasUnsavedCategoryChanges());
  }
  const doneUnique = getReverifyStats().doneUnique;
  if (el.saveAndReverifyCatsBtn) {
    el.saveAndReverifyCatsBtn.classList.toggle("hidden", doneUnique === 0);
    el.saveAndReverifyCatsBtn.disabled = state.isRunning;
  }
}

function syncDraftFromEditorInputs() {
  const draft = getCatEditorDraft();
  if (state.catEditorMode === "edit" && Array.isArray(state.catEditorSelectedPath)) {
    const info = getDraftNodeInfo(draft, state.catEditorSelectedPath);
    if (info) {
      if (el.newCatLabelInput && el.newCatLabelInput.value.trim()) {
        info.node.label = el.newCatLabelInput.value;
      }
      if (el.newCatDescInput) {
        info.node.description = el.newCatDescInput.value;
      }
    }
  }
}

function populateParentSelectOptions(selectEl, draft, { excludeSubtreePath = null, selectedParentPath = [] } = {}) {
  if (!selectEl) return;
  const frag = document.createDocumentFragment();
  const rootOpt = document.createElement("option");
  rootOpt.value = "";
  rootOpt.textContent = "顶级目录（第 1 级）";
  frag.appendChild(rootOpt);

  walkCategoryTree(
    draft,
    ({ node, pathKeys, pathLabels, depth }) => {
      if (depth === 0 && node.key === "other") return;
      if (excludeSubtreePath && isCatPathPrefix(excludeSubtreePath, pathKeys)) return;
      const opt = document.createElement("option");
      opt.value = catPathKey(pathKeys);
      const indent = depth > 0 ? `${"  ".repeat(depth)}↳ ` : "";
      opt.textContent = `${indent}${pathLabels.join(" / ")}（第 ${depth + 1} 级）`;
      frag.appendChild(opt);
    },
    { includeFallbackChildren: false }
  );

  selectEl.replaceChildren(frag);
  selectEl.value = catPathKey(selectedParentPath);
}

function renderCatInspector({ syncInputs = false } = {}) {
  const draft = getCatEditorDraft();
  let selInfo =
    state.catEditorMode === "edit" && Array.isArray(state.catEditorSelectedPath)
      ? getDraftNodeInfo(draft, state.catEditorSelectedPath)
      : null;

  if (state.catEditorMode === "edit" && !selInfo) {
    state.catEditorMode = "create";
    state.catEditorSelectedPath = null;
    state.catEditorParentPath = [];
  }

  if (state.catEditorMode === "edit" && selInfo) {
    const selNode = selInfo.node;
    const isSelRootOther = selNode.key === "other" && selInfo.parentPath.length === 0;
    const effColor = getRootAccentColorForPath(
      draft,
      state.catEditorSelectedPath,
      selNode.color || "blue"
    );
    state.newCatColor = TAB_GROUP_COLORS.includes(effColor) ? effColor : "blue";

    if (el.catFormModeTitle) {
      el.catFormModeTitle.textContent = "编辑目录";
    }
    if (el.catFormPathHint) {
      const pathText = formatCategoryPath(draft, state.catEditorSelectedPath) || selNode.label;
      el.catFormPathHint.textContent = `${pathText}（第 ${state.catEditorSelectedPath.length} 级）`;
    }
    if (el.catNewChildQuickBtn) {
      el.catNewChildQuickBtn.textContent = "+ 在此建子目录";
      el.catNewChildQuickBtn.classList.toggle("hidden", isSelRootOther);
    }
    if (syncInputs) {
      if (el.newCatLabelInput) {
        el.newCatLabelInput.value = selNode.label || "";
        el.newCatLabelInput.disabled = false;
      }
      if (el.newCatDescInput) {
        el.newCatDescInput.value = selNode.description || "";
        el.newCatDescInput.disabled = false;
      }
    }
    if (el.catParentSelect) {
      populateParentSelectOptions(el.catParentSelect, draft, {
        excludeSubtreePath: state.catEditorSelectedPath,
        selectedParentPath: selInfo.parentPath
      });
      el.catParentSelect.disabled = isSelRootOther;
    }
    if (el.addCategoryBtn) {
      el.addCategoryBtn.textContent = "保存当前目录";
      el.addCategoryBtn.disabled = state.isRunning;
    }
  } else {
    state.catEditorMode = "create";
    state.catEditorSelectedPath = null;
    if (
      Array.isArray(state.catEditorParentPath) &&
      state.catEditorParentPath.length > 0 &&
      !getDraftNodeInfo(draft, state.catEditorParentPath)
    ) {
      state.catEditorParentPath = [];
    }
    const depth = (state.catEditorParentPath || []).length + 1;

    if (el.catFormModeTitle) {
      el.catFormModeTitle.textContent = depth > 1 ? "新建子目录" : "新建目录";
    }
    if (el.catFormPathHint) {
      el.catFormPathHint.textContent =
        depth > 1
          ? `添加到：${formatCategoryPath(draft, state.catEditorParentPath)}（第 ${depth} 级）`
          : "将添加到顶级目录（第 1 级）";
    }
    if (el.catNewChildQuickBtn) {
      el.catNewChildQuickBtn.textContent = "改为顶级目录";
      el.catNewChildQuickBtn.classList.toggle("hidden", depth <= 1);
    }
    if (syncInputs) {
      if (el.newCatLabelInput) {
        el.newCatLabelInput.value = "";
        el.newCatLabelInput.disabled = false;
      }
      if (el.newCatDescInput) {
        el.newCatDescInput.value = "";
        el.newCatDescInput.disabled = false;
      }
    }
    if (el.catParentSelect) {
      populateParentSelectOptions(el.catParentSelect, draft, {
        excludeSubtreePath: null,
        selectedParentPath: state.catEditorParentPath || []
      });
      el.catParentSelect.disabled = false;
    }
    if (el.addCategoryBtn) {
      el.addCategoryBtn.textContent = depth > 1 ? "+ 添加子目录" : "+ 添加目录";
      el.addCategoryBtn.disabled = false;
    }
  }

  renderNewCategoryPreview();
  syncCatFormNameWarning();
  renderNewCategoryComposer();
}

function enterCatEditMode(pathKeys, { focusInput = false } = {}) {
  const draft = getCatEditorDraft();
  const info = getDraftNodeInfo(draft, pathKeys);
  if (!info) return;
  state.catEditorMode = "edit";
  state.catEditorSelectedPath = [...pathKeys];
  state.catEditorParentPath = [...info.parentPath];
  beginDirectorySheet();
  renderCategoriesEditor({ syncInputs: true });
  if (focusInput && el.newCatLabelInput) {
    el.newCatLabelInput.focus();
    el.newCatLabelInput.select();
  }
}

function enterCatCreateMode(parentPath = [], { focusInput = false } = {}) {
  const draft = getCatEditorDraft();
  const validParent =
    Array.isArray(parentPath) &&
    parentPath.length > 0 &&
    getDraftNodeInfo(draft, parentPath) &&
    !(parentPath.length === 1 && parentPath[0] === "other")
      ? [...parentPath]
      : [];

  if (validParent.length > 0) {
    for (let d = 1; d <= validParent.length; d++) {
      state.catEditorCollapsed.delete(catPathKey(validParent.slice(0, d)));
    }
    const pInfo = getDraftNodeInfo(draft, validParent);
    const parentColor = getRootAccentColorForPath(draft, validParent, state.newCatColor || "blue");
    if (TAB_GROUP_COLORS.includes(parentColor)) {
      state.newCatColor = parentColor;
    } else if (pInfo?.node?.color && TAB_GROUP_COLORS.includes(pInfo.node.color)) {
      state.newCatColor = pInfo.node.color;
    }
  }

  state.catEditorMode = "create";
  state.catEditorSelectedPath = null;
  state.catEditorParentPath = validParent;
  beginDirectorySheet();
  renderCategoriesEditor({ syncInputs: true });
  if (focusInput && el.newCatLabelInput) {
    el.newCatLabelInput.focus();
  }
}

function addCustomCategoryToDraft({
  key = "",
  label,
  color = state.newCatColor || "blue",
  description = "",
  parentPath = state.catEditorParentPath || [],
  scrollToRow = true
}) {
  const cleanLabel = String(label || "").trim();
  if (!cleanLabel) return false;
  const draft = getCatEditorDraft();
  const targetParent = Array.isArray(parentPath) ? parentPath : [];
  const siblings = getSiblingsAtParentPath(draft, targetParent);
  if (!siblings) {
    showToast("指定的上级目录已不存在，已切换为顶级目录", "warning");
    state.catEditorParentPath = [];
    renderCatInspector({ syncInputs: false });
    return false;
  }

  if (
    siblings.some(
      (c) => c && c.key !== "other" && String(c.label || "").trim().toLowerCase() === cleanLabel.toLowerCase()
    )
  ) {
    showToast(`该层级下已有「${cleanLabel}」，可直接点击左侧树节点修改`, "warning");
    return false;
  }

  const assignedColor = TAB_GROUP_COLORS.includes(color) ? color : "blue";
  const resolvedKey = buildUniqueNodeKey(key, cleanLabel, siblings);
  const fallbackDesc =
    targetParent.length > 0
      ? `${formatCategoryPath(draft, targetParent)}下的「${cleanLabel}」相关网页、工具或资料。`
      : `${cleanLabel}相关的核心网页、工具或文章资料。`;

  const newItem = {
    key: resolvedKey,
    label: cleanLabel,
    color: assignedColor,
    description: String(description || "").trim() || fallbackDesc,
    children: []
  };

  if (targetParent.length === 0) {
    const otherIdx = siblings.findIndex((c) => c.key === "other");
    const insertIdx = otherIdx >= 0 ? otherIdx : siblings.length;
    siblings.splice(insertIdx, 0, newItem);
  } else {
    const otherIdx = siblings.findIndex((c) => c.key === "other");
    const insertIdx = otherIdx >= 0 ? otherIdx : siblings.length;
    siblings.splice(insertIdx, 0, newItem);
    for (let d = 1; d <= targetParent.length; d++) {
      state.catEditorCollapsed.delete(catPathKey(targetParent.slice(0, d)));
    }
  }

  if (targetParent.length === 0) {
    const colorIdx = TAB_GROUP_COLORS.indexOf(state.newCatColor);
    state.newCatColor = TAB_GROUP_COLORS[(colorIdx + 1) % TAB_GROUP_COLORS.length];
  }
  if (state.catEditorSearch) {
    state.catEditorSearch = "";
    if (el.catEditorSearchInput) el.catEditorSearchInput.value = "";
  }

  const createdPath = [...targetParent, resolvedKey];
  renderCategoriesEditor({ syncInputs: false });
  if (scrollToRow) {
    const rowEl = [...el.categoriesList.querySelectorAll(".cat-tree-row")].find(
      (n) => n.dataset.path === catPathKey(createdPath)
    );
    rowEl?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  return true;
}

function moveCategoryNodeInDraft(sourcePath, targetParentPath) {
  const draft = getCatEditorDraft();
  if (!Array.isArray(sourcePath) || sourcePath.length === 0) return false;
  if (sourcePath.length === 1 && sourcePath[0] === "other") {
    showToast("兜底目录「其他」必须保留在顶级", "warning");
    return false;
  }
  if (targetParentPath.length > 0 && targetParentPath[0] === "other") {
    showToast("不能将目录移动到兜底目录「其他」之下", "warning");
    return false;
  }
  if (isCatPathPrefix(sourcePath, targetParentPath)) {
    showToast("不能将目录移动到自身或子目录之下", "warning");
    return false;
  }
  if (sameCatPath(sourcePath.slice(0, -1), targetParentPath)) {
    return false;
  }

  const srcInfo = getDraftNodeInfo(draft, sourcePath);
  const dstSiblings = getSiblingsAtParentPath(draft, targetParentPath);
  if (!srcInfo || !dstSiblings) return false;

  const prevDraft = structuredClone(draft);
  const prevSel = state.catEditorSelectedPath ? [...state.catEditorSelectedPath] : null;
  const prevParent = [...(state.catEditorParentPath || [])];

  const [movedNode] = srcInfo.siblings.splice(srcInfo.index, 1);
  if (
    srcInfo.parentPath.length > 0 &&
    srcInfo.siblings.filter((c) => c.key !== "other").length === 0
  ) {
    srcInfo.siblings.length = 0;
  }

  const nextKey = buildUniqueNodeKey(movedNode.key, movedNode.label, dstSiblings);
  movedNode.key = nextKey;

  const labelNorm = String(movedNode.label || "").trim().toLowerCase();
  if (
    dstSiblings.some(
      (c) => c.key !== "other" && String(c.label || "").trim().toLowerCase() === labelNorm
    )
  ) {
    movedNode.label = `${movedNode.label}（移入）`.slice(0, 32);
  }

  const otherIdx = dstSiblings.findIndex((c) => c.key === "other");
  dstSiblings.splice(otherIdx >= 0 ? otherIdx : dstSiblings.length, 0, movedNode);

  for (let d = 1; d <= targetParentPath.length; d++) {
    state.catEditorCollapsed.delete(catPathKey(targetParentPath.slice(0, d)));
  }

  const nextPath = [...targetParentPath, nextKey];
  const oldMerges = structuredClone(state.pendingCatMerges);
  state.pendingCatMerges.push({fromPath:[...sourcePath],toPath:nextPath});
  if (state.catEditorMode === "edit" && sameCatPath(state.catEditorSelectedPath, sourcePath)) {
    state.catEditorSelectedPath = nextPath;
    state.catEditorParentPath = [...targetParentPath];
  } else if (state.catEditorMode === "create" && sameCatPath(state.catEditorParentPath, sourcePath)) {
    state.catEditorParentPath = nextPath;
  }

  renderCategoriesEditor({ syncInputs: state.catEditorMode === "edit" });
  const dstText =
    targetParentPath.length > 0
      ? formatCategoryPath(draft, targetParentPath)
      : "顶级目录（第 1 级）";
  showToast(`已将「${movedNode.label}」移动至「${dstText}」`, "info", 5000, {
    label: "撤回",
    onUndo: () => {
      state.editorDraftCategories = prevDraft;
      state.pendingCatMerges = oldMerges;
      state.catEditorSelectedPath = prevSel;
      state.catEditorParentPath = prevParent;
      renderCategoriesEditor({ syncInputs: state.catEditorMode === "edit" });
      showToast("已撤回目录移动", "info", 2200);
    }
  });
  return true;
}

function renderCatMergeBar() {
  if (!el.catMergeBar || !el.toggleCatMergeBtn) return;
  const draft = getCatEditorDraft();
  const nonOtherNodes = [];
  walkCategoryTree(
    draft,
    ({ node, pathKeys, pathLabels, depth }) => {
      if (depth === 0 && node.key === "other") return;
      nonOtherNodes.push({
        value: catPathKey(pathKeys),
        pathKeys,
        label: pathLabels.join(" / ")
      });
    },
    { includeFallbackChildren: false }
  );
  const allTargets = [...nonOtherNodes];
  const otherRoot = draft.find((c) => c.key === "other");
  if (otherRoot) {
    allTargets.push({
      value: "other",
      pathKeys: ["other"],
      label: otherRoot.label || "其他"
    });
  }

  const canMerge = nonOtherNodes.length >= 1 && allTargets.length >= 2;
  el.toggleCatMergeBtn.disabled = !canMerge;
  if (!canMerge && state.catMergeOpen) {
    state.catMergeOpen = false;
  }
  el.toggleCatMergeBtn.textContent = state.catMergeOpen ? "收起" : "合并";
  el.toggleCatMergeBtn.classList.toggle("active", state.catMergeOpen);
  el.catMergeBar.classList.toggle("hidden", !state.catMergeOpen || !canMerge);
  if (!state.catMergeOpen || !canMerge) return;

  const prevSrc = el.catMergeSourceSelect?.value;
  const selectedSrcVal = nonOtherNodes.some((s) => s.value === prevSrc)
    ? prevSrc
    : nonOtherNodes[0].value;
  const srcPath = selectedSrcVal.split("::").filter(Boolean);

  if (el.catMergeSourceSelect) {
    const srcOpts = nonOtherNodes.map((item) => {
      const opt = document.createElement("option");
      opt.value = item.value;
      opt.textContent = item.label;
      opt.selected = item.value === selectedSrcVal;
      return opt;
    });
    el.catMergeSourceSelect.replaceChildren(...srcOpts);
  }

  const validTargets = allTargets.filter(
    (t) => !sameCatPath(t.pathKeys, srcPath) && !isCatPathPrefix(srcPath, t.pathKeys)
  );
  const prevDst = el.catMergeTargetSelect?.value;
  const selectedDstVal = validTargets.some((t) => t.value === prevDst)
    ? prevDst
    : validTargets[0]?.value || "";
  if (el.catMergeTargetSelect) {
    const dstOpts = validTargets.map((item) => {
      const opt = document.createElement("option");
      opt.value = item.value;
      opt.textContent = item.label;
      opt.selected = item.value === selectedDstVal;
      return opt;
    });
    el.catMergeTargetSelect.replaceChildren(...dstOpts);
  }
}

function mergeChildrenDisambiguated(targetNode, incomingChildren) {
  if (!Array.isArray(incomingChildren) || incomingChildren.length === 0) return;
  if (!Array.isArray(targetNode.children)) targetNode.children = [];
  for (const child of incomingChildren) {
    if (!child || child.key === "other") continue;
    const copy = structuredClone(child);
    copy.key = buildUniqueNodeKey(copy.key, copy.label, targetNode.children);
    const labelNorm = String(copy.label || "").trim().toLowerCase();
    if (
      targetNode.children.some(
        (existing) =>
          existing.key !== "other" &&
          String(existing.label || "").trim().toLowerCase() === labelNorm
      )
    ) {
      copy.label = `${copy.label}（合并）`.slice(0, 32);
    }
    const otherIdx = targetNode.children.findIndex((c) => c.key === "other");
    targetNode.children.splice(otherIdx >= 0 ? otherIdx : targetNode.children.length, 0, copy);
  }
}

function performDraftCategoryMerge(sourceVal, targetVal) {
  syncDraftFromEditorInputs();
  const draft = getCatEditorDraft();
  const srcPath = String(sourceVal || "").split("::").filter(Boolean);
  const dstPath = String(targetVal || "").split("::").filter(Boolean);
  if (srcPath.length === 0 || dstPath.length === 0 || sameCatPath(srcPath, dstPath)) {
    showToast("请选择两个不同的分类目录", "warning");
    return false;
  }
  if (srcPath.length === 1 && srcPath[0] === "other") {
    showToast("兜底分类「其他」不能被合并移除", "warning");
    return false;
  }
  if (isCatPathPrefix(srcPath, dstPath)) {
    showToast("不能将上级目录合并进自己的子目录", "warning");
    return false;
  }

  const srcInfo = getDraftNodeInfo(draft, srcPath);
  const dstInfo = getDraftNodeInfo(draft, dstPath);
  if (!srcInfo || !dstInfo) {
    showToast("待合并的目录已不存在", "warning");
    return false;
  }

  const prevDraft = structuredClone(draft);
  const prevMerges = structuredClone(state.pendingCatMerges);
  const prevMode = state.catEditorMode;
  const prevSel = state.catEditorSelectedPath ? [...state.catEditorSelectedPath] : null;
  const prevParent = [...(state.catEditorParentPath || [])];

  const src = srcInfo.node;
  const dst = dstInfo.node;
  const dstIsRootOther = dst.key === "other" && dstInfo.parentPath.length === 0;

  if (!dstIsRootOther) {
    const srcCustomSubs = (src.children || []).filter((s) => s.key !== "other");
    mergeChildrenDisambiguated(dst, srcCustomSubs);
    if (src.description && dst.description && !dst.description.includes(src.label)) {
      dst.description = `${dst.description.replace(/[。.]$/, "")}；兼容原「${src.label}」：${src.description}`.slice(0, 320);
    }
  }

  srcInfo.siblings.splice(srcInfo.index, 1);
  if (
    srcInfo.parentPath.length > 0 &&
    srcInfo.siblings.filter((c) => c.key !== "other").length === 0
  ) {
    srcInfo.siblings.length = 0;
  }

  state.pendingCatMerges.push({
    fromPath: srcPath,
    toPath: dstPath,
    fromKey: src.key,
    toKey: dst.key
  });
  state.catMergeOpen = false;
  if (state.catEditorSelectedPath && isCatPathPrefix(srcPath, state.catEditorSelectedPath)) {
    state.catEditorMode = "create";
    state.catEditorSelectedPath = null;
  }
  if (isCatPathPrefix(srcPath, state.catEditorParentPath)) {
    state.catEditorParentPath = [...dstPath];
  }

  renderCategoriesEditor({ syncInputs: state.catEditorMode === "edit" });

  showToast(`已将「${src.label}」合并进「${dst.label}」（关闭或保存后自动生效）`, "success", 5000, {
    label: "撤回",
    onUndo: () => {
      state.editorDraftCategories = prevDraft;
      state.pendingCatMerges = prevMerges;
      state.catEditorMode = prevMode;
      state.catEditorSelectedPath = prevSel;
      state.catEditorParentPath = prevParent;
      renderCategoriesEditor({ syncInputs: state.catEditorMode === "edit" });
      showToast("已撤回合并", "info", 2200);
    }
  });
  return true;
}

function applyPendingCategoryMergesToTabs(merges = []) {
  if (!Array.isArray(merges) || merges.length === 0) return 0;
  const resolveMergedPath = (initialPath) => {
    let cur = Array.isArray(initialPath) ? initialPath.filter(Boolean) : [];
    if (cur.length === 0) return cur;
    // Apply each edit once in the order the user made it, including moves back to a prior parent.
    for (const m of merges) {
      const from = m.fromPath || [m.fromKey];
      const to = m.toPath || [m.toKey];
      if (from[0] && to[0] && isCatPathPrefix(from, cur))
        cur = to[0] === "other" ? ["other"] : [...to, ...cur.slice(from.length)];
    }
    return cur;
  };

  let remapped = 0;
  for (const tab of state.tabs) {
    if (!tab?.decision) continue;
    const dec = tab.decision;
    if (!dec.finalCategory || dec.finalCategory === "__review__" || dec.finalCategory === "__unclassified__") {
      continue;
    }
    const origPath =
      Array.isArray(dec.finalCategoryPath) && dec.finalCategoryPath.length > 0
        ? dec.finalCategoryPath
        : dec.finalSubcategory
          ? [dec.finalCategory, dec.finalSubcategory]
          : [dec.finalCategory];
    const nextPath = resolveMergedPath(origPath);
    if (!sameCatPath(origPath, nextPath) && nextPath.length > 0) {
      tab.decision = {
        ...dec,
        finalCategory: nextPath[0],
        predictedCategory: nextPath[0],
        finalCategoryPath: nextPath
      };
      if (nextPath.length >= 2) {
        tab.decision.finalSubcategory = nextPath[1];
        tab.decision.predictedSubcategory = nextPath[1];
      } else {
        delete tab.decision.finalSubcategory;
        delete tab.decision.predictedSubcategory;
        delete tab.decision.subcategoryConfidence;
      }
      remapped += 1;
    }
  }
  return remapped;
}

function renderNewCategoryComposer() {
  renderNewCategoryPreview();
  const draft = getCatEditorDraft();
  const selInfo =
    state.catEditorMode === "edit" && Array.isArray(state.catEditorSelectedPath)
      ? getDraftNodeInfo(draft, state.catEditorSelectedPath)
      : null;

  if (el.newCatSwatches) {
    const swatchRow = createColorSwatchRow({
      selectedColor: state.newCatColor,
      compact: false,
      ariaLabel: "目录颜色",
      onSelect: (color) => {
        state.newCatColor = color;
        if (state.catEditorMode === "edit" && selInfo) {
          selInfo.node.color = color;
          const hex = (TAB_GROUP_COLOR_META[color] || TAB_GROUP_COLOR_META.blue).hex;
          const selectedRow = [...(el.categoriesList?.querySelectorAll(".cat-tree-row") || [])].find(
            (r) => r.dataset.path === catPathKey(state.catEditorSelectedPath)
          );
          const dot = selectedRow?.querySelector(".cat-tree-dot");
          if (dot) dot.style.setProperty("--cat-color", hex);
          syncCategoriesEditorMeta();
        }
        renderNewCategoryComposer();
      }
    });
    el.newCatSwatches.replaceChildren(...swatchRow.childNodes);
  }

  if (el.catQuickTagChips) {
    const targetParent =
      state.catEditorMode === "create" && Array.isArray(state.catEditorParentPath)
        ? state.catEditorParentPath
        : [];
    const targetSiblings = getSiblingsAtParentPath(draft, targetParent) || draft;
    const existingKeys = new Set(targetSiblings.map((c) => c.key));
    const existingLabels = new Set(
      targetSiblings.map((c) => String(c.label || "").trim().toLowerCase())
    );

    const available = CUSTOM_TAG_PRESETS.filter(
      (p) => !existingKeys.has(p.key) && !existingLabels.has(p.label.toLowerCase())
    );

    const frag = document.createDocumentFragment();
    if (available.length === 0) {
      const doneHint = document.createElement("span");
      doneHint.className = "micro-hint";
      doneHint.textContent = "已全部添加，可直接在上方输入任意目录名称";
      frag.appendChild(doneHint);
    } else {
      for (const preset of available) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "cat-quick-tag-chip";
        chip.title = preset.description;
        chip.dataset.presetKey = preset.key;

        const dot = document.createElement("span");
        dot.className = `color-dot dot-${preset.color}`;
        dot.setAttribute("aria-hidden", "true");

        chip.append(dot, document.createTextNode(`+ ${preset.label}`));
        chip.addEventListener("click", () => {
        const added = addCustomCategoryToDraft({
            key: preset.key,
            label: preset.label,
            color: targetParent.length > 0 ? state.newCatColor || preset.color : preset.color,
            description: preset.description,
            parentPath: targetParent,
            scrollToRow: true
          });
        if (added && previousTree) returnToTree();
        });
        frag.appendChild(chip);
      }
    }
    el.catQuickTagChips.replaceChildren(frag);
  }
}

let draggingCatPath = null;

function renderCategoriesEditor({ syncInputs = false } = {}) {
  const draft = getCatEditorDraft();
  const catMap = getCategoryMap();
  const uniqueTabs = getUniqueTabs();
  const countsByPath = new Map();
  for (const t of uniqueTabs) {
    if (!t.decision) continue;
    const effPath = getTabEffectivePath(t, catMap);
    for (let d = 1; d <= effPath.length; d++) {
      const pk = catPathKey(effPath.slice(0, d));
      countsByPath.set(pk, (countsByPath.get(pk) || 0) + 1);
    }
  }

  const q = String(state.catEditorSearch || "").trim().toLowerCase();
  const nodeMatchesSearch = (node) => {
    if (!q) return true;
    const labelHit = String(node.label || "").toLowerCase().includes(q);
    const descHit = String(node.description || "").toLowerCase().includes(q);
    if (labelHit || descHit) return true;
    return (Array.isArray(node.children) ? node.children : []).some(
      (c) => c.key !== "other" && nodeMatchesSearch(c)
    );
  };

  const frag = document.createDocumentFragment();
  let renderedCount = 0;

  const appendTreeNodes = (nodes, parentPath, depth) => {
    const visibleSiblings = (Array.isArray(nodes) ? nodes : []).filter((n) => {
      if (!n || typeof n !== "object") return false;
      if (depth > 0 && n.key === "other") return false;
      return nodeMatchesSearch(n);
    });
    const lastNormalIdx = nodes.reduce(
      (last, item, idx) => (!(depth === 0 && item.key === "other") ? idx : last),
      -1
    );

    const siblingLabelCounts = new Map();
    for (const n of nodes) {
      if (!n || (depth > 0 && n.key === "other")) continue;
      const norm = String(n.label || "").trim().toLowerCase();
      if (norm) siblingLabelCounts.set(norm, (siblingLabelCounts.get(norm) || 0) + 1);
    }

    for (const node of visibleSiblings) {
      renderedCount += 1;
      const realIdx = nodes.indexOf(node);
      const pathKeys = [...parentPath, node.key];
      const joinedPath = catPathKey(pathKeys);
      const isOtherRoot = depth === 0 && node.key === "other";
      const customChildren = (Array.isArray(node.children) ? node.children : []).filter(
        (c) => c && c.key !== "other"
      );
      const hasChildren = customChildren.length > 0;
      const isCollapsed = !q && state.catEditorCollapsed.has(joinedPath);
      const isSelected =
        state.catEditorMode === "edit" && sameCatPath(state.catEditorSelectedPath, pathKeys);

      const effColor = getRootAccentColorForPath(draft, pathKeys, node.color || "blue");
      const colorMeta = TAB_GROUP_COLOR_META[effColor] || TAB_GROUP_COLOR_META.blue;

      const row = document.createElement("div");
      row.className = `cat-tree-row${isSelected ? " is-selected" : ""}${isOtherRoot ? " is-other" : ""}`;
      row.setAttribute("role", "listitem");
      row.dataset.path = joinedPath;
      row.style.setProperty("--cat-depth", String(depth));

      if (!isOtherRoot && !q) {
        row.draggable = true;
        row.addEventListener("dragstart", (e) => {
          draggingCatPath = pathKeys;
          row.classList.add("is-dragging");
          e.dataTransfer?.setData("text/plain", joinedPath);
        });
        row.addEventListener("dragend", () => {
          draggingCatPath = null;
          row.classList.remove("is-dragging");
          el.categoriesList
            .querySelectorAll(".is-drop-ready")
            .forEach((n) => n.classList.remove("is-drop-ready"));
        });
        row.addEventListener("dragover", (e) => {
          if (
            !draggingCatPath ||
            sameCatPath(draggingCatPath, pathKeys) ||
            isCatPathPrefix(draggingCatPath, pathKeys)
          ) {
            return;
          }
          e.preventDefault();
          row.classList.add("is-drop-ready");
        });
        row.addEventListener("dragleave", () => {
          row.classList.remove("is-drop-ready");
        });
        row.addEventListener("drop", (e) => {
          e.preventDefault();
          row.classList.remove("is-drop-ready");
          const fromPath = draggingCatPath;
          draggingCatPath = null;
          if (fromPath) {
            moveCategoryNodeInDraft(fromPath, pathKeys);
          }
        });
      }

      const chevron = document.createElement("button");
      chevron.type = "button";
      chevron.className = `cat-tree-chevron${hasChildren ? "" : " is-leaf"}`;
      if (hasChildren) {
        chevron.textContent = isCollapsed ? "▸" : "▾";
        chevron.title = isCollapsed ? "展开子目录" : "收起子目录";
        chevron.setAttribute("aria-expanded", isCollapsed ? "false" : "true");
        chevron.setAttribute(
          "aria-label",
          `${isCollapsed ? "展开" : "收起"} ${node.label} 的子目录`
        );
        chevron.addEventListener("click", (e) => {
          e.stopPropagation();
          if (state.catEditorCollapsed.has(joinedPath)) {
            state.catEditorCollapsed.delete(joinedPath);
          } else {
            state.catEditorCollapsed.add(joinedPath);
          }
          renderCategoriesEditor({ syncInputs: false });
        });
      } else {
        chevron.disabled = true;
        chevron.tabIndex = -1;
        chevron.setAttribute("aria-hidden", "true");
        chevron.textContent = "";
      }

      const mainBtn = document.createElement("button");
      mainBtn.type = "button";
      mainBtn.className = "cat-tree-main";
      mainBtn.title = `点击编辑「${node.label}」（第 ${depth + 1} 级）`;
      if (isSelected) {
        mainBtn.setAttribute("aria-current", "true");
      }

      const dot = document.createElement("span");
      dot.className = "cat-tree-dot";
      dot.style.setProperty("--cat-color", colorMeta.hex);
      dot.setAttribute("aria-hidden", "true");

      const nameSpan = document.createElement("span");
      nameSpan.className = "cat-tree-name";
      nameSpan.textContent = node.label || "未命名目录";

      mainBtn.append(dot, nameSpan);

      const normName = String(node.label || "").trim().toLowerCase();
      if (normName && (siblingLabelCounts.get(normName) || 0) > 1) {
        const dupTag = document.createElement("span");
        dupTag.className = "cat-edit-len-warn";
        dupTag.textContent = "重名";
        mainBtn.appendChild(dupTag);
      }

      const countBadge = document.createElement("span");
      countBadge.className = "cat-tree-count";
      countBadge.textContent = String(countsByPath.get(joinedPath) || 0);
      countBadge.hidden = countBadge.textContent === "0";
      countBadge.title = "归入该目录及子目录的唯一网页数";
      mainBtn.appendChild(countBadge);

      mainBtn.addEventListener("click", () => {
        enterCatEditMode(pathKeys, { focusInput: true });
      });

      const ops = document.createElement("div");
      ops.className = "cat-tree-ops";

      if (!isOtherRoot) {
        const addChildBtn = document.createElement("button");
        addChildBtn.type = "button";
        addChildBtn.className = "cat-tree-op-btn";
        addChildBtn.dataset.catAction = "add-child";
        addChildBtn.textContent = "新建子目录";
        addChildBtn.title = `在「${node.label}」下新建第 ${depth + 2} 级子目录`;
        addChildBtn.setAttribute("aria-label", `在 ${node.label} 下新建子目录`);
        addChildBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          enterCatCreateMode(pathKeys, { focusInput: true });
        });
        ops.appendChild(addChildBtn);
      }

      const upBtn = document.createElement("button");
      upBtn.type = "button";
      upBtn.className = "cat-tree-op-btn";
      upBtn.dataset.catAction = "up";
      upBtn.textContent = "上移";
      upBtn.title = "同级上移";
      upBtn.setAttribute("aria-label", `上移 ${node.label}`);
      upBtn.disabled = isOtherRoot || realIdx <= 0;
      upBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (realIdx <= 0) return;
        [nodes[realIdx - 1], nodes[realIdx]] = [nodes[realIdx], nodes[realIdx - 1]];
        renderCategoriesEditor({ syncInputs: false });
      });

      const downBtn = document.createElement("button");
      downBtn.type = "button";
      downBtn.className = "cat-tree-op-btn";
      downBtn.dataset.catAction = "down";
      downBtn.textContent = "下移";
      downBtn.title = "同级下移";
      downBtn.setAttribute("aria-label", `下移 ${node.label}`);
      downBtn.disabled = isOtherRoot || realIdx >= lastNormalIdx;
      downBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (realIdx >= lastNormalIdx) return;
        [nodes[realIdx], nodes[realIdx + 1]] = [nodes[realIdx + 1], nodes[realIdx]];
        renderCategoriesEditor({ syncInputs: false });
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "cat-tree-op-btn";
      delBtn.dataset.catAction = "delete";
      delBtn.textContent = "删除目录";
      delBtn.title = isOtherRoot ? "兜底目录不可删除" : "删除该目录及其子目录";
      delBtn.setAttribute("aria-label", isOtherRoot ? "兜底目录不可删除" : `删除 ${node.label}`);
      delBtn.disabled = isOtherRoot;
      delBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const prevDraft = structuredClone(draft);
        const prevMerges = structuredClone(state.pendingCatMerges);
        const prevMode = state.catEditorMode;
        const prevSel = state.catEditorSelectedPath ? [...state.catEditorSelectedPath] : null;
        const prevParent = [...(state.catEditorParentPath || [])];
        const removedLabel = node.label;

        nodes.splice(realIdx, 1);
        if (
          depth > 0 &&
          nodes.filter((c) => c && c.key !== "other").length === 0
        ) {
          nodes.length = 0;
        }
        if (state.catEditorSelectedPath && isCatPathPrefix(pathKeys, state.catEditorSelectedPath)) {
          state.catEditorMode = "create";
          state.catEditorSelectedPath = null;
        }
        if (isCatPathPrefix(pathKeys, state.catEditorParentPath)) {
          state.catEditorParentPath = [...parentPath];
        }

        renderCategoriesEditor({ syncInputs: state.catEditorMode === "edit" });
        showToast(`已移除「${removedLabel}」`, "info", 5000, {
          label: "撤回",
          onUndo: () => {
            state.editorDraftCategories = prevDraft;
            state.pendingCatMerges = prevMerges;
            state.catEditorMode = prevMode;
            state.catEditorSelectedPath = prevSel;
            state.catEditorParentPath = prevParent;
            renderCategoriesEditor({ syncInputs: state.catEditorMode === "edit" });
            showToast(`已撤回删除「${removedLabel}」`, "info", 2200);
          }
        });
      });

      row.append(chevron,mainBtn);
      if (!isOtherRoot) {
        ops.append(upBtn,downBtn,delBtn);
        ops.id = "catOps-" + renderedCount;
        ops.classList.add("studio-menu");
        ops.setAttribute("popover","auto");
        const more = document.createElement("button");
        more.type = "button";
        more.className = "studio-icon cat-more";
        more.textContent = "•••";
        more.setAttribute("aria-label", node.label + " 的目录操作");
        more.setAttribute("popovertarget",ops.id);
        row.append(more,ops);
      }
      frag.appendChild(row);

      if (hasChildren && !isCollapsed) {
        appendTreeNodes(node.children, pathKeys, depth + 1);
      }
    }
  };

  appendTreeNodes(draft, [], 0);

  if (renderedCount === 0) {
    const emptyBox = document.createElement("div");
    emptyBox.className = "cat-editor-empty";
    emptyBox.textContent = "没有匹配的分类目录，请换个关键词或清空筛选条件。";
    frag.appendChild(emptyBox);
  }

  el.categoriesList.replaceChildren(frag);
  renderCatInspector({ syncInputs });
  renderCatMergeBar();
  syncCategoriesEditorMeta();
}

function readCategoriesFromEditor() {
  syncDraftFromEditorInputs();
  const baseDraft = Array.isArray(state.editorDraftCategories)
    ? state.editorDraftCategories
    : state.categories;
  return normalizeCategories(structuredClone(baseDraft));
}

/**
 * 判定错误是否属于认证失败 / Key 无效（遇到后立即中断重试循环）
 */
function isAuthFatalError(err) {
  return Boolean(
    err &&
      (err.isAuthError ||
        err.status === 401 ||
        err.status === 403 ||
        (err.status === 400 &&
          /API key|API_KEY_INVALID|API_KEY_SERVICE_BLOCKED|ACCESS_TOKEN_TYPE_UNSUPPORTED|认证失败|非英文|无效|密钥格式/i.test(String(err.message || ""))))
  );
}

/**
 * 探测模型 & 测试连通（统一处理所有服务商 + Gemini Decision 1 实时连通测试）
 */
async function handleProbeAndTest() {
  let pid = state.providerId;
  if (pid !== "local_codex" && pid !== "chrome_builtin" && el.apiKeyInput) {
    const clean = sanitizeApiKey(el.apiKeyInput.value);
    if (clean !== el.apiKeyInput.value) {
      el.apiKeyInput.value = clean;
    }
    state.providerConfigs[pid].apiKey = clean;
  }
  if (el.baseUrlInput && !el.baseUrlInput.disabled) {
    state.providerConfigs[pid].baseUrl = el.baseUrlInput.value.trim();
  }

  const cleanKey = sanitizeApiKey(state.providerConfigs[pid]?.apiKey || "");
  const detected = detectProviderFromApiKey(cleanKey);
  if (detected?.warning) {
    el.apiTestStatus.className = "hint-text warn";
    el.apiTestStatus.textContent = detected.warning;
    showToast(detected.warning, "warning", 5200);
    return;
  }
  if (
    detected?.providerId &&
    detected.providerId !== pid &&
    !(detected.providerId === "deepseek" && (pid === "siliconflow" || pid === "custom_openai"))
  ) {
    pid = detected.providerId;
    state.providerId = pid;
    state.providerConfigs[pid].apiKey = cleanKey;
    if (detected.suggestedBaseUrl) {
      state.providerConfigs[pid].baseUrl = detected.suggestedBaseUrl;
    }
    renderProviderControls();
    showToast(detected.reason, "info", 4200);
  }

  const cfg = getCurrentProviderConfig();
  const permPromise = requestCustomOriginPermissionIfNeeded(pid, cfg.baseUrl);
  el.testKeyBtn.disabled = true;
  el.testLocalBtn.disabled = true;
  el.apiTestStatus.className = "hint-text";
  el.apiTestStatus.textContent = `正在探测 ${PROVIDER_PRESETS[pid].name} 并实测可用模型...`;

  try {
    const granted = await permPromise;
    if (!granted) {
      el.apiTestStatus.className = "hint-text err";
      el.apiTestStatus.textContent = "✗ 未授予该自定义 API 域名的访问权限";
      showToast("未授予自定义接口域名的网络权限，请在授权弹窗中允许后重试。", "warning", 5000);
      return;
    }

    const probeRes = await probeProviderAndRecommendModel(pid, {
      apiKey: cfg.apiKey,
      baseUrl: pid === "gemini" ? GEMINI_STUDIO_BASE_URL : cfg.baseUrl
    });

    state.providerConfigs[pid].models = probeRes.models;
    state.providerConfigs[pid].model = probeRes.recommendedModel;
    if (probeRes.resolvedBaseUrl) {
      state.providerConfigs[pid].baseUrl = probeRes.resolvedBaseUrl;
    }

    await saveSettings();
    renderProviderControls();
    renderStatsAndProgress();
    syncArchitectEngineBadge();
    if (state.tabs.length === 0) renderTabsList();

    el.apiTestStatus.className = "hint-text ok";
    el.apiTestStatus.textContent = probeRes.message;
    showToast(`✓ 已实测优选模型：${probeRes.recommendedModel}`, "success", 4200);
  } catch (err) {
    el.apiTestStatus.className = "hint-text err";
    el.apiTestStatus.textContent = `✗ 探测失败：${err.message}`;
    showToast(err.message, "error", 6000);
  } finally {
    el.testKeyBtn.disabled = false;
    el.testLocalBtn.disabled = false;
  }
}

async function handleTestDecisionKey() {
  const cleanKey = sanitizeApiKey(el.geminiDecisionKeyInput.value);
  if (el.geminiDecisionKeyInput && cleanKey !== el.geminiDecisionKeyInput.value) {
    el.geminiDecisionKeyInput.value = cleanKey;
  }
  setDecisionKey(cleanKey);
  const profile = resolveDecisionProfile(state);
  if (!await allowDecisionProfile(profile)) return;
  await saveSettings();

  if (!cleanKey) {
    if (el.decisionKeyTestStatus) {
      el.decisionKeyTestStatus.className = "hint-text err";
      el.decisionKeyTestStatus.textContent = "请先填写决策模型专用 API Key";
    }
    showToast("请先填写决策模型专用 API Key", "error");
    el.geminiDecisionKeyInput?.focus();
    return;
  }

  if (el.testDecisionKeyBtn) el.testDecisionKeyBtn.disabled = true;
  if (el.decisionKeyTestStatus) {
    el.decisionKeyTestStatus.className = "hint-text";
    el.decisionKeyTestStatus.textContent = `正在实测 ${profile.model} 决策接口...`;
  }
  try {
    const decTest = await testDecisionApiKey(cleanKey, profile);
    if (el.decisionKeyTestStatus) {
      el.decisionKeyTestStatus.className = "hint-text ok";
      el.decisionKeyTestStatus.textContent = `✓ ${profile.model} 实测通过（${decTest.latencyMs}ms · 已与对话模型彻底隔离）`;
    }
    showToast(`✓ 决策模型测试通过（${decTest.latencyMs}ms）`, "success", 3600);
  } catch (err) {
    if (el.decisionKeyTestStatus) {
      el.decisionKeyTestStatus.className = "hint-text err";
      el.decisionKeyTestStatus.textContent = `✗ 决策接口测试失败：${err.message}`;
    }
    showToast(`决策接口测试失败：${err.message}`, "error", 5500);
  } finally {
    if (el.testDecisionKeyBtn) el.testDecisionKeyBtn.disabled = false;
  }
}

function setRateLimitNotice(info) {
  let msg = "";
  if (info && typeof info === "object") {
    const sec = Math.max(1, Number(info.remainSec) || 1);
    if (info.phase === "retry429") {
      msg = `触发 API 速率保护，${sec} 秒后自动继续（第 ${info.attempt}/${info.maxRetries} 次重试）…`;
    } else if (info.phase === "window") {
      msg = `接近 API 每分钟限额保护线，${sec} 秒后自动继续…`;
    }
  }
  if (state.rateLimitNotice === msg) return;
  state.rateLimitNotice = msg;
  sortingStage?.setStatusNotice(msg);
  renderStatsAndProgress();
}

function getEffectiveClassificationConcurrency(isGeminiOrDecision) {
  const pid = state.providerId;
  if (pid === "local_codex" || pid === "chrome_builtin") {
    return 1;
  }
  if (isGeminiOrDecision || pid === "gemini") {
    if (state.sortingSpeed <= 0.6) return 1;
    return Math.min(2, Math.max(1, Number(state.concurrency) || 2));
  }
  if (state.sortingSpeed <= 0.6) return 1;
  return Math.max(1, Math.min(5, Number(state.concurrency) || 2));
}

function createDerivedLoopController(signal) {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (signal?.aborted) {
    ctrl.abort();
  } else if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    ctrl,
    cleanup: () => signal?.removeEventListener("abort", onAbort)
  };
}

/**
 * 执行分类或可重复的局部/全量重新验证分拣：
 * - scope = "auto"：有未分类网页时先完成增量；全部已分完时自动支持重新验证分拣
 * - scope = "all"：按当前目录与规则重新验证全部唯一网页（支持勾选保留手动归类）
 * - scope = "review"：仅重验待人工确认、请求出错、失效分类或未归类网页
 * - targetTabs = [...]：重验指定坞站或单个网页
 */
async function runClassification({
  scope = "auto",
  preserveManual = null,
  targetTabs = null,
  label = ""
} = {}) {
  if (state.isRunning) return;

  const rStats = getReverifyStats();
  const uniqueTabs = rStats.uniqueTabs;
  if (uniqueTabs.length === 0) {
    openIslandPanel("import");
    showToast("请先第 1 步扫描当前窗口或导入书签文件", "info");
    return;
  }

  const keepManual =
    preserveManual !== null
      ? Boolean(preserveManual)
      : Boolean(el.optPreserveManual?.checked ?? true);

  let pending = [];
  if (Array.isArray(targetTabs) && targetTabs.length > 0) {
    const targetIds = new Set(targetTabs.map((t) => t?.id).filter(Boolean));
    const targetUrls = new Set(targetTabs.map((t) => t?.cleanUrl || t?.url).filter(Boolean));
    pending = uniqueTabs.filter(
      (t) =>
        targetIds.has(t.id) ||
        targetUrls.has(t.cleanUrl) ||
        targetUrls.has(t.url)
    );
  } else if (scope === "review") {
    pending = rStats.reviewOrStale;
  } else if (scope === "all") {
    pending = keepManual
      ? uniqueTabs.filter((t) => !t.decision?.manualOverride)
      : uniqueTabs;
  } else {
    pending =
      rStats.undecided.length > 0
        ? rStats.undecided
        : keepManual
          ? uniqueTabs.filter((t) => !t.decision?.manualOverride)
          : uniqueTabs;
  }
  pending = pending.filter(t => /^(https?|file):/i.test(t.url));
  if (keepManual) pending = pending.filter(t => !t.decision?.manualOverride && !t.decision?.subManualOverride);

  if (pending.length === 0) {
    showToast(
      scope === "review" ? "当前没有待确认或失效分类的网页" : "暂无需要重新验证的网页",
      "info"
    );
    return;
  }

  const useDecisionApi = state.classifyEngine === "gemini_decision";
  const pid = state.providerId;
  const cfg = getCurrentProviderConfig();
  let customPermPromise = Promise.resolve(true);

  if (useDecisionApi) {
    const profile = resolveDecisionProfile(state);
    if (!await allowDecisionProfile(profile)) return;
    const decisionKey = profile.apiKey;
    if (!decisionKey) {
      openIslandPanel("engine", { focusEl: el.geminiDecisionKeyInput });
      showToast("请先填写决策模型专用 API Key（或切换为当前对话模型批量模式）", "error", 5000);
      return;
    }
  } else {
    if (pid !== "local_codex" && pid !== "chrome_builtin" && pid !== "custom_openai" && !cfg.apiKey.trim()) {
      openIslandPanel("engine", { focusEl: el.apiKeyInput });
      showToast(`请先填写 ${PROVIDER_PRESETS[pid].name} 的 API Key`, "error");
      return;
    }
    if (pid === "custom_openai") {
      customPermPromise = requestCustomOriginPermissionIfNeeded(pid, cfg.baseUrl);
    }
  }

  if (!(await customPermPromise)) {
    showToast("未授予自定义接口域名的网络权限，无法发起分类请求。", "warning", 5000);
    return;
  }

  const isReverifyPass = pending.some((t) => Boolean(t.decision));
  // Keep the last usable result until its replacement passes validation.
  const uncertain = ambiguousInputs(uniqueTabs, prepareCompactTabItem);
  for (const t of pending) {
    t.retryNeeded = true;
    t.ambiguousInput = uncertain.has(t);
  }

  closeIsland();
  if (state.viewMode !== "sorting") setWorkspaceMode("sorting");
  state.isRunning = true;
  state.rateLimitNotice = "";
  sortingStage?.setStatusNotice("");
  state.runningLabel =
    label || (isReverifyPass ? `重新验证分拣（${pending.length} 条）...` : "");
  state.abortController = new AbortController();
  const signal = state.abortController.signal;
  renderStatsAndProgress();
  syncSortingStage({ resetState: true });

  let fatalErrorMsg = "";
  const setFatal = (msg) => {
    fatalErrorMsg = msg;
  };

  try {
    if (useDecisionApi) {
      await runGeminiDecisionLoop(pending, signal, setFatal);
    } else {
      await runGenerativeBatchLoop(pending, signal, setFatal);
    }
  } finally {
    const postStats = getReverifyStats();
    if (!signal.aborted && !fatalErrorMsg && postStats.undecided.length === 0) {
      if (
        postStats.uniqueTabs.every(
          (t) =>
            t.decision?.manualOverride ||
            (!t.retryNeeded && t.decision?.categoriesFingerprint === postStats.currentFp)
        )
      ) {
        state.lastClassifiedFingerprint = postStats.currentFp;
      }
    }
    state.isRunning = false;
    state.runningLabel = "";
    state.abortController = null;
    setRateLimitNotice(null);
    await saveSession();
    renderStatsAndProgress();
    renderCategoryNav();
    renderTabsList();
    syncSortingStage({ resetState: Boolean(signal.aborted) });
  }

  const remaining = getReverifyStats().undecided.filter(t=>!t.decision).length;
  const errorCount = getUniqueTabs().filter(t => t.decision && (t.retryNeeded || t.decision.status === "error")).length;

  if (saveFailed) return;
  if (fatalErrorMsg) {
    showToast(fatalErrorMsg, "error", 6500);
  } else if (signal.aborted) {
    showToast("已暂停分类，未完成项保留上一次结果。", "warning");
  } else if (remaining > 0 || errorCount > 0) {
    showToast(
      `分类部分完成：仍有 ${remaining} 个未分类、${errorCount} 个请求异常待人工确认，可点击继续重跑。`,
      "warning",
      6000
    );
  } else if (isReverifyPass) {
    showToast(`已完成 ${pending.length} 条网页的重新验证分拣`, "success", 4600);
  } else {
    showToast("全部标签页智能分类完成，可检查待确认项或进入「5 保存」输出。", "success", 5000);
  }
}

async function runGeminiDecisionLoop(pending, signal, onFatal) {
  const { apiKey, endpoint, model } = resolveDecisionProfile(state);
  const activeFp = computeCategoriesFingerprint(state.categories);
  const modelStamp = classificationStamp();
  const batchSize = DECISION_BATCH_SIZE;
  const batches = [];
  for (let i = 0; i < pending.length; i += batchSize) {
    batches.push(pending.slice(i, i + batchSize));
  }

  const maxConc = getEffectiveClassificationConcurrency(true);
  const { ctrl: loopCtrl, cleanup } = createDerivedLoopController(signal);
  let cursor = 0;
  let consecutiveErrors = 0;

  async function worker() {
    while (cursor < batches.length && !loopCtrl.signal.aborted) {
      const batchIdx = cursor++;
      const batch = batches[batchIdx];
      try {
        const { decisions, totalPromptTokens } = await classifyTabBatchWithDecisionModel(
          batch,
          state.categories,
          apiKey,
          {
            endpoint, model,
            confidenceThreshold: state.confidenceThreshold,
            signal: loopCtrl.signal,
            onRateLimitStatus: setRateLimitNotice,
            batchLabel: `${batchIdx + 1}/${batches.length}`
          }
        );

        for (let i = 0; i < batch.length; i++) {
          if (!signal.aborted && replaceDecision(batch[i], decisions[i], activeFp)) {
            batch[i].decision.modelStamp = modelStamp;
          }
        }
        state.totalInputTokens += totalPromptTokens || 0;
        consecutiveErrors = 0;

        syncDuplicateDecisions();
        if (state.viewMode === "sorting") {
          for (const tab of batch) {
            sortingStage?.ingestRealDecision(tab);
          }
        }
        await saveSession();
        renderStatsAndProgress();
        renderCategoryNav();
        renderTabsList();
      } catch (err) {
        if (err.name === "AbortError" || loopCtrl.signal.aborted || signal.aborted) break;
        if (isAuthFatalError(err)) {
          onFatal(`决策模型 API Key 认证失败：${err.message}`);
          loopCtrl.abort();
          break;
        }
        if (err.isRateLimit || err.status === 429) {
          await saveSession();
          onFatal(
            "触发 API 速率保护上限，已无损保存当前全部已分类进度；请稍后点击「继续分类」从断点续跑。",
            { allowFallback: false }
          );
          loopCtrl.abort();
          break;
        }
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          await saveSession();
          onFatal(`批量分类连续出错，已无损保存当前进度：${err.message}`, { allowFallback: false });
          loopCtrl.abort();
          break;
        }
      }
    }
  }

  try {
    await Promise.all(
      Array.from({ length: Math.min(maxConc, batches.length) }, () => worker())
    );
  } finally {
    cleanup();
  }
}

async function runGenerativeBatchLoop(pending, signal, onFatal) {
  const pid = state.providerId;
  const preset = PROVIDER_PRESETS[pid];
  const cfg = getCurrentProviderConfig();
  const activeFp = computeCategoriesFingerprint(state.categories);
  const modelStamp = classificationStamp();
  const batchSize = preset.batchSize || 18;

  // 将待分类列表切成每批 18~25 个标签页
  const batches = [];
  for (let i = 0; i < pending.length; i += batchSize) {
    batches.push(pending.slice(i, i + batchSize));
  }

  // Gemini 免费层强制 <= 2 并发并走 40K TPM 滑动限流器；本地 Codex / 端侧 AI 单并发
  const maxConc = getEffectiveClassificationConcurrency(pid === "gemini");
  const { ctrl: loopCtrl, cleanup } = createDerivedLoopController(signal);

  let cursor = 0;
  let consecutiveErrors = 0;

  async function worker() {
    while (cursor < batches.length && !loopCtrl.signal.aborted) {
      const batchIdx = cursor++;
      const batch = batches[batchIdx];
      try {
        const decisions = await classifyBatchWithGenerativeProvider(
          batch,
          state.categories,
          cfg,
          {
            confidenceThreshold: state.confidenceThreshold,
            signal: loopCtrl.signal,
            onRateLimitStatus: setRateLimitNotice,
            batchLabel: `${batchIdx + 1}/${batches.length}`
          }
        );
        for (let i = 0; i < batch.length; i++) {
          if (!signal.aborted && replaceDecision(batch[i], decisions[i], activeFp)) {
            batch[i].decision.modelStamp = modelStamp;
          }
          state.totalInputTokens += decisions[i].inputTokens || 0;
        }
        consecutiveErrors = 0;
        syncDuplicateDecisions();
        if (state.viewMode === "sorting") {
          for (const tab of batch) {
            sortingStage?.ingestRealDecision(tab);
          }
        }
        await saveSession();
        renderStatsAndProgress();
        renderCategoryNav();
        renderTabsList();
      } catch (err) {
        if (err.name === "AbortError" || loopCtrl.signal.aborted || signal.aborted) break;
        if (isAuthFatalError(err)) {
          onFatal(`${preset.name} Key 认证失败：${err.message}`, { allowFallback: false });
          loopCtrl.abort();
          break;
        }
        if (err.isRateLimit || err.status === 429) {
          await saveSession();
          onFatal(
            `${preset.name} 触发速率保护上限，已无损保存当前全部已分类进度；请稍后点击「继续分类」从断点续跑。`,
            { allowFallback: false }
          );
          loopCtrl.abort();
          break;
        }
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          await saveSession();
          onFatal(`批量分类连续出错，已暂停并保存进度：${err.message}`, { allowFallback: false });
          loopCtrl.abort();
          break;
        }
      }
    }
  }

  try {
    await Promise.all(
      Array.from({ length: Math.min(maxConc, batches.length) }, () => worker())
    );
  } finally {
    cleanup();
  }
}

/**
 * P0-1：大分类一键自动拆分二级子目录（支持断点续跑、Gemini Decision 1 与多模型批量模式）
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
  let customPermPromise = Promise.resolve(true);

  if (needGenerateTaxonomy) {
    if (pid !== "local_codex" && pid !== "chrome_builtin" && pid !== "custom_openai" && !genCfg.apiKey.trim()) {
      showToast(`生成二级子目录需要先填写对话模型 ${PROVIDER_PRESETS[pid].name} 的 API Key`, "error", 5000);
      openIslandPanel("engine", { focusEl: el.apiKeyInput });
      return;
    }
  }
  if (useDecisionApi) {
    const profile = resolveDecisionProfile(state);
    if (!await allowDecisionProfile(profile)) return;
    if (!profile.apiKey) {
      showToast("二级分类使用决策模型时，请先填写决策模型专用 API Key（或切换为当前对话模型批量模式）", "error", 5000);
      openIslandPanel("engine", { focusEl: el.geminiDecisionKeyInput });
      return;
    }
  } else if (pid !== "local_codex" && pid !== "chrome_builtin" && pid !== "custom_openai" && !genCfg.apiKey.trim()) {
    showToast(`请先填写对话模型 ${PROVIDER_PRESETS[pid].name} 的 API Key`, "error");
    openIslandPanel("engine", { focusEl: el.apiKeyInput });
    return;
  }

  if (pid === "custom_openai" && (needGenerateTaxonomy || !useDecisionApi)) {
    customPermPromise = requestCustomOriginPermissionIfNeeded(pid, genCfg.baseUrl);
  }
  if (!(await customPermPromise)) {
    showToast("未授予自定义接口域名的网络权限，无法执行二级子目录拆分。", "warning", 5000);
    return;
  }

  closeIsland();
  state.isRunning = true;
  state.rateLimitNotice = "";
  sortingStage?.setStatusNotice("");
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
        { ...genCfg, signal }
      );
      if (signal.aborted) return;

      const priorChildren = cat.children || [];
      cat.children = subcategories;
      generatedCount = subcategories.length;
      state.totalInputTokens += inputTokens || 0;

      // Keep previous branches until all replacement decisions have been accepted.
      for (const prior of priorChildren) if (!cat.children.some(c=>c.key===prior.key)) cat.children.push(prior);
      await saveSettings();
      await saveSession();
      renderCategoryNav();
      showToast(`✨ 已为「${cat.label}」生成 ${subcategories.length} 个二级子目录，开始细分本大类 ${uniqueInCat.length} 个网页...`, "info", 4500);
    }

    const validSubKeys = new Set(cat.children.map((s) => s.key));
    const pendingSub = uniqueInCat.filter(
      t => !t.decision?.subManualOverride && (forceRegenerate || t.subRetryNeeded || !t.decision?.finalSubcategory || !validSubKeys.has(t.decision.finalSubcategory))
    );

    if (pendingSub.length === 0) {
      showToast(`「${cat.label}」下所有网页均已完成二级子目录细分！`, "info");
      return;
    }

    for (const t of pendingSub) t.subRetryNeeded = true;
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
    setRateLimitNotice(null);
    await saveSession();
    renderStatsAndProgress();
    renderSourcesUi();
    renderCategoryNav();
    renderTabsList();
  }

  const finalValidSubKeys = new Set((cat.children || []).map((s) => s.key));
  const remainingSub = uniqueInCat.filter(
    (t) => t.subRetryNeeded || !t.decision?.finalSubcategory || !finalValidSubKeys.has(t.decision.finalSubcategory)
  ).length;

  if (saveFailed) return;
  if (fatalErrorMsg) {
    showToast(fatalErrorMsg, "error", 6500);
  } else if (signal.aborted) {
    showToast(`已暂停「${cat.label}」二级子目录细分，当前进度已自动保存，可随时继续。`, "warning", 5000);
  } else if (remainingSub > 0) {
    showToast(
      `「${cat.label}」二级拆分部分完成：仍有 ${remainingSub} 个网页未能归入子目录，可点击继续细分。`,
      "warning",
      6000
    );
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
  const { apiKey, endpoint, model } = resolveDecisionProfile(state);
  const batchSize = DECISION_BATCH_SIZE;
  const batches = [];
  for (let i = 0; i < pending.length; i += batchSize) {
    batches.push(pending.slice(i, i + batchSize));
  }

  const maxConc = getEffectiveClassificationConcurrency(true);
  const { ctrl: loopCtrl, cleanup } = createDerivedLoopController(signal);
  let cursor = 0;
  let consecutiveErrors = 0;

  async function worker() {
    while (cursor < batches.length && !loopCtrl.signal.aborted) {
      const batchIdx = cursor++;
      const batch = batches[batchIdx];
      try {
        const { decisions, totalPromptTokens } = await classifySubcategoryBatchWithDecisionModel(
          batch,
          parentCat,
          parentCat.children,
          apiKey,
          {
            endpoint, model,
            confidenceThreshold: state.confidenceThreshold,
            signal: loopCtrl.signal,
            onRateLimitStatus: setRateLimitNotice,
            batchLabel: `sub-${batchIdx + 1}/${batches.length}`
          }
        );

        for (let i = 0; i < batch.length; i++) {
          const subDecision = decisions[i];
          if (signal.aborted || subDecision?.invalid || !probability(subDecision?.subcategoryConfidence)) {
            batch[i].subRetryNeeded = true;
            continue;
          }
          delete batch[i].subRetryNeeded;
          batch[i].decision.finalCategoryPath = [batch[i].decision.finalCategory, subDecision.finalSubcategory];
          Object.assign(batch[i].decision, {
            predictedSubcategory: subDecision.predictedSubcategory,
            finalSubcategory: subDecision.finalSubcategory,
            subcategoryConfidence: subDecision.subcategoryConfidence,
            subTopCandidates: subDecision.subTopCandidates,
            subNeedsReview: subDecision.subNeedsReview,
            subManualOverride: false
          });
        }
        state.totalInputTokens += totalPromptTokens || 0;
        consecutiveErrors = 0;
        if (state.splitProgress) state.splitProgress.done += batch.length;

        syncDuplicateDecisions();
        await saveSession();
        renderStatsAndProgress();
        renderCategoryNav();
        renderTabsList();
      } catch (err) {
        if (err.name === "AbortError" || loopCtrl.signal.aborted || signal.aborted) break;
        if (isAuthFatalError(err)) {
          onFatal(`决策模型 API Key 认证失败：${err.message}`);
          loopCtrl.abort();
          break;
        }
        if (err.isRateLimit || err.status === 429) {
          await saveSession();
          onFatal("触发 API 速率保护上限，已保存当前二级细分进度，请稍后继续。");
          loopCtrl.abort();
          break;
        }
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          await saveSession();
          onFatal(`二级细分连续失败，已暂停并保存进度：${err.message}`);
          loopCtrl.abort();
          break;
        }
      }
    }
  }

  try {
    await Promise.all(
      Array.from({ length: Math.min(maxConc, batches.length) }, () => worker())
    );
  } finally {
    cleanup();
  }
}

async function runSubcategoryGenerativeBatchLoop(parentCat, pending, signal, onFatal) {
  const pid = state.providerId;
  const preset = PROVIDER_PRESETS[pid];
  const cfg = getCurrentProviderConfig();
  const batchSize = preset.batchSize || 18;

  const batches = [];
  for (let i = 0; i < pending.length; i += batchSize) {
    batches.push(pending.slice(i, i + batchSize));
  }

  const maxConc = getEffectiveClassificationConcurrency(pid === "gemini");
  const { ctrl: loopCtrl, cleanup } = createDerivedLoopController(signal);

  let cursor = 0;
  let consecutiveErrors = 0;

  async function worker() {
    while (cursor < batches.length && !loopCtrl.signal.aborted) {
      const batchIdx = cursor++;
      const batch = batches[batchIdx];
      try {
        const subDecisions = await classifySubcategoryBatchWithGenerativeProvider(
          batch,
          parentCat,
          parentCat.children,
          cfg,
          {
            confidenceThreshold: state.confidenceThreshold,
            signal: loopCtrl.signal,
            onRateLimitStatus: setRateLimitNotice,
            batchLabel: `sub-${batchIdx + 1}/${batches.length}`
          }
        );
        for (let i = 0; i < batch.length; i++) {
          const sd = subDecisions[i];
          if (signal.aborted || sd?.invalid || !probability(sd?.subcategoryConfidence)) {
            batch[i].subRetryNeeded = true;
            continue;
          }
          delete batch[i].subRetryNeeded;
          batch[i].decision.finalCategoryPath = [batch[i].decision.finalCategory, sd.finalSubcategory];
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
        if (err.name === "AbortError" || loopCtrl.signal.aborted || signal.aborted) break;
        if (isAuthFatalError(err)) {
          onFatal(`${preset.name} Key 认证失败：${err.message}`);
          loopCtrl.abort();
          break;
        }
        if (err.isRateLimit || err.status === 429) {
          await saveSession();
          onFatal(`${preset.name} 触发速率保护上限，已保存当前二级细分进度，请稍后继续。`);
          loopCtrl.abort();
          break;
        }
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          await saveSession();
          onFatal(`二级细分批量分类连续出错，已暂停并保存进度：${err.message}`);
          loopCtrl.abort();
          break;
        }
      }
    }
  }

  try {
    await Promise.all(
      Array.from({ length: Math.min(maxConc, batches.length) }, () => worker())
    );
  } finally {
    cleanup();
  }
}

async function clearCategorySubcategories(categoryKey) {
  const cat = getCategoryMap().get(categoryKey);
  if (!cat || !cat.children?.length) return;
  const ok = await showConfirmDialog({
    title: "撤销二级子目录拆分",
    message: `确定撤销「${cat.label}」的 ${cat.children.length} 个二级子目录拆分吗？（一级分类结果会完整保留）`,
    confirmLabel: "撤销拆分"
  });
  if (!ok) {
    return;
  }
  cat.children = [];
  for (const t of state.tabs) {
    if (t.decision?.finalCategory === cat.key) {
      delete t.decision.predictedSubcategory;
      delete t.decision.finalSubcategory;
      t.decision.finalCategoryPath = [t.decision.finalCategory];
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
  syncSortingStage({ resetState: true });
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
  let skipped = 0;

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
        targetCategories: state.categories,
        includeInternal: /\.json$/i.test(file.name),
        sourceLabel: sourceOverride,
        reuseDecisions,
        validCategoryKeys
      });
      if (parsed.categories?.length && !state.tabs.length && files.length === 1 &&
          computeCategoriesFingerprint(parsed.categories) !== computeCategoriesFingerprint(state.categories) &&
          window.confirm("这个备份使用另一套分类目录。恢复它会替换当前目录，取消则保留当前目录并存档不匹配的决策。")) {
        const tree = normalizeCategories(parsed.categories);
        const restored = parseImportFileContent(file.name, text, {sourceLabel:sourceOverride, reuseDecisions,
          targetCategories:tree, validCategoryKeys:new Set(tree.map(c=>c.key)),includeInternal:true});
        state.categories = tree;
        await saveSettings();
        parsed.tabs = restored.tabs;
      }
      incomingAll.push(...parsed.tabs);
      skipped += parsed.skippedCount;
      loadedFiles += 1;
    } catch (err) {
      errors.push(`${file.name}: ${err.message}`);
    }
  }

  if (incomingAll.length > 0) {
    const mergeRes = mergeTabCollections(state.tabs, incomingAll);
    state.tabs = mergeRes.tabs;
    resetListFilters();
    await saveSession();
    renderStatsAndProgress();
    renderSourcesUi();
    renderCategoryNav();
    renderTabsList();
    if (state.viewMode === "bookmarks") setWorkspaceMode("sorting");
    syncSortingStage({ resetState: true });

    if (saveFailed) return;
    showToast(
      `导入 ${mergeRes.addedTotal} 条，保留 ${mergeRes.duplicateCount} 条重复记录，跳过 ${skipped} 条。历史决策存档 ${incomingAll.filter(t=>t.archivedDecision).length} 条。`,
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

  el.decisionGuideBox.replaceChildren(frag);
}

/**
 * 渲染分类法预设下拉框、命名风格下拉框与预制场景快捷提示词胶囊
 */
function renderArchitectControls() {
  const methodOpts = TAXONOMY_METHODOLOGIES.map((m) => {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = `${m.name}（${m.categories.length} 类）`;
    return opt;
  });
  el.methodologySelect.replaceChildren(...methodOpts);
  el.methodologySelect.value = state.methodologyId;

  const styleOpts = NAMING_STYLES.map((s) => {
    const opt = document.createElement("option");
    opt.value = s.id;
    opt.textContent = s.label;
    return opt;
  });
  el.namingStyleSelect.replaceChildren(...styleOpts);
  el.namingStyleSelect.value = state.namingStyleId;

  const currentMethod = getMethodologyById(state.methodologyId);
  el.methodologyHint.textContent = currentMethod.tagline;

  el.undoArchitectApplyBtn.disabled =
    !state.previousCategoriesBackup || state.isRunning || state.architectBusy;
  el.undoArchitectApplyBtn.title = state.previousCategoriesBackup
    ? "恢复上一次应用前的分类目录"
    : "尚未应用过新目录，暂无可撤回版本";

  const activeSession = ensureArchitectSessions();
  if (el.clearArchitectChatBtn) {
    el.clearArchitectChatBtn.disabled =
      activeSession.messages.length === 0 || state.architectBusy || state.isRunning;
    el.clearArchitectChatBtn.title =
      activeSession.messages.length === 0 ? "当前会话暂无对话记录" : "清空当前会话对话记录";
  }
  if (el.newArchitectSessionBtn) {
    el.newArchitectSessionBtn.disabled = state.architectBusy;
  }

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
  el.architectPromptChips.replaceChildren(chipsFrag);

  el.sendArchitectBtn.disabled = state.architectBusy || state.isRunning;
  el.sendArchitectBtn.classList.toggle("hidden", state.architectBusy);
  if (el.stopArchitectBtn) {
    el.stopArchitectBtn.classList.toggle("hidden", !state.architectBusy);
    el.stopArchitectBtn.disabled = !state.architectBusy;
  }
  el.askMethodologyBtn.disabled = state.architectBusy || state.isRunning;
  el.applyMethodologyBtn.disabled = state.architectBusy || state.isRunning;
  syncArchitectEngineBadge();
  renderArchitectSessions();
}

/**
 * 将 AI 提案或预设分类法应用为当前工作台分类目录（自动备份上一版支持一键撤回）
 */
async function applyCategoriesDraft(
  newCategories,
  toastMessage,
  { preserveMissingChildren = true, enableUndo = true, undoTabsSnapshot = null } = {}
) {
  if (state.isRunning) {
    showToast("分拣进行中，请先暂停再修改目录", "warning");
    return;
  }
  const backupCategories = structuredClone(state.categories);
  const backupTabs = undoTabsSnapshot ? structuredClone(undoTabsSnapshot) : null;
  state.previousCategoriesBackup = backupCategories;

  // 仅当由外部提案替换目录时平滑保留原有二级子目录 children；目录编辑器显式增删子目录时以编辑器结果为准
  const prevChildrenMap = new Map();
  if (preserveMissingChildren) {
    for (const c of state.categories) {
      if (Array.isArray(c.children) && c.children.length > 0) {
        prevChildrenMap.set(c.key, c.children);
      }
    }
  }

  const normalized = normalizeCategories(structuredClone(newCategories)).map((c) => {
    if (
      preserveMissingChildren &&
      (!c.children || c.children.length === 0) &&
      prevChildrenMap.has(c.key) &&
      c.key !== "other"
    ) {
      return { ...c, children: structuredClone(prevChildrenMap.get(c.key)) };
    }
    return c;
  });

  state.categories = normalized;
  state.editorDraftCategories = structuredClone(state.categories);
  validateActiveFilter();
  await saveSettings();
  if (backupTabs) await saveSession();
  renderCategoriesEditor();
  renderStatsAndProgress();
  renderCategoryNav();
  renderTabsList();
  renderArchitectControls();
  renderArchitectChat();
  syncSortingStage({ resetState: true });
  const reverifyStats = getReverifyStats();
  const defaultToast =
    reverifyStats.doneUnique > 0 && reverifyStats.categoriesChanged
      ? `已应用新版分类目录（共 ${normalized.length} 个），可点击「按新目录重分」重新验证`
      : `已应用新版分类目录（共 ${normalized.length} 个分类）`;
  const undoAction = enableUndo
    ? {
        label: "撤回",
        onUndo: async () => {
          if (backupTabs) {
            state.tabs = backupTabs;
            await saveSession();
          }
          await applyCategoriesDraft(backupCategories, "已撤回目录修改", {
            preserveMissingChildren: false,
            enableUndo: false
          });
        }
      }
    : null;
  showToast(toastMessage || defaultToast, "success", 5200, undoAction);
}

function makeArchitectSessionId() {
  return `chat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function deriveSessionTitle(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "新分类对话";
  return clean.length > 18 ? `${clean.slice(0, 18)}…` : clean;
}

function ensureArchitectSessions() {
  if (!Array.isArray(state.architectSessions)) {
    state.architectSessions = [];
  }
  if (state.architectSessions.length === 0) {
    const initialMsgs = Array.isArray(state.architectChat) ? state.architectChat : [];
    const firstUser = initialMsgs.find((m) => m.role === "user");
    const session = {
      id: makeArchitectSessionId(),
      title: firstUser ? deriveSessionTitle(firstUser.content) : "新分类对话",
      updatedAt: Date.now(),
      messages: initialMsgs
    };
    state.architectSessions = [session];
    state.activeArchitectSessionId = session.id;
  }
  let active = state.architectSessions.find((s) => s.id === state.activeArchitectSessionId);
  if (!active) {
    active = state.architectSessions[0];
    state.activeArchitectSessionId = active.id;
  }
  if (!Array.isArray(active.messages)) active.messages = [];
  state.architectChat = active.messages;
  return active;
}

function getActiveArchitectSession() {
  return ensureArchitectSessions();
}

function fmtShortSessionTime(ts) {
  if (!ts) return "";
  try {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  } catch {
    return "";
  }
}

function isGenerativeEngineConfigured() {
  const pid = state.providerId;
  if (pid === "local_codex" || pid === "chrome_builtin") return true;
  if (pid === "custom_openai") {
    return Boolean((state.providerConfigs.custom_openai?.baseUrl || "").trim());
  }
  return Boolean((state.providerConfigs[pid]?.apiKey || "").trim());
}

function syncArchitectEngineBadge() {
  const active = ensureArchitectSessions();
  if (el.architectSessionTitle) {
    el.architectSessionTitle.textContent = active?.title || "新分类对话";
  }

  const pid = state.providerId;
  const preset = PROVIDER_PRESETS[pid];
  const cfg = getCurrentProviderConfig();
  const ready = isGenerativeEngineConfigured();
  if (el.architectEngineBadge) {
    el.architectEngineBadge.classList.toggle("is-ready", ready);
    el.architectEngineBadge.classList.toggle("is-unconfigured", !ready);
    const labelSpan = el.architectEngineBadge.querySelector("span:last-child");
    if (labelSpan) {
      labelSpan.textContent = ready
        ? `${preset?.name || pid} · ${cfg.model || preset?.defaultGenModel || ""}`
          : "连接模型";
    }
  }

  if (el.architectContextCard) {
    const uniqueTabs = getUniqueTabs();
    const uniqueCount = uniqueTabs.length;
    const classifiedCount = uniqueTabs.filter(
      (t) => t.decision && t.decision.status === "done"
    ).length;
    const catMap = getCategoryMap();
    const reviewCount = uniqueTabs.filter(
      (t) => resolveEffectiveCategoryKey(t.decision, catMap) === "__review__"
    ).length;
    const method = getMethodologyById(state.methodologyId);
    const naming = getNamingStyleById(state.namingStyleId);
      el.architectContextCard.textContent = uniqueCount
        ? `${uniqueCount} 个网页 · ${state.categories.length} 个目录`
        : `当前目录 · ${state.categories.length} 类`;
      el.architectContextCard.title = `已分 ${classifiedCount} · 待确认 ${reviewCount} · ${method.name} / ${naming.label}`;
  }
}

function renderArchitectSessions() {
  if (!el.architectSessionsList) return;
  const active = ensureArchitectSessions();
  const frag = document.createDocumentFragment();

  for (const session of state.architectSessions) {
    const item = document.createElement("div");
    item.className = `architect-session-item${session.id === active.id ? " is-active" : ""}`;
    item.setAttribute("role", "button");
    item.tabIndex = 0;

    const body = document.createElement("div");
    body.className = "architect-session-body";

    const name = document.createElement("div");
    name.className = "architect-session-name";
    name.textContent = session.title || "新分类对话";

    const meta = document.createElement("div");
    meta.className = "architect-session-meta";
    meta.textContent =
      session.messages.length === 0
        ? "新会话 · 暂无消息"
        : `${session.messages.length} 条消息 · ${fmtShortSessionTime(session.updatedAt)}`;

    body.append(name, meta);
    item.appendChild(body);

    if (state.architectSessions.length > 1) {
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "architect-session-del";
      delBtn.textContent = "×";
      delBtn.title = "删除此对话会话";
      delBtn.setAttribute("aria-label", `删除对话 ${session.title || "新分类对话"}`);
      delBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        deleteArchitectSession(session.id);
      });
      item.appendChild(delBtn);
    }

    const activate = () => switchArchitectSession(session.id);
    item.addEventListener("click", activate);
    item.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    });

    frag.appendChild(item);
  }

  el.architectSessionsList.replaceChildren(frag);
}

function createArchitectSession({ switchToChat = true, initialTitle = "新分类对话" } = {}) {
  if (state.architectBusy) {
    showToast("AI 正在生成回复，请先点击停止再新建会话", "warning");
    return;
  }
  ensureArchitectSessions();
  const session = {
    id: makeArchitectSessionId(),
    title: initialTitle,
    updatedAt: Date.now(),
    messages: []
  };
  state.architectSessions = [session, ...state.architectSessions].slice(0, 20);
  state.activeArchitectSessionId = session.id;
  state.architectChat = session.messages;
  if (el.architectStatusHint) el.architectStatusHint.textContent = "";
  saveArchitectState();
  if (switchToChat) {
    setWorkspaceMode("chat");
    requestAnimationFrame(() => el.architectInput?.focus({ preventScroll: true }));
  } else {
    renderArchitectSessions();
    renderArchitectControls();
    renderArchitectChat();
  }
}

function switchArchitectSession(sessionId) {
  if (state.architectBusy) {
    showToast("AI 正在生成回复，请先点击停止", "warning");
    return;
  }
  const target = state.architectSessions.find((s) => s.id === sessionId);
  if (!target) return;
  state.activeArchitectSessionId = target.id;
  state.architectChat = target.messages;
  if (el.architectStatusHint) el.architectStatusHint.textContent = "";
  saveArchitectState();
  renderArchitectSessions();
  renderArchitectControls();
  renderArchitectChat();
}

function deleteArchitectSession(sessionId) {
  if (state.architectBusy) {
    showToast("AI 正在生成回复，请稍候", "warning");
    return;
  }
  state.architectSessions = state.architectSessions.filter((s) => s.id !== sessionId);
  if (state.architectSessions.length === 0) {
    createArchitectSession({ switchToChat: false });
    return;
  }
  if (state.activeArchitectSessionId === sessionId) {
    state.activeArchitectSessionId = state.architectSessions[0].id;
    state.architectChat = state.architectSessions[0].messages;
  }
  saveArchitectState();
  renderArchitectSessions();
  renderArchitectControls();
  renderArchitectChat();
}

function openArchitectWorkspace({ focusInput = true } = {}) {
  closeIsland();
  setWorkspaceMode("chat");
  if (focusInput) {
    requestAnimationFrame(() => {
      el.architectInput?.focus({ preventScroll: true });
    });
  }
}

function stopArchitectGeneration() {
  state.architectAbortController?.abort();
}

/**
 * 渲染多轮对话流与目录变更预览卡片
 */
function renderArchitectChat() {
  ensureArchitectSessions();
  if ((!state.architectChat || state.architectChat.length === 0) && !state.architectBusy) {
    const emptyBox = document.createElement("div");
    emptyBox.className = "chat-empty";
    const symbol = document.createElement("div");
    symbol.className = "studio-symbol";
    symbol.setAttribute("aria-hidden","true");
    const heading = document.createElement("h2");
    heading.textContent = "想怎样整理你的网页？";
    const hint = document.createElement("p");
    hint.textContent = "说说你的使用习惯，或从现有目录开始。";
    const actions = document.createElement("div");
    actions.className = "studio-choices";
    for (const [title,detail,action] of [
      ["编辑目录","新建、合并与排序",()=>el.architectToCatsBtn.click()],
      ["选择分类法","套用预设或用 AI 生成",()=>showStudioOptions(true)],
      ["描述需求","从一段对话开始",()=>el.architectInput.focus()]
    ]) {
      const button = document.createElement("button");
      button.type = "button";
      const strong = document.createElement("strong");
      strong.textContent = title;
      const note = document.createElement("span");
      note.textContent = detail;
      button.append(strong,note);
      button.addEventListener("click",action);
      actions.append(button);
    }
    emptyBox.append(symbol,heading,hint,actions);
    el.architectChatLog.replaceChildren(emptyBox);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const turn of state.architectChat) {
    const bubble = document.createElement("div");
    bubble.className = `chat-bubble ${turn.role === "assistant" ? "assistant" : "user"}${turn.isError ? " is-error" : ""}`;

    const roleLine = document.createElement("div");
    roleLine.className = "chat-role-line";
    const roleName = document.createElement("span");
    roleName.textContent =
      turn.role === "assistant"
        ? turn.isError
          ? `执行出错${turn.model ? ` · ${turn.model}` : ""}`
          : `信息架构师${turn.model ? ` · ${turn.model}` : ""}`
        : "我";
    roleLine.appendChild(roleName);
    bubble.appendChild(roleLine);

    const textDiv = document.createElement("div");
    textDiv.className = "chat-reply-text";
    textDiv.textContent = turn.role === "assistant" ? turn.reply || "" : turn.content || "";
    bubble.appendChild(textDiv);

    if (turn.role === "assistant" && turn.isError) {
      const errActions = document.createElement("div");
      errActions.className = "chat-error-actions";
      if (turn.retryPrompt) {
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "btn btn-subtle btn-sm";
        retryBtn.textContent = "重新发送";
        retryBtn.disabled = state.architectBusy || state.isRunning;
        retryBtn.addEventListener("click", () => {
          sendArchitectMessage(turn.retryPrompt);
        });
        errActions.appendChild(retryBtn);
      }
      if (turn.isAuthError) {
        const fixKeyBtn = document.createElement("button");
        fixKeyBtn.type = "button";
        fixKeyBtn.className = "btn btn-primary-mono btn-sm";
        fixKeyBtn.textContent = "检查 Key / 模型";
        fixKeyBtn.addEventListener("click", () => {
          openIslandPanel("engine", { focusEl: el.apiKeyInput });
        });
        errActions.appendChild(fixKeyBtn);
      }
      if (errActions.childNodes.length > 0) {
        bubble.appendChild(errActions);
      }
    }

    if (turn.role === "assistant" && Array.isArray(turn.tips) && turn.tips.length > 0) {
      const tipsBox = document.createElement("div");
      tipsBox.className = "chat-tips-box";
      const tipsTitle = document.createElement("strong");
      tipsTitle.textContent = "分类规则调优建议：";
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
      totalTag.textContent = `建议目录草案（共 ${turn.proposedCategories.length} 个分类）`;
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
        b.textContent = "与当前目录一致";
        badges.appendChild(b);
      }

      const applyBtn = document.createElement("button");
      applyBtn.type = "button";
      applyBtn.className = "btn btn-success btn-sm";
      applyBtn.textContent = diff.hasChanges ? "应用此版目录" : "已应用";
      applyBtn.disabled = !diff.hasChanges || state.isRunning || state.architectBusy;
      applyBtn.addEventListener("click", () => {
        applyCategoriesDraft(
          turn.proposedCategories,
          `已应用信息架构师方案（${turn.proposedCategories.length} 个分类），可随时点「撤回」恢复上一版。`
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

  if (state.architectBusy) {
    const thinking = document.createElement("div");
    thinking.className = "chat-thinking-bubble";
    const dots = document.createElement("span");
    dots.className = "chat-thinking-dots";
    dots.setAttribute("aria-hidden", "true");
    dots.append(
      document.createElement("span"),
      document.createElement("span"),
      document.createElement("span")
    );
    const label = document.createElement("span");
    label.textContent = `正在由 ${PROVIDER_PRESETS[state.providerId]?.name || state.providerId} 规划目录方案...`;
    thinking.append(dots, label);
    frag.appendChild(thinking);
  }

  el.architectChatLog.replaceChildren(frag);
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
  const cleanKey = sanitizeApiKey(cfg.apiKey);
  if (pid !== "local_codex" && pid !== "chrome_builtin" && pid !== "custom_openai" && !cleanKey) {
    showToast(
      `请先在「2 引擎」填写 ${PROVIDER_PRESETS[pid].name} 的 API Key（或点击「复制提示词」免 Key 去网页版 Gemini 讨论）`,
      "warning",
      5800
    );
    openIslandPanel("engine", { focusEl: el.apiKeyInput });
    return;
  }
  const permPromise =
    pid === "custom_openai"
      ? requestCustomOriginPermissionIfNeeded(pid, cfg.baseUrl)
      : Promise.resolve(true);
  if (!(await permPromise)) {
    showToast("未授予自定义接口域名的网络权限，无法发起信息架构师对话。", "warning", 5000);
    return;
  }

  const activeSession = ensureArchitectSessions();
  const historySnapshot = [...activeSession.messages];
  const messages = buildArchitectMessages(
    historySnapshot,
    text,
    state.tabs,
    state.categories,
    { methodologyId: state.methodologyId, namingStyleId: state.namingStyleId }
  );

  if (activeSession.title === "新分类对话" && activeSession.messages.length === 0) {
    activeSession.title = deriveSessionTitle(text);
  }
  activeSession.updatedAt = Date.now();
  activeSession.messages.push({ role: "user", content: text });
  state.architectChat = activeSession.messages;

  const controller = new AbortController();
  state.architectAbortController = controller;
  state.architectBusy = true;
  el.architectInput.value = "";
  el.architectStatusHint.textContent = `正在与 ${PROVIDER_PRESETS[pid].name} (${cfg.model}) 规划目录方案...`;
  renderArchitectControls();
  renderArchitectChat();

  try {
    const { text: replyRaw, inputTokens } = await callGenerativeChat(messages, {
      ...cfg,
      apiKey: cleanKey,
      signal: controller.signal,
      expectJson: true
    });
    const parsed = parseArchitectResponse(replyRaw);
    state.totalInputTokens += inputTokens || 0;
    activeSession.updatedAt = Date.now();
    activeSession.messages.push({
      role: "assistant",
      model: cfg.model,
      reply: parsed.reply,
      tips: parsed.tips,
      proposedCategories: parsed.proposedCategories
    });
    await Promise.all([saveArchitectState(), saveSession()]);
    el.architectStatusHint.textContent = parsed.proposedCategories
      ? `已生成 ${parsed.proposedCategories.length} 个分类草案，可预览后一键应用或继续追问微调`
      : "已回复，可继续追问调整细节";
  } catch (err) {
    activeSession.updatedAt = Date.now();
    if (err.name === "AbortError") {
      activeSession.messages.push({
        role: "assistant",
        model: cfg.model,
        reply: "已手动停止本次生成。",
        tips: [],
        proposedCategories: null,
        isError: false
      });
      await saveArchitectState();
      el.architectStatusHint.textContent = "已手动停止生成";
    } else {
      const readableMsg = err.message || "未知请求错误";
      activeSession.messages.push({
        role: "assistant",
        model: cfg.model,
        reply: `${readableMsg}\n\n提示：如果是限流或 Key 配置异常，可点击下方按钮重试或检查服务商配置；也可点击「复制提示词（免 Key）」。`,
        tips: [],
        proposedCategories: null,
        isError: true,
        isAuthError: isAuthFatalError(err),
        retryPrompt: text
      });
      await saveArchitectState();
      el.architectStatusHint.textContent = `对话出错：${readableMsg}`;
      showToast(`信息架构师调用失败：${readableMsg}`, "error", 6000);
    }
  } finally {
    state.architectBusy = false;
    state.architectAbortController = null;
    renderStatsAndProgress();
    renderArchitectControls();
    renderArchitectChat();
  }
}

let previousTree = null;
let treeScroll = 0;
function resetDirectorySheet() {
  previousTree = null;
  delete el.categoriesEditorSection.dataset.editing;
  el.categoriesEditorSection.querySelectorAll(".studio-menu:popover-open").forEach(menu=>menu.hidePopover());
  document.querySelectorAll("#categoriesEditorSection details").forEach(d=>{d.open=false;});
}
function beginDirectorySheet() {
  if (!previousTree) {
    treeScroll = el.categoriesList.scrollTop;
    previousTree = structuredClone({tree:state.editorDraftCategories, merges:state.pendingCatMerges});
  }
  el.categoriesEditorSection.dataset.editing = state.catEditorMode;
  el.categoriesEditorSection.closest(".island-drawer-body")?.scrollTo(0,0);
}
function returnToTree(cancel = false) {
  if (cancel && previousTree) {
    state.editorDraftCategories = previousTree.tree;
    state.pendingCatMerges = previousTree.merges;
  }
  resetDirectorySheet();
  state.catEditorMode = "create";
  state.catEditorParentPath = [];
  state.catEditorSelectedPath = null;
  renderCategoriesEditor({syncInputs:true});
  el.categoriesList.scrollTop = treeScroll;
  el.catNewRootBtn.focus({preventScroll:true});
}
function showStudioOptions(show) {
  document.getElementById("studioOptions").classList.toggle("hidden", !show);
  document.getElementById("studioSettings").setAttribute("aria-expanded",String(show));
  if (show) {
    el.decisionGuideBox.classList.add("hidden");
    el.toggleDecisionGuideBtn.textContent = "分类原则";
  }
}
function bindStudio() {
  document.getElementById("catBack").addEventListener("click",()=>returnToTree(true));
  document.getElementById("studioSettings").addEventListener("click",e=>showStudioOptions(e.currentTarget.getAttribute("aria-expanded")!=="true"));
  const history = document.getElementById("studioHistory");
  const guideToggle = document.getElementById("studioGuide");
  guideToggle.addEventListener("click",()=>{
    const expanded = el.workflowGuideBar.classList.toggle("studio-visible");
    guideToggle.setAttribute("aria-expanded",String(expanded));
    guideToggle.textContent = expanded ? "收起流程提示" : "显示流程提示";
  });
  const narrow = matchMedia("(max-width: 820px)");
  function setHistory(open) {
    el.architectSection.classList.toggle("hide-history",!open);
    history.setAttribute("aria-expanded",String(open));
  }
  setHistory(!narrow.matches);
  narrow.addEventListener("change",()=>setHistory(!narrow.matches));
  history.addEventListener("click",()=>setHistory(history.getAttribute("aria-expanded")!=="true"));
  el.architectSection.addEventListener("click",e=>{
    if (narrow.matches && (!e.target.closest(".architect-sidebar,#studioHistory") ||
        e.target.closest(".architect-session-body,#newArchitectSessionBtn,#architectToCatsBtn,#architectNextStepBtn"))) setHistory(false);
  });
  document.addEventListener("click",e=>{
    const trigger=e.target.closest?.("#architectSection [popovertarget],#categoriesEditorSection [popovertarget]");
    const menu=trigger && document.getElementById(trigger.getAttribute("popovertarget"));
    if(menu?.classList.contains("studio-menu")){
      const rect=trigger.getBoundingClientRect();
      requestAnimationFrame(()=>{
        if (!menu.matches(":popover-open")) return;
        const w=menu.offsetWidth,h=menu.offsetHeight;
        menu.style.left=Math.max(8,Math.min(innerWidth-w-8,rect.right-w))+"px";
        menu.style.top=Math.max(8,rect.bottom+6+h<innerHeight ? rect.bottom+5 : rect.top-h-5)+"px";
      });
    }
    const active=e.target.closest?.(".studio-menu");
    if(active && e.target.closest("button") && active.matches(":popover-open")) active.hidePopover();
  },true);
  window.addEventListener("resize",()=>document.querySelectorAll(".studio-menu:popover-open").forEach(m=>m.hidePopover()));
}
function bindEvents() {
  bindStudio();
  document.getElementById("duplicateListBtn").onclick = () => {
    resetListFilters(state.activeFilter === "__duplicates__" ? "__all__" : "__duplicates__");
    renderSourcesUi();
    renderCategoryNav();
    renderTabsList();
  };
  document.getElementById("listCloseCopies").onclick = () => el.closeDuplicatesBtn.click();
  window.addEventListener("pagehide", flushPendingSaves);

  // 灵动岛导航标签与展开/收起控制
  el.islandTabViews?.addEventListener("click", () => toggleIslandPanel("views"));
  el.islandTabEngine.addEventListener("click", () => toggleIslandPanel("engine"));
  el.islandTabClassify.addEventListener("click", () => toggleIslandPanel("classify"));
  el.islandTabOutput.addEventListener("click", () => toggleIslandPanel("output"));
  el.islandTabBookmarks?.addEventListener("click", () => openBookmarksWorkspace());
  el.islandViewTriggerBtn?.addEventListener("click", () => openIslandPanel("views"));
  el.toolbarViewTriggerBtn?.addEventListener("click", () => openIslandPanel("views"));
  el.islandBrandBtn.addEventListener("click", () => {
    if (state.activeIslandPanel) closeIsland();
    else openIslandPanel(state.lastIslandPanel || "import");
  });
  el.islandCloseBtn.addEventListener("click", closeIsland);
  el.islandBackdrop.addEventListener("click", closeIsland);
  el.islandLiveOpenBtn?.addEventListener("click", () => openIslandPanel("classify"));

  window.addEventListener("resize", () => {
    applyIslandPosition({ x: state.islandPos.x, y: state.islandPos.y, clamp: true });
    if (state.activeIslandPanel) {
      moveIslandNavGlider(state.activeIslandPanel, { instant: true });
    }
  });

  const ISLAND_SHORTCUT_PANELS = ["import", "engine", "architect", "classify", "output", "views", "categories"];
  document.addEventListener("keydown", (e) => {
    const tag = e.target?.tagName;
    const isTyping = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target?.isContentEditable;

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      if (state.viewMode === "bookmarks" && bookmarksWorkspace?.hasOpenModal?.()) {
        return;
      }
      e.preventDefault();
      if (state.activeIslandPanel) closeIsland();
      else openIslandPanel(state.lastIslandPanel || "import");
      return;
    }
    if (e.key === "Escape") {
      if (document.querySelector(".studio-menu:popover-open") || e.isComposing) return;
      if (previousTree && state.activeIslandPanel === "categories") {
        e.preventDefault();returnToTree(true);return;
      }
      if (state.activeIslandPanel) {
        closeIsland();
      } else if (state.viewMode === "bookmarks" && bookmarksWorkspace?.handleEscape?.()) {
        return;
      } else if (document.activeElement === el.searchInput) {
        if (state.searchQuery) {
          state.searchQuery = "";
          el.searchInput.value = "";
          state.page = 1;
          renderTabsList();
        } else {
          el.searchInput.blur();
        }
      } else if (document.activeElement === el.architectInput) {
        el.architectInput.blur();
      }
      return;
    }
    if (!isTyping && e.key === "/") {
      e.preventDefault();
      closeIsland();
      if (state.viewMode === "bookmarks") {
        bookmarksWorkspace?.focusSearch?.();
        return;
      }
      if (state.viewMode !== "list") setWorkspaceMode("list");
      requestAnimationFrame(() => {
        el.searchInput.focus();
        el.searchInput.select();
      });
      return;
    }
    if (!isTyping && state.activeIslandPanel && /^[1-7]$/.test(e.key)) {
      const targetPanel = ISLAND_SHORTCUT_PANELS[Number(e.key) - 1];
      if (targetPanel === "architect") {
        openArchitectWorkspace();
      } else if (targetPanel) {
        openIslandPanel(targetPanel);
      }
    }
  });

  // 灵动岛快捷分段按钮（智能流转：扫描 → 配 AI → 分类 / 继续 → 暂停 → 复核 → 保存）
  el.islandQuickScanBtn.addEventListener("click", () => {
    el.scanBtn.click();
  });

  el.islandQuickClassifyBtn.addEventListener("click", () => {
    if (state.quickActionMode === "pause" || state.isRunning) {
      el.pauseClassifyBtn.click();
      return;
    }
    if (state.quickActionMode === "engine") {
      openIslandPanel("engine", { focusEl: getEngineFocusTarget() });
      return;
    }
    if (state.quickActionMode === "reverify") {
      runClassification({ scope: "all" });
      return;
    }
    if (state.quickActionMode === "review") {
      closeIsland();
      if (state.viewMode === "sorting") {
        ensureSortingStage()?.openDockInspector("__review__");
      } else {
        state.activeFilter = "__review__";
        state.page = 1;
        if (state.viewMode !== "list") setWorkspaceMode("list");
        renderCategoryNav();
        renderTabsList();
      }
      return;
    }
    if (state.quickActionMode === "output") {
      openIslandPanel("output");
      return;
    }
    if (state.tabs.length === 0) {
      openIslandPanel("import");
      showToast("第 1 步：请先扫描当前窗口或导入书签文件", "info");
      return;
    }
    el.startClassifyBtn.click();
  });

  el.islandLivePauseBtn.addEventListener("click", () => {
    el.pauseClassifyBtn.click();
  });

  // 界面三主题切换（浅色 / 黑岛 / 深色）与灵动岛归位
  for (const btn of [el.themeLightBtn, el.themeObsidianBtn, el.themeDarkBtn]) {
    btn?.addEventListener("click", async () => {
      const targetTheme = btn.dataset.themeValue;
      if (targetTheme) await saveTheme(targetTheme);
    });
  }
  el.islandResetPosBtn?.addEventListener("click", () => {
    resetIslandPosition();
  });

  // 工作台快捷入口：引擎徽标 & 侧栏编辑目录 & 面板步骤直达
  el.workspaceEngineBadge.addEventListener("click", () => {
    const focusTarget = isEngineConfigured() ? null : getEngineFocusTarget();
    openIslandPanel("engine", { focusEl: focusTarget });
  });
  el.sidebarManageCatsBtn.addEventListener("click", () => openIslandPanel("categories"));
  el.importNextStepBtn?.addEventListener("click", () =>
    openIslandPanel("engine", { focusEl: isEngineConfigured() ? null : getEngineFocusTarget() })
  );
  el.engineToArchitectBtn?.addEventListener("click", () => openArchitectWorkspace());
  el.engineToClassifyBtn?.addEventListener("click", () => openIslandPanel("classify"));
  el.architectToCatsBtn?.addEventListener("click", () => openIslandPanel("categories"));
  el.architectNextStepBtn?.addEventListener("click", () => openIslandPanel("classify"));
  el.classifyNextStepBtn?.addEventListener("click", () => openIslandPanel("output"));
  el.viewsToArchitectBtn?.addEventListener("click", () => openArchitectWorkspace());
  el.catsToArchitectBtn?.addEventListener("click", () => openArchitectWorkspace());

  // 空状态与筛选清空快捷按钮事件委托（严格符合 MV3 CSP，无内联事件）
  el.tabsList.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-empty-action], #emptyScanBtn, #emptyImportBtn, #emptyEngineBtn");
    if (!btn) return;
    const action =
      btn.dataset.emptyAction ||
      (btn.id === "emptyScanBtn" ? "scan" : btn.id === "emptyImportBtn" ? "import" : "engine");
    if (action === "scan") {
      el.scanBtn.click();
    } else if (action === "import") {
      openIslandPanel("import");
    } else if (action === "engine") {
      openIslandPanel("engine", { focusEl: getEngineFocusTarget() });
    } else if (action === "clear-filter") {
      state.searchQuery = "";
      state.activeSourceFilter = "__all__";
      state.activeFilter = "__all__";
      state.page = 1;
      el.searchInput.value = "";
      el.sourceFilterSelect.value = "__all__";
      renderCategoryNav();
      renderTabsList();
      syncSortingStage({ resetState: true });
    }
  });

  // 切换对话服务商（严格只更新对话模型配置，绝不改动分类引擎或决策模型 Key）
  el.providerSelect.addEventListener("change", async () => {
    state.providerId = el.providerSelect.value;
    const preset = PROVIDER_PRESETS[state.providerId];
    if (preset.defaultConcurrency) {
      state.concurrency = preset.defaultConcurrency;
      el.concurrencySelect.value = String(state.concurrency);
    }
    el.apiTestStatus.className = "hint-text";
    el.apiTestStatus.textContent = "";
    await saveSettings();
    renderProviderControls();
    renderStatsAndProgress();
    syncArchitectEngineBadge();
  });

  // 切换模型
  el.modelSelect.addEventListener("change", async () => {
    state.providerConfigs[state.providerId].model = el.modelSelect.value;
    await saveSettings();
    renderStatsAndProgress();
    syncArchitectEngineBadge();
  });

  // 粘贴 API Key 自动清洗、识别厂商并即时同步引擎就绪状态
  el.apiKeyInput.addEventListener("input", async () => {
    const rawVal = el.apiKeyInput.value;
    const cleanVal = sanitizeApiKey(rawVal);
    if (cleanVal !== rawVal) {
      el.apiKeyInput.value = cleanVal;
    }

    el.apiTestStatus.className = "hint-text";
    el.apiTestStatus.textContent = "";

    const detected = detectProviderFromApiKey(cleanVal);
    if (detected?.warning) {
      state.providerConfigs[state.providerId].apiKey = cleanVal;
      scheduleSaveSettings();
      renderStatsAndProgress();
      syncArchitectEngineBadge();
      el.apiTestStatus.className = "hint-text warn";
      el.apiTestStatus.textContent = detected.warning;
      return;
    }

    // 若用户输入的新前缀明确指向另一个厂商（且不是同为 sk- 的硅基流动/自定义），自动切换
    if (
      detected &&
      detected.providerId &&
      detected.providerId !== state.providerId &&
      !(
        detected.providerId === "deepseek" &&
        (state.providerId === "siliconflow" || state.providerId === "custom_openai")
      )
    ) {
      state.providerId = detected.providerId;
      state.providerConfigs[state.providerId].apiKey = cleanVal;
      if (detected.suggestedBaseUrl) {
        state.providerConfigs[state.providerId].baseUrl = detected.suggestedBaseUrl;
      }
      await saveSettings();
      renderProviderControls();
      renderStatsAndProgress();
      syncArchitectEngineBadge();
      showToast(detected.reason, "info", 4200);
      return;
    }

    state.providerConfigs[state.providerId].apiKey = cleanVal;
    scheduleSaveSettings();
    renderStatsAndProgress();
    syncArchitectEngineBadge();
  });
  el.apiKeyInput.addEventListener("change", flushPendingSaves);
  el.apiKeyInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      handleProbeAndTest();
    }
  });

  el.baseUrlInput.addEventListener("input", () => {
    state.providerConfigs[state.providerId].baseUrl = el.baseUrlInput.value.trim();
    el.apiTestStatus.className = "hint-text";
    el.apiTestStatus.textContent = "";
    scheduleSaveSettings();
    renderStatsAndProgress();
    syncArchitectEngineBadge();
  });
  el.baseUrlInput.addEventListener("change", flushPendingSaves);
  el.baseUrlInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      handleProbeAndTest();
    }
  });

  el.decisionProfile.addEventListener("change", () => {
    state.decisionProfile = el.decisionProfile.value;
    renderDecisionProfile();
    renderStatsAndProgress();
    saveSettings();
  });
  el.jevEndpoint.addEventListener("input", () => {
    if (state.jevDecision.endpoint !== el.jevEndpoint.value.trim()) {
      state.jevDecision.apiKey = el.geminiDecisionKeyInput.value = "";
      state.jevDecision.endpoint = el.jevEndpoint.value.trim();
      el.decisionKeyTestStatus.textContent = "";
      scheduleSaveSettings();
      renderStatsAndProgress();
    }
  });
  el.jevModel.addEventListener("input", () => {
    state.jevDecision.model = el.jevModel.value.trim();
    el.decisionKeyTestStatus.textContent = "";
    scheduleSaveSettings();
    renderStatsAndProgress();
  });
  el.geminiDecisionKeyInput.addEventListener("input", () => {
    const cleanVal = sanitizeApiKey(el.geminiDecisionKeyInput.value);
    if (cleanVal !== el.geminiDecisionKeyInput.value) {
      el.geminiDecisionKeyInput.value = cleanVal;
    }
    setDecisionKey(cleanVal);
    if (el.decisionKeyTestStatus) {
      el.decisionKeyTestStatus.className = "hint-text";
      el.decisionKeyTestStatus.textContent = "";
    }
    scheduleSaveSettings();
    renderStatsAndProgress();
  });
  el.geminiDecisionKeyInput.addEventListener("change", flushPendingSaves);
  el.geminiDecisionKeyInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      handleTestDecisionKey();
    }
  });
  el.toggleDecisionKeyBtn?.addEventListener("click", () => {
    const isPwd = el.geminiDecisionKeyInput.type === "password";
    el.geminiDecisionKeyInput.type = isPwd ? "text" : "password";
    el.toggleDecisionKeyBtn.textContent = isPwd ? "隐藏" : "显示";
  });
  el.testDecisionKeyBtn?.addEventListener("click", handleTestDecisionKey);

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

  el.thresholdSlider.addEventListener("input", () => {
    state.confidenceThreshold = Number(el.thresholdSlider.value);
    el.thresholdValue.textContent = state.confidenceThreshold.toFixed(2);
    applyThresholdToExistingDecisions();
    scheduleSaveSettings();
    scheduleSaveSession();
    renderStatsAndProgress();
    renderCategoryNav();
    renderTabsList();
    syncSortingStage();
  });
  el.thresholdSlider.addEventListener("change", flushPendingSaves);

  el.concurrencySelect.addEventListener("change", async () => {
    state.concurrency = Number(el.concurrencySelect.value);
    await saveSettings();
  });

  // 多浏览器 / 多 Profile 合并导入面板交互（通过灵动岛控制）
  el.toggleImportBtn.addEventListener("click", () => {
    toggleIslandPanel("import");
  });

  el.currentSourceLabelInput.addEventListener("input", () => {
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
      scheduleSaveSession();
      renderSourcesUi();
      renderTabsList();
    }
    scheduleSaveSettings();
  });
  el.currentSourceLabelInput.addEventListener("change", flushPendingSaves);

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
    syncSortingStage({ resetState: true });
  });

  // 大分类二级子目录拆分按钮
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
      const ok = await showConfirmDialog({
        title: "重新拆分二级子目录",
        message: `「${cat.label}」已有 ${cat.children.length} 个二级子目录，确定重新生成子目录并重跑本大类细分吗？`,
        confirmLabel: "重新拆分"
      });
      if (!ok) {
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
  document.getElementById("scanBookmarksBtn").onclick = () => {
    const workspace = ensureBookmarksWorkspace();
    if (workspace.isMounted()) workspace.scanBookmarks();
    else workspace.markExternalSyncPending();
    openBookmarksWorkspace();
  };
  el.scanBtn.addEventListener("click", async () => {
    if (typeof chrome === "undefined" || !chrome?.tabs?.query) {
      openIslandPanel("import");
      showToast("当前为本地预览环境，请作为 Chrome 扩展加载以扫描窗口，或直接拖入书签文件导入", "info", 4800);
      return;
    }
    el.scanBtn.disabled = true;
    try {
      const previous = new Map(state.tabs.filter(t => !t.isExternal).map(t => [t.chromeTabId, t]));
      const prevByUrl = new Map();
      for (const old of state.tabs) {
      if (old.decision && !old.decision.manualOverride && !old.decision.subManualOverride && old.decision.status === "done") {
          prevByUrl.set(old.cleanUrl, old.decision);
        }
      }
      const preservedExternal = state.tabs.filter((t) => t.isExternal);

      const scan = await scanAllChromeTabs({
        sourceLabel: state.currentSourceLabel || "Chrome-当前"
      });
      let reusedCount = 0;
      for (const t of scan.tabs) {
        const old = previous.get(t.chromeTabId);
        if (old?.cleanUrl === t.cleanUrl) t.manualTags = old.manualTags || [];
      if (old?.url === t.url && old?.decision) {
        t.decision = structuredClone(old.decision);
        reusedCount++;
      } else if (prevByUrl.has(t.cleanUrl)) {
          t.decision = structuredClone(prevByUrl.get(t.cleanUrl));
          reusedCount += 1;
        }
      }

      state.tabs = [...scan.tabs, ...preservedExternal];
      const mergedStats = recomputeDuplicatesAndSources(state.tabs);
      state.scannedAt = scan.scannedAt;
      state.windowCount = scan.windowCount;
      resetListFilters();

      await saveSession();
      renderStatsAndProgress();
      renderSourcesUi();
      renderCategoryNav();
      renderTabsList();
      if (state.viewMode === "bookmarks") setWorkspaceMode("sorting");
      syncSortingStage({ resetState: true });
      closeIsland();

      if (scan.totalScanned === 0 && scan.skippedInternalCount > 0) {
        showToast(
          `当前打开的 ${scan.skippedInternalCount} 个标签页均为浏览器内部页面，无可分类网页；请打开网页或从灵动岛导入书签文件。`,
          "warning",
          6000
        );
        return;
      }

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
    const uniqueTabs = getUniqueTabs();
    if (uniqueTabs.length === 0) {
      showToast("请先扫描当前 Chrome 标签页或导入书签文件", "warning");
      return;
    }

    const pid = state.providerId;
    const cfg = getCurrentProviderConfig();
    if (pid !== "local_codex" && pid !== "chrome_builtin" && pid !== "custom_openai" && !cfg.apiKey.trim()) {
      openIslandPanel("engine", { focusEl: el.apiKeyInput });
      showToast(`请先填写 ${PROVIDER_PRESETS[pid].name} 的 API Key`, "error");
      return;
    }

    const permPromise =
      pid === "custom_openai"
        ? requestCustomOriginPermissionIfNeeded(pid, cfg.baseUrl)
        : Promise.resolve(true);

    el.suggestCatsBtn.disabled = true;
    const prevText = el.suggestCatsBtn.textContent;
    el.suggestCatsBtn.textContent = `正在用 ${PROVIDER_PRESETS[pid].name} 规划目录...`;
    try {
      if (!(await permPromise)) {
        showToast("未授予自定义接口域名的网络权限，无法生成目录。", "warning", 5000);
        return;
      }
      const namingRule = getNamingStyleById(state.namingStyleId).promptRule;
      const suggested = await generateTaxonomyWithProvider(uniqueTabs, cfg, { namingRule });
      await applyCategoriesDraft(
        suggested,
        `已用 ${cfg.model} 为你的 ${uniqueTabs.length} 个网页定制 ${suggested.length} 个分类目录`
      );
      openIslandPanel("categories");
    } catch (err) {
      showToast(err.message, "error", 6000);
    } finally {
      el.suggestCatsBtn.textContent = prevText;
      el.suggestCatsBtn.disabled = false;
    }
  });

  // 网页版 Gemini / 右上角 Ask Gemini 剪贴板零风控协作
  el.toggleWebGeminiBtn.addEventListener("click", () => {
    const hidden = el.webGeminiSection.classList.toggle("hidden");
    el.toggleWebGeminiBtn.textContent = hidden
      ? "网页版 Gemini 免 Key 协作 ▾"
      : "网页版 Gemini 免 Key 协作 ▴";
  });

  el.copyWebGeminiPromptBtn.addEventListener("click", async () => {
    if (state.tabs.length === 0) {
      showToast("请先扫描标签页或导入书签文件", "warning");
      return;
    }
    const prompt = buildTaxonomyPrompt(getUniqueTabs(), {
      namingRule: getNamingStyleById(state.namingStyleId).promptRule
    });
    try {
      await copyTextToClipboard(prompt);
      showToast(
        "已复制提示词，可直接粘贴到网页版 Gemini 或 Chrome「问问 Gemini」，再把返回的 JSON 贴回下方导入。",
        "success",
        5500
      );
    } catch (err) {
      showToast(err.message || "复制失败，请手动复制", "error");
    }
  });

  el.importWebGeminiCatsBtn.addEventListener("click", async () => {
    try {
      const cats = parseManualTaxonomyJson(el.webGeminiReplyInput.value);
      await applyCategoriesDraft(
        cats,
        `已导入 ${cats.length} 个定制分类目录，可进入「4 分类」开始自动分拣。`
      );
      openIslandPanel("categories");
    } catch (err) {
      showToast(`导入失败：${err.message}`, "error", 5500);
    }
  });

  // 分类编辑器交互（书签级主从视图，支持关闭自动保存与撤回）
  el.toggleCatsEditorBtn.addEventListener("click", () => {
    toggleIslandPanel("categories");
  });

  el.catNewRootBtn?.addEventListener("click", () => {
    enterCatCreateMode([], { focusInput: true });
  });

  el.catNewChildQuickBtn?.addEventListener("click", () => {
    if (state.catEditorMode === "edit" && Array.isArray(state.catEditorSelectedPath)) {
      enterCatCreateMode(state.catEditorSelectedPath, { focusInput: true });
    } else {
      enterCatCreateMode([], { focusInput: true });
    }
  });

  el.newCategoryForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (state.isRunning) return;
    if (state.catEditorMode === "edit" && Array.isArray(state.catEditorSelectedPath)) {
      const cleanName = String(el.newCatLabelInput?.value || "").trim();
      if (!cleanName) {
        showToast("目录名称不能为空", "warning");
        el.newCatLabelInput?.focus();
        return;
      }
      syncDraftFromEditorInputs();
      const prevTabs = state.pendingCatMerges.length ? structuredClone(state.tabs) : null;
      applyPendingCategoryMergesToTabs(state.pendingCatMerges);
      state.pendingCatMerges = [];
      const nextCategories = readCategoriesFromEditor();
      await applyCategoriesDraft(nextCategories, `已保存「${cleanName}」的修改`, {
        preserveMissingChildren: false,
        enableUndo: true,
        undoTabsSnapshot: prevTabs
      });
      returnToTree();
      return;
    }

    const added = addCustomCategoryToDraft({
      label: el.newCatLabelInput?.value,
      color: state.newCatColor,
      description: el.newCatDescInput?.value,
      parentPath: state.catEditorParentPath
    });
    if (added) {
      returnToTree();
    } else {
      el.newCatLabelInput?.focus();
    }
  });

  el.newCatLabelInput?.addEventListener("input", () => {
    if (state.catEditorMode === "edit" && Array.isArray(state.catEditorSelectedPath)) {
      const draft = getCatEditorDraft();
      const info = getDraftNodeInfo(draft, state.catEditorSelectedPath);
      if (info) {
        info.node.label = el.newCatLabelInput.value;
        const selectedRow = [...(el.categoriesList?.querySelectorAll(".cat-tree-row") || [])].find(
          (r) => r.dataset.path === catPathKey(state.catEditorSelectedPath)
        );
        const nameEl = selectedRow?.querySelector(".cat-tree-name");
        if (nameEl) nameEl.textContent = el.newCatLabelInput.value.trim() || "未命名目录";
        if (el.catFormModeTitle) {
          el.catFormModeTitle.textContent = "编辑目录";
        }
        if (el.catFormPathHint) {
          el.catFormPathHint.textContent = `${formatCategoryPath(draft, state.catEditorSelectedPath) || info.node.key}（第 ${state.catEditorSelectedPath.length} 级）`;
        }
        syncCategoriesEditorMeta();
      }
    }
    renderNewCategoryPreview();
    syncCatFormNameWarning();
  });

  el.newCatDescInput?.addEventListener("input", () => {
    if (state.catEditorMode === "edit" && Array.isArray(state.catEditorSelectedPath)) {
      const draft = getCatEditorDraft();
      const info = getDraftNodeInfo(draft, state.catEditorSelectedPath);
      if (info) {
        info.node.description = el.newCatDescInput.value;
        syncCategoriesEditorMeta();
      }
    }
  });

  el.catParentSelect?.addEventListener("change", () => {
    const val = el.catParentSelect.value;
    const targetParentPath = val ? val.split("::").filter(Boolean) : [];
    if (state.catEditorMode === "edit" && Array.isArray(state.catEditorSelectedPath)) {
      const moved = moveCategoryNodeInDraft(state.catEditorSelectedPath, targetParentPath);
      if (!moved) {
        renderCatInspector({ syncInputs: false });
      }
    } else {
      state.catEditorParentPath = targetParentPath;
      renderCatInspector({ syncInputs: false });
    }
  });

  el.newCatLabelInput?.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      el.newCategoryForm?.requestSubmit();
    }
  });

  el.newCatDescInput?.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      el.newCategoryForm?.requestSubmit();
    }
  });

  el.catEditorSearchInput?.addEventListener("input", (e) => {
    if (e.isComposing) return;
    syncDraftFromEditorInputs();
    state.catEditorSearch = el.catEditorSearchInput.value;
    renderCategoriesEditor({ syncInputs: false });
  });
  el.catEditorSearchInput?.addEventListener("compositionend", () => {
    syncDraftFromEditorInputs();
    state.catEditorSearch = el.catEditorSearchInput.value;
    renderCategoriesEditor({ syncInputs: false });
  });

  el.toggleCatMergeBtn?.addEventListener("click", () => {
    state.catMergeOpen = !state.catMergeOpen;
    renderCatMergeBar();
  });

  el.catMergeSourceSelect?.addEventListener("change", () => {
    renderCatMergeBar();
  });

  el.confirmCatMergeBtn?.addEventListener("click", () => {
    performDraftCategoryMerge(el.catMergeSourceSelect?.value, el.catMergeTargetSelect?.value);
  });

  el.resetCategoriesBtn.addEventListener("click", async () => {
    state.pendingCatMerges = [];
    state.catEditorMode = "create";
    state.catEditorSelectedPath = null;
    state.catEditorParentPath = [];
    state.catEditorCollapsed = new Set();
    state.catMergeOpen = false;
    if (el.newCatLabelInput) el.newCatLabelInput.value = "";
    if (el.newCatDescInput) el.newCatDescInput.value = "";
    await applyCategoriesDraft(structuredClone(DEFAULT_CATEGORIES), "已恢复默认分类目录", {
      preserveMissingChildren: false
    });
  });

  el.saveCategoriesBtn.addEventListener("click", async () => {
    const nextCategories = readCategoriesFromEditor();
    const prevTabs = state.pendingCatMerges.length ? structuredClone(state.tabs) : null;
    applyPendingCategoryMergesToTabs(state.pendingCatMerges);
    state.pendingCatMerges = [];
    const totalCount = countCategoryTreeNodes(nextCategories);
    await applyCategoriesDraft(nextCategories, `已保存 ${totalCount} 个分类目录`, {
      preserveMissingChildren: false,
      undoTabsSnapshot: prevTabs
    });
    closeIsland({ discardDraft: true });
  });

  el.saveAndReverifyCatsBtn?.addEventListener("click", async () => {
    const nextCategories = readCategoriesFromEditor();
    applyPendingCategoryMergesToTabs(state.pendingCatMerges);
    state.pendingCatMerges = [];
    const totalCount = countCategoryTreeNodes(nextCategories);
    await applyCategoriesDraft(
      nextCategories,
      `已保存 ${totalCount} 个分类目录，正在按新目录重分...`,
      {
        preserveMissingChildren: false,
        enableUndo: false
      }
    );
    closeIsland({ discardDraft: true });
    await runClassification({ scope: "all" });
  });

  el.startClassifyBtn.addEventListener("click", () => runClassification({ scope: "auto" }));
  el.reverifyReviewBtn?.addEventListener("click", () => runClassification({ scope: "review" }));
  el.optPreserveManual?.addEventListener("change", () => renderStatsAndProgress());
  el.pauseClassifyBtn.addEventListener("click", () => state.abortController?.abort());

  el.reclassifyAllBtn.addEventListener("click", async () => {
    const ok = await showConfirmDialog({
      title: "清空分类结果并重跑",
      message: "确定清空所有已生成的分类结果并重新跑一遍吗？（不会影响你的任何标签页）",
      confirmLabel: "清空并重跑"
    });
    if (!ok) return;
    for (const t of state.tabs) t.decision = null;
    state.totalInputTokens = 0;
    state.lastClassifiedFingerprint = "";
    await saveSession();
    renderStatsAndProgress();
    renderCategoryNav();
    renderTabsList();
    syncSortingStage({ resetState: true });
    showToast("已清空分类结果，可重新开始分类。", "info");
  });

  el.clearCacheBtn.addEventListener("click", async () => {
    const ok = await showConfirmDialog({
      title: "清空工作台缓存",
      message: "确定清空工作台缓存（含已扫描与外部导入记录）？（不会删除你的 API Key、分类目录或浏览器标签页）",
      confirmLabel: "确认清空",
      danger: true
    });
    if (!ok) return;
    state.tabs = [];
    state.scannedAt = null;
    state.windowCount = 0;
    state.totalInputTokens = 0;
    state.lastClassifiedFingerprint = "";
    state.activeFilter = "__all__";
    state.activeSourceFilter = "__all__";
    clearTimeout(sessionSaveTimer);
    await sessions.clear(() => storageRemove([STORAGE_KEYS.SESSION, LEGACY_STORAGE_KEYS.SESSION]));
    renderStatsAndProgress();
    renderSourcesUi();
    renderCategoryNav();
    renderTabsList();
    syncSortingStage({ resetState: true });
    showToast("工作台缓存已清空", "info");
  });

  let searchRafId = 0;
  el.searchInput.addEventListener("input", () => {
    state.searchQuery = el.searchInput.value;
    state.page = 1;
    if (searchRafId) cancelAnimationFrame(searchRafId);
    searchRafId = requestAnimationFrame(() => {
      searchRafId = 0;
      renderTabsList();
    });
  });

  el.sortSelect.addEventListener("change", () => {
    state.sortBy = el.sortSelect.value;
    state.page = 1;
    renderTabsList();
  });

  el.modeSortBtn?.addEventListener("click", () => setWorkspaceMode("sorting"));
  el.modeListBtn?.addEventListener("click", () => setWorkspaceMode("list"));
  el.modeChatBtn?.addEventListener("click", () => openArchitectWorkspace());
  el.modeRoundsBtn?.addEventListener("click", () => {
    closeIsland();
    setWorkspaceMode("rounds");
  });
  el.modeBookmarksBtn?.addEventListener("click", () => openBookmarksWorkspace());
  el.openRoundsBtn?.addEventListener("click", () => {
    closeIsland();
    setWorkspaceMode("rounds");
  });

  el.optDedup?.addEventListener("change", () => renderStepFootersAndOutputPreview());
  el.optSkipTemp?.addEventListener("change", () => renderStepFootersAndOutputPreview());

  el.acceptAllSuggestionsBtn.addEventListener("click", async () => {
    if (state.isRunning) {
      showToast("分拣进行中，请先暂停再批量采纳建议", "warning");
      return;
    }
    const targets = getFilteredTabs();
    const catMap = getCategoryMap();
    let accepted = 0;
    for (const t of targets) {
      if (t.decision?.finalCategory === "__review__" && !t.ambiguousInput && !t.decision.manualOverride) {
        const best = t.decision.topCandidates?.find((c) => c.key !== "other" && catMap.has(c.key));
        if (best) {
          t.decision.finalCategory = best.key;
          t.decision.finalCategoryPath = [best.key];
          delete t.decision.finalSubcategory;
          delete t.retryNeeded;
          t.decision.needsReview = false;
          t.decision.manualOverride = true;
          accepted += 1;
        }
      }
    }
    if (accepted === 0) {
      showToast("当前筛选范围内没有可直接采纳的 AI 首选建议", "warning");
      return;
    }
    syncDuplicateDecisions();
    await saveSession();
    renderStatsAndProgress();
    renderCategoryNav();
    renderTabsList();
    syncSortingStage({ resetState: true });
    showToast(`已采纳 ${accepted} 个标签页的 AI 首选建议`, "success");
  });

  el.saveBookmarksBtn.addEventListener("click", async () => {
    el.saveBookmarksBtn.disabled = true;
    try {
      const res = await saveToChromeBookmarks(state.tabs, state.categories, {
        parentId: el.bookmarkParentSelect.value,
        rootFolderName: el.rootFolderNameInput.value,
        deduplicate: el.optDedup.checked,
        includeLowValue: !el.optSkipTemp?.checked,
        includeSourceTag: shouldIncludeSourcePrefix()
      });
      bookmarksWorkspace?.markExternalSyncPending?.();
      const subText = res.createdSubFolders > 0 ? `、${res.createdSubFolders} 个二级子目录` : "";
      showToast(
        `已创建书签文件夹「${res.rootFolderTitle}」：共 ${res.createdFolders} 个一级目录${subText}、${res.createdBookmarks} 条书签。`,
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
      if (res.createdGroupsCount === 0) {
        showToast("当前没有可加入 Chrome 标签组的可分组活动标签页", "warning");
        return;
      }
      const extNote = res.skippedExternal > 0 ? `（已自动跳过 ${res.skippedExternal} 条外部导入记录）` : "";
      showToast(
        `分组完成：已将 ${res.groupedTabsCount} 个标签页归入 ${res.createdGroupsCount} 个彩色标签组${extNote}。`,
        "success",
        5500
      );
    } catch (err) {
      showToast(`创建标签页分组失败：${err.message}`, "error");
    } finally {
      el.applyTabGroupsBtn.disabled = false;
    }
  });

  el.exportHtmlBtn.addEventListener("click", async () => {
    const tree = structuredClone(state.categories);
    const tabs = await exportSnapshot(el.exportHtmlBtn);
    if (!tabs) return;
    const html = buildNetscapeBookmarkHtml(tabs, tree, {
      deduplicate: el.optDedup.checked,
      includeLowValue: !el.optSkipTemp?.checked,
      rootFolderName: el.rootFolderNameInput.value,
      includeSourceTag: shouldIncludeSourcePrefix()
    });
    const count = (html.match(/<DT><A HREF=/gi) || []).length;
    const rows = tabs.filter(t => !el.optSkipTemp?.checked || !t.decision?.likelyTemporary);
    const expected = el.optDedup.checked ? new Set(rows.map(t=>t.cleanUrl || t.url)).size : rows.length;
    if (count !== expected) return showToast("书签数量不一致，已阻止不完整的导出。", "error");
    if (count < tabs.length && !window.confirm("当前筛选将导出 " + count + " / " + tabs.length + " 条。继续吗？")) return;
    downloadTextFile(
      `webss_bookmarks_${new Date().toISOString().slice(0, 10)}.html`,
      html,
      "text/html;charset=utf-8"
    );
    showToast(`已生成 ${count} 条 HTML 书签。完整分类记录请保留 JSON。`, "success");
  });

  el.exportMdBtn.addEventListener("click", () => {
    const md = buildMarkdownReport(state.tabs, state.categories, {
      deduplicate: el.optDedup.checked,
      includeLowValue: !el.optSkipTemp?.checked,
      includeSourceTag: shouldIncludeSourcePrefix()
    });
    downloadTextFile(
      `webss_report_${new Date().toISOString().slice(0, 10)}.md`,
      md,
      "text/markdown;charset=utf-8"
    );
    showToast("已导出 Markdown 梳理报告", "success");
  });

  async function exportSnapshot(button) {
    if (button.dataset.busy) return null;
    button.dataset.busy = "true";
    button.disabled = true;
    try { return await portableTabs(state.tabs); }
    catch { showToast("生成离线副本失败，未导出。", "error"); return null; }
    finally { delete button.dataset.busy; button.disabled = !state.tabs.length; }
  }

  el.exportJsonBtn.addEventListener("click", async () => {
    const sourceStats = getSourceStats(state.tabs);
    const safeSourceSlug = (state.currentSourceLabel || "chrome")
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "_")
      .slice(0, 24);
    const extVersion =
      (typeof chrome !== "undefined" && chrome?.runtime?.getManifest?.().version) || "2.11.0";
    const payload = {
      version: extVersion,
      exportedAt: new Date().toISOString(),
      sourceLabel: state.currentSourceLabel || "Chrome-当前",
      sources: sourceStats.map((s) => s.label),
      modelStamp: classificationStamp(),
      provider: state.providerId,
      classifyEngine: state.classifyEngine,
      categories: structuredClone(state.categories),
      tabs: await exportSnapshot(el.exportJsonBtn)
    };
    if (!payload.tabs) return;
    const data = JSON.stringify(payload, null, 2);
    if (JSON.parse(data).tabs.length !== payload.tabs.length) return showToast("备份条数异常", "error");
    downloadTextFile(
      `webss_${safeSourceSlug}_${new Date().toISOString().slice(0, 10)}.json`,
      data,
      "application/json;charset=utf-8"
    );
    showToast("已导出完整 JSON 备份（可直接导入另一浏览器合并整理）", "success");
  });

  // v2.7：全屏多轮 AI 信息架构师工作台（独立多会话 · 可随时配置模型）
  el.toggleArchitectBtn.addEventListener("click", () => {
    openArchitectWorkspace();
  });

  el.newArchitectSessionBtn?.addEventListener("click", () => {
    createArchitectSession({ switchToChat: true });
  });

  el.architectEngineBadge?.addEventListener("click", () => {
    openIslandPanel("engine", { focusEl: isGenerativeEngineConfigured() ? null : el.apiKeyInput });
  });

  el.stopArchitectBtn?.addEventListener("click", () => {
    stopArchitectGeneration();
  });

  el.toggleDecisionGuideBtn.addEventListener("click", () => {
    const hidden = el.decisionGuideBox.classList.toggle("hidden");
    if (!hidden) showStudioOptions(false);
    el.toggleDecisionGuideBtn.textContent = hidden ? "分类原则" : "收起分类原则";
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
      `已套用「${method.name}」预设目录（${method.categories.length} 个分类），可继续与信息架构师多轮微调。`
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
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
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
    try {
      await copyTextToClipboard(prompt);
      showToast(
        "已复制含完整上下文与分类原则的提示词，可粘贴到网页版 Gemini 讨论，再将结果 JSON 贴入「2 引擎 → 高级选项」导入。",
        "success",
        6000
      );
    } catch (err) {
      showToast(err.message || "复制失败，请手动复制", "error");
    }
  });

  el.undoArchitectApplyBtn.addEventListener("click", async () => {
    if (!state.previousCategoriesBackup) return;
    const backup = state.previousCategoriesBackup;
    state.previousCategoriesBackup = null;
    state.categories = normalizeCategories(backup);
    state.editorDraftCategories = structuredClone(state.categories);
    validateActiveFilter();
    await saveSettings();
    renderCategoriesEditor();
    renderStatsAndProgress();
    renderCategoryNav();
    renderTabsList();
    renderArchitectControls();
    renderArchitectChat();
    syncArchitectEngineBadge();
    syncSortingStage({ resetState: true });
    showToast("已撤回并恢复上一版分类目录", "info");
  });

  el.clearArchitectChatBtn.addEventListener("click", async () => {
    const active = getActiveArchitectSession();
    if (!active || active.messages.length === 0 || state.architectBusy) return;
    const ok = await showConfirmDialog({
      title: "清空当前对话",
      message: "确定清空当前会话的对话历史吗？（不会影响其他对话会话、分类目录或标签页）",
      confirmLabel: "确认清空"
    });
    if (!ok) return;
    active.messages = [];
    active.updatedAt = Date.now();
    state.architectChat = active.messages;
    el.architectStatusHint.textContent = "";
    await saveArchitectState();
    renderArchitectSessions();
    renderArchitectControls();
    renderArchitectChat();
    showToast("已清空当前会话记录", "info");
  });

  el.closeDuplicatesBtn.addEventListener("click", async () => {
    const dupCount = state.tabs.filter(
      (t) => !t.isExternal && t.chromeTabId != null && t.isDuplicate && !t.pinned
    ).length;
    if (dupCount === 0) return;
    const ok = await showConfirmDialog({
      title: "关闭重复标签页",
      message: `确认仅关闭当前浏览器中 ${dupCount} 个规范化网址相同的副本标签页吗？此操作包含筛选范围外的副本。每个网址都会保留至少 1 个存活主标签页，且不会关闭任何固定（Pinned）标签页或影响外部导入记录。`,
      confirmLabel: "安全关闭重复项",
      danger: true
    });
    if (!ok) {
      return;
    }
    try {
      const { closedCount, closedTabIds } = await closeDuplicateTabs(state.tabs);
      const closedSet = new Set(closedTabIds);
      state.tabs = state.tabs.filter(
        (t) => !(!t.isExternal && t.chromeTabId != null && closedSet.has(t.chromeTabId))
      );
      recomputeDuplicatesAndSources(state.tabs);
      await saveSession();
      renderStatsAndProgress();
      renderSourcesUi();
      renderCategoryNav();
      renderTabsList();
      syncSortingStage({ resetState: true });
      if (closedCount === 0) {
        showToast("没有需要关闭的重复标签页（可能已被手动关闭、已固定或仅剩最后一个有效副本）", "warning", 5200);
      } else {
        showToast(`已安全关闭 ${closedCount} 个重复标签页，所有主页面均完好保留。`, "success");
      }
    } catch (err) {
      showToast(`关闭重复标签页失败：${err.message}`, "error");
    }
  });
}

async function init() {
  await loadState();
  bindEvents();
  initIslandDragging();
  renderDecisionGuideBox();
  renderArchitectControls();
  renderArchitectChat();
  renderStatsAndProgress();
  renderSourcesUi();
  renderCategoryNav();
  renderTabsList();
  setWorkspaceMode(state.viewMode);
}

init();
