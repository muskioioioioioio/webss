import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { normalizeCategories, normalizeSubcategories } from "../js/categories.js";
import {
  buildSubcategoryDecisionRequest,
  interpretSubcategoryDecision
} from "../js/decisions-api.js";
import { buildSubcategoryTaxonomyPrompt } from "../js/llm-providers.js";
import {
  getSourceStats,
  inferSourceLabelFromFilename,
  mergeTabCollections,
  parseImportFileContent,
  parseImportedJson,
  parseNetscapeBookmarkHtml,
  recomputeDuplicatesAndSources,
  removeTabsBySource
} from "../js/importer.js";
import {
  buildMarkdownReport,
  buildNetscapeBookmarkHtml,
  groupTabsByFinalCategory,
  saveToChromeBookmarks
} from "../js/organizer.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("normalizeSubcategories sanitizes keys, deduplicates, and appends other fallback", () => {
  const subs = normalizeSubcategories(
    [
      { key: "AI Agents!", label: "AI Agent 框架", description: "LangGraph, AutoGen" },
      { key: "AI Agents!", label: "多智能体编排", description: "CrewAI, Swarm" },
      { key: "", label: "模型推理", description: "" }
    ],
    "AI 与大模型"
  );

  assert.equal(subs.length, 4);
  assert.equal(subs[0].key, "ai_agents");
  assert.equal(subs[1].key, "ai_agents_2");
  assert.equal(subs[2].key, "sub_03");
  assert.equal(subs[3].key, "other");
  assert.ok(subs[2].description.includes("AI 与大模型"));
});

test("normalizeCategories preserves children on normal categories and strips children on other", () => {
  const cats = normalizeCategories([
    {
      key: "dev_code",
      label: "编程与开发技术",
      color: "blue",
      description: "代码与文档",
      children: [{ key: "frontend", label: "前端框架", description: "React, Vue" }]
    },
    {
      key: "other",
      label: "其他",
      color: "grey",
      description: "杂项",
      children: [{ key: "should_not_keep", label: "忽略", description: "ignored" }]
    }
  ]);

  const dev = cats.find((c) => c.key === "dev_code");
  const other = cats.find((c) => c.key === "other");
  assert.equal(dev.children.length, 2); // frontend + auto other
  assert.equal(dev.children[0].key, "frontend");
  assert.equal(dev.children[1].key, "other");
  assert.deepEqual(other.children, []);
});

test("subcategory decision request & interpretation route low confidence to other with candidates", () => {
  const parent = { key: "ai_llm", label: "AI 与大模型", description: "AI相关" };
  const subs = normalizeSubcategories(
    [
      { key: "agents", label: "Agent 框架", description: "AI Agent" },
      { key: "papers", label: "学术论文", description: "arXiv 论文" }
    ],
    parent.label
  );
  const tab = {
    title: "Building Effective Agents - Anthropic",
    domain: "anthropic.com",
    path: "/research/building-effective-agents",
    cleanUrl: "https://anthropic.com/research/building-effective-agents"
  };

  const req = buildSubcategoryDecisionRequest(tab, parent, subs);
  assert.equal(req.model, "gemini-decision-1");
  assert.ok(req.questions.subcategory);
  assert.equal(req.questions.subcategory.type, "choice");
  assert.ok(req.questions.subcategory.criteria.agents.includes("Agent 框架"));

  const highConf = interpretSubcategoryDecision(
    {
      answers: {
        subcategory: {
          choice: "agents",
          confidence: 0.91,
          probabilities: { agents: 0.91, papers: 0.07, other: 0.02 }
        }
      },
      usage: { total_input_tokens: 180 }
    },
    subs,
    0.7
  );
  assert.equal(highConf.finalSubcategory, "agents");
  assert.equal(highConf.subNeedsReview, false);
  assert.equal(highConf.inputTokens, 180);

  const lowConf = interpretSubcategoryDecision(
    {
      answers: {
        subcategory: {
          choice: "agents",
          confidence: 0.55,
          probabilities: { agents: 0.55, papers: 0.4, other: 0.05 }
        }
      }
    },
    subs,
    0.7
  );
  assert.equal(lowConf.predictedSubcategory, "agents");
  assert.equal(lowConf.finalSubcategory, "other");
  assert.equal(lowConf.subNeedsReview, true);
  assert.equal(lowConf.subTopCandidates[0].key, "agents");
});

