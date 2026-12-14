// Chrome 全窗口标签页扫描器：只读采集、绝不唤醒休眠标签页、绝不关闭任何页面

const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "fbclid",
  "fb_action_ids",
  "gclid",
  "msclkid",
  "yclid",
  "igshid",
  "mc_cid",
  "mc_eid",
  "_hsenc",
  "_hsmi",
  "spm",
  "spm_id_from",
  "vd_source",
  "utm_content_id"
]);

/**
 * 过滤并清洗站点图标地址（拦截 chrome:// 等导致扩展控制台报错的受限协议）
 */
export function sanitizeFavIconUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  return /^(https?:\/\/|data:image\/)/i.test(s) ? s : "";
}

/**
 * 规范化 URL，用于识别重复标签页（仅移除跟踪参数，保留路径、查询顺序和路由）
 */
export function normalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const params = [...u.searchParams.entries()]
      .filter(([k]) => !TRACKING_PARAMS.has(k.toLowerCase()));

    u.search = "";
    for (const [k, v] of params) {
      u.searchParams.append(k, v);
    }

    const pathname = u.pathname || "/";
    // 保留非空 hash（部分单页应用靠 hash 区分路由）
    const hash = u.hash && u.hash !== "#" ? u.hash : "";
    return `${u.protocol}//${u.hostname.toLowerCase()}${u.port ? ":" + u.port : ""}${pathname}${u.search}${hash}`;
  } catch {
    return rawUrl || "";
  }
}

export function extractUrlParts(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return {
      protocol: u.protocol,
      domain: u.hostname.toLowerCase(),
      path: `${u.pathname}${u.search}`
    };
  } catch {
    return { protocol: "", domain: "", path: "" };
  }
}

export function isSystemOrInternalUrl(url) {
  if (!url) return true;
  return /^(chrome|chrome-extension|edge|brave|about|devtools|view-source|chrome-search):/i.test(
    url
  );
}

/**
 * 扫描当前 Chrome 所有窗口中的全部标签页
 */
export async function scanAllChromeTabs({ includeInternal = false, sourceLabel = "Chrome-当前" } = {}) {
  const selfUrl = chrome.runtime.getURL("dashboard.html");
  const cleanSource = String(sourceLabel || "Chrome-当前").trim() || "Chrome-当前";

  const [rawTabs, rawGroups] = await Promise.all([
    chrome.tabs.query({}),
    chrome.tabGroups ? chrome.tabGroups.query({}).catch(() => []) : Promise.resolve([])
  ]);

  const groupMap = new Map();
  for (const g of rawGroups) {
    groupMap.set(g.id, {
      id: g.id,
      title: g.title || "",
      color: g.color || "grey"
    });
  }

  // 记录窗口编号（按出现顺序映射为 窗口 1、窗口 2... 方便阅读）
  const windowIndexMap = new Map();
  let windowCounter = 0;

  const scannedTabs = [];
  let skippedInternalCount = 0;

  for (const t of rawTabs) {
    const url = t.url || t.pendingUrl || "";
    if (!url || url.startsWith(selfUrl)) continue;

    if (!includeInternal && isSystemOrInternalUrl(url)) {
      skippedInternalCount += 1;
      continue;
    }

    if (!windowIndexMap.has(t.windowId)) {
      windowCounter += 1;
      windowIndexMap.set(t.windowId, windowCounter);
    }

    const parts = extractUrlParts(url);
    const cleanUrl = normalizeUrl(url);
    const groupInfo = t.groupId && t.groupId !== -1 ? groupMap.get(t.groupId) : null;

    scannedTabs.push({
      id: `tab_${t.id}_${Date.now()}`,
      chromeTabId: t.id,
      windowId: t.windowId,
      windowIndex: windowIndexMap.get(t.windowId),
      index: t.index,
      pinned: Boolean(t.pinned),
      discarded: Boolean(t.discarded),
      title: String(t.title || "").trim() || parts.domain || url,
      url,
      cleanUrl,
      domain: parts.domain,
      path: parts.path,
      favIconUrl: sanitizeFavIconUrl(t.favIconUrl),
      existingGroupId: t.groupId ?? -1,
      existingGroupTitle: groupInfo?.title || "",
      existingGroupColor: groupInfo?.color || "",
      sourceLabel: cleanSource,
      sources: [cleanSource],
      isExternal: false,
      isDuplicate: false,
      duplicateOfId: null,
      duplicateCount: 1,
      // 决策结果占位
      decision: null
    });
  }

  // 检测重复 URL（保留第一个作为主记录，后续标记为重复，分类时无需重复消费 API 额度）
  const firstByCleanUrl = new Map();
  let duplicateTabCount = 0;

  for (const item of scannedTabs) {
    if (firstByCleanUrl.has(item.cleanUrl)) {
      const primary = firstByCleanUrl.get(item.cleanUrl);
      item.isDuplicate = true;
      item.duplicateOfId = primary.id;
      primary.duplicateCount += 1;
      duplicateTabCount += 1;
    } else {
      firstByCleanUrl.set(item.cleanUrl, item);
    }
  }

  return {
    scannedAt: new Date().toISOString(),
    sourceLabel: cleanSource,
    windowCount: windowCounter,
    totalScanned: scannedTabs.length,
    uniqueCount: scannedTabs.length - duplicateTabCount,
    duplicateCount: duplicateTabCount,
    skippedInternalCount,
    tabs: scannedTabs
  };
}
