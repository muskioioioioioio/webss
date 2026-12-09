import { classifyChoices, chatJson, resolveEngine } from "./rounds-engine.js";
import * as R from "./rounds.js";

const KEYS = { ROUNDS: "webss_rounds_v1", SESSION: "webss_session_v1", SETTINGS: "webss_settings_v2" };
const COLOR = { blue: "#0a84ff", green: "#30d158", purple: "#bf5af2", orange: "#ff9f0a", red: "#ff453a", cyan: "#64d2ff", pink: "#ff375f", yellow: "#ffd60a", grey: "#8e8e93" };
const hasChrome = typeof chrome !== "undefined" && Boolean(chrome?.storage?.local);

async function sGet(k) {
  if (hasChrome) return (await chrome.storage.local.get(k))[k];
  try {
    return JSON.parse(localStorage.getItem(k));
  } catch {
    return undefined;
  }
}
async function sSet(k, v) {
  if (hasChrome) return chrome.storage.local.set({ [k]: v });
  localStorage.setItem(k, JSON.stringify(v));
}

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const ctx = {
  rs: R.createRoundsState(),
  tabs: [],
  settings: {},
  sel: "__pool__", // __pool__ | nodeId
  checked: new Set(),
  busy: false,
  abort: null
};

/* ───────── 基础 ───────── */

let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => sSet(KEYS.ROUNDS, ctx.rs), 150);
}

function toast(msg, type = "info", ms = 3200) {
  const t = $("rbToast");
  t.textContent = msg;
  t.className = `rb-toast ${type === "error" ? "error" : ""}`;
  clearTimeout(toast.tm);
  toast.tm = setTimeout(() => t.classList.add("hidden"), ms);
}

const tabByKey = () => new Map(R.getUniqueTabs(ctx.tabs).map((t) => [R.tabKeyOf(t), t]));

async function loadAll() {
  ctx.rs = R.normalizeRoundsState(await sGet(KEYS.ROUNDS));
  ctx.settings = (await sGet(KEYS.SETTINGS)) || {};
  await syncTabs({ silent: true });
}

async function syncTabs({ silent = false } = {}) {
  const session = await sGet(KEYS.SESSION);
  ctx.tabs = Array.isArray(session?.tabs) ? session.tabs : [];
  ctx.settings = (await sGet(KEYS.SETTINGS)) || ctx.settings;
  const added = R.ingestTabs(ctx.rs, ctx.tabs);
  if (added) save();
  if (!silent) toast(added ? `发现 ${added} 个新增网页，已放入未分类池` : "没有新增网页");
  render();
}

function engine() {
  return resolveEngine(ctx.settings);
}

const threshold = () => Number(ctx.settings.confidenceThreshold) || 0.7;

/* ───────── 渲染 ───────── */

function render() {
  renderStats();
  renderTree();
  renderHead();
  renderBanner();
  renderList();
  renderBatch();
}

function renderStats() {
  const uniq = R.getUniqueTabs(ctx.tabs);
  const pool = R.getPoolTabs(ctx.rs, ctx.tabs);
  const news = pool.filter((t) => ctx.rs.known[R.tabKeyOf(t)]?.isNew).length;
  const locked = Object.values(ctx.rs.assignments).filter(R.isLocked).length;
  $("rbStats").innerHTML =
    `<span>网页 <b>${uniq.length}</b></span><span>未分类池 <b>${pool.length}</b></span>` +
    `<span>新增 <b>${news}</b></span><span>已归类 <b>${uniq.length - pool.length}</b></span><span>已锁定 <b>${locked}</b></span>`;
}

function renderTree() {
  const pool = R.getPoolTabs(ctx.rs, ctx.tabs);
  const counts = {};
  for (const t of R.getUniqueTabs(ctx.tabs)) {
    const a = ctx.rs.assignments[R.tabKeyOf(t)];
    if (a) counts[a.nodeId] = (counts[a.nodeId] || 0) + 1;
  }
  const total = (id) => (counts[id] || 0) + R.getChildren(ctx.rs, id).reduce((s, c) => s + total(c.id), 0);
  const warn = new Set(R.getNodesNeedingTightening(ctx.rs).map((x) => x.node.id));
  const news = pool.filter((t) => ctx.rs.known[R.tabKeyOf(t)]?.isNew).length;
  let html = `<div class="rb-node ${ctx.sel === "__pool__" ? "active" : ""}" data-sel="__pool__"><span class="dot" style="background:#8e8e93"></span>未分类池${news ? ` <span class="rb-new-badge">新 ${news}</span>` : ""}<span class="cnt">${pool.length}</span></div>`;
  const walk = (parentId, depth) => {
    for (const n of R.getChildren(ctx.rs, parentId)) {
      html += `<div class="rb-node ${ctx.sel === n.id ? "active" : ""}" data-sel="${n.id}" style="padding-left:${8 + depth * 16}px"><span class="dot" style="background:${COLOR[n.color] || COLOR.blue}"></span>${esc(n.label)}${warn.has(n.id) ? ' <span class="warn" title="被反复退回，建议收紧标准">⚠</span>' : ""}<span class="cnt">${total(n.id)}</span></div>`;
      walk(n.id, depth + 1);
    }
  };
  walk(null, 0);
  $("rbTree").innerHTML = html;
  $("rbTree").querySelectorAll("[data-sel]").forEach((e) =>
    e.addEventListener("click", () => {
      ctx.sel = e.dataset.sel;
      ctx.checked.clear();
      render();
    })
  );
}

