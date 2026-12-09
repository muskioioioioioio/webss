import test from "node:test";
import assert from "node:assert/strict";
import * as R from "../js/rounds.js";

const mk = (n, extra = {}) => ({
  id: n,
  title: `Page ${n}`,
  url: `https://ex.com/${n}`,
  cleanUrl: `https://ex.com/${n}`,
  domain: "ex.com",
  path: `/${n}`,
  ...extra
});
const tabs = Array.from({ length: 10 }, (_, i) => mk(i));
const keys = (arr) => arr.map(R.tabKeyOf);

function setup() {
  const s = R.createRoundsState();
  R.ingestTabs(s, tabs);
  return s;
}

test("递归目录树：任意深度、同级同名去重、环保护", () => {
  const s = R.createRoundsState();
  const a = R.addNode(s, { label: "UI设计" });
  const b = R.addNode(s, { label: "参考", parentId: a.id });
  const c = R.addNode(s, { label: "Dribbble", parentId: b.id });
  const d = R.addNode(s, { label: "配色", parentId: c.id });
  assert.equal(R.getDepth(s, d.id), 4);
  assert.equal(R.addNode(s, { label: "UI设计" }).id, a.id);
  assert.deepEqual(R.getDescendantIds(s, a.id).sort(), [b.id, c.id, d.id].sort());
  assert.equal(R.moveNode(s, a.id, d.id), false);
  assert.equal(R.moveNode(s, d.id, a.id), true);
  assert.throws(() => R.addNode(s, { label: " " }));
  const norm = R.normalizeRoundsState(JSON.parse(JSON.stringify(s)));
  assert.equal(norm.nodes.length, 4);
  const broken = JSON.parse(JSON.stringify(s));
  broken.nodes[0].parentId = broken.nodes[1].id;
  broken.nodes[1].parentId = broken.nodes[0].id;
  const fixed = R.normalizeRoundsState(broken);
  assert.ok(fixed.nodes.some((n) => n.parentId === null));
});

test("增量导入：新增进池并带新标记，不重复", () => {
  const s = setup();
  assert.equal(R.getPoolTabs(s, tabs).length, 10);
  assert.equal(R.ingestTabs(s, tabs), 0);
  const extra = [mk(100), mk(100, { id: 101, isDuplicate: true })];
  assert.equal(R.ingestTabs(s, extra), 1);
  assert.equal(s.known[R.tabKeyOf(extra[0])].isNew, true);
  R.clearNewFlags(s);
  assert.equal(s.known[R.tabKeyOf(extra[0])].isNew, false);
});

test("判断标准公式 format / parse 往返", () => {
  const f = R.formatCriteria({ label: "x", include: "界面设计灵感", exclude: "纯前端代码教程" });
  assert.equal(f, "收录：界面设计灵感；不收录：纯前端代码教程");
  assert.deepEqual(R.parseCriteria(f), { include: "界面设计灵感", exclude: "纯前端代码教程" });
  assert.deepEqual(R.parseCriteria("只有收录"), { include: "只有收录", exclude: "" });
});

test("聚焦轮：只归入池内高置信度命中，锁定网页只给迁移提示", () => {
  const s = setup();
  const ui = R.addNode(s, { label: "UI设计", include: "界面设计", exclude: "前端代码" });
  const other = R.addNode(s, { label: "前端" });
  R.assignTabs(s, [R.tabKeyOf(tabs[0])], other.id, { source: R.SOURCE_HUMAN });
  R.assignTabs(s, [R.tabKeyOf(tabs[1])], other.id, { source: R.SOURCE_AI });
  const k = (i) => R.tabKeyOf(tabs[i]);
  const results = [
    { key: k(0), choice: ui.id, confidence: 0.95 },
    { key: k(1), choice: ui.id, confidence: 0.95 },
    { key: k(2), choice: ui.id, confidence: 0.9 },
    { key: k(3), choice: ui.id, confidence: 0.5 },
    { key: k(4), choice: R.NONE_KEY, confidence: 0.99 }
  ];
  const r = R.applyRoundResults(s, ui.id, results, { threshold: 0.7 });
  assert.deepEqual(r.moved, [k(2)]);
  assert.equal(r.hints.length, 2);
  assert.equal(r.hints.find((h) => h.key === k(0)).locked, true);
  assert.equal(s.assignments[k(0)].nodeId, other.id); // 未被改动
  assert.equal(R.getPoolTabs(s, tabs).length, 7);
  assert.equal(R.acceptMigrations(s, r.hints), 2);
  assert.equal(s.assignments[k(0)].nodeId, ui.id);
  assert.equal(R.getMigrationCandidates(s, tabs, ui.id).length, 0);
});

