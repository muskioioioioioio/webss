import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_CATEGORIES, normalizeCategories } from "../js/categories.js";
import {
  ARCHITECT_PROMPT_PRESETS,
  DECISION_MODEL_GUIDE,
  NAMING_STYLES,
  TAXONOMY_METHODOLOGIES,
  buildArchitectContextSnapshot,
  buildArchitectMessages,
  buildArchitectSystemPrompt,
  buildSingleTurnClipboardPrompt,
  diffCategories,
  getMethodologyById,
  getNamingStyleById,
  parseArchitectResponse
} from "../js/taxonomy-architect.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("preset methodologies, naming styles, prompt capsules, and decision model guide are complete and MECE-safe", () => {
  assert.equal(TAXONOMY_METHODOLOGIES.length, 6);
  for (const m of TAXONOMY_METHODOLOGIES) {
    assert.ok(m.id && m.name && m.tagline && m.guidance);
    assert.ok(Array.isArray(m.categories) && m.categories.length >= 6);
    assert.equal(
      m.categories.some((c) => c.key === "other"),
      true,
      `methodology ${m.id} must include explicit other fallback`
    );
    for (const c of m.categories) {
      assert.match(c.key, /^[a-z0-9_-]+$/);
      assert.ok(c.description.length >= 15);
    }
  }

  assert.equal(NAMING_STYLES.length, 5);
  assert.equal(NAMING_STYLES[0].id, "tag_concise");
  assert.equal(getNamingStyleById("numbered_emoji").id, "numbered_emoji");
  assert.equal(ARCHITECT_PROMPT_PRESETS.length, 6);
  assert.equal(DECISION_MODEL_GUIDE.scenarios.length, 4);
  assert.equal(DECISION_MODEL_GUIDE.goldenRules.length, 5);
  assert.equal(DECISION_MODEL_GUIDE.workflowSteps.length, 4);
  assert.equal(getMethodologyById("para").id, "para");
  assert.equal(getNamingStyleById("numbered_emoji").id, "numbered_emoji");
});

test("buildArchitectContextSnapshot captures domain stats, category counts, and lowest-confidence review tabs", () => {
  const cats = normalizeCategories(DEFAULT_CATEGORIES);
  const tabs = [
    {
      id: "1",
      domain: "github.com",
      title: "langgraph repo",
      url: "https://github.com/langchain-ai/langgraph",
      isDuplicate: false,
      decision: {
        finalCategory: "ai_llm",
        categoryConfidence: 0.92,
        topCandidates: [{ key: "ai_llm", prob: 0.92 }]
      }
    },
    {
      id: "2",
      domain: "notion.so",
      title: "Dashboard",
      url: "https://notion.so/home",
      isDuplicate: false,
      decision: {
        finalCategory: "__review__",
        categoryConfidence: 0.42,
        topCandidates: [
          { key: "work_productivity", prob: 0.42 },
          { key: "ai_llm", prob: 0.38 }
        ]
      }
    },
    {
      id: "3",
      domain: "github.com",
      title: "langgraph duplicate",
      url: "https://github.com/langchain-ai/langgraph",
      isDuplicate: true,
      decision: { finalCategory: "ai_llm", categoryConfidence: 0.92 }
    }
  ];

  const snap = buildArchitectContextSnapshot(tabs, cats);
  assert.equal(snap.totalTabs, 3);
  assert.equal(snap.uniqueCount, 2);
  assert.equal(snap.classifiedCount, 2);
  assert.equal(snap.reviewCount, 1);
  assert.equal(snap.reviewSampleLines.length, 1);
  assert.ok(snap.reviewSampleLines[0].includes("Dashboard"));
  assert.ok(snap.reviewSampleLines[0].includes("work_productivity:42%"));

  const aiCat = snap.compactCategories.find((c) => c.key === "ai_llm");
  assert.equal(aiCat.count, 1);
});

