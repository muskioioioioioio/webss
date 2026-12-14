import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CATEGORIES,
  computeCategoriesFingerprint,
  countCategoryTreeNodes,
  findCategoryNodeByPath,
  formatCategoryPath,
  getCategoryTreeMaxDepth,
  normalizeCategories,
  walkCategoryTree
} from "../js/categories.js";
import { DecisionApiError } from "../js/decisions-api.js";
import {
  buildMarkdownReport,
  buildNetscapeBookmarkHtml,
  groupTabsByFinalCategory,
  saveToChromeBookmarks
} from "../js/organizer.js";
import { classifyChoices, resolveEngine } from "../js/rounds-engine.js";
import * as R from "../js/rounds.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const mkTab = (n, extra = {}) => ({
  id: n,
  title: `Design Resource ${n}`,
  url: `https://example.com/page-${n}?utm_source=test`,
  cleanUrl: `https://example.com/page-${n}`,
  domain: "example.com",
  path: `/page-${n}`,
  sourceLabel: "Chrome-当前",
  sources: ["Chrome-当前"],
  ...extra
});

const sampleTabs = Array.from({ length: 24 }, (_, i) => mkTab(i));
const keysOf = (arr) => arr.map(R.tabKeyOf);

test("v2.8.2 递归目录树、每层「其他」兜底排序与严格重名防吞规则", () => {
  const s = R.createRoundsState();
  const root = R.addNode(s, { label: "UI设计", include: "视觉参考" });
  const fbRoot = R.ensureLevelFallback(s, null);
  const sub = R.addNode(s, { label: "排版", parentId: root.id });
  const sub2 = R.addNode(s, { label: "字体", parentId: sub.id });
  const sub3 = R.addNode(s, { label: "衬线体", parentId: sub2.id });
  assert.equal(R.getDepth(s, sub3.id), 4);

  // 添加更多同级目录后，「其他」兜底永远排在同级最后
  R.addNode(s, { label: "前端开发" });
  const topChildren = R.getChildren(s, null);
  assert.equal(topChildren.at(-1).id, fbRoot.id);
  assert.equal(topChildren.at(-1).isFallback, true);
  assert.equal(R.ensureLevelFallback(s, null).id, fbRoot.id);

  // 同级重名合并时不会静默丢掉新写的判断标准
  const merged = R.addNode(s, { label: "UI设计", include: "最新视觉规范", exclude: "后端代码" });
  assert.equal(merged.id, root.id);
  assert.equal(merged.include, "最新视觉规范");
  assert.equal(merged.exclude, "后端代码");

  // 显式创建模式遇重名直接报错
  assert.throws(() => R.addNode(s, { label: "UI设计", onDuplicate: "error" }), /同级已存在/);

  // 重命名和移动目录不允许制造同级重名，且禁止移动到自身子孙
  assert.equal(R.renameNode(s, root.id, "前端开发"), false);
  assert.equal(R.renameNode(s, root.id, "交互视觉"), true);
  assert.equal(R.moveNode(s, root.id, sub3.id), false);
  const anotherParent = R.addNode(s, { label: "临时区" });
  R.addNode(s, { label: "排版", parentId: anotherParent.id });
  assert.equal(R.moveNode(s, sub.id, anotherParent.id), false);
});

test("v2.8.2 口径一致统计、人工确认清除冲突负例与采纳收紧清除警告", () => {
  const s = R.createRoundsState();
  const a = R.addNode(s, { label: "UI设计", include: "界面" });
  R.ingestTabs(s, sampleTabs.slice(0, 5));
  R.assignTabs(s, keysOf(sampleTabs.slice(0, 4)), a.id, { source: R.SOURCE_HUMAN });
  R.returnToPool(s, keysOf(sampleTabs.slice(0, 3)));
  assert.equal(R.getNodesNeedingTightening(s).length, 1);

  // 假设历史还留有已不在当前 tabs 里的孤儿归属，getScopedStats 绝不能让 locked > total
  s.assignments["https://removed.example.com/ghost"] = {
    nodeId: a.id,
    source: R.SOURCE_HUMAN,
    confidence: 1,
    at: Date.now()
  };
  const scoped = R.getScopedStats(s, sampleTabs.slice(0, 5));
  assert.equal(scoped.total, 5);
  assert.equal(scoped.classified, 1);
  assert.equal(scoped.locked, 1);
  assert.equal(scoped.pool, 4);

  // 把被退回的第 0 条重新人工确认移回原目录，它不再出现在该目录负例里
  R.assignTabs(s, [R.tabKeyOf(sampleTabs[0])], a.id, { source: R.SOURCE_HUMAN });
  const negs = R.getNegativeExamples(s, sampleTabs.slice(0, 5), a.id);
  assert.equal(negs.some((t) => R.tabKeyOf(t) === R.tabKeyOf(sampleTabs[0])), false);

  // 采纳收紧标准后，退回警告横幅随之消除
  assert.equal(R.acceptTightenCriteria(s, a.id, { include: "仅视觉组件库", exclude: "源码仓库" }), true);
  assert.equal(R.getNodesNeedingTightening(s).length, 0);
  assert.equal(a.include, "仅视觉组件库");
});

