import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  CUSTOM_TAG_PRESETS,
  DEFAULT_CATEGORIES,
  TAB_GROUP_COLORS,
  TAB_GROUP_COLOR_META,
  computeCategoriesFingerprint,
  normalizeCategories,
  resolveEffectiveCategoryKey
} from "../js/categories.js";
import {
  PROVIDER_PRESETS,
  buildGeminiGenerationConfig,
  buildSubcategoryTaxonomyPrompt,
  buildTaxonomyPrompt,
  callGenerativeChat,
  detectProviderFromApiKey,
  extractGeminiResponseText,
  fetchWithRetry,
  formatReadableApiError,
  isGemini4Model,
  probeProviderAndRecommendModel,
  sanitizeApiKey,
  validateApiKeyAscii
} from "../js/llm-providers.js";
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

test("v2.4 Gemini 4 Hydrogen is default primary recommendation and recognized cleanly", () => {
  const gem = PROVIDER_PRESETS.gemini;
  assert.equal(gem.defaultGenModel, "gemini-4-hydrogen");
  assert.equal(gem.recommendedGenOrder[0], "gemini-4-hydrogen");
  assert.equal(gem.fallbackModels[0].id, "gemini-4-hydrogen");
  assert.equal(isGemini4Model("gemini-4-hydrogen"), true);
  assert.equal(isGemini4Model("gemini-4-carbon"), true);
  assert.equal(isGemini4Model("gemini-3.8-flash"), false);
});

test("v2.4 buildGeminiGenerationConfig strips legacy sampling params on Gemini 4 and extractGeminiResponseText skips thought parts", () => {
  const g4Cfg = buildGeminiGenerationConfig("gemini-4-hydrogen", {
    temperature: 0.2,
    expectJson: true,
    thinkingLevel: "MEDIUM",
    maxOutputTokens: 512
  });
  assert.equal("temperature" in g4Cfg, false);
  assert.equal("topP" in g4Cfg, false);
  assert.equal("topK" in g4Cfg, false);
  assert.deepEqual(g4Cfg.thinkingConfig, { thinkingLevel: "MEDIUM" });
  assert.equal(g4Cfg.responseMimeType, "application/json");
  assert.equal(g4Cfg.maxOutputTokens, 512);

  const g4MinimalFallback = buildGeminiGenerationConfig("gemini-4-hydrogen", {
    thinkingLevel: "MINIMAL"
  });
  assert.deepEqual(g4MinimalFallback.thinkingConfig, { thinkingLevel: "LOW" });

  const g3Cfg = buildGeminiGenerationConfig("gemini-3.8-flash", {
    temperature: 0.25,
    expectJson: false
  });
  assert.equal(g3Cfg.temperature, 0.25);
  assert.equal("thinkingConfig" in g3Cfg, false);

  const extracted = extractGeminiResponseText({
    candidates: [
      {
        content: {
          parts: [
            { thought: true, text: "internal reasoning should not leak" },
            { text: '{"ok":' },
            { text: "true}" }
          ]
        }
      }
    ]
  });
  assert.equal(extracted, '{"ok":true}');
});