test("buildSubcategoryTaxonomyPrompt includes parent label and domain/title samples", () => {
  const parent = { key: "dev_code", label: "编程与开发技术", description: "软件工程与文档" };
  const tabs = [
    { domain: "github.com", title: "vuejs/core", url: "https://github.com/vuejs/core" },
    { domain: "github.com", title: "rust-lang/rust", url: "https://github.com/rust-lang/rust" }
  ];
  const prompt = buildSubcategoryTaxonomyPrompt(parent, tabs);
  assert.ok(prompt.includes("编程与开发技术"));
  assert.ok(prompt.includes("github.com (2个)"));
  assert.ok(prompt.includes("vuejs/core"));
  assert.ok(prompt.includes("4 到 8 个"));
});

test("parseNetscapeBookmarkHtml parses nested folders, entities, and skips internal/javascript URLs", () => {
  const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
  <DT><H3>Bookmarks Bar</H3>
  <DL><p>
    <DT><H3>前端开发</H3>
    <DL><p>
      <DT><H3>React &amp; Next.js</H3>
      <DL><p>
        <DT><A HREF="https://react.dev/learn?utm_source=twitter">React Docs &amp; Guide</A>
        <DT><A HREF="javascript:alert(1)">Bookmarklet</A>
        <DT><A HREF="chrome://settings">Chrome Settings</A>
      </DL><p>
    </DL><p>
    <DT><A HREF="https://vitejs.dev/">Vite</A>
  </DL><p>
</DL><p>`;

  const res = parseNetscapeBookmarkHtml(html, { sourceLabel: "Edge-个人" });
  assert.equal(res.format, "netscape_html");
  assert.equal(res.tabs.length, 2);
  assert.equal(res.skippedCount, 2);
  assert.equal(res.tabs[0].title, "React Docs & Guide");
  assert.equal(res.tabs[0].cleanUrl, "https://react.dev/learn");
  assert.equal(res.tabs[0].existingGroupTitle, "前端开发 / React & Next.js");
  assert.equal(res.tabs[0].sourceLabel, "Edge-个人");
  assert.equal(res.tabs[0].isExternal, true);
  assert.equal(res.tabs[1].existingGroupTitle, "");
});

test("parseImportedJson supports TabPrism JSON and validates compatible decisions", () => {
  const payload = {
    version: "2.1.0",
    sourceLabel: "Chrome-工作",
    tabs: [
      {
        title: "OpenAI Docs",
        url: "https://platform.openai.com/docs?utm_medium=email",
        decision: {
          predictedCategory: "ai_llm",
          finalCategory: "ai_llm",
          categoryConfidence: 0.94,
          valueScore: 3,
          valueLevel: 3,
          status: "done"
        }
      },
      {
        title: "Unknown Cat Page",
        url: "https://example.com/old",
        decision: {
          predictedCategory: "deleted_cat",
          finalCategory: "deleted_cat",
          categoryConfidence: 0.9,
          valueScore: 2,
          valueLevel: 2,
          status: "done"
        }
      }
    ]
  };

  const parsed = parseImportedJson(JSON.stringify(payload), {
    reuseDecisions: true,
    validCategoryKeys: new Set(["ai_llm", "dev_code", "other"])
  });

  assert.equal(parsed.sourceLabel, "Chrome-工作");
  assert.equal(parsed.tabs.length, 2);
  assert.equal(parsed.tabs[0].cleanUrl, "https://platform.openai.com/docs");
  assert.equal(parsed.tabs[0].decision?.finalCategory, "ai_llm");
  // Incompatible category decision is safely dropped so it gets reclassified cleanly
  assert.equal(parsed.tabs[1].decision, null);
});

test("mergeTabCollections deduplicates across browsers, prefers live tabs, aggregates sources, and supports source removal", () => {
  const liveTabs = [
    {
      id: "live_1",
      chromeTabId: 101,
      windowId: 1,
      windowIndex: 1,
      title: "React Docs",
      url: "https://react.dev/learn",
      cleanUrl: "https://react.dev/learn",
      domain: "react.dev",
      sourceLabel: "Chrome-工作",
      sources: ["Chrome-工作"],
      isExternal: false,
      isDuplicate: false,
      duplicateOfId: null,
      duplicateCount: 1,
      decision: null
    }
  ];

  const edgeImport = parseImportFileContent(
    "Edge-个人_2026-12-06.json",
    JSON.stringify([
      { title: "React Docs (Edge)", url: "https://react.dev/learn?utm_source=edge" },
      { title: "MDN Web Docs", url: "https://developer.mozilla.org/" }
    ])
  );

  assert.equal(inferSourceLabelFromFilename("Edge-个人_2026-12-06.json"), "Edge-个人");
  assert.equal(edgeImport.sourceLabel, "Edge-个人");

  const merged = mergeTabCollections(liveTabs, edgeImport.tabs);
  assert.equal(merged.totalCount, 3);
  assert.equal(merged.uniqueCount, 2);
  assert.equal(merged.duplicateCount, 1);
  assert.equal(merged.newUniqueAdded, 1);
  assert.equal(merged.crossDuplicateCount, 1);

  const primaryReact = merged.tabs.find((t) => t.cleanUrl === "https://react.dev/learn" && !t.isDuplicate);
  assert.equal(primaryReact.id, "live_1"); // live tab preferred as primary
  assert.deepEqual(primaryReact.sources, ["Chrome-工作", "Edge-个人"]);
  assert.equal(primaryReact.duplicateCount, 2);

  const stats = getSourceStats(merged.tabs);
  assert.equal(stats.length, 2);

  const afterRemove = removeTabsBySource(merged.tabs, "Edge-个人");
  assert.equal(afterRemove.removedCount, 2);
  assert.equal(afterRemove.tabs.length, 1);
  assert.deepEqual(afterRemove.tabs[0].sources, ["Chrome-工作"]);
  assert.equal(afterRemove.tabs[0].duplicateCount, 1);
});

test("3-level hierarchical grouping, Netscape HTML, Markdown, and Chrome bookmarks output", async () => {
  const categories = normalizeCategories([
    {
      key: "ai_llm",
      label: "AI 与大模型",
      color: "purple",
      description: "AI",
      children: [
        { key: "agents", label: "Agent 框架", description: "Agent" },
        { key: "models", label: "开源模型", description: "LLM" }
      ]
    },
    {
      key: "dev_code",
      label: "编程开发",
      color: "blue",
      description: "Dev"
    }
  ]);

  const tabs = [
    {
      id: "t1",
      title: "LangGraph",
      url: "https://langchain.com/langgraph",
      cleanUrl: "https://langchain.com/langgraph",
      sourceLabel: "Chrome-工作",
      sources: ["Chrome-工作", "Edge-个人"],
      decision: {
        finalCategory: "ai_llm",
        finalSubcategory: "agents",
        categoryConfidence: 0.95,
        valueScore: 3,
        valueLevel: 3
      }
    },
    {
      id: "t2",
      title: "Qwen3 Weights",
      url: "https://huggingface.co/Qwen",
      cleanUrl: "https://huggingface.co/Qwen",
      sourceLabel: "Edge-个人",
      sources: ["Edge-个人"],
      decision: {
        finalCategory: "ai_llm",
        finalSubcategory: "models",
        categoryConfidence: 0.88,
        valueScore: 2,
        valueLevel: 2
      }
    },
    {
      id: "t3",
      title: "Vite Guide",
      url: "https://vitejs.dev/guide",
      cleanUrl: "https://vitejs.dev/guide",
      sourceLabel: "Chrome-工作",
      sources: ["Chrome-工作"],
      decision: {
        finalCategory: "dev_code",
        categoryConfidence: 0.92,
        valueScore: 2,
        valueLevel: 2
      }
    }
  ];

  const grouped = groupTabsByFinalCategory(tabs, categories, { deduplicate: true });
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].key, "ai_llm");
  assert.equal(grouped[0].subgroups.length, 2);
  assert.equal(grouped[0].subgroups[0].label, "Agent 框架");
  assert.equal(grouped[1].subgroups.length, 0);

  const html = buildNetscapeBookmarkHtml(tabs, categories, {
    deduplicate: true,
    rootFolderName: "总书签库",
    includeSourceTag: true
  });
  assert.ok(html.includes("总书签库"));
  assert.ok(html.includes("AI 与大模型 (2)"));
  assert.ok(html.includes("Agent 框架 (1)"));
  assert.ok(html.includes("开源模型 (1)"));
  assert.ok(html.includes("★ [Chrome-工作 / Edge-个人] LangGraph"));

  // Round-trip: parse exported 3-level HTML back with our Netscape HTML parser!
  const roundTrip = parseNetscapeBookmarkHtml(html, { sourceLabel: "回环测试" });
  assert.equal(roundTrip.tabs.length, 3);
  assert.ok(roundTrip.tabs[0].existingGroupTitle.includes("AI 与大模型 (2) / Agent 框架 (1)"));

  const md = buildMarkdownReport(tabs, categories, { deduplicate: true, includeSourceTag: true });
  assert.ok(md.includes("## AI 与大模型 (2)"));
  assert.ok(md.includes("### Agent 框架 (1)"));
  assert.ok(md.includes("[Chrome-工作 / Edge-个人]"));

  // Mock chrome.bookmarks to verify 3-level folder creation
  const createdNodes = [];
  let seq = 10;
  globalThis.chrome = {
    bookmarks: {
      async get(id) {
        return [{ id }];
      },
      async create(node) {
        const created = { id: String(++seq), ...node };
        createdNodes.push(created);
        return created;
      }
    }
  };

  try {
    const bmRes = await saveToChromeBookmarks(tabs, categories, {
      parentId: "1",
      rootFolderName: "三层测试",
      deduplicate: true,
      includeSourceTag: true
    });
    assert.equal(bmRes.createdFolders, 2);
    assert.equal(bmRes.createdSubFolders, 2);
    assert.equal(bmRes.createdBookmarks, 3);

    const rootNode = createdNodes.find((n) => n.title === "三层测试");
    const aiFolder = createdNodes.find((n) => n.title === "AI 与大模型 (2)");
    const agentSub = createdNodes.find((n) => n.title === "Agent 框架 (1)");
    const langGraphBm = createdNodes.find((n) => n.url === "https://langchain.com/langgraph");
    assert.equal(aiFolder.parentId, rootNode.id);
    assert.equal(agentSub.parentId, aiFolder.id);
    assert.equal(langGraphBm.parentId, agentSub.id);
    assert.ok(langGraphBm.title.startsWith("★ [Chrome-工作 / Edge-个人] LangGraph"));
  } finally {
    delete globalThis.chrome;
  }
});

test("MV3 static integrity: manifest v3 valid, CSP clean, and all DOM IDs referenced by app.js exist in dashboard.html", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);

  const html = fs.readFileSync(path.join(ROOT, "dashboard.html"), "utf8");
  // No inline event handlers like onclick= / onchange=
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, "dashboard.html must not contain inline event handlers");
  // No inline script bodies
  const scriptMatches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  for (const m of scriptMatches) {
    assert.equal(m[2].trim(), "", "dashboard.html must not contain inline script body");
  }

  const appJs = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  const referencedIds = [...appJs.matchAll(/document\.getElementById\(["']([^"']+)["']\)/g)].map(
    (m) => m[1]
  );
  assert.ok(referencedIds.length > 30);
  for (const id of referencedIds) {
    assert.ok(
      html.includes(`id="${id}"`) || html.includes(`id='${id}'`),
      `Element id="${id}" referenced in js/app.js is missing from dashboard.html`
    );
  }
});