test("v2.8.2 18页打包 Decision 请求、仅重跑缺失 ID、安全拦截二分及限流状态透传", async () => {
  const s = R.createRoundsState();
  const ui = R.addNode(s, { label: "UI设计", include: "UI 灵感", exclude: "代码" });
  const options = R.buildRoundOptions(s, ui.id);
  const batch18 = sampleTabs.slice(0, 18);

  const { body, idMap } = R.buildChoiceBatchDecisionRequest(batch18, options, R.ROUND_INSTRUCTIONS);
  assert.equal(idMap.length, 18);
  assert.equal(Object.keys(body.questions).length, 18);
  assert.ok(body.input.includes("[选项表]"));

  // 验证缺失条目只重跑缺失子集 + 400 安全拦截二分隔离 + 限流提示透传
  const calls = [];
  const rateStatuses = [];
  const eng = {
    mode: "decision",
    providerId: "gemini",
    decisionOk: true,
    geminiKey: "AIzaTestKey123",
    chatOk: false,
    decisionBatchSize: 18,
    decisionConcurrency: 1
  };

  const res = await classifyChoices(sampleTabs.slice(0, 20), options, R.ROUND_INSTRUCTIONS, eng, {
    decisionBatchSize: 18,
    onRateLimitStatus: (st) => rateStatuses.push(st),
    deps: {
      callDecisions: async (reqBody, _key, callOpts) => {
        const qKeys = Object.keys(reqBody.questions);
        calls.push(qKeys.length);
        callOpts.onRateLimitStatus?.({ phase: "retry429", attempt: 1, maxRetries: 4, remainSec: 5 });

        if (qKeys.length === 18) {
          // 故意漏掉第 17 条（r17），验证只拆小补跑缺失 1 条
          const answers = {};
          for (let i = 0; i < 17; i++) {
            answers[qKeys[i]] = { choice: ui.id, confidence: 0.92 };
          }
          return { answers, usageMetadata: { promptTokenCount: 900 } };
        }
        if (qKeys.length === 2 && reqBody.input.includes("page-18")) {
          // 模拟第 2 批含安全拦截页面，触发二分隔离
          throw new DecisionApiError("Safety blocked", { status: 400, isSafety: true });
        }
        if (qKeys.length === 1 && reqBody.input.includes("page-18")) {
          throw new DecisionApiError("Safety blocked", { status: 400, isSafety: true });
        }
        const answers = {};
        for (const qk of qKeys) {
          answers[qk] = { choice: R.NONE_KEY, confidence: 0.85 };
        }
        return { answers, usageMetadata: { promptTokenCount: 120 } };
      }
    }
  });

  // 18页批仅重跑缺失的 1 条；2页批二分拆成 1+1
  assert.deepEqual(calls.sort((a, b) => a - b), [1, 1, 1, 2, 18]);
  assert.equal(res.items.length, 20);
  assert.equal(res.items[0].choice, ui.id);
  assert.equal(res.items[17].choice, R.NONE_KEY);
  assert.equal(res.items[18].choice, null); // 单条被安全过滤安全跳过
  assert.equal(res.items[19].choice, R.NONE_KEY);
  assert.equal(res.failedCount, 1);
  assert.ok(rateStatuses.some((st) => st && st.phase === "retry429" && st.remainSec === 5));
});

