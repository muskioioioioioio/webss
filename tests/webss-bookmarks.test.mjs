import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as Store from "../js/bookmarks-store.js";
import * as Opener from "../js/bookmarks-safe-opener.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("safe-opener: single click opens 1 background tab unrestricted and blocks dangerous schemes", async () => {
  const createdTabs = [];
  const mockChrome = {
    tabs: {
      create: async (opts) => {
        createdTabs.push(opts);
        return { id: createdTabs.length + 100 };
      }
    }
  };

  for (let i = 0; i < 12; i += 1) {
    const res = await Opener.openSingleBookmark(`https://example.com/item/${i}`, mockChrome);
    assert.equal(res.opened, true);
    assert.equal(res.mode, "chrome_tab");
  }
  assert.equal(createdTabs.length, 12);
  assert.ok(createdTabs.every((t) => t.active === false));

  await assert.rejects(() => Opener.openSingleBookmark("javascript:alert(1)", mockChrome));
  await assert.rejects(() => Opener.openSingleBookmark("chrome://settings", mockChrome));
});

test("safe-opener: 3-tier classification, stateful batch slice, hard cap 20, collapsed TabGroup & abort", async () => {
  assert.equal(Opener.classifyOpenTier(0), "empty");
  assert.equal(Opener.classifyOpenTier(1), "safe");
  assert.equal(Opener.classifyOpenTier(5), "safe");
  assert.equal(Opener.classifyOpenTier(6), "warn");
  assert.equal(Opener.classifyOpenTier(15), "warn");
  assert.equal(Opener.classifyOpenTier(16), "blocked");
  assert.equal(Opener.classifyOpenTier(200), "blocked");

  const items = Array.from({ length: 45 }, (_, i) => ({
    id: `bm_${i}`,
    title: `Site ${i}`,
    url: `https://example.org/p/${i}`
  }));

  const s1 = Opener.computeBatchSlice(items, 0, 5);
  assert.equal(s1.slice.length, 5);
  assert.equal(s1.startIndex, 0);
  assert.equal(s1.endIndex, 5);
  assert.equal(s1.nextOffset, 5);
  assert.equal(s1.batchNo, 1);
  assert.equal(s1.totalBatches, 9);

  const sEnd = Opener.computeBatchSlice(items, 42, 5);
  assert.equal(sEnd.slice.length, 3);
  assert.equal(sEnd.nextOffset, 0);

  const sWrapped = Opener.computeBatchSlice(items, 99, 5);
  assert.equal(sWrapped.isWrapped, true);
  assert.equal(sWrapped.startIndex, 0);
  assert.equal(sWrapped.slice.length, 5);

  // Even when maxCap=99 and 45 items + 1 unsafe link passed, code hard-locks to 20
  const opened = [];
  let groupCall = null;
  let groupUpdateCall = null;
  const mockChrome = {
    tabs: {
      create: async (opts) => {
        opened.push(opts);
        return { id: opened.length };
      },
      group: async ({ tabIds }) => {
        groupCall = tabIds;
        return 777;
      }
    },
    tabGroups: {
      update: async (gid, payload) => {
        groupUpdateCall = { gid, payload };
      }
    }
  };

  const dirtyList = [{ url: "javascript:void(0)" }, ...items];
  const progressEvents = [];
  const res = await Opener.openBookmarkGroupSafely(
    dirtyList,
    {
      title: "AI 参考组",
      colorHex: "#AF52DE",
      collapseGroup: true,
      delayMs: 0,
      maxCap: 99,
      onProgress: (ev) => progressEvents.push(ev)
    },
    mockChrome
  );

  assert.equal(res.openedCount, Store.HARD_MAX_BATCH_OPEN);
  assert.equal(res.skippedCount, 1);
  assert.equal(res.cappedFrom, 45);
  assert.equal(res.groupId, 777);
  assert.equal(res.collapsed, true);
  assert.equal(opened.length, 20);
  assert.ok(opened.every((t) => t.active === false));
  assert.equal(groupCall.length, 20);
  assert.equal(groupUpdateCall.payload.collapsed, true);
  assert.equal(groupUpdateCall.payload.color, "purple");
  assert.equal(progressEvents[progressEvents.length - 1].opened, 20);

  // Abort mid-stream
  const controller = new AbortController();
  controller.abort();
  const abortedRes = await Opener.openBookmarkGroupSafely(
    items.slice(0, 5),
    { delayMs: 0, signal: controller.signal },
    mockChrome
  );
  assert.equal(abortedRes.aborted, true);
  assert.equal(abortedRes.openedCount, 0);
});

