import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { normalizeCategories, resolveEffectiveCategoryKey } from "../js/categories.js";
import { callGenerativeChat, fetchWithRetry } from "../js/llm-providers.js";
import {
  buildMarkdownReport,
  buildNetscapeBookmarkHtml,
  closeDuplicateTabs,
  groupTabsByFinalCategory
} from "../js/organizer.js";
import { sanitizeFavIconUrl } from "../js/scanner.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

test("resolveEffectiveCategoryKey handles unclassified, review, valid Map/Set/Array, and deleted category keys without data loss", () => {
  const cats = normalizeCategories([
    { key: "ai_llm", label: "AI", description: "AI docs" },
    { key: "other", label: "其他", description: "兜底" }
  ]);
  const catMap = new Map(cats.map((c) => [c.key, c]));
  const catSet = new Set(cats.map((c) => c.key));

  assert.equal(resolveEffectiveCategoryKey(null, catMap), "__unclassified__");
  assert.equal(resolveEffectiveCategoryKey({}, catMap), "__unclassified__");
  assert.equal(resolveEffectiveCategoryKey({ finalCategory: "__unclassified__" }, catMap), "__unclassified__");
  assert.equal(resolveEffectiveCategoryKey({ finalCategory: "__review__" }, catMap), "__review__");
  assert.equal(resolveEffectiveCategoryKey({ finalCategory: "ai_llm" }, catMap), "ai_llm");
  assert.equal(resolveEffectiveCategoryKey({ finalCategory: "ai_llm" }, catSet), "ai_llm");
  assert.equal(resolveEffectiveCategoryKey({ finalCategory: "ai_llm" }, cats), "ai_llm");

  // Deleted / renamed historical category must safely fall back to "other" instead of being dropped
  assert.equal(resolveEffectiveCategoryKey({ finalCategory: "old_deleted_cat" }, catMap), "other");
  assert.equal(resolveEffectiveCategoryKey({ finalCategory: "old_deleted_cat" }, catSet), "other");
  assert.equal(resolveEffectiveCategoryKey({ finalCategory: "old_deleted_cat" }, cats), "other");
});

test("groupTabsByFinalCategory, buildNetscapeBookmarkHtml, and buildMarkdownReport route stale categories to other and respect includeLowValue", () => {
  const categories = normalizeCategories([
    { key: "dev", label: "研发开发", description: "编程、框架与文档" },
    { key: "other", label: "其他 / 暂未归类", description: "兜底分类" }
  ]);

  const tabs = [
    {
      id: "1",
      title: "Docs with stale key",
      url: "https://example.com/stale",
      cleanUrl: "https://example.com/stale",
      isDuplicate: false,
      decision: {
        finalCategory: "removed_legacy_cat",
        valueScore: 2,
        categoryConfidence: 0.91,
        likelyTemporary: false
      }
    },
    {
      id: "2",
      title: "Temporary Cart Checkout",
      url: "https://shop.example.com/checkout",
      cleanUrl: "https://shop.example.com/checkout",
      isDuplicate: false,
      decision: {
        finalCategory: "dev",
        valueScore: 0,
        categoryConfidence: 0.9,
        likelyTemporary: true
      }
    },
    {
      id: "3",
      title: "TypeScript Handbook",
      url: "https://www.typescriptlang.org/docs/",
      cleanUrl: "https://www.typescriptlang.org/docs/",
      isDuplicate: false,
      decision: {
        finalCategory: "dev",
        valueScore: 3,
        categoryConfidence: 0.96,
        likelyTemporary: false
      }
    }
  ];

  // With includeLowValue: true, stale tab is preserved under "other" and temp tab stays in "dev"
  const groupsAll = groupTabsByFinalCategory(tabs, categories, { includeLowValue: true });
  assert.equal(groupsAll.find((g) => g.key === "other")?.tabs.length, 1);
  assert.equal(groupsAll.find((g) => g.key === "dev")?.tabs.length, 2);

  // With includeLowValue: false, likelyTemporary tab is excluded while stale + core tabs remain
  const groupsFiltered = groupTabsByFinalCategory(tabs, categories, { includeLowValue: false });
  assert.equal(groupsFiltered.find((g) => g.key === "dev")?.tabs.length, 1);
  assert.equal(groupsFiltered.find((g) => g.key === "other")?.tabs.length, 1);

  const html = buildNetscapeBookmarkHtml(tabs, categories, {
    includeLowValue: false,
    rootFolderName: "FilteredTest"
  });
  assert.ok(html.includes("TypeScript Handbook"));
  assert.ok(html.includes("Docs with stale key"));
  assert.equal(html.includes("Temporary Cart Checkout"), false);

  const md = buildMarkdownReport(tabs, categories, { includeLowValue: false });
  assert.ok(md.includes("TypeScript Handbook"));
  assert.ok(md.includes("Docs with stale key"));
  assert.equal(md.includes("Temporary Cart Checkout"), false);
});