function selNode() {
  return ctx.sel === "__pool__" ? null : R.getNode(ctx.rs, ctx.sel);
}

function renderHead() {
  const head = $("rbHead");
  const node = selNode();
  if (ctx.sel !== "__pool__" && !node) ctx.sel = "__pool__";
  if (!node) {
    const pool = R.getPoolTabs(ctx.rs, ctx.tabs);
    head.innerHTML = `<h2>未分类池（${pool.length}）</h2><div class="crumb">没归入任何目录的网页都在这里。每一轮：选一个目录 → AI 只判断「属于/不属于」→ 其余留在池里。</div>
      <div class="rb-actions">
        <button class="rb-btn rb-primary" data-act="cluster">AI 聚类提议新目录</button>
        <button class="rb-btn" data-act="newRoot">＋ 手动新建目录</button>
        <button class="rb-btn" data-act="clearNew">清除「新增」标记</button>
      </div>`;
  } else {
    const path = R.getPath(ctx.rs, node.id).map((n) => esc(n.label)).join(" / ");
    const direct = R.getNodeDirectTabs(ctx.rs, ctx.tabs, node.id).length;
    const all = R.getNodeAllTabs(ctx.rs, ctx.tabs, node.id).length;
    const hasCrit = Boolean(node.include || node.exclude);
    const hasParent = Boolean(node.parentId);
    head.innerHTML = `<div class="crumb">${path}（第 ${R.getDepth(ctx.rs, node.id)} 级）</div><h2>${esc(node.label)}　<small style="color:var(--fg2);font-weight:400">直属 ${direct} · 含子目录 ${all}</small></h2>
      <div class="criteria ${hasCrit ? "" : "empty"}">${hasCrit ? esc(R.formatCriteria(node)) : "尚无判断标准：点「AI 生成标准」，或手动编辑（运行聚焦轮时也会自动生成）"}</div>
      <div class="rb-actions">
        <button class="rb-btn rb-primary" data-act="focus">运行聚焦轮（扫描未分类池）</button>
        ${hasParent ? '<button class="rb-btn" data-act="focusSub">从父目录直属网页中细分</button>' : ""}
        <button class="rb-btn" data-act="genCrit">AI 生成标准</button>
        <button class="rb-btn" data-act="editCrit">编辑标准</button>
        <button class="rb-btn" data-act="rename">重命名</button>
        <button class="rb-btn" data-act="newChild">＋ 子目录</button>
        <button class="rb-btn" data-act="clusterChild">AI 建议子目录</button>
        <button class="rb-btn" data-act="move">移动目录</button>
        <button class="rb-btn" data-act="returnNode">整目录放回池子</button>
        <button class="rb-btn rb-danger" data-act="delNode">删除目录</button>
      </div>`;
  }
  head.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => handleAct(b.dataset.act)));
}

function renderBanner() {
  const b = $("rbTightenBanner");
  const need = R.getNodesNeedingTightening(ctx.rs);
  if (!need.length) return b.classList.add("hidden");
  b.classList.remove("hidden");
  b.innerHTML = need
    .slice(0, 3)
    .map((x) => `<span>⚠ 「${esc(x.node.label)}」被退回 ${x.count} 次，标准可能太宽</span><button class="rb-btn rb-btn-sm" data-tighten="${x.node.id}">AI 建议收紧</button>`)
    .join("");
  b.querySelectorAll("[data-tighten]").forEach((e) => e.addEventListener("click", () => tighten(e.dataset.tighten)));
}

function currentTabs() {
  if (ctx.sel === "__pool__") return R.getPoolTabs(ctx.rs, ctx.tabs);
  return R.getNodeDirectTabs(ctx.rs, ctx.tabs, ctx.sel);
}

const LIST_LIMIT = 300;

