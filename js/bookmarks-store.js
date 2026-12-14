import { iconAttribute } from "./portable.js";
function branchLabels(cat, d) {
  const labels = [];
  let node = cat;
  for (const key of d?.finalCategoryPath || [d?.finalCategory,d?.finalSubcategory].filter(Boolean)) {
    if (node?.key !== key) node = node?.children?.find(c => c.key === key);
    if (!node) break;
    labels.push(node.label);
  }
  return labels;
}
// webss 书签与标签化管理 · 纯数据与存储引擎
// 职责：
// - 只读解析并增量同步 Chrome 原有书签树（绝不自动打开或后台嗅探）
// - 多标签分组、彩色药丸计算、自动贴标规则、个人备注与置顶管理
// - 重复网址合并保留全部标签与备注、30 天软删除回收站
// - 与 webss 已分类标签页互通、完整备份导入/导出与安全回写 Chrome 书签

import { sanitizeFavIconUrl, extractUrlParts, isSystemOrInternalUrl, normalizeUrl } from "./scanner.js";
import { parseNetscapeBookmarkHtml, readBookmarkRows } from "./importer.js";

export const BOOKMARKS_STORAGE_KEY = "webss_bookmarks_v1";
export const HARD_MAX_BATCH_OPEN = 20;
export const BATCH_SIZE_OPTIONS = [5, 8, 10];
export const TRASH_RETENTION_DAYS = 30;
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export const PRESET_TAG_COLORS = [
  "#007AFF",
  "#AF52DE",
  "#34C759",
  "#FF9500",
  "#FF3B30",
  "#5AC8FA",
  "#FF2D55",
  "#8E8E93"
];

export const PRESET_TAG_COLOR_OPTIONS = [
  { name: "苹果蓝", hex: "#007AFF" },
  { name: "罗兰紫", hex: "#AF52DE" },
  { name: "翠绿", hex: "#34C759" },
  { name: "活力橙", hex: "#FF9500" },
  { name: "珊瑚红", hex: "#FF3B30" },
  { name: "天青", hex: "#5AC8FA" },
  { name: "洋红", hex: "#FF2D55" },
  { name: "石墨灰", hex: "#8E8E93" }
];

export const CHROME_ROOT_FOLDER_NAMES = new Set([
  "",
  "书签栏",
  "其他书签",
  "移动设备书签",
  "Bookmarks Bar",
  "Bookmarks bar",
  "Other Bookmarks",
  "Other bookmarks",
  "Mobile Bookmarks",
  "Mobile bookmarks",
  "Favorites",
  "Favorites Bar"
]);

const WEBSS_COLOR_TO_HEX = {
  blue: "#007AFF",
  purple: "#AF52DE",
  green: "#34C759",
  orange: "#FF9500",
  red: "#FF3B30",
  cyan: "#5AC8FA",
  pink: "#FF2D55",
  yellow: "#FF9500",
  grey: "#8E8E93"
};

const CHROME_GROUP_PALETTE = [
  { name: "blue", r: 0, g: 122, b: 255 },
  { name: "purple", r: 175, g: 82, b: 222 },
  { name: "green", r: 52, g: 199, b: 89 },
  { name: "orange", r: 255, g: 149, b: 0 },
  { name: "red", r: 255, g: 59, b: 48 },
  { name: "cyan", r: 90, g: 200, b: 250 },
  { name: "pink", r: 255, g: 45, b: 85 },
  { name: "yellow", r: 255, g: 204, b: 0 },
  { name: "grey", r: 142, g: 142, b: 147 }
];

let uidSeq = 0;
function nextUid(prefix) {
  uidSeq += 1;
  return `${prefix}_${Date.now().toString(36)}_${uidSeq}`;
}

export function isSafeHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || isSystemOrInternalUrl(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function normalizeUserUrlInput(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    return isSafeHttpUrl(s) ? s : "";
  }
  const candidate = `https://${s}`;
  return isSafeHttpUrl(candidate) ? candidate : "";
}