test("子目录细分轮（node-direct）可从父目录直属网页移入子目录，但不动锁定项", () => {
  const s = setup();
  const p = R.addNode(s, { label: "UI设计" });
  const c = R.addNode(s, { label: "配色", parentId: p.id });
  const ks = keys(tabs.slice(0, 3));
  R.assignTabs(s, ks, p.id, { source: R.SOURCE_AI });
  R.assignTabs(s, [ks[2]], p.id, { source: R.SOURCE_HUMAN });
  assert.equal(R.getRoundCandidates(s, tabs, c.id, "node-direct").length, 3);
  const r = R.applyRoundResults(
    s,
    c.id,
    ks.map((key) => ({ key, choice: c.id, confidence: 0.9 })),
    { scope: "node-direct" }
  );
  assert.equal(r.moved.length, 2);
  assert.equal(s.assignments[ks[2]].nodeId, p.id);
  assert.equal(r.hints.length, 1);
});

test("放回池子：记录负例、清除锁定；整目录放回；删除目录不记负例", () => {
  const s = setup();
  const a = R.addNode(s, { label: "A" });
  const b = R.addNode(s, { label: "B", parentId: a.id });
  const ks = keys(tabs.slice(0, 5));
  R.assignTabs(s, ks.slice(0, 3), a.id);
  R.assignTabs(s, ks.slice(3), b.id);
  assert.equal(R.returnToPool(s, [ks[0]]), 1);
  assert.equal(s.assignments[ks[0]], undefined);
  assert.deepEqual(s.rejections[ks[0]], [a.id]);
  assert.equal(R.getNegativeExamples(s, tabs, a.id).length, 1);
  assert.equal(R.returnNodeToPool(s, a.id, tabs), 4); // 2 直属 + 2 子目录
  assert.equal(R.getPoolTabs(s, tabs).length, 10);
  R.assignTabs(s, [ks[0]], b.id);
  assert.equal(R.removeNode(s, a.id), 1);
  assert.equal(s.nodes.length, 0);
  assert.equal(s.rejections[ks[0]], undefined);
});

test("同一目录被反复退回触发标准收紧提示", () => {
  const s = setup();
  const a = R.addNode(s, { label: "A" });
  const ks = keys(tabs.slice(0, 4));
  for (const k of ks) {
    R.assignTabs(s, [k], a.id);
    R.returnToPool(s, [k]);
  }
  const need = R.getNodesNeedingTightening(s, 3);
  assert.equal(need.length, 1);
  assert.equal(need[0].count, 4);
  const opts = R.buildRoundOptions(s, a.id, R.getNegativeExamples(s, tabs, a.id, 2));
  assert.match(opts[0].desc, /不属于该目录/);
  const msgs = R.buildTightenMessages(s, tabs, a.id);
  assert.match(msgs[1].content, /负例/);
});