function renderList() {
  const list = currentTabs();
  if (!list.length) {
    $("rbList").innerHTML = `<div class="rb-empty">${ctx.sel === "__pool__" ? "未分类池是空的 🎉（有新网页时点右上角「同步新增」）" : "这个目录还没有直属网页"}</div>`;
    return;
  }
  const shown = list.slice(0, LIST_LIMIT);
  $("rbList").innerHTML =
    shown
      .map((t) => {
        const k = R.tabKeyOf(t);
        const a = ctx.rs.assignments[k];
        const rej = ctx.rs.rejections[k]?.map((id) => R.getNode(ctx.rs, id)?.label).filter(Boolean) || [];
        const tags = [];
        if (a) tags.push(`<span class="tag ${a.source}">${{ human: "人工确认", ai: "AI归类", verified: "验证通过" }[a.source]}${a.source === "ai" && a.confidence > 0 ? ` ${Math.round(a.confidence * 100)}%` : ""}</span>`);
        if (ctx.rs.known[k]?.isNew && !a) tags.push('<span class="tag new">新增</span>');
        if (rej.length) tags.push(`<span class="tag rej" title="曾被退回自：${esc(rej.join("、"))}">退回自 ${esc(rej.join("、"))}</span>`);
        return `<div class="rb-row"><input type="checkbox" data-k="${esc(k)}" ${ctx.checked.has(k) ? "checked" : ""} /><div class="t"><a href="${esc(t.url)}" target="_blank" rel="noopener noreferrer" title="${esc(t.title)}">${esc(t.title || t.url)}</a><small>${esc(t.domain)}${esc((t.path || "").slice(0, 60))}</small></div>${tags.join("")}</div>`;
      })
      .join("") + (list.length > LIST_LIMIT ? `<div class="rb-empty">仅显示前 ${LIST_LIMIT} 条（共 ${list.length}），操作「全选」会作用于全部。</div>` : "");
  $("rbList").querySelectorAll("input[data-k]").forEach((c) =>
    c.addEventListener("change", () => {
      c.checked ? ctx.checked.add(c.dataset.k) : ctx.checked.delete(c.dataset.k);
      renderBatch();
    })
  );
}

function renderBatch() {
  const bar = $("rbBatchBar");
  const list = currentTabs();
  if (!list.length) return bar.classList.add("hidden");
  bar.classList.remove("hidden");
  const n = ctx.checked.size;
  const inPool = ctx.sel === "__pool__";
  const opts = ctx.rs.nodes
    .map((x) => `<option value="${x.id}">${esc(R.getPath(ctx.rs, x.id).map((p) => p.label).join(" / "))}</option>`)
    .join("");
  bar.innerHTML = `<button class="rb-btn rb-btn-sm" data-b="all">全选 (${list.length})</button><button class="rb-btn rb-btn-sm" data-b="none">取消</button><span>已选 <b>${n}</b></span>
    <select id="rbMoveTo"><option value="">移动到…</option>${opts}</select><button class="rb-btn rb-btn-sm" data-b="move" ${n ? "" : "disabled"}>移入（人工确认）</button>
    ${inPool ? "" : `<button class="rb-btn rb-btn-sm" data-b="confirm" ${n ? "" : "disabled"}>确认锁定</button><button class="rb-btn rb-btn-sm rb-danger" data-b="return" ${n ? "" : "disabled"}>放回池子</button>`}`;
  bar.querySelectorAll("[data-b]").forEach((b) => b.addEventListener("click", () => batchAct(b.dataset.b)));
}

function batchAct(kind) {
  const list = currentTabs();
  if (kind === "all") list.forEach((t) => ctx.checked.add(R.tabKeyOf(t)));
  else if (kind === "none") ctx.checked.clear();
  else {
    const keys = [...ctx.checked];
    if (!keys.length) return;
    if (kind === "move") {
      const to = $("rbMoveTo").value;
      if (!to) return toast("请先选择目标目录", "error");
      R.assignTabs(ctx.rs, keys, to, { source: R.SOURCE_HUMAN });
      toast(`已移入 ${keys.length} 个网页（已锁定）`);
    } else if (kind === "confirm") {
      toast(`已锁定 ${R.confirmTabs(ctx.rs, keys)} 个网页`);
    } else if (kind === "return") {
      toast(`已放回池子 ${R.returnToPool(ctx.rs, keys)} 个，已记为该目录的负例`);
    }
    ctx.checked.clear();
    save();
  }
  render();
}

/* ───────── 对话框 ───────── */

function dialog({ title, body, buttons = [], onOpen }) {
  const d = $("rbDlg");
  d.innerHTML = `<div class="box"><div class="dh">${title}</div><div class="db">${body}</div><div class="df"></div></div>`;
  const foot = d.querySelector(".df");
  for (const b of buttons) {
    const el = document.createElement("button");
    el.className = `rb-btn ${b.primary ? "rb-primary" : ""}`;
    el.textContent = b.label;
    el.addEventListener("click", async () => {
      if (b.keepOpen) return b.onClick?.(d);
      const keep = await b.onClick?.(d);
      if (keep !== false) d.close();
    });
    foot.appendChild(el);
  }
  if (!d.open) d.showModal();
  onOpen?.(d);
  return d;
}

