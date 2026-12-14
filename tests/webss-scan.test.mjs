import { test } from "node:test";
import assert from "node:assert/strict";
import * as B from "../js/bookmarks-store.js";
import { parseImportedJson, parseNetscapeBookmarkHtml } from "../js/importer.js";
import { resolveDecisionProfile, testDecisionApiKey } from "../js/decisions-api.js";
import { resolveEngine } from "../js/rounds-engine.js";
import { closeDuplicateTabs } from "../js/organizer.js";

test("跨根目录 420 条书签、140 种网址，重扫保持数量并保留用户选择", () => {
  const stats = {};
  const tree = [{ id: "0", children: ["书签栏", "其他书签", "移动设备书签"].map((title, i) => ({
    title, children: [{ title: "资料", children: [{ title: "年度", children: Array.from({ length: 140 }, (_, j) => ({
      id: String(10 + i * 140 + j), title: "网页" + j, url: `https://example.test/${j}?utm_source=${i}`
    })) }] }]
  })) }];
  tree[0].children.push({ title: "空目录", children: [] }, { url: "chrome://settings" });
  const rows = B.flattenChromeBookmarkTree(tree, stats, { includeRoot: true });
  assert.equal(stats.total, 421);
  assert.equal(stats.unsupported, 1);
  assert.equal(stats.folders, 10);
  assert.ok(stats.paths.includes("空目录"));
  const store = B.createEmptyBookmarksState();
  const sync = () => B.syncChromeBookmarksIntoState(store, rows);
  assert.equal(sync().addedCount, 420);
  assert.equal(sync().addedCount, 0);
  assert.equal(B.queryBookmarks(store, { view: "folder", folderPath: "书签栏 / 资料" }).length, 140);
  assert.equal(B.computeBookmarkCounts(store).byFolder.get("书签栏"), 140);
  assert.equal(B.getDuplicateGroups(store).length, 140);
  const chosen = store.bookmarks[141];
  B.mergeAllDuplicates(store, Date.now(), chosen.id);
  assert.equal(chosen.deletedAt, null);
  assert.equal(sync().skippedCount, 2);
  assert.equal(B.computeBookmarkCounts(store).all, 418);
  assert.equal(B.getDuplicateGroups(store).length, 139);
});

test("重扫反映原书签夹移动并保留手动覆盖、备注", () => {
  const s = B.createEmptyBookmarksState();
  const row = { url: "https://example.test/", chromeBookmarkId: "14", folderPath: "A" };
  const sync = () => B.syncChromeBookmarksIntoState(s, [row]);
  sync();
  row.folderPath = "B";
  sync();
  assert.equal(s.bookmarks[0].folderPath, "B");
  B.updateBookmark(s, s.bookmarks[0].id, { folderPath: "手动", note: "重要" });
  sync();
  assert.equal(s.bookmarks[0].folderPath, "手动");
  assert.equal(s.bookmarks[0].note, "重要");
});

test("JSON 与原目录 HTML 重复导入不丢失同址多条、深路径与特殊字符", () => {
  const src = B.createEmptyBookmarksState();
  const rows = ["书签栏 / A & B", "其他书签 / 乙", "其他书签 / 乙", "长".repeat(160)]
    .map(folderPath => ({ title: "<例子>", url: "https://example.org/?a=x&b=y", folderPath }));
  B.syncChromeBookmarksIntoState(src, rows);
  src.defaultBatchSize = 10;
  const json = B.exportBookmarksJson(src);
  const html = B.exportBookmarksNetscapeHtml(src, null, { byFolder: true });
  for (const load of [s => B.importBookmarksJson(s, json), s => B.importNetscapeHtmlIntoState(s, html)]) {
    const dest = B.createEmptyBookmarksState();
    load(dest);
    load(dest);
    assert.deepEqual(dest.bookmarks.map(b => b.folderPath).sort(), rows.map(b => b.folderPath).sort());
    assert.ok(dest.bookmarks.every(b => b.title === "<例子>" && b.url === rows[0].url));
  }
  const dest = B.createEmptyBookmarksState();
  B.importBookmarksJson(dest, json);
  assert.equal(dest.defaultBatchSize, 10);
});