test("buildArchitectMessages and clipboard prompt preserve multi-turn history and methodology/naming instructions", () => {
  const cats = normalizeCategories(DEFAULT_CATEGORIES);
  const history = [
    { role: "user", content: "按 PARA 重排" },
    {
      role: "assistant",
      reply: "已生成 PARA 草案",
      tips: ["保持互斥"],
      proposedCategories: getMethodologyById("para").categories
    },
    {
      role: "assistant",
      reply: "请求失败：临时异常",
      tips: [],
      proposedCategories: null,
      isError: true
    }
  ];

  const msgs = buildArchitectMessages(history, "把设计和学习合并", [], cats, {
    methodologyId: "para",
    namingStyleId: "numbered_emoji"
  });

  assert.equal(msgs.length, 4);
  assert.equal(msgs.some((m) => m.content.includes("请求失败：临时异常")), false);
  assert.equal(msgs[0].role, "system");
  assert.ok(msgs[0].content.includes("PARA"));
  assert.ok(msgs[0].content.includes("两位序号"));
  assert.equal(msgs[1].role, "user");
  assert.equal(msgs[2].role, "assistant");
  assert.equal(msgs[3].role, "user");
  assert.equal(msgs[3].content, "把设计和学习合并");

  const clip = buildSingleTurnClipboardPrompt("帮我检查重叠", history, [], cats, {
    methodologyId: "dev_geek",
    namingStyleId: "bilingual"
  });
  assert.ok(clip.includes("研发 / 极客知识库"));
  assert.ok(clip.includes("此前对话摘要"));
  assert.ok(clip.includes("帮我检查重叠"));
  assert.equal(clip.includes("请求失败：临时异常"), false);
});

test("parseArchitectResponse handles strict JSON, fenced JSON, raw category array, and plain prose", () => {
  const strict = parseArchitectResponse(
    JSON.stringify({
      reply: "已合并两个重叠分类",
      tips: ["在 description 中增加排除词"],
      proposed_categories: [
        { key: "ai_dev", label: "01 🤖 AI 与开发", color: "purple", description: "AI 与编程技术" },
        { key: "other", label: "99 📦 其他", color: "grey", description: "兜底" }
      ]
    })
  );
  assert.equal(strict.reply, "已合并两个重叠分类");
  assert.deepEqual(strict.tips, ["在 description 中增加排除词"]);
  assert.equal(strict.proposedCategories.length, 2);

  const fenced = parseArchitectResponse(
    '```json\n{"reply":"仅解答问题","tips":[],"proposed_categories":null}\n```'
  );
  assert.equal(fenced.reply, "仅解答问题");
  assert.equal(fenced.proposedCategories, null);

  const rawArr = parseArchitectResponse(
    JSON.stringify([
      { key: "tools", label: "效率工具", description: "在线效率软件" },
      { key: "reading", label: "深度阅读", description: "文章教程" }
    ])
  );
  assert.equal(rawArr.proposedCategories.length, 3); // auto-appends other

  const prose = parseArchitectResponse("建议你先按 PARA 拆成 8 个目录，再跑决策模型。");
  assert.ok(prose.reply.includes("PARA"));
  assert.equal(prose.proposedCategories, null);
});

test("diffCategories accurately identifies added, modified, removed, and unchanged categories", () => {
  const current = normalizeCategories([
    { key: "ai_llm", label: "AI", description: "旧描述" },
    { key: "shopping", label: "购物", description: "电商比价" },
    { key: "other", label: "其他", description: "兜底" }
  ]);
  const proposed = normalizeCategories([
    { key: "ai_llm", label: "01 🤖 AI 与大模型", description: "新互斥描述" },
    { key: "dev_code", label: "02 💻 编程开发", description: "代码与文档" },
    { key: "other", label: "其他", description: "兜底" }
  ]);

  const diff = diffCategories(current, proposed);
  assert.equal(diff.hasChanges, true);
  assert.equal(diff.added.length, 1);
  assert.equal(diff.added[0].key, "dev_code");
  assert.equal(diff.modified.length, 1);
  assert.equal(diff.modified[0].next.key, "ai_llm");
  assert.equal(diff.removed.length, 1);
  assert.equal(diff.removed[0].key, "shopping");
  assert.equal(diff.unchanged.length, 1);
});

test("v2.7 manifest version and system prompt guide integrity", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(manifest.version, "2.11.0");

  const snap = buildArchitectContextSnapshot([], normalizeCategories(DEFAULT_CATEGORIES));
  const sys = buildArchitectSystemPrompt(snap);
  assert.ok(sys.includes("gemini-decision-1"));
  assert.ok(sys.includes("MECE"));
});
