import { computeCategoriesFingerprint, findCategoryNodeByPath } from "./categories.js";
// 多浏览器 / 多 Chrome Profile 合并导入引擎（v2.1）
// 支持导入：
// 1. webss 导出的 JSON 备份（v2.0+）或通用标签页 JSON 数组
// 2. 标准 Netscape Bookmark HTML（Chrome / Edge / Firefox / Safari / webss 导出书签）
// 并提供跨来源 URL 规范化去重、来源标签聚合与按来源移除能力。

import { extractUrlParts, isSystemOrInternalUrl, normalizeUrl, sanitizeFavIconUrl } from "./scanner.js";

let importSeq = 0;

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return code <= 0x10ffff ? String.fromCodePoint(code) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : _;
    })
    .replace(/&amp;/gi, "&");
}

function isAllowedWebUrl(url, includeInternal = false) {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^(javascript|data|blob|vbscript):/i.test(trimmed)) return false;
  if (!includeInternal && isSystemOrInternalUrl(trimmed)) return false;
  return /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
}

/**
 * 从导入文件名自动推断人类可读的来源标签（如 "Edge-个人_2026-12-06.json" -> "Edge-个人"）
 */
export function inferSourceLabelFromFilename(filename) {
  const base = String(filename || "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.(json|html?|txt)$/i, "")
    .replace(/[_-]?20\d{2}[-_]?\d{2}[-_]?\d{2}(?:[_-]?\d{4,6})?$/i, "")
    .replace(/^chrome_tabs_backup[_-]?/i, "")
    .replace(/^chrome_bookmarks_gemini[_-]?/i, "")
    .replace(/^webss[_-]?(?:backup|export)?[_-]?/i, "")
    .replace(/^bookmarks[_-]?/i, "")
    .trim();

  if (!base) {
    const rawName = String(filename || "")
      .replace(/^.*[\\/]/, "")
      .replace(/\.(json|html?|txt)$/i, "")
      .trim();
    return rawName.slice(0, 32) || "导入来源";
  }
  return base.slice(0, 32);
}

function createImportedTabRecord(raw, sourceLabel, idx, { reuseDecisions = true, validCategoryKeys = null } = {}) {
  const url = String(raw.url || raw.href || "").trim();
  const parts = extractUrlParts(url);
  const cleanUrl = normalizeUrl(url);
  const cleanSource = String(sourceLabel || raw.sourceLabel || "导入来源").trim() || "导入来源";

  let decision = null;
  if (reuseDecisions && raw.decision && typeof raw.decision === "object" && raw.decision.status === "done") {
    const fc = raw.decision.finalCategory;
    const isSpecial = fc === "__review__" || fc === "other";
    const isValidCat = !validCategoryKeys || isSpecial || validCategoryKeys.has(fc);
    if (isValidCat) {
      decision = structuredClone(raw.decision);
    }
  }

  importSeq += 1;
  const offline = structuredClone(raw.offline || {
    tabId: raw.chromeTabId ?? null, windowId: raw.windowId ?? null, groupId: raw.existingGroupId ?? null
  });
  return {
    offline, 
    ...(raw.ambiguousInput ? {ambiguousInput:true}:{}),
    ...(raw.subRetryNeeded ? {subRetryNeeded:true}:{}),
    ...(raw.retryNeeded ? {retryNeeded:true}:{}),
    ...(raw.archivedDecision ? {archivedDecision:structuredClone(raw.archivedDecision)} : {}),
    ...(raw.archivedCategories ? {archivedCategories:structuredClone(raw.archivedCategories)} : {}),
    ...(!decision && raw.decision ? {archivedDecision: structuredClone(raw.decision)} : {}),
    id: `imp_${Date.now().toString(36)}_${importSeq}_${idx}`,
    chromeTabId: null,
    windowId: null,
    windowIndex: Number.isFinite(raw.windowIndex) ? raw.windowIndex : 0,
    index: Number.isFinite(raw.index) ? raw.index : idx,
    pinned: raw.pinned === true,
    discarded: raw.discarded === true,
    title: String(raw.title || "").trim() || parts.domain || url,
    description: String(raw.description || raw.note || "").trim(),
    manualTags: Array.isArray(raw.manualTags)
      ? [...new Set(raw.manualTags.filter(n => typeof n === "string").map(n => n.trim()).filter(Boolean))]
      : [],
    url,
    cleanUrl,
    domain: parts.domain,
    path: parts.path,
    favIconUrl: sanitizeFavIconUrl(raw.favIconUrl),
    existingGroupId: -1,
    existingGroupTitle: String(raw.existingGroupTitle || raw.folderPath || "").trim(),
    existingGroupColor: String(raw.existingGroupColor || ""),
    sourceLabel: cleanSource,
    sources: [cleanSource],
    isExternal: true,
    isDuplicate: false,
    duplicateOfId: null,
    duplicateCount: 1,
    decision
  };
}

/**
 * 解析标准 Netscape Bookmark HTML（兼容 Chrome / Edge / Firefox / Safari / webss 导出文件）
 * 纯 JS 实现，不依赖 DOMParser，同时兼容浏览器与 Node.js 单测环境。
 */
export function parseNetscapeBookmarkHtml(
  htmlText,
  { sourceLabel = "书签导入", includeInternal = false, preserveRoots = false } = {}
) {
  const text = String(htmlText || "");
  if (!text.trim()) {
    throw new Error("HTML 书签文件内容为空");
  }

  const cleanSource = String(sourceLabel || "书签导入").trim() || "书签导入";
  const tokenRegex = /<H3\b[^>]*>([\s\S]*?)<\/H3>|<A\b([^>]*)>([\s\S]*?)<\/A>|<DL\b[^>]*>|<\/DL>/gi;

  const folderStack = [];
  let pendingFolderName = null;
  const tabs = [];
  let skippedCount = 0;

  let match;
  while ((match = tokenRegex.exec(text)) !== null) {
    const full = match[0];

    if (/^<H3\b/i.test(full)) {
      const folderText = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, "")).trim();
      pendingFolderName = folderText || null;
      continue;
    }

    if (/^<DL\b/i.test(full)) {
      if (pendingFolderName) {
        folderStack.push(pendingFolderName);
        pendingFolderName = null;
      } else {
        folderStack.push(null);
      }
      continue;
    }

    if (/^<\/DL>/i.test(full)) {
      if (folderStack.length > 0) {
        folderStack.pop();
      }
      pendingFolderName = null;
      continue;
    }

    if (/^<A\b/i.test(full)) {
      const attrs = match[2] || "";
      const titleRaw = match[3] || "";
      const hrefMatch = attrs.match(/\bHREF\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const url = decodeHtmlEntities(hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3] || "").trim();

      if (!isAllowedWebUrl(url, includeInternal)) {
        skippedCount += 1;
        continue;
      }

      const title = decodeHtmlEntities(titleRaw.replace(/<[^>]+>/g, "")).trim();
      const folderPath = folderStack
        .filter(Boolean)
        .filter((f, i) => preserveRoots || i > 0 || !/^(书签栏|其他书签|Bookmarks Bar|Bookmarks Menu|Other Bookmarks|Favorites Bar)$/i.test(f))
        .join(" / ");

      tabs.push(
        createImportedTabRecord(
          { title, url, folderPath, favIconUrl: attrs.match(/\bICON\s*=\s*["'](data:image\/[^"']+)["']/i)?.[1] },
          cleanSource,
          tabs.length,
          { reuseDecisions: false }
        )
      );
    }
  }

  if (tabs.length === 0) {
    throw new Error("未在书签 HTML 中解析到有效的网页链接");
  }

  return {
    format: "netscape_html",
    sourceLabel: cleanSource,
    tabs,
    skippedCount,
    categories: null
  };
}