test("bookmarks-store: Chrome tree flatten, read-only incremental sync preserving tags/notes & folder conversion", () => {
  const tree = [
    {
      id: "0",
      title: "",
      children: [
        {
          id: "1",
          title: "书签栏",
          children: [
            {
              id: "10",
              title: "AI 工具",
              children: [
                { id: "101", title: "GitHub Repo", url: "https://github.com/org/repo?utm_source=x", dateAdded: 1700000000000 },
                { id: "102", title: "Local Debug", url: "chrome://extensions", dateAdded: 1700000001000 }
              ]
            },
            { id: "103", title: "Quick Link", url: "https://example.org/home", dateAdded: 1700000002000 }
          ]
        }
      ]
    }
  ];

  const flat = Store.flattenChromeBookmarkTree(tree);
  assert.equal(flat.length, 2);
  assert.equal(flat[0].folderPath, "AI 工具");
  assert.equal(flat[1].folderPath, "书签栏");

  const store = Store.createEmptyBookmarksState();
  const existingTag = Store.createTag(store, { name: "我的重点", color: "#007AFF", groupId: "g_work" });
  Store.addBookmark(store, {
    url: "https://github.com/org/repo",
    title: "手动标题",
    note: "不能丢失的个人备注",
    tagIds: [existingTag.id]
  });

  const syncRes = Store.syncChromeBookmarksIntoState(store, flat, {
    folderNamesToTags: true,
    applyRules: true
  });
  assert.equal(syncRes.addedCount, 1);
  assert.equal(syncRes.updatedCount, 1);
  assert.equal(store.hasSyncedChrome, true);
  // Ignores "书签栏" root container name when creating folder tags; creates only "AI 工具"
  assert.equal(store.tags.some((t) => t.name === "AI 工具"), true);
  assert.equal(store.tags.some((t) => t.name === "书签栏"), false);

  const existingBm = store.bookmarks.find((b) => b.normalizedUrl.includes("github.com/org/repo"));
  assert.equal(existingBm.note, "不能丢失的个人备注");
  assert.ok(existingBm.tags.includes(existingTag.id));
  const aiTag = Store.getTagByNameInsensitive(store, "AI 工具");
  assert.ok(existingBm.tags.includes(aiTag.id));

  // Verify deleted items in Recycle Bin stay in trash even after re-syncing Chrome bookmarks
  const quickLink = store.bookmarks.find((b) => b.normalizedUrl.includes("example.org/home"));
  Store.moveBookmarksToTrash(store, [quickLink.id], 2_000_000_000);
  const resync = Store.syncChromeBookmarksIntoState(store, flat, { folderNamesToTags: false });
  assert.equal(resync.addedCount, 0);
  assert.equal(store.bookmarks.filter((b) => b.normalizedUrl.includes("example.org/home")).length, 1);
  assert.ok(store.bookmarks.find((b) => b.id === quickLink.id).deletedAt);
});