test("验证模式：只读报告一致率；采纳/保留/放回池子", () => {
  const s = setup();
  const a = R.addNode(s, { label: "A" });
  const a1 = R.addNode(s, { label: "A1", parentId: a.id });
  const b = R.addNode(s, { label: "B" });
  const ks = keys(tabs.slice(0, 6));
  R.assignTabs(s, ks, a.id, { source: R.SOURCE_AI });
  const snapshot = JSON.stringify(s.assignments);
  const results = [
    { key: ks[0], choice: a.id, confidence: 0.9 }, // agree
    { key: ks[1], choice: a1.id, confidence: 0.9 }, // refine
    { key: ks[2], choice: b.id, confidence: 0.9 }, // disagree
    { key: ks[3], choice: b.id, confidence: 0.3 }, // lowConf
    { key: ks[4], choice: R.NONE_KEY, confidence: 0.95 }, // disagree
    { key: ks[5], choice: a.id, confidence: 0.8 } // agree
  ];
  const rep = R.computeAuditReport(s, results);
  assert.equal(JSON.stringify(s.assignments), snapshot); // 只读
  assert.equal(rep.judged, 6);
  assert.equal(rep.agree, 2);
  assert.equal(rep.refine, 1);
  assert.equal(rep.disagree, 2);
  assert.equal(rep.lowConf, 1);
  assert.ok(Math.abs(rep.rate - 2 / 6) < 1e-9);
  assert.equal(rep.rows.length, 4);
  assert.equal(R.markVerified(s, results), 2);
  const dis = rep.rows.filter((r) => r.verdict === "disagree");
  assert.equal(R.adoptAuditRows(s, dis), 2);
  assert.equal(s.assignments[ks[2]].nodeId, b.id);
  assert.equal(s.assignments[ks[2]].source, R.SOURCE_VERIFIED);
  assert.equal(s.assignments[ks[4]], undefined); // none → 放回池子
  assert.equal(R.keepAuditRows(s, rep.rows.filter((r) => r.verdict === "refine")), 1);
  assert.equal(s.assignments[ks[1]].source, R.SOURCE_HUMAN);
  assert.equal(R.getAuditOptions(s).at(-1).id, R.NONE_KEY);
});

test("Decision 请求 / 聊天回退 的解析", () => {
  const opts = [{ id: "n1", desc: "x" }, { id: R.NONE_KEY, desc: "y" }];
  const body = R.buildChoiceDecisionRequest(tabs[0], opts, "judge");
  assert.equal(body.questions.choice.type, "choice");
  assert.deepEqual(Object.keys(body.questions.choice.criteria), ["n1", "none"]);
  assert.deepEqual(R.interpretChoiceDecision({ answers: { choice: { choice: "n1", confidence: 0.8 } } }, opts), {
    choice: "n1",
    confidence: 0.8
  });
  assert.equal(R.interpretChoiceDecision({ answers: { choice: { choice: "zzz", confidence: 1 } } }, opts).choice, "none");
  const raw = '```json\n{"results":[{"i":1,"choice":"n1","confidence":0.9},{"i":9,"choice":"n1"}]}\n```';
  const out = R.parseChoiceChatResponse(raw, tabs.slice(0, 3), opts);
  assert.equal(out[0], null);
  assert.equal(out[1].choice, "n1");
  assert.equal(R.buildChoiceChatMessages(tabs.slice(0, 2), opts, "judge").length, 2);
});

test("聚类提议解析：去重、校验父目录、按数量排序", () => {
  const s = setup();
  const a = R.addNode(s, { label: "UI设计" });
  const { sample, messages } = R.buildClusterMessages(s, tabs, { limit: 6 });
  assert.equal(sample.length, 6);
  assert.match(messages[1].content, new RegExp(a.id));
  const raw = JSON.stringify({
    clusters: [
      { label: "配色", parentId: a.id, include: "配色方案", exclude: "字体", tabs: [0, 1] },
      { label: "字体", parentId: "bogus", include: "字体", exclude: "", tabs: [1, 2, 3] },
      { label: "", tabs: [4] }
    ]
  });
  const cl = R.parseClusterResponse(raw, sample, s);
  assert.equal(cl.length, 2);
  const font = cl.find((c) => c.label === "字体");
  const color = cl.find((c) => c.label === "配色");
  assert.equal(font.tabKeys.length, 2); // 序号 1 已被「配色」占用
  assert.equal(font.parentId, null);
  assert.equal(color.parentId, a.id);
  assert.deepEqual(R.parseCriteriaResponse('{"include":"界面灵感","exclude":"代码"}'), { include: "界面灵感", exclude: "代码" });
  assert.equal(R.parseCriteriaResponse("garbage"), null);
});