export function sanitizeHexColor(hex, fallback = "#007AFF") {
  const raw = String(hex || "").trim();
  if (/^#[0-9a-f]{6}$/i.test(raw)) return raw.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(raw)) {
    return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`.toUpperCase();
  }
  return fallback;
}

export function hexToRgb(hex) {
  const clean = sanitizeHexColor(hex).slice(1);
  const num = parseInt(clean, 16);
  if (Number.isNaN(num)) return { r: 0, g: 122, b: 255 };
  return {
    r: (num >> 16) & 255,
    g: (num >> 8) & 255,
    b: num & 255
  };
}

function relativeLuminance(r, g, b) {
  const toLinear = (c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

export function contrastRatio(rgb1, rgb2) {
  const l1 = relativeLuminance(rgb1.r, rgb1.g, rgb1.b);
  const l2 = relativeLuminance(rgb2.r, rgb2.g, rgb2.b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function blendRgbOver(fg, alpha, bg) {
  return {
    r: Math.round(fg.r * alpha + bg.r * (1 - alpha)),
    g: Math.round(fg.g * alpha + bg.g * (1 - alpha)),
    b: Math.round(fg.b * alpha + bg.b * (1 - alpha))
  };
}

export function computeTagPillColors(hex, { selected = false, isDark = false } = {}) {
  const cleanHex = sanitizeHexColor(hex);
  const rgb = hexToRgb(cleanHex);
  const { r, g, b } = rgb;

  if (selected) {
    const white = { r: 255, g: 255, b: 255 };
    const ink = { r: 29, g: 29, b: 31 };
    if (contrastRatio(white, rgb) >= 4.5) {
      return {
        background: cleanHex,
        color: "#FFFFFF",
        borderColor: cleanHex,
        fontWeight: "600"
      };
    }
    if (contrastRatio(ink, rgb) >= 4.5) {
      return {
        background: cleanHex,
        color: "#1D1D1F",
        borderColor: cleanHex,
        fontWeight: "600"
      };
    }
    let bgRgb = rgb;
    for (let scale = 0.95; scale >= 0.35; scale -= 0.02) {
      const cand = {
        r: Math.round(r * scale),
        g: Math.round(g * scale),
        b: Math.round(b * scale)
      };
      bgRgb = cand;
      if (contrastRatio(white, cand) >= 4.6) break;
    }
    const bgStr = `rgb(${bgRgb.r}, ${bgRgb.g}, ${bgRgb.b})`;
    return {
      background: bgStr,
      color: "#FFFFFF",
      borderColor: bgStr,
      fontWeight: "600"
    };
  }

  if (isDark) {
    const effHover = blendRgbOver(rgb, 0.22, { r: 50, g: 50, b: 56 });
    const effCard = blendRgbOver(rgb, 0.22, { r: 44, g: 44, b: 48 });
    let textRgb = { r: 245, g: 245, b: 247 };
    for (let mix = 0.45; mix <= 0.941; mix += 0.03) {
      const cand = {
        r: Math.min(255, Math.round(r + (255 - r) * mix)),
        g: Math.min(255, Math.round(g + (255 - g) * mix)),
        b: Math.min(255, Math.round(b + (255 - b) * mix))
      };
      textRgb = cand;
      if (Math.min(contrastRatio(cand, effHover), contrastRatio(cand, effCard)) >= 4.8) break;
    }
    return {
      background: `rgba(${r}, ${g}, ${b}, 0.22)`,
      color: `rgb(${textRgb.r}, ${textRgb.g}, ${textRgb.b})`,
      borderColor: `rgba(${r}, ${g}, ${b}, 0.34)`,
      fontWeight: "500"
    };
  }

  const effLightCard = blendRgbOver(rgb, 0.12, { r: 238, g: 238, b: 242 });
  const effWhite = blendRgbOver(rgb, 0.12, { r: 255, g: 255, b: 255 });
  let textRgb = { r: 29, g: 29, b: 31 };
  for (let scale = 0.62; scale >= 0.079; scale -= 0.02) {
    const cand = {
      r: Math.round(r * scale),
      g: Math.round(g * scale),
      b: Math.round(b * scale)
    };
    textRgb = cand;
    if (Math.min(contrastRatio(cand, effLightCard), contrastRatio(cand, effWhite)) >= 4.8) break;
  }
  return {
    background: `rgba(${r}, ${g}, ${b}, 0.12)`,
    color: `rgb(${textRgb.r}, ${textRgb.g}, ${textRgb.b})`,
    borderColor: `rgba(${r}, ${g}, ${b}, 0.22)`,
    fontWeight: "500"
  };
}

export function mapHexToChromeTabGroupColor(hex) {
  const { r, g, b } = hexToRgb(hex);
  let best = "blue";
  let bestDist = Infinity;
  for (const item of CHROME_GROUP_PALETTE) {
    const dist = (r - item.r) ** 2 + (g - item.g) ** 2 + (b - item.b) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      best = item.name;
    }
  }
  return best;
}

function extractCleanDomain(url) {
  const parts = extractUrlParts(url);
  return (parts.domain || "").replace(/^www\./, "") || url;
}

export function createEmptyBookmarksState() {
  return {
    version: 1,
    hasSyncedChrome: false,
    folderPromptDismissed: false,
    defaultBatchSize: 5,
    batchOffsets: {},
    tagGroups: [
      { id: "g_work", name: "工作与项目", collapsed: false },
      { id: "g_learn", name: "学习与资料", collapsed: false },
      { id: "g_life", name: "生活与灵感", collapsed: false }
    ],
    tags: [],
    autoRules: [],
    bookmarks: []
  };
}

export function normalizeBookmarksState(raw, now = Date.now()) {
  const base = createEmptyBookmarksState();
  if (!raw || typeof raw !== "object") return base;

  const rawGroups = Array.isArray(raw.tagGroups) ? raw.tagGroups : [];
  const cleanGroups = [];
  const seenGroupIds = new Set();
  for (const g of rawGroups) {
    const id = String(g?.id || "").trim();
    const name = String(g?.name || "").trim();
    if (!id || !name || seenGroupIds.has(id)) continue;
    seenGroupIds.add(id);
    cleanGroups.push({
      id,
      name: name.slice(0, 32),
      collapsed: Boolean(g.collapsed)
    });
  }
  const tagGroups = cleanGroups.length > 0 ? cleanGroups : base.tagGroups;
  const fallbackGroupId = tagGroups[0].id;
  const validGroupIds = new Set(tagGroups.map((g) => g.id));

  const rawTags = Array.isArray(raw.tags) ? raw.tags : [];
  const tags = [];
  const validTagIds = new Set();
  for (let i = 0; i < rawTags.length; i += 1) {
    const t = rawTags[i];
    const id = String(t?.id || "").trim();
    const name = String(t?.name || "").trim();
    if (!id || !name || validTagIds.has(id)) continue;
    validTagIds.add(id);
    tags.push({
      id,
      name: name.slice(0, 24),
      color: sanitizeHexColor(t.color, PRESET_TAG_COLORS[i % PRESET_TAG_COLORS.length]),
      groupId: validGroupIds.has(t.groupId) ? t.groupId : fallbackGroupId,
      pinned: Boolean(t.pinned),
      desc: String(t.desc || "").trim()
    });
  }

  const rawRules = Array.isArray(raw.autoRules) ? raw.autoRules : [];
  const autoRules = [];
  const seenRuleIds = new Set();
  for (const r of rawRules) {
    const id = String(r?.id || "").trim() || nextUid("rule");
    const match = String(r?.match ?? r?.keyword ?? "").trim().slice(0, 80);
    const tagId = String(r?.tagId || "").trim();
    if (!match || !validTagIds.has(tagId) || seenRuleIds.has(id)) continue;
    seenRuleIds.add(id);
    autoRules.push({ id, match, tagId });
  }

  const rawBookmarks = Array.isArray(raw.bookmarks) ? raw.bookmarks : [];
  const bookmarks = [];
  const seenBmIds = new Set();
  for (const b of rawBookmarks) {
    const url = normalizeUserUrlInput(b?.url);
    if (!url) continue;
    const deletedAt =
      Number.isFinite(b?.deletedAt) && b.deletedAt > 0 ? Number(b.deletedAt) : null;
    if (deletedAt !== null && now - deletedAt > TRASH_RETENTION_MS) {
      continue;
    }
    const id = String(b?.id || "").trim() || nextUid("bm");
    if (seenBmIds.has(id)) continue;
    seenBmIds.add(id);

    const domain = extractCleanDomain(url);
    const title = String(b?.title || "").trim() || domain || url;
    const tagSet = [];
    if (Array.isArray(b?.tags)) {
      for (const tid of b.tags) {
        if (validTagIds.has(tid) && !tagSet.includes(tid)) {
          tagSet.push(tid);
        }
      }
    }

    bookmarks.push({
      id,
      chromeBookmarkId: b?.chromeBookmarkId ? String(b.chromeBookmarkId) : null,
      localOverrides: Array.isArray(b.localOverrides) ? b.localOverrides : [],
      title,
      favIconUrl: sanitizeFavIconUrl(b.favIconUrl),
      url,
      normalizedUrl: normalizeUrl(url),
      domain,
      note: String(b?.note || "").trim(),
      folderPath: String(b?.folderPath || "").trim(),
      tags: tagSet,
      pinned: Boolean(b?.pinned),
      deletedAt,
      addedAt: Number.isFinite(b?.addedAt) && b.addedAt > 0 ? Number(b.addedAt) : now
    });
  }

  const batchSize = BATCH_SIZE_OPTIONS.includes(Number(raw.defaultBatchSize))
    ? Number(raw.defaultBatchSize)
    : 5;

  const cleanOffsets = {};
  if (raw.batchOffsets && typeof raw.batchOffsets === "object") {
    for (const [k, v] of Object.entries(raw.batchOffsets)) {
      const n = Math.max(0, Math.floor(Number(v) || 0));
      if (k && n > 0) cleanOffsets[k] = n;
    }
  }

  return {
    version: 1,
    hasSyncedChrome: Boolean(raw.hasSyncedChrome),
    folderPromptDismissed: Boolean(raw.folderPromptDismissed),
    defaultBatchSize: batchSize,
    batchOffsets: cleanOffsets,
    tagGroups,
    tags,
    autoRules,
    bookmarks
  };
}

export function createDemoBookmarksData(now = Date.now()) {
  const tags = [
    { id: "t_ai", name: "AI 实验室", color: "#AF52DE", groupId: "g_work", pinned: true, desc: "大模型、Agent 与提示词工作流" },
    { id: "t_oss", name: "开源项目", color: "#34C759", groupId: "g_work", pinned: true, desc: "GitHub 宝藏仓库与开源组件" },
    { id: "t_work", name: "工作日常", color: "#007AFF", groupId: "g_work", pinned: true, desc: "每周常用工作入口与文档" },
    { id: "t_design", name: "设计系统", color: "#FF9500", groupId: "g_learn", pinned: false, desc: "UI 排印、色彩规范与案例" },
    { id: "t_read", name: "深度长文", color: "#5AC8FA", groupId: "g_learn", pinned: false, desc: "系统架构与行业研究专栏" },
    { id: "t_tools", name: "效率工具", color: "#FF3B30", groupId: "g_life", pinned: true, desc: "浏览器、命令行与在线实用工具" },
    { id: "t_life", name: "生活灵感", color: "#FF2D55", groupId: "g_life", pinned: false, desc: "摄影、旅行与生活清单" }
  ];

  const autoRules = [
    { id: "r_gh", match: "github.com", tagId: "t_oss" },
    { id: "r_fig", match: "figma.com", tagId: "t_design" },
    { id: "r_hf", match: "huggingface.co", tagId: "t_ai" }
  ];

  const seed = [
    {
      title: "Model Context Protocol (MCP) 官方架构规范",
      note: "接 Agent 工具链时必看",
      url: "https://modelcontextprotocol.io/introduction",
      folderPath: "AI 与开发",
      tags: ["t_ai", "t_read"],
      pinned: true
    },
    {
      title: "Apple Human Interface Guidelines — macOS Typography",
      note: "字体字距与色彩规范参考",
      url: "https://developer.apple.com/design/human-interface-guidelines/typography",
      folderPath: "设计灵感",
      tags: ["t_design", "t_read"],
      pinned: true
    },
    {
      title: "LangGraph — Stateful Multi-Agent Workflows",
      note: "多智能体状态机编排实战",
      url: "https://github.com/langchain-ai/langgraph",
      folderPath: "AI 与开发",
      tags: ["t_ai", "t_oss"],
      pinned: false
    },
    {
      title: "Ray.so — Crisp Code & UI Snippets",
      note: "做截图演示很好用",
      url: "https://ray.so",
      folderPath: "常用工具",
      tags: ["t_tools", "t_design"],
      pinned: false
    },
    {
      title: "每周报销与差旅审批工作台",
      note: "周五提交发票报销",
      url: "https://work.feishu.cn/expense-portal",
      folderPath: "常用工具",
      tags: ["t_work"],
      pinned: true
    },
    {
      title: "Chrome Extension Manifest V3 Tabs & TabGroups API",
      note: "扩展标签页管理官方文档",
      url: "https://developer.chrome.com/docs/extensions/reference/api/tabGroups",
      folderPath: "AI 与开发",
      tags: ["t_work", "t_read"],
      pinned: false
    },
    {
      title: "Figma Variables — Light & Dark Semantic Tokens",
      note: "双模式变量命名示范",
      url: "https://www.figma.com/best-practices/variables-in-figma",
      folderPath: "设计灵感",
      tags: ["t_design"],
      pinned: false
    },
    {
      title: "Hugging Face Daily Papers — 每日高赞大模型论文",
      note: "睡前浏览今日重点论文",
      url: "https://huggingface.co/papers",
      folderPath: "AI 与开发",
      tags: ["t_ai"],
      pinned: false
    },
    {
      title: "Squoosh — 本地极速图片无损压缩工具",
      note: "传图前压一下体积",
      url: "https://squoosh.app",
      folderPath: "常用工具",
      tags: ["t_tools"],
      pinned: false
    },
    {
      title: "Excalidraw — 手绘白板与架构草图工具",
      note: "画流程图首选",
      url: "https://excalidraw.com",
      folderPath: "常用工具",
      tags: ["t_tools", "t_work"],
      pinned: false
    },
    {
      title: "川西秋色环线自驾攻略与海拔住宿清单",
      note: "十月休假备选路线",
      url: "https://travel.example.org/western-sichuan-route",
      folderPath: "生活与旅行",
      tags: ["t_life"],
      pinned: false
    },
    {
      title: "V8 Engine Garbage Collection & Memory Optimization Notes",
      note: "",
      url: "https://v8.dev/blog/trash-talk",
      folderPath: "AI 与开发",
      tags: [],
      pinned: false
    },
    {
      title: "Model Context Protocol (MCP) 规范副本",
      note: "从工作电脑书签栏导出的重复页",
      url: "https://modelcontextprotocol.io/introduction/?utm_source=demo",
      folderPath: "临时收藏",
      tags: ["t_work"],
      pinned: false
    }
  ];

  const bookmarks = seed.map((item, idx) => ({
    id: `demo_${idx + 1}`,
    chromeBookmarkId: null,
    title: item.title,
    url: item.url,
    normalizedUrl: normalizeUrl(item.url),
    domain: extractCleanDomain(item.url),
    note: item.note,
    folderPath: item.folderPath,
    tags: [...item.tags],
    pinned: item.pinned,
    deletedAt: null,
    addedAt: now - idx * 7200000
  }));

  return normalizeBookmarksState(
    {
      version: 1,
      hasSyncedChrome: true,
      folderPromptDismissed: false,
      defaultBatchSize: 5,
      batchOffsets: {},
      tagGroups: createEmptyBookmarksState().tagGroups,
      tags,
      autoRules,
      bookmarks
    },
    now
  );
}

export function getTagById(store, tagId) {
  return store.tags.find((t) => t.id === tagId) || null;
}

export function getTagByNameInsensitive(store, name) {
  const clean = String(name || "").trim().toLowerCase();
  if (!clean) return null;
  return store.tags.find((t) => t.name.trim().toLowerCase() === clean) || null;
}

export function extractLeafFolderName(folderPath) {
  const clean = String(folderPath || "").trim();
  if (!clean) return "";
  const parts = clean
    .split("/")
    .map((p) => p.trim())
    .filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (!CHROME_ROOT_FOLDER_NAMES.has(parts[i])) {
      return parts[i];
    }
  }
  return "";
}

/**
 * 扁平化 Chrome 原生 chrome.bookmarks.getTree() 返回的树结构（严格只读、不打开网页）
 */
export function flattenChromeBookmarkTree(treeNodes, stats = {}, { includeRoot = false } = {}) {
  Object.assign(stats, { total: 0, folders: 0, unsupported: 0, paths: [] });
  const results = [];
  if (!Array.isArray(treeNodes)) return results;

  function walk(node, pathParts) {
    if (!node || typeof node !== "object") return;
    if (typeof node.url === "string") {
      stats.total++;
      const cleanUrl = String(node.url).trim();
      if (!isSafeHttpUrl(cleanUrl)) {
        stats.unsupported++;
        return;
      }
      const hideRoot = !includeRoot && pathParts.length > 1 && CHROME_ROOT_FOLDER_NAMES.has(pathParts[0]);
      const folderPath = pathParts.slice(hideRoot ? 1 : 0).join(" / ");

      const domain = extractCleanDomain(cleanUrl);
      results.push({
        chromeBookmarkId: node.id ? String(node.id) : null,
        title: String(node.title || "").trim() || domain || cleanUrl,
        url: cleanUrl,
        normalizedUrl: normalizeUrl(cleanUrl),
        domain,
        folderPath,
        addedAt: Number.isFinite(node.dateAdded) && node.dateAdded > 0 ? node.dateAdded : Date.now()
      });
      return;
    }

    const title = String(node.title || "").trim();
    const nextPath = title ? [...pathParts, title] : pathParts;
    if (title) {
      stats.folders++;
      stats.paths.push(nextPath.join(" / "));
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child, nextPath);
      }
    }
  }

  for (const root of treeNodes) {
    walk(root, []);
  }
  return results;
}

function ensureTagForName(store, name, { colorHex = null, groupId = null } = {}) {
  const cleanName = String(name || "").trim().slice(0, 24);
  if (!cleanName || CHROME_ROOT_FOLDER_NAMES.has(cleanName)) {
    return { tag: null, created: false };
  }
  const existing = getTagByNameInsensitive(store, cleanName);
  if (existing) return { tag: existing, created: false };

  const targetGroupId =
    groupId && store.tagGroups.some((g) => g.id === groupId)
      ? groupId
      : store.tagGroups[0]?.id || "g_work";
  const color = sanitizeHexColor(
    colorHex || PRESET_TAG_COLORS[store.tags.length % PRESET_TAG_COLORS.length]
  );

  const createdTag = {
    id: nextUid("tag"),
    name: cleanName,
    color,
    groupId: targetGroupId,
    pinned: false,
    desc: ""
  };
  store.tags.push(createdTag);
  return { tag: createdTag, created: true };
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildBoundaryKeywordRegex(pattern) {
  const escaped = escapeRegExp(pattern);
  const prefix = /^[a-z0-9]/i.test(pattern) ? "(?:^|[^a-z0-9])" : "";
  const suffix = /[a-z0-9]$/i.test(pattern) ? "(?:$|[^a-z0-9])" : "";
  return new RegExp(`${prefix}${escaped}${suffix}`, "i");
}

export function matchesAutoRulePattern(bookmark, rawPattern) {
  if (!bookmark) return false;
  const pattern = String(rawPattern || "").trim().toLowerCase();
  if (!pattern) return false;

  const urlLower = String(bookmark.url || "").toLowerCase();
  const domainLower = String(bookmark.domain || "").toLowerCase().replace(/^www\./, "");
  let urlHost = "";
  try {
    urlHost = new URL(bookmark.url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    urlHost = "";
  }

  // URL / path segment rule
  if (!/\s/.test(pattern) && (pattern.includes("://") || pattern.includes("/"))) {
    return urlLower.includes(pattern);
  }

  // Domain rule (e.g. feishu.cn, v8.dev, github.com)
  if (!/\s/.test(pattern) && pattern.includes(".")) {
    const normPat = pattern.replace(/^www\./, "");
    if (normPat) {
      if (
        domainLower === normPat ||
        domainLower.endsWith(`.${normPat}`) ||
        urlHost === normPat ||
        urlHost.endsWith(`.${normPat}`)
      ) {
        return true;
      }
      const metaText = `${bookmark.title || ""} ${bookmark.note || ""} ${bookmark.folderPath || ""}`;
      return buildBoundaryKeywordRegex(normPat).test(metaText);
    }
  }

  // Keyword rule with ASCII alphanumeric word-boundary awareness (includes folderPath)
  const hay = `${bookmark.url || ""} ${bookmark.domain || ""} ${bookmark.title || ""} ${bookmark.note || ""} ${bookmark.folderPath || ""}`;
  return buildBoundaryKeywordRegex(pattern).test(hay);
}

export function applyAutoRulesToBookmark(store, bookmark) {
  if (!bookmark || bookmark.deletedAt) return 0;
  let added = 0;
  for (const rule of store.autoRules) {
    if (!getTagById(store, rule.tagId) || bookmark.tags.includes(rule.tagId)) continue;
    if (matchesAutoRulePattern(bookmark, rule.match)) {
      bookmark.tags.push(rule.tagId);
      added += 1;
    }
  }
  return added;
}

export function applyAutoRulesToBookmarks(store, bookmarkIds = null) {
  const idSet = bookmarkIds ? new Set(bookmarkIds) : null;
  let updatedCount = 0;
  for (const b of store.bookmarks) {
    if (b.deletedAt) continue;
    if (idSet && !idSet.has(b.id)) continue;
    const added = applyAutoRulesToBookmark(store, b);
    if (added > 0) updatedCount += 1;
  }
  return updatedCount;
}

// 文件没有稳定的浏览器 ID，每个已有记录在本次导入中只匹配一次。
function createImportMatcher(bookmarks) {
  const buckets = new Map();
  const key = b => JSON.stringify([b.url, b.folderPath || "", b.title]);
  for (const b of bookmarks) {
    const k = key(b);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(b);
  }
  return row => buckets.get(key(row))?.pop();
}

export function syncChromeBookmarksIntoState(
  store,
  flatEntries,
  { folderNamesToTags = false, applyRules = true, now = Date.now() } = {}
) {
  if (!Array.isArray(flatEntries)) {
    return { addedCount: 0, updatedCount: 0, createdTagsCount: 0, skippedCount: 0 };
  }

  const nativeById = new Map();
  const unboundByUrl = new Map();
  const matchImported = createImportMatcher(store.bookmarks);
  const matchUnbound = createImportMatcher(store.bookmarks.filter(b => !b.chromeBookmarkId && b.folderPath && !b.deletedAt));
  for (const b of store.bookmarks) {
    if (b.chromeBookmarkId) nativeById.set(b.chromeBookmarkId, b);
    else if (!b.deletedAt && !b.folderPath) unboundByUrl.set(b.normalizedUrl, b);
  }

  let addedCount = 0;
  let updatedCount = 0;
  let createdTagsCount = 0;
  let skippedCount = 0;
  const newlyAdded = [];

  for (const entry of flatEntries) {
    const url = normalizeUserUrlInput(entry?.url);
    if (!url) {
      skippedCount += 1;
      continue;
    }
    const normUrl = normalizeUrl(url);
    const domain = entry.domain || extractCleanDomain(url);
    const title = String(entry.title || "").trim() || domain || url;
    const folderPath = String(entry.folderPath || "").trim();
    const nativeId = entry.chromeBookmarkId && String(entry.chromeBookmarkId);
    const existing = nativeId
      ? nativeById.get(nativeId) || matchUnbound({ url, folderPath, title: title }) || unboundByUrl.get(normUrl)
      : matchImported({ url, folderPath, title: title });
    if (existing?.deletedAt) {
      skippedCount++;
      continue;
    }
    const leafFolder = folderNamesToTags ? extractLeafFolderName(folderPath) : "";

    let folderTag = null;
    if (leafFolder) {
      const res = ensureTagForName(store, leafFolder);
      folderTag = res.tag;
      if (res.created) createdTagsCount += 1;
    }

    if (existing) {
      let touched = false;
      if (!existing.chromeBookmarkId && entry.chromeBookmarkId) {
        existing.chromeBookmarkId = nativeId;
        unboundByUrl.delete(normUrl);
        nativeById.set(nativeId, existing);
        touched = true;
      }
      const overrides = existing.localOverrides || [];
      if (nativeId && !overrides.includes("url") && existing.url !== url) {
        Object.assign(existing, { url, normalizedUrl: normUrl, domain });
        touched = true;
      }
      if (nativeId && !overrides.includes("folderPath") && existing.folderPath !== folderPath) {
        existing.folderPath = folderPath;
        touched = true;
      }
      if (folderTag && !existing.tags.includes(folderTag.id)) {
        existing.tags.push(folderTag.id);
        touched = true;
      }
      if (touched) updatedCount += 1;
      continue;
    }

    const item = {
      id: nextUid("bm"),
      chromeBookmarkId: entry.chromeBookmarkId ? String(entry.chromeBookmarkId) : null,
      title,
      favIconUrl: sanitizeFavIconUrl(entry.favIconUrl),
      url,
      normalizedUrl: normUrl,
      domain,
      note: String(entry.note || "").trim(),
      folderPath,
      tags: folderTag ? [folderTag.id] : [],
      pinned: Boolean(entry.pinned),
      deletedAt: null,
      addedAt: Number.isFinite(entry.addedAt) && entry.addedAt > 0 ? entry.addedAt : now
    };
    if (applyRules) applyAutoRulesToBookmark(store, item);
    newlyAdded.push(item);
    if (nativeId) nativeById.set(nativeId, item);
    addedCount += 1;
  }

  if (newlyAdded.length > 0) {
    newlyAdded.sort((a, b) => b.addedAt - a.addedAt);
    store.bookmarks.unshift(...newlyAdded);
  }
  if (nativeById.size) store.hasSyncedChrome = true;

  return { addedCount, updatedCount, createdTagsCount, skippedCount };
}

export function convertExistingFoldersToTags(store) {
  let taggedBookmarksCount = 0;
  let createdTagsCount = 0;

  for (const b of store.bookmarks) {
    if (b.deletedAt) continue;
    const leaf = extractLeafFolderName(b.folderPath);
    if (!leaf) continue;
    const { tag, created } = ensureTagForName(store, leaf);
    if (created) createdTagsCount += 1;
    if (tag && !b.tags.includes(tag.id)) {
      b.tags.push(tag.id);
      taggedBookmarksCount += 1;
    }
  }
  store.folderPromptDismissed = true;
  return { taggedBookmarksCount, createdTagsCount };
}

/**
 * 从 webss 主工作台转入已收集/已分类标签页，并把分类配色转为彩色标签
 */
function collectManualTags(tabs) {
  const tags = new Map();
  for (const tab of tabs) {
    if (!Array.isArray(tab?.manualTags) || !tab.url || tab.deletedAt) continue;
    const key = normalizeUrl(tab.url);
    if (!tags.has(key)) tags.set(key, new Set());
    for (const name of tab.manualTags) {
      if (typeof name === "string") tags.get(key).add(name);
    }
  }
  return tags;
}

export function importClassifiedTabsIntoState(
  store,
  tabs = [],
  categories = [],
  { applyRules = true, now = Date.now() } = {}
) {
  if (!Array.isArray(tabs) || tabs.length === 0) {
    return { addedCount: 0, updatedCount: 0, createdTagsCount: 0, skippedCount: 0 };
  }

  const catMap = new Map();
  for (const c of Array.isArray(categories) ? categories : []) {
    if (c && c.key) catMap.set(c.key, c);
  }

  const byNormUrl = new Map();
  for (const b of store.bookmarks) {
    if (!b.deletedAt && b.normalizedUrl && !byNormUrl.has(b.normalizedUrl)) {
      byNormUrl.set(b.normalizedUrl, b);
    }
  }

  let addedCount = 0;
  let updatedCount = 0;
  let createdTagsCount = 0;
  let skippedCount = 0;
  const newlyAdded = [];

  const tagsByUrl = collectManualTags(tabs);
  for (const tab of tabs) {
    if (!tab || (tab.isDuplicate && !tab.decision?.manualOverride && !tab.decision?.subManualOverride)) {
      skippedCount += 1;
      continue;
    }
    const url = normalizeUserUrlInput(tab.url);
    if (!url) {
      skippedCount += 1;
      continue;
    }
    const normUrl = normalizeUrl(url);
    const domain = (tab.domain || extractCleanDomain(url)).replace(/^www\./, "");
    const title = String(tab.title || "").trim() || domain || url;

    const assignedTagIds = [];
    const fc = tab.decision?.finalCategory;
    if (fc && fc !== "__review__" && fc !== "__unclassified__") {
      const cat = catMap.get(fc);
      const label =
        cat?.label ||
        tab.decision?.categoryLabel ||
        catMap.get("other")?.label ||
        "其他参考";
      if (label) {
        const hex = WEBSS_COLOR_TO_HEX[cat?.color] || null;
        const res = ensureTagForName(store, label, { colorHex: hex });
        if (res.created) createdTagsCount += 1;
        if (res.tag) assignedTagIds.push(res.tag.id);

        const subKey = tab.decision?.finalSubcategory;
        const subObj =
          subKey && Array.isArray(cat?.children)
            ? cat.children.find((s) => s.key === subKey)
            : null;
        const subLabel = subObj?.label || tab.decision?.subcategoryLabel || "";
        if (subLabel) {
          const subRes = ensureTagForName(store, subLabel, { colorHex: hex });
          if (subRes.created) createdTagsCount += 1;
          if (subRes.tag && !assignedTagIds.includes(subRes.tag.id)) {
            assignedTagIds.push(subRes.tag.id);
          }
        }
      for (const name of branchLabels(cat, tab.decision).slice(2)) {
        const r = ensureTagForName(store, name);
        if (r.created) createdTagsCount++;
        if (r.tag && !assignedTagIds.includes(r.tag.id)) assignedTagIds.push(r.tag.id);
      }
      }
    }

    for (const name of tagsByUrl.get(normUrl) || []) {
      const res = ensureTagForName(store, name);
      if (res.created) createdTagsCount++;
      if (res.tag && !assignedTagIds.includes(res.tag.id)) assignedTagIds.push(res.tag.id);
    }
    const noteParts = [];
    if (tab.description) noteParts.push(tab.description);
    if (tab.decision?.reason) noteParts.push(String(tab.decision.reason).trim());
    const note = noteParts.join(" · ");

    const existing = byNormUrl.get(normUrl);
    if (existing) {
      let touched = false;
      for (const tid of assignedTagIds) {
        if (!existing.tags.includes(tid)) {
          existing.tags.push(tid);
          touched = true;
        }
      }
      if (note && !(existing.note || "").includes(note)) {
        existing.note = [existing.note, note].filter(Boolean).join(" · ");
        touched = true;
      }
      if (touched) updatedCount += 1;
      continue;
    }

    const item = {
      id: nextUid("bm"),
      chromeBookmarkId: null,
      title,
      favIconUrl: sanitizeFavIconUrl(tab.favIconUrl),
      url,
      normalizedUrl: normUrl,
      domain,
      note,
      folderPath: branchLabels(catMap.get(fc),tab.decision).join(" / ") || String(tab.existingGroupTitle || tab.sourceLabel || "webss 转存").trim(),
      tags: assignedTagIds,
      pinned: Boolean(tab.pinned || tab.decision?.valueLevel === 3),
      deletedAt: null,
      addedAt: now
    };
    if (applyRules) applyAutoRulesToBookmark(store, item);
    newlyAdded.push(item);
    byNormUrl.set(normUrl, item);
    addedCount += 1;
  }

  if (newlyAdded.length > 0) {
    store.bookmarks.unshift(...newlyAdded);
  }
  return { addedCount, updatedCount, createdTagsCount, skippedCount };
}

export function addBookmark(
  store,
  { url, title = "", note = "", folderPath = "", tagIds = [], pinned = false },
  now = Date.now()
) {
  const cleanUrl = normalizeUserUrlInput(url);
  if (!cleanUrl) {
    throw new Error("请输入有效的网页地址（仅支持 http 或 https 链接）");
  }
  const domain = extractCleanDomain(cleanUrl);
  const normUrl = normalizeUrl(cleanUrl);
  const validTagIds = [];
  for (const tid of Array.isArray(tagIds) ? tagIds : []) {
    if (getTagById(store, tid) && !validTagIds.includes(tid)) {
      validTagIds.push(tid);
    }
  }

  const bookmark = {
    id: nextUid("bm"),
    chromeBookmarkId: null,
    title: (String(title || "").trim() || domain || cleanUrl),
    url: cleanUrl,
    normalizedUrl: normUrl,
    domain,
    note: String(note || "").trim(),
    folderPath: String(folderPath || "").trim(),
    tags: validTagIds,
    pinned: Boolean(pinned),
    deletedAt: null,
    addedAt: now
  };
  applyAutoRulesToBookmark(store, bookmark);
  const duplicateExisting = store.bookmarks.some(
    (b) => !b.deletedAt && b.normalizedUrl === normUrl
  );
  store.bookmarks.unshift(bookmark);
  return { bookmark, duplicateExisting };
}

export function updateBookmark(store, id, patch = {}) {
  const target = store.bookmarks.find((b) => b.id === id);
  if (!target) return null;

  const previous = { url: target.url, folderPath: target.folderPath };
  if (patch.url !== undefined) {
    const cleanUrl = normalizeUserUrlInput(patch.url);
    if (!cleanUrl) {
      throw new Error("请输入有效的网页地址（仅支持 http 或 https 链接）");
    }
    target.url = cleanUrl;
    target.normalizedUrl = normalizeUrl(cleanUrl);
    target.domain = extractCleanDomain(cleanUrl);
  }
  if (patch.title !== undefined) {
    target.title = (String(patch.title || "").trim() || target.domain || target.url);
  }
  if (patch.note !== undefined) {
    target.note = String(patch.note || "").trim();
  }
  if (patch.folderPath !== undefined) {
    target.folderPath = String(patch.folderPath || "").trim();
  }
  if (target.chromeBookmarkId) {
    const changed = Object.keys(previous).filter(key => previous[key] !== target[key]);
    target.localOverrides = [...new Set([...(target.localOverrides || []), ...changed])];
  }
  if (Array.isArray(patch.tags)) {
    const valid = [];
    for (const tid of patch.tags) {
      if (getTagById(store, tid) && !valid.includes(tid)) valid.push(tid);
    }
    target.tags = valid;
  }
  if (patch.pinned !== undefined) {
    target.pinned = Boolean(patch.pinned);
  }
  return target;
}

export function togglePinBookmark(store, id) {
  const target = store.bookmarks.find((b) => b.id === id && !b.deletedAt);
  if (!target) return null;
  target.pinned = !target.pinned;
  return target;
}

export function moveBookmarksToTrash(store, ids, now = Date.now()) {
  const idSet = new Set(ids);
  const movedIds = [];
  for (const b of store.bookmarks) {
    if (idSet.has(b.id) && !b.deletedAt) {
      b.deletedAt = now;
      movedIds.push(b.id);
    }
  }
  return movedIds;
}

export function restoreBookmarksFromTrash(store, ids = null) {
  const idSet = ids ? new Set(ids) : null;
  const restoredIds = [];
  for (const b of store.bookmarks) {
    if (b.deletedAt && (!idSet || idSet.has(b.id))) {
      b.deletedAt = null;
      restoredIds.push(b.id);
    }
  }
  return restoredIds;
}

export function permanentlyDeleteBookmarks(store, ids) {
  const idSet = new Set(ids);
  const before = store.bookmarks.length;
  store.bookmarks = store.bookmarks.filter((b) => !idSet.has(b.id));
  return before - store.bookmarks.length;
}

export function emptyTrash(store) {
  const before = store.bookmarks.length;
  store.bookmarks = store.bookmarks.filter((b) => !b.deletedAt);
  return before - store.bookmarks.length;
}

export function addTagToBookmarks(store, bookmarkIds, tagId) {
  if (!getTagById(store, tagId)) return 0;
  const idSet = new Set(bookmarkIds);
  let changed = 0;
  for (const b of store.bookmarks) {
    if (!b.deletedAt && idSet.has(b.id) && !b.tags.includes(tagId)) {
      b.tags.push(tagId);
      changed += 1;
    }
  }
  return changed;
}

export function removeTagFromBookmarks(store, bookmarkIds, tagId) {
  const idSet = new Set(bookmarkIds);
  let changed = 0;
  for (const b of store.bookmarks) {
    if (idSet.has(b.id) && b.tags.includes(tagId)) {
      b.tags = b.tags.filter((x) => x !== tagId);
      changed += 1;
    }
  }
  return changed;
}

export function toggleTagOnBookmark(store, bookmarkId, tagId) {
  if (!getTagById(store, tagId)) return false;
  const b = store.bookmarks.find((x) => x.id === bookmarkId && !x.deletedAt);
  if (!b) return false;
  if (b.tags.includes(tagId)) {
    b.tags = b.tags.filter((x) => x !== tagId);
    return false;
  }
  b.tags.push(tagId);
  return true;
}

export function createTag(
  store,
  { name, color = "", groupId = "", desc = "", pinned = false }
) {
  const cleanName = String(name || "").trim().slice(0, 24);
  if (!cleanName) throw new Error("请先输入标签名称");

  const dup = getTagByNameInsensitive(store, cleanName);
  if (dup) throw new Error(`已存在名为「${dup.name}」的标签`);

  const validGroup = store.tagGroups.some((g) => g.id === groupId)
    ? groupId
    : store.tagGroups[0]?.id || "g_work";
  const tag = {
    id: nextUid("tag"),
    name: cleanName,
    color: sanitizeHexColor(color || PRESET_TAG_COLORS[store.tags.length % PRESET_TAG_COLORS.length]),
    groupId: validGroup,
    pinned: Boolean(pinned),
    desc: String(desc || "").trim()
  };
  store.tags.push(tag);
  return tag;
}

export function updateTag(store, id, patch = {}) {
  const tag = getTagById(store, id);
  if (!tag) return null;

  if (patch.name !== undefined) {
    const cleanName = String(patch.name || "").trim().slice(0, 24);
    if (!cleanName) throw new Error("标签名称不能为空");
    const dup = store.tags.find(
      (t) => t.id !== id && t.name.trim().toLowerCase() === cleanName.toLowerCase()
    );
    if (dup) throw new Error(`已存在名为「${dup.name}」的标签`);
    tag.name = cleanName;
  }
  if (patch.color !== undefined) {
    tag.color = sanitizeHexColor(patch.color, tag.color);
  }
  if (patch.groupId !== undefined && store.tagGroups.some((g) => g.id === patch.groupId)) {
    tag.groupId = patch.groupId;
  }
  if (patch.desc !== undefined) {
    tag.desc = String(patch.desc || "").trim();
  }
  if (patch.pinned !== undefined) {
    tag.pinned = Boolean(patch.pinned);
  }
  return tag;
}

export function deleteTag(store, id) {
  const idx = store.tags.findIndex((t) => t.id === id);
  if (idx < 0) return null;
  const [removed] = store.tags.splice(idx, 1);
  for (const b of store.bookmarks) {
    if (b.tags.includes(id)) {
      b.tags = b.tags.filter((x) => x !== id);
    }
  }
  store.autoRules = store.autoRules.filter((r) => r.tagId !== id);
  return removed;
}

export function mergeTags(store, sourceTagId, targetTagId) {
  if (!sourceTagId || !targetTagId || sourceTagId === targetTagId) {
    throw new Error("请选择两个不同的标签进行合并");
  }
  const source = getTagById(store, sourceTagId);
  const target = getTagById(store, targetTagId);
  if (!source || !target) {
    throw new Error("所选标签不存在");
  }

  let affectedBookmarks = 0;
  for (const b of store.bookmarks) {
    if (b.tags.includes(sourceTagId)) {
      b.tags = b.tags.filter((x) => x !== sourceTagId);
      if (!b.tags.includes(targetTagId)) {
        b.tags.push(targetTagId);
      }
      affectedBookmarks += 1;
    }
  }

  const dedupRules = [];
  const seenKey = new Set();
  for (const r of store.autoRules) {
    const nextTagId = r.tagId === sourceTagId ? targetTagId : r.tagId;
    const key = `${r.match.toLowerCase()}::${nextTagId}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    dedupRules.push({ ...r, tagId: nextTagId });
  }
  store.autoRules = dedupRules;
  store.tags = store.tags.filter((t) => t.id !== sourceTagId);
  return { source, target, affectedBookmarks };
}