test("bookmarks-store: webss classified tabs bridge, duplicate merge preserving tags/notes, tag merge & delete safety", () => {
  const store = Store.createEmptyBookmarksState();
  const categories = [
    { key: "ai_llm", label: "AI 大模型", color: "purple", children: [{ key: "agent", label: "Agent 智能体" }] }
  ];
  const tabs = [
    {
      title: "LangGraph",
      url: "https://langchain.com/langgraph?utm_source=tab",
      cleanUrl: "https://langchain.com/langgraph",
      domain: "langchain.com",
      decision: { finalCategory: "ai_llm", finalSubcategory: "agent", valueLevel: 3, reason: "Agent 框架" }
    },
    {
      title: "LangGraph Dup",
      url: "https://langchain.com/langgraph",
      cleanUrl: "https://langchain.com/langgraph",
      domain: "langchain.com",
      isDuplicate: true
    }
  ];

  const bridgeRes = Store.importClassifiedTabsIntoState(store, tabs, categories);
  assert.equal(bridgeRes.addedCount, 1);
  assert.equal(bridgeRes.skippedCount, 1);
  assert.equal(store.bookmarks[0].pinned, true);
  assert.equal(store.bookmarks[0].note, "Agent 框架");
  assert.equal(store.tags.length, 2);

  // Add two manual bookmarks with duplicate normalizedUrl to verify merge preserves tags & notes
  const tA = Store.createTag(store, { name: "工作", color: "#007AFF" });
  const tB = Store.createTag(store, { name: "周末读", color: "#34C759" });
  Store.addBookmark(store, { url: "https://docs.test/a", title: "Doc A", note: "重点1", tagIds: [tA.id], pinned: true }, 1000);
  Store.addBookmark(store, { url: "https://docs.test/a/?utm_campaign=x", title: "Doc A Copy", note: "补充2", tagIds: [tB.id] }, 2000);

  assert.equal(Store.getDuplicateGroups(store).length, 1);
  const mergeRes = Store.mergeAllDuplicates(store, 5000);
  assert.equal(mergeRes.mergedGroupsCount, 1);
  assert.equal(mergeRes.movedToTrashCount, 1);
  assert.equal(Store.getDuplicateGroups(store).length, 0);

  const mergedPrimary = store.bookmarks.find((b) => !b.deletedAt && b.normalizedUrl === "https://docs.test/a");
  assert.ok(mergedPrimary.tags.includes(tA.id));
  assert.ok(mergedPrimary.tags.includes(tB.id));
  assert.ok(mergedPrimary.note.includes("重点1") && mergedPrimary.note.includes("补充2"));

  // Merging tag tB -> tA moves tag references (active & trashed) & autoRules without losing bookmarks
  Store.addAutoRule(store, { match: "docs.test", tagId: tB.id });
  const tagMergeRes = Store.mergeTags(store, tB.id, tA.id);
  assert.equal(tagMergeRes.affectedBookmarks, 2);
  assert.equal(Store.getTagById(store, tB.id), null);
  assert.deepEqual(mergedPrimary.tags, [tA.id]);
  assert.equal(store.autoRules[0].tagId, tA.id);

  // Deleting a tag removes only the label, NEVER deletes bookmarks
  Store.deleteTag(store, tA.id);
  assert.equal(Store.getTagById(store, tA.id), null);
  assert.ok(store.bookmarks.some((b) => b.id === mergedPrimary.id && !b.deletedAt));
});