test("closeDuplicateTabs checks live pinned state and never closes the last surviving live copy of a URL", async () => {
  // Tab 102 is pinned live despite stale cached pinned:false;
  // Tab 202 is the ONLY surviving live copy of url2 because primary 201 was manually closed;
  // Tab 302 is a genuine unpinned duplicate while 301 is alive and must be closed.
  const liveTabs = [
    { id: 101, url: "https://pin.example.com/a", pinned: false },
    { id: 102, url: "https://pin.example.com/a?utm_source=x", pinned: true },
    { id: 202, url: "https://lonely.example.com/b", pinned: false },
    { id: 301, url: "https://dup.example.com/c", pinned: false },
    { id: 302, url: "https://dup.example.com/c?fbclid=123", pinned: false }
  ];
  const removedIds = [];

  globalThis.chrome = {
    tabs: {
      async query() {
        return liveTabs;
      },
      async remove(ids) {
        removedIds.push(...ids);
      }
    }
  };

  try {
    const cachedTabs = [
      { chromeTabId: 101, url: "https://pin.example.com/a", isDuplicate: false, pinned: false, isExternal: false },
      { chromeTabId: 102, url: "https://pin.example.com/a?utm_source=x", isDuplicate: true, pinned: false, isExternal: false },
      { chromeTabId: 201, url: "https://lonely.example.com/b", isDuplicate: false, pinned: false, isExternal: false },
      { chromeTabId: 202, url: "https://lonely.example.com/b", isDuplicate: true, pinned: false, isExternal: false },
      { chromeTabId: 301, url: "https://dup.example.com/c", isDuplicate: false, pinned: false, isExternal: false },
      { chromeTabId: 302, url: "https://dup.example.com/c?fbclid=123", isDuplicate: true, pinned: false, isExternal: false }
    ];

    const res = await closeDuplicateTabs(cachedTabs);
    assert.equal(res.closedCount, 1);
    assert.deepEqual(res.closedTabIds, [302]);
    assert.deepEqual(removedIds, [302]);
  } finally {
    delete globalThis.chrome;
  }
});

test("sanitizeFavIconUrl permits safe web/image protocols and blocks chrome:// and javascript: URLs", () => {
  assert.equal(sanitizeFavIconUrl("https://github.com/favicon.ico"), "https://github.com/favicon.ico");
  assert.equal(sanitizeFavIconUrl("http://127.0.0.1:8080/icon.png"), "http://127.0.0.1:8080/icon.png");
  assert.equal(
    sanitizeFavIconUrl("data:image/png;base64,iVBORw0KGgo="),
    "data:image/png;base64,iVBORw0KGgo="
  );

  assert.equal(sanitizeFavIconUrl("chrome://favicon/https://example.com"), "");
  assert.equal(sanitizeFavIconUrl("chrome-extension://abc/icon.png"), "");
  assert.equal(sanitizeFavIconUrl("javascript:alert(1)"), "");
  assert.equal(sanitizeFavIconUrl("data:text/html,<script>alert(1)</script>"), "");
  assert.equal(sanitizeFavIconUrl("   "), "");
  assert.equal(sanitizeFavIconUrl(null), "");
});