test("v2.4 live probe verifies Gemini 4 Hydrogen first and auto-falls back to gemini-3.8-flash on HTTP 429", async () => {
  let hydrogenStatus = 200;
  const probedBodies = [];

  const srv = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && reqUrl.pathname === "/v1beta/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          models: [
            { name: "models/gemini-decision-1", supportedGenerationMethods: ["decide"] },
            { name: "models/gemini-3.8-flash", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-4-hydrogen", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] }
          ]
        })
      );
      return;
    }

    if (req.method === "POST" && reqUrl.pathname.endsWith(":generateContent")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const parsedBody = JSON.parse(body || "{}");
      const modelId = decodeURIComponent(
        reqUrl.pathname.replace(/^\/v1beta\/models\//, "").replace(/:generateContent$/, "")
      );
      probedBodies.push({ modelId, parsedBody });

      if (modelId === "gemini-4-hydrogen" && hydrogenStatus !== 200) {
        res.writeHead(hydrogenStatus, { "Content-Type": "application/json", "Retry-After": "0" });
        res.end(JSON.stringify({ error: { message: "Free quota exhausted on hydrogen" } }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: { parts: [{ thought: true, text: "thinking" }, { text: "OK" }] }
            }
          ]
        })
      );
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v1beta`;

  try {
    const res1 = await probeProviderAndRecommendModel("gemini", { apiKey: "AIza-test-key", baseUrl });
    assert.equal(res1.ok, true);
    assert.equal(res1.verifiedLive, true);
    assert.equal(res1.hasDecisionModel, true);
    assert.equal(res1.recommendedModel, "gemini-4-hydrogen");
    assert.equal(res1.models[0].id, "gemini-4-hydrogen");
    assert.equal(probedBodies[0].modelId, "gemini-4-hydrogen");
    assert.equal("temperature" in (probedBodies[0].parsedBody.generationConfig || {}), false);
    assert.deepEqual(probedBodies[0].parsedBody.generationConfig?.thinkingConfig, {
      thinkingLevel: "LOW"
    });

    hydrogenStatus = 429;
    probedBodies.length = 0;
    const res2 = await probeProviderAndRecommendModel("gemini", { apiKey: "AIza-test-key", baseUrl });
    assert.equal(res2.ok, true);
    assert.equal(res2.verifiedLive, true);
    assert.equal(res2.recommendedModel, "gemini-3.8-flash");
    assert.equal(res2.testedModels[0].id, "gemini-4-hydrogen");
    assert.equal(res2.testedModels[0].ok, false);
    assert.equal(res2.testedModels[1].id, "gemini-3.8-flash");
    assert.equal(res2.testedModels[1].ok, true);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test("v2.6 triple-theme, custom tag composer, multi-pass reverify, default sorting stage, 5-step workflow & draggable Island integrity", () => {
  const html = fs.readFileSync(path.join(ROOT, "dashboard.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");

  assert.ok(html.includes('id="themeSwitcher"'), "dashboard.html must contain topbar #themeSwitcher");
  assert.ok(html.includes('id="themeLightBtn"'), "dashboard.html must contain #themeLightBtn");
  assert.ok(html.includes('id="themeObsidianBtn"'), "dashboard.html must contain #themeObsidianBtn");
  assert.ok(html.includes('id="themeDarkBtn"'), "dashboard.html must contain #themeDarkBtn");
  assert.ok(html.includes('id="islandDragHandle"'), "dashboard.html must contain #islandDragHandle");
  assert.ok(html.includes('id="islandResetPosBtn"'), "dashboard.html must contain #islandResetPosBtn");
  assert.ok(html.includes('id="workflowGuideBar"'), "dashboard.html must contain #workflowGuideBar");
  assert.ok(html.includes('id="engineAdvancedDetails"'), "dashboard.html must collapse advanced engine settings");
  assert.ok(html.includes('class="results-pane is-sorting-mode"'), "dashboard.html must default to sorting mode");
  assert.ok(html.includes('id="modeSortBtn" class="view-mode-btn active"'), "dashboard.html must mark #modeSortBtn active by default");
  assert.ok(html.includes('id="sortingStageContainer" class="sort-stage-container"'), "dashboard.html must show #sortingStageContainer by default");
  assert.ok(html.includes('id="tabsList" class="tabs-list hidden"'), "dashboard.html must hide #tabsList when sorting mode is default");
  assert.ok(html.includes("3 架构师"), "dashboard.html must expose step 3 架构师 in Island nav");
  assert.ok(html.includes('id="outputPreviewSummary"'), "dashboard.html must include #outputPreviewSummary");
  assert.ok(html.includes('class="onboarding-card"'), "dashboard.html must provide 5-step .onboarding-card");

  for (const id of [
    "newCategoryForm",
    "newCatLabelInput",
    "newCatDescInput",
    "newCatSwatches",
    "catQuickTagChips",
    "catUnsavedBadge",
    "saveAndReverifyCatsBtn",
    "reverifyReviewBtn",
    "optPreserveManual",
    "classifyDriftHint",
    "modeChatBtn",
    "newArchitectSessionBtn",
    "architectSessionsList",
    "architectEngineBadge",
    "stopArchitectBtn",
    "chatToolbarTitle",
    "modeRoundsBtn",
    "openRoundsBtn",
    "roundsSection",
    "roundsDialog"
  ]) {
    assert.ok(html.includes(`id="${id}"`), `dashboard.html must contain #${id}`);
  }

  const islandRuleMatch = css.match(/^\.dynamic-island\s*\{[^}]*\}/m);
  assert.ok(islandRuleMatch, "styles.css must define base .dynamic-island");
  assert.equal(/color-scheme\s*:\s*dark/.test(islandRuleMatch[0]), false, "base .dynamic-island must not force color-scheme: dark");
  assert.ok(islandRuleMatch[0].includes("--island-x"), ".dynamic-island must position using --island-x CSS variable");

  const toastRuleMatch = css.match(/\.toast\s*\{[^}]*\}/);
  assert.ok(toastRuleMatch, "styles.css must define .toast");
  assert.equal(/backdrop-filter\s*:/.test(toastRuleMatch[0]), false, ".toast must stay crisp without backdrop-filter blur");

  for (const selector of [
    '[data-theme="obsidian"]',
    ".theme-switcher",
    ".theme-seg-btn",
    ".island-drag-handle",
    ".island-reset-pos-btn",
    ".panel-step-footer",
    ".output-preview-bar",
    ".onboarding-card",
    ".workflow-guide-bar",
    ".cat-composer",
    ".cat-swatch-btn",
    ".cat-quick-tag-chip",
    ".tab-reverify-btn",
    ".classify-drift-banner",
    ".sort-complete-badge.is-drift",
    ".architect-workspace",
    ".architect-sidebar",
    ".architect-session-item",
    ".hint-text.warn",
    ".rounds-workspace",
    ".is-rounds-mode"
  ]) {
    assert.ok(css.includes(selector), `styles.css must define ${selector}`);
  }
});