test("v2.8.2 严格引擎隔离、服务商参数校验、401/429 快速中断与断点留存", async () => {
  // 1. custom_openai 缺少合法 URL 时明确报错
  const badCustom = resolveEngine({
    providerId: "custom_openai",
    classifyEngine: "active_provider_batch",
    providerConfigs: { custom_openai: { baseUrl: "not-a-url" } }
  });
  assert.equal(badCustom.chatOk, false);
  assert.equal(badCustom.textOk, false);
  assert.match(badCustom.error, /http\/https/);

  // 2. 本地与端侧 AI 约束并发=1，chrome_builtin 批量=8
  const builtinEng = resolveEngine({
    providerId: "chrome_builtin",
    classifyEngine: "active_provider_batch"
  });
  assert.equal(builtinEng.chatOk, true);
  assert.equal(builtinEng.chatConcurrency, 1);
  assert.equal(builtinEng.chatBatchSize, 8);

  // 3. 决策模型绝不回退聊天模型
  const s = R.createRoundsState();
  const n1 = R.addNode(s, { label: "UI设计", include: "UI" });
  const opts = R.buildRoundOptions(s, n1.id);
  const eng = {
    mode: "decision",
    providerId: "deepseek",
    decisionOk: true,
    geminiKey: "AIzaTest",
    chatOk: true,
    chatConfig: { providerId: "deepseek", apiKey: "sk-test" },
    decisionBatchSize: 2,
    decisionConcurrency: 1
  };

  let chatCalled = false;
  await assert.rejects(
    classifyChoices(sampleTabs.slice(0, 4), opts, R.ROUND_INSTRUCTIONS, eng, {
      deps: {
        callDecisions: async () => {
          throw new DecisionApiError("Unauthorized", { status: 401, isAuthError: true });
        },
        callChat: async () => {
          chatCalled = true;
          return { text: "{}" };
        }
      }
    }),
    /未自动切换其他模型/
  );
  assert.equal(chatCalled, false);

  // 4. 跑完第 1 批后第 2 批遇到 429 立即中断，不空转剩余批次且保留第 1 批进度
  let decisionCalls = 0;
  let savedBatches = 0;
  const partialRes = await classifyChoices(sampleTabs.slice(0, 6), opts, R.ROUND_INSTRUCTIONS, eng, {
    decisionBatchSize: 2,
    onBatchDone: () => {
      savedBatches += 1;
    },
    deps: {
      callDecisions: async (reqBody) => {
        decisionCalls += 1;
        if (decisionCalls >= 2) {
          throw new DecisionApiError("Too Many Requests", { status: 429, isRateLimit: true });
        }
        const answers = {};
        for (const k of Object.keys(reqBody.questions)) {
          answers[k] = { choice: n1.id, confidence: 0.9 };
        }
        return { answers, usageMetadata: { promptTokenCount: 50 } };
      }
    }
  });
  assert.equal(decisionCalls, 2); // 第 3 批直接被中断，没有继续撞墙
  assert.equal(savedBatches, 1);
  assert.equal(partialRes.items[0].choice, n1.id);
  assert.equal(partialRes.items[1].choice, n1.id);
  assert.equal(partialRes.items[2].choice, null);
  assert.match(partialRes.fatalError, /速率保护/);
});

test("v2.8.2 聊天解析不伪造 50% 置信度、目录直属子聚类与验证失败数显式汇报", () => {
  const opts = [{ id: "n1", desc: "UI" }, { id: R.NONE_KEY, desc: "other" }];
  const chatRaw = JSON.stringify({
    results: [
      { id: "r0", choice: "n1" }, // 故意缺少 confidence
      { id: "r1", choice: "n1", confidence: 0.88 }
    ]
  });
  const parsed = R.parseChoiceChatResponse(chatRaw, sampleTabs.slice(0, 2), opts);
  assert.equal(parsed[0], null); // 绝不伪造 0.5
  assert.equal(parsed[1].confidence, 0.88);

  // 子目录聚类明确区分 node（当前目录直属网页）与 pool（未分类池）
  const s = R.createRoundsState();
  const ui = R.addNode(s, { label: "UI设计", include: "界面设计" });
  const nodeMsgs = R.buildClusterMessages(s, sampleTabs.slice(0, 5), { parentId: ui.id, sourceKind: "node" });
  assert.match(nodeMsgs.messages[1].content, /直属于「UI设计」/);
  const poolMsgs = R.buildClusterMessages(s, sampleTabs.slice(0, 5), { parentId: ui.id, sourceKind: "pool" });
  assert.match(poolMsgs.messages[1].content, /从未分类网页中/);

  // 全量验证报告显式统计 failed 条数，不静默丢弃
  R.assignTabs(s, keysOf(sampleTabs.slice(0, 3)), ui.id, { source: R.SOURCE_AI });
  const auditRep = R.computeAuditReport(s, [
    { key: R.tabKeyOf(sampleTabs[0]), choice: ui.id, confidence: 0.9 },
    { key: R.tabKeyOf(sampleTabs[1]), choice: null, confidence: 0 },
    { key: R.tabKeyOf(sampleTabs[2]), choice: R.NONE_KEY, confidence: 0.9 }
  ]);
  assert.equal(auditRep.judged, 2);
  assert.equal(auditRep.failed, 1);
  assert.equal(auditRep.agree, 1);
  assert.equal(auditRep.disagree, 1);
});