test("bookmarks-store: query filtering, AND/OR tags, search, auto-rules, recycle bin 30d pruning & export/import roundtrip", async () => {
  const now = 1_800_000_000_000;
  const store = Store.createDemoBookmarksData(now);

  // AND vs OR tag query
  const andList = Store.queryBookmarks(store, {
    selectedTags: ["t_ai", "t_oss"],
    matchMode: "and"
  });
  assert.equal(andList.length, 1);
  assert.ok(andList[0].domain.includes("github.com"));

  const orList = Store.queryBookmarks(store, {
    selectedTags: ["t_ai", "t_oss"],
    matchMode: "or"
  });
  assert.ok(orList.length > andList.length);

  // Search matching title, note, and tag name
  const noteHit = Store.queryBookmarks(store, { search: "报销" });
  assert.equal(noteHit.length, 1);

  // Auto-tag untagged locally (zero network)
  const beforeUntagged = Store.queryBookmarks(store, { view: "untagged" }).length;
  assert.equal(beforeUntagged, 1);
  Store.addAutoRule(store, { match: "v8.dev", tagId: "t_oss" });
  const autoRes = Store.autoTagUntaggedBookmarks(store);
  assert.equal(autoRes.taggedCount, 1);
  assert.equal(Store.queryBookmarks(store, { view: "untagged" }).length, 0);

  // Recycle bin soft-delete -> restore -> 30 day expiry prune
  const firstId = store.bookmarks[0].id;
  Store.moveBookmarksToTrash(store, [firstId], now - Store.TRASH_RETENTION_MS - 1000);
  assert.equal(Store.queryBookmarks(store, { view: "trash" }).length, 1);
  const pruned = Store.normalizeBookmarksState(store, now);
  assert.equal(pruned.bookmarks.some((b) => b.id === firstId), false);

  // Full JSON backup export -> import roundtrip into clean store
  const jsonBackup = Store.exportBookmarksJson(store);
  const restoredStore = Store.createEmptyBookmarksState();
  const impRes = Store.importBookmarksJson(restoredStore, jsonBackup, now);
  assert.ok(impRes.addedBookmarks >= 10);
  assert.ok(impRes.addedTags >= 6);

  // Netscape HTML export -> import roundtrip
  const htmlExport = Store.exportBookmarksNetscapeHtml(store);
  assert.ok(htmlExport.includes("NETSCAPE-Bookmark-file-1"));
  const htmlTarget = Store.createEmptyBookmarksState();
  const htmlRes = Store.importNetscapeHtmlIntoState(htmlTarget, htmlExport, { folderNamesToTags: true, now });
  assert.ok(htmlRes.addedCount >= 10);

  // Markdown export
  const md = Store.exportBookmarksMarkdown(store);
  assert.ok(md.includes("# webss 书签清单"));
  assert.ok(md.includes("https://"));

  // Safe write to Chrome Bookmarks mock
  const createdNodes = [];
  const mockChromeBookmarks = {
    bookmarks: {
      get: async (id) => ({ id }),
      create: async (obj) => {
        const node = { id: `n_${createdNodes.length + 1}`, ...obj };
        createdNodes.push(node);
        return node;
      }
    }
  };
  const writeRes = await Store.writeBookmarksToChrome(
    store,
    null,
    { parentId: "1", rootFolderName: "webss_测试导出" },
    mockChromeBookmarks
  );
  assert.equal(writeRes.rootFolderTitle, "webss_测试导出");
  assert.ok(writeRes.createdFolders >= 3);
  assert.ok(writeRes.createdBookmarks >= 10);
});

test("static & zero-intrusion integrity: bookmarks modules avoid innerHTML, banned patterns, and integrate cleanly", () => {
  const files = [
    "bookmarks.css",
    "js/bookmarks-store.js",
    "js/bookmarks-safe-opener.js",
    "js/bookmarks-ui.js"
  ];
  for (const rel of files) {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `Missing ${rel}`);
    const content = fs.readFileSync(abs, "utf8");
    assert.equal(/\.innerHTML\b/.test(content), false, `${rel} must never use innerHTML`);
  }

  const html = fs.readFileSync(path.join(ROOT, "dashboard.html"), "utf8");
  assert.ok(html.includes('href="bookmarks.css"'));
  assert.ok(html.includes('id="islandTabBookmarks"'));
  assert.ok(html.includes('id="bookmarksToolbarTitle"'));
  assert.ok(html.includes('id="bookmarksSection"'));

  const css = fs.readFileSync(path.join(ROOT, "bookmarks.css"), "utf8");
  assert.ok(css.includes(".results-pane.is-bookmarks-mode"));
  assert.ok(css.includes(".bm-section"));
});
