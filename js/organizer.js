// 整理输出器：
// 1. 一键写入 Chrome 书签（新建带时间戳的独立根目录，绝不改动原有书签）
// 2. 一键按分类创建 Chrome 标签页分组（Tab Groups）
// 3. 导出标准 Netscape Bookmark HTML（可直接导入 Chrome/Edge/Firefox/Safari）
// 4. 导出 Markdown 梳理报告 / JSON 完整备份

import { VALUE_LABELS } from "./decisions-api.js";

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(
    date.getHours()
  )}${pad(date.getMinutes())}`;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 将已分类的标签页按最终目录分组并按留存价值降序排序
 */
export function groupTabsByFinalCategory(tabs, categories, { deduplicate = true } = {}) {
  const catMap = new Map();
  for (const c of categories) {
    catMap.set(c.key, c);
  }

  const buckets = new Map();
  const seenUrls = new Set();

  for (const tab of tabs) {
    if (deduplicate && seenUrls.has(tab.cleanUrl)) {
      continue;
    }
    seenUrls.add(tab.cleanUrl);

    const key = tab.decision?.finalCategory || "__unclassified__";
    if (!buckets.has(key)) {
      buckets.set(key, []);
    }
    buckets.get(key).push(tab);
  }

  // 每个目录内部按留存价值 score 降序、置信度降序排列
  for (const list of buckets.values()) {
    list.sort((a, b) => {
      const sa = a.decision?.valueScore ?? -1;
      const sb = b.decision?.valueScore ?? -1;
      if (sb !== sa) return sb - sa;
      return (b.decision?.categoryConfidence ?? 0) - (a.decision?.categoryConfidence ?? 0);
    });
  }

  // 输出有序分组列表：正常目录在前，待人工确认/未分类在后
  const ordered = [];
  for (const c of categories) {
    if (c.key === "other") continue;
    const list = buckets.get(c.key);
    if (list && list.length > 0) {
      ordered.push({
        key: c.key,
        label: c.label,
        color: c.color || "blue",
        tabs: list
      });
    }
  }

  if (buckets.has("other") && buckets.get("other").length > 0) {
    const otherCat = catMap.get("other");
    ordered.push({
      key: "other",
      label: otherCat?.label || "其他 / 暂未归类",
      color: "grey",
      tabs: buckets.get("other")
    });
  }

  if (buckets.has("__review__") && buckets.get("__review__").length > 0) {
    ordered.push({
      key: "__review__",
      label: "待人工确认（低置信度）",
      color: "orange",
      tabs: buckets.get("__review__")
    });
  }

  if (buckets.has("__unclassified__") && buckets.get("__unclassified__").length > 0) {
    ordered.push({
      key: "__unclassified__",
      label: "尚未分类",
      color: "grey",
      tabs: buckets.get("__unclassified__")
    });
  }

  return ordered;
}

/**
 * 一键保存到 Chrome 书签（新建独立时间戳根目录，零覆盖风险）
 */
export async function saveToChromeBookmarks(
  tabs,
  categories,
  { parentId = "1", rootFolderName = "", deduplicate = true, includeLowValue = true } = {}
) {
  const filteredTabs = includeLowValue
    ? tabs
    : tabs.filter((t) => !t.decision?.likelyTemporary);

  const groups = groupTabsByFinalCategory(filteredTabs, categories, { deduplicate });
  const folderTitle = rootFolderName.trim() || `AI标签页整理_${formatTimestamp()}`;

  // parentId: "1" 通常是书签栏，"2" 通常是其他书签；如果不存在则回退到根节点第一个有效目录
  let targetParentId = parentId;
  try {
    await chrome.bookmarks.get(targetParentId);
  } catch {
    const tree = await chrome.bookmarks.getTree();
    targetParentId = tree?.[0]?.children?.[0]?.id || "1";
  }

  const rootNode = await chrome.bookmarks.create({
    parentId: targetParentId,
    title: folderTitle
  });

  let createdFolders = 0;
  let createdBookmarks = 0;

  for (const group of groups) {
    const subFolder = await chrome.bookmarks.create({
      parentId: rootNode.id,
      title: `${group.label} (${group.tabs.length})`
    });
    createdFolders += 1;

    for (const tab of group.tabs) {
      const valueTag =
        tab.decision && tab.decision.valueLevel === 3 ? "★ " : "";
      await chrome.bookmarks.create({
        parentId: subFolder.id,
        title: `${valueTag}${tab.title || tab.url}`,
        url: tab.url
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

/**
 * 一键在 Chrome 中按分类创建标签页分组（Tab Groups，按窗口分别分组）
 */
export async function applyChromeTabGroups(tabs, categories, { collapseGroups = false } = {}) {
  if (!chrome.tabs.group || !chrome.tabGroups?.update) {
    throw new Error("当前浏览器版本不支持 Tab Groups API");
  }

  // 查询当前依然存活的标签页，避免操作已被用户手动关闭的标签页
  const liveTabs = await chrome.tabs.query({});
  const liveMap = new Map(liveTabs.map((t) => [t.id, t]));

  const catMap = new Map(categories.map((c) => [c.key, c]));

  // 按 windowId -> categoryKey 归组（固定标签页 pinned 不能加入 tabGroup，自动跳过）
  const byWindow = new Map();
  let skippedPinned = 0;
  let skippedClosed = 0;

  for (const item of tabs) {
    const live = liveMap.get(item.chromeTabId);
    if (!live) {
      skippedClosed += 1;
      continue;
    }
    if (live.pinned) {
      skippedPinned += 1;
      continue;
    }

    const catKey = item.decision?.finalCategory || "__unclassified__";
    if (catKey === "__unclassified__") continue;

    if (!byWindow.has(live.windowId)) {
      byWindow.set(live.windowId, new Map());
    }
    const winGroups = byWindow.get(live.windowId);
    if (!winGroups.has(catKey)) {
      winGroups.set(catKey, []);
    }
    winGroups.get(catKey).push(live.id);
  }

  let groupedTabsCount = 0;
  let createdGroupsCount = 0;

  for (const [windowId, winGroups] of byWindow.entries()) {
    for (const [catKey, tabIds] of winGroups.entries()) {
      if (tabIds.length === 0) continue;

      const catInfo = catMap.get(catKey);
      const title =
        catKey === "__review__"
          ? "待确认"
          : catInfo?.label || "未分类";
      const color =
        catKey === "__review__"
          ? "orange"
          : catInfo?.color || "blue";

      const groupId = await chrome.tabs.group({
        createProperties: { windowId },
        tabIds
      });
      await chrome.tabGroups.update(groupId, {
        title,
        color,
        collapsed: collapseGroups
      });

      groupedTabsCount += tabIds.length;
      createdGroupsCount += 1;
    }
  }

  return {
    groupedTabsCount,
    createdGroupsCount,
    skippedPinned,
    skippedClosed
  };
}

/**
 * 仅关闭完全重复的标签页（保留每个 URL 的第一个主标签页，严格由用户主动确认触发）
 */
export async function closeDuplicateTabs(tabs) {
  const liveTabs = await chrome.tabs.query({});
  const liveSet = new Set(liveTabs.map((t) => t.id));

  const toClose = tabs
    .filter((t) => t.isDuplicate && !t.pinned && liveSet.has(t.chromeTabId))
    .map((t) => t.chromeTabId);

  if (toClose.length > 0) {
    await chrome.tabs.remove(toClose);
  }
  return toClose.length;
}

/**
 * 导出标准 Netscape Bookmark HTML（可直接导入 Chrome / Edge / Firefox / Safari）
 */
export function buildNetscapeBookmarkHtml(tabs, categories, { deduplicate = true } = {}) {
  const groups = groupTabsByFinalCategory(tabs, categories, { deduplicate });
  const nowSec = Math.floor(Date.now() / 1000);
  const rootTitle = `AI标签页整理_${formatTimestamp()}`;

  const lines = [
    "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
    "<!-- Generated by Gemini Decision 标签页智能整理器 -->",
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    "<TITLE>Bookmarks</TITLE>",
    "<H1>Bookmarks</H1>",
    "<DL><p>",
    `    <DT><H3 ADD_DATE="${nowSec}" LAST_MODIFIED="${nowSec}">${escapeHtml(rootTitle)}</H3>`,
    "    <DL><p>"
  ];

  for (const group of groups) {
    lines.push(
      `        <DT><H3 ADD_DATE="${nowSec}" LAST_MODIFIED="${nowSec}">${escapeHtml(
        `${group.label} (${group.tabs.length})`
      )}</H3>`
    );
    lines.push("        <DL><p>");
    for (const tab of group.tabs) {
      const star = tab.decision?.valueLevel === 3 ? "★ " : "";
      lines.push(
        `            <DT><A HREF="${escapeHtml(tab.url)}" ADD_DATE="${nowSec}">${escapeHtml(
          `${star}${tab.title || tab.url}`
        )}</A>`
      );
    }
    lines.push("        </DL><p>");
  }

  lines.push("    </DL><p>");
  lines.push("</DL><p>");
  return lines.join("\n");
}

/**
 * 导出 Markdown 梳理报告
 */
export function buildMarkdownReport(tabs, categories, { deduplicate = true } = {}) {
  const groups = groupTabsByFinalCategory(tabs, categories, { deduplicate });
  const lines = [
    `# Chrome 标签页 AI 梳理报告 (${formatTimestamp()})`,
    "",
    `- 扫描总标签页：${tabs.length}`,
    `- 导出条目数（${deduplicate ? "已去重" : "含重复"}）：${groups.reduce(
      (sum, g) => sum + g.tabs.length,
      0
    )}`,
    `- 分类引擎：Google Gemini Decisions API (\`gemini-decision-1\`)`,
    ""
  ];

  for (const group of groups) {
    lines.push(`## ${group.label} (${group.tabs.length})`);
    lines.push("");
    for (const tab of group.tabs) {
      const conf =
        tab.decision?.categoryConfidence != null
          ? `${Math.round(tab.decision.categoryConfidence * 100)}%`
          : "-";
      const val =
        tab.decision?.valueLevel != null ? VALUE_LABELS[tab.decision.valueLevel] : "-";
      const safeTitle = (tab.title || tab.url).replace(/[\[\]]/g, " ");
      lines.push(`- [${safeTitle}](${tab.url}) — 置信度 \`${conf}\` · 价值 \`${val}\``);
    }
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * 触发浏览器下载本地文件
 */
export function downloadTextFile(filename, content, mimeType = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
