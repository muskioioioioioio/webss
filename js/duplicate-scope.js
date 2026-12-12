// 从已经筛选过的记录重新分组，不依赖全库的副本标记。
export function duplicateGroups(items, keyOf) {
  const buckets = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!key) continue;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  return [...buckets.values()].filter(group => group.length > 1);
}

// 同一组不跨页，超大组独占一页。
export function comparisonPages(groups, limit) {
  const pages = [];
  let page = [];
  for (const group of groups) {
    if (page.length && page.length + group.length > limit) {
      pages.push(page);
      page = [];
    }
    for (const row of group) page.push(row);
  }
  if (page.length) pages.push(page);
  return pages;
}

// 只考虑当前范围内的实时标签。优先保留固定页，其次是原主记录。
export function closableCopies(tabs) {
  const live = tabs.filter(t => !t.isExternal && t.chromeTabId != null);
  return duplicateGroups(live, t => t.cleanUrl).flatMap(group => {
    const keep = group.find(t => t.pinned) || group.find(t => !t.isDuplicate) || group[0];
    return group.filter(t => t !== keep && !t.pinned && t.isDuplicate);
  });
}