const closeBtn = { label: "关闭" };

function parentOptions(selected = "", excludeId = "") {
  const banned = excludeId ? new Set([excludeId, ...R.getDescendantIds(ctx.rs, excludeId)]) : new Set();
  return (
    `<option value="">（顶层）</option>` +
    ctx.rs.nodes
      .filter((n) => !banned.has(n.id))
      .map((n) => `<option value="${n.id}" ${n.id === selected ? "selected" : ""}>${esc(R.getPath(ctx.rs, n.id).map((p) => p.label).join(" / "))}</option>`)
      .join("")
  );
}

function openNewNode(parentId = "") {
  dialog({
    title: "新建目录",
    body: `<label>目录名称（2–6 字最佳，越具体越好）<input type="text" id="nn" maxlength="40" /></label>
      <label>父目录<select id="np">${parentOptions(parentId)}</select></label>
      <label>判断标准（可留空，运行时 AI 自动生成）：收录什么<textarea id="ni"></textarea></label>
      <label>不收录什么<textarea id="ne"></textarea></label>`,
    buttons: [
      { label: "取消" },
      {
        label: "创建",
        primary: true,
        onClick: (d) => {
          const label = d.querySelector("#nn").value.trim();
          if (!label) {
            toast("请填写目录名称", "error");
            return false;
          }
          const node = R.addNode(ctx.rs, {
            label,
            parentId: d.querySelector("#np").value || null,
            include: d.querySelector("#ni").value.trim(),
            exclude: d.querySelector("#ne").value.trim()
          });
          ctx.sel = node.id;
          save();
          render();
        }
      }
    ],
    onOpen: (d) => d.querySelector("#nn").focus()
  });
}

/* ───────── 动作 ───────── */

function handleAct(act) {
  const node = selNode();
  switch (act) {
    case "cluster":
      return openCluster(null);
    case "clusterChild":
      return openCluster(node?.id);
    case "newRoot":
      return openNewNode("");
    case "newChild":
      return openNewNode(node?.id || "");
    case "clearNew":
      R.clearNewFlags(ctx.rs);
      save();
      return render();
    case "focus":
      return runFocus(node, "pool");
    case "focusSub":
      return runFocus(node, "node-direct");
    case "genCrit":
      return genCriteria(node);
    case "editCrit":
      return editCriteria(node);
    case "rename":
      return dialog({
        title: "重命名",
        body: `<label>新名称<input type="text" id="rn" value="${esc(node.label)}" maxlength="40" /></label>`,
        buttons: [{ label: "取消" }, { label: "确定", primary: true, onClick: (d) => (R.renameNode(ctx.rs, node.id, d.querySelector("#rn").value), save(), render()) }]
      });
    case "move":
      return dialog({
        title: `移动「${esc(node.label)}」`,
        body: `<label>新的父目录<select id="mp">${parentOptions(node.parentId || "", node.id)}</select></label>`,
        buttons: [{ label: "取消" }, { label: "移动", primary: true, onClick: (d) => (R.moveNode(ctx.rs, node.id, d.querySelector("#mp").value || null), save(), render()) }]
      });
    case "returnNode":
      return dialog({
        title: "整目录放回池子",
        body: `<p>把「${esc(node.label)}」及其子目录下的全部网页放回未分类池（清除锁定，并记为该目录的负例）。目录本身保留。</p>`,
        buttons: [{ label: "取消" }, { label: "放回", primary: true, onClick: () => (toast(`已放回 ${R.returnNodeToPool(ctx.rs, node.id, ctx.tabs)} 个网页`), save(), render()) }]
      });
    case "delNode":
      return dialog({
        title: "删除目录",
        body: `<p>删除「${esc(node.label)}」及其所有子目录；其下网页回到未分类池（不记为负例）。</p>`,
        buttons: [{ label: "取消" }, { label: "删除", primary: true, onClick: () => { const n = R.removeNode(ctx.rs, node.id); ctx.sel = "__pool__"; toast(`已删除，${n} 个网页回到池子`); save(); render(); } }]
      });
  }
}

function guardBusy() {
  if (ctx.busy) {
    toast("有任务正在运行，请稍候", "error");
    return true;
  }
  return false;
}