test("v2.8.2 主工作台数据双向互通与 JSON 备份恢复往返", () => {
  const mainCats = normalizeCategories([
    ...DEFAULT_CATEGORIES.slice(0, 2),
    {
      key: "design_ui",
      label: "UI设计",
      color: "pink",
      description: "收录：界面参考；不收录：后端代码",
      children: [{ key: "colors", label: "配色", description: "配色工具" }]
    }
  ]);
  const mainTabs = [
    mkTab(0, {
      decision: {
        status: "done",
        finalCategory: "design_ui",
        finalSubcategory: "colors",
        categoryConfidence: 0.91,
        manualOverride: true
      }
    }),
    mkTab(1, { decision: null })
  ];

  const s = R.createRoundsState();
  const imp = R.importMainCategoriesIntoRounds(s, mainCats, mainTabs);
  assert.ok(imp.addedNodes >= 4);
  assert.equal(imp.importedAssignments, 1);
  const colorNode = s.nodes.find((n) => n.label === "配色");
  assert.ok(colorNode);
  assert.equal(s.assignments[R.tabKeyOf(mainTabs[0])].nodeId, colorNode.id);
  assert.equal(s.assignments[R.tabKeyOf(mainTabs[0])].source, R.SOURCE_HUMAN);

  // 备份 JSON 校验与往返恢复
  assert.throws(() => R.parseRoundsBackupJson("{bad json"), /合法的 JSON/);
  assert.throws(() => R.parseRoundsBackupJson("{}"), /缺少目录树数据/);
  const restored = R.parseRoundsBackupJson(JSON.stringify(s));
  assert.equal(restored.nodes.length, s.nodes.length);
  assert.deepEqual(restored.assignments, s.assignments);

  // 导回主工作台兼容格式
  const exported = R.exportRoundsToMainState(restored, mainTabs);
  const exportedUi = exported.categories.find((c) => c.label === "UI设计");
  assert.ok(exportedUi);
  assert.ok(exportedUi.children.some((c) => c.label === "配色"));
  const syncedTab0 = exported.assignmentsByKey[R.tabKeyOf(mainTabs[0])];
  assert.equal(syncedTab0.finalCategory, exportedUi.key);
  assert.equal(syncedTab0.manualOverride, true);
});

test("v2.8.2 安全网址校验与视图层静态防呆完整性检查", () => {
  assert.equal(R.isSafeHttpUrl("https://example.com/a"), true);
  assert.equal(R.isSafeHttpUrl("http://localhost:3000"), true);
  assert.equal(R.isSafeHttpUrl("javascript:alert(1)"), false);
  assert.equal(R.isSafeHttpUrl("data:text/html,<script>"), false);
  assert.equal(R.isSafeHttpUrl("chrome://settings"), false);

  const viewSrc = fs.readFileSync(path.join(ROOT, "js/rounds-view.js"), "utf8");
  assert.equal(/\.innerHTML\s*=/.test(viewSrc), false, "js/rounds-view.js must never assign innerHTML");
  assert.equal(/运行时.*自动生成/.test(viewSrc), false, "js/rounds-view.js must not show false auto-criteria promise");
  // 验证与迁移弹窗均不默认打勾
  assert.ok(viewSrc.includes('type: "checkbox", checked: false'), "migration/audit checkboxes must start unchecked");
});