test("fetchWithRetry recovers from 429, fails fast on 401 without retries, and aborts hung requests via timeoutMs", async () => {
  let retryCalls = 0;
  let unauthCalls = 0;
  let hangCalls = 0;

  const srv = http.createServer((req, res) => {
    if (req.url === "/retry-429") {
      retryCalls += 1;
      if (retryCalls === 1) {
        res.writeHead(429, { "Retry-After": "0", "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "rate limited" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{"reply":"ok"}' } }],
          usage: { prompt_tokens: 10 }
        })
      );
      return;
    }

    if (req.url === "/unauth-401") {
      unauthCalls += 1;
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid api key" } }));
      return;
    }

    if (req.url === "/hang") {
      hangCalls += 1;
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end("late");
        }
      }, 600);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. 429 recovery
    const r429 = await fetchWithRetry(`${baseUrl}/retry-429`, { method: "GET" }, { maxAttempts: 3, timeoutMs: 2000 });
    assert.equal(r429.status, 200);
    assert.equal(retryCalls, 2);

    // 2. 401 fail-fast inside callGenerativeChat (via custom_openai endpoint)
    let authErr = null;
    try {
      await callGenerativeChat(
        [{ role: "user", content: "hi" }],
        {
          providerId: "custom_openai",
          baseUrl: `${baseUrl}/unauth-prefix`,
          apiKey: "bad",
          model: "test-model"
        }
      );
    } catch (err) {
      authErr = err;
    }
    // callGenerativeChat appends /chat/completions; test direct /unauth-401 with fetchWithRetry
    const r401 = await fetchWithRetry(`${baseUrl}/unauth-401`, { method: "GET" }, { maxAttempts: 4, timeoutMs: 2000 });
    assert.equal(r401.status, 401);
    assert.equal(unauthCalls, 1);
    assert.ok(authErr instanceof Error);

    // Verify callGenerativeChat preserves .status === 401 without retries when /chat/completions returns 401
    let direct401Calls = 0;
    const srvAuth = http.createServer((req, res) => {
      direct401Calls += 1;
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad key" } }));
    });
    await new Promise((resolve) => srvAuth.listen(0, "127.0.0.1", resolve));
    const authPort = srvAuth.address().port;
    try {
      await assert.rejects(
        () =>
          callGenerativeChat([{ role: "user", content: "hello" }], {
            providerId: "custom_openai",
            baseUrl: `http://127.0.0.1:${authPort}`,
            apiKey: "bad",
            model: "test-model"
          }),
        (err) => err.status === 401
      );
      assert.equal(direct401Calls, 1);
    } finally {
      await new Promise((resolve) => srvAuth.close(resolve));
    }

    // 3. Per-attempt timeout exhaustion
    await assert.rejects(
      () => fetchWithRetry(`${baseUrl}/hang`, { method: "GET" }, { maxAttempts: 1, timeoutMs: 80 }),
      (err) => err.cause?.name === "TimeoutError"
    );
    assert.equal(hangCalls, 1);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test("real local-codex-bridge process enforces CORS origin, empty-body 204 on OPTIONS, and /health", async () => {
  const port = await getFreePort();
  const bridgePath = path.join(ROOT, "local-codex-bridge", "codex-bridge.mjs");
  const child = spawn(process.execPath, [bridgePath], {
    cwd: ROOT,
    env: {
      ...process.env,
      CODEX_BRIDGE_PORT: String(port),
      CODEX_BIN: process.execPath
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  const extOrigin = "chrome-extension://abcdefghijklmnop";
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Wait until server starts accepting HTTP connections
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`${baseUrl}/health`);
        if (res.status > 0) {
          ready = true;
          break;
        }
      } catch {
        await new Promise((r) => setTimeout(r, 75));
      }
    }
    assert.equal(ready, true, "codex-bridge did not start listening in time");

    // 1. OPTIONS preflight for allowed extension origin -> 204 with empty body
    const optRes = await fetch(`${baseUrl}/health`, {
      method: "OPTIONS",
      headers: { Origin: extOrigin }
    });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), extOrigin);
    assert.equal(optRes.headers.get("vary"), "Origin");
    const optBody = await optRes.text();
    assert.equal(optBody, "");

    // 2. GET /health for allowed extension origin -> 200 JSON
    const healthRes = await fetch(`${baseUrl}/health`, {
      headers: { Origin: extOrigin }
    });
    assert.equal(healthRes.status, 200);
    const healthData = await healthRes.json();
    assert.equal(healthData.ok, true);
    assert.equal(healthData.bridge, "local-codex-bridge");

    // 3. External origin rejected with 403
    const evilRes = await fetch(`${baseUrl}/health`, {
      headers: { Origin: "https://evil.example" }
    });
    assert.equal(evilRes.status, 403);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
});