function progressDialog(title) {
  const ac = new AbortController();
  ctx.abort = ac;
  ctx.busy = true;
  dialog({
    title,
    body: `<div id="pgt">准备中…</div><div class="progress"><i id="pgb"></i></div>`,
    buttons: [{ label: "取消", keepOpen: true, onClick: () => ac.abort() }]
  });
  return {
    signal: ac.signal,
    onProgress: (d, t) => {
      const el = $("pgb");
      if (el) el.style.width = `${t ? Math.round((d / t) * 100) : 0}%`;
      const tx = $("pgt");
      if (tx) tx.textContent = `${d} / ${t}`;
    },
    finish: () => {
      ctx.busy = false;
      ctx.abort = null;
      if ($("rbDlg").open) $("rbDlg").close();
    }
  };
}

async function ensureEngine(needText = false) {
  const eng = engine();
  if (needText) {
    if (!eng.textOk) {
      toast("聚类提议/生成标准需要聊天模型：请先在工作台「2 引擎」配置当前服务商的 API Key（与分类用的决策模型无关）", "error", 6000);
      return null;
    }
    return eng;
  }
  if (eng.error) {
    toast(eng.error, "error", 6000);
    return null;
  }
  return eng;
}

async function genCriteria(node, { silent = false } = {}) {
  const eng = await ensureEngine(true);
  if (!eng) return false;
  const examples = R.getNodeDirectTabs(ctx.rs, ctx.tabs, node.id);
  const negatives = R.getNegativeExamples(ctx.rs, ctx.tabs, node.id);
  try {
    const text = await chatJson(R.buildCriteriaMessages(ctx.rs, node.id, examples, negatives), eng);
    const c = R.parseCriteriaResponse(text);
    if (!c) throw new Error("模型返回的标准无法解析");
    R.setCriteria(ctx.rs, node.id, c);
    save();
    render();
    if (!silent) toast("已生成判断标准，可点「编辑标准」微调");
    return true;
  } catch (err) {
    toast(`生成标准失败：${err.message}`, "error", 5000);
    return false;
  }
}

function editCriteria(node) {
  dialog({
    title: `编辑「${esc(node.label)}」判断标准`,
    body: `<label>收录什么<textarea id="ci">${esc(node.include)}</textarea></label><label>不收录什么（易混淆的）<textarea id="ce">${esc(node.exclude)}</textarea></label>`,
    buttons: [{ label: "取消" }, { label: "保存", primary: true, onClick: (d) => (R.setCriteria(ctx.rs, node.id, { include: d.querySelector("#ci").value.trim(), exclude: d.querySelector("#ce").value.trim() }), save(), render()) }]
  });
}

async function tighten(nodeId) {
  if (guardBusy()) return;
  const node = R.getNode(ctx.rs, nodeId);
  const eng = await ensureEngine(true);
  if (!node || !eng) return;
  try {
    const text = await chatJson(R.buildTightenMessages(ctx.rs, ctx.tabs, nodeId), eng);
    const p = R.parseCriteriaResponse(text);
    if (!p) throw new Error("无法解析");
    const diff = R.diffCriteria(node, p);
    if (!diff.changed) return toast("AI 认为现有标准已合适");
    dialog({
      title: `「${esc(node.label)}」标准收紧建议`,
      body: `<table class="rb-tbl"><tr><th></th><th>当前</th><th>建议</th></tr><tr><td>收录</td><td>${esc(diff.include.before) || "—"}</td><td>${esc(diff.include.after)}</td></tr><tr><td>不收录</td><td>${esc(diff.exclude.before) || "—"}</td><td>${esc(diff.exclude.after)}</td></tr></table>`,
      buttons: [{ label: "不采纳" }, { label: "采纳", primary: true, onClick: () => (R.setCriteria(ctx.rs, nodeId, p), save(), render(), toast("已更新标准，建议对该目录重新运行验证")) }]
    });
  } catch (err) {
    toast(`收紧建议失败：${err.message}`, "error", 5000);
  }
}

/* ───────── 聚焦轮 ───────── */