test("v2.8.2 决策 Key 与对话 Key 严格物理隔离（绝不互相读取或串用）", () => {
  // 1. 仅配了 Gemini 对话 Key、未配决策专用 Key 时，decision 模式必须拒绝运行且不读取 chat Key
  const onlyChat = resolveEngine({
    providerId: "gemini",
    classifyEngine: "gemini_decision",
    decisionApiKey: "",
    providerConfigs: {
      gemini: { apiKey: "AIzaCHAT_ONLY_1234567890", model: "gemini-4-hydrogen" }
    }
  });
  assert.equal(onlyChat.mode, "decision");
  assert.equal(onlyChat.decisionOk, false);
  assert.equal(onlyChat.geminiKey, "");
  assert.equal(onlyChat.textOk, true);
  assert.match(onlyChat.error, /决策模型专用 API Key/);

  // 2. 仅配了决策专用 Key、未配对话 Key 时，decisionOk=true 而 textOk=false 且 chatConfig.apiKey 为空
  const onlyDecision = resolveEngine({
    providerId: "gemini",
    classifyEngine: "gemini_decision",
    decisionApiKey: "AIzaDECISION_ONLY_9876543210",
    providerConfigs: {
      gemini: { apiKey: "", model: "gemini-4-hydrogen" }
    }
  });
  assert.equal(onlyDecision.decisionOk, true);
  assert.equal(onlyDecision.geminiKey, "AIzaDECISION_ONLY_9876543210");
  assert.equal(onlyDecision.textOk, false);
  assert.equal(onlyDecision.chatConfig.apiKey, "");

  // 3. 静态 DOM 与 app.js 隔离校验
  const html = fs.readFileSync(path.join(ROOT, "dashboard.html"), "utf8");
  assert.match(html, /<div class="field-group" id="separateGeminiKeyBox">/);
  assert.doesNotMatch(html, /id="separateGeminiKeyBox"[^>]*\bhidden\b/);
  for (const id of ["toggleDecisionKeyBtn", "testDecisionKeyBtn", "decisionKeyTestStatus"]) {
    assert.ok(html.includes(`id="${id}"`), `dashboard.html missing #${id}`);
  }

  const appSrc = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  assert.equal(/allowBatchFallback/.test(appSrc), false, "app.js must never silently fall back from decision to chat");
  assert.equal(
    /testDecisionApiKey\s*\(\s*cfg\.apiKey\s*\)/.test(appSrc),
    false,
    "app.js handleProbeAndTest must never test decision endpoint with chat key"
  );
  assert.equal(
    /geminiDecisionKeyInput[\s\S]{0,400}providerConfigs\.gemini\.apiKey/.test(appSrc),
    false,
    "geminiDecisionKeyInput must never read or write providerConfigs.gemini.apiKey"
  );
});

