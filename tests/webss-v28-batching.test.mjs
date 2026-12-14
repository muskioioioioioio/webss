import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { DEFAULT_CATEGORIES, normalizeCategories, normalizeSubcategories } from "../js/categories.js";
import {
  DECISION_BATCH_SIZE,
  buildTabBatchDecisionRequest,
  buildTabDecisionRequest,
  callGeminiDecisions,
  classifySubcategoryBatchWithDecisionModel,
  classifyTabBatchWithDecisionModel,
  interpretTabBatchDecision
} from "../js/decisions-api.js";
import { classifyBatchWithGenerativeProvider } from "../js/llm-providers.js";
import {
  BACKOFF_429_BASE_MS,
  GEMINI_DECISION_LIMITS,
  SlidingWindowRateLimiter,
  cleanUrlForClassification,
  estimateDecisionRequestTokens,
  prepareCompactTabItem
} from "../js/rate-limiter.js";

function makeSampleTabs(count = 18) {
  return Array.from({ length: count }, (_, i) => ({
    id: `tab_${i}`,
    title: `Example Resource #${i}   with   extra spaces and details ${"x".repeat(60)}`,
    url: `https://www.example${i % 3}.com/docs/guide/page-${i}?utm_source=twitter&utm_medium=social&fbclid=1234567890abcdef#section-${i}`,
    cleanUrl: `https://www.example${i % 3}.com/docs/guide/page-${i}#section-${i}`,
    domain: `www.example${i % 3}.com`,
    path: `/docs/guide/page-${i}?utm_source=twitter`,
    existingGroupTitle: i % 4 === 0 ? "WorkDocs" : ""
  }));
}

test("v2.8.1 URL cleaning & compact tab payload shrink inputs and preserve critical routes", () => {
  // Strips protocol, www, tracking params, long queries, and #hash
  assert.equal(
    cleanUrlForClassification("https://www.github.com/vercel/next.js?utm_source=x&ref=abc#readme"),
    "github.com/vercel/next.js"
  );
  assert.equal(cleanUrlForClassification("https://www.notion.so/"), "notion.so");

  // Preserves essential params for YouTube / HN / Search engines
  assert.equal(
    cleanUrlForClassification("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s&feature=share"),
    "youtube.com/watch?v=dQw4w9WgXcQ"
  );
  assert.equal(
    cleanUrlForClassification("https://news.ycombinator.com/item?id=42012345&p=2"),
    "news.ycombinator.com/item?id=42012345"
  );
  assert.equal(
    cleanUrlForClassification("https://www.google.com/search?q=gemini+decisions+api&oq=gem&sourceid=chrome"),
    "google.com/search?q=gemini+decisions+api"
  );
  assert.equal(
    cleanUrlForClassification("https://www.baidu.com/s?wd=AI%E5%88%86%E7%B1%BB&ie=utf-8"),
    "baidu.com/s?q=AI%E5%88%86%E7%B1%BB"
  );

  const compactWithGroup = prepareCompactTabItem(
    {
      title: "  A very   long\n\ttitle " + "Z".repeat(120),
      url: "https://example.com/a/b?token=secret&utm_campaign=fall#top",
      existingGroupTitle: "   Reading List Group Exceeding 24 Chars   "
    },
    "t0"
  );
  assert.equal(compactWithGroup.id, "t0");
  assert.ok(compactWithGroup.title.length <= 128);
  assert.equal(compactWithGroup.title.includes("\n"), false);
  assert.equal(compactWithGroup.url, "example.com/a/b");
  assert.ok(compactWithGroup.group && compactWithGroup.group.length <= 72);

  const compactNoGroup = prepareCompactTabItem(
    { title: "Home", url: "https://react.dev/learn#start", existingGroupTitle: "" },
    "t1"
  );
  assert.equal("group" in compactNoGroup, false);
  assert.equal(compactNoGroup.url, "react.dev/learn");
});