async function runFocus(node, scope) {
  if (guardBusy() || !node) return;
  const eng = await ensureEngine();
  if (!eng) return;
  if (!node.include && !node.exclude) {
    toast("这个目录还没有判断标准：请先点「AI 生成标准」确认，或手动「编辑标准」后再运行", "error", 5000);
    return;
  }
  const fresh = R.getNode(ctx.rs, node.id);
  const candidates = R.getRoundCandidates(ctx.rs, ctx.tabs, node.id, scope);
  const migr = scope === "pool" ? R.getMigrationCandidates(ctx.rs, ctx.tabs, node.id) : [];
  const all = [...candidates, ...migr];
  if (!all.length) return toast(scope === "pool" ? "未分类池是空的" : "父目录下没有可细分的直属网页");
  const options = R.buildRoundOptions(ctx.rs, fresh.id, R.getNegativeExamples(ctx.rs, ctx.tabs, fresh.id));
  const pg = progressDialog(`聚焦轮：${esc(fresh.label)}（${all.length} 个网页）`);
  let results;
  try {
    results = await classifyChoices(all, options, R.ROUND_INSTRUCTIONS, eng, { signal: pg.signal, onProgress: pg.onProgress });
  } catch (err) {
    pg.finish();
    return toast(err.name === "AbortError" ? "已取消" : `运行失败：${err.message}`, "error");
  }
  pg.finish();
  const ok = results.filter((r) => r.choice).length;
  if (!ok) return toast("模型没有返回有效结果，请检查引擎设置/网络", "error", 5000);
  const res = R.applyRoundResults(ctx.rs, fresh.id, results, { threshold: threshold(), scope });
  save();
  render();
  showRoundResult(fresh, res, all.length, scope);
}

function showRoundResult(node, res, scanned, scope) {
  const byKey = tabByKey();
  const hintRows = res.hints
    .map((h, i) => {
      const t = byKey.get(h.key);
      const from = R.getNode(ctx.rs, h.fromNodeId)?.label || "?";
      return `<tr><td><input type="checkbox" data-h="${i}" ${h.locked ? "" : "checked"} /></td><td>${esc(t?.title || h.key)}</td><td>${esc(from)} → ${esc(node.label)}</td><td>${Math.round(h.confidence * 100)}%</td><td>${h.locked ? "🔒已锁定" : "AI暂定"}</td></tr>`;
    })
    .join("");
  dialog({
    title: `「${esc(node.label)}」本轮结果`,
    body: `<div>扫描 <b>${scanned}</b> 个网页，自动归入 <b>${res.moved.length}</b> 个（置信度 ≥ ${Math.round(threshold() * 100)}%，标记为 AI归类），其余仍留在原处。</div>
      ${res.hints.length ? `<div><b>迁移提示</b>：以下已归类网页可能更适合「${esc(node.label)}」。默认不改动；勾选后迁移（会标记为人工确认）。</div><table class="rb-tbl"><tr><th></th><th>网页</th><th>建议迁移</th><th>置信度</th><th></th></tr>${hintRows}</table>` : ""}`,
    buttons: [
      { label: "不迁移，完成" },
      ...(res.hints.length
        ? [{ label: "迁移选中项", primary: true, onClick: (d) => { const sel = [...d.querySelectorAll("input[data-h]:checked")].map((c) => res.hints[Number(c.dataset.h)]); toast(`已迁移 ${R.acceptMigrations(ctx.rs, sel)} 个网页`); save(); render(); } }]
        : [])
    ]
  });
}

/* ───────── AI 聚类提议 ───────── */

async function openCluster(parentId) {
  if (guardBusy()) return;
  const eng = await ensureEngine(true);
  if (!eng) return;
  const pool = R.getPoolTabs(ctx.rs, ctx.tabs);
  if (pool.length < 3) return toast("未分类池网页太少（<3），无需聚类");
  dialog({
    title: parentId ? "AI 建议子目录" : "AI 聚类提议",
    body: `<label>给 AI 的提示（可选，如「重点拆分 UI 设计相关」）<input type="text" id="ch" /></label><div>将分析池中最多 150 个网页。</div>`,
    buttons: [
      { label: "取消" },
      { label: "开始分析", primary: true, onClick: (d) => { const hint = d.querySelector("#ch").value.trim(); setTimeout(() => runCluster(pool, parentId, hint, eng), 0); } }
    ]
  });
}