test("树形导出：嵌套分组、Markdown、HTML；池可选", () => {
  const s = setup();
  const a = R.addNode(s, { label: "UI设计" });
  const b = R.addNode(s, { label: "参考", parentId: a.id });
  const c = R.addNode(s, { label: "空目录" });
  R.assignTabs(s, keys(tabs.slice(0, 2)), a.id);
  R.assignTabs(s, keys(tabs.slice(2, 5)), b.id);
  const g = R.groupTabsByTree(s, tabs);
  assert.equal(g.length, 2); // UI设计 + 未分类，空目录被过滤
  assert.equal(g[0].total, 5);
  assert.equal(g[0].children[0].total, 3);
  assert.ok(!g.some((x) => x.id === c.id));
  assert.equal(R.groupTabsByTree(s, tabs, { includePool: false }).length, 1);
  const md = R.buildTreeMarkdown(g);
  assert.match(md, /## 参考 \(3\)/);
  assert.match(R.buildTreeBookmarkHtml(g), /<H3>参考 \(3\)<\/H3>/);
});

test("状态序列化往返稳定", () => {
  const s = setup();
  const a = R.addNode(s, { label: "A", include: "i", exclude: "e" });
  R.assignTabs(s, keys(tabs.slice(0, 2)), a.id, { source: R.SOURCE_AI, confidence: 0.8 });
  R.returnToPool(s, [R.tabKeyOf(tabs[0])]);
  const n = R.normalizeRoundsState(JSON.parse(JSON.stringify(s)));
  assert.deepEqual(n.assignments, s.assignments);
  assert.deepEqual(n.rejections, s.rejections);
  assert.equal(n.nodes[0].include, "i");
});

import { classifyChoices, resolveEngine } from "../js/rounds-engine.js";

test("引擎：严格按所选引擎，不静默回退", async () => {
  const opts = [{ id: "n1", desc: "x" }, { id: R.NONE_KEY, desc: "y" }];
  const t = tabs.slice(0, 5);
  const eng = { decisionOk: true, geminiKey: "k", chatOk: true, chatConfig: { providerId: "gemini" } };
  // decision 正常
  let r = await classifyChoices(t, opts, "j", eng, {
    deps: { callDecisions: async () => ({ answers: { choice: { choice: "n1", confidence: 0.9 } } }) }
  });
  assert.ok(r.every((x) => x.choice === "n1"));
  // decision 全失败 → 直接报错，不静默换模型
  let chatCalled = false;
  await assert.rejects(
    classifyChoices(t, opts, "j", eng, {
      deps: {
        callDecisions: async () => {
          throw new Error("403");
        },
        callChat: async () => {
          chatCalled = true;
          return { text: "{}" };
        }
      }
    }),
    /决策模型全部请求失败/
  );
  assert.equal(chatCalled, false);
  // 仅聊天，批量
  let calls = 0;
  r = await classifyChoices(t, opts, "j", { decisionOk: false, chatOk: true, chatConfig: {} }, {
    chatBatch: 2,
    deps: {
      callChat: async (msgs) => {
        calls += 1;
        const n = JSON.parse(msgs[1].content.match(/网页列表：\n(.*)\n/)[1]).length;
        return { text: JSON.stringify({ results: Array.from({ length: n }, (_, i) => ({ i, choice: R.NONE_KEY, confidence: 0.6 })) }) };
      }
    }
  });
  assert.equal(calls, 3);
  assert.ok(r.every((x) => x.choice === "none"));
  // 失败项 choice=null，不会被 apply 误用
  r = await classifyChoices(t, opts, "j", { decisionOk: false, chatOk: false }, {});
  assert.ok(r.every((x) => x.choice === null));
  assert.equal(resolveEngine({ providerId: "gemini", providerConfigs: { gemini: { apiKey: "AIza" } } }).decisionOk, true);
  assert.equal(resolveEngine({}).decisionOk, false);
});

test("引擎解析：严格跟随所选引擎，缺 Key 给出错误而不是换模型", () => {
  const withBoth = { providerId: "deepseek", providerConfigs: { gemini: { apiKey: "AIza" }, deepseek: { apiKey: "sk-x" } } };
  let e = resolveEngine({ ...withBoth, classifyEngine: "gemini_decision" });
  assert.equal(e.mode, "decision");
  assert.equal(e.decisionOk && !e.chatOk, true);
  e = resolveEngine({ ...withBoth, classifyEngine: "active_provider_batch" });
  assert.equal(e.mode, "chat");
  assert.equal(e.chatOk && !e.decisionOk, true);
  e = resolveEngine({ providerId: "deepseek", providerConfigs: { deepseek: { apiKey: "sk-x" } }, classifyEngine: "gemini_decision" });
  assert.equal(e.decisionOk || e.chatOk, false);
  assert.match(e.error, /决策模型/);
  assert.equal(e.textOk, true); // 文本生成与分类引擎无关
});