test("v2.8.2 updateNode、mergeNodes 与 reorderSiblingNode 完整增删改合与防环校验", () => {
  const s = R.createRoundsState();
  const rootA = R.addNode(s, { label: "设计", color: "pink", include: "UI" });
  const rootB = R.addNode(s, { label: "工程", color: "blue", include: "代码" });
  const childA1 = R.addNode(s, { label: "排版", parentId: rootA.id, include: "字体" });
  const childB1 = R.addNode(s, { label: "排版", parentId: rootB.id, include: "文档排版" });
  const childB2 = R.addNode(s, { label: "组件", parentId: rootB.id });
  const fbA = R.ensureLevelFallback(s, rootA.id);
  const fbB = R.ensureLevelFallback(s, rootB.id);

  // 1. updateNode：同时改名、换色、改标准，且拒绝重名或移入子孙目录
  const updOk = R.updateNode(s, childA1.id, {
    label: "字体排版",
    color: "purple",
    include: "OpenType 字体",
    exclude: "后端框架"
  });
  assert.equal(updOk.ok, true);
  assert.equal(childA1.label, "字体排版");
  assert.equal(childA1.color, "purple");
  assert.equal(childA1.include, "OpenType 字体");

  // 禁止把父目录移入自己的子目录
  const cycleFail = R.updateNode(s, rootA.id, { parentId: childA1.id });
  assert.equal(cycleFail.ok, false);
  assert.match(cycleFail.error, /自身或子目录/);

  // 禁止同级重名
  const dupFail = R.updateNode(s, rootA.id, { label: "工程" });
  assert.equal(dupFail.ok, false);
  assert.match(dupFail.error, /同级已存在/);

  // 2. mergeNodes：迁移网页、清理冲突负例、保留冲突名称子目录并合并兜底子目录
  R.assignTabs(s, ["https://a.test/1"], childA1.id, { source: R.SOURCE_HUMAN });
  R.assignTabs(s, ["https://b.test/1"], rootB.id, { source: R.SOURCE_AI });
  R.assignTabs(s, ["https://fb.test/1"], fbB.id, { source: R.SOURCE_AI });
  s.rejections["https://b.test/1"] = [rootA.id]; // 会被映射为目标 rootA 并自动去重移除冲突自身负例
  s.rejections["https://pool.test/1"] = [rootB.id, rootA.id];

  // 不能把父目录合并进自己子目录
  assert.throws(() => R.mergeNodes(s, rootA.id, childA1.id), /子目录/);

  // 将 childA1 的标题临时改回与 childB1 同名后不报错：在 childB1 下再新建同名以验证冲突消毒
  R.updateNode(s, childB1.id, { label: "字体排版" });
  const mergeRes = R.mergeNodes(s, rootB.id, rootA.id);
  assert.equal(mergeRes.ok, true);
  assert.equal(mergeRes.movedTabs, 1);
  assert.equal(R.getNode(s, rootB.id), null);
  assert.equal(s.assignments["https://b.test/1"].nodeId, rootA.id);
  assert.equal(s.assignments["https://fb.test/1"].nodeId, fbA.id); // 兜底子目录安全合并到 fbA
  assert.equal(s.rejections["https://b.test/1"], undefined);
  assert.deepEqual(s.rejections["https://pool.test/1"], [rootA.id]);
  // 冲突名称的直接子目录被平滑更名保留在 rootA 下
  const childrenUnderA = R.getChildren(s, rootA.id);
  assert.ok(childrenUnderA.some((c) => c.id === childB1.id && c.label.includes("合并")));
  assert.ok(childrenUnderA.some((c) => c.id === childB2.id && c.parentId === rootA.id));
  assert.equal(childrenUnderA[childrenUnderA.length - 1].id, fbA.id); // 兜底始终在最末

  // 3. reorderSiblingNode：重排同级目录，同时保持兜底在末位且不允许重排兜底
  const reordered = R.reorderSiblingNode(s, childB2.id, childA1.id, "before");
  assert.equal(reordered, true);
  const orderedLabels = R.getChildren(s, rootA.id).map((c) => c.label);
  assert.equal(orderedLabels[0], "组件");
  assert.equal(orderedLabels[orderedLabels.length - 1], "其他");
  assert.equal(R.reorderSiblingNode(s, fbA.id, childA1.id, "before"), false);
});

test("N 级目录：4 层递归归一化、指纹感知、遍历查找与深度统计", () => {
  const treeV1 = normalizeCategories([
    {
      key: "ai",
      label: "AI 大模型",
      color: "purple",
      description: "AI 工具与模型",
      children: [
        {
          key: "agent_fw",
          label: "Agent 框架",
          color: "blue",
          description: "智能体开发框架",
          children: [
            {
              key: "mcp",
              label: "MCP 协议",
              color: "cyan",
              description: "Model Context Protocol",
              children: [
                {
                  key: "local_tools",
                  label: "本地工具",
                  color: "green",
                  description: "本地调试与 CLI"
                }
              ]
            }
          ]
        }
      ]
    }
  ]);

  assert.equal(getCategoryTreeMaxDepth(treeV1), 4);
  // root "ai" + "other", plus 3 deeper custom nodes = 5 (walkCategoryTree 默认忽略子级 other 兜底)
  assert.equal(countCategoryTreeNodes(treeV1), 5);

  const deepPath = ["ai", "agent_fw", "mcp", "local_tools"];
  const deepNode = findCategoryNodeByPath(treeV1, deepPath);
  assert.ok(deepNode);
  assert.equal(deepNode.label, "本地工具");
  assert.equal(deepNode.color, "green");
  assert.equal(
    formatCategoryPath(treeV1, deepPath),
    "AI 大模型 / Agent 框架 / MCP 协议 / 本地工具"
  );

  const visitedDepths = [];
  walkCategoryTree(treeV1, ({ pathKeys, depth }) => {
    visitedDepths.push(`${depth}:${pathKeys.join("/")}`);
  });
  assert.ok(visitedDepths.includes("3:ai/agent_fw/mcp/local_tools"));
  assert.equal(
    visitedDepths.some((v) => v.includes("agent_fw/other")),
    false,
    "walkCategoryTree 默认应隐藏子级 internal other 兜底节点"
  );

  const fp1 = computeCategoriesFingerprint(treeV1);
  const treeV2 = structuredClone(treeV1);
  findCategoryNodeByPath(treeV2, deepPath).description = "MCP CLI 与 IDE Bridge";
  const fp2 = computeCategoriesFingerprint(treeV2);
  assert.notEqual(fp1, fp2, "第 4 级判断标准修改必须引起结构指纹变化");
});

