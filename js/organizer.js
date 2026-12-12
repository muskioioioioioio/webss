// 整理输出器：
// 1. 一键写入 Chrome 书签（新建带时间戳的独立根目录，绝不改动原有书签）
// 2. 一键按分类创建 Chrome 标签页分组（Tab Groups）
// 3. 导出标准 Netscape Bookmark HTML（可直接导入 Chrome/Edge/Firefox/Safari）
// 4. 导出 Markdown 梳理报告 / JSON 完整备份

import { resolveEffectiveCategoryKey } from "./categories.js";
import { VALUE_LABELS } from "./decisions-api.js";
import { normalizeUrl } from "./scanner.js";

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

function sortTabsByValueAndConf(list) {
  list.sort((a, b) => {
    const sa = a.decision?.valueScore ?? -1;
    const sb = b.decision?.valueScore ?? -1;
    if (sb !== sa) return sb - sa;
    return (b.decision?.categoryConfidence ?? 0) - (a.decision?.categoryConfidence ?? 0);
  });
}

function getTabSourcesList(tab) {
  if (Array.isArray(tab.sources) && tab.sources.length > 0) {
    return tab.sources;
  }
  return tab.sourceLabel ? [tab.sourceLabel] : [];
}

function formatBookmarkTitle(tab, { includeSourceTag = false } = {}) {
  const star = tab.decision && tab.decision.valueLevel === 3 ? "★ " : "";
  const sources = getTabSourcesList(tab);
  const srcPrefix = includeSourceTag && sources.length > 0 ? `[${sources.join(" / ")}] ` : "";
  return `${star}${srcPrefix}${tab.title || tab.url}`;
}

/**
 * 构建某一级分类下的二级子目录分组（若该分类尚未拆分或无任何二级归属则返回空数组）
 */
function buildSubgroupsForCategory(cat, list) {
  const children = Array.isArray(cat?.children) ? cat.children : [];
  if (children.length === 0) return [];

  const hasAnySub = list.some((t) => Boolean(t.decision?.finalSubcategory));
  if (!hasAnySub) return [];

  const validSubKeys = new Set(children.map((s) => s.key));
  const subBuckets = new Map();

  for (const tab of list) {
    const rawSub = tab.decision?.finalSubcategory;
    let targetKey = "__unsplit__";
    if (rawSub && validSubKeys.has(rawSub)) {
      targetKey = rawSub;
    } else if (rawSub) {
      targetKey = validSubKeys.has("other") ? "other" : "__unsplit__";
    }
    if (!subBuckets.has(targetKey)) {
      subBuckets.set(targetKey, []);
    }
    subBuckets.get(targetKey).push(tab);
  }

  for (const subList of subBuckets.values()) {
    sortTabsByValueAndConf(subList);
  }

  const subgroups = [];
  for (const sub of children) {
    if (sub.key === "other") continue;
    const subList = subBuckets.get(sub.key);
    if (subList && subList.length > 0) {
      subgroups.push({
        key: sub.key,
        label: sub.label,
        tabs: subList
      });
    }
  }

  if (subBuckets.has("other") && subBuckets.get("other").length > 0) {
    const otherSub = children.find((s) => s.key === "other");
    subgroups.push({
      key: "other",
      label: otherSub?.label || "其他 / 综合",
      tabs: subBuckets.get("other")
    });
  }

  if (subBuckets.has("__unsplit__") && subBuckets.get("__unsplit__").length > 0) {
    subgroups.push({
      key: "__unsplit__",
      label: "待细分",
      tabs: subBuckets.get("__unsplit__")
    });
  }

  return subgroups;
}

/**
 * 将已分类的标签页按最终目录分组（支持三级树：根目录 -> 一级目录 -> 二级子目录），并按留存价值降序排序
 */
export function groupTabsByFinalCategory(
  tabs,
  categories,
  { deduplicate = true, includeLowValue = true } = {}
) {
  const catMap = new Map();
  for (const c of categories) {
    catMap.set(c.key, c);
  }

  const buckets = new Map();
  const seenUrls = new Set();

  for (const tab of tabs) {
    if (!includeLowValue && tab.decision?.likelyTemporary) {
      continue;
    }
    const dedupKey = tab.cleanUrl || normalizeUrl(tab.url);
    if (deduplicate && seenUrls.has(dedupKey)) {
      continue;
    }
    seenUrls.add(dedupKey);

    const key = resolveEffectiveCategoryKey(tab.decision, catMap);
    if (!buckets.has(key)) {
      buckets.set(key, []);
    }
    buckets.get(key).push(tab);
  }

  // 每个目录内部按留存价值 score 降序、置信度降序排列
  for (const list of buckets.values()) {
    sortTabsByValueAndConf(list);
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
        tabs: list,
        subgroups: buildSubgroupsForCategory(c, list)
      });
    }
  }

  if (buckets.has("other") && buckets.get("other").length > 0) {
    const otherCat = catMap.get("other");
    ordered.push({
      key: "other",
      label: otherCat?.label || "其他 / 暂未归类",
      color: "grey",
      tabs: buckets.get("other"),
      subgroups: []
    });
  }

  if (buckets.has("__review__") && buckets.get("__review__").length > 0) {
    ordered.push({
      key: "__review__",
      label: "待人工确认（低置信度）",
      color: "orange",
      tabs: buckets.get("__review__"),
      subgroups: []
    });
  }

  if (buckets.has("__unclassified__") && buckets.get("__unclassified__").length > 0) {
    ordered.push({
      key: "__unclassified__",
      label: "尚未分类",
      color: "grey",
      tabs: buckets.get("__unclassified__"),
      subgroups: []
    });
  }

  return ordered;
}