test("v2.8.1 buildTabBatchDecisionRequest packs 18 tabs into 1 request with >=70% token savings and valid question keys", () => {
  const cats = normalizeCategories(DEFAULT_CATEGORIES);
  const tabs = makeSampleTabs(DECISION_BATCH_SIZE);

  const { body, idMap } = buildTabBatchDecisionRequest(tabs, cats);
  assert.equal(body.model, "gemini-decision-1");
  assert.equal(idMap.length, 18);
  assert.equal(Object.keys(body.questions).length, 36); // 18 * (choice + score)

  for (const qKey of Object.keys(body.questions)) {
    assert.match(qKey, /^[A-Za-z0-9_-]{1,64}$/);
  }
  assert.ok(body.input.includes('"id":"t0"'));
  assert.ok(body.input.includes('"id":"t17"'));
  assert.equal(body.input.includes("utm_source="), false);
  assert.equal(body.input.includes("#section-"), false);

  const batchTokens = estimateDecisionRequestTokens(body);
  const singleTokensSum = tabs.reduce(
    (sum, t) => sum + estimateDecisionRequestTokens(buildTabDecisionRequest(t, cats)),
    0
  );
  const savings = 1 - batchTokens / singleTokensSum;
  assert.ok(
    savings >= 0.7,
    `Expected >= 70% token savings from batching, got ${(savings * 100).toFixed(1)}% (batch=${batchTokens}, singleSum=${singleTokensSum})`
  );

  // Verify interpretation, threshold routing, and temporary-page derivation
  const fakeAnswers = {};
  for (let i = 0; i < tabs.length; i++) {
    fakeAnswers[`c_t${i}`] = {
      type: "choice",
      choice: i === 2 ? "ai_llm" : "dev_code",
      confidence: i === 2 ? 0.52 : 0.91,
      probabilities: i === 2 ? { ai_llm: 0.52, dev_code: 0.41, other: 0.07 } : { dev_code: 0.91, other: 0.09 }
    };
    fakeAnswers[`v_t${i}`] = {
      type: "score",
      score: i === 5 ? 0.15 : 2.3,
      probabilities:
        i === 5
          ? { 0: 0.85, 1: 0.15, 2: 0, 3: 0 }
          : { 0: 0.02, 1: 0.08, 2: 0.55, 3: 0.35 }
    };
  }

  const parsed = interpretTabBatchDecision(
    {
      answers: fakeAnswers,
      usageMetadata: { promptTokenCount: 3420 }
    },
    tabs,
    cats,
    0.7,
    idMap
  );

  assert.equal(parsed.missingIndices.length, 0);
  assert.equal(parsed.actualPromptTokens, 3420);
  assert.equal(parsed.resultsByIndex.get(0).finalCategory, "dev_code");
  assert.equal(parsed.resultsByIndex.get(0).inputTokens, 190);
  assert.equal(parsed.resultsByIndex.get(2).predictedCategory, "ai_llm");
  assert.equal(parsed.resultsByIndex.get(2).finalCategory, "__review__");
  assert.equal(parsed.resultsByIndex.get(2).needsReview, true);
  assert.equal(parsed.resultsByIndex.get(5).likelyTemporary, true);
  assert.equal(parsed.resultsByIndex.get(5).valueLevel, 0);
});

