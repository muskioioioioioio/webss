import test from "node:test";
import assert from "node:assert/strict";
import { comparisonPages, duplicateGroups, closableCopies } from "../js/duplicate-scope.js";
import { createEmptyBookmarksState, addBookmark, queryBookmarks, mergeAllDuplicates } from "../js/bookmarks-store.js";

test("同一组不跨页，超过页大小的组可独占一页", () => {
  const rows = ["a", "b", "b", "x", "a", "b", "a", "c", "c", "c", "c", "c"];
  const groups = duplicateGroups(rows, x => x);
  const pages = comparisonPages(groups, 4);
  assert.deepEqual(pages, [["a","a","a"], ["b","b","b"], ["c","c","c","c","c"]]);
  assert.deepEqual(comparisonPages(groups, 6), [groups[0].concat(groups[1]), groups[2]]);
  assert.deepEqual(comparisonPages([], 4), []);
});

test("只允许关闭筛选内多余的实时副本，排除固定页、导入项与最后一个存活候选", () => {
  const tabs = [1,2,3,4].map(id => ({ chromeTabId: id, cleanUrl: "https://test/", isDuplicate: id !== 1 }));
  const [primary, a, b, c] = tabs;
  const imported = { ...a, chromeTabId: null, isExternal: true };
  assert.deepEqual(closableCopies([a, imported]), []);
  assert.deepEqual(closableCopies([a, b, c]), [b, c]);
  assert.deepEqual(closableCopies([primary, a, { ...b, pinned: true }, imported]), [a]);
  assert.deepEqual(closableCopies([primary, a, { ...c, cleanUrl: "https://other/" }]), [a]);
});

test("书签合并只处理筛选内重复组，保留隐藏记录及其标签与备注", () => {
  const store = createEmptyBookmarksState();
  const [keep, copy, hidden, other] = ["项目 1", "项目 2", "文档", "私有"].map((title, i) =>
    addBookmark(store, { title, note: title, url: "https://example.test/" + (i === 3 ? "x" : "") }).bookmark);
  const view = search => queryBookmarks(store, { view: "duplicates", search });
  assert.deepEqual(view("文档"), []);
  const scope = new Set(view("项目").map(b => b.id));
  assert.equal(scope.size, 2);
  const res = mergeAllDuplicates(store, Date.now(), keep.id, scope);
  assert.equal(res.movedToTrashCount, 1);
  assert.ok(copy.deletedAt);
  assert.equal(keep.note, "项目 1 · 项目 2");
  assert.equal(hidden.deletedAt, null);
  assert.equal(other.deletedAt, null);
  assert.equal(view("").length, 2);
  assert.deepEqual(view("项目"), []);
});