export function createTagGroup(store, name) {
  const cleanName = String(name || "").trim().slice(0, 32) || "新建标签分组";
  const group = {
    id: nextUid("grp"),
    name: cleanName,
    collapsed: false
  };
  store.tagGroups.push(group);
  return group;
}

export function renameTagGroup(store, id, name) {
  const group = store.tagGroups.find((g) => g.id === id);
  if (!group) return null;
  const clean = String(name || "").trim().slice(0, 32);
  if (!clean) return group;
  group.name = clean;
  return group;
}

export function moveTagGroup(store, id, delta) {
  const idx = store.tagGroups.findIndex((g) => g.id === id);
  const nextIdx = idx + delta;
  if (idx < 0 || nextIdx < 0 || nextIdx >= store.tagGroups.length) return false;
  [store.tagGroups[idx], store.tagGroups[nextIdx]] = [
    store.tagGroups[nextIdx],
    store.tagGroups[idx]
  ];
  return true;
}

export function deleteTagGroup(store, id) {
  if (store.tagGroups.length <= 1) {
    throw new Error("至少保留一个标签分组");
  }
  const idx = store.tagGroups.findIndex((g) => g.id === id);
  if (idx < 0) return null;
  const [removed] = store.tagGroups.splice(idx, 1);
  const fallbackGroup = store.tagGroups[0];
  let movedTagsCount = 0;
  for (const t of store.tags) {
    if (t.groupId === id) {
      t.groupId = fallbackGroup.id;
      movedTagsCount += 1;
    }
  }
  return { removed, fallbackGroup, movedTagsCount };
}