test("清单转存和 JSON 导入保留手动标签、备注、空标题回退和内嵌图标", () => {
  const url = "https://example.test/";
  const json = JSON.stringify({ tabs: [
    { title: "  ", url, description: "说明", manualTags: ["文档", "文档"] },
    { title: "副本", url, isDuplicate: true, manualTags: ["阅读"] }
  ] });
  const { tabs } = parseImportedJson(json);
  assert.equal(tabs[0].title, "example.test");
  assert.deepEqual(tabs[0].manualTags, ["文档"]);
  tabs[1].isDuplicate = true;
  for (const load of [s => B.importClassifiedTabsIntoState(s, tabs), s => B.importBookmarksJson(s, json)]) {
    const s = B.createEmptyBookmarksState();
    load(s);
    assert.equal(s.bookmarks[0].note, "说明");
    assert.equal(s.bookmarks[0].tags.length, 2);
    assert.deepEqual(parseImportedJson(B.exportBookmarksJson(s)).tabs[0].manualTags.sort(), ["文档", "阅读"]);
  }
  const icon = "data:image/png;base64,AA==";
  const html = `<DL><DT><A HREF="${url}" ICON="${icon}">标题</A></DL>`;
  assert.equal(parseNetscapeBookmarkHtml(html).tabs[0].favIconUrl, icon);
});

test("JEV 备用配置独立鉴权，逐轮引擎与探测使用同一接口和模型", async t => {
  const jevDecision = { apiKey: "test-backup", endpoint: "https://example.test/decisions", model: "test-model" };
  const settings = { decisionApiKey: "test-main", decisionProfile: "jev", jevDecision };
  const profile = resolveDecisionProfile(settings);
  assert.deepEqual(profile, jevDecision);
  const engine = resolveEngine(settings);
  assert.equal(engine.decisionEndpoint, profile.endpoint);
  assert.equal(engine.decisionModel, profile.model);
  assert.equal(engine.geminiKey, profile.apiKey);
  assert.equal(resolveEngine({ ...settings, jevDecision: { ...profile, apiKey: "" } }).decisionOk, false);
  assert.equal(resolveEngine({ ...settings, jevDecision: { ...profile, endpoint: "http://example.test" } }).decisionOk, false);
  assert.equal(resolveDecisionProfile({ ...settings, decisionProfile: "google" }).apiKey, "test-main");
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ answers: { is_tech_doc: { noul: 1 } } }));
  await testDecisionApiKey(profile.apiKey, profile);
  const [endpoint, request] = fetchMock.mock.calls[0].arguments;
  assert.equal(endpoint, profile.endpoint);
  assert.equal(request.headers["x-goog-api-key"], profile.apiKey);
  assert.equal(JSON.parse(request.body).model, profile.model);
  assert.equal(request.redirect, "error");
});

test("跳过扫描后已经导航到其他网址的标签页", async () => {
  const live = [{ id: 1, url: "https://example.test/" }, { id: 2, url: "https://example.test/" }];
  globalThis.chrome = { tabs: { query: async () => live, remove: () => assert.fail("不可关闭已导航的页面") } };
  try {
    const res = await closeDuplicateTabs([{ chromeTabId: 2, url: "https://old.test/", isDuplicate: true }]);
    assert.equal(res.closedCount, 0);
  } finally {
    delete globalThis.chrome;
  }
});

test("嵌套 Chrome roots 和 Firefox children 在清单及书签导入中保留路径", () => {
  for (const tree of [
    { roots: { bookmark_bar: { name: "收藏", children: [{ name: "项目", children: [{ name: "首页", url: "https://example.test" }] }] } } },
    { children: [{ title: "收藏", children: [{ title: "项目", children: [{ title: "首页", uri: "https://example.test" }] }] }] }
  ]) {
    const json = JSON.stringify(tree);
    const s = B.createEmptyBookmarksState();
    B.importBookmarksJson(s, json);
    assert.equal(s.bookmarks[0].folderPath, "收藏 / 项目");
    assert.equal(s.bookmarks[0].title, "首页");
    assert.equal(parseImportedJson(json).tabs[0].existingGroupTitle, "收藏 / 项目");
  }
});