test("N 级目录：importMainCategoriesIntoRounds 与 exportRoundsToMainState 4 层无损往返", () => {
  const mainCats = normalizeCategories([
    {
      key: "ai",
      label: "AI 大模型",
      color: "purple",
      children: [
        {
          key: "agent_fw",
          label: "Agent 框架",
          color: "blue",
          children: [
            {
              key: "mcp",
              label: "MCP 协议",
              children: [{ key: "local_tools", label: "本地工具", description: "CLI & Inspector" }]
            }
          ]
        }
      ]
    }
  ]);

  const tabDeep = mkTab(101, {
    title: "MCP Inspector",
    url: "https://mcp.example.com/inspector",
    cleanUrl: "https://mcp.example.com/inspector",
    decision: {
      status: "done",
      finalCategory: "ai",
      finalSubcategory: "agent_fw",
      finalCategoryPath: ["ai", "agent_fw", "mcp", "local_tools"],
      categoryConfidence: 0.94,
      manualOverride: true
    }
  });
  const tabMid = mkTab(102, {
    title: "MCP Spec",
    url: "https://mcp.example.com/spec",
    cleanUrl: "https://mcp.example.com/spec",
    decision: {
      status: "done",
      finalCategory: "ai",
      finalSubcategory: "agent_fw",
      finalCategoryPath: ["ai", "agent_fw", "mcp"],
      categoryConfidence: 0.88,
      manualOverride: false
    }
  });

  const rs = R.createRoundsState();
  const imp = R.importMainCategoriesIntoRounds(rs, mainCats, [tabDeep, tabMid]);
  assert.equal(imp.importedAssignments, 2);

  const deepAssign = rs.assignments[R.tabKeyOf(tabDeep)];
  const midAssign = rs.assignments[R.tabKeyOf(tabMid)];
  assert.ok(deepAssign);
  assert.ok(midAssign);
  assert.equal(R.getDepth(rs, deepAssign.nodeId), 4);
  assert.equal(R.getDepth(rs, midAssign.nodeId), 3);

  const exported = R.exportRoundsToMainState(rs, [tabDeep, tabMid]);
  assert.equal(getCategoryTreeMaxDepth(exported.categories), 4);
  const expDeep = exported.assignmentsByKey[R.tabKeyOf(tabDeep)];
  const expMid = exported.assignmentsByKey[R.tabKeyOf(tabMid)];
  assert.equal(expDeep.finalCategoryPath.length, 4);
  assert.equal(expMid.finalCategoryPath.length, 3);
  assert.equal(
    findCategoryNodeByPath(exported.categories, expDeep.finalCategoryPath)?.label,
    "本地工具"
  );
  assert.equal(
    findCategoryNodeByPath(exported.categories, expMid.finalCategoryPath)?.label,
    "MCP 协议"
  );
});