test("v2.7 production static integrity: zero dev junk, zero innerHTML clears, zero fake sorting fallbacks, reverify hooks & CSS completeness", () => {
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
  for (const removedRel of ["rounds.html", "rounds.css", "js/rounds-app.js", "tests/webss-v24.test.mjs"]) {
    assert.equal(fs.existsSync(path.join(ROOT, removedRel)), false, `${removedRel} must not exist`);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(manifest.version, "2.11.0");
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
  for (const pureDomFile of ["js/app.js", "js/rounds.js", "js/rounds-engine.js", "js/rounds-view.js"]) {
    const src = fs.readFileSync(path.join(ROOT, pureDomFile), "utf8");
    assert.equal(/\.innerHTML\s*=/.test(src), false, `${pureDomFile} must not assign innerHTML anywhere`);
  }

  assert.equal(/hash\s*%/.test(sortingJs), false, "js/sorting-stage.js must not contain hash-based fake category assignment");
  assert.equal(/\.slice\(\s*0\s*,\s*5\s*\)/.test(sortingJs), false, "js/sorting-stage.js must not truncate categories to 5");
  for (const token of [
    "onRequestReverify",
    "onRequestReverifyDock",
    "onRequestReverifyTab",
    "data-sort-ins-reverify"
  ]) {
    assert.ok(sortingJs.includes(token), `js/sorting-stage.js must expose ${token}`);
  }

  for (const selector of [".mini-badge", ".conf-high", ".conf-mid", ".conf-low", ".confirm-dialog"]) {
    assert.ok(css.includes(selector), `styles.css must define ${selector}`);
  }
});

test("v2.7 API key sanitization, prefix diagnostics, and readable HTTP 400/401 formatting (zero raw JSON)", () => {
  assert.equal(sanitizeApiKey('  "\u200BBearer \uFEFFAIzaSyTest1234567890"  '), "AIzaSyTest1234567890");
  assert.equal(sanitizeApiKey("  'api_key=gsk_abc123'  "), "gsk_abc123");

  const gem = detectProviderFromApiKey("AIzaSy12345678901234567890123456789012345");
  assert.equal(gem?.providerId, "gemini");

  const vertex = detectProviderFromApiKey("AQ.AbcDefGhIjKlMnOpQrStUvWxYz1234567890");
  assert.equal(vertex?.providerId, "gemini");
  assert.equal(Boolean(vertex?.warning), false);

  const openaiProj = detectProviderFromApiKey("sk-proj-abc123def456");
  assert.equal(openaiProj?.providerId, "custom_openai");
  assert.equal(openaiProj?.suggestedBaseUrl, "https://api.openai.com/v1");

  const groq = detectProviderFromApiKey("gsk_testkey123456");
  assert.equal(groq?.providerId, "groq");

  const openrouter = detectProviderFromApiKey("sk-or-v1-testkey123456");
  assert.equal(openrouter?.providerId, "openrouter");

  const rawGoogle400 = JSON.stringify({
    error: {
      code: 400,
      message: "API key not valid. Please pass a valid API key.",
      status: "INVALID_ARGUMENT",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }]
    }
  });

  const nonAizaErr = formatReadableApiError(rawGoogle400, 400, "gemini", { apiKey: "x".repeat(50) });
  assert.ok(nonAizaErr.includes("AIza"));
  assert.ok(nonAizaErr.includes("50"));
  assert.equal(nonAizaErr.includes('"error"'), false);
  assert.equal(nonAizaErr.includes("INVALID_ARGUMENT"), false);

  const vertexErr = formatReadableApiError(rawGoogle400, 400, "gemini", { apiKey: "AQ.VertexTokenExample" });
  assert.equal(vertexErr.includes('"error"'), false);
  assert.equal(vertexErr.includes("INVALID_ARGUMENT"), false);

  const shortAizaErr = formatReadableApiError(rawGoogle400, 400, "gemini", { apiKey: "AIzaShortKey" });
  assert.ok(shortAizaErr.includes("39 位"));
  assert.equal(shortAizaErr.includes('"error"'), false);

  let asciiErr = null;
  try {
    validateApiKeyAscii("AIza测试中文密钥");
  } catch (err) {
    asciiErr = err;
  }
  assert.ok(asciiErr);
  assert.equal(asciiErr.isAuthError, true);
  assert.ok(asciiErr.message.includes("纯英文密钥"));
});