export function addAutoRule(store, { match, tagId }) {
  const cleanMatch = String(match || "").trim().slice(0, 80);
  if (!cleanMatch) throw new Error("请输入网址或关键词");
  if (!getTagById(store, tagId)) throw new Error("请选择有效标签");
  const duplicate = store.autoRules.find(
    (r) => r.match.toLowerCase() === cleanMatch.toLowerCase() && r.tagId === tagId
  );
  if (duplicate) return duplicate;
  const rule = { id: nextUid("rule"), match: cleanMatch, tagId };
  store.autoRules.push(rule);
  return rule;
}

export function deleteAutoRule(store, id) {
  const before = store.autoRules.length;
  store.autoRules = store.autoRules.filter((r) => r.id !== id);
  return before - store.autoRules.length;
}

export function getDuplicateGroups(store) {
  const buckets = new Map();
  for (const b of store.bookmarks) {
    if (b.deletedAt) continue;
    const key = b.normalizedUrl || normalizeUrl(b.url);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(b);
  }
  return [...buckets.entries()]
    .filter(([, arr]) => arr.length > 1)
    .map(([normalizedUrl, items]) => ({ normalizedUrl, items }));
}

function scorePrimaryCandidate(b) {
  return (
    (b.pinned ? 10000 : 0) +
    b.tags.length * 100 +
    (b.note ? 30 : 0) +
    (b.chromeBookmarkId ? 10 : 0)
  );
}

