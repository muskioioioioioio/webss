import { portableTabs } from "./portable.js";
/**
 * 逐轮分类工作区视图（100% 纯 DOM API，零字符串拼接，直接融入主工作台三套主题）
 */

import { chatJson, classifyChoices, resolveEngine } from "./rounds-engine.js";
import { CUSTOM_TAG_PRESETS } from "./categories.js";
import { computeTagPillColors } from "./bookmarks-store.js";
import * as R from "./rounds.js";

const ROUNDS_STORAGE_KEY = "webss_rounds_v1";
const PAGE_SIZE = 60;
const hasChromeStorage = typeof chrome !== "undefined" && Boolean(chrome?.storage?.local);

function dom(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  if (props && typeof props === "object") {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === "className") node.className = v;
      else if (k === "textContent") node.textContent = String(v);
      else if (k === "value") node.value = String(v);
      else if (k === "checked") node.checked = Boolean(v);
      else if (k === "disabled") node.disabled = Boolean(v);
      else if (k === "selected") node.selected = Boolean(v);
      else if (k === "style" && typeof v === "object") {
        for (const [sk, sv] of Object.entries(v)) {
          if (sv == null) continue;
          if (sk.startsWith("--")) node.style.setProperty(sk, String(sv));
          else node.style[sk] = sv;
        }
      }
      else if (k === "dataset" && typeof v === "object") Object.assign(node.dataset, v);
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (v === true) node.setAttribute(k, "");
      else node.setAttribute(k, String(v));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    node.appendChild(
      typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child
    );
  }
  return node;
}