async function runCluster(pool, parentId, hint, eng) {
  const { sample, messages } = R.buildClusterMessages(ctx.rs, pool, { hint, parentId });
  const pg = progressDialog("AI 正在分析未分类池…");
  let clusters;
  try {
    const text = await chatJson(messages, eng, { signal: pg.signal });
    clusters = R.parseClusterResponse(text, sample, ctx.rs);
  } catch (err) {
    pg.finish();
    return toast(err.name === "AbortError" ? "已取消" : `分析失败：${err.message}`, "error", 5000);
  }
  pg.finish();
  if (!clusters.length) return toast("AI 没有找到边界清晰的聚类，可以换个提示或手动建目录");
  const forced = parentId || "";
  dialog({
    title: `AI 建议 ${clusters.length} 个目录`,
    body:
      `<div>勾选要创建的目录，可改名、改父目录、改标准。创建时会把对应网页归入（标记为 AI归类），之后可再跑聚焦轮扫描池中其余网页。</div>` +
      clusters
        .map(
          (c, i) => `<div class="cluster" data-i="${i}"><label style="flex-direction:row;align-items:center;gap:6px"><input type="checkbox" checked data-use /> <b>${c.tabKeys.length} 个网页</b></label>
        <div class="row2"><label>目录名<input type="text" data-f="label" value="${esc(c.label)}" /></label><label>父目录<select data-f="parent">${parentOptions(forced || c.parentId || "")}</select></label></div>
        <div class="row2"><label>收录<textarea data-f="include">${esc(c.include)}</textarea></label><label>不收录<textarea data-f="exclude">${esc(c.exclude)}</textarea></label></div>
        <div class="ex">示例：${c.examples.map(esc).join(" ｜ ")}</div></div>`
        )
        .join(""),
    buttons: [
      { label: "取消" },
      {
        label: "创建选中的目录",
        primary: true,
        onClick: (d) => {
          let n = 0;
          let tabsN = 0;
          d.querySelectorAll(".cluster").forEach((box) => {
            if (!box.querySelector("[data-use]").checked) return;
            const c = clusters[Number(box.dataset.i)];
            const label = box.querySelector('[data-f="label"]').value.trim();
            if (!label) return;
            const node = R.addNode(ctx.rs, {
              label,
              parentId: box.querySelector('[data-f="parent"]').value || null,
              include: box.querySelector('[data-f="include"]').value.trim(),
              exclude: box.querySelector('[data-f="exclude"]').value.trim()
            });
            const free = c.tabKeys.filter((k) => !ctx.rs.assignments[k]);
            tabsN += R.assignTabs(ctx.rs, free, node.id, { source: R.SOURCE_AI, confidence: 0 });
            n += 1;
          });
          save();
          render();
          toast(`已创建 ${n} 个目录，归入 ${tabsN} 个网页`);
        }
      }
    ]
  });
}

/* ───────── 全量验证 ───────── */

async function runAudit() {
  if (guardBusy()) return;
  const eng = await ensureEngine();
  if (!eng) return;
  if (!ctx.rs.nodes.length) return toast("还没有目录", "error");
  const assigned = R.getUniqueTabs(ctx.tabs).filter((t) => ctx.rs.assignments[R.tabKeyOf(t)]);
  if (!assigned.length) return toast("还没有已归类的网页可验证", "error");
  dialog({
    title: "全量验证",
    body: `<div>将用<b>当前完整目录树</b>对全部 <b>${assigned.length}</b> 个已归类网页重新判断（含人工确认的，用来衡量 AI 准确率）。</div><div>验证是只读的：不会改动任何归类，结果出来后你逐条决定。</div>`,
    buttons: [{ label: "取消" }, { label: "开始验证", primary: true, onClick: () => { setTimeout(() => doAudit(assigned, eng), 0); } }]
  });
}

async function doAudit(assigned, eng) {
  const pg = progressDialog(`验证中（${assigned.length} 个网页）…`);
  let results;
  try {
    results = await classifyChoices(assigned, R.getAuditOptions(ctx.rs), R.AUDIT_INSTRUCTIONS, eng, { signal: pg.signal, onProgress: pg.onProgress });
  } catch (err) {
    pg.finish();
    return toast(err.name === "AbortError" ? "已取消" : `验证失败：${err.message}`, "error");
  }
  pg.finish();
  const valid = results.filter((r) => r.choice);
  if (!valid.length) return toast("模型没有返回有效结果", "error");
  showAuditReport(valid);
}

function showAuditReport(results) {
  const rep = R.computeAuditReport(ctx.rs, results, { threshold: threshold() });
  const byKey = tabByKey();
  const label = (id) => (id === R.NONE_KEY ? "（不属于任何目录）" : R.getNode(ctx.rs, id)?.label || "?");
  const VERDICT = { disagree: "分歧", refine: "可细分", lowConf: "低置信" };
  const perNode = Object.entries(rep.perNode)
    .map(([id, v]) => `<tr><td>${esc(label(id))}</td><td>${v.agree}/${v.total}</td><td>${Math.round((v.agree / v.total) * 100)}%</td></tr>`)
    .join("");
  const rows = rep.rows
    .map((r, i) => `<tr><td><input type="checkbox" data-r="${i}" ${r.verdict === "disagree" ? "checked" : ""} /></td><td>${esc(byKey.get(r.key)?.title || r.key)}</td><td>${esc(label(r.currentNodeId))}</td><td>→ ${esc(label(r.predicted))}</td><td>${Math.round(r.confidence * 100)}%</td><td>${VERDICT[r.verdict]}</td></tr>`)
    .join("");
  dialog({
    title: "验证报告",
    body: `<div><span class="big">${Math.round(rep.rate * 100)}%</span> 一致率　（一致 ${rep.agree} · 分歧 ${rep.disagree} · 可细分 ${rep.refine} · 低置信 ${rep.lowConf} · 共 ${rep.judged}）</div>
      <details><summary>各目录一致率</summary><table class="rb-tbl"><tr><th>目录</th><th>一致/总数</th><th>比例</th></tr>${perNode}</table></details>
      ${rep.rows.length ? `<table class="rb-tbl"><tr><th></th><th>网页</th><th>当前</th><th>AI 判断</th><th>置信度</th><th></th></tr>${rows}</table>` : "<div>全部一致 🎉</div>"}
      <div style="color:var(--fg2)">对勾选项：采纳 = 按 AI 判断移动并标记「验证通过」（判为「不属于」则放回池子）；保留 = 保持现状并锁定；放回池子 = 清除归类重新来过。</div>`,
    buttons: [
      closeBtn,
      ...(rep.rows.length
        ? [
            { label: "保留现状(锁定)", keepOpen: true, onClick: (d) => applyAudit(d, rep, "keep") },
            { label: "放回池子", keepOpen: true, onClick: (d) => applyAudit(d, rep, "return") },
            { label: "采纳 AI 判断", primary: true, keepOpen: true, onClick: (d) => applyAudit(d, rep, "adopt") }
          ]
        : []),
      { label: "把一致项标记为「验证通过」", keepOpen: true, onClick: () => { toast(`已标记 ${R.markVerified(ctx.rs, results, { threshold: threshold() })} 个`); save(); render(); } }
    ]
  });
}