export function mergeAllDuplicates(store, now = Date.now(), keepId = null) {
  const groups = getDuplicateGroups(store);
  let mergedGroupsCount = 0;
  let movedToTrashCount = 0;

  for (const { items } of groups) {
    if (keepId && !items.some(b => b.id === keepId)) continue;
    const sorted = [...items].sort((a, b) => {
      if (keepId) return Number(b.id === keepId) - Number(a.id === keepId);
      const diff = scorePrimaryCandidate(b) - scorePrimaryCandidate(a);
      return diff !== 0 ? diff : a.addedAt - b.addedAt;
    });
    const primary = sorted[0];
    const duplicates = sorted.slice(1);
    const notes = new Set();
    if (primary.note) notes.add(primary.note);

    for (const copy of duplicates) {
      for (const tid of copy.tags) {
        if (!primary.tags.includes(tid)) primary.tags.push(tid);
      }
      if (copy.note) notes.add(copy.note);
      primary.pinned ||= copy.pinned;
      if (!primary.folderPath && copy.folderPath) {
        primary.folderPath = copy.folderPath;
      }
      copy.deletedAt = now;
      movedToTrashCount += 1;
    }

    primary.note = [...notes].join(" · ");
    mergedGroupsCount += 1;
  }

  return { mergedGroupsCount, movedToTrashCount };
}