/**
 * 一键保存到 Chrome 书签（新建独立时间戳根目录，自动支持一级/二级三层树结构，零覆盖风险）
 */
export async function saveToChromeBookmarks(
  tabs,
  categories,
  {
    parentId = "1",
    rootFolderName = "",
    deduplicate = true,
    includeLowValue = true,
    includeSourceTag = false
  } = {}
) {
  if (typeof chrome === "undefined" || !chrome?.bookmarks?.create) {
    throw new Error("当前环境不支持 Chrome Bookmarks API");
  }

  const groups = groupTabsByFinalCategory(tabs, categories, { deduplicate, includeLowValue });
  if (groups.length === 0) {
    throw new Error("没有符合条件的可保存网页（请检查是否全被「跳过临时页」过滤）");
  }
  const folderTitle = rootFolderName.trim() || `webss_标签页整理_${formatTimestamp()}`;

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
  let createdSubFolders = 0;
  let createdBookmarks = 0;

  for (const group of groups) {
    const catFolder = await chrome.bookmarks.create({
      parentId: rootNode.id,
      title: `${group.label} (${group.tabs.length})`
    });
    createdFolders += 1;

    if (group.subgroups && group.subgroups.length > 0) {
      for (const sub of group.subgroups) {
        const subFolder = await chrome.bookmarks.create({
          parentId: catFolder.id,
          title: `${sub.label} (${sub.tabs.length})`
        });
        createdSubFolders += 1;

        for (const tab of sub.tabs) {
          await chrome.bookmarks.create({
            parentId: subFolder.id,
            title: formatBookmarkTitle(tab, { includeSourceTag }),
            url: tab.url
          });
          createdBookmarks += 1;
        }
      }
    } else {
      for (const tab of group.tabs) {
        await chrome.bookmarks.create({
          parentId: catFolder.id,
          title: formatBookmarkTitle(tab, { includeSourceTag }),
          url: tab.url
        });
        createdBookmarks += 1;
      }
    }
  }

  return {
    rootFolderId: rootNode.id,
    rootFolderTitle: folderTitle,
    createdFolders,
    createdSubFolders,
    createdBookmarks
  };
}

/**
 * 一键在 Chrome 中按分类创建标签页分组（Tab Groups，按窗口分别分组；外部导入项自动跳过）
 */
export async function applyChromeTabGroups(tabs, categories, { collapseGroups = false } = {}) {
  if (typeof chrome === "undefined" || !chrome?.tabs?.group || !chrome?.tabGroups?.update) {
    throw new Error("当前浏览器环境不支持 Tab Groups API");
  }

  // 查询当前依然存活的标签页，避免操作已被用户手动关闭的标签页
  const liveTabs = await chrome.tabs.query({});
  const liveMap = new Map(liveTabs.map((t) => [t.id, t]));

  const catMap = new Map(categories.map((c) => [c.key, c]));

  // 按 windowId -> categoryKey 归组（固定标签页 pinned 不能加入 tabGroup，自动跳过）
  const byWindow = new Map();
  let skippedPinned = 0;
  let skippedClosed = 0;
  let skippedExternal = 0;

  for (const item of tabs) {
    if (item.isExternal || item.chromeTabId == null) {
      skippedExternal += 1;
      continue;
    }
    const live = liveMap.get(item.chromeTabId);
    if (!live) {
      skippedClosed += 1;
      continue;
    }
    if (live.pinned) {
      skippedPinned += 1;
      continue;
    }

    const catKey = resolveEffectiveCategoryKey(item.decision, catMap);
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
    skippedClosed,
    skippedExternal
  };
}

/**
 * 仅关闭当前浏览器中完全重复的标签页：
 * - 查询真实存活标签页，跳过已被关闭或用户后置固定（pinned）的标签页
 * - 确保关闭后每个 cleanUrl 至少保留 1 个存活的 Chrome 标签页，绝不把最后一个存活页误关
 */