test("v2.8.1 classifyTabBatchWithDecisionModel retries ONLY missing IDs and bisects safety blocks to isolate offending tab", async () => {
  const cats = normalizeCategories(DEFAULT_CATEGORIES);
  const requests = [];

  const srv = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const tabsMatch = String(body.input || "").match(/\[tabs\]\n([\s\S]*)$/);
    const sentTabs = JSON.parse(tabsMatch[1]);
    requests.push(sentTabs);

    // Safety-block scenario
    if (sentTabs.some((t) => String(t.title).includes("bad-toxic-tab"))) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: 400, status: "safety", message: "safety blocked" }
        })
      );
      return;
    }

    const answers = {};
    for (let i = 0; i < sentTabs.length; i++) {
      const id = sentTabs[i].id;
      // On first call of 18 tabs, omit t3 and t14 to test missing-ID partial retry
      if (requests.length === 1 && sentTabs.length === 18 && (id === "t3" || id === "t14")) {
        continue;
      }
      answers[`c_${id}`] = {
        type: "choice",
        choice: id === "t0" && sentTabs.length === 2 ? "ai_llm" : "dev_code",
        confidence: 0.9,
        probabilities: { dev_code: 0.9, ai_llm: 0.1 }
      };
      answers[`v_${id}`] = {
        type: "score",
        score: 2.1,
        probabilities: { 0: 0.05, 1: 0.1, 2: 0.65, 3: 0.2 }
      };
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        answers,
        usageMetadata: { promptTokenCount: sentTabs.length * 200 }
      })
    );
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const endpoint = `http://127.0.0.1:${srv.address().port}/v1beta/decisions`;

  try {
    // 1. Missing-ID partial retry test
    const tabs18 = makeSampleTabs(18);
    tabs18[3].title = "MissingTabThree";
    tabs18[14].title = "MissingTabFourteen";

    const limiter = new SlidingWindowRateLimiter({ name: "test-batch", ...GEMINI_DECISION_LIMITS });
    const res1 = await classifyTabBatchWithDecisionModel(tabs18, cats, "AIza-test-key", {
      endpoint,
      rateLimiter: limiter
    });

    assert.equal(res1.requestCount, 2);
    assert.equal(res1.decisions.length, 18);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].length, 18);
    assert.equal(requests[1].length, 2);
    assert.ok(requests[1][0].title.includes("MissingTabThree"));
    assert.ok(requests[1][1].title.includes("MissingTabFourteen"));
    assert.equal(res1.decisions[3].finalCategory, "ai_llm");
    assert.equal(res1.decisions[14].finalCategory, "dev_code");
    assert.equal(res1.totalPromptTokens, 18 * 200 + 2 * 200);

    // 2. Safety-block bisection test
    requests.length = 0;
    const tabsWithBad = makeSampleTabs(6);
    tabsWithBad[4].title = "bad-toxic-tab should be isolated";
    const res2 = await classifyTabBatchWithDecisionModel(tabsWithBad, cats, "AIza-test-key", {
      endpoint,
      rateLimiter: limiter
    });

    assert.equal(res2.decisions.length, 6);
    assert.equal(res2.decisions[4].status, "safety_blocked");
    assert.equal(res2.decisions[4].finalCategory, "__review__");
    for (const idx of [0, 1, 2, 3, 5]) {
      assert.equal(res2.decisions[idx].status, "done");
      assert.equal(res2.decisions[idx].finalCategory, "dev_code");
    }
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test("v2.8.1 SlidingWindowRateLimiter enforces maxConcurrent=2, 40K TPM calibration, 120 RPM, and shared cooldown", async () => {
  let now = 1_000_000;
  const sleeps = [];
  const limiter = new SlidingWindowRateLimiter({
    name: "sim-limiter",
    windowMs: 60_000,
    maxTpm: 40_000,
    maxRpm: 120,
    maxConcurrent: 2,
    nowFn: () => now,
    sleepFn: async (ms) => {
      sleeps.push(ms);
      now += ms;
    }
  });

  // 1. Concurrency cap = 2 across 6 simultaneous callers
  let active = 0;
  let maxActive = 0;
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      const ticket = await limiter.acquire(100);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 10));
      active -= 1;
      ticket.commit(100);
    })
  );
  assert.equal(maxActive, 2);

  // 2. TPM enforcement + real promptTokenCount calibration
  limiter.reset();
  now = 2_000_000;
  sleeps.length = 0;

  const t1 = await limiter.acquire(4_000);
  t1.commit(36_000); // Calibrated up to 36K real tokens!
  assert.equal(limiter.getStats().windowTpm, 36_000);

  const waitEvents = [];
  const t2 = await limiter.acquire(6_000, {
    onWait: (info) => waitEvents.push(info)
  });
  // 36K + 6K = 42K > 40K -> must wait until t1 slides out of 60s window
  assert.equal(waitEvents.length, 1);
  assert.equal(waitEvents[0].reason, "tpm");
  assert.ok(sleeps[0] >= 60_000);
  assert.equal(limiter.getStats().windowTpm, 6_000);
  t2.commit(3_500);
  assert.equal(limiter.getStats().windowTpm, 3_500);

  // 3. RPM enforcement (maxRpm = 120)
  limiter.reset();
  now = 3_000_000;
  sleeps.length = 0;
  for (let i = 0; i < 120; i++) {
    const tk = await limiter.acquire(10);
    tk.commit(10);
    now += 100;
  }
  const rpmWaits = [];
  const tk121 = await limiter.acquire(10, { onWait: (e) => rpmWaits.push(e) });
  assert.equal(rpmWaits.length, 1);
  assert.equal(rpmWaits[0].reason, "rpm");
  assert.ok(sleeps[0] > 40_000);
  tk121.commit(10);

  // 4. Shared penalize() cooldown
  limiter.reset();
  now = 4_000_000;
  sleeps.length = 0;
  limiter.penalize(5_000);
  const coolWaits = [];
  const tkCool = await limiter.acquire(500, { onWait: (e) => coolWaits.push(e) });
  assert.equal(coolWaits[0].reason, "cooldown");
  assert.equal(sleeps[0], 5_000);
  tkCool.commit(500);
});