// 同时接受扁平会话、Chrome/Edge 的 roots 和 Firefox 的 children/uri。
export function readBookmarkRows(parsed) {
  const rows = Array.isArray(parsed) ? parsed :
    [parsed?.tabs, parsed?.bookmarks, parsed?.items, parsed?.children].find(Array.isArray)
      || (parsed?.roots && typeof parsed.roots === "object" ? Object.values(parsed.roots) : null);
  if (!rows) return null;
  const result = [];
  const stack = rows.map(node => ({ node, path: "" })).reverse();
  while (stack.length) {
    const { node, path } = stack.pop();
    if (Array.isArray(node?.children)) {
      const next = [path, node.title || node.name].filter(Boolean).join(" / ");
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push({ node: node.children[i], path: next });
      }
    } else if (node && typeof node === "object") {
      result.push({
        ...node, url: node.url || node.href || node.uri,
        title: node.title || node.name, folderPath: node.folderPath || path
      });
    } else {
      result.push(null);
    }
  }
  return result;
}

/**
 * 解析 webss JSON 备份或通用书签/标签页 JSON
 */
export function parseImportedJson(
  jsonText,
  { sourceLabel = "", includeInternal = false, reuseDecisions = true, validCategoryKeys = null, targetCategories = null, fallbackSource = "" } = {}
) {
  let parsed;
  try {
    parsed = JSON.parse(String(jsonText || ""));
  } catch (err) {
    throw new Error(`JSON 格式解析失败：${err.message}`, { cause: err });
  }

  const rawItems = readBookmarkRows(parsed);
  const embeddedSource = String(parsed?.sourceLabel || parsed?.source || "").trim();
  const embeddedCategories = Array.isArray(parsed?.categories) ? parsed.categories : null;

  if (!Array.isArray(rawItems)) {
    throw new Error("JSON 中未找到书签树或标签页列表");
  }

  const effectiveSource =
    String(sourceLabel || "").trim() || embeddedSource || fallbackSource || "JSON导入";

  const tabs = [];
  let skippedCount = 0;
  const mismatch = embeddedCategories && targetCategories &&
    computeCategoriesFingerprint(embeddedCategories) !== computeCategoriesFingerprint(targetCategories);

  const tagNames = new Map((Array.isArray(parsed?.tags) ? parsed.tags : []).map(t => [t?.id, t?.name]));
  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i];
    if (!raw || raw.deletedAt || typeof raw !== "object") {
      skippedCount += 1;
      continue;
    }
    const url = String(raw.url || raw.href || "").trim();
    if (!isAllowedWebUrl(url, includeInternal)) {
      skippedCount += 1;
      continue;
    }

    if (Array.isArray(raw.tags) && !raw.manualTags) {
      raw.manualTags = raw.tags.map(id => tagNames.get(id)).filter(Boolean);
    }
    const itemSource =
      String(sourceLabel || "").trim() ||
      String(raw.sourceLabel || "").trim() ||
      effectiveSource;

    const item = createImportedTabRecord(raw, itemSource, tabs.length, {reuseDecisions, validCategoryKeys});
    const dec = item.decision;
    const path = dec?.finalCategoryPath || [dec?.finalCategory, dec?.finalSubcategory].filter(Boolean);
    if (dec && (mismatch || (!dec.manualOverride && (!Number.isFinite(dec.categoryConfidence) ||
        dec.categoryConfidence < 0 || dec.categoryConfidence > 1)) ||
        (targetCategories && dec.finalCategory !== "__review__" &&
         (path[0] !== dec.finalCategory || !findCategoryNodeByPath(targetCategories,path))))) {
      item.archivedDecision = dec;
      item.decision = null;
    }
    if (item.archivedDecision && embeddedCategories && !item.archivedCategories) {
      const branch = embeddedCategories.find(c => c.key === item.archivedDecision.finalCategory);
      if (branch) item.archivedCategories = [branch];
    }
    tabs.push(item);
  }

  if (tabs.length === 0) {
    throw new Error("JSON 文件中没有可导入的有效网页链接");
  }

  return {
    format: "webss_json",
    sourceLabel: effectiveSource,
    tabs,
    skippedCount,
    categories: embeddedCategories
  };
}

