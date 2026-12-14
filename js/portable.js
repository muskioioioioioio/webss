// Only the browser's extension-local cache is queried; never request a site's icon URL.
export function iconAttribute(src) {
  return /^data:image\/(?:png|gif|webp|x-icon|jpeg);base64,[a-z0-9+/=]+$/i.test(src)
    ? ' ICON="' + src + '"' : "";
}

export async function portableTabs(tabs, runtime = globalThis.chrome?.runtime, request = globalThis.fetch) {
  const copy = structuredClone(tabs);
  if (!runtime?.id || !request) return copy;
  const work = new Map();
  for (const tab of copy) {
    if (iconAttribute(tab.favIconUrl) || !/^https?:/i.test(tab.url)) continue;
    if (!work.has(tab.url)) work.set(tab.url, []);
    work.get(tab.url).push(tab);
  }
  const iterator = work.entries();
  async function worker() {
    for (const [url, items] of iterator) {
      try {
        const local = runtime.getURL("_favicon/?size=32&pageUrl=" + encodeURIComponent(url));
        if (!local.startsWith("chrome-extension://" + runtime.id + "/")) continue;
        const response = await request(local,{redirect:"error",signal:AbortSignal.timeout(2500)});
        if (!response.ok) continue;
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length > 65536 || bytes.length < 24 ||
            ![137,80,78,71,13,10,26,10].every((b,i)=>bytes[i]===b)) continue;
        const src = "data:image/png;base64," + btoa(String.fromCharCode(...bytes));
        for (const t of items) {
          t.offline = {...t.offline, iconMatch:"browserCache", originalIconUrl:t.favIconUrl || ""};
          t.favIconUrl = src;
        }
      } catch { /* A cache miss must not prevent backup. */ }
    }
  }
  await Promise.all(Array.from({length:4},worker));
  return copy;
}