test("v2.3 production static integrity: zero dev junk, zero innerHTML clears, zero fake sorting fallbacks, CSS completeness", () => {
  assert.equal(fs.existsSync(path.join(ROOT, "dev")), false, "dev/ directory must not exist");
  const legacyStageName = `js/${["pr", "ism"].join("")}-stage.js`;
  const legacyBrandPrefix = ["tab", "pr", "ism"].join("");
  assert.equal(fs.existsSync(path.join(ROOT, legacyStageName)), false, `${legacyStageName} must not exist`);
  for (const ver of ["v21", "v22", "v23"]) {
    assert.equal(
      fs.existsSync(path.join(ROOT, `tests/${legacyBrandPrefix}-${ver}.test.mjs`)),
      false,
      `legacy test file for ${ver} must not exist`
    );
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(manifest.version, "2.3.0");
  assert.ok(Array.isArray(manifest.optional_host_permissions) && manifest.optional_host_permissions.length > 0);
  assert.ok(manifest.description.length <= 132);
  assert.ok(manifest.name.includes("webss"), "manifest.name must identify webss");

  const appJs = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  const html = fs.readFileSync(path.join(ROOT, "dashboard.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");
  const sortingJs = fs.readFileSync(path.join(ROOT, "js/sorting-stage.js"), "utf8");

  for (const [name, content] of [
    ["js/app.js", appJs],
    ["dashboard.html", html],
    ["styles.css", css],
    ["js/sorting-stage.js", sortingJs]
  ]) {
    assert.equal(/annotator\.js/i.test(content), false, `${name} must not reference annotator.js`);
    assert.equal(/mountDevAnnotatorIfPreview/i.test(content), false, `${name} must not reference mountDevAnnotatorIfPreview`);
  }

  for (const file of fs.readdirSync(path.join(ROOT, "js"))) {
    if (!file.endsWith(".js")) continue;
    const src = fs.readFileSync(path.join(ROOT, "js", file), "utf8");
    assert.equal(/\.innerHTML\s*=\s*["']\s*["']/.test(src), false, `js/${file} must not clear nodes via innerHTML = ""`);
  }
  assert.equal(/\.innerHTML\s*=/.test(appJs), false, "js/app.js must not assign innerHTML anywhere");

  assert.equal(/hash\s*%/.test(sortingJs), false, "js/sorting-stage.js must not contain hash-based fake category assignment");
  assert.equal(/\.slice\(\s*0\s*,\s*5\s*\)/.test(sortingJs), false, "js/sorting-stage.js must not truncate categories to 5");

  for (const selector of [".mini-badge", ".conf-high", ".conf-mid", ".conf-low", ".confirm-dialog"]) {
    assert.ok(css.includes(selector), `styles.css must define ${selector}`);
  }
});

test("v2.3 strict naming hygiene: entire repository uses webss branding with zero legacy names or banned metaphors", () => {
  const bannedPatterns = [
    new RegExp(["tab", "pr", "ism"].join(""), "i"),
    new RegExp(["pr", "ism"].join(""), "i"),
    new RegExp(["\u68f1", "\u955c"].join("")),
    new RegExp(["\u6298", "\u5c04"].join("")),
    new RegExp(["\u88c2", "\u53d8"].join("")),
    new RegExp(["\u5171", "\u521b"].join(""))
  ];

  const candidateFiles = [];
  const rootFiles = [
    "manifest.json",
    "background.js",
    "dashboard.html",
    "styles.css",
    "LICENSE",
    "README.md",
    "PRD.md"
  ];
  for (const rel of rootFiles) {
    const abs = path.join(ROOT, rel);
    if (fs.existsSync(abs)) candidateFiles.push(rel);
  }
  for (const dir of ["js", "local-codex-bridge", "scripts", "tests"]) {
    const absDir = path.join(ROOT, dir);
    if (!fs.existsSync(absDir)) continue;
    for (const name of fs.readdirSync(absDir)) {
      if (/\.(m?js|json|md|html|css)$/i.test(name)) {
        candidateFiles.push(`${dir}/${name}`);
      }
    }
  }

  for (const rel of candidateFiles) {
    const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const pat of bannedPatterns) {
      assert.equal(pat.test(text), false, `${rel} matched banned pattern ${pat}`);
    }
  }
});