/**
 * 自动识别文件类型（JSON 或 Netscape Bookmark HTML）并解析
 */
export function parseImportFileContent(filename, content, options = {}) {
  const lower = String(filename || "").toLowerCase();
  const trimmed = String(content || "").trimStart();
  const inferred = inferSourceLabelFromFilename(filename);

  const isHtml =
    lower.endsWith(".html") ||
    lower.endsWith(".htm") ||
    /^<!DOCTYPE\s+NETSCAPE-Bookmark|^<HTML|^<DL|^<META/i.test(trimmed);

  if (isHtml) {
    return parseNetscapeBookmarkHtml(content, {
      ...options,
      sourceLabel: options.sourceLabel || inferred
    });
  }

  return parseImportedJson(content, {
    ...options,
    fallbackSource: inferred
  });
}

/**
 * 全量重算去重关系与多来源标签集合：
 * - 同一 cleanUrl 优先保留当前浏览器实时标签页（!isExternal）为主记录，其次保留已有决策的主记录
 * - 自动把所有命中该 cleanUrl 的来源标签汇总至 primary.sources，副本自动继承主记录决策
 */
export function recomputeDuplicatesAndSources(tabs) {
  // 兼容旧版 v2.0 数据：补齐缺失的 sourceLabel / sources / isExternal 字段
  for (const t of tabs) {
    if (!t.sourceLabel) {
      t.sourceLabel = t.isExternal ? "导入来源" : "Chrome-当前";
    }
    if (typeof t.isExternal !== "boolean") {
      t.isExternal = t.chromeTabId == null;
    }
    if (t.url) t.cleanUrl = normalizeUrl(t.url);
    t.isDuplicate = false;
    t.duplicateOfId = null;
    t.duplicateCount = 1;
    t.sources = [t.sourceLabel];
  }

  // 按 cleanUrl 分组
  const groups = new Map();
  for (const t of tabs) {
    if (!groups.has(t.cleanUrl)) {
      groups.set(t.cleanUrl, []);
    }
    groups.get(t.cleanUrl).push(t);
  }

  let duplicateCount = 0;

  for (const list of groups.values()) {
    // 选出最优主记录：优先实时标签页 > 已有分类决策 > 首次出现
    let primary = list[0];
    for (const candidate of list) {
      const candLive = !candidate.isExternal;
      const primLive = !primary.isExternal;
      if (candLive && !primLive) {
        primary = candidate;
        continue;
      }
      if (candLive === primLive) {
        const candDone = candidate.decision?.status === "done";
        const primDone = primary.decision?.status === "done";
        if (candDone && !primDone && !candidate.decision.manualOverride) {
          primary = candidate;
        }
      }
    }

    // 汇总该网址出现过的所有来源标签 & 已有最优决策
    const sourceSet = new Set();
    let bestDecision = primary.decision || null;
    for (const item of list) {
      sourceSet.add(item.sourceLabel);
      if (!primary.archivedDecision && !bestDecision && !item.decision?.manualOverride && item.decision?.status === "done") {
        bestDecision = structuredClone(item.decision);
      }
    }

    const mergedSources = [...sourceSet];
    primary.isDuplicate = false;
    primary.duplicateOfId = null;
    primary.duplicateCount = list.length;
    primary.sources = mergedSources;
    if (bestDecision) {
      primary.decision = bestDecision;
    }

    for (const item of list) {
      if (item === primary) continue;
      item.isDuplicate = true;
      item.duplicateOfId = primary.id;
      item.duplicateCount = 1;
      item.sources = mergedSources;
      if (primary.decision && !item.decision && !item.archivedDecision && !primary.decision.manualOverride) {
        item.decision = structuredClone(primary.decision);
      }
      duplicateCount += 1;
    }
  }

  return {
    totalCount: tabs.length,
    uniqueCount: tabs.length - duplicateCount,
    duplicateCount,
    sourceStats: getSourceStats(tabs)
  };
}