function applyAudit(d, rep, kind) {
  const sel = [...d.querySelectorAll("input[data-r]:checked")].map((c) => rep.rows[Number(c.dataset.r)]);
  if (!sel.length) return toast("请先勾选条目", "error");
  let n = 0;
  if (kind === "adopt") n = R.adoptAuditRows(ctx.rs, sel);
  else if (kind === "keep") n = R.keepAuditRows(ctx.rs, sel);
  else n = R.returnToPool(ctx.rs, sel.map((r) => r.key));
  d.querySelectorAll("input[data-r]:checked").forEach((c) => {
    c.checked = false;
    c.disabled = true;
  });
  save();
  render();
  toast(`已处理 ${n} 条`);
}

/* ───────── 导出 ───────── */

function download(name, text, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function openExport() {
  const pool = R.getPoolTabs(ctx.rs, ctx.tabs).length;
  dialog({
    title: "导出 / 保存",
    body: `<label style="flex-direction:row;align-items:center;gap:6px"><input type="checkbox" id="exPool" checked /> 包含未分类池（${pool} 个，放在「未分类」文件夹）</label><div>目录树按实际层级递归输出，永远新建独立根文件夹，不覆盖旧书签。</div>`,
    buttons: [
      closeBtn,
      { label: "Markdown", keepOpen: true, onClick: (d) => download("webss-rounds.md", R.buildTreeMarkdown(R.groupTabsByTree(ctx.rs, ctx.tabs, { includePool: d.querySelector("#exPool").checked })), "text/markdown") },
      { label: "书签 HTML", keepOpen: true, onClick: (d) => download("webss-rounds.html", R.buildTreeBookmarkHtml(R.groupTabsByTree(ctx.rs, ctx.tabs, { includePool: d.querySelector("#exPool").checked })), "text/html") },
      { label: "JSON 备份", keepOpen: true, onClick: () => download("webss-rounds.json", JSON.stringify(ctx.rs, null, 2), "application/json") },
      {
        label: "保存到 Chrome 书签",
        primary: true,
        keepOpen: true,
        onClick: async (d) => {
          try {
            const r = await R.saveTreeToChromeBookmarks(R.groupTabsByTree(ctx.rs, ctx.tabs, { includePool: d.querySelector("#exPool").checked }));
            toast(`已创建「${r.rootFolderTitle}」：${r.folders} 个文件夹，${r.bookmarks} 个书签`);
          } catch (err) {
            toast(err.message, "error", 5000);
          }
        }
      }
    ]
  });
}

/* ───────── 启动 ───────── */

$("rbSyncBtn").addEventListener("click", () => syncTabs());
$("rbAuditBtn").addEventListener("click", runAudit);
$("rbExportBtn").addEventListener("click", openExport);
$("rbNewRootBtn").addEventListener("click", () => openNewNode(ctx.sel !== "__pool__" ? ctx.sel : ""));

if (hasChrome && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[KEYS.SESSION] && !ctx.busy) syncTabs({ silent: false });
  });
}

loadAll().then(() => {
  const pool = R.getPoolTabs(ctx.rs, ctx.tabs).length;
  if (!ctx.tabs.length) toast("还没有网页：请先在工作台「1 收集」扫描标签页或导入书签", "info", 5000);
  else if (pool) toast(`未分类池有 ${pool} 个网页`);
});