test("v2.8.1 callGeminiDecisions respects Retry-After and uses 5s->10s->20s->35s backoff with countdown callbacks", async () => {
  let mode = "retry_after";
  let callCount = 0;

  const srv = http.createServer((req, res) => {
    callCount += 1;
    if (mode === "retry_after" && callCount === 1) {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "7" });
      res.end(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Slow down" } }));
      return;
    }
    if (mode === "exp_backoff" && callCount <= 4) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "TPM exceeded" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        answers: {
          q1: { type: "noul", noul: 0.9, confidence: 0.9 }
        },
        usageMetadata: { promptTokenCount: 120 }
      })
    );
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const endpoint = `http://127.0.0.1:${srv.address().port}/v1beta/decisions`;

  try {
    // 1. Retry-After header takes priority
    let now = 1_000_000;
    const sleeps1 = [];
    const limiter1 = new SlidingWindowRateLimiter({
      nowFn: () => now,
      sleepFn: async (ms) => {
        now += ms;
      }
    });
    const statuses1 = [];
    const r1 = await callGeminiDecisions(
      { model: "gemini-decision-1", input: "hello", questions: { q1: { type: "noul", instructions: "ok?" } } },
      "AIza-test",
      {
        endpoint,
        rateLimiter: limiter1,
        maxAttempts: 5,
        sleepFn: async (ms) => {
          sleeps1.push(ms);
          now += ms;
        },
        onRateLimitStatus: (s) => statuses1.push(s)
      }
    );
    assert.equal(r1.answers.q1.noul, 0.9);
    assert.equal(sleeps1.length, 1);
    assert.equal(sleeps1[0], 7300);
    assert.equal(statuses1.some((s) => s && s.phase === "retry429" && s.remainSec === 8), true);
    assert.equal(statuses1.at(-1), null);

    // 2. Exponential backoff 5s -> 10s -> 20s -> 35s (+ jitter), max 4 retries
    mode = "exp_backoff";
    callCount = 0;
    now = 2_000_000;
    const sleeps2 = [];
    const statuses2 = [];
    const limiter2 = new SlidingWindowRateLimiter({
      nowFn: () => now,
      sleepFn: async (ms) => {
        now += ms;
      }
    });
    const r2 = await callGeminiDecisions(
      { model: "gemini-decision-1", input: "hello", questions: { q1: { type: "noul", instructions: "ok?" } } },
      "AIza-test",
      {
        endpoint,
        rateLimiter: limiter2,
        maxAttempts: 5,
        randomFn: () => 0.5, // deterministic +750ms jitter
        sleepFn: async (ms) => {
          sleeps2.push(ms);
          now += ms;
        },
        onRateLimitStatus: (s) => statuses2.push(s)
      }
    );
    assert.equal(r2.answers.q1.noul, 0.9);
    assert.equal(callCount, 5);
    assert.deepEqual(
      sleeps2,
      BACKOFF_429_BASE_MS.map((b) => b + 750)
    );
    assert.equal(statuses2.at(-1), null);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test("v2.8.1 classifyBatchWithGenerativeProvider aligns by id, retries only missing IDs, splits on malformed JSON, and calibrates TPM", async () => {
  const cats = normalizeCategories(DEFAULT_CATEGORIES);
  const recordedPayloads = [];
  let scenario = "missing_id";

  const srv = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const reqJson = JSON.parse(raw);
    const promptText = reqJson.contents[0].parts[0].text;
    const tabsJson = JSON.parse(promptText.match(/\[tabs\]\n([\s\S]*?)\n\n仅返回/)[1]);
    recordedPayloads.push(tabsJson);

    if (scenario === "malformed_then_ok" && tabsJson.length > 2) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "not valid json output" }] } }],
          usageMetadata: { promptTokenCount: 400 }
        })
      );
      return;
    }

    // Reverse order & omit t1 on first call in missing_id scenario
    const rows = [];
    for (let i = tabsJson.length - 1; i >= 0; i--) {
      const item = tabsJson[i];
      if (scenario === "missing_id" && recordedPayloads.length === 1 && item.id === "t1") {
        continue;
      }
      rows.push({
        id: item.id,
        category: item.title.includes("React") ? "dev_code" : "ai_llm",
        second_category: "other",
        confidence: 0.91,
        value_level: 3,
        is_useful: true
      });
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ results: rows }) }] } }],
        usageMetadata: { promptTokenCount: tabsJson.length * 150 }
      })
    );
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}/v1beta`;
  const limiter = new SlidingWindowRateLimiter({ name: "gen-test", ...GEMINI_DECISION_LIMITS });

  try {
    const batch = [
      { id: "1", title: "OpenAI API Docs", url: "https://platform.openai.com/docs?utm_source=x#top" },
      { id: "2", title: "React Hooks Guide", url: "https://react.dev/reference/react" },
      { id: "3", title: "Anthropic Claude Guide", url: "https://docs.anthropic.com/en/home" }
    ];

    const out1 = await classifyBatchWithGenerativeProvider(batch, cats, {
      providerId: "gemini",
      apiKey: "AIza-test",
      baseUrl,
      model: "gemini-4-hydrogen"
    }, { rateLimiter: limiter });

    assert.equal(recordedPayloads.length, 2);
    assert.equal(recordedPayloads[0].length, 3);
    assert.equal(recordedPayloads[1].length, 1); // Only missing tab #2 requested!
    assert.equal(recordedPayloads[1][0].title, "React Hooks Guide");
    assert.equal(out1[0].finalCategory, "ai_llm");
    assert.equal(out1[1].finalCategory, "dev_code");
    assert.equal(out1[2].finalCategory, "ai_llm");
    assert.equal(limiter.getStats().windowTpm, 450 + 150);

    // Malformed JSON split-retry scenario
    recordedPayloads.length = 0;
    scenario = "malformed_then_ok";
    const batch4 = [
      { id: "a", title: "OpenAI", url: "https://openai.com" },
      { id: "b", title: "React 19", url: "https://react.dev" },
      { id: "c", title: "Claude", url: "https://claude.ai" },
      { id: "d", title: "React Router", url: "https://reactrouter.com" }
    ];
    const out2 = await classifyBatchWithGenerativeProvider(batch4, cats, {
      providerId: "gemini",
      apiKey: "AIza-test",
      baseUrl,
      model: "gemini-4-hydrogen"
    }, { rateLimiter: limiter });

    assert.equal(recordedPayloads.length, 3); // 1 failed (4 tabs) + 2 split halves (2 + 2 tabs)
    assert.equal(out2[0].finalCategory, "ai_llm");
    assert.equal(out2[1].finalCategory, "dev_code");
    assert.equal(out2[2].finalCategory, "ai_llm");
    assert.equal(out2[3].finalCategory, "dev_code");
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test("v2.8.1 classifySubcategoryBatchWithDecisionModel batches tabs in 1 request and aligns by id", async () => {
  const parent = { key: "ai_llm", label: "AI 大模型", description: "大模型与智能体" };
  const subs = normalizeSubcategories(
    [
      { key: "agents", label: "Agent 框架", description: "LangGraph, AutoGen" },
      { key: "models", label: "开源模型", description: "Qwen, Llama" }
    ],
    parent.label
  );

  let callCount = 0;
  const srv = http.createServer(async (req, res) => {
    callCount += 1;
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const tabsMatch = String(body.input || "").match(/\[tabs\]\n([\s\S]*)$/);
    const sentTabs = JSON.parse(tabsMatch[1]);
    const answers = {};
    for (const item of sentTabs) {
      answers[`s_${item.id}`] = {
        type: "choice",
        choice: item.title.includes("LangGraph") ? "agents" : "models",
        confidence: 0.93,
        probabilities: { agents: 0.93, models: 0.05, other: 0.02 }
      };
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ answers, usageMetadata: { promptTokenCount: 610 } }));
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const endpoint = `http://127.0.0.1:${srv.address().port}/v1beta/decisions`;

  try {
    const batch = [
      { id: "1", title: "LangGraph Docs", url: "https://langchain-ai.github.io/langgraph/" },
      { id: "2", title: "Qwen3 Model Weights", url: "https://huggingface.co/Qwen" }
    ];
    const limiter = new SlidingWindowRateLimiter({ name: "sub-test", ...GEMINI_DECISION_LIMITS });
    const res = await classifySubcategoryBatchWithDecisionModel(batch, parent, subs, "AIza-test", {
      endpoint,
      rateLimiter: limiter
    });

    assert.equal(callCount, 1);
    assert.equal(res.totalPromptTokens, 610);
    assert.equal(res.decisions[0].finalSubcategory, "agents");
    assert.equal(res.decisions[1].finalSubcategory, "models");
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
