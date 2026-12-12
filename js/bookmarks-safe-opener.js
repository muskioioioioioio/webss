// webss 书签零崩溃安全打开控制模块
// 核心守则：
// - 单击书签：立即后台单开 1 页（不限次数、零弹窗拦截）
// - 批量 / 整组打开：代码层死锁单次上限 20 页，逐条错峰 300ms 后台打开，并自动折叠收进 Chrome 标签组

import {
  HARD_MAX_BATCH_OPEN,
  isSafeHttpUrl,
  mapHexToChromeTabGroupColor
} from "./bookmarks-store.js";

export const DEFAULT_OPEN_DELAY_MS = 300;

export function classifyOpenTier(count) {
  const n = Number(count) || 0;
  if (n <= 0) return "empty";
  if (n <= 5) return "safe";
  if (n <= 15) return "warn";
  return "blocked";
}

export function computeBatchSlice(items, offset = 0, batchSize = 5) {
  const list = Array.isArray(items) ? items : [];
  const total = list.length;
  const safeSize = Math.min(Math.max(1, Math.floor(Number(batchSize) || 5)), HARD_MAX_BATCH_OPEN);
  if (total === 0) {
    return {
      slice: [],
      startIndex: 0,
      endIndex: 0,
      nextOffset: 0,
      total: 0,
      remainingAfter: 0,
      batchNo: 1,
      totalBatches: 1,
      isWrapped: false
    };
  }

  let safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  let isWrapped = false;
  if (safeOffset >= total) {
    safeOffset = 0;
    isWrapped = true;
  }

  const slice = list.slice(safeOffset, safeOffset + safeSize);
  const startIndex = safeOffset;
  const endIndex = safeOffset + slice.length;
  const nextOffset = endIndex >= total ? 0 : endIndex;

  return {
    slice,
    startIndex,
    endIndex,
    nextOffset,
    total,
    remainingAfter: Math.max(0, total - endIndex),
    batchNo: Math.floor(safeOffset / safeSize) + 1,
    totalBatches: Math.ceil(total / safeSize),
    isWrapped
  };
}

function waitDelay(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    const cleanup = () => {
      signal?.removeEventListener?.("abort", onAbort);
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/**
 * 自由单开：每次仅打开 1 个网页，完全不限制次数、零弹框拦截
 */
export async function openSingleBookmark(rawUrl, chromeApi = globalThis.chrome) {
  const url = String(rawUrl || "").trim();
  if (!isSafeHttpUrl(url)) {
    throw new Error("不支持打开非网页协议链接（仅允许 http / https）");
  }

  if (chromeApi?.tabs?.create) {
    const tab = await chromeApi.tabs.create({ url, active: false });
    return { opened: true, mode: "chrome_tab", tabId: tab?.id ?? null };
  }

  if (typeof window !== "undefined" && typeof window.open === "function") {
    window.open(url, "_blank", "noopener,noreferrer");
    return { opened: true, mode: "window_open", tabId: null };
  }

  throw new Error("当前环境无法打开新标签页");
}

/**
 * 安全错峰批量打开书签（代码级硬上限锁死 <= 20 条）并自动折叠为 Chrome 彩色标签组
 */
export async function openBookmarkGroupSafely(
  items,
  {
    title = "书签组",
    colorHex = "#007AFF",
    collapseGroup = true,
    delayMs = DEFAULT_OPEN_DELAY_MS,
    maxCap = HARD_MAX_BATCH_OPEN,
    onProgress = null,
    signal = null
  } = {},
  chromeApi = globalThis.chrome
) {
  const rawList = Array.isArray(items) ? items : [];
  const validItems = [];
  let skippedCount = 0;

  for (const item of rawList) {
    const url = typeof item === "string" ? item : item?.url;
    if (isSafeHttpUrl(url)) {
      validItems.push({ url: String(url).trim(), title: item?.title || "" });
    } else {
      skippedCount += 1;
    }
  }

  const effectiveCap = Math.min(
    Math.max(1, Math.floor(Number(maxCap) || HARD_MAX_BATCH_OPEN)),
    HARD_MAX_BATCH_OPEN
  );
  const cappedFrom = validItems.length > effectiveCap ? validItems.length : 0;
  const queue = validItems.slice(0, effectiveCap);

  if (queue.length === 0) {
    return {
      openedCount: 0,
      skippedCount,
      cappedFrom,
      groupId: null,
      collapsed: false,
      aborted: false
    };
  }

  const hasChromeTabs = Boolean(chromeApi?.tabs?.create);
  const createdTabIds = [];
  let openedCount = 0;
  let aborted = Boolean(signal?.aborted);

  for (let i = 0; i < queue.length; i += 1) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }

    const entry = queue[i];
    if (hasChromeTabs) {
      try {
        const created = await chromeApi.tabs.create({ url: entry.url, active: false });
        if (created?.id != null) createdTabIds.push(created.id);
        openedCount += 1;
      } catch {
        skippedCount += 1;
      }
    } else if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(entry.url, "_blank", "noopener,noreferrer");
      openedCount += 1;
    }

    if (typeof onProgress === "function") {
      onProgress({ opened: openedCount, total: queue.length });
    }

    if (i < queue.length - 1 && delayMs > 0) {
      await waitDelay(delayMs, signal);
      if (signal?.aborted) {
        aborted = true;
        break;
      }
    }
  }

  let groupId = null;
  let collapsed = false;
  if (
    collapseGroup &&
    createdTabIds.length > 0 &&
    typeof chromeApi?.tabs?.group === "function"
  ) {
    try {
      groupId = await chromeApi.tabs.group({ tabIds: createdTabIds });
      if (typeof chromeApi?.tabGroups?.update === "function" && groupId != null) {
        await chromeApi.tabGroups.update(groupId, {
          title: String(title || "书签组").trim().slice(0, 48),
          color: mapHexToChromeTabGroupColor(colorHex),
          collapsed: true
        });
        collapsed = true;
      }
    } catch {
      // 个别窗口不支持标签组或用户及时关闭了窗口时静默降级，已打开的标签页不受影响
    }
  }

  return {
    openedCount,
    skippedCount,
    cappedFrom,
    groupId,
    collapsed,
    aborted
  };
}

/**
 * 为「添加书签 -> 一键抓取当前网页」寻找最近正在浏览的普通网页标签
 */
export async function fetchCurrentActiveWebTab(chromeApi = globalThis.chrome) {
  if (!chromeApi?.tabs?.query) return null;

  try {
    const activeInWindow = await chromeApi.tabs.query({
      active: true,
      lastFocusedWindow: true
    });
    const firstValid = (activeInWindow || []).find((t) =>
      isSafeHttpUrl(t?.url || t?.pendingUrl || "")
    );
    if (firstValid) {
      const url = String(firstValid.url || firstValid.pendingUrl).trim();
      return { title: String(firstValid.title || "").trim() || url, url };
    }

    const allTabs = await chromeApi.tabs.query({});
    const candidates = (allTabs || [])
      .filter((t) => isSafeHttpUrl(t?.url || t?.pendingUrl || ""))
      .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));

    if (candidates.length > 0) {
      const top = candidates[0];
      const url = String(top.url || top.pendingUrl).trim();
      return { title: String(top.title || "").trim() || url, url };
    }
  } catch {
    return null;
  }
  return null;
}