test("v2.6 concise tag categories, presets, color meta, fingerprint drift & taxonomy prompts", () => {
  assert.equal(DEFAULT_CATEGORIES.length, 10);
  assert.equal(DEFAULT_CATEGORIES[DEFAULT_CATEGORIES.length - 1].key, "other");
  for (const cat of DEFAULT_CATEGORIES) {
    assert.ok(cat.label.length >= 2 && cat.label.length <= 6, `Category label too long: ${cat.label}`);
    assert.equal(/[、与]/.test(cat.label), false, `Category label must avoid bloated conjunctions: ${cat.label}`);
  }

  assert.ok(CUSTOM_TAG_PRESETS.length >= 8);
  for (const preset of CUSTOM_TAG_PRESETS) {
    assert.ok(preset.label && preset.label.length <= 8, `Preset label too long: ${preset.label}`);
    assert.ok(TAB_GROUP_COLORS.includes(preset.color), `Invalid preset color: ${preset.color}`);
    assert.ok(preset.description && preset.description.length >= 6);
  }

  for (const color of TAB_GROUP_COLORS) {
    const meta = TAB_GROUP_COLOR_META[color];
    assert.ok(meta && meta.name && /^#[0-9a-f]{6}$/i.test(meta.hex), `Missing metadata for color ${color}`);
  }

  const baseFp = computeCategoriesFingerprint(DEFAULT_CATEGORIES);
  assert.ok(baseFp.length > 0);
  assert.equal(baseFp, computeCategoriesFingerprint(normalizeCategories(DEFAULT_CATEGORIES)));

  const renamed = structuredClone(DEFAULT_CATEGORIES);
  renamed[0].label = "AI Agent";
  assert.notEqual(computeCategoriesFingerprint(renamed), baseFp, "Label change must change fingerprint");

  const reordered = structuredClone(DEFAULT_CATEGORIES);
  [reordered[0], reordered[1]] = [reordered[1], reordered[0]];
  assert.notEqual(computeCategoriesFingerprint(reordered), baseFp, "Order change must change fingerprint");

  const redescribed = structuredClone(DEFAULT_CATEGORIES);
  redescribed[0].description += "（新增测试规则）";
  assert.notEqual(computeCategoriesFingerprint(redescribed), baseFp, "Description change must change fingerprint");

  const taxPrompt = buildTaxonomyPrompt(
    [{ id: 1, title: "OpenAI Docs", url: "https://platform.openai.com/docs" }],
    { namingRule: "2-4 字精简标签" }
  );
  assert.ok(taxPrompt.includes("2-4 字精简标签") || taxPrompt.includes("精准标签"));
  assert.ok(taxPrompt.includes("2-5 字") || taxPrompt.includes("2-5 个字") || taxPrompt.includes("精简"));

  const subPrompt = buildSubcategoryTaxonomyPrompt(
    { key: "ai_llm", label: "AI 大模型", description: "大模型与 Agent" },
    [{ id: 1, title: "LangGraph", url: "https://langchain.com" }]
  );
  assert.ok(subPrompt.includes("2-5") || subPrompt.includes("精简") || subPrompt.includes("子标签"));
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


test("v2.7.1 AQ. keys: AI Studio ok, /models restricted, Vertex Express fallback, chat fallback", async () => {
  const http = await import("node:http");
  const mode = { studioModels: 200, studioGen: 200, vertexHydrogen: 404, vertexGen: 200 };
  const okBody = JSON.stringify({
    candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
    usageMetadata: { promptTokenCount: 3 }
  });
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const send = (code, text) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(code === 200 ? text : JSON.stringify({ error: { code, message: "denied", status: "PERMISSION_DENIED" } }));
      };
      if (req.url.startsWith("/studio/models") && req.method === "GET") {
        return send(mode.studioModels, JSON.stringify({ models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }] }));
      }
      if (req.url.startsWith("/studio/")) return send(mode.studioGen, okBody);
      if (req.url.startsWith("/vertex/")) {
        if (req.url.includes("gemini-4-hydrogen")) return send(mode.vertexHydrogen, okBody);
        return send(mode.vertexGen, okBody);
      }
      send(404, "");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const studio = `http://127.0.0.1:${port}/studio`;
  const vertex = `http://127.0.0.1:${port}/vertex`;
  const key = "AQ.Ab8RN6" + "x".repeat(44);
  try {
    let r = await probeProviderAndRecommendModel("gemini", { apiKey: key, baseUrl: studio, vertexBaseUrl: vertex });
    assert.equal(r.ok !== false, true);
    assert.equal(r.surface, "ai_studio");

    mode.studioModels = 403;
    r = await probeProviderAndRecommendModel("gemini", { apiKey: key, baseUrl: studio, vertexBaseUrl: vertex });
    assert.equal(r.surface, "ai_studio");

    mode.studioModels = 403;
    mode.studioGen = 403;
    r = await probeProviderAndRecommendModel("gemini", { apiKey: key, baseUrl: studio, vertexBaseUrl: vertex });
    assert.equal(r.surface, "vertex_express");
    assert.equal(r.resolvedBaseUrl, vertex);
    assert.equal(r.supportsDecisionApi, false);
    assert.notEqual(r.recommendedModel, "gemini-4-hydrogen");

    const chat = await callGenerativeChat([{ role: "user", content: "hi" }], {
      providerId: "gemini", apiKey: key, baseUrl: studio, model: "gemini-2.5-flash", vertexBaseUrl: vertex
    });
    assert.ok(chat.text.includes("ok"));
  } finally {
    server.close();
  }
});