test("N 级目录：organizer.js 4 层递归分组、Netscape HTML、Markdown 与 Chrome 书签树导出", async () => {
  const cats = normalizeCategories([
    {
      key: "ai",
      label: "AI 大模型",
      color: "purple",
      children: [
        {
          key: "agent_fw",
          label: "Agent 框架",
          children: [
            {
              key: "mcp",
              label: "MCP 协议",
              children: [{ key: "local_tools", label: "本地工具" }]
            }
          ]
        }
      ]
    }
  ]);

  const tab4 = mkTab(201, {
    title: "Local MCP CLI",
    url: "https://cli.mcp.dev/docs",
    cleanUrl: "https://cli.mcp.dev/docs",
    decision: {
      status: "done",
      finalCategory: "ai",
      finalSubcategory: "agent_fw",
      finalCategoryPath: ["ai", "agent_fw", "mcp", "local_tools"],
      categoryConfidence: 0.96,
      valueLevel: 3,
      valueScore: 3
    }
  });
  const tab3Direct = mkTab(202, {
    title: "MCP Overview",
    url: "https://spec.mcp.dev",
    cleanUrl: "https://spec.mcp.dev",
    decision: {
      status: "done",
      finalCategory: "ai",
      finalSubcategory: "agent_fw",
      finalCategoryPath: ["ai", "agent_fw", "mcp"],
      categoryConfidence: 0.91,
      valueLevel: 2,
      valueScore: 2
    }
  });

  const groups = groupTabsByFinalCategory([tab4, tab3Direct], cats, { deduplicate: true });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].subgroups[0].key, "agent_fw");
  assert.equal(groups[0].subgroups[0].subgroups[0].key, "mcp");
  assert.equal(groups[0].subgroups[0].subgroups[0].directTabs.length, 1);
  assert.equal(groups[0].subgroups[0].subgroups[0].subgroups[0].key, "local_tools");
  assert.equal(groups[0].subgroups[0].subgroups[0].subgroups[0].tabs[0].url, "https://cli.mcp.dev/docs");

  const html = buildNetscapeBookmarkHtml([tab4, tab3Direct], cats);
  assert.ok(html.includes("AI 大模型 (2)"));
  assert.ok(html.includes("Agent 框架 (2)"));
  assert.ok(html.includes("MCP 协议 (2)"));
  assert.ok(html.includes("本地工具 (1)"));
  assert.ok(html.includes('HREF="https://cli.mcp.dev/docs"'));

  const md = buildMarkdownReport([tab4, tab3Direct], cats);
  assert.ok(md.includes("## AI 大模型 (2)"));
  assert.ok(md.includes("### Agent 框架 (2)"));
  assert.ok(md.includes("#### MCP 协议 (2)"));
  assert.ok(md.includes("##### 本地工具 (1)"));

  const createdNodes = [];
  let seq = 10;
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    bookmarks: {
      get: async (id) => ({ id, title: "书签栏" }),
      getTree: async () => [{ id: "0", children: [{ id: "1" }] }],
      create: async (arg) => {
        const node = { id: String(++seq), ...arg };
        createdNodes.push(node);
        return node;
      }
    }
  };
  try {
    const res = await saveToChromeBookmarks([tab4, tab3Direct], cats, {
      rootFolderName: "Test-N-Level"
    });
    assert.equal(res.createdFolders, 1);
    assert.equal(res.createdSubFolders, 3);
    assert.equal(res.createdBookmarks, 2);
    const localFolder = createdNodes.find((n) => n.title === "本地工具 (1)");
    const leafBm = createdNodes.find((n) => n.url === "https://cli.mcp.dev/docs");
    assert.ok(localFolder);
    assert.ok(leafBm);
    assert.equal(leafBm.parentId, localFolder.id);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test("去锁定设计：node-direct 可细分人工确认父级网页，unlockTabs 支持退回 AI 暂定", () => {
  const s = R.createRoundsState();
  const root = R.addNode(s, { label: "AI 大模型" });
  const child = R.addNode(s, { label: "Agent 框架", parentId: root.id });
  const tab = mkTab(301, { url: "https://agent.test/1", cleanUrl: "https://agent.test/1" });
  const k = R.tabKeyOf(tab);

  R.assignTabs(s, [k], root.id, { source: R.SOURCE_HUMAN, confidence: 1 });
  assert.equal(R.isLocked(s.assignments[k]), true);

  // 从父节点直属池继续拆分到子节点时，不被人工确认状态阻止
  const splitRes = R.applyRoundResults(
    s,
    child.id,
    [{ key: k, choice: child.id, confidence: 0.92 }],
    { scope: "node-direct", threshold: 0.7 }
  );
  assert.deepEqual(splitRes.moved, [k]);
  assert.equal(s.assignments[k].nodeId, child.id);
  assert.equal(s.assignments[k].source, R.SOURCE_AI);
  assert.equal(R.isLocked(s.assignments[k]), false);

  // 重新确认后再执行 unlockTabs
  assert.equal(R.confirmTabs(s, [k]), 1);
  assert.equal(R.isLocked(s.assignments[k]), true);
  assert.equal(R.unlockTabs(s, [k]), 1);
  assert.equal(R.isLocked(s.assignments[k]), false);
  assert.equal(s.assignments[k].source, R.SOURCE_AI);
});