export function autoTagUntaggedBookmarks(store) {
  let taggedCount = 0;
  for (const b of store.bookmarks) {
    if (b.deletedAt || b.tags.length > 0) continue;

    applyAutoRulesToBookmark(store, b);
    if (b.tags.length === 0) {
      const hay = `${b.title} ${b.domain} ${b.folderPath}`;
      for (const t of store.tags) {
        const cleanName = t.name.trim().toLowerCase();
        if (cleanName.length >= 2 && buildBoundaryKeywordRegex(cleanName).test(hay)) {
          b.tags.push(t.id);
        }
      }
    }
    if (b.tags.length > 0) taggedCount += 1;
  }
  return { taggedCount };
}

function folderAncestors(path) {
  const paths = [];
  let current = "";
  for (const part of path.split(" / ")) {
    current = current ? current + " / " + part : part;
    paths.push(current);
  }
  return paths;
}

export function getFolderList(store) {
  const set = new Set();
  for (const b of store.bookmarks) {
    if (!b.deletedAt && b.folderPath) {
      for (const path of folderAncestors(b.folderPath)) set.add(path);
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b, "zh-CN"));
}

export function queryBookmarks(
  store,
  {
    view = "all",
    folderPath = "",
    selectedTags = [],
    matchMode = "and",
    search = "",
    sort = "recent"
  } = {}
) {
  const tagNameMap = new Map(store.tags.map((t) => [t.id, t.name.toLowerCase()]));
  const q = String(search || "").trim().toLowerCase();

  let dupIds = null;
  if (view === "duplicates") {
    dupIds = new Set();
    for (const grp of getDuplicateGroups(store)) {
      for (const item of grp.items) dupIds.add(item.id);
    }
  }

  const out = [];
  for (const b of store.bookmarks) {
    if (view === "trash") {
      if (!b.deletedAt) continue;
    } else {
      if (b.deletedAt) continue;
      if (view === "pinned" && !b.pinned) continue;
      if (view === "untagged" && b.tags.length > 0) continue;
      if (view === "duplicates" && !dupIds.has(b.id)) continue;
      if (view === "folder" && folderPath && b.folderPath !== folderPath && !b.folderPath?.startsWith(folderPath + " / ")) continue;

      if (selectedTags.length > 0) {
        const hit =
          matchMode === "or"
            ? selectedTags.some((tid) => b.tags.includes(tid))
            : selectedTags.every((tid) => b.tags.includes(tid));
        if (!hit) continue;
      }
    }

    if (q) {
      const hitTag = b.tags.some((tid) => (tagNameMap.get(tid) || "").includes(q));
      if (
        !b.title.toLowerCase().includes(q) &&
        !b.url.toLowerCase().includes(q) &&
        !b.domain.toLowerCase().includes(q) &&
        !(b.note || "").toLowerCase().includes(q) &&
        !(b.folderPath || "").toLowerCase().includes(q) &&
        !hitTag
      ) {
        continue;
      }
    }
    out.push(b);
  }

  if (view === "duplicates") {
    out.sort(
      (a, b) =>
        a.normalizedUrl.localeCompare(b.normalizedUrl) || a.addedAt - b.addedAt
    );
  } else if (view === "trash") {
    out.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0) || b.addedAt - a.addedAt);
  } else {
    out.sort((a, b) => {
      const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
      if (pinDiff !== 0) return pinDiff;
      if (sort === "domain") {
        return a.domain.localeCompare(b.domain) || a.title.localeCompare(b.title, "zh-CN");
      }
      if (sort === "title") {
        return a.title.localeCompare(b.title, "zh-CN");
      }
      return b.addedAt - a.addedAt;
    });
  }

  return out;
}

export function computeBookmarkCounts(store) {
  const byTag = new Map();
  const byFolder = new Map();
  const urlCounts = new Map();
  let all = 0;
  let pinned = 0;
  let untagged = 0;
  let trash = 0;

  for (const b of store?.bookmarks || []) {
    if (b.deletedAt) {
      trash += 1;
      continue;
    }
    all += 1;
    if (b.pinned) pinned += 1;
    if (!b.tags || b.tags.length === 0) {
      untagged += 1;
    } else {
      for (const tid of b.tags) {
        byTag.set(tid, (byTag.get(tid) || 0) + 1);
      }
    }
    if (b.folderPath) {
      for (const path of folderAncestors(b.folderPath)) {
        byFolder.set(path, (byFolder.get(path) || 0) + 1);
      }
    }
    const key = b.normalizedUrl || normalizeUrl(b.url);
    urlCounts.set(key, (urlCounts.get(key) || 0) + 1);
  }

  let duplicates = 0;
  let duplicateGroups = 0;
  for (const cnt of urlCounts.values()) {
    if (cnt > 1) {
      duplicates += cnt;
      duplicateGroups += 1;
    }
  }

  return { all, pinned, untagged, duplicates, duplicateGroups, trash, byTag, byFolder };
}