async function storageGetRounds() {
  if (hasChromeStorage) {
    try {
      const data = await chrome.storage.local.get(ROUNDS_STORAGE_KEY);
      return data[ROUNDS_STORAGE_KEY];
    } catch {
      return undefined;
    }
  }
  try {
    const raw = localStorage.getItem(ROUNDS_STORAGE_KEY);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

async function storageSetRounds(val) {
  if (hasChromeStorage) {
    try {
      await chrome.storage.local.set({ [ROUNDS_STORAGE_KEY]: val });
      return true;
    } catch {
      return false;
    }
  }
  try {
    localStorage.setItem(ROUNDS_STORAGE_KEY, JSON.stringify(val));
    return true;
  } catch {
    return false;
  }
}

export function createRoundsWorkspace({
  rootEl,
  dialogEl,
  getAppContext,
  onToast,
  onSyncToMain,
  requestCustomOriginPermission
}) {
  const ctx = {
    rs: R.createRoundsState(),
    loaded: false,
    sel: "__pool__", // "__pool__" | nodeId
    searchQuery: "",
    treeSearch: "",
    collapsedNodes: new Set(),
    draggingTabKeys: null,
    draggingNodeId: null,
    page: 1,
    checked: new Set(),
    busy: false,
    abort: null,
    saveTimer: null,
    activeDialogCancel: null
  };

  const toast = (msg, type = "info", ms = 3800, action = null) => onToast?.(msg, type, ms, action);

  const isImeSafeEnter = (e) => e.key === "Enter" && !e.isComposing && e.keyCode !== 229;
  const isDarkCanvas = () => document.documentElement?.getAttribute("data-theme") === "dark";
  const cloneRoundsSnap = () => structuredClone(ctx.rs);

  function notifyWithUndo(msg, snap, type = "info") {
    toast(msg, type, 5000, {
      label: "撤回",
      onUndo: () => {
        ctx.rs = R.normalizeRoundsState(snap);
        if (ctx.sel !== "__pool__" && !R.getNode(ctx.rs, ctx.sel)) {
          ctx.sel = "__pool__";
        }
        ctx.checked.clear();
        scheduleSave();
        render();
        toast("已撤回上一步操作", "info", 2200);
      }
    });
  }

  function renderNodePillPreview(elNode, label, colorKey) {
    const meta = R.NODE_COLOR_META[colorKey] || R.NODE_COLOR_META.blue;
    const colors = computeTagPillColors(meta.hex || "#007AFF", {
      selected: false,
      isDark: isDarkCanvas()
    });
    elNode.textContent = String(label || "").trim() || "目录预览";
    Object.assign(elNode.style, colors);
  }

  function createRoundsColorSwatches(selectedColor, onChange) {
    let cur = R.NODE_COLORS.includes(selectedColor) ? selectedColor : "blue";
    const row = dom("div", {
      className: "rounds-swatch-row",
      role: "radiogroup",
      "aria-label": "标识颜色"
    });
    const redraw = () => {
      const buttons = R.NODE_COLORS.map((c) => {
        const meta = R.NODE_COLOR_META[c] || { id: c, name: c, hex: "#007AFF" };
        const active = c === cur;
        return dom("button", {
          type: "button",
          className: `rounds-swatch-btn ${active ? "is-active" : ""}`,
          style: { "--swatch-color": meta.hex },
          title: meta.name,
          role: "radio",
          "aria-label": meta.name,
          "aria-checked": active ? "true" : "false",
          onClick: () => {
            cur = c;
            redraw();
            onChange?.(c);
          }
        });
      });
      row.replaceChildren(...buttons);
    };
    redraw();
    return row;
  }

  const appCtx = () => {
    const raw = getAppContext?.() || {};
    return {
      tabs: Array.isArray(raw.tabs) ? raw.tabs : [],
      categories: Array.isArray(raw.categories) ? raw.categories : [],
      settings: raw.settings || {}
    };
  };

  const getTabs = () => appCtx().tabs;
  const threshold = () => Number(appCtx().settings.confidenceThreshold) || 0.7;
  const tabByKey = () => new Map(R.getUniqueTabs(getTabs()).map((t) => [R.tabKeyOf(t), t]));

  async function saveNow() {
    if (ctx.saveTimer) {
      clearTimeout(ctx.saveTimer);
      ctx.saveTimer = null;
    }
    const ok = await storageSetRounds(ctx.rs);
    if (!ok) {
      toast("保存逐轮分类进度失败，请检查浏览器存储空间", "error", 5000);
    }
    return ok;
  }

  function scheduleSave() {
    if (ctx.saveTimer) clearTimeout(ctx.saveTimer);
    ctx.saveTimer = setTimeout(() => {
      ctx.saveTimer = null;
      saveNow();
    }, 150);
  }

  function flushSave() {
    if (ctx.saveTimer) {
      clearTimeout(ctx.saveTimer);
      ctx.saveTimer = null;
      saveNow();
    }
  }

  async function ensureLoaded() {
    if (!ctx.loaded) {
      ctx.rs = R.normalizeRoundsState(await storageGetRounds());
      ctx.loaded = true;
    }
    const added = R.ingestTabs(ctx.rs, getTabs());
    if (added > 0) scheduleSave();
    return added;
  }

  async function activate() {
    const added = await ensureLoaded();
    render();
    if (added > 0) {
      toast(`已同步 ${added} 个新增网页到未分类池`, "info", 3200);
    }
  }

  async function syncFromApp() {
    if (!ctx.loaded) return;
    const added = R.ingestTabs(ctx.rs, getTabs());
    if (added > 0) scheduleSave();
    render();
  }

  function selNode() {
    return ctx.sel === "__pool__" ? null : R.getNode(ctx.rs, ctx.sel);
  }

  function currentRawTabs() {
    const tabs = getTabs();
    if (ctx.sel === "__pool__") return R.getPoolTabs(ctx.rs, tabs);
    return R.getNodeDirectTabs(ctx.rs, tabs, ctx.sel);
  }

  function currentFilteredTabs() {
    const list = currentRawTabs();
    const q = ctx.searchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter((t) => {
      const title = String(t.title || "").toLowerCase();
      const domain = String(t.domain || "").toLowerCase();
      const path = String(t.path || "").toLowerCase();
      const sources = R.getTabSources(t).join(" ").toLowerCase();
      return title.includes(q) || domain.includes(q) || path.includes(q) || sources.includes(q);
    });
  }

  /* ───────────── 引擎校验与权限申请 ───────────── */

  async function ensureReadyEngine(needText = false) {
    const eng = resolveEngine(appCtx().settings);
    if (needText) {
      if (!eng.textOk) {
        toast(eng.textError || "该操作需要聊天模型，请先在工作台「2 引擎」配置", "error", 6000);
        return null;
      }
      if (eng.providerId === "custom_openai" && requestCustomOriginPermission) {
        const granted = await requestCustomOriginPermission(eng.chatConfig.baseUrl);
        if (!granted) {
          toast("未授予自定义接口域名的网络权限，无法发起请求", "warning", 5000);
          return null;
        }
      }
      return eng;
    }
    if (eng.error) {
      toast(eng.error, "error", 6000);
      return null;
    }
    if (eng.decisionOk && appCtx().settings.decisionProfile === "jev" && requestCustomOriginPermission) {
      if (!await requestCustomOriginPermission(eng.decisionEndpoint)) {
        toast("未授予备用决策接口访问权限", "warning");
        return null;
      }
    }
    if (eng.chatOk && eng.providerId === "custom_openai" && requestCustomOriginPermission) {
      const granted = await requestCustomOriginPermission(eng.chatConfig.baseUrl);
      if (!granted) {
        toast("未授予自定义接口域名的网络权限，无法发起请求", "warning", 5000);
        return null;
      }
    }
    return eng;
  }

  /* ───────────── 原生模态弹窗 ───────────── */

  if (dialogEl) {
    dialogEl.addEventListener("cancel", (e) => {
      if (ctx.activeDialogCancel) {
        e.preventDefault();
        ctx.activeDialogCancel();
      }
    });
  }

  function closeDialog() {
    ctx.activeDialogCancel = null;
    if (dialogEl?.open) dialogEl.close();
  }

  function openDialog({ title, bodyNodes = [], buttons = [], onCancel = null, onOpen = null }) {
    if (!dialogEl) return;
    ctx.activeDialogCancel = onCancel;
    const head = dom("div", { className: "rounds-dlg-head" }, title);
    const body = dom("div", { className: "rounds-dlg-body" }, ...bodyNodes);
    const foot = dom("div", { className: "rounds-dlg-foot" });
    for (const b of buttons) {
      const btn = dom("button", {
        type: "button",
        className: `btn btn-sm ${b.primary ? "btn-primary-mono" : b.danger ? "btn-danger-soft" : "btn-subtle"}`,
        textContent: b.label,
        onClick: async () => {
          if (b.keepOpen) {
            await b.onClick?.(dialogEl);
            return;
          }
          const res = await b.onClick?.(dialogEl);
          if (res !== false) closeDialog();
        }
      });
      foot.appendChild(btn);
    }
    dialogEl.replaceChildren(dom("div", { className: "rounds-dlg-box" }, head, body, foot));
    if (!dialogEl.open) dialogEl.showModal();
    onOpen?.(dialogEl);
  }

  function parentSelectEl(selectedId = "", excludeId = "", onChange = null) {
    const banned = excludeId ? new Set([excludeId, ...R.getDescendantIds(ctx.rs, excludeId)]) : new Set();
    const sel = dom("select", { className: "rounds-select" });
    sel.appendChild(dom("option", { value: "", selected: !selectedId }, "（顶层目录）"));
    for (const n of ctx.rs.nodes) {
      if (banned.has(n.id)) continue;
      const pathText = R.getPath(ctx.rs, n.id)
        .map((p) => p.label)
        .join(" / ");
      sel.appendChild(dom("option", { value: n.id, selected: n.id === selectedId }, pathText));
    }
    if (onChange) sel.addEventListener("change", onChange);
    return sel;
  }

  function progressDialog(title) {
    const ac = new AbortController();
    ctx.abort = ac;
    ctx.busy = true;
    const textEl = dom("div", { className: "rounds-pg-text" }, "准备中…");
    const fillEl = dom("div", { className: "rounds-pg-fill" });
    const barEl = dom("div", { className: "rounds-pg-track" }, fillEl);
    const limitEl = dom("div", { className: "rounds-pg-limit hidden" });

    openDialog({
      title,
      bodyNodes: [textEl, barEl, limitEl],
      buttons: [
        {
          label: "暂停并保留已完成进度",
          keepOpen: true,
          onClick: () => ac.abort()
        }
      ],
      onCancel: () => ac.abort()
    });

    return {
      signal: ac.signal,
      onProgress: (done, total) => {
        const pct = total ? Math.round((done / total) * 100) : 0;
        fillEl.style.width = `${pct}%`;
        textEl.textContent = `${done} / ${total} (${pct}%)`;
      },
      onRateLimitStatus: (info) => {
        if (!info) {
          limitEl.classList.add("hidden");
          limitEl.textContent = "";
          return;
        }
        limitEl.classList.remove("hidden");
        if (info.phase === "retry429") {
          limitEl.textContent = `触发速率保护（第 ${info.attempt}/${info.maxRetries} 次退避），${info.remainSec}s 后自动重试…`;
        } else {
          limitEl.textContent = `限流保护排队中（窗口剩余冷却 ${info.remainSec}s）…`;
        }
      },
      finish: () => {
        ctx.busy = false;
        ctx.abort = null;
        closeDialog();
      }
    };
  }

  /* ───────────── 目录增删改与标准管理 ───────────── */

  function openNewNode(defaultParentId = "") {
    const nonGrey = R.NODE_COLORS.filter((c) => c !== "grey");
    const usedColors = new Set(ctx.rs.nodes.map((n) => n.color));
    let chosenColor =
      nonGrey.find((c) => !usedColors.has(c)) ||
      nonGrey[ctx.rs.nodes.length % Math.max(1, nonGrey.length)] ||
      "blue";

    const previewPill = dom("span", { className: "rounds-pill-preview" });
    const refreshPreview = () => renderNodePillPreview(previewPill, nameInput.value, chosenColor);

    let submitCreate = () => false;
    const nameInput = dom("input", {
      type: "text",
      id: "roundsNewNodeName",
      name: "nodeName",
      className: "rounds-input",
      maxLength: 40,
      placeholder: "例如：UI 设计、字体排版、React 状态管理",
      onInput: refreshPreview,
      onKeydown: (e) => {
        if (isImeSafeEnter(e)) {
          e.preventDefault();
          if (submitCreate() !== false) closeDialog();
        }
      }
    });
    const parentSel = parentSelectEl(defaultParentId);
    parentSel.id = "roundsNewNodeParent";
    parentSel.name = "parentId";
    const swatchRow = createRoundsColorSwatches(chosenColor, (nextColor) => {
      chosenColor = nextColor;
      refreshPreview();
    });
    const incArea = dom("textarea", {
      id: "roundsNewNodeInclude",
      name: "nodeInclude",
      className: "rounds-textarea",
      placeholder: "留空创建后，可点「AI 生成标准」或直接编辑"
    });
    const excArea = dom("textarea", {
      id: "roundsNewNodeExclude",
      name: "nodeExclude",
      className: "rounds-textarea",
      placeholder: "可选：填写容易混淆但不收录的内容"
    });

    refreshPreview();

    submitCreate = () => {
      const label = nameInput.value.trim();
      if (!label) {
        toast("请填写目录名称", "error");
        nameInput.focus();
        return false;
      }
      const pid = parentSel.value || null;
      if (R.hasSiblingWithLabel(ctx.rs, pid, label)) {
        toast(`同级已存在名为「${label}」的目录，请换个名称或直接编辑原目录`, "error", 4500);
        nameInput.focus();
        return false;
      }
      const node = R.addNode(ctx.rs, {
        label,
        parentId: pid,
        color: chosenColor,
        include: incArea.value.trim(),
        exclude: excArea.value.trim(),
        onDuplicate: "error"
      });
      ctx.sel = node.id;
      ctx.page = 1;
      ctx.checked.clear();
      scheduleSave();
      render();
      toast(`已创建目录「${node.label}」`, "success", 2600);
      return true;
    };

    openDialog({
      title: "新建目录",
      bodyNodes: [
        dom("div", { className: "rounds-pill-preview-row" }, dom("span", { className: "rounds-hint" }, "样式预览"), previewPill),
        dom("label", { className: "rounds-field", for: "roundsNewNodeName" }, "目录名称（2–6 字最佳，越具体越好）", nameInput),
        dom("div", { className: "rounds-field" }, "标识颜色", swatchRow),
        dom("label", { className: "rounds-field", for: "roundsNewNodeParent" }, "父目录", parentSel),
        dom("label", { className: "rounds-field", for: "roundsNewNodeInclude" }, "收录什么（可先留空）", incArea),
        dom("label", { className: "rounds-field", for: "roundsNewNodeExclude" }, "不收录什么（可先留空）", excArea)
      ],
      buttons: [
        { label: "取消" },
        {
          label: "创建",
          primary: true,
          onClick: submitCreate
        }
      ],
      onOpen: () => nameInput.focus()
    });
  }

  function openEditNode(node) {
    if (!node) return;
    let chosenColor = R.NODE_COLORS.includes(node.color) ? node.color : "blue";
    const previewPill = dom("span", { className: "rounds-pill-preview" });
    const refreshPreview = () => renderNodePillPreview(previewPill, nameInput.value, chosenColor);

    let submitEdit = () => false;
    const nameInput = dom("input", {
      type: "text",
      id: "roundsEditNodeName",
      name: "nodeName",
      className: "rounds-input",
      maxLength: 40,
      value: node.label,
      onInput: refreshPreview,
      onKeydown: (e) => {
        if (isImeSafeEnter(e)) {
          e.preventDefault();
          if (submitEdit() !== false) closeDialog();
        }
      }
    });
    const parentSel = parentSelectEl(node.parentId || "", node.id);
    parentSel.id = "roundsEditNodeParent";
    parentSel.name = "parentId";
    const swatchRow = createRoundsColorSwatches(chosenColor, (nextColor) => {
      chosenColor = nextColor;
      refreshPreview();
    });
    const incArea = dom("textarea", {
      id: "roundsEditNodeInclude",
      name: "nodeInclude",
      className: "rounds-textarea",
      value: node.include || ""
    });
    const excArea = dom("textarea", {
      id: "roundsEditNodeExclude",
      name: "nodeExclude",
      className: "rounds-textarea",
      value: node.exclude || ""
    });

    refreshPreview();

    submitEdit = () => {
      const res = R.updateNode(ctx.rs, node.id, {
        label: nameInput.value,
        color: chosenColor,
        parentId: parentSel.value || null,
        include: incArea.value,
        exclude: excArea.value
      });
      if (!res.ok) {
        toast(res.error || "保存目录失败", "error", 4500);
        nameInput.focus();
        return false;
      }
      scheduleSave();
      render();
      toast(`已更新目录「${res.node.label}」`, "success", 2800);
      return true;
    };

    openDialog({
      title: `编辑目录「${node.label}」`,
      bodyNodes: [
        dom("div", { className: "rounds-pill-preview-row" }, dom("span", { className: "rounds-hint" }, "样式预览"), previewPill),
        dom("label", { className: "rounds-field", for: "roundsEditNodeName" }, "目录名称", nameInput),
        dom("div", { className: "rounds-field" }, "标识颜色", swatchRow),
        dom("label", { className: "rounds-field", for: "roundsEditNodeParent" }, "所属父目录", parentSel),
        dom("label", { className: "rounds-field", for: "roundsEditNodeInclude" }, "收录什么", incArea),
        dom("label", { className: "rounds-field", for: "roundsEditNodeExclude" }, "不收录什么（易混淆的排除项）", excArea)
      ],
      buttons: [
        { label: "取消" },
        {
          label: "保存修改",
          primary: true,
          onClick: submitEdit
        }
      ],
      onOpen: () => {
        nameInput.focus();
        nameInput.select();
      }
    });
  }

  function openMergeNode(node) {
    if (!node) return;
    const banned = new Set([node.id, ...R.getDescendantIds(ctx.rs, node.id)]);
    const targets = ctx.rs.nodes.filter((x) => !banned.has(x.id));
    if (!targets.length) {
      return toast("当前没有可并入的目标目录（不能并入自身或子目录）", "warning");
    }

    const targetSel = dom("select", {
      id: "roundsMergeTargetSel",
      name: "mergeTargetId",
      className: "rounds-select"
    });
    for (const t of targets) {
      const pathText = R.getPath(ctx.rs, t.id)
        .map((p) => p.label)
        .join(" / ");
      targetSel.appendChild(dom("option", { value: t.id }, pathText));
    }

    openDialog({
      title: `合并目录「${node.label}」`,
      bodyNodes: [
        dom(
          "div",
          { className: "rounds-hint" },
          `将「${node.label}」下全部网页与直接子目录合并至目标目录，保留人工确认状态与排除边界；操作后可随时撤回。`
        ),
        dom("label", { className: "rounds-field", for: "roundsMergeTargetSel" }, "合并进目标目录", targetSel)
      ],
      buttons: [
        { label: "取消" },
        {
          label: "确认合并",
          primary: true,
          onClick: () => {
            try {
              const snap = cloneRoundsSnap();
              const res = R.mergeNodes(ctx.rs, node.id, targetSel.value);
              ctx.sel = res.target.id;
              ctx.checked.clear();
              scheduleSave();
              render();
              notifyWithUndo(
                `已将「${res.source.label}」合并进「${res.target.label}」（迁移 ${res.movedTabs} 条网页）`,
                snap,
                "success"
              );
              return true;
            } catch (err) {
              toast(err.message || "合并目录失败", "error", 4500);
              return false;
            }
          }
        }
      ]
    });
  }

  async function genCriteria(node) {
    if (ctx.busy) return toast("有任务正在运行，请稍候", "error");
    const eng = await ensureReadyEngine(true);
    if (!eng) return;
    const tabs = getTabs();
    const examples = R.getNodeDirectTabs(ctx.rs, tabs, node.id);
    const negatives = R.getNegativeExamples(ctx.rs, tabs, node.id);
    const pg = progressDialog(`AI 正在为「${node.label}」生成判断标准…`);
    try {
      const text = await chatJson(R.buildCriteriaMessages(ctx.rs, node.id, examples, negatives), eng, {
        signal: pg.signal
      });
      pg.finish();
      const proposed = R.parseCriteriaResponse(text);
      if (!proposed) throw new Error("模型返回的标准无法解析");
      const diff = R.diffCriteria(node, proposed);
      openDialog({
        title: `确认「${node.label}」判断标准`,
        bodyNodes: [
          dom("div", { className: "rounds-hint" }, "以下为 AI 拟定的判断标准，确认后写入（也可在弹窗里微调）："),
          buildCriteriaPreviewEditor(diff, (edited) => {
            R.setCriteria(ctx.rs, node.id, edited);
            scheduleSave();
            render();
            toast("已写入判断标准", "success");
          })
        ],
        buttons: [{ label: "关闭" }]
      });
    } catch (err) {
      pg.finish();
      if (err?.name !== "AbortError") {
        toast(`生成标准失败：${err.message}`, "error", 5000);
      }
    }
  }

  function buildCriteriaPreviewEditor(diff, onAccept) {
    const incInput = dom("textarea", { className: "rounds-textarea", value: diff.include.after });
    const excInput = dom("textarea", { className: "rounds-textarea", value: diff.exclude.after });
    const wrap = dom(
      "div",
      { className: "rounds-stack" },
      dom("label", { className: "rounds-field" }, `收录（原：${diff.include.before || "空"}）`, incInput),
      dom("label", { className: "rounds-field" }, `不收录（原：${diff.exclude.before || "空"}）`, excInput),
      dom(
        "div",
        { className: "rounds-inline-end" },
        dom("button", {
          type: "button",
          className: "btn btn-primary-mono btn-sm",
          textContent: "采纳并保存",
          onClick: () => {
            onAccept({ include: incInput.value.trim(), exclude: excInput.value.trim() });
            closeDialog();
          }
        })
      )
    );
    return wrap;
  }

  async function tightenCriteria(nodeId) {
    if (ctx.busy) return toast("有任务正在运行，请稍候", "error");
    const node = R.getNode(ctx.rs, nodeId);
    if (!node) return;
    const eng = await ensureReadyEngine(true);
    if (!eng) return;
    const pg = progressDialog(`AI 正在分析「${node.label}」的退回负例…`);
    try {
      const text = await chatJson(R.buildTightenMessages(ctx.rs, getTabs(), nodeId), eng, {
        signal: pg.signal
      });
      pg.finish();
      const proposed = R.parseCriteriaResponse(text);
      if (!proposed) throw new Error("模型返回的标准无法解析");
      const diff = R.diffCriteria(node, proposed);
      if (!diff.changed) {
        R.clearNodeRejections(ctx.rs, nodeId);
        scheduleSave();
        render();
        return toast("AI 认为现有标准已合适，已重置提醒计数");
      }
      const tbl = dom(
        "table",
        { className: "rounds-tbl" },
        dom("tr", {}, dom("th", {}, "项"), dom("th", {}, "当前标准"), dom("th", {}, "建议收紧后")),
        dom("tr", {}, dom("td", {}, "收录"), dom("td", {}, diff.include.before || "—"), dom("td", {}, diff.include.after)),
        dom("tr", {}, dom("td", {}, "不收录"), dom("td", {}, diff.exclude.before || "—"), dom("td", {}, diff.exclude.after))
      );
      openDialog({
        title: `「${node.label}」标准收紧建议`,
        bodyNodes: [
          tbl,
          dom("div", { className: "rounds-hint" }, "采纳后会清除该目录此前的退回警告计数，建议随后对其跑一次全量验证。")
        ],
        buttons: [
          { label: "不采纳" },
          {
            label: "采纳新标准",
            primary: true,
            onClick: () => {
              R.acceptTightenCriteria(ctx.rs, nodeId, proposed);
              scheduleSave();
              render();
              toast("已采纳更严格的标准", "success");
            }
          }
        ]
      });
    } catch (err) {
      pg.finish();
      if (err?.name !== "AbortError") {
        toast(`生成收紧建议失败：${err.message}`, "error", 5000);
      }
    }
  }

  /* ───────────── 聚焦轮 & 迁移检查 ───────────── */

  async function runFocus(node, scope) {
    if (ctx.busy) return toast("有任务正在运行，请稍候", "error");
    if (!node) return;
    if (!node.include && !node.exclude) {
      toast("这个目录还没有判断标准：请先点「AI 生成标准」确认，或手动「编辑标准」后再运行", "error", 5000);
      return;
    }
    const eng = await ensureReadyEngine(false);
    if (!eng) return;

    const tabs = getTabs();
    const fresh = R.getNode(ctx.rs, node.id);
    const candidates = R.getRoundCandidates(ctx.rs, tabs, fresh.id, scope);
    if (!candidates.length) {
      return toast(scope === "pool" ? "未分类池是空的" : "父目录下没有可细分的直属网页");
    }

    const options = R.buildRoundOptions(ctx.rs, fresh.id, R.getNegativeExamples(ctx.rs, tabs, fresh.id));
    const scopeLabel = scope === "pool" ? "未分类池" : "父目录直属网页";
    const pg = progressDialog(`聚焦轮：${fresh.label}（扫描${scopeLabel}共 ${candidates.length} 页）`);
    const engSettings = appCtx().settings;
    let movedTotal = 0;
    const collectedHints = [];

    try {
      const res = await classifyChoices(candidates, options, R.ROUND_INSTRUCTIONS, eng, {
        signal: pg.signal,
        concurrency: Number(engSettings.concurrency) || undefined,
        onProgress: pg.onProgress,
        onRateLimitStatus: pg.onRateLimitStatus,
        onBatchDone: async (batchItems) => {
          const applied = R.applyRoundResults(ctx.rs, fresh.id, batchItems, {
            threshold: threshold(),
            scope,
            recordRound: false
          });
          movedTotal += applied.moved.length;
          if (applied.hints.length) collectedHints.push(...applied.hints);
          await saveNow();
          render();
        }
      });
      pg.finish();

      ctx.rs.rounds.push({
        at: Date.now(),
        kind: "focus",
        nodeId: fresh.id,
        scanned: candidates.length,
        matched: movedTotal
      });
      ctx.rs.rounds = ctx.rs.rounds.slice(-200);
      await saveNow();
      render();

      if (res.aborted) {
        toast(`已暂停：本次已完成归入 ${movedTotal} 个网页并已保存进度`, "warning", 5000);
      } else if (res.fatalError || res.failedCount > 0) {
        const extra = res.fatalError ? `（${res.fatalError}）` : "";
        toast(
          `聚焦轮部分完成：已归入 ${movedTotal} 个，另有 ${res.failedCount} 个未返回结果${extra}`,
          "warning",
          6000
        );
      } else {
        toast(
          `「${fresh.label}」聚焦轮完成：扫描 ${candidates.length} 个网页，归入 ${movedTotal} 个，其余留在${scopeLabel}`,
          "success",
          5000
        );
      }

      if (collectedHints.length > 0) {
        showMigrationHintsDialog(fresh, collectedHints, res);
      }
    } catch (err) {
      pg.finish();
      await saveNow();
      render();
      toast(`运行失败：${err.message}`, "error", 6000);
    }
  }

  async function runMigrationCheck(node) {
    if (ctx.busy) return toast("有任务正在运行，请稍候", "error");
    if (!node) return;
    if (!node.include && !node.exclude) {
      toast("这个目录还没有判断标准：请先点「AI 生成标准」确认，或手动「编辑标准」后再检查", "error", 5000);
      return;
    }
    const eng = await ensureReadyEngine(false);
    if (!eng) return;

    const tabs = getTabs();
    const migr = R.getMigrationCandidates(ctx.rs, tabs, node.id);
    if (!migr.length) {
      return toast("其他目录里还没有已归类的网页");
    }

    openDialog({
      title: `检查是否需要从其他目录迁移到「${node.label}」`,
      bodyNodes: [
        dom(
          "div",
          {},
          `将用「${node.label}」的标准只读重判其他目录中现有的 `,
          dom("b", {}, String(migr.length)),
          " 个已归类网页。"
        ),
        dom("div", { className: "rounds-hint" }, "本操作只给出迁移建议清单，绝不会擅自改动任何已有归类，所有条目默认不勾选。")
      ],
      buttons: [
        { label: "取消" },
        {
          label: `开始检查（${migr.length} 页）`,
          primary: true,
          onClick: () => {
            setTimeout(() => executeMigrationCheck(node, migr, eng), 0);
          }
        }
      ]
    });
  }

  async function executeMigrationCheck(node, migr, eng) {
    const tabs = getTabs();
    const options = R.buildRoundOptions(ctx.rs, node.id, R.getNegativeExamples(ctx.rs, tabs, node.id));
    const pg = progressDialog(`只读检查迁移建议：${node.label}（${migr.length} 页）`);
    const engSettings = appCtx().settings;

    try {
      const res = await classifyChoices(migr, options, R.ROUND_INSTRUCTIONS, eng, {
        signal: pg.signal,
        concurrency: Number(engSettings.concurrency) || undefined,
        onProgress: pg.onProgress,
        onRateLimitStatus: pg.onRateLimitStatus
      });
      pg.finish();

      const validMatches = res.items.filter((r) => r.choice === node.id && r.confidence >= threshold());
      const hints = [];
      for (const r of validMatches) {
        const a = ctx.rs.assignments[r.key];
        if (a && a.nodeId !== node.id) {
          hints.push({
            key: r.key,
            fromNodeId: a.nodeId,
            toNodeId: node.id,
            confidence: r.confidence,
            locked: R.isLocked(a)
          });
        }
      }
      showMigrationHintsDialog(node, hints, res);
    } catch (err) {
      pg.finish();
      toast(`迁移检查失败：${err.message}`, "error", 6000);
    }
  }

  function showMigrationHintsDialog(node, hints, runRes) {
    const byKey = tabByKey();
    const checkboxes = [];
    const tbl = dom(
      "table",
      { className: "rounds-tbl" },
      dom("tr", {}, dom("th", {}, ""), dom("th", {}, "网页"), dom("th", {}, "建议迁移"), dom("th", {}, "置信度"), dom("th", {}, "状态"))
    );

    hints.forEach((h) => {
      const t = byKey.get(h.key);
      const fromLabel = R.getNode(ctx.rs, h.fromNodeId)?.label || "原目录";
      const cb = dom("input", { type: "checkbox", checked: false }); // 默认绝不自动勾选
      checkboxes.push({ cb, hint: h });
      tbl.appendChild(
        dom(
          "tr",
          {},
          dom("td", {}, cb),
          dom("td", {}, t?.title || h.key),
          dom("td", {}, `${fromLabel} → ${node.label}`),
          dom("td", {}, `${Math.round(h.confidence * 100)}%`),
          dom("td", {}, h.locked ? "人工确认" : "AI 暂定")
        )
      );
    });

    const quickRow = hints.length
      ? dom(
          "div",
          { className: "rounds-inline-gap" },
          dom("button", {
            type: "button",
            className: "btn btn-subtle btn-sm",
            textContent: "勾选AI暂定项",
            onClick: () => checkboxes.forEach(({ cb, hint }) => (cb.checked = !hint.locked))
          }),
          dom("button", {
            type: "button",
            className: "btn btn-subtle btn-sm",
            textContent: "全选",
            onClick: () => checkboxes.forEach(({ cb }) => (cb.checked = true))
          }),
          dom("button", {
            type: "button",
            className: "btn btn-subtle btn-sm",
            textContent: "全部取消",
            onClick: () => checkboxes.forEach(({ cb }) => (cb.checked = false))
          })
        )
      : null;

    const noteParts = [];
    if (runRes.failedCount > 0) {
      noteParts.push(`有 ${runRes.failedCount} 条未返回有效判断${runRes.fatalError ? `（${runRes.fatalError}）` : ""}。`);
    }

    openDialog({
      title: `「${node.label}」迁移建议`,
      bodyNodes: [
        dom("div", {}, `共发现 `, dom("b", {}, String(hints.length)), ` 个已归类网页可能更适合「${node.label}」。全部默认不改动，请自行勾选要迁移的条目。`),
        ...(noteParts.length ? [dom("div", { className: "rounds-hint warn" }, noteParts.join(" "))] : []),
        ...(quickRow ? [quickRow, tbl] : [dom("div", { className: "rounds-empty" }, "没有发现需要从其他目录迁移的网页。")])
      ],
      buttons: [
        { label: "不迁移，关闭" },
        ...(hints.length
          ? [
              {
                label: "迁移勾选条目",
                primary: true,
                onClick: () => {
                  const selected = checkboxes.filter((x) => x.cb.checked).map((x) => x.hint);
                  if (!selected.length) {
                    toast("请先勾选要迁移的网页", "error");
                    return false;
                  }
                  const n = R.acceptMigrations(ctx.rs, selected);
                  scheduleSave();
                  render();
                  toast(`已迁移 ${n} 个网页到「${node.label}」`, "success");
                  return true;
                }
              }
            ]
          : [])
      ]
    });
  }

  /* ───────────── AI 聚类提议（支持对当前目录直属网页细分，或从未分类池聚类） ───────────── */

  async function openCluster(parentId = null) {
    if (ctx.busy) return toast("有任务正在运行，请稍候", "error");
    const eng = await ensureReadyEngine(true);
    if (!eng) return;

    const tabs = getTabs();
    const poolTabs = R.getPoolTabs(ctx.rs, tabs);
    const parentNode = parentId ? R.getNode(ctx.rs, parentId) : null;
    const nodeTabs = parentNode ? R.getNodeDirectTabs(ctx.rs, tabs, parentNode.id) : [];

    if (!parentNode && poolTabs.length < 3) {
      return toast("未分类池网页少于 3 个，无需聚类分析");
    }
    if (parentNode && nodeTabs.length < 3 && poolTabs.length < 3) {
      return toast(`「${parentNode.label}」直属网页与未分类池均不足 3 个，可先手动创建子目录`);
    }

    let sourceKind = parentNode ? "node" : "pool";
    const hintInput = dom("input", {
      type: "text",
      className: "rounds-input",
      placeholder: parentNode ? `例如：按功能拆分「${parentNode.label}」子目录` : "例如：重点拆分 UI 设计与前端参考"
    });

    const bodyNodes = [];
    if (parentNode) {
      const radioNode = dom("input", {
        type: "radio",
        name: "clusterSource",
        value: "node",
        checked: true,
        onChange: () => {
          sourceKind = "node";
        }
      });
      const radioPool = dom("input", {
        type: "radio",
        name: "clusterSource",
        value: "pool",
        checked: false,
        onChange: () => {
          sourceKind = "pool";
        }
      });
      bodyNodes.push(
        dom(
          "div",
          { className: "rounds-stack" },
          dom("div", { className: "rounds-hint" }, "选择要分析的网页来源："),
          dom("label", { className: "rounds-radio" }, radioNode, `分析「${parentNode.label}」当前直属网页（${nodeTabs.length} 个，推荐）`),
          dom("label", { className: "rounds-radio" }, radioPool, `从未分类池里为「${parentNode.label}」找子目录（${poolTabs.length} 个）`)
        )
      );
    } else {
      bodyNodes.push(dom("div", { className: "rounds-hint" }, `将分析未分类池中最多 150 个网页（当前共 ${poolTabs.length} 个）。`));
    }

    bodyNodes.push(dom("label", { className: "rounds-field" }, "给 AI 的补充提示（可选）", hintInput));

    openDialog({
      title: parentNode ? `AI 为「${parentNode.label}」建议子目录` : "AI 聚类提议新目录",
      bodyNodes,
      buttons: [
        { label: "取消" },
        {
          label: "开始分析",
          primary: true,
          onClick: () => {
            const sourceTabs = sourceKind === "node" ? nodeTabs : poolTabs;
            if (sourceTabs.length < 3) {
              toast("所选范围内的网页不足 3 个，无法聚类", "error");
              return false;
            }
            const hint = hintInput.value.trim();
            setTimeout(() => runCluster(sourceTabs, parentId, sourceKind, hint, eng), 0);
            return true;
          }
        }
      ],
      onOpen: () => hintInput.focus()
    });
  }

  async function runCluster(sourceTabs, parentId, sourceKind, hint, eng) {
    const { sample, messages } = R.buildClusterMessages(ctx.rs, sourceTabs, { hint, parentId, sourceKind });
    const pg = progressDialog(sourceKind === "node" ? "AI 正在分析当前目录直属网页…" : "AI 正在分析未分类池…");
    let clusters;
    try {
      const text = await chatJson(messages, eng, { signal: pg.signal });
      clusters = R.parseClusterResponse(text, sample, ctx.rs);
    } catch (err) {
      pg.finish();
      if (err?.name !== "AbortError") {
        toast(`分析失败：${err.message}`, "error", 5000);
      }
      return;
    }
    pg.finish();

    if (!clusters.length) {
      return toast("AI 没有找到边界清晰的聚类，可以换个提示或手动建目录");
    }

    let applyMode = "create_only"; // 默认仅建目录，绝不跳过用户选择的引擎强行归类
    const modeCreateOnly = dom("input", {
      type: "radio",
      name: "clusterApplyMode",
      checked: true,
      onChange: () => {
        applyMode = "create_only";
      }
    });
    const modeAssignExamples = dom("input", {
      type: "radio",
      name: "clusterApplyMode",
      checked: false,
      onChange: () => {
        applyMode = "assign_examples";
      }
    });

    const rowsState = clusters.map((c) => {
      const useCb = dom("input", { type: "checkbox", checked: true });
      const labelInput = dom("input", { type: "text", className: "rounds-input", maxLength: 40, value: c.label });
      const parentSel = parentSelectEl(parentId || c.parentId || "");
      const incArea = dom("textarea", { className: "rounds-textarea", value: c.include });
      const excArea = dom("textarea", { className: "rounds-textarea", value: c.exclude });
      const card = dom(
        "div",
        { className: "rounds-cluster-card" },
        dom("label", { className: "rounds-radio" }, useCb, dom("b", {}, `${c.tabKeys.length} 个相关示例`)),
        dom("div", { className: "rounds-grid-2" },
          dom("label", { className: "rounds-field" }, "目录名", labelInput),
          dom("label", { className: "rounds-field" }, "父目录", parentSel)
        ),
        dom("div", { className: "rounds-grid-2" },
          dom("label", { className: "rounds-field" }, "收录什么", incArea),
          dom("label", { className: "rounds-field" }, "不收录什么", excArea)
        ),
        dom("div", { className: "rounds-hint" }, `示例：${c.examples.join(" ｜ ")}`)
      );
      return { cluster: c, useCb, labelInput, parentSel, incArea, excArea, card };
    });

    openDialog({
      title: `AI 建议 ${clusters.length} 个目录`,
      bodyNodes: [
        dom(
          "div",
          { className: "rounds-stack" },
          dom("label", { className: "rounds-radio" }, modeCreateOnly, "仅创建目录与判断标准（推荐：随后使用你选定的分类引擎跑聚焦轮）"),
          dom("label", { className: "rounds-radio" }, modeAssignExamples, "创建目录，同时先把以上聚类示例直接移入对应目录（标为 AI 暂定）")
        ),
        ...rowsState.map((r) => r.card)
      ],
      buttons: [
        { label: "取消" },
        {
          label: "创建选中的目录",
          primary: true,
          onClick: () => {
            let created = 0;
            let moved = 0;
            for (const row of rowsState) {
              if (!row.useCb.checked) continue;
              const label = row.labelInput.value.trim();
              if (!label) continue;
              const node = R.addNode(ctx.rs, {
                label,
                parentId: row.parentSel.value || null,
                include: row.incArea.value.trim(),
                exclude: row.excArea.value.trim()
              });
              created += 1;
              if (applyMode === "assign_examples") {
                const eligible = row.cluster.tabKeys.filter((k) => {
                  const a = ctx.rs.assignments[k];
                  if (!a) return sourceKind === "pool" || !parentId;
                  return sourceKind === "node" && a.nodeId === parentId && !R.isLocked(a);
                });
                moved += R.assignTabs(ctx.rs, eligible, node.id, { source: R.SOURCE_AI, confidence: 0 });
              }
            }
            scheduleSave();
            render();
            toast(
              applyMode === "assign_examples"
                ? `已创建/更新 ${created} 个目录，移入 ${moved} 个示例网页`
                : `已创建/更新 ${created} 个目录（可点击目录的「运行聚焦轮」开始精准筛选）`,
              "success",
              4500
            );
          }
        }
      ]
    });
  }

  /* ───────────── 全量验证（只读，绝不默许改动） ───────────── */

  async function runAudit() {
    if (ctx.busy) return toast("有任务正在运行，请稍候", "error");
    if (!ctx.rs.nodes.length) return toast("还没有目录", "error");
    const eng = await ensureReadyEngine(false);
    if (!eng) return;

    const tabs = getTabs();
    const assigned = R.getUniqueTabs(tabs).filter((t) => {
      const a = ctx.rs.assignments[R.tabKeyOf(t)];
      return a && R.getNode(ctx.rs, a.nodeId);
    });
    if (!assigned.length) return toast("还没有已归类的网页可验证", "error");

    openDialog({
      title: "全量验证",
      bodyNodes: [
        dom("div", {}, "将使用", dom("b", {}, "当前完整目录树"), "对全部 ", dom("b", {}, String(assigned.length)), " 个已归类网页逐条重判（含人工确认网页，用于检验准确率）。"),
        dom("div", { className: "rounds-hint" }, "验证过程完全只读，不会覆盖你原有的任何归类，全部由你自行逐条决定。")
      ],
      buttons: [
        { label: "取消" },
        {
          label: `开始验证（${assigned.length} 页）`,
          primary: true,
          onClick: () => {
            setTimeout(() => executeAudit(assigned, eng), 0);
          }
        }
      ]
    });
  }

  async function executeAudit(assigned, eng) {
    const pg = progressDialog(`全量验证中（${assigned.length} 页）…`);
    const engSettings = appCtx().settings;
    try {
      const res = await classifyChoices(assigned, R.getAuditOptions(ctx.rs), R.AUDIT_INSTRUCTIONS, eng, {
        signal: pg.signal,
        concurrency: Number(engSettings.concurrency) || undefined,
        onProgress: pg.onProgress,
        onRateLimitStatus: pg.onRateLimitStatus
      });
      pg.finish();
      showAuditReport(res.items, res);
    } catch (err) {
      pg.finish();
      toast(`验证失败：${err.message}`, "error", 6000);
    }
  }

  function showAuditReport(results, runRes) {
    const rep = R.computeAuditReport(ctx.rs, results, { threshold: threshold() });
    const byKey = tabByKey();
    const labelOf = (id) => (id === R.NONE_KEY ? "（不属于任何目录）" : R.getNode(ctx.rs, id)?.label || "?");
    const VERDICT = { disagree: "分歧", refine: "可细分", lowConf: "低置信" };

    const perNodeTbl = dom(
      "table",
      { className: "rounds-tbl" },
      dom("tr", {}, dom("th", {}, "目录"), dom("th", {}, "一致/总数"), dom("th", {}, "一致率"))
    );
    for (const [id, v] of Object.entries(rep.perNode)) {
      perNodeTbl.appendChild(
        dom("tr", {}, dom("td", {}, labelOf(id)), dom("td", {}, `${v.agree}/${v.total}`), dom("td", {}, `${Math.round((v.agree / v.total) * 100)}%`))
      );
    }

    const rowControls = [];
    const diffTbl = dom(
      "table",
      { className: "rounds-tbl" },
      dom("tr", {}, dom("th", {}, ""), dom("th", {}, "网页"), dom("th", {}, "当前"), dom("th", {}, "AI 判断"), dom("th", {}, "置信度"), dom("th", {}, "类型"))
    );
    rep.rows.forEach((r) => {
      const cb = dom("input", { type: "checkbox", checked: false }); // 默认不自动勾选
      rowControls.push({ cb, row: r });
      diffTbl.appendChild(
        dom(
          "tr",
          {},
          dom("td", {}, cb),
          dom("td", {}, byKey.get(r.key)?.title || r.key),
          dom("td", {}, labelOf(r.currentNodeId)),
          dom("td", {}, `→ ${labelOf(r.predicted)}`),
          dom("td", {}, `${Math.round(r.confidence * 100)}%`),
          dom("td", {}, VERDICT[r.verdict] || r.verdict)
        )
      );
    });

    const summaryEl = dom(
      "div",
      { className: "rounds-audit-summary" },
      dom("span", { className: "rounds-audit-rate" }, `${Math.round(rep.rate * 100)}%`),
      dom(
        "span",
        {},
        `一致率（一致 ${rep.agree} · 分歧 ${rep.disagree} · 可细分 ${rep.refine} · 低置信 ${rep.lowConf} · 已判 ${rep.judged}` +
          (rep.failed > 0 ? ` · 未返回 ${rep.failed}` : "") +
          "）"
      )
    );

    const warnNodes = [];
    if (rep.failed > 0 || runRes?.fatalError) {
      warnNodes.push(
        dom(
          "div",
          { className: "rounds-hint warn" },
          `提示：共有 ${rep.failed} 个网页本次未返回有效验证结果${runRes?.fatalError ? `（${runRes.fatalError}）` : ""}，这些条目不会计入一致率。`
        )
      );
    }

    const quickRow = rep.rows.length
      ? dom(
          "div",
          { className: "rounds-inline-gap" },
          dom("button", {
            type: "button",
            className: "btn btn-subtle btn-sm",
            textContent: "勾选分歧项",
            onClick: () => rowControls.forEach(({ cb, row }) => { if (!cb.disabled) cb.checked = row.verdict === "disagree"; })
          }),
          dom("button", {
            type: "button",
            className: "btn btn-subtle btn-sm",
            textContent: "勾选可细分项",
            onClick: () => rowControls.forEach(({ cb, row }) => { if (!cb.disabled) cb.checked = row.verdict === "refine"; })
          }),
          dom("button", {
            type: "button",
            className: "btn btn-subtle btn-sm",
            textContent: "全部取消",
            onClick: () => rowControls.forEach(({ cb }) => { if (!cb.disabled) cb.checked = false; })
          })
        )
      : null;

    const applyAction = (kind) => {
      const selected = rowControls.filter((x) => x.cb.checked && !x.cb.disabled);
      if (!selected.length) return toast("请先勾选要处理的条目", "error");
      const rows = selected.map((x) => x.row);
      let n = 0;
      if (kind === "adopt") n = R.adoptAuditRows(ctx.rs, rows);
      else if (kind === "keep") n = R.keepAuditRows(ctx.rs, rows);
      else n = R.returnToPool(ctx.rs, rows.map((r) => r.key));
      selected.forEach(({ cb }) => {
        cb.checked = false;
        cb.disabled = true;
      });
      scheduleSave();
      render();
      toast(`已处理 ${n} 条`, "success");
    };

    openDialog({
      title: "全量验证报告",
      bodyNodes: [
        summaryEl,
        ...warnNodes,
        dom("details", {}, dom("summary", {}, "各目录一致率明细"), perNodeTbl),
        ...(quickRow ? [quickRow, diffTbl] : [dom("div", { className: "rounds-empty" }, "已验证项全部一致！")]),
        dom("div", { className: "rounds-hint" }, "采纳 = 按 AI 判断移动并标为「验证通过」（判为不属于则放回池子）；保留 = 维持原目录；放回池子 = 清除归类并记负例。")
      ],
      buttons: [
        { label: "关闭" },
        ...(rep.rows.length
          ? [
              { label: "保留原目录", keepOpen: true, onClick: () => applyAction("keep") },
              { label: "放回池子", danger: true, keepOpen: true, onClick: () => applyAction("return") },
              { label: "采纳 AI 判断", primary: true, keepOpen: true, onClick: () => applyAction("adopt") }
            ]
          : []),
        {
          label: "把一致项标为「验证通过」",
          keepOpen: true,
          onClick: () => {
            const n = R.markVerified(ctx.rs, results, { threshold: threshold() });
            scheduleSave();
            render();
            toast(`已把 ${n} 个一致网页标记为「验证通过」`, "success");
          }
        }
      ]
    });
  }

  /* ───────────── 备份导入与导出 ───────────── */

  function downloadFile(name, text, mime) {
    const url = URL.createObjectURL(new Blob([text], { type: mime }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function openExportAndBackup() {
    const tabs = getTabs();
    const poolCount = R.getPoolTabs(ctx.rs, tabs).length;
    const includePoolCb = dom("input", { type: "checkbox", checked: true });
    const restoreFileInput = dom("input", {
      type: "file",
      accept: ".json",
      className: "hidden",
      onChange: async () => {
        const file = restoreFileInput.files?.[0];
        if (!file) return;
        try {
          const text = await file.text();
          const restored = R.parseRoundsBackupJson(text);
          ctx.rs = restored;
          R.ingestTabs(ctx.rs, getTabs());
          ctx.sel = "__pool__";
          ctx.page = 1;
          ctx.checked.clear();
          await saveNow();
          render();
          closeDialog();
          toast(`已从备份恢复 ${ctx.rs.nodes.length} 个目录`, "success", 4500);
        } catch (err) {
          toast(`恢复备份失败：${err.message}`, "error", 5000);
        } finally {
          restoreFileInput.value = "";
        }
      }
    });

    openDialog({
      title: "逐轮分类 · 导出与备份恢复",
      bodyNodes: [
        dom("label", { className: "rounds-radio" }, includePoolCb, `导出时包含未分类池（当前 ${poolCount} 个，放在「未分类」文件夹）`),
        dom("div", { className: "rounds-hint" }, "保存到 Chrome 书签时按实际层级递归生成，永远新建带日期独立根目录，绝不覆盖旧书签。"),
        restoreFileInput
      ],
      buttons: [
        { label: "关闭" },
        {
          label: "导入 JSON 备份恢复",
          keepOpen: true,
          onClick: () => restoreFileInput.click()
        },
        {
          label: "导出 JSON 备份",
          keepOpen: true,
          onClick: () => downloadFile("webss-rounds-backup.json", JSON.stringify(ctx.rs, null, 2), "application/json")
        },
        {
          label: "Markdown",
          keepOpen: true,
          onClick: () =>
            downloadFile(
              "webss-rounds.md",
              R.buildTreeMarkdown(R.groupTabsByTree(ctx.rs, getTabs(), { includePool: includePoolCb.checked })),
              "text/markdown"
            )
        },
        {
          label: "书签 HTML",
          keepOpen: true,
          onClick: async () =>
            downloadFile(
              "webss-rounds.html",
              R.buildTreeBookmarkHtml(R.groupTabsByTree(ctx.rs, await portableTabs(getTabs()), { includePool: includePoolCb.checked })),
              "text/html"
            )
        },
        {
          label: "保存到 Chrome 书签",
          primary: true,
          keepOpen: true,
          onClick: async () => {
            try {
              const res = await R.saveTreeToChromeBookmarks(
                R.groupTabsByTree(ctx.rs, getTabs(), { includePool: includePoolCb.checked })
              );
              toast(`已创建「${res.rootFolderTitle}」：${res.folders} 个文件夹，${res.bookmarks} 条书签`, "success", 5500);
            } catch (err) {
              toast(err.message, "error", 5000);
            }
          }
        }
      ]
    });
  }

  /* ───────────── 与主工作台双向互通 ───────────── */

  function importFromMainWorkspace() {
    const { categories, tabs } = appCtx();
    if (!categories.length && !tabs.length) {
      return toast("主工作台里还没有目录或网页", "warning");
    }
    const { addedNodes, importedAssignments } = R.importMainCategoriesIntoRounds(ctx.rs, categories, tabs);
    scheduleSave();
    render();
    toast(`已同步：新增 ${addedNodes} 个目录、导入 ${importedAssignments} 条主工作台已分类网页`, "success", 4500);
  }

  function syncBackToMainWorkspace() {
    if (!ctx.rs.nodes.length) {
      return toast("逐轮分类里还没有目录可同步", "warning");
    }
    const { categories, assignmentsByKey } = R.exportRoundsToMainState(ctx.rs, getTabs());
    onSyncToMain?.({ categories, assignmentsByKey });
  }

  /* ───────────── 渲染主界面（纯 DOM API） ───────────── */

  function render() {
    if (!rootEl) return;
    const tabs = getTabs();
    const stats = R.getScopedStats(ctx.rs, tabs);

    if (ctx.sel !== "__pool__" && !R.getNode(ctx.rs, ctx.sel)) {
      ctx.sel = "__pool__";
    }

    // 1. 顶部栏（统计 + 双向同步 + 全量验证 + 备份导出）
    const topbar = dom(
      "div",
      { className: "rounds-topbar" },
      dom(
        "div",
        { className: "rounds-stats" },
        dom("span", {}, "网页 ", dom("b", {}, String(stats.total))),
        dom("span", {}, "未分类池 ", dom("b", {}, String(stats.pool))),
        dom("span", {}, "新增 ", dom("b", {}, String(stats.newCount))),
        dom("span", {}, "已归类 ", dom("b", {}, String(stats.classified))),
        dom("span", {}, "人工确认 ", dom("b", {}, String(stats.locked)))
      ),
      dom(
        "div",
        { className: "rounds-top-actions" },
        dom("button", { type: "button", className: "btn btn-subtle btn-sm", textContent: "导入主工作台目录", onClick: importFromMainWorkspace }),
        dom("button", { type: "button", className: "btn btn-subtle btn-sm", textContent: "同步回主工作台", onClick: syncBackToMainWorkspace }),
        dom("button", { type: "button", className: "btn btn-subtle btn-sm", textContent: "全量验证", onClick: runAudit }),
        dom("button", { type: "button", className: "btn btn-subtle btn-sm", textContent: "备份 / 导出", onClick: openExportAndBackup })
      )
    );

    // 2. 左侧无限深度目录树（独立搜索框 + 折叠 + 拖拽移动/归类 + 悬停快捷操作）
    const countsByNode = {};
    for (const t of R.getUniqueTabs(tabs)) {
      const a = ctx.rs.assignments[R.tabKeyOf(t)];
      if (a) countsByNode[a.nodeId] = (countsByNode[a.nodeId] || 0) + 1;
    }
    const subtreeTotal = (id) =>
      (countsByNode[id] || 0) + R.getChildren(ctx.rs, id).reduce((sum, c) => sum + subtreeTotal(c.id), 0);
    const warnSet = new Set(R.getNodesNeedingTightening(ctx.rs).map((x) => x.node.id));

    const treeSearchInput = dom("input", {
      type: "search",
      id: "roundsTreeSearch",
      name: "roundsTreeSearch",
      className: "rounds-side-search",
      placeholder: "查找目录…",
      "aria-label": "查找目录",
      value: ctx.treeSearch
    });
    const treeList = dom("div", { className: "rounds-tree" });

    const clearDropMarks = () => {
      treeList.querySelectorAll(".is-drop-ready").forEach((nodeEl) => nodeEl.classList.remove("is-drop-ready"));
    };

    const nodeMatchesOrDescendant = (nodeId, q) => {
      if (!q) return true;
      const cur = R.getNode(ctx.rs, nodeId);
      if (!cur) return false;
      const hit =
        cur.label.toLowerCase().includes(q) ||
        String(cur.include || "").toLowerCase().includes(q) ||
        String(cur.exclude || "").toLowerCase().includes(q);
      if (hit) return true;
      return R.getChildren(ctx.rs, nodeId).some((c) => nodeMatchesOrDescendant(c.id, q));
    };

    const renderTree = () => {
      const tq = ctx.treeSearch.trim().toLowerCase();
      const rows = [];

      const poolRow = dom(
        "div",
        {
          className: `rounds-node ${ctx.sel === "__pool__" ? "is-active" : ""}`,
          onDragover: (e) => {
            if (ctx.draggingTabKeys?.length || ctx.draggingNodeId) {
              e.preventDefault();
              poolRow.classList.add("is-drop-ready");
            }
          },
          onDragleave: () => poolRow.classList.remove("is-drop-ready"),
          onDrop: (e) => {
            e.preventDefault();
            clearDropMarks();
            if (ctx.draggingTabKeys?.length) {
              const keys = [...ctx.draggingTabKeys];
              ctx.draggingTabKeys = null;
              const snap = cloneRoundsSnap();
              const moved = R.returnToPool(ctx.rs, keys);
              ctx.checked.clear();
              scheduleSave();
              render();
              if (moved > 0) notifyWithUndo(`已将 ${moved} 条网页放回未分类池`, snap);
              return;
            }
            if (ctx.draggingNodeId) {
              const dragId = ctx.draggingNodeId;
              ctx.draggingNodeId = null;
              const dragNode = R.getNode(ctx.rs, dragId);
              if (!dragNode || !dragNode.parentId) return;
              const snap = cloneRoundsSnap();
              if (!R.moveNode(ctx.rs, dragId, null)) {
                toast("顶层已存在同名目录，无法移出", "error", 4000);
                return;
              }
              scheduleSave();
              render();
              notifyWithUndo(`已将「${dragNode.label}」移至顶层目录`, snap, "success");
            }
          }
        },
        dom(
          "button",
          {
            type: "button",
            className: "rounds-node-main",
            onClick: () => {
              ctx.sel = "__pool__";
              ctx.page = 1;
              ctx.checked.clear();
              render();
            }
          },
          dom("span", { className: "rounds-node-dot", style: { backgroundColor: "#71717A" } }),
          dom("span", { className: "rounds-node-label" }, "未分类池"),
          stats.newCount > 0 ? dom("span", { className: "rounds-new-pill" }, `新 ${stats.newCount}`) : null,
          dom("span", { className: "rounds-node-cnt" }, String(stats.pool))
        )
      );
      rows.push(poolRow);

      let matchedDirCount = 0;
      const walkTree = (parentId, depth) => {
        for (const n of R.getChildren(ctx.rs, parentId)) {
          if (!nodeMatchesOrDescendant(n.id, tq)) continue;
          matchedDirCount += 1;
          const children = R.getChildren(ctx.rs, n.id);
          const hasChildren = children.length > 0;
          const isCollapsed = !tq && ctx.collapsedNodes.has(n.id);
          const hex = R.NODE_COLOR_META[n.color]?.hex || "#007AFF";

          const rowEl = dom(
            "div",
            {
              className: `rounds-node ${ctx.sel === n.id ? "is-active" : ""}`,
              style: { paddingLeft: `${8 + depth * 14}px` },
              draggable: true,
              dataset: { nodeId: n.id, depth: String(depth) },
              onDragstart: (e) => {
                if (e.target.closest(".rounds-node-op-btn, .rounds-node-chevron")) {
                  e.preventDefault();
                  return;
                }
                ctx.draggingNodeId = n.id;
                ctx.draggingTabKeys = null;
                e.dataTransfer?.setData("text/plain", n.id);
              },
              onDragend: () => {
                ctx.draggingNodeId = null;
                clearDropMarks();
              },
              onDragover: (e) => {
                if (ctx.draggingTabKeys?.length) {
                  e.preventDefault();
                  rowEl.classList.add("is-drop-ready");
                  return;
                }
                if (
                  ctx.draggingNodeId &&
                  ctx.draggingNodeId !== n.id &&
                  !R.getDescendantIds(ctx.rs, ctx.draggingNodeId).includes(n.id)
                ) {
                  e.preventDefault();
                  rowEl.classList.add("is-drop-ready");
                }
              },
              onDragleave: () => rowEl.classList.remove("is-drop-ready"),
              onDrop: (e) => {
                e.preventDefault();
                clearDropMarks();
                if (ctx.draggingTabKeys?.length) {
                  const keys = [...ctx.draggingTabKeys];
                  ctx.draggingTabKeys = null;
                  const snap = cloneRoundsSnap();
                  R.assignTabs(ctx.rs, keys, n.id, { source: R.SOURCE_HUMAN });
                  ctx.checked.clear();
                  scheduleSave();
                  render();
                  notifyWithUndo(`已将 ${keys.length} 个网页归入「${n.label}」`, snap, "success");
                  return;
                }
                if (ctx.draggingNodeId && ctx.draggingNodeId !== n.id) {
                  const dragId = ctx.draggingNodeId;
                  ctx.draggingNodeId = null;
                  const dragNode = R.getNode(ctx.rs, dragId);
                  if (!dragNode) return;
                  const snap = cloneRoundsSnap();
                  if (!R.moveNode(ctx.rs, dragId, n.id)) {
                    toast("无法移动：目标位置已有同名目录或属于其子目录", "error", 4500);
                    return;
                  }
                  ctx.collapsedNodes.delete(n.id);
                  scheduleSave();
                  render();
                  notifyWithUndo(`已将「${dragNode.label}」移入「${n.label}」`, snap, "success");
                }
              }
            },
            hasChildren
              ? dom("button", {
                  type: "button",
                  className: "rounds-node-chevron",
                  textContent: isCollapsed ? "▸" : "▾",
                  title: isCollapsed ? "展开子目录" : "收起子目录",
                  "aria-label": isCollapsed ? `展开 ${n.label}` : `收起 ${n.label}`,
                  onClick: (e) => {
                    e.stopPropagation();
                    if (ctx.collapsedNodes.has(n.id)) ctx.collapsedNodes.delete(n.id);
                    else ctx.collapsedNodes.add(n.id);
                    renderTree();
                  }
                })
              : dom("span", { className: "rounds-node-chevron-spacer", "aria-hidden": "true" }),
            dom(
              "button",
              {
                type: "button",
                className: "rounds-node-main",
                title: `点击进入「${n.label}」，双击快速编辑`,
                onClick: () => {
                  ctx.sel = n.id;
                  ctx.page = 1;
                  ctx.checked.clear();
                  render();
                },
                onDblclick: (e) => {
                  e.stopPropagation();
                  openEditNode(n);
                }
              },
              dom("span", { className: "rounds-node-dot", style: { backgroundColor: hex } }),
              dom("span", { className: "rounds-node-label" }, n.label),
              n.isFallback ? dom("span", { className: "rounds-tag" }, "兜底") : null,
              warnSet.has(n.id) ? dom("span", { className: "rounds-node-warn", title: "被反复退回，建议收紧标准" }, "⚠") : null,
              dom("span", { className: "rounds-node-cnt" }, String(subtreeTotal(n.id)))
            ),
            dom(
              "span",
              { className: "rounds-node-ops" },
              dom("button", {
                type: "button",
                className: "rounds-node-op-btn",
                textContent: "+",
                title: `在「${n.label}」下新建子目录`,
                "aria-label": `在 ${n.label} 下新建子目录`,
                onClick: (e) => {
                  e.stopPropagation();
                  openNewNode(n.id);
                }
              }),
              dom("button", {
                type: "button",
                className: "rounds-node-op-btn",
                textContent: "✎",
                title: `编辑「${n.label}」`,
                "aria-label": `编辑 ${n.label}`,
                onClick: (e) => {
                  e.stopPropagation();
                  openEditNode(n);
                }
              })
            )
          );
          rows.push(rowEl);
          if (!isCollapsed) walkTree(n.id, depth + 1);
        }
      };
      walkTree(null, 0);

      if (tq && matchedDirCount === 0) {
        rows.push(dom("div", { className: "rounds-tree-empty" }, "没有匹配的目录"));
      }
      treeList.replaceChildren(...rows);
    };

    treeSearchInput.addEventListener("input", (e) => {
      if (e.isComposing) return;
      ctx.treeSearch = treeSearchInput.value;
      renderTree();
    });
    treeSearchInput.addEventListener("compositionend", () => {
      ctx.treeSearch = treeSearchInput.value;
      renderTree();
    });

    renderTree();

    const sidebar = dom(
      "aside",
      { className: "rounds-sidebar" },
      dom(
        "div",
        { className: "rounds-side-head" },
        dom("span", {}, `目录树 (${ctx.rs.nodes.length})`),
        dom("button", {
          type: "button",
          className: "btn btn-primary-mono btn-sm",
          textContent: "＋ 新建目录",
          onClick: () => openNewNode(ctx.sel !== "__pool__" ? ctx.sel : "")
        })
      ),
      dom("div", { className: "rounds-side-search-wrap" }, treeSearchInput),
      treeList
    );

    // 3. 右侧收紧提示条
    const needTighten = R.getNodesNeedingTightening(ctx.rs);
    const banner = needTighten.length
      ? dom(
          "div",
          { className: "rounds-banner" },
          ...needTighten.slice(0, 3).flatMap((x) => [
            dom("span", {}, `⚠ 「${x.node.label}」已被退回 ${x.count} 次，判断标准可能过宽`),
            dom("button", {
              type: "button",
              className: "btn btn-subtle btn-sm",
              textContent: "AI 建议收紧",
              onClick: () => tightenCriteria(x.node.id)
            })
          ])
        )
      : null;

    // 4. 右侧头部与操作按钮
    const node = selNode();
    const head = dom("div", { className: "rounds-head" });
    if (!node) {
      head.appendChild(dom("h2", { className: "rounds-title" }, `未分类池（${stats.pool}）`));
      head.appendChild(
        dom(
          "div",
          { className: "rounds-crumb" },
          "尚未归入任何目录的网页都会留在这里。可点下方常用方向一键建目录，或把网页直接拖到左侧任意目录上完成归类。"
        )
      );
      head.appendChild(
        dom(
          "div",
          { className: "rounds-actions" },
          dom("button", { type: "button", className: "btn btn-primary-mono btn-sm", textContent: "AI 聚类提议新目录", onClick: () => openCluster(null) }),
          dom("button", { type: "button", className: "btn btn-subtle btn-sm", textContent: "＋ 手动新建目录", onClick: () => openNewNode("") }),
          dom("button", {
            type: "button",
            className: "btn btn-subtle btn-sm",
            textContent: "＋ 顶层「其他」兜底",
            onClick: () => {
              const fb = R.ensureLevelFallback(ctx.rs, null);
              ctx.sel = fb.id;
              scheduleSave();
              render();
            }
          }),
          stats.newCount > 0
            ? dom("button", {
                type: "button",
                className: "btn btn-subtle btn-sm",
                textContent: "清除「新增」标记",
                onClick: () => {
                  R.clearNewFlags(ctx.rs);
                  scheduleSave();
                  render();
                }
              })
            : null
        )
      );

      const quickPresets = CUSTOM_TAG_PRESETS.filter(
        (p) => !R.hasSiblingWithLabel(ctx.rs, null, p.label)
      );
      if (quickPresets.length) {
        head.appendChild(
          dom(
            "div",
            { className: "rounds-presets-wrap" },
            dom("span", { className: "rounds-hint" }, "快捷建常用目录："),
            ...quickPresets.map((p) => {
              const hex = R.NODE_COLOR_META[p.color]?.hex || "#007AFF";
              return dom(
                "button",
                {
                  type: "button",
                  className: "rounds-preset-chip",
                  title: p.description,
                  onClick: () => {
                    const snap = cloneRoundsSnap();
                    const created = R.addNode(ctx.rs, {
                      label: p.label,
                      color: p.color,
                      include: p.description
                    });
                    ctx.sel = created.id;
                    ctx.page = 1;
                    ctx.checked.clear();
                    scheduleSave();
                    render();
                    notifyWithUndo(`已一键创建目录「${created.label}」`, snap, "success");
                  }
                },
                dom("span", { className: "rounds-node-dot", style: { backgroundColor: hex } }),
                `+ ${p.label}`
              );
            })
          )
        );
      }
    } else {
      const pathText = R.getPath(ctx.rs, node.id)
        .map((n) => n.label)
        .join(" / ");
      const direct = R.getNodeDirectTabs(ctx.rs, tabs, node.id).length;
      const all = R.getNodeAllTabs(ctx.rs, tabs, node.id).length;
      const hasCrit = Boolean(node.include || node.exclude);

      head.appendChild(dom("div", { className: "rounds-crumb" }, `${pathText}（第 ${R.getDepth(ctx.rs, node.id)} 级）`));
      head.appendChild(
        dom(
          "h2",
          { className: "rounds-title" },
          node.label,
          dom("small", { className: "rounds-title-sub" }, `直属 ${direct} · 含子目录 ${all}`)
        )
      );
      head.appendChild(
        dom(
          "div",
          { className: `rounds-criteria ${hasCrit ? "" : "is-empty"}` },
          hasCrit
            ? R.formatCriteria(node)
            : "尚无判断标准：请先点「AI 生成标准」或「编辑目录」填写后再运行聚焦轮"
        )
      );
      head.appendChild(
        dom(
          "div",
          { className: "rounds-actions" },
          dom("button", { type: "button", className: "btn btn-primary-mono btn-sm", textContent: "运行聚焦轮（仅扫未分类池）", onClick: () => runFocus(node, "pool") }),
          node.parentId
            ? dom("button", { type: "button", className: "btn btn-subtle btn-sm", textContent: "从父目录直属网页细分", onClick: () => runFocus(node, "node-direct") })
            : null,
          dom("button", { type: "button", className: "btn btn-subtle btn-sm", textContent: "检查已归类迁移建议", onClick: () => runMigrationCheck(node) }),
          dom("button", { type: "button", className: "btn btn-subtle btn-sm", textContent: "AI 生成标准", onClick: () => genCriteria(node) }),
          dom("button", { type: "button", className: "btn btn-subtle btn-sm", textContent: "编辑目录", onClick: () => openEditNode(node) }),
          dom("button", { type: "button", className: "btn btn-subtle btn-sm", textContent: "＋ 子目录", onClick: () => openNewNode(node.id) }),
          ctx.rs.nodes.length >= 2
            ? dom("button", { type: "button", className: "btn btn-subtle btn-sm", textContent: "合并目录", onClick: () => openMergeNode(node) })
            : null,
          dom("button", { type: "button", className: "btn btn-subtle btn-sm", textContent: "AI 建议子目录", onClick: () => openCluster(node.id) }),
          dom("button", {
            type: "button",
            className: "btn btn-subtle btn-sm",
            textContent: "＋ 本层「其他」兜底",
            onClick: () => {
              const fb = R.ensureLevelFallback(ctx.rs, node.id);
              ctx.sel = fb.id;
              scheduleSave();
              render();
            }
          }),
          dom("button", {
            type: "button",
            className: "btn btn-subtle btn-sm",
            textContent: "整目录放回池子",
            onClick: () =>
              openDialog({
                title: "整目录放回未分类池",
                bodyNodes: [dom("div", {}, `把「${node.label}」及其子目录下的全部网页放回未分类池（清除已有归属并记为该目录负例）。目录本身保留。`)],
                buttons: [
                  { label: "取消" },
                  {
                    label: "放回池子",
                    primary: true,
                    onClick: () => {
                      const snap = cloneRoundsSnap();
                      const n = R.returnNodeToPool(ctx.rs, node.id, getTabs());
                      ctx.checked.clear();
                      scheduleSave();
                      render();
                      notifyWithUndo(`已放回 ${n} 个网页到未分类池`, snap, "success");
                    }
                  }
                ]
              })
          }),
          dom("button", {
            type: "button",
            className: "btn btn-danger-soft btn-sm",
            textContent: "删除目录",
            onClick: () =>
              openDialog({
                title: "删除目录",
                bodyNodes: [dom("div", {}, `删除「${node.label}」及其所有子目录；其下网页全部回到未分类池（不记为负例），操作可撤回。`)],
                buttons: [
                  { label: "取消" },
                  {
                    label: "确认删除",
                    danger: true,
                    onClick: () => {
                      const snap = cloneRoundsSnap();
                      const label = node.label;
                      const n = R.removeNode(ctx.rs, node.id);
                      ctx.sel = "__pool__";
                      ctx.checked.clear();
                      scheduleSave();
                      render();
                      notifyWithUndo(`已删除「${label}」，${n} 个网页回到未分类池`, snap);
                    }
                  }
                ]
              })
          })
        )
      );
    }

    // 5. 搜索栏与列表分页（独立结果容器，避免中文输入法与打字时重建输入框）
    const countLabel = dom("span", { className: "rounds-hint" });
    const resultsArea = dom("div", { className: "rounds-results-area" });
    const searchInput = dom("input", {
      type: "search",
      id: "roundsTabSearch",
      name: "roundsTabSearch",
      className: "rounds-search",
      placeholder: "搜索标题、域名、路径或来源…",
      "aria-label": "搜索当前目录网页",
      value: ctx.searchQuery
    });

    const renderResultsArea = () => {
      const rawList = currentRawTabs();
      const filteredList = currentFilteredTabs();
      const totalPages = Math.max(1, Math.ceil(filteredList.length / PAGE_SIZE));
      if (ctx.page > totalPages) ctx.page = totalPages;
      const startIdx = (ctx.page - 1) * PAGE_SIZE;
      const pageItems = filteredList.slice(startIdx, startIdx + PAGE_SIZE);

      countLabel.textContent = filteredList.length
        ? `显示 ${startIdx + 1}–${startIdx + pageItems.length} / 共 ${filteredList.length} 条${rawList.length !== filteredList.length ? `（总 ${rawList.length}）` : ""}`
        : "0 条匹配";

      const targetMoveSel = dom("select", {
        id: "roundsBatchTarget",
        name: "roundsBatchTarget",
        className: "rounds-select",
        "aria-label": "移动到目标目录"
      });
      targetMoveSel.appendChild(dom("option", { value: "" }, "移动到目标目录…"));
      for (const x of ctx.rs.nodes) {
        const pathText = R.getPath(ctx.rs, x.id)
          .map((p) => p.label)
          .join(" / ");
        targetMoveSel.appendChild(dom("option", { value: x.id }, pathText));
      }

      const batchBar = filteredList.length
        ? dom(
            "div",
            { className: "rounds-batch" },
            dom("button", {
              type: "button",
              className: "btn btn-subtle btn-sm",
              textContent: `全选本页 (${pageItems.length})`,
              onClick: () => {
                pageItems.forEach((t) => ctx.checked.add(R.tabKeyOf(t)));
                renderResultsArea();
              }
            }),
            dom("button", {
              type: "button",
              className: "btn btn-subtle btn-sm",
              textContent: `全选筛选 (${filteredList.length})`,
              onClick: () => {
                filteredList.forEach((t) => ctx.checked.add(R.tabKeyOf(t)));
                renderResultsArea();
              }
            }),
            dom("button", {
              type: "button",
              className: "btn btn-subtle btn-sm",
              textContent: "取消选择",
              onClick: () => {
                ctx.checked.clear();
                renderResultsArea();
              }
            }),
            dom("span", { className: "rounds-hint" }, "已选 ", dom("b", {}, String(ctx.checked.size))),
            targetMoveSel,
            dom("button", {
              type: "button",
              className: "btn btn-subtle btn-sm",
              disabled: ctx.checked.size === 0,
              textContent: "移入指定目录",
              onClick: () => {
                const toId = targetMoveSel.value;
                if (!toId) return toast("请先选择目标目录", "error");
                const snap = cloneRoundsSnap();
                const keys = [...ctx.checked];
                R.assignTabs(ctx.rs, keys, toId, { source: R.SOURCE_HUMAN });
                ctx.checked.clear();
                scheduleSave();
                render();
                notifyWithUndo(`已移入 ${keys.length} 个网页`, snap, "success");
              }
            }),
            node
              ? dom("button", {
                  type: "button",
                  className: "btn btn-subtle btn-sm",
                  disabled: ctx.checked.size === 0,
                  textContent: "标为已确认",
                  onClick: () => {
                    const keys = [...ctx.checked];
                    const n = R.confirmTabs(ctx.rs, keys);
                    ctx.checked.clear();
                    scheduleSave();
                    render();
                    toast(`已确认 ${n} 个网页`, "success");
                  }
                })
              : null,
            node
              ? dom("button", {
                  type: "button",
                  className: "btn btn-subtle btn-sm",
                  disabled: ctx.checked.size === 0,
                  textContent: "允许AI重判",
                  title: "解除人工确认保护，允许后续聚焦轮或细分重新调优",
                  onClick: () => {
                    const keys = [...ctx.checked];
                    const n = R.unlockTabs(ctx.rs, keys);
                    ctx.checked.clear();
                    scheduleSave();
                    render();
                    toast(n ? `已解除 ${n} 个网页的固定状态，后续可随 AI 自动重调` : "所选网页本就支持 AI 重判", "info");
                  }
                })
              : null,
            node
              ? dom("button", {
                  type: "button",
                  className: "btn btn-danger-soft btn-sm",
                  disabled: ctx.checked.size === 0,
                  textContent: "放回池子",
                  onClick: () => {
                    const snap = cloneRoundsSnap();
                    const keys = [...ctx.checked];
                    const n = R.returnToPool(ctx.rs, keys);
                    ctx.checked.clear();
                    scheduleSave();
                    render();
                    notifyWithUndo(`已放回池子 ${n} 个，已记为该目录负例`, snap);
                  }
                })
              : null
          )
        : null;

      const listBox = dom("div", { className: "rounds-list" });
      if (!pageItems.length) {
        const emptyMsg = !tabs.length
          ? "工作台还没有收集网页：请先点上方「1 收集」扫描当前标签页或导入书签。"
          : ctx.sel === "__pool__"
            ? rawList.length
              ? "当前搜索没有匹配的网页"
              : "未分类池已清空"
            : rawList.length
              ? "当前搜索没有匹配的网页"
              : "该目录目前还没有直属网页";
        listBox.appendChild(dom("div", { className: "rounds-empty" }, emptyMsg));
      } else {
        for (const t of pageItems) {
          const k = R.tabKeyOf(t);
          const a = ctx.rs.assignments[k];
          const rejLabels = ctx.rs.rejections[k]?.map((id) => R.getNode(ctx.rs, id)?.label).filter(Boolean) || [];
          const sources = R.getTabSources(t);

          const titleEl = R.isSafeHttpUrl(t.url)
            ? dom(
                "a",
                {
                  href: t.url,
                  target: "_blank",
                  rel: "noopener noreferrer",
                  title: t.title || t.url
                },
                t.title || t.url
              )
            : dom("span", { title: t.url || "" }, t.title || t.url || "未命名网页");

          const tags = [];
          for (const src of sources) {
            tags.push(dom("span", { className: "rounds-tag is-source" }, src));
          }
          if (a) {
            const mapLabel = { human: "人工确认", ai: "AI归类", verified: "验证通过" }[a.source] || "AI归类";
            const confSuffix = a.source === "ai" && a.confidence > 0 ? ` ${Math.round(a.confidence * 100)}%` : "";
            tags.push(dom("span", { className: `rounds-tag is-${a.source}` }, `${mapLabel}${confSuffix}`));
          } else if (ctx.rs.known[k]?.isNew) {
            tags.push(dom("span", { className: "rounds-tag is-new" }, "新增"));
          }
          if (rejLabels.length) {
            tags.push(
              dom(
                "span",
                { className: "rounds-tag is-rej", title: `曾被退回自：${rejLabels.join("、")}` },
                `退回自 ${rejLabels.join("、")}`
              )
            );
          }

          const quickActions = [];
          if (a) {
            if (a.source === R.SOURCE_AI) {
              quickActions.push(
                dom("button", {
                  type: "button",
                  className: "btn btn-subtle btn-sm",
                  textContent: "确认",
                  title: "标为人工确认（仍可随时点「可重判」解除）",
                  onClick: () => {
                    R.confirmTabs(ctx.rs, [k]);
                    scheduleSave();
                    render();
                  }
                })
              );
            } else if (R.isLocked(a)) {
              quickActions.push(
                dom("button", {
                  type: "button",
                  className: "btn btn-subtle btn-sm",
                  textContent: "可重判",
                  title: "解除固定状态，允许 AI 聚焦或细分时自动调整",
                  onClick: () => {
                    R.unlockTabs(ctx.rs, [k]);
                    scheduleSave();
                    render();
                  }
                })
              );
            }
            quickActions.push(
              dom("button", {
                type: "button",
                className: "btn btn-subtle btn-sm",
                textContent: "放回池子",
                onClick: () => {
                  const snap = cloneRoundsSnap();
                  R.returnToPool(ctx.rs, [k]);
                  ctx.checked.delete(k);
                  scheduleSave();
                  render();
                  notifyWithUndo("已放回未分类池并记为该目录负例", snap);
                }
              })
            );
          }

          listBox.appendChild(
            dom(
              "div",
              {
                className: "rounds-row",
                draggable: true,
                title: "可拖到左侧任意目录上快速归类（若已多选则整批移动）",
                onDragstart: (e) => {
                  if (e.target.closest("a, button, input")) {
                    // allow dragging from anywhere on row body, except links/buttons which have their own actions
                    if (e.target.closest("button, input")) {
                      e.preventDefault();
                      return;
                    }
                  }
                  ctx.draggingNodeId = null;
                  ctx.draggingTabKeys = ctx.checked.has(k) && ctx.checked.size > 0 ? [...ctx.checked] : [k];
                  e.dataTransfer?.setData("text/plain", k);
                },
                onDragend: () => {
                  ctx.draggingTabKeys = null;
                  clearDropMarks();
                }
              },
              dom("input", {
                type: "checkbox",
                id: `roundsRowChk_${pageItems.indexOf(t)}`,
                name: `roundsRowChk_${pageItems.indexOf(t)}`,
                "aria-label": `选择 ${t.title || t.url || "网页"}`,
                checked: ctx.checked.has(k),
                onChange: (e) => {
                  if (e.target.checked) ctx.checked.add(k);
                  else ctx.checked.delete(k);
                  renderResultsArea();
                }
              }),
              dom(
                "div",
                { className: "rounds-row-main" },
                titleEl,
                dom("small", { className: "rounds-row-sub" }, `${t.domain || ""}${(t.path || "").slice(0, 60)}`)
              ),
              ...tags,
              ...quickActions
            )
          );
        }
      }

      const pager =
        totalPages > 1
          ? dom(
              "div",
              { className: "rounds-pager" },
              dom("button", {
                type: "button",
                className: "btn btn-subtle btn-sm",
                disabled: ctx.page <= 1,
                textContent: "上一页",
                onClick: () => {
                  ctx.page = Math.max(1, ctx.page - 1);
                  renderResultsArea();
                }
              }),
              dom("span", { className: "rounds-hint" }, `第 ${ctx.page} / ${totalPages} 页`),
              dom("button", {
                type: "button",
                className: "btn btn-subtle btn-sm",
                disabled: ctx.page >= totalPages,
                textContent: "下一页",
                onClick: () => {
                  ctx.page = Math.min(totalPages, ctx.page + 1);
                  renderResultsArea();
                }
              })
            )
          : null;

      resultsArea.replaceChildren(...[batchBar, listBox, pager].filter(Boolean));
    };

    searchInput.addEventListener("input", (e) => {
      if (e.isComposing) return;
      ctx.searchQuery = searchInput.value;
      ctx.page = 1;
      renderResultsArea();
    });
    searchInput.addEventListener("compositionend", () => {
      ctx.searchQuery = searchInput.value;
      ctx.page = 1;
      renderResultsArea();
    });

    const filterRow = dom("div", { className: "rounds-filter-row" }, searchInput, countLabel);
    renderResultsArea();

    const content = dom("section", { className: "rounds-content" }, banner, head, filterRow, resultsArea);
    const body = dom("div", { className: "rounds-body" }, sidebar, content);
    rootEl.replaceChildren(topbar, body);
  }

  return {
    activate,
    syncFromApp,
    flushSave,
    render
  };
}