/**
 * 统计每个来源浏览器/Profile 的标签页数量（含唯一数与是否外部导入）
 */
export function getSourceStats(tabs) {
  const map = new Map();
  for (const t of tabs) {
    const label = t.sourceLabel || (t.isExternal ? "导入来源" : "Chrome-当前");
    if (!map.has(label)) {
      map.set(label, {
        label,
        total: 0,
        uniqueHit: 0,
        isExternal: Boolean(t.isExternal)
      });
    }
    const stat = map.get(label);
    stat.total += 1;
    if (!t.isExternal) stat.isExternal = false;
  }

  // 统计唯一网址中覆盖到该来源的条数
  for (const t of tabs) {
    if (t.isDuplicate) continue;
    const srcs = Array.isArray(t.sources) && t.sources.length > 0 ? t.sources : [t.sourceLabel || "Chrome-当前"];
    for (const s of srcs) {
      if (map.has(s)) {
        map.get(s).uniqueHit += 1;
      }
    }
  }

  return [...map.values()];
}

/**
 * 合并新一批导入标签页到现有集合，返回合并后的新数组与统计信息
 */
export function mergeTabCollections(existingTabs, incomingTabs) {
  const prevUniqueUrls = new Set(existingTabs.map((t) => t.cleanUrl));
  let newUniqueAdded = 0;
  let crossDuplicateCount = 0;

  const seenIncoming = new Set();
  for (const t of incomingTabs) {
    if (prevUniqueUrls.has(t.cleanUrl) || seenIncoming.has(t.cleanUrl)) {
      crossDuplicateCount += 1;
    } else {
      newUniqueAdded += 1;
      seenIncoming.add(t.cleanUrl);
    }
  }

  const merged = [...existingTabs, ...incomingTabs];
  const stats = recomputeDuplicatesAndSources(merged);

  return {
    tabs: merged,
    addedTotal: incomingTabs.length,
    newUniqueAdded,
    crossDuplicateCount,
    ...stats
  };
}

/**
 * 按来源标签移除对应导入来源的标签页，并重算去重与来源聚合
 */
export function removeTabsBySource(tabs, sourceLabel) {
  const remaining = tabs.filter((t) => (t.sourceLabel || "Chrome-当前") !== sourceLabel);
  const stats = recomputeDuplicatesAndSources(remaining);
  return {
    tabs: remaining,
    removedCount: tabs.length - remaining.length,
    ...stats
  };
}