export function findDuplicateBookmarkByUrl(store, rawUrl, excludeId = null) {
  const cleanUrl = normalizeUserUrlInput(rawUrl);
  if (!cleanUrl) return null;
  const normUrl = normalizeUrl(cleanUrl);
  for (const b of store?.bookmarks || []) {
    if (b.deletedAt) continue;
    if (excludeId && b.id === excludeId) continue;
    const key = b.normalizedUrl || normalizeUrl(b.url);
    if (key === normUrl) return b;
  }
  return null;
}

export function countPendingWebssTabs(store, tabs = []) {
  if (!Array.isArray(tabs) || tabs.length === 0) return 0;
  const existing = new Set();
  for (const b of store?.bookmarks || []) {
    if (!b.deletedAt && b.normalizedUrl) {
      existing.add(b.normalizedUrl);
    }
  }
  const seenTabs = new Set();
  let pending = 0;
  for (const tab of tabs) {
    if (!tab || tab.isDuplicate) continue;
    const url = normalizeUserUrlInput(tab.url);
    if (!url) continue;
    const normUrl = normalizeUrl(url);
    if (!existing.has(normUrl) && !seenTabs.has(normUrl)) {
      seenTabs.add(normUrl);
      pending += 1;
    }
  }
  return pending;
}

function escapeHtmlAttr(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatDateTag(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(
    date.getHours()
  )}${pad(date.getMinutes())}`;
}

function groupBookmarksByTagHierarchy(store, items) {
  const activeItems = (Array.isArray(items) ? items : store.bookmarks).filter(
    (b) => b && !b.deletedAt
  );
  const tagMap = new Map(store.tags.map((t) => [t.id, t]));
  const buckets = new Map();
  const untagged = [];

  for (const b of activeItems) {
    const firstValidTag = (b.tags || []).find((tid) => tagMap.has(tid));
    if (!firstValidTag) {
      untagged.push(b);
      continue;
    }
    if (!buckets.has(firstValidTag)) buckets.set(firstValidTag, []);
    buckets.get(firstValidTag).push(b);
  }

  const groupNodes = [];
  for (const grp of store.tagGroups) {
    const tagEntries = [];
    for (const tag of store.tags) {
      if (tag.groupId !== grp.id) continue;
      const list = buckets.get(tag.id);
      if (list && list.length > 0) {
        tagEntries.push({ tag, bookmarks: list });
      }
    }
    if (tagEntries.length > 0) {
      groupNodes.push({ group: grp, tagEntries });
    }
  }

  return { groupNodes, untagged };
}

export function exportBookmarksJson(store, { scopeItems = null } = {}) {
  const list = (scopeItems || store.bookmarks).filter((b) => b && !b.deletedAt);
  const payload = {
    format: "webss_bookmarks_backup_v1",
    version: 1,
    exportedAt: new Date().toISOString(),
    defaultBatchSize: store.defaultBatchSize,
    tagGroups: store.tagGroups,
    tags: store.tags,
    autoRules: store.autoRules,
    bookmarks: list
  };
  return JSON.stringify(payload, null, 2);
}

export function importBookmarksJson(store, jsonText, now = Date.now()) {
  let parsed;
  try {
    parsed = JSON.parse(String(jsonText || ""));
  } catch {
    throw new Error("备份文件格式无效，无法解析 JSON");
  }

  const rawBookmarks = readBookmarkRows(parsed);
  if (!rawBookmarks) {
    throw new Error("备份文件中未找到有效书签数据");
  }

  const groupIdMap = new Map();
  let addedGroups = 0;
  if (Array.isArray(parsed?.tagGroups)) {
    for (const rawG of parsed.tagGroups) {
      const gName = String(rawG?.name || "").trim().slice(0, 32);
      if (!gName) continue;
      const existing = store.tagGroups.find(
        (g) => g.name.trim().toLowerCase() === gName.toLowerCase()
      );
      if (existing) {
        groupIdMap.set(rawG.id, existing.id);
      } else {
        const created = createTagGroup(store, gName);
        groupIdMap.set(rawG.id, created.id);
        addedGroups += 1;
      }
    }
  }

  const tagIdMap = new Map();
  let addedTags = 0;
  if (Array.isArray(parsed?.tags)) {
    for (const rawT of parsed.tags) {
      const tName = String(rawT?.name || "").trim().slice(0, 24);
      if (!tName) continue;
      const existing = getTagByNameInsensitive(store, tName);
      if (existing) {
        tagIdMap.set(rawT.id, existing.id);
      } else {
        const targetGroupId = groupIdMap.get(rawT.groupId) || store.tagGroups[0]?.id;
        const created = createTag(store, {
          name: tName,
          color: rawT.color,
          groupId: targetGroupId,
          desc: rawT.desc || "",
          pinned: Boolean(rawT.pinned)
        });
        tagIdMap.set(rawT.id, created.id);
        addedTags += 1;
      }
    }
  }

  if (Array.isArray(parsed?.autoRules)) {
    for (const rawR of parsed.autoRules) {
      const mappedTagId = tagIdMap.get(rawR?.tagId) || (getTagById(store, rawR?.tagId)?.id || "");
      const m = String(rawR?.match ?? rawR?.keyword ?? "").trim();
      if (m && mappedTagId) {
        addAutoRule(store, { match: m, tagId: mappedTagId });
      }
    }
  }

  const isWebssSessionTabs =
    Array.isArray(parsed?.tabs) && !Array.isArray(parsed?.bookmarks);
  const sessionTags = isWebssSessionTabs ? collectManualTags(rawBookmarks) : null;
  const catMap = new Map(
    (Array.isArray(parsed?.categories) ? parsed.categories : [])
      .filter((c) => c && c.key)
      .map((c) => [c.key, c])
  );

  const matchImported = createImportMatcher(store.bookmarks);
  if (!store.bookmarks.length && BATCH_SIZE_OPTIONS.includes(parsed?.defaultBatchSize)) {
    store.defaultBatchSize = parsed.defaultBatchSize;
  }
  let skippedCount = 0;
  let addedBookmarks = 0;
  let updatedBookmarks = 0;
  const newlyAdded = [];

  for (const rawB of rawBookmarks) {
    if (rawB?.deletedAt || (isWebssSessionTabs && rawB?.isDuplicate && !rawB?.decision?.manualOverride && !rawB?.decision?.subManualOverride)) { skippedCount++; continue; }
    const url = normalizeUserUrlInput(rawB?.url);
    if (!url) { skippedCount++; continue; }
    const normUrl = normalizeUrl(url);
    const domain = extractCleanDomain(url);
    const title = String(rawB?.title || "").trim() || domain || url;
    const note = [...new Set([rawB?.note,rawB?.description,rawB?.decision?.reason].filter(Boolean))].join(" · ").trim();
    const folderPath = String(
      branchLabels(catMap.get(rawB?.decision?.finalCategory),rawB?.decision).join(" / ") || rawB?.folderPath || rawB?.existingGroupTitle || rawB?.sourceLabel || ""
    )
      .trim();

    const mappedTagIds = [];
    if (Array.isArray(rawB?.tags)) {
      for (const oldTid of rawB.tags) {
        const tid = tagIdMap.get(oldTid) || (getTagById(store, oldTid)?.id || "");
        if (tid && !mappedTagIds.includes(tid)) mappedTagIds.push(tid);
      }
    }

    if (isWebssSessionTabs) {
      const fc = rawB.decision?.finalCategory;
      if (fc && fc !== "__review__" && fc !== "__unclassified__") {
        const cat = catMap.get(fc);
        const label =
          cat?.label ||
          rawB.decision?.categoryLabel ||
          catMap.get("other")?.label ||
          "其他参考";
        if (label) {
          const hex = WEBSS_COLOR_TO_HEX[cat?.color] || null;
          const res = ensureTagForName(store, label, { colorHex: hex });
          if (res.created) addedTags += 1;
          if (res.tag && !mappedTagIds.includes(res.tag.id)) {
            mappedTagIds.push(res.tag.id);
          }

          for (const name of branchLabels(cat, rawB.decision).slice(2)) {
            const r = ensureTagForName(store, name);
            if (r.created) addedTags++;
            if (r.tag && !mappedTagIds.includes(r.tag.id)) mappedTagIds.push(r.tag.id);
          }
          const subKey = rawB.decision?.finalSubcategory;
          const subObj =
            subKey && Array.isArray(cat?.children)
              ? cat.children.find((s) => s.key === subKey)
              : null;
          const subLabel = subObj?.label || rawB.decision?.subcategoryLabel || "";
          if (subLabel) {
            const subRes = ensureTagForName(store, subLabel, { colorHex: hex });
            if (subRes.created) addedTags += 1;
            if (subRes.tag && !mappedTagIds.includes(subRes.tag.id)) {
              mappedTagIds.push(subRes.tag.id);
            }
          }
        }
      }
    }

    const manualTags = sessionTags ? [...(sessionTags.get(normUrl) || [])] : rawB.manualTags;
    if (Array.isArray(manualTags)) {
      for (const name of manualTags) {
        if (typeof name !== "string") continue;
        const res = ensureTagForName(store, name);
        if (res.created) addedTags++;
        if (res.tag && !mappedTagIds.includes(res.tag.id)) mappedTagIds.push(res.tag.id);
      }
    }
    const existing = matchImported({ url, folderPath, title: title });
    if (existing?.deletedAt) { skippedCount++; continue; }
    if (existing) {
      let touched = false;
      for (const tid of mappedTagIds) {
        if (!existing.tags.includes(tid)) {
          existing.tags.push(tid);
          touched = true;
        }
      }
      if (note && !(existing.note || "").includes(note)) {
        existing.note = [existing.note, note].filter(Boolean).join(" · ");
        touched = true;
      }
      if (touched) updatedBookmarks += 1;
      continue;
    }

    const item = {
      id: nextUid("bm"),
      chromeBookmarkId: null,
      title,
      favIconUrl: sanitizeFavIconUrl(rawB.favIconUrl),
      url,
      normalizedUrl: normUrl,
      domain,
      note,
      folderPath,
      tags: mappedTagIds,
      pinned: Boolean(rawB?.pinned || rawB?.decision?.valueLevel >= 3),
      deletedAt: null,
      addedAt: Number.isFinite(rawB?.addedAt) && rawB.addedAt > 0 ? Number(rawB.addedAt) : now
    };
    newlyAdded.push(item);
    addedBookmarks += 1;
  }

  if (newlyAdded.length > 0) {
    store.bookmarks.unshift(...newlyAdded);
  }

  return { addedBookmarks, updatedBookmarks, addedTags, addedGroups, skippedCount };
}

export function importNetscapeHtmlIntoState(
  store,
  htmlText,
  { folderNamesToTags = true, now = Date.now() } = {}
) {
  const parsed = parseNetscapeBookmarkHtml(htmlText, { sourceLabel: "书签文件导入", preserveRoots: true });
  const parsedTabs = Array.isArray(parsed) ? parsed : parsed?.tabs || [];
  const flatEntries = parsedTabs.map((t) => ({
    chromeBookmarkId: null,
    title: t.title,
    url: t.url,
    normalizedUrl: t.cleanUrl,
    favIconUrl: t.favIconUrl,
    domain: (t.domain || "").replace(/^www\./, ""),
    folderPath: t.existingGroupTitle || "",
    addedAt: now
  }));
  const result = syncChromeBookmarksIntoState(store, flatEntries, {
    folderNamesToTags,
    applyRules: true,
    now
  });
  result.skippedCount += parsed.skippedCount || 0;
  return result;
}

export function exportBookmarksNetscapeHtml(store, items = null, { byFolder = false } = {}) {
  const { groupNodes, untagged } = groupBookmarksByTagHierarchy(store, items);
  const ts = Math.floor(Date.now() / 1000);
  const lines = [
    "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
    "<!-- Generated by webss Bookmark & Tag Manager -->",
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    "<TITLE>webss 标签书签导出</TITLE>",
    "<H1>webss 标签书签导出</H1>",
    "<DL><p>"
  ];

  const writeLink = (indent, b) => {
    const label = !byFolder && b.note ? `${b.title} — ${b.note}` : b.title;
    const addedSec = Math.floor((b.addedAt || Date.now()) / 1000);
    lines.push(
      `${indent}<DT><A HREF="${escapeHtmlAttr(b.url)}" ADD_DATE="${addedSec}"${iconAttribute(b.favIconUrl)}>${escapeHtmlAttr(
        label
      )}</A>`
    );
  };

  if (byFolder) {
    // Emit one link per record, including bookmarks with several tags.
    const root = { links: [], folders: new Map() };
    for (const b of items || store.bookmarks) {
      if (b.deletedAt || !isSafeHttpUrl(b.url)) continue;
      let folder = root;
      for (const name of (b.folderPath || "").split(" / ").filter(Boolean)) {
        if (!folder.folders.has(name)) folder.folders.set(name, { links: [], folders: new Map() });
        folder = folder.folders.get(name);
      }
      folder.links.push(b);
    }
    function emit(folder, indent) {
      for (const b of folder.links) writeLink(indent, b);
      for (const [name, child] of folder.folders) {
        lines.push(`${indent}<DT><H3>${escapeHtmlAttr(name)}</H3>`, `${indent}<DL><p>`);
        emit(child, indent + "  ");
        lines.push(`${indent}</DL><p>`);
      }
    }
    emit(root, "  ");
    return [...lines, "</DL><p>"].join("\n");
  }

  for (const { group, tagEntries } of groupNodes) {
    lines.push(`  <DT><H3 ADD_DATE="${ts}">${escapeHtmlAttr(group.name)}</H3>`);
    lines.push("  <DL><p>");
    for (const { tag, bookmarks } of tagEntries) {
      lines.push(`    <DT><H3 ADD_DATE="${ts}">${escapeHtmlAttr(tag.name)}</H3>`);
      lines.push("    <DL><p>");
      for (const b of bookmarks) {
        writeLink("      ", b);
      }
      lines.push("    </DL><p>");
    }
    lines.push("  </DL><p>");
  }

  if (untagged.length > 0) {
    lines.push(`  <DT><H3 ADD_DATE="${ts}">未贴标签</H3>`);
    lines.push("  <DL><p>");
    for (const b of untagged) {
      writeLink("    ", b);
    }
    lines.push("  </DL><p>");
  }

  lines.push("</DL><p>");
  return lines.join("\n");
}

function escapeMarkdownText(str) {
  return String(str || "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\[\]]/g, "\\$&")
    .trim();
}

function escapeMarkdownUrl(url) {
  return String(url || "")
    .trim()
    .replace(/\s+/g, "%20")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");
}

export function exportBookmarksMarkdown(store, items = null) {
  const { groupNodes, untagged } = groupBookmarksByTagHierarchy(store, items);
  const lines = [`# webss 书签清单 (${new Date().toLocaleDateString("zh-CN")})`, ""];

  for (const { group, tagEntries } of groupNodes) {
    lines.push(`## ${escapeMarkdownText(group.name)}`, "");
    for (const { tag, bookmarks } of tagEntries) {
      lines.push(`### ${escapeMarkdownText(tag.name)}`, "");
      for (const b of bookmarks) {
        const noteText = b.note ? ` — ${escapeMarkdownText(b.note)}` : "";
        lines.push(`- [${escapeMarkdownText(b.title)}](${escapeMarkdownUrl(b.url)})${noteText}`);
      }
      lines.push("");
    }
  }

  if (untagged.length > 0) {
    lines.push("## 未贴标签", "");
    for (const b of untagged) {
      const noteText = b.note ? ` — ${escapeMarkdownText(b.note)}` : "";
      lines.push(`- [${escapeMarkdownText(b.title)}](${escapeMarkdownUrl(b.url)})${noteText}`);
    }
    lines.push("");
  }

  return lines.join("\n").trim() + "\n";
}