export async function closeDuplicateTabs(tabs) {
  if (typeof chrome === "undefined" || !chrome?.tabs?.query || !chrome?.tabs?.remove) {
    throw new Error("当前浏览器环境不支持 Chrome Tabs API");
  }
  const liveTabs = await chrome.tabs.query({});
  const liveMap = new Map(liveTabs.map((t) => [t.id, t]));
  const liveCountsByUrl = new Map();

  for (const lt of liveTabs) {
    const rawUrl = lt.url || lt.pendingUrl || "";
    if (!rawUrl) continue;
    const key = normalizeUrl(rawUrl);
    liveCountsByUrl.set(key, (liveCountsByUrl.get(key) || 0) + 1);
  }

  const toClose = [];
  const seenIds = new Set();

  for (const t of tabs) {
    if (t.isExternal || t.chromeTabId == null || !t.isDuplicate || t.pinned) continue;
    if (seenIds.has(t.chromeTabId)) continue;
    const live = liveMap.get(t.chromeTabId);
    if (!live || live.pinned) continue;

    const liveUrlKey = normalizeUrl(live.url || live.pendingUrl || t.url || "");
    const remaining = liveCountsByUrl.get(liveUrlKey) || 0;
    if (remaining <= 1) continue; // 安全底线：绝不关闭该网址最后 1 个存活标签页

    liveCountsByUrl.set(liveUrlKey, remaining - 1);
    seenIds.add(t.chromeTabId);
    toClose.push(t.chromeTabId);
  }

  if (toClose.length > 0) {
    await chrome.tabs.remove(toClose);
  }
  return {
    closedCount: toClose.length,
    closedTabIds: toClose
  };
}

/**
 * 导出标准 Netscape Bookmark HTML（可直接导入 Chrome / Edge / Firefox / Safari，支持三级树结构）
 */
export function buildNetscapeBookmarkHtml(
  tabs,
  categories,
  { deduplicate = true, includeLowValue = true, rootFolderName = "", includeSourceTag = false } = {}
) {
  const groups = groupTabsByFinalCategory(tabs, categories, { deduplicate, includeLowValue });
  const nowSec = Math.floor(Date.now() / 1000);
  const rootTitle = rootFolderName.trim() || `webss_标签页整理_${formatTimestamp()}`;

  const lines = [
    "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
    "<!-- Generated by webss v2.8.2 -->",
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

    if (group.subgroups && group.subgroups.length > 0) {
      for (const sub of group.subgroups) {
        lines.push(
          `            <DT><H3 ADD_DATE="${nowSec}" LAST_MODIFIED="${nowSec}">${escapeHtml(
            `${sub.label} (${sub.tabs.length})`
          )}</H3>`
        );
        lines.push("            <DL><p>");
        for (const tab of sub.tabs) {
          lines.push(
            `                <DT><A HREF="${escapeHtml(tab.url)}" ADD_DATE="${nowSec}">${escapeHtml(
              formatBookmarkTitle(tab, { includeSourceTag })
            )}</A>`
          );
        }
        lines.push("            </DL><p>");
      }
    } else {
      for (const tab of group.tabs) {
        lines.push(
          `            <DT><A HREF="${escapeHtml(tab.url)}" ADD_DATE="${nowSec}">${escapeHtml(
            formatBookmarkTitle(tab, { includeSourceTag })
          )}</A>`
        );
      }
    }

    lines.push("        </DL><p>");
  }

  lines.push("    </DL><p>");
  lines.push("</DL><p>");
  return lines.join("\n");
}

/**
 * 导出 Markdown 梳理报告（支持三级目录与多浏览器来源标注）
 */
export function buildMarkdownReport(
  tabs,
  categories,
  { deduplicate = true, includeLowValue = true, includeSourceTag = false } = {}
) {
  const groups = groupTabsByFinalCategory(tabs, categories, { deduplicate, includeLowValue });
  const sourceSet = new Set();
  for (const t of tabs) {
    for (const s of getTabSourcesList(t)) sourceSet.add(s);
  }
  const sourceNames = [...sourceSet];

  const lines = [
    `# webss 标签页 AI 梳理报告 (${formatTimestamp()})`,
    "",
    `- 总条目数：${tabs.length}`,
    `- 导出条目数（${deduplicate ? "已去重" : "含重复"}）：${groups.reduce(
      (sum, g) => sum + g.tabs.length,
      0
    )}`,
    ...(sourceNames.length > 0 ? [`- 数据来源：${sourceNames.join("、")}`] : []),
    ""
  ];

  const renderTabBullet = (tab) => {
    const conf =
      tab.decision?.categoryConfidence != null
        ? `${Math.round(tab.decision.categoryConfidence * 100)}%`
        : "-";
    const val =
      tab.decision?.valueLevel != null ? VALUE_LABELS[tab.decision.valueLevel] : "-";
    const safeTitle = (tab.title || tab.url).replace(/[\[\]]/g, " ");
    const srcs = getTabSourcesList(tab);
    const srcNote = includeSourceTag && srcs.length > 0 ? ` · 来源 \`[${srcs.join(" / ")}]\`` : "";
    return `- [${safeTitle}](${tab.url}) — 置信度 \`${conf}\` · 价值 \`${val}\`${srcNote}`;
  };

  for (const group of groups) {
    lines.push(`## ${group.label} (${group.tabs.length})`);
    lines.push("");
    if (group.subgroups && group.subgroups.length > 0) {
      for (const sub of group.subgroups) {
        lines.push(`### ${sub.label} (${sub.tabs.length})`);
        lines.push("");
        for (const tab of sub.tabs) {
          lines.push(renderTabBullet(tab));
        }
        lines.push("");
      }
    } else {
      for (const tab of group.tabs) {
        lines.push(renderTabBullet(tab));
      }
      lines.push("");
    }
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