export async function writeBookmarksToChrome(
  store,
  items = null,
  { parentId = "1", rootFolderName = "" } = {},
  chromeApi = globalThis.chrome
) {
  if (!chromeApi?.bookmarks?.create) {
    throw new Error("当前环境不支持写入 Chrome 书签");
  }
  const { groupNodes, untagged } = groupBookmarksByTagHierarchy(store, items);
  if (groupNodes.length === 0 && untagged.length === 0) {
    throw new Error("当前范围内没有可写入的书签");
  }

  let targetParentId = parentId;
  try {
    if (chromeApi.bookmarks.get) {
      await chromeApi.bookmarks.get(targetParentId);
    }
  } catch {
    const tree = chromeApi.bookmarks.getTree ? await chromeApi.bookmarks.getTree() : null;
    targetParentId = tree?.[0]?.children?.[0]?.id || "1";
  }

  const folderTitle = rootFolderName.trim() || `webss_标签书签_${formatDateTag()}`;
  const rootNode = await chromeApi.bookmarks.create({
    parentId: targetParentId,
    title: folderTitle
  });

  let createdFolders = 0;
  let createdBookmarks = 0;

  for (const { group, tagEntries } of groupNodes) {
    const groupFolder = await chromeApi.bookmarks.create({
      parentId: rootNode.id,
      title: group.name
    });
    createdFolders += 1;

    for (const { tag, bookmarks } of tagEntries) {
      const tagFolder = await chromeApi.bookmarks.create({
        parentId: groupFolder.id,
        title: tag.name
      });
      createdFolders += 1;
      for (const b of bookmarks) {
        await chromeApi.bookmarks.create({
          parentId: tagFolder.id,
          title: b.note ? `${b.title} — ${b.note}` : b.title,
          url: b.url
        });
        createdBookmarks += 1;
      }
    }
  }

  if (untagged.length > 0) {
    const untaggedFolder = await chromeApi.bookmarks.create({
      parentId: rootNode.id,
      title: "未贴标签"
    });
    createdFolders += 1;
    for (const b of untagged) {
      await chromeApi.bookmarks.create({
        parentId: untaggedFolder.id,
        title: b.note ? `${b.title} — ${b.note}` : b.title,
        url: b.url
      });
      createdBookmarks += 1;
    }
  }

  return {
    rootFolderId: rootNode.id,
    rootFolderTitle: folderTitle,
    createdFolders,
    createdBookmarks
  };
}
