// webss 书签与标签化管理 · 惰性挂载交互控制器（纯 DOM 构建，零 innerHTML，关闭即释放）

import {
  BATCH_SIZE_OPTIONS,
  BOOKMARKS_STORAGE_KEY,
  HARD_MAX_BATCH_OPEN,
  PRESET_TAG_COLOR_OPTIONS,
  TRASH_RETENTION_MS,
  addAutoRule,
  addBookmark,
  addTagToBookmarks,
  applyAutoRulesToBookmarks,
  autoTagUntaggedBookmarks,
  computeBookmarkCounts,
  computeTagPillColors,
  convertExistingFoldersToTags,
  countPendingWebssTabs,
  createDemoBookmarksData,
  createEmptyBookmarksState,
  createTag,
  createTagGroup,
  deleteAutoRule,
  deleteTag,
  deleteTagGroup,
  emptyTrash,
  exportBookmarksJson,
  exportBookmarksMarkdown,
  exportBookmarksNetscapeHtml,
  findDuplicateBookmarkByUrl,
  flattenChromeBookmarkTree,
  getFolderList,
  getTagById,
  importBookmarksJson,
  importClassifiedTabsIntoState,
  importNetscapeHtmlIntoState,
  isSafeHttpUrl,
  mergeAllDuplicates,
  mergeTags,
  moveBookmarksToTrash,
  moveTagGroup,
  normalizeBookmarksState,
  permanentlyDeleteBookmarks,
  queryBookmarks,
  removeTagFromBookmarks,
  renameTagGroup,
  restoreBookmarksFromTrash,
  sanitizeHexColor,
  syncChromeBookmarksIntoState,
  togglePinBookmark,
  toggleTagOnBookmark,
  updateBookmark,
  updateTag,
  writeBookmarksToChrome
} from "./bookmarks-store.js";
import {
  DEFAULT_OPEN_DELAY_MS,
  classifyOpenTier,
  computeBatchSlice,
  fetchCurrentActiveWebTab,
  openBookmarkGroupSafely,
  openSingleBookmark
} from "./bookmarks-safe-opener.js";
import { downloadTextFile } from "./organizer.js";

const SVG_NS = "http://www.w3.org/2000/svg";

function elNode(tag, opts = {}, ...children) {
  const node = document.createElement(tag);
  if (opts && typeof opts === "object") {
    for (const [k, v] of Object.entries(opts)) {
      if (v == null || v === false) continue;
      if (k === "className") {
        node.className = v;
      } else if (k === "text") {
        node.textContent = String(v);
      } else if (k === "style" && typeof v === "object") {
        Object.assign(node.style, v);
      } else if (k === "dataset" && typeof v === "object") {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv != null) node.dataset[dk] = String(dv);
        }
      } else if (k === "checked" || k === "disabled" || k === "selected") {
        node[k] = Boolean(v);
      } else if (k === "value") {
        node.value = String(v);
      } else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else {
        node.setAttribute(k, v === true ? "" : String(v));
      }
    }
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    if (typeof child === "string" || typeof child === "number") {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function createSearchSvg() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.9");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("aria-hidden", "true");

  const c = document.createElementNS(SVG_NS, "circle");
  c.setAttribute("cx", "11");
  c.setAttribute("cy", "11");
  c.setAttribute("r", "7");

  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("d", "M20 20l-3.6-3.6");

  svg.append(c, p);
  return svg;
}

function appendHighlightedText(parent, text, query) {
  const raw = String(text || "");
  const term = String(query || "").trim();
  if (!term) {
    parent.textContent = raw;
    return;
  }
  const lower = raw.toLowerCase();
  const termLower = term.toLowerCase();
  let cursor = 0;
  let hits = 0;
  while (cursor < raw.length && hits < 8) {
    const idx = lower.indexOf(termLower, cursor);
    if (idx < 0) break;
    if (idx > cursor) {
      parent.appendChild(document.createTextNode(raw.slice(cursor, idx)));
    }
    const mark = document.createElement("mark");
    mark.textContent = raw.slice(idx, idx + term.length);
    parent.appendChild(mark);
    cursor = idx + term.length;
    hits += 1;
  }
  if (cursor < raw.length) {
    parent.appendChild(document.createTextNode(raw.slice(cursor)));
  }
}

function isImeSafeEnter(e) {
  return e.key === "Enter" && !e.isComposing && e.keyCode !== 229;
}

function isDarkThemeActive() {
  return document.documentElement?.getAttribute("data-theme") === "dark";
}

function createTagPillButton(
  tag,
  { selected = false, partial = false, count = null, dataset = {}, title = "" } = {}
) {
  const colors = computeTagPillColors(tag.color, {
    selected,
    isDark: isDarkThemeActive()
  });
  const countNode =
    count !== null && count !== "" && Number(count) !== 0
      ? elNode("span", {
          className: "bm-pill-count",
          text: partial ? `(${count})` : String(count)
        })
      : null;
  return elNode(
    "button",
    {
      type: "button",
      className: `bm-tag-pill ${partial ? "is-partial" : ""}`,
      style: colors,
      dataset,
      title: title || tag.desc || tag.name
    },
    elNode("span", { text: tag.name }),
    countNode
  );
}

export function createBookmarksWorkspace({
  container,
  showToast,
  showConfirmDialog,
  getWebssTabsSnapshot,
  storage
}) {
  let mounted = false;
  let domBuilt = false;
  let loadedFromStorage = false;
  let pendingChromeSync = false;
  let lastScan = "";
  let scannedFolders = [];
  let syncing = false;
  let store = createEmptyBookmarksState();
  let saveTimer = null;

  const ui = {
    view: "all", // "all" | "pinned" | "untagged" | "duplicates" | "trash" | "folder"
    folderPath: "",
    selectedTags: [],
    matchMode: "and",
    search: "",
    sort: "recent", // "recent" | "domain" | "title"
    viewMode: "card", // "card" | "list"
    sidebarCollapsed: false,
    mobileSidebarOpen: false,
    foldersExpanded: false,
    bridgePromptDismissed: false,
    picked: new Set(),
    lastPickedId: null,
    inlineTagId: null,
    draggingId: null,
    filtered: []
  };

  let refs = null;
  let resizeObserver = null;
  let themeObserver = null;
  let searchDebounceTimer = null;
  let scrollRaf = 0;
  let activeOpenAbortController = null;
  let activeModalOnCancel = null;
  let lastModalTriggerEl = null;

  function notify(message, type = "info", undoSnapshot = null, undoLabel = "撤回") {
    if (typeof showToast !== "function") return;
    if (undoSnapshot) {
      showToast(message, type, 5000, {
        label: undoLabel,
        onUndo: () => {
          store = normalizeBookmarksState(undoSnapshot);
          ui.picked.clear();
          ui.selectedTags = ui.selectedTags.filter((tid) => Boolean(getTagById(store, tid)));
          scheduleSave();
          renderAll();
          showToast("已撤回上一步操作", "info", 2200);
        }
      });
    } else {
      showToast(message, type, 3200);
    }
  }

  function cloneSnapshot() {
    return structuredClone(store);
  }

  async function flushSave() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (!loadedFromStorage || !storage?.set) return;
    return storage.set({ [BOOKMARKS_STORAGE_KEY]: store });
  }

  function scheduleSave() {
    if (!loadedFromStorage || !storage?.set) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flushSave().then(ok => {
        if (ok === false) notify("书签保存失败，请导出 JSON 备份并检查存储空间", "error");
      });
    }, 220);
  }

  function buildShellDom() {
    if (domBuilt || !container) return;

    const toggleSidebarBtn = elNode("button", {
      type: "button",
      className: "bm-btn is-active",
      text: "标签面板",
      onclick: () => {
        if (window.innerWidth <= 740) {
          ui.mobileSidebarOpen = !ui.mobileSidebarOpen;
          refs.sidebar.classList.toggle("is-mobile-open", ui.mobileSidebarOpen);
          refs.sideBackdrop.classList.toggle("is-show", ui.mobileSidebarOpen);
        } else {
          ui.sidebarCollapsed = !ui.sidebarCollapsed;
          refs.sidebar.classList.toggle("is-collapsed", ui.sidebarCollapsed);
          refs.toggleSidebarBtn.classList.toggle("is-active", !ui.sidebarCollapsed);
          renderSidebarAndPinned();
        }
      }
    });

    const searchInput = elNode("input", {
      type: "text",
      id: "bmSearchInput",
      name: "bmSearch",
      className: "bm-search-input",
      placeholder: "搜索标题、网址、备注或标签",
      "aria-label": "搜索书签标题、网址、备注或标签",
      autocomplete: "off",
      oninput: () => {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(() => {
          ui.search = searchInput.value;
          applyFilter(true);
        }, 45);
      }
    });

    const searchClearBtn = elNode("button", {
      type: "button",
      className: "bm-search-clear",
      "aria-label": "清空搜索",
      text: "✕",
      onclick: () => {
        searchInput.value = "";
        ui.search = "";
        applyFilter(true);
        searchInput.focus();
      }
    });

    const searchLabel = elNode(
      "div",
      { className: "bm-search-box", role: "search" },
      createSearchSvg(),
      searchInput,
      searchClearBtn
    );

    const addBtn = elNode("button", {
      type: "button",
      className: "bm-btn is-primary",
      text: "+ 添加书签",
      onclick: () => openBookmarkModal(null)
    });

    const importExportBtn = elNode("button", {
      type: "button",
      className: "bm-btn",
      text: "导入 / 导出",
      onclick: () => openImportExportModal()
    });

    const groupOpenBtn = elNode("button", {
      type: "button",
      className: "bm-btn",
      text: "安全打开整组",
      onclick: () => {
        const title = resolveCurrentScopeTitle();
        const scopeKey = resolveCurrentScopeKey();
        const accent = resolveCurrentScopeColor();
        openSafetyVault(ui.filtered, title, scopeKey, accent);
      }
    });

    const viewCardBtn = elNode("button", {
      type: "button",
      className: "bm-seg-btn is-active",
      "aria-pressed": "true",
      text: "卡片",
      onclick: () => {
        ui.viewMode = "card";
        viewCardBtn.classList.add("is-active");
        viewListBtn.classList.remove("is-active");
        viewCardBtn.setAttribute("aria-pressed", "true");
        viewListBtn.setAttribute("aria-pressed", "false");
        refs.scrollArea.scrollTop = 0;
        renderItems();
      }
    });

    const viewListBtn = elNode("button", {
      type: "button",
      className: "bm-seg-btn",
      "aria-pressed": "false",
      text: "列表",
      onclick: () => {
        ui.viewMode = "list";
        viewListBtn.classList.add("is-active");
        viewCardBtn.classList.remove("is-active");
        viewListBtn.setAttribute("aria-pressed", "true");
        viewCardBtn.setAttribute("aria-pressed", "false");
        refs.scrollArea.scrollTop = 0;
        renderItems();
      }
    });

    const viewSwitch = elNode(
      "div",
      { className: "bm-seg-group", role: "group", "aria-label": "展示样式" },
      viewCardBtn,
      viewListBtn
    );

    const subbar = elNode(
      "div",
      { className: "bm-subbar" },
      elNode("div", { className: "bm-subbar-left" }, toggleSidebarBtn, searchLabel),
      elNode(
        "div",
        { className: "bm-subbar-right" },
        addBtn,
        elNode("button", {
          className: "bm-btn", type: "button", text: "扫描书签",
          title: "重新读取当前浏览器配置中的全部书签和子文件夹",
          onclick: () => performChromeSync({ folderNamesToTags: false })
        }),
        importExportBtn,
        groupOpenBtn,
        viewSwitch
      )
    );

    const pinnedStrip = elNode("div", { className: "bm-pinned-strip" });
    const sideBackdrop = elNode("div", {
      className: "bm-side-backdrop",
      onclick: () => {
        ui.mobileSidebarOpen = false;
        refs.sidebar.classList.remove("is-mobile-open");
        refs.sideBackdrop.classList.remove("is-show");
      }
    });
    const sideScroll = elNode("div", { className: "bm-side-scroll" });
    const newTagSideBtn = elNode("button", {
      type: "button",
      className: "bm-btn is-primary bm-btn-flex",
      text: "+ 新建标签",
      onclick: () => openTagEditorModal(null)
    });
    const manageSideBtn = elNode("button", {
      type: "button",
      className: "bm-btn bm-btn-flex",
      text: "管理与规则",
      onclick: () => openTagManagerModal("tags")
    });
    const sidebar = elNode(
      "aside",
      { className: "bm-sidebar" },
      sideScroll,
      elNode("div", { className: "bm-side-footer" }, newTagSideBtn, manageSideBtn)
    );

    const scopeLeft = elNode("div", { className: "bm-scope-left" });
    const selectTop20Btn = elNode("button", {
      type: "button",
      className: "bm-btn",
      text: "勾选前 20 条",
      onclick: () => {
        const slice = ui.filtered.slice(0, HARD_MAX_BATCH_OPEN);
        const allPicked = slice.length > 0 && slice.every((b) => ui.picked.has(b.id));
        if (allPicked) {
          slice.forEach((b) => ui.picked.delete(b.id));
        } else {
          slice.forEach((b) => ui.picked.add(b.id));
        }
        syncDock();
        renderItems();
      }
    });

    const sortLabelSpan = elNode("span", { text: "最近收藏" });
    const sortBtn = elNode(
      "button",
      {
        type: "button",
        className: "bm-btn",
        onclick: () => {
          const order = ["recent", "domain", "title"];
          ui.sort = order[(order.indexOf(ui.sort) + 1) % order.length];
          sortLabelSpan.textContent = {
            recent: "最近收藏",
            domain: "按网站",
            title: "按标题"
          }[ui.sort];
          applyFilter(true);
        }
      },
      "排序：",
      sortLabelSpan
    );

    const scopeBar = elNode(
      "div",
      { className: "bm-scope-bar" },
      scopeLeft,
      elNode("div", { className: "bm-scope-right" }, selectTop20Btn, sortBtn)
    );

    const dragCue = elNode("div", {
      className: "bm-drag-cue",
      text: "拖到左侧任意彩色标签上松手即可贴标"
    });
    const contextText = elNode("span");
    const contextActions = elNode("div", { className: "bm-context-actions" });
    const contextStrip = elNode(
      "div",
      { className: "bm-context-strip" },
      contextText,
      contextActions
    );

    const layer = elNode("div");
    const spacer = elNode("div", { className: "bm-spacer" }, layer);
    const scrollArea = elNode("div", { className: "bm-scroll-area" }, spacer);
    scrollArea.addEventListener(
      "scroll",
      () => {
        if (scrollRaf || !mounted) return;
        scrollRaf = requestAnimationFrame(() => {
          scrollRaf = 0;
          renderItems();
        });
      },
      { passive: true }
    );

    const mainCol = elNode(
      "div",
      { className: "bm-main" },
      scopeBar,
      dragCue,
      contextStrip,
      scrollArea
    );

    const workspace = elNode("div", { className: "bm-workspace" }, sideBackdrop, sidebar, mainCol);

    const dockLabel = elNode("span", { className: "bm-dock-label", text: "已挑出 0 条书签" });
    const dockOpenBtn = elNode("button", {
      type: "button",
      className: "bm-btn is-primary",
      text: "安全打开所选",
      onclick: () => {
        const pickedList = store.bookmarks.filter((b) => ui.picked.has(b.id) && !b.deletedAt);
        openSafetyVault(pickedList, "所选书签", "picked", "#007AFF");
      }
    });
    const stagingDock = elNode(
      "div",
      { className: "bm-staging-dock", "aria-hidden": "true" },
      dockLabel,
      elNode("button", {
        type: "button",
        className: "bm-btn",
        text: "批量贴标签",
        onclick: () => openBatchTagModal()
      }),
      elNode("button", {
        type: "button",
        className: "bm-btn is-danger",
        text: "移入回收站",
        onclick: () => performMoveToTrash([...ui.picked])
      }),
      dockOpenBtn,
      elNode("button", {
        type: "button",
        className: "bm-btn bm-btn-borderless",
        text: "取消",
        onclick: () => {
          ui.picked.clear();
          syncDock();
          renderItems();
        }
      })
    );
    stagingDock.inert = true;

    const modalTitle = elNode("h2", { id: "bmModalTitle", className: "bm-modal-title" });
    const modalSub = elNode("p", { id: "bmModalSub", className: "bm-modal-sub" });
    const modalBody = elNode("div", { className: "bm-modal-body" });
    const modalFoot = elNode("div", { className: "bm-modal-foot" });
    const modalCloseBtn = elNode("button", {
      type: "button",
      className: "bm-btn bm-btn-borderless",
      "aria-label": "关闭弹窗",
      text: "✕",
      onclick: () => closeModal()
    });
    const modalBox = elNode(
      "div",
      { className: "bm-modal" },
      elNode("div", { className: "bm-modal-head" }, elNode("div", {}, modalTitle, modalSub), modalCloseBtn),
      modalBody,
      modalFoot
    );
    const mask = elNode(
      "div",
      {
        className: "bm-mask",
        role: "dialog",
        "aria-modal": "true",
        "aria-labelledby": "bmModalTitle",
        "aria-describedby": "bmModalSub",
        "aria-hidden": "true",
        onclick: (e) => {
          if (e.target === mask) closeModal();
        }
      },
      modalBox
    );
    mask.inert = true;

    container.replaceChildren(subbar, pinnedStrip, workspace, stagingDock, mask);

    refs = {
      toggleSidebarBtn,
      searchInput,
      searchClearBtn,
      groupOpenBtn,
      viewCardBtn,
      viewListBtn,
      pinnedStrip,
      sideBackdrop,
      sidebar,
      sideScroll,
      scopeLeft,
      selectTop20Btn,
      sortBtn,
      dragCue,
      contextStrip,
      contextText,
      contextActions,
      scrollArea,
      spacer,
      layer,
      stagingDock,
      dockLabel,
      dockOpenBtn,
      mask,
      modalTitle,
      modalSub,
      modalBody,
      modalFoot
    };

    bindInteractionEvents();
    domBuilt = true;
  }

  function bindInteractionEvents() {
    const handleSidebarClick = (e) => {
      const tg = e.target.closest("[data-toggle-group]");
      if (tg) {
        const g = store.tagGroups.find((x) => x.id === tg.dataset.toggleGroup);
        if (g) {
          g.collapsed = !g.collapsed;
          scheduleSave();
          renderSidebarAndPinned();
        }
        return;
      }

      const addInGrp = e.target.closest("[data-new-in-group]");
      if (addInGrp) {
        openTagEditorModal(null, addInGrp.dataset.newInGroup);
        return;
      }

      if (e.target.closest("[data-toggle-folders]")) {
        ui.foldersExpanded = !ui.foldersExpanded;
        renderSidebarAndPinned();
        return;
      }

      const folderBtn = e.target.closest("[data-folder]");
      if (folderBtn) {
        ui.view = "folder";
        ui.folderPath = folderBtn.dataset.folder;
        ui.selectedTags = [];
        closeMobileSidebarIfOpen();
        renderSidebarAndPinned();
        applyFilter(true);
        return;
      }

      const sysBtn = e.target.closest("[data-sys]");
      if (sysBtn) {
        ui.view = sysBtn.dataset.sys;
        ui.folderPath = "";
        ui.selectedTags = [];
        closeMobileSidebarIfOpen();
        renderSidebarAndPinned();
        applyFilter(true);
        return;
      }

      const tagBtn = e.target.closest("[data-select-tag]");
      if (tagBtn) {
        toggleTagFilter(tagBtn.dataset.selectTag);
      }
    };

    refs.sideScroll.addEventListener("click", handleSidebarClick);
    refs.pinnedStrip.addEventListener("click", handleSidebarClick);

    const bindDropZone = (targetEl) => {
      targetEl.addEventListener("dragover", (e) => {
        const pill = e.target.closest("[data-drop-tag]");
        if (pill && ui.draggingId) {
          e.preventDefault();
          pill.classList.add("is-drop-ready");
        }
      });
      targetEl.addEventListener("dragleave", (e) => {
        const pill = e.target.closest("[data-drop-tag]");
        if (pill) pill.classList.remove("is-drop-ready");
      });
      targetEl.addEventListener("drop", (e) => {
        const pill = e.target.closest("[data-drop-tag]");
        if (!pill || !ui.draggingId) return;
        e.preventDefault();
        pill.classList.remove("is-drop-ready");
        const tid = pill.dataset.dropTag;
        const tag = getTagById(store, tid);
        if (!tag) return;

        const targetIds = ui.picked.has(ui.draggingId) ? [...ui.picked] : [ui.draggingId];
        const snap = cloneSnapshot();
        addTagToBookmarks(store, targetIds, tid);
        scheduleSave();
        renderSidebarAndPinned();
        applyFilter(false);
        notify(
          targetIds.length > 1 ? `已将所选书签贴入「${tag.name}」` : `已贴上标签「${tag.name}」`,
          "success",
          snap
        );
      });
    };

    bindDropZone(refs.sideScroll);
    bindDropZone(refs.pinnedStrip);

    refs.scopeLeft.addEventListener("click", (e) => {
      const rm = e.target.closest("[data-remove-tag]");
      if (rm) {
        toggleTagFilter(rm.dataset.removeTag);
        return;
      }
      if (e.target.closest("[data-toggle-logic]")) {
        ui.matchMode = ui.matchMode === "and" ? "or" : "and";
        applyFilter(true);
        return;
      }
      if (e.target.closest("[data-clear-scope]")) {
        ui.view = "all";
        ui.folderPath = "";
        ui.selectedTags = [];
        renderSidebarAndPinned();
        applyFilter(true);
      }
    });

    refs.layer.addEventListener("dragstart", (e) => {
      const card = e.target.closest("[data-bid]");
      if (!card || ui.view === "trash") return;
      ui.draggingId = card.dataset.bid;
      card.classList.add("is-dragging");
      if (refs.pinnedStrip.classList.contains("is-show")) {
        refs.dragCue.textContent = "拖到顶部「常用标签」上松手即可贴标";
      } else if (ui.sidebarCollapsed || window.innerWidth <= 740) {
        refs.dragCue.textContent =
          "可先点左上角「标签面板」展开侧栏，或直接点卡片「+ 标签」快速贴标";
      } else {
        refs.dragCue.textContent = "拖到左侧任意彩色标签上松手即可贴标";
      }
      refs.dragCue.classList.add("is-show");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "link";
        e.dataTransfer.setData("text/plain", ui.draggingId);
      }
    });

    refs.layer.addEventListener("dragend", (e) => {
      const card = e.target.closest("[data-bid]");
      if (card) card.classList.remove("is-dragging");
      ui.draggingId = null;
      refs.dragCue.classList.remove("is-show");
      container.querySelectorAll(".is-drop-ready").forEach((n) => n.classList.remove("is-drop-ready"));
    });

    refs.layer.addEventListener("click", async (e) => {
      if (e.target.closest("[data-close-inline]")) {
        ui.inlineTagId = null;
        applyFilter(false);
        return;
      }

      const inlineNewTagBtn = e.target.closest("[data-inline-new-tag]");
      if (inlineNewTagBtn) {
        const bmId = inlineNewTagBtn.dataset.inlineNewTag;
        openTagEditorModal(null, null, (createdTag) => {
          const b = store.bookmarks.find((x) => x.id === bmId);
          if (b && createdTag && !b.tags.includes(createdTag.id)) {
            b.tags.push(createdTag.id);
            scheduleSave();
          }
          renderSidebarAndPinned();
          applyFilter(false);
        });
        return;
      }

      const snapPill = e.target.closest("[data-snap-b]");
      if (snapPill) {
        toggleTagOnBookmark(store, snapPill.dataset.snapB, snapPill.dataset.snapT);
        scheduleSave();
        renderSidebarAndPinned();
        renderItems();
        return;
      }

      const quickTag = e.target.closest("[data-quick-tag]");
      if (quickTag) {
        const tid = quickTag.dataset.quickTag;
        if (ui.view === "all" && ui.selectedTags.length === 1 && ui.selectedTags[0] === tid) {
          ui.selectedTags = [];
        } else {
          ui.view = "all";
          ui.folderPath = "";
          ui.selectedTags = [tid];
        }
        renderSidebarAndPinned();
        applyFilter(true);
        return;
      }

      const openInline = e.target.closest("[data-open-inline]");
      if (openInline) {
        const id = openInline.dataset.openInline;
        ui.inlineTagId = ui.inlineTagId === id ? null : id;
        renderItems();
        return;
      }

      const pinBtn = e.target.closest("[data-pin-bm]");
      if (pinBtn) {
        const bm = togglePinBookmark(store, pinBtn.dataset.pinBm);
        if (bm) {
          refreshAfterMutation({ resetScroll: false });
          notify(bm.pinned ? "已设为常用置顶书签" : "已取消置顶", "success");
        }
        return;
      }

      const pickBtn = e.target.closest("[data-pick]");
      if (pickBtn) {
        const id = pickBtn.dataset.pick;
        if (e.shiftKey && ui.lastPickedId) {
          const idxA = ui.filtered.findIndex((x) => x.id === ui.lastPickedId);
          const idxB = ui.filtered.findIndex((x) => x.id === id);
          if (idxA >= 0 && idxB >= 0) {
            const [lo, hi] = [Math.min(idxA, idxB), Math.max(idxA, idxB)];
            for (let k = lo; k <= hi; k += 1) ui.picked.add(ui.filtered[k].id);
          }
        } else if (ui.picked.has(id)) {
          ui.picked.delete(id);
        } else {
          ui.picked.add(id);
        }
        ui.lastPickedId = id;
        syncDock();
        renderItems();
        return;
      }

      const editBtn = e.target.closest("[data-edit]");
      if (editBtn) {
        const bm = store.bookmarks.find((x) => x.id === editBtn.dataset.edit);
        if (bm) openBookmarkModal(bm);
        return;
      }

      const untagBtn = e.target.closest("[data-untag]");
      if (untagBtn && ui.selectedTags.length === 1) {
        const tid = ui.selectedTags[0];
        const tag = getTagById(store, tid);
        const snap = cloneSnapshot();
        removeTagFromBookmarks(store, [untagBtn.dataset.untag], tid);
        refreshAfterMutation({ resetScroll: false });
        notify(`已从「${tag?.name || "标签"}」移出，书签本身完好保留`, "info", snap);
        return;
      }

      const delBtn = e.target.closest("[data-del]");
      if (delBtn) {
        performMoveToTrash([delBtn.dataset.del]);
        return;
      }

      const restoreBtn = e.target.closest("[data-restore]");
      if (restoreBtn) {
        const snap = cloneSnapshot();
        restoreBookmarksFromTrash(store, [restoreBtn.dataset.restore]);
        refreshAfterMutation({ resetScroll: false });
        notify("已还原回书签库", "success", snap);
        return;
      }

      const purgeBtn = e.target.closest("[data-purge]");
      if (purgeBtn) {
        if (!await showConfirmDialog({ title: "彻底删除这条记录？", message: "仅从工作台回收站删除，浏览器书签不受影响。", confirmLabel: "彻底删除", danger: true })) return;
        const snap = cloneSnapshot();
        permanentlyDeleteBookmarks(store, [purgeBtn.dataset.purge]);
        refreshAfterMutation({ resetScroll: false });
        notify("已彻底删除", "info", snap);
        return;
      }

      const openLink = e.target.closest("[data-open-bm]");
      if (openLink) {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        await openBookmarkById(openLink.dataset.openBm);
        return;
      }

      if (e.target.closest("[data-stop]")) return;

      const card = e.target.closest("[data-bid]");
      if (card) {
        await openBookmarkById(card.dataset.bid);
      }
    });
  }

  function refreshAfterMutation({ resetScroll = false } = {}) {
    scheduleSave();
    renderSidebarAndPinned();
    syncDock();
    applyFilter(resetScroll);
  }

  async function openBookmarkById(bid) {
    const bm = store.bookmarks.find((x) => x.id === bid);
    if (!bm || bm.deletedAt) return;
    try {
      const res = await openSingleBookmark(bm.url);
      notify(
        res?.mode === "chrome_tab" ? `已在后台单开：${bm.domain}` : `已在新标签页打开：${bm.domain}`,
        "success"
      );
    } catch (err) {
      notify(err.message || "打开失败", "error");
    }
  }

  function closeMobileSidebarIfOpen() {
    if (ui.mobileSidebarOpen) {
      ui.mobileSidebarOpen = false;
      refs.sidebar.classList.remove("is-mobile-open");
      refs.sideBackdrop.classList.remove("is-show");
    }
  }

  function toggleTagFilter(tid) {
    ui.view = "all";
    ui.folderPath = "";
    const idx = ui.selectedTags.indexOf(tid);
    if (idx >= 0) ui.selectedTags.splice(idx, 1);
    else ui.selectedTags.push(tid);
    renderSidebarAndPinned();
    applyFilter(true);
  }

  function resolveCurrentScopeTitle() {
    const names = {
      pinned: "常用置顶",
      untagged: "未贴标签",
      duplicates: "重复对比",
      trash: "回收站"
    };
    if (ui.view === "folder" && ui.folderPath) return ui.folderPath;
    if (ui.view !== "all") return names[ui.view] || "全部书签";
    if (ui.selectedTags.length > 0) {
      return ui.selectedTags
        .map((id) => getTagById(store, id)?.name)
        .filter(Boolean)
        .join(" + ");
    }
    return "全部书签";
  }

  function resolveCurrentScopeKey() {
    if (ui.view === "folder" && ui.folderPath) return `folder:${ui.folderPath}`;
    if (ui.view !== "all") return `view:${ui.view}`;
    if (ui.selectedTags.length > 0) return `tags:${ui.selectedTags.join("+")}`;
    return "all";
  }

  function resolveCurrentScopeColor() {
    if (ui.selectedTags.length > 0) {
      return getTagById(store, ui.selectedTags[0])?.color || "#007AFF";
    }
    return "#007AFF";
  }

  function renderSidebarAndPinned() {
    if (!refs || !mounted) return;
    const counts = computeBookmarkCounts(store);
    const pinnedTags = store.tags.filter((t) => t.pinned);
    const showStrip = (ui.sidebarCollapsed || window.innerWidth <= 740) && pinnedTags.length > 0;
    refs.pinnedStrip.classList.toggle("is-show", showStrip);

    if (showStrip) {
      const stripNodes = [elNode("span", { className: "bm-strip-label", text: "常用标签" })];
      for (const t of pinnedTags) {
        stripNodes.push(
          createTagPillButton(t, {
            selected: ui.selectedTags.includes(t.id),
            count: counts.byTag.get(t.id) || 0,
            dataset: { selectTag: t.id, dropTag: t.id }
          })
        );
      }
      refs.pinnedStrip.replaceChildren(...stripNodes);
    } else {
      refs.pinnedStrip.replaceChildren();
    }

    const createNavRow = (
      label,
      count,
      { active = false, alwaysCount = false, dataset = {}, title = "" } = {}
    ) =>
      elNode(
        "button",
        {
          type: "button",
          className: `bm-nav-row ${active ? "is-active" : ""}`,
          dataset,
          title: title || label
        },
        elNode("span", { className: "bm-nav-label bm-truncate", text: label }),
        alwaysCount || count > 0
          ? elNode("span", { className: "bm-nav-count", text: String(count) })
          : null
      );

    const isAllActive = ui.view === "all" && ui.selectedTags.length === 0;
    const sysGroup = elNode(
      "div",
      { className: "bm-side-group" },
      createNavRow("全部书签", counts.all, {
        active: isAllActive,
        alwaysCount: true,
        dataset: { sys: "all" }
      }),
      createNavRow("常用置顶", counts.pinned, {
        active: ui.view === "pinned",
        dataset: { sys: "pinned" }
      }),
      createNavRow("未贴标签", counts.untagged, {
        active: ui.view === "untagged",
        dataset: { sys: "untagged" }
      }),
      createNavRow("重复对比", counts.duplicates, {
        active: ui.view === "duplicates",
        dataset: { sys: "duplicates" }
      }),
      createNavRow("回收站", counts.trash, {
        active: ui.view === "trash",
        dataset: { sys: "trash" }
      })
    );

    const pinnedWrap =
      pinnedTags.length > 0
        ? elNode(
            "div",
            { className: "bm-pills-wrap" },
            pinnedTags.map((t) =>
              createTagPillButton(t, {
                selected: ui.selectedTags.includes(t.id),
                count: counts.byTag.get(t.id) || 0,
                dataset: { selectTag: t.id, dropTag: t.id }
              })
            )
          )
        : elNode(
            "div",
            { className: "bm-pills-wrap" },
            elNode("span", { className: "bm-quiet-hint", text: "可在管理中固定常用标签" })
          );

    const pinnedGroup = elNode(
      "div",
      { className: "bm-side-group" },
      elNode("div", { className: "bm-side-head" }, elNode("span", { className: "bm-side-heading", text: "常用固定" })),
      pinnedWrap
    );

    const groupBlocks = store.tagGroups.map((g) => {
      const gTags = store.tags.filter((t) => t.groupId === g.id);
      const head = elNode(
        "div",
        { className: "bm-side-head" },
        elNode(
          "button",
          {
            type: "button",
            className: "bm-side-heading",
            dataset: { toggleGroup: g.id }
          },
          elNode("span", { text: g.collapsed ? "▸" : "▾" }),
          elNode("span", { text: g.name })
        ),
        elNode("button", {
          type: "button",
          className: "bm-tiny-add",
          dataset: { newInGroup: g.id },
          title: "在此分组新建标签",
          text: "+"
        })
      );

      if (g.collapsed) {
        return elNode("div", { className: "bm-side-group" }, head);
      }

      const body =
        gTags.length > 0
          ? elNode(
              "div",
              { className: "bm-pills-wrap" },
              gTags.map((t) =>
                createTagPillButton(t, {
                  selected: ui.selectedTags.includes(t.id),
                  count: counts.byTag.get(t.id) || 0,
                  dataset: { selectTag: t.id, dropTag: t.id }
                })
              )
            )
          : elNode(
              "div",
              { className: "bm-pills-wrap" },
              elNode("span", { className: "bm-quiet-hint", text: "暂无标签" })
            );

      return elNode("div", { className: "bm-side-group" }, head, body);
    });

    const folderList = [...new Set([...scannedFolders, ...getFolderList(store)])].sort((a,b) => a.localeCompare(b, "zh-CN"));
    const folderSection = elNode(
      "div",
      { className: "bm-side-group" },
      elNode(
        "div",
        { className: "bm-side-head" },
        elNode(
          "button",
          {
            type: "button",
            className: "bm-side-heading is-sub",
            dataset: { toggleFolders: "1" }
          },
          elNode("span", { text: ui.foldersExpanded ? "▾" : "▸" }),
          elNode("span", { text: `原书签夹（${folderList.length}）` })
        )
      ),
      ui.foldersExpanded
        ? folderList.length > 0
          ? folderList.map((fPath) =>
              createNavRow(fPath, counts.byFolder.get(fPath) || 0, {
                active: ui.view === "folder" && ui.folderPath === fPath,
                dataset: { folder: fPath },
                title: fPath
              })
            )
          : elNode("span", { className: "bm-quiet-hint", text: "暂无原书签夹记录" })
        : null
    );

    refs.sideScroll.replaceChildren(sysGroup, pinnedGroup, ...groupBlocks, folderSection);
  }

  function renderScopeBar() {
    if (!refs || !mounted) return;
    const title = resolveCurrentScopeTitle();
    const countText = ui.search.trim()
      ? `命中 ${ui.filtered.length} 条`
      : `${ui.filtered.length} 条`;
    const nodes = [
      elNode("span", { className: "bm-scope-title", text: title }),
      elNode("span", { className: "bm-scope-count", text: countText }),
      lastScan && ui.view === "all" ? elNode("span", { className: "bm-scope-count bm-scan-result", text: lastScan, title: lastScan }) : null
    ];

    if (ui.selectedTags.length > 0) {
      for (const tid of ui.selectedTags) {
        const tag = getTagById(store, tid);
        if (tag) {
          nodes.push(
            createTagPillButton(tag, {
              selected: true,
              dataset: { removeTag: tag.id },
              title: "点击取消筛选此标签"
            })
          );
        }
      }
      if (ui.selectedTags.length > 1) {
        nodes.push(
          elNode("button", {
            type: "button",
            className: "bm-btn bm-btn-pill",
            dataset: { toggleLogic: "1" },
            text: ui.matchMode === "and" ? "同时包含" : "满足任一"
          })
        );
      }
      nodes.push(
        elNode("button", {
          type: "button",
          className: "bm-btn bm-btn-pill bm-btn-borderless",
          dataset: { clearScope: "1" },
          text: "清除筛选"
        })
      );
    } else if (ui.view !== "all") {
      nodes.push(
        elNode("button", {
          type: "button",
          className: "bm-btn bm-btn-pill",
          dataset: { clearScope: "1" },
          text: "返回全部"
        })
      );
    }

    refs.scopeLeft.replaceChildren(...nodes.filter(Boolean));
  }

  function renderContextStrip(list) {
    if (!refs || !mounted) return;
    const activeCount = store.bookmarks.filter((b) => !b.deletedAt).length;

    if (ui.view === "untagged" && list.length > 0) {
      refs.contextStrip.classList.add("is-show");
      refs.contextText.textContent =
        "这些书签还没有贴标签，可拖到左侧彩色标签上，或先按站名和规则本地快速匹配。";
      refs.contextActions.replaceChildren(
        elNode("button", {
          type: "button",
          className: "bm-btn is-primary bm-btn-compact",
          text: "一键按规则贴标",
          onclick: () => {
            if (store.tags.length === 0 && store.autoRules.length === 0) {
              notify("请先创建至少一个标签或自动规则", "warning");
              openTagEditorModal(null);
              return;
            }
            const snap = cloneSnapshot();
            const res = autoTagUntaggedBookmarks(store);
            if (res.taggedCount === 0) {
              notify("暂无可自动匹配的书签，可在管理与规则中添加网址规则", "info");
              return;
            }
            refreshAfterMutation({ resetScroll: false });
            notify(`已为 ${res.taggedCount} 条书签贴好对应标签`, "success", snap);
          }
        })
      );
      return;
    }

    if (ui.view === "duplicates" && list.length > 0) {
      const groupCount = new Set(list.map(b => b.normalizedUrl)).size;
      const scope = new Set(list.map(b => b.id));
      refs.contextStrip.classList.add("is-show");
      refs.contextText.textContent =
        `当前范围共 ${groupCount} 组，${list.length - groupCount} 条副本。选「保留此条」可逐组处理。`;
      refs.contextActions.replaceChildren(
        elNode("button", {
          type: "button",
          className: "bm-btn is-primary bm-btn-compact",
          text: `合并当前 ${groupCount} 组`,
          onclick: async () => {
            if (!await showConfirmDialog({ title: `合并当前 ${groupCount} 组？`, message: `每组自动保留一条，合并标签与备注（最多 240 字）。将 ${list.length - groupCount} 条副本移入工作台回收站。筛选外记录和浏览器书签不受影响。`, confirmLabel: "确认合并" })) return;
            const snap = cloneSnapshot();
            const res = mergeAllDuplicates(store, Date.now(), null, scope);
            if (res.movedToTrashCount === 0) return;
            refreshAfterMutation({ resetScroll: true });
            notify(
              `已合并 ${res.mergedGroupsCount} 组重复书签，副本已移入回收站`,
              "success",
              snap
            );
          }
        })
      );
      return;
    }

    if (ui.view === "trash" && list.length > 0) {
      refs.contextStrip.classList.add("is-show");
      refs.contextText.textContent = "回收站里的书签暂存 30 天，随时可以还原回原分组。";
      refs.contextActions.replaceChildren(
        elNode("button", {
          type: "button",
          className: "bm-btn bm-btn-compact",
          text: `还原当前 ${list.length} 条`,
          onclick: () => {
            const snap = cloneSnapshot();
            const restored = restoreBookmarksFromTrash(store, list.map(b => b.id));
            if (restored.length === 0) return;
            refreshAfterMutation({ resetScroll: true });
            notify(`已还原 ${restored.length} 条书签`, "success", snap);
          }
        }),
        elNode("button", {
          type: "button",
          className: "bm-btn is-danger bm-btn-compact",
          text: `清空回收站 (${list.length})`,
          disabled: Boolean(ui.search.trim()),
          onclick: async () => {
            if (!await showConfirmDialog({ title: "清空回收站？", message: `彻底删除工作台回收站中的 ${list.length} 条记录。`, confirmLabel: "清空", danger: true })) return;
            const snap = cloneSnapshot();
            const removed = emptyTrash(store);
            if (removed === 0) return;
            refreshAfterMutation({ resetScroll: true });
            notify("已清空回收站", "info", snap);
          }
        })
      );
      return;
    }

    const folderList = getFolderList(store);
    if (
      ui.view === "all" &&
      ui.selectedTags.length === 0 &&
      activeCount > 0 &&
      store.tags.length === 0 &&
      folderList.length > 0 &&
      !store.folderPromptDismissed
    ) {
      refs.contextStrip.classList.add("is-show");
      refs.contextText.textContent =
        "已只读导入原有书签文件夹，可以直接把文件夹名转为彩色标签，找起来更顺手。";
      refs.contextActions.replaceChildren(
        elNode("button", {
          type: "button",
          className: "bm-btn is-primary bm-btn-compact",
          text: "转为彩色标签",
          onclick: () => {
            const snap = cloneSnapshot();
            const res = convertExistingFoldersToTags(store);
            refreshAfterMutation({ resetScroll: false });
            notify(
              `已生成 ${res.createdTagsCount} 个彩色标签并关联 ${res.taggedBookmarksCount} 条书签`,
              "success",
              snap
            );
          }
        }),
        elNode("button", {
          type: "button",
          className: "bm-btn bm-btn-compact bm-btn-borderless",
          text: "暂不需要",
          onclick: () => {
            store.folderPromptDismissed = true;
            scheduleSave();
            renderContextStrip(list);
          }
        })
      );
      return;
    }

    if (
      ui.view === "all" &&
      ui.selectedTags.length === 0 &&
      !ui.bridgePromptDismissed &&
      typeof getWebssTabsSnapshot === "function"
    ) {
      const pending = countPendingWebssTabs(store, getWebssTabsSnapshot()?.tabs || []);
      if (pending > 0) {
        refs.contextStrip.classList.add("is-show");
        refs.contextText.textContent = `主工作台有 ${pending} 条已收集网页尚未存入书签库，可一键转存并自动保留分类标签。`;
        refs.contextActions.replaceChildren(
          elNode("button", {
            type: "button",
            className: "bm-btn is-primary bm-btn-compact",
            text: "一键转入书签库",
            onclick: () => performWebssBridgeImport()
          }),
          elNode("button", {
            type: "button",
            className: "bm-btn bm-btn-compact bm-btn-borderless",
            text: "暂不提醒",
            onclick: () => {
              ui.bridgePromptDismissed = true;
              renderContextStrip(list);
            }
          })
        );
        return;
      }
    }

    refs.contextStrip.classList.remove("is-show");
    refs.contextActions.replaceChildren();
  }

  function syncSelectionControls() {
    if (!refs) return;
    const slice = ui.filtered.slice(0, HARD_MAX_BATCH_OPEN);
    const allPicked = slice.length > 0 && slice.every((b) => ui.picked.has(b.id));
    refs.selectTop20Btn.disabled = slice.length === 0;
    if (slice.length === 0) {
      refs.selectTop20Btn.textContent = "勾选本页";
    } else if (allPicked) {
      refs.selectTop20Btn.textContent = `取消勾选 (${slice.length})`;
    } else if (ui.filtered.length <= HARD_MAX_BATCH_OPEN) {
      refs.selectTop20Btn.textContent = `勾选全部 (${slice.length})`;
    } else {
      refs.selectTop20Btn.textContent = `勾选前 ${HARD_MAX_BATCH_OPEN} 条`;
    }
  }

  function applyFilter(resetScroll = true) {
    if (!refs || !mounted) return;
    ui.filtered = queryBookmarks(store, {
      view: ui.view,
      folderPath: ui.folderPath,
      selectedTags: ui.selectedTags,
      matchMode: ui.matchMode,
      search: ui.search,
      sort: ui.sort
    });

    const visible = new Set(ui.filtered.map(b => b.id));
    for (const id of ui.picked) if (!visible.has(id)) ui.picked.delete(id);
    if (!visible.has(ui.lastPickedId)) ui.lastPickedId = null;
    refs.sortBtn.disabled = ui.view === "duplicates" || ui.view === "trash";
    refs.searchClearBtn.classList.toggle("is-show", ui.search.length > 0);
    refs.groupOpenBtn.disabled = ui.filtered.length === 0 || ui.view === "trash";
    refs.selectTop20Btn.style.display = ui.view === "trash" ? "none" : "inline-flex";
    syncDock();

    renderScopeBar();
    renderContextStrip(ui.filtered);
    if (resetScroll) refs.scrollArea.scrollTop = 0;
    renderItems();
  }

  function syncDock() {
    if (!refs) return;
    const count = ui.picked.size;
    const open = count > 0;
    refs.dockLabel.textContent = `已挑出 ${count} 条书签`;
    refs.dockOpenBtn.textContent = open ? `安全打开所选 (${count})` : "安全打开所选";
    refs.stagingDock.classList.toggle("is-open", open);
    refs.stagingDock.setAttribute("aria-hidden", open ? "false" : "true");
    refs.stagingDock.inert = !open;
    syncSelectionControls();
  }

  function createActionButtons(b) {
    if (ui.view === "trash") {
      return [
        elNode("button", {
          type: "button",
          className: "bm-op-btn is-on",
          dataset: { restore: b.id },
          text: "还原"
        }),
        elNode("button", {
          type: "button",
          className: "bm-op-btn is-del",
          dataset: { purge: b.id },
          text: "彻底删除"
        })
      ];
    }

    const isPicked = ui.picked.has(b.id);
    const singleTagActive = ui.selectedTags.length === 1 && ui.view === "all";
    return [
      ui.view === "duplicates" ? elNode("button", {
        type: "button", className: "bm-op-btn is-on", text: "保留此条",
        onclick: async event => {
          event.stopPropagation();
          const copies = ui.filtered.filter(x => x.normalizedUrl === b.normalizedUrl && x.id !== b.id);
          if (!copies.length || !await showConfirmDialog({
            title: `保留「${b.title}」？`,
            message: `合并当前筛选内的 ${copies.length} 条同网址副本，保留标签及最多 240 字备注。副本移入工作台回收站。`,
            confirmLabel: "合并这组"
          })) return;
          const snap = cloneSnapshot();
          mergeAllDuplicates(store, Date.now(), b.id, new Set([b.id, ...copies.map(x => x.id)]));
          for (const copy of copies) ui.picked.delete(copy.id);
          refreshAfterMutation();
          notify("已合并这组重复书签", "success", snap);
        }
      }) : null,
      elNode("button", {
        type: "button",
        className: `bm-op-btn ${b.pinned ? "is-on" : ""}`,
        dataset: { pinBm: b.id },
        text: b.pinned ? "已置顶" : "置顶"
      }),
      elNode("button", {
        type: "button",
        className: `bm-op-btn ${isPicked ? "is-on" : ""}`,
        dataset: { pick: b.id },
        text: isPicked ? "已挑" : "挑出"
      }),
      elNode("button", {
        type: "button",
        className: "bm-op-btn",
        dataset: { edit: b.id },
        text: "编辑"
      }),
      singleTagActive
        ? elNode("button", {
            type: "button",
            className: "bm-op-btn",
            dataset: { untag: b.id },
            text: "移出标签"
          })
        : null,
      elNode("button", {
        type: "button",
        className: "bm-op-btn is-del",
        dataset: { del: b.id },
        text: "删除"
      })
    ].filter(Boolean);
  }

  function createInlineOverlay(b, isListRow = false) {
    const tagPills = store.tags.map((t) =>
      createTagPillButton(t, {
        selected: b.tags.includes(t.id),
        dataset: { snapB: b.id, snapT: t.id }
      })
    );

    if (isListRow) {
      return elNode(
        "div",
        { className: "bm-inline-overlay is-row", dataset: { stop: "1" } },
        elNode(
          "div",
          { className: "bm-pills-wrap bm-inline-scroll-row" },
          tagPills.length > 0
            ? tagPills
            : elNode("span", { className: "bm-quiet-hint", text: "还没有标签，点右边新建一个" })
        ),
        elNode("button", {
          type: "button",
          className: "bm-op-btn",
          dataset: { inlineNewTag: b.id },
          text: "+ 新建"
        }),
        elNode("button", {
          type: "button",
          className: "bm-op-btn is-on",
          dataset: { closeInline: "1" },
          text: "完成"
        })
      );
    }

    return elNode(
      "div",
      { className: "bm-inline-overlay", dataset: { stop: "1" } },
      elNode(
        "div",
        { className: "bm-inline-head" },
        elNode("span", { className: "bm-sec-head", text: "点选标签立即生效" }),
        elNode(
          "div",
          { className: "bm-inline-row" },
          elNode("button", {
            type: "button",
            className: "bm-op-btn",
            dataset: { inlineNewTag: b.id },
            text: "+ 新建"
          }),
          elNode("button", {
            type: "button",
            className: "bm-op-btn is-on",
            dataset: { closeInline: "1" },
            text: "完成"
          })
        )
      ),
      elNode(
        "div",
        { className: "bm-pills-wrap bm-inline-scroll" },
        tagPills.length > 0
          ? tagPills
          : elNode("span", { className: "bm-quiet-hint", text: "暂无彩色标签，点击右上角新建" })
      )
    );
  }

  function createCardNode(b) {
    const isPicked = ui.picked.has(b.id);
    const pills = [];
    for (const tid of (b.tags || []).slice(0, 3)) {
      const t = getTagById(store, tid);
      if (t) {
        pills.push(createTagPillButton(t, { selected: false, dataset: { quickTag: t.id } }));
      }
    }
    if (ui.view !== "trash") {
      pills.push(
        elNode("button", {
          type: "button",
          className: "bm-card-add-pill",
          dataset: { openInline: b.id },
          text: "+ 标签"
        })
      );
    }

    const safeHref = isSafeHttpUrl(b.url) ? b.url : "#";
    const titleEl =
      ui.view !== "trash"
        ? elNode("a", {
            href: safeHref,
            className: "bm-card-title bm-card-title-link",
            dataset: { openBm: b.id, stop: "1" },
            title: b.title
          })
        : elNode("div", { className: "bm-card-title", title: b.title });
    appendHighlightedText(titleEl, b.title, ui.search);

    const noteEl = elNode("div", { className: "bm-card-note", title: b.note || b.url });
    if (ui.view === "duplicates") {
      noteEl.textContent = noteEl.title = [b.folderPath, b.url, b.note].filter(Boolean).join(" · ");
    } else if (b.note) {
      appendHighlightedText(noteEl, b.note, ui.search);
    } else {
      noteEl.textContent = b.url;
    }

    const daysLeft = b.deletedAt
      ? Math.max(1, Math.ceil((TRASH_RETENTION_MS - (Date.now() - b.deletedAt)) / 86400000))
      : 0;
    const domainText =
      ui.view === "trash" && daysLeft
        ? `${b.domain} · 剩 ${daysLeft} 天`
        : `${b.pinned ? "已置顶 · " : ""}${b.domain}`;
    return elNode(
      "article",
      {
        className: `bm-card ${isPicked ? "is-picked" : ""}`,
        draggable: ui.view === "trash" ? "false" : "true",
        dataset: { bid: b.id }
      },
      elNode(
        "div",
        { className: "bm-card-top" },
        elNode("div", { className: "bm-card-pills", dataset: { stop: "1" } }, pills)
      ),
      titleEl,
      noteEl,
      elNode(
        "div",
        { className: "bm-card-foot" },
        elNode("span", {
          className: "bm-card-domain",
          title: domainText,
          text: domainText
        }),
        elNode(
          "div",
          { className: "bm-card-ops", dataset: { stop: "1" } },
          createActionButtons(b)
        )
      ),
      ui.inlineTagId === b.id ? createInlineOverlay(b, false) : null
    );
  }

  function createListRowNode(b) {
    const isPicked = ui.picked.has(b.id);
    const pills = [];
    for (const tid of (b.tags || []).slice(0, 2)) {
      const t = getTagById(store, tid);
      if (t) {
        pills.push(createTagPillButton(t, { selected: false, dataset: { quickTag: t.id } }));
      }
    }

    const safeHref = isSafeHttpUrl(b.url) ? b.url : "#";
    const titleEl =
      ui.view !== "trash"
        ? elNode("a", {
            href: safeHref,
            className: "bm-list-title bm-list-title-link",
            dataset: { openBm: b.id, stop: "1" },
            title: b.title
          })
        : elNode("div", { className: "bm-list-title", title: b.title });
    appendHighlightedText(titleEl, b.title, ui.search);

    return elNode(
      "div",
      {
        className: `bm-list-row ${isPicked ? "is-picked" : ""}`,
        draggable: ui.view === "trash" ? "false" : "true",
        dataset: { bid: b.id }
      },
      elNode(
        "div",
        { className: "bm-list-left" },
        elNode("div", { className: "bm-card-pills", dataset: { stop: "1" } }, pills),
        titleEl
      ),
      elNode("div", {
        className: "bm-list-note",
        text: ui.view === "duplicates" ? [b.folderPath, b.url].filter(Boolean).join(" · ") : b.note || b.domain,
        title: [b.folderPath, b.url, b.note].filter(Boolean).join(" · ")
      }),
      elNode(
        "div",
        { className: "bm-list-ops", dataset: { stop: "1" } },
        ui.view !== "trash"
          ? elNode("button", {
              type: "button",
              className: "bm-op-btn",
              dataset: { openInline: b.id },
              text: "贴标签"
            })
          : null,
        createActionButtons(b)
      ),
      ui.inlineTagId === b.id ? createInlineOverlay(b, true) : null
    );
  }

  function renderEmptyState() {
    refs.spacer.style.height = "auto";
    const totalActive = store.bookmarks.filter((b) => !b.deletedAt).length;
    const isFreshLibrary =
      totalActive === 0 &&
      ui.view === "all" &&
      ui.selectedTags.length === 0 &&
      !ui.search.trim();

    if (!isFreshLibrary) {
      const hasSearch = Boolean(ui.search.trim());
      const hasScope = ui.view !== "all" || ui.selectedTags.length > 0;
      const actionBtns = [];
      if (hasSearch) {
        actionBtns.push(
          elNode("button", {
            type: "button",
            className: "bm-btn is-primary",
            text: "清空搜索词",
            onclick: () => {
              ui.search = "";
              refs.searchInput.value = "";
              applyFilter(true);
            }
          })
        );
      }
      if (hasScope) {
        actionBtns.push(
          elNode("button", {
            type: "button",
            className: hasSearch ? "bm-btn" : "bm-btn is-primary",
            text: "查看全部书签",
            onclick: () => {
              ui.view = "all";
              ui.folderPath = "";
              ui.selectedTags = [];
              ui.search = "";
              refs.searchInput.value = "";
              renderSidebarAndPinned();
              applyFilter(true);
            }
          })
        );
      }

      refs.layer.replaceChildren(
        elNode(
          "div",
          { className: "bm-empty-state" },
          elNode("h2", { className: "bm-empty-title", text: ui.view === "duplicates" ? "当前范围没有重复组" : "这里暂时没有匹配的书签" }),
          elNode("p", {
            className: "bm-empty-desc",
            text:
              ui.view === "trash"
                ? "回收站干干净净，删掉的书签会在这里暂存 30 天"
                : hasSearch && hasScope
                ? "可以只清空搜索词继续看当前标签，或返回全部书签"
                : "可以清空筛选条件，或添加一条新书签"
          }),
          actionBtns.length > 0 ? elNode("div", { className: "bm-empty-actions" }, actionBtns) : null
        )
      );
      return;
    }

    const canSyncChrome =
      typeof chrome !== "undefined" && Boolean(chrome?.bookmarks?.getTree);
    const snapshot = typeof getWebssTabsSnapshot === "function" ? getWebssTabsSnapshot() : null;
    const hasWebssTabs = Boolean(snapshot?.tabs?.length);

    refs.layer.replaceChildren(
      elNode(
        "div",
        { className: "bm-empty-state" },
        elNode("h2", { className: "bm-empty-title", text: "开始轻松管理你的书签" }),
        elNode("p", {
          className: "bm-empty-desc",
          text:
            "只在你打开本页面时按需渲染，绝不后台预加载网页或拖慢浏览器，单次打开也可放心保护。"
        }),
        elNode(
          "div",
          { className: "bm-empty-actions" },
          elNode("button", {
            type: "button",
            className: "bm-btn is-primary",
            text: "+ 添加书签",
            onclick: () => openBookmarkModal(null)
          }),
          canSyncChrome
            ? elNode("button", {
                type: "button",
                className: "bm-btn",
                text: "同步 Chrome 书签",
                onclick: () => performChromeSync({ folderNamesToTags: true })
              })
            : elNode("button", {
                type: "button",
                className: "bm-btn",
                text: "导入书签文件",
                onclick: () => openImportExportModal()
              }),
          hasWebssTabs
            ? elNode("button", {
                type: "button",
                className: "bm-btn",
                text: "转入工作台标签页",
                onclick: () => performWebssBridgeImport()
              })
            : null,
          !canSyncChrome
            ? elNode("button", {
                type: "button",
                className: "bm-btn",
                text: "载入体验示例",
                onclick: () => {
                  store = createDemoBookmarksData();
                  scheduleSave();
                  renderAll();
                  notify("已载入体验示例书签与彩色标签", "success");
                }
              })
            : null
        )
      )
    );
  }

  function renderItems() {
    if (!refs || !mounted) return;
    const list = ui.filtered;
    const total = list.length;

    if (total === 0) {
      renderEmptyState();
      return;
    }

    const isList = ui.viewMode === "list";
    const width = refs.scrollArea.clientWidth || 760;
    const cols = isList || width < 820 ? 1 : 2;
    const rowHeight = isList ? 64 : 148;
    const totalRows = Math.ceil(total / cols);
    refs.spacer.style.height = `${totalRows * rowHeight}px`;

    const scrollTop = refs.scrollArea.scrollTop;
    const viewportHeight = refs.scrollArea.clientHeight || 420;
    const startRow = Math.max(0, Math.floor(scrollTop / rowHeight) - 2);
    const endRow = Math.min(totalRows, Math.ceil((scrollTop + viewportHeight) / rowHeight) + 2);

    const frag = document.createDocumentFragment();
    for (let r = startRow; r < endRow; r += 1) {
      const rowEl = elNode("div", {
        className: `bm-v-row ${isList ? "is-list" : ""} ${cols === 1 ? "is-single" : ""}`,
        style: { top: `${r * rowHeight}px` }
      });
      const idx1 = r * cols;
      const idx2 = idx1 + 1;
      if (idx1 < total) {
        rowEl.appendChild(isList ? createListRowNode(list[idx1]) : createCardNode(list[idx1]));
      }
      if (cols === 2 && idx2 < total) {
        rowEl.appendChild(createCardNode(list[idx2]));
      }
      frag.appendChild(rowEl);
    }
    refs.layer.replaceChildren(frag);
  }

  function renderAll() {
    if (!mounted) return;
    renderSidebarAndPinned();
    applyFilter(true);
    syncDock();
  }

  async function performMoveToTrash(ids) {
    if (!ids?.length || !await showConfirmDialog({
      title: "移入书签回收站？",
      message: `将 ${ids.length} 条记录移入工作台回收站，30 天内可还原。浏览器原书签不会被删除。`,
      confirmLabel: "移入回收站", danger: true
    })) return;
    const snap = cloneSnapshot();
    const moved = moveBookmarksToTrash(store, ids);
    if (moved.length === 0) return;
    moved.forEach((id) => ui.picked.delete(id));
    refreshAfterMutation({ resetScroll: false });
    notify(
      moved.length === 1 ? "已移入回收站（30 天内可还原）" : `已将 ${moved.length} 条书签移入回收站`,
      "info",
      snap
    );
  }

  async function performChromeSync({ folderNamesToTags = true } = {}) {
    if (typeof chrome === "undefined" || !chrome?.bookmarks?.getTree) {
      notify("当前为本地预览模式，请在 Chrome 扩展中同步真实书签", "info");
      return;
    }
    if (syncing) return;
    syncing = true;
    try {
      const tree = await chrome.bookmarks.getTree();
      const snap = cloneSnapshot();
      const stats = {};
      const flat = flattenChromeBookmarkTree(tree, stats, { includeRoot: true });
      const res = syncChromeBookmarksIntoState(store, flat, {
        folderNamesToTags,
        applyRules: true
      });
      scannedFolders = stats.paths;
      lastScan = `扫描 ${stats.total} 条 · ${stats.folders} 个文件夹 · 不支持 ${stats.unsupported} · 回收站 ${res.skippedCount}`;
      Object.assign(ui, { view: "all", folderPath: "", selectedTags: [], search: "", foldersExpanded: true });
      refs.searchInput.value = "";
      refs.scrollArea.scrollTop = 0;
      const saved = await flushSave();
      renderAll();
      if (saved === false) return notify("扫描完成，但保存失败。请导出 JSON 备份并检查存储空间", "error");
      notify(
        `${lastScan}。新增 ${res.addedCount}，更新 ${res.updatedCount}，其余已存在。仅当前浏览器配置，其他浏览器请导入 HTML。`,
        "success",
        snap
      );
    } catch (err) {
      notify(`同步 Chrome 书签失败：${err?.message || "请检查扩展书签权限"}`, "error");
    } finally {
      syncing = false;
    }
  }

  function performWebssBridgeImport() {
    const snapshot = typeof getWebssTabsSnapshot === "function" ? getWebssTabsSnapshot() : null;
    if (!snapshot?.tabs || snapshot.tabs.length === 0) {
      notify("工作台暂无已扫描的网页，可先点击顶部灵动岛「扫描」", "info");
      return;
    }
    const snap = cloneSnapshot();
    const res = importClassifiedTabsIntoState(store, snapshot.tabs, snapshot.categories || []);
    if (res.addedCount === 0 && res.updatedCount === 0) {
      notify("工作台里的网页都已经在书签库中了，自动跳过了重复项", "info");
      return;
    }
    scheduleSave();
    renderAll();
    notify(
      `已从工作台转入 ${res.addedCount} 条书签（更新 ${res.updatedCount} 条），放心关闭多余网页吧`,
      "success",
      snap
    );
  }

  function openModalSurface({ onCancel = null } = {}) {
    if (!refs?.mask) return;
    if (!refs.mask.classList.contains("is-open")) {
      lastModalTriggerEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    activeModalOnCancel = typeof onCancel === "function" ? onCancel : null;
    refs.mask.classList.add("is-open");
    refs.mask.setAttribute("aria-hidden", "false");
    refs.mask.inert = false;
  }

  function closeModal({ force = false } = {}) {
    if (activeOpenAbortController) {
      activeOpenAbortController.abort();
      activeOpenAbortController = null;
    }
    if (!force && typeof activeModalOnCancel === "function") {
      const restore = activeModalOnCancel;
      activeModalOnCancel = null;
      restore();
      return;
    }
    activeModalOnCancel = null;
    if (refs?.mask) {
      refs.mask.classList.remove("is-open");
      refs.mask.setAttribute("aria-hidden", "true");
      refs.mask.inert = true;
    }
    const triggerEl = lastModalTriggerEl;
    lastModalTriggerEl = null;
    if (triggerEl && triggerEl.isConnected && typeof triggerEl.focus === "function") {
      setTimeout(() => {
        if (triggerEl.isConnected) triggerEl.focus();
      }, 0);
    }
  }

  function openBookmarkModal(existing = null, draftOverride = null) {
    const isEdit = Boolean(existing && existing.id);
    const formState = {
      url: draftOverride?.url ?? existing?.url ?? "",
      title: draftOverride?.title ?? existing?.title ?? "",
      note: draftOverride?.note ?? existing?.note ?? "",
      folderPath:
        draftOverride?.folderPath ?? existing?.folderPath ?? ui.folderPath ?? "",
      chosenTags: draftOverride?.chosenTags
        ? [...draftOverride.chosenTags]
        : existing?.tags
        ? [...existing.tags]
        : ui.selectedTags.length > 0
        ? [...ui.selectedTags]
        : []
    };

    openModalSurface();
    refs.modalTitle.textContent = isEdit ? "编辑书签" : "添加新书签";
    refs.modalSub.textContent = isEdit
      ? "修改标题、个人备注或彩色标签"
      : "可一键抓取当前网页，或贴入网址并归入标签";

    const submitBookmark = () => {
      try {
        if (isEdit) {
          updateBookmark(store, existing.id, {
            url: formState.url,
            title: formState.title,
            note: formState.note,
            folderPath: formState.folderPath,
            tags: formState.chosenTags
          });
          scheduleSave();
          closeModal({ force: true });
          renderAll();
          notify("已保存书签修改", "success");
        } else {
          const res = addBookmark(store, {
            url: formState.url,
            title: formState.title,
            note: formState.note,
            folderPath: formState.folderPath,
            tagIds: formState.chosenTags
          });
          scheduleSave();
          closeModal({ force: true });
          renderAll();
          notify(
            res.duplicateExisting ? "已添加书签（提醒：库里已有相同网址）" : "已添加新书签",
            "success"
          );
        }
      } catch (err) {
        notify(err.message || "保存失败", "error");
      }
    };

    const dupHintEl = elNode("div", {
      className: "bm-dup-hint",
      style: { display: "none" }
    });
    const refreshDuplicateHint = () => {
      const dup = findDuplicateBookmarkByUrl(
        store,
        formState.url,
        isEdit ? existing.id : null
      );
      if (!dup) {
        dupHintEl.style.display = "none";
        dupHintEl.replaceChildren();
        return;
      }
      dupHintEl.style.display = "flex";
      dupHintEl.replaceChildren(
        elNode("span", {
          className: "bm-truncate",
          text: `库里已收藏过此网址：「${dup.title}」`
        }),
        elNode("button", {
          type: "button",
          className: "bm-btn bm-btn-compact",
          text: "改去编辑原书签",
          onclick: () => openBookmarkModal(dup)
        })
      );
    };

    const handleFieldKeyDown = (e) => {
      if (isImeSafeEnter(e)) {
        e.preventDefault();
        submitBookmark();
      }
    };

    const folderList = getFolderList(store);
    const urlInput = elNode("input", {
      type: "text",
      id: "bmFieldUrl",
      name: "url",
      className: "bm-input",
      placeholder: "https://...",
      value: formState.url,
      oninput: () => {
        formState.url = urlInput.value;
        refreshDuplicateHint();
      },
      onkeydown: handleFieldKeyDown
    });
    const titleInput = elNode("input", {
      type: "text",
      id: "bmFieldTitle",
      name: "title",
      className: "bm-input",
      placeholder: "输入清晰好认的标题",
      value: formState.title,
      oninput: () => {
        formState.title = titleInput.value;
      },
      onkeydown: handleFieldKeyDown
    });
    const noteInput = elNode("input", {
      type: "text",
      id: "bmFieldNote",
      name: "note",
      className: "bm-input",
      placeholder: "例如：每周报销入口 / 免费好用",
      value: formState.note,
      oninput: () => {
        formState.note = noteInput.value;
      },
      onkeydown: handleFieldKeyDown
    });
    const folderInput = elNode("input", {
      type: "text",
      id: "bmFieldFolder",
      name: "folderPath",
      className: "bm-input",
      list: "bmFolderSuggestions",
      placeholder: "可选：输入或选择一个归类文件夹名称",
      value: formState.folderPath,
      oninput: () => {
        formState.folderPath = folderInput.value;
      },
      onkeydown: handleFieldKeyDown
    });
    const folderDatalist = elNode(
      "datalist",
      { id: "bmFolderSuggestions" },
      folderList.map((f) => elNode("option", { value: f }))
    );

    const pillsContainer = elNode("div", { className: "bm-pills-wrap" });
    const renderTagChoices = () => {
      if (store.tags.length === 0) {
        pillsContainer.replaceChildren(
          elNode("span", { className: "bm-quiet-hint", text: "暂无标签，可点右侧「+ 新建标签」" })
        );
        return;
      }
      pillsContainer.replaceChildren(
        ...store.tags.map((t) =>
          createTagPillButton(t, {
            selected: formState.chosenTags.includes(t.id),
            dataset: {},
            title: t.name
          })
        )
      );
      pillsContainer.querySelectorAll(".bm-tag-pill").forEach((pillBtn, idx) => {
        const tag = store.tags[idx];
        pillBtn.onclick = () => {
          if (formState.chosenTags.includes(tag.id)) {
            formState.chosenTags = formState.chosenTags.filter((x) => x !== tag.id);
          } else {
            formState.chosenTags.push(tag.id);
          }
          renderTagChoices();
        };
      });
    };
    renderTagChoices();
    refreshDuplicateHint();

    const bodyNodes = [];
    if (!isEdit) {
      bodyNodes.push(
        elNode(
          "div",
          { className: "bm-sheet-row" },
          elNode("span", { className: "bm-muted-hint", text: "正在看一个好网页？无需复制粘贴" }),
          elNode("button", {
            type: "button",
            className: "bm-btn is-active bm-btn-compact",
            text: "一键抓取当前网页",
            onclick: async () => {
              const grabbed = await fetchCurrentActiveWebTab();
              if (!grabbed) {
                notify("未检测到正在浏览的普通网页，请在下方直接输入网址", "info");
                urlInput.focus();
                return;
              }
              formState.url = grabbed.url;
              formState.title = grabbed.title;
              urlInput.value = grabbed.url;
              titleInput.value = grabbed.title;
              refreshDuplicateHint();
              notify("已抓取当前网页地址与标题", "success");
            }
          })
        )
      );
    }

    bodyNodes.push(
      elNode(
        "div",
        {},
        elNode("label", { className: "bm-field-label", for: "bmFieldUrl", text: "网页地址" }),
        urlInput,
        dupHintEl
      ),
      elNode("div", {}, elNode("label", { className: "bm-field-label", for: "bmFieldTitle", text: "标题" }), titleInput),
      elNode(
        "div",
        {},
        elNode("label", {
          className: "bm-field-label",
          for: "bmFieldNote",
          text: "个人备注（可选，解决只看标题认不出的问题）"
        }),
        noteInput
      ),
      elNode(
        "div",
        {},
        elNode("label", { className: "bm-field-label", for: "bmFieldFolder", text: "归入文件夹名称（可选）" }),
        folderInput,
        folderDatalist
      ),
      elNode(
        "div",
        {},
        elNode(
          "div",
          { className: "bm-field-head" },
          elNode("span", { className: "bm-field-label", text: "贴上标签" }),
          elNode("button", {
            type: "button",
            className: "bm-btn bm-btn-compact",
            text: "+ 新建标签",
            onclick: () => {
              openTagEditorModal(
                null,
                null,
                (created) => {
                  if (created && !formState.chosenTags.includes(created.id)) {
                    formState.chosenTags.push(created.id);
                  }
                  openBookmarkModal(existing, formState);
                },
                () => openBookmarkModal(existing, formState)
              );
            }
          })
        ),
        pillsContainer
      )
    );

    refs.modalBody.replaceChildren(...bodyNodes);

    const footLeft = isEdit
      ? elNode("button", {
          type: "button",
          className: "bm-btn is-danger",
          text: "移入回收站",
          onclick: () => {
            closeModal({ force: true });
            performMoveToTrash([existing.id]);
          }
        })
      : elNode("span", { text: "保存后自动匹配网站规则" });

    const footRight = elNode(
      "div",
      { className: "bm-modal-actions" },
      elNode("button", { type: "button", className: "bm-btn", text: "取消", onclick: () => closeModal() }),
      elNode("button", {
        type: "button",
        className: "bm-btn is-primary",
        text: isEdit ? "保存修改" : "保存书签",
        onclick: submitBookmark
      })
    );

    refs.modalFoot.replaceChildren(footLeft, footRight);
    setTimeout(() => (isEdit ? titleInput : urlInput).focus(), 40);
  }

  function openImportExportModal() {
    let tab = "import";
    let exportScope = ui.picked.size ? "selected" : "filtered";

    openModalSurface();
    refs.modalTitle.textContent = "导入与导出书签";
    refs.modalSub.textContent = "零破坏同步 Chrome 原有书签、导入其他浏览器，或完整备份带标签书签";

    const handleImportFile = async (file, folderNamesToTags) => {
      if (!file) return;
      try {
        const text = await file.text();
        const next = cloneSnapshot();
        const json = /\.json$/i.test(file.name) || /^[{\[]/.test(text.trimStart());
        const res = json ? importBookmarksJson(next, text) : importNetscapeHtmlIntoState(next, text, { folderNamesToTags });
        const added = res.addedBookmarks ?? res.addedCount;
        const updated = res.updatedBookmarks ?? res.updatedCount;
        const summary = `新增 ${added} 条，更新 ${updated} 条，跳过 ${res.skippedCount} 条`;
        if (!added && !updated && !res.addedTags && !res.addedGroups && !res.createdTagsCount) {
          notify(`没有可新增或更新的书签。已存在的记录不会重复导入。跳过 ${res.skippedCount} 条。`, "info");
          return;
        }
        if (!await showConfirmDialog({
          title: "确认导入书签？",
          message: `${file.name}\n${summary}。\n仅写入工作台书签库，保留原浏览器书签。`,
          confirmLabel: "导入书签"
        })) return;
        const snap = store;
        store = next;
        closeModal();
        Object.assign(ui, { view: "all", folderPath: "", selectedTags: [], search: "" });
        refs.searchInput.value = "";
        ui.picked.clear();
        renderAll();
        const saved = await flushSave();
        notify(saved === false ? "本地保存失败，请导出备份" : `已导入「${file.name}」：${summary}`, saved === false ? "error" : "success", snap);
      } catch (err) {
        notify(err.message || "读取文件失败", "error");
      }
    };

    const draw = () => {
      const tabSwitch = elNode(
        "div",
        { className: "bm-seg-group", style: { alignSelf: "flex-start" } },
        elNode("button", {
          type: "button",
          className: `bm-seg-btn ${tab === "import" ? "is-active" : ""}`,
          text: "导入与同步",
          onclick: () => {
            tab = "import";
            draw();
          }
        }),
        elNode("button", {
          type: "button",
          className: `bm-seg-btn ${tab === "export" ? "is-active" : ""}`,
          text: "导出与备份",
          onclick: () => {
            tab = "export";
            draw();
          }
        })
      );

      if (tab === "import") {
        const folderToTagChk = elNode("input", {
          type: "checkbox",
          id: "bmImportFolderToTag",
          name: "folderToTag",
          checked: true
        });
        const fileInput = elNode("input", {
          type: "file",
          id: "bmImportFileInput",
          name: "importFile",
          className: "bm-hidden-file",
          "aria-label": "选择要导入的书签文件",
          accept: ".html,.htm,.json",
          onchange: () => {
            const f = fileInput.files?.[0];
            fileInput.value = "";
            handleImportFile(f, folderToTagChk.checked);
          }
        });

        const dropzone = elNode(
          "div",
          {
            className: "bm-dropzone",
            ondragover: (e) => {
              e.preventDefault();
              dropzone.classList.add("is-drag-over");
            },
            ondragleave: () => dropzone.classList.remove("is-drag-over"),
            ondrop: (e) => {
              e.preventDefault();
              dropzone.classList.remove("is-drag-over");
              const f = e.dataTransfer?.files?.[0];
              if (f) handleImportFile(f, folderToTagChk.checked);
            }
          },
          elNode(
            "div",
            {},
            elNode("div", { className: "bm-sec-head", text: "导入书签文件 / 恢复完整备份" }),
            elNode("div", {
              className: "bm-muted-hint",
              text: "支持拖入或选择其他浏览器导出的书签网页文件，或本扩展导出的完整备份"
            })
          ),
          elNode(
            "div",
            {},
            fileInput,
            elNode("button", {
              type: "button",
              className: "bm-btn",
              text: "选择文件",
              onclick: () => fileInput.click()
            })
          )
        );

        refs.modalBody.replaceChildren(
          tabSwitch,
          elNode(
            "div",
            { className: "bm-sheet-card" },
            elNode(
              "div",
              { className: "bm-row-between" },
              elNode(
                "div",
                {},
                elNode("div", { className: "bm-sec-head", text: "同步当前 Chrome 书签" }),
                elNode("div", {
                  className: "bm-muted-hint",
                  text: "读取当前配置的所有子文件夹，保留同网址副本、标签与备注。其他浏览器请导入书签文件。"
                })
              ),
              elNode("button", {
                type: "button",
                className: "bm-btn is-primary",
                text: "立即同步",
                onclick: async () => {
                  closeModal();
                  await performChromeSync({ folderNamesToTags: folderToTagChk.checked });
                }
              })
            ),
            elNode(
              "label",
              { className: "bm-checkbox-row", for: "bmImportFolderToTag" },
              folderToTagChk,
              elNode("span", { text: "将原有文件夹名字直接转为初始彩色标签" })
            )
          ),
          elNode(
            "div",
            { className: "bm-sheet-row" },
            elNode(
              "div",
              {},
              elNode("div", { className: "bm-sec-head", text: "转入 webss 已分类标签页" }),
              elNode("div", {
                className: "bm-muted-hint",
                text: "把工作台整理好的网页一键存进书签库，放心关掉多余标签页"
              })
            ),
            elNode("button", {
              type: "button",
              className: "bm-btn",
              text: "一键转入",
              onclick: () => {
                closeModal();
                performWebssBridgeImport();
              }
            })
          ),
          dropzone
        );
      } else {
        const scopes = {
          all: store.bookmarks.filter(b => !b.deletedAt),
          filtered: ui.filtered.filter(b => !b.deletedAt),
          selected: ui.filtered.filter(b => !b.deletedAt && ui.picked.has(b.id))
        };
        const targetItems = () => scopes[exportScope];

        refs.modalBody.replaceChildren(
          tabSwitch,
          elNode(
            "div",
            { className: "bm-sheet-row" },
            elNode("span", { className: "bm-sec-head", text: "导出范围" }),
            elNode(
              "div",
              { className: "bm-seg-group" },
              Object.entries({ selected: "已选", filtered: "当前筛选", all: "全部" }).map(([key, label]) =>
                elNode("button", {
                  type: "button",
                  className: `bm-seg-btn ${exportScope === key ? "is-active" : ""}`,
                  text: `${label} (${scopes[key].length})`,
                  disabled: !scopes[key].length,
                  "aria-pressed": String(exportScope === key),
                  onclick: () => {
                    exportScope = key;
                    draw();
                  }
                })
              )
            )
          ),
          elNode(
            "div",
            { className: "bm-sheet-row" },
            elNode(
              "div",
              {},
              elNode("div", { className: "bm-sec-head", text: "导出完整标签备份" }),
              elNode("div", {
                className: "bm-muted-hint",
                text: "JSON 可恢复书签、标签、分组、规则、置顶与备注。回收站不导出。"
              })
            ),
            elNode("button", {
              type: "button",
              className: "bm-btn is-primary",
              text: "导出备份",
              onclick: () => {
                const items = targetItems();
                if (items.length === 0) {
                  notify("当前范围内暂无可导出书签", "warning");
                  return;
                }
                const stamp = new Date().toISOString().slice(0, 10);
                downloadTextFile(
                  `webss-bookmarks-backup-${stamp}.json`,
                  exportBookmarksJson(store, { scopeItems: items }),
                  "application/json;charset=utf-8"
                );
                closeModal();
                notify(`已导出 ${items.length} 条书签的完整标签备份`, "success");
              }
            })
          ),
          elNode(
            "div",
            { className: "bm-sheet-row" },
            elNode(
              "div",
              {},
              elNode("div", { className: "bm-sec-head", text: "导出通用浏览器书签文件" }),
              elNode("div", {
                className: "bm-muted-hint",
                text: "HTML 按原文件夹每条导出一次，按标签导出时多标签会生成多份。"
              })
            ),
            elNode("button", {
              type: "button",
              className: "bm-btn",
              text: "按原文件夹",
              onclick: () => {
                const items = targetItems();
                if (!items.length) return notify("当前范围内暂无可导出书签", "warning");
                downloadTextFile("webss-folders.html", exportBookmarksNetscapeHtml(store, items, { byFolder: true }), "text/html;charset=utf-8");
                closeModal();
                notify(`已按原文件夹导出 ${items.length} 条书签`, "success");
              }
            }),
            elNode("button", {
              type: "button", className: "bm-btn",
              text: "按标签",
              onclick: () => {
                const items = targetItems();
                if (items.length === 0) {
                  notify("当前范围内暂无可导出书签", "warning");
                  return;
                }
                const stamp = new Date().toISOString().slice(0, 10);
                downloadTextFile(
                  `webss-bookmarks-${stamp}.html`,
                  exportBookmarksNetscapeHtml(store, items),
                  "text/html;charset=utf-8"
                );
                closeModal();
                notify(`已导出通用浏览器书签文件（${items.length} 条）`, "success");
              }
            })
          ),
          elNode(
            "div",
            { className: "bm-sheet-row" },
            elNode(
              "div",
              {},
              elNode("div", { className: "bm-sec-head", text: "导出文字分享清单" }),
              elNode("div", {
                className: "bm-muted-hint",
                text: "生成整洁的标题、网址与备注列表，并复制到剪贴板"
              })
            ),
            elNode("button", {
              type: "button",
              className: "bm-btn",
              text: "复制 / 下载",
              onclick: async () => {
                const items = targetItems();
                if (items.length === 0) {
                  notify("当前范围内暂无可导出书签", "warning");
                  return;
                }
                const md = exportBookmarksMarkdown(store, items);
                try {
                  await navigator.clipboard.writeText(md);
                  notify("已复制分享清单到剪贴板，同时为你下载一份清单文件", "success");
                } catch {
                  notify("已为你下载文字分享清单文件", "success");
                }
                downloadTextFile(
                  `webss-bookmarks-${new Date().toISOString().slice(0, 10)}.md`,
                  md,
                  "text/markdown;charset=utf-8"
                );
                closeModal();
              }
            })
          ),
          elNode(
            "div",
            { className: "bm-sheet-row" },
            elNode(
              "div",
              {},
              elNode("div", { className: "bm-sec-head", text: "回写到 Chrome 书签" }),
              elNode("div", {
                className: "bm-muted-hint",
                text: "新建一个带日期的独立文件夹写入，绝不删改原来的书签"
              })
            ),
            elNode("button", {
              type: "button",
              className: "bm-btn",
              text: "写入 Chrome",
              onclick: async () => {
                const items = targetItems();
                try {
                  const res = await writeBookmarksToChrome(store, items);
                  closeModal();
                  notify(
                    `已安全新建文件夹「${res.rootFolderTitle}」并写入 ${res.createdBookmarks} 条书签`,
                    "success"
                  );
                } catch (err) {
                  notify(err.message || "写入 Chrome 书签失败", "error");
                }
              }
            })
          )
        );
      }
    };

    draw();
    refs.modalFoot.replaceChildren(
      elNode("span", { text: "全程只读同步，绝不破坏原有数据" }),
      elNode("button", {
        type: "button",
        className: "bm-btn is-primary",
        text: "关闭",
        onclick: () => closeModal()
      })
    );
  }

  function openTagEditorModal(
    tagObj = null,
    defaultGroupId = null,
    onDoneCallback = null,
    onCancelCallback = null
  ) {
    const isEdit = Boolean(tagObj);
    const draft = {
      name: tagObj?.name || "",
      color: sanitizeHexColor(
        tagObj?.color ||
          PRESET_TAG_COLOR_OPTIONS[store.tags.length % PRESET_TAG_COLOR_OPTIONS.length].hex
      ),
      groupId: tagObj?.groupId || defaultGroupId || store.tagGroups[0]?.id || "",
      pinned: Boolean(tagObj?.pinned),
      desc: tagObj?.desc || "",
      newGroupName: ""
    };

    openModalSurface({ onCancel: onCancelCallback });
    refs.modalTitle.textContent = isEdit ? "编辑标签" : "新建自定义标签";
    refs.modalSub.textContent = "自由设定标签名称、彩色药丸颜色和所属分组";

    const previewPill = elNode("span", {
      className: "bm-tag-pill",
      text: draft.name.trim() || "示例标签"
    });
    const refreshPreview = () => {
      previewPill.textContent = draft.name.trim() || "示例标签";
      Object.assign(
        previewPill.style,
        computeTagPillColors(draft.color, { selected: false, isDark: isDarkThemeActive() })
      );
    };
    refreshPreview();

    const submitTag = () => {
      try {
        let targetGroupId = draft.groupId;
        if (targetGroupId === "__new__") {
          const createdGroup = createTagGroup(store, draft.newGroupName || "自定义分组");
          targetGroupId = createdGroup.id;
        }
        let savedTag;
        if (isEdit) {
          savedTag = updateTag(store, tagObj.id, {
            name: draft.name,
            color: draft.color,
            groupId: targetGroupId,
            pinned: draft.pinned,
            desc: draft.desc
          });
          notify(`已更新标签「${savedTag.name}」`, "success");
        } else {
          savedTag = createTag(store, {
            name: draft.name,
            color: draft.color,
            groupId: targetGroupId,
            pinned: draft.pinned,
            desc: draft.desc
          });
          notify(`已创建标签「${savedTag.name}」`, "success");
        }
        scheduleSave();
        renderSidebarAndPinned();
        applyFilter(false);
        activeModalOnCancel = null;
        if (typeof onDoneCallback === "function") onDoneCallback(savedTag);
        else closeModal({ force: true });
      } catch (err) {
        notify(err.message || "保存标签失败", "error");
      }
    };

    const nameInput = elNode("input", {
      type: "text",
      id: "bmTagNameInput",
      name: "tagName",
      className: "bm-input",
      maxlength: "24",
      placeholder: "例如：高薪副业 / 装修参考",
      value: draft.name,
      oninput: () => {
        draft.name = nameInput.value;
        refreshPreview();
      },
      onkeydown: (e) => {
        if (isImeSafeEnter(e)) {
          e.preventDefault();
          submitTag();
        }
      }
    });

    const descInput = elNode("input", {
      type: "text",
      id: "bmTagDescInput",
      name: "tagDesc",
      className: "bm-input",
      placeholder: "记录这类书签用来放什么",
      value: draft.desc,
      oninput: () => {
        draft.desc = descInput.value;
      },
      onkeydown: (e) => {
        if (isImeSafeEnter(e)) {
          e.preventDefault();
          submitTag();
        }
      }
    });

    const pinCheckbox = elNode("input", {
      type: "checkbox",
      id: "bmTagPinCheckbox",
      name: "tagPinned",
      checked: draft.pinned,
      onchange: () => {
        draft.pinned = pinCheckbox.checked;
      }
    });

    const swatchesRow = elNode("div", { className: "bm-swatch-row" });
    const renderSwatches = () => {
      const colorInp = elNode("input", {
        type: "color",
        id: "bmTagColorInput",
        name: "tagColor",
        className: "bm-color-input",
        value: draft.color,
        oninput: () => {
          draft.color = sanitizeHexColor(colorInp.value);
          refreshPreview();
          swatchesRow
            .querySelectorAll(".bm-swatch-dot")
            .forEach((d) =>
              d.classList.toggle(
                "is-picked",
                d.dataset.sw.toLowerCase() === draft.color.toLowerCase()
              )
            );
        }
      });

      swatchesRow.replaceChildren(
        ...PRESET_TAG_COLOR_OPTIONS.map((preset) =>
          elNode("button", {
            type: "button",
            className: `bm-swatch-dot ${
              draft.color.toLowerCase() === preset.hex.toLowerCase() ? "is-picked" : ""
            }`,
            dataset: { sw: preset.hex },
            style: { background: preset.hex },
            title: preset.name,
            "aria-label": `颜色预设：${preset.name}`,
            onclick: () => {
              draft.color = preset.hex;
              refreshPreview();
              renderSwatches();
            }
          })
        ),
        elNode(
          "label",
          { className: "bm-color-picker-label", for: "bmTagColorInput" },
          colorInp,
          elNode("span", { text: "自选颜色" })
        )
      );
    };
    renderSwatches();

    const newGroupInput = elNode("input", {
      type: "text",
      id: "bmNewGroupNameInput",
      name: "newGroupName",
      className: "bm-input",
      "aria-label": "新分组名称",
      style: { marginTop: "6px", display: draft.groupId === "__new__" ? "block" : "none" },
      placeholder: "输入新分组名称",
      value: draft.newGroupName,
      oninput: () => {
        draft.newGroupName = newGroupInput.value;
      },
      onkeydown: (e) => {
        if (isImeSafeEnter(e)) {
          e.preventDefault();
          submitTag();
        }
      }
    });

    const groupSelect = elNode(
      "select",
      {
        id: "bmTagGroupSelect",
        name: "tagGroupId",
        className: "bm-select",
        onchange: () => {
          draft.groupId = groupSelect.value;
          newGroupInput.style.display = draft.groupId === "__new__" ? "block" : "none";
          if (draft.groupId === "__new__") newGroupInput.focus();
        }
      },
      store.tagGroups.map((g) =>
        elNode("option", { value: g.id, selected: draft.groupId === g.id, text: g.name })
      ),
      elNode("option", { value: "__new__", selected: draft.groupId === "__new__", text: "+ 新建一个分组…" })
    );

    refs.modalBody.replaceChildren(
      elNode(
        "div",
        { className: "bm-sheet-row" },
        elNode("span", { className: "bm-muted-hint", text: "药丸效果预览" }),
        previewPill
      ),
      elNode("div", {}, elNode("label", { className: "bm-field-label", for: "bmTagNameInput", text: "标签名称" }), nameInput),
      elNode("div", {}, elNode("span", { className: "bm-field-label", text: "药丸颜色（可选预设或自由挑色）" }), swatchesRow),
      elNode(
        "div",
        {},
        elNode("label", { className: "bm-field-label", for: "bmTagGroupSelect", text: "所属分组" }),
        groupSelect,
        newGroupInput
      ),
      elNode("div", {}, elNode("label", { className: "bm-field-label", for: "bmTagDescInput", text: "说明备注（可选）" }), descInput),
      elNode(
        "label",
        { className: "bm-checkbox-row is-primary-text", for: "bmTagPinCheckbox" },
        pinCheckbox,
        elNode("span", { text: "固定到常用标签（置顶显示，一点即筛）" })
      )
    );

    refs.modalFoot.replaceChildren(
      elNode("span"),
      elNode(
        "div",
        { className: "bm-modal-actions" },
        elNode("button", { type: "button", className: "bm-btn", text: "取消", onclick: () => closeModal() }),
        elNode("button", {
          type: "button",
          className: "bm-btn is-primary",
          text: isEdit ? "保存" : "创建标签",
          onclick: submitTag
        })
      )
    );
    setTimeout(() => nameInput.focus(), 40);
  }

  function openTagManagerModal(activeTab = "tags") {
    let tab = activeTab;
    let tagQuery = "";
    let mergeOpen = false;

    openModalSurface();
    refs.modalTitle.textContent = "管理标签、分组与自动规则";
    refs.modalSub.textContent = "可自由新建、改名换色、合并标签或设置网站自动贴标规则";

    const draw = () => {
      const tabSwitch = elNode(
        "div",
        { className: "bm-seg-group" },
        elNode("button", {
          type: "button",
          className: `bm-seg-btn ${tab === "tags" ? "is-active" : ""}`,
          text: "标签管理",
          onclick: () => {
            tab = "tags";
            mergeOpen = false;
            draw();
          }
        }),
        elNode("button", {
          type: "button",
          className: `bm-seg-btn ${tab === "groups" ? "is-active" : ""}`,
          text: "分组管理",
          onclick: () => {
            tab = "groups";
            mergeOpen = false;
            draw();
          }
        }),
        elNode("button", {
          type: "button",
          className: `bm-seg-btn ${tab === "rules" ? "is-active" : ""}`,
          text: "自动规则",
          onclick: () => {
            tab = "rules";
            mergeOpen = false;
            draw();
          }
        })
      );

      const headerActions = elNode("div", { className: "bm-inline-row" });
      if (tab === "tags" && store.tags.length >= 2) {
        headerActions.appendChild(
          elNode("button", {
            type: "button",
            className: `bm-btn ${mergeOpen ? "is-active" : ""}`,
            text: "合并标签",
            onclick: () => {
              mergeOpen = !mergeOpen;
              draw();
            }
          })
        );
      }
      if (tab === "tags") {
        headerActions.appendChild(
          elNode("button", {
            type: "button",
            className: "bm-btn is-primary",
            text: "+ 新建标签",
            onclick: () =>
              openTagEditorModal(
                null,
                null,
                () => openTagManagerModal("tags"),
                () => openTagManagerModal("tags")
              )
          })
        );
      } else if (tab === "groups") {
        headerActions.appendChild(
          elNode("button", {
            type: "button",
            className: "bm-btn is-primary",
            text: "+ 新建分组",
            onclick: () => {
              createTagGroup(store, "新标签分组");
              scheduleSave();
              renderSidebarAndPinned();
              draw();
              const inputs = refs.modalBody.querySelectorAll("[data-grp-edit]");
              inputs[inputs.length - 1]?.focus();
            }
          })
        );
      }

      const topRow = elNode("div", { className: "bm-row-between" }, tabSwitch, headerActions);

      if (tab === "tags") {
        const listContainer = elNode("div", { className: "bm-stack" });
        const renderTagRows = () => {
          const filteredTags = store.tags.filter(
            (t) => !tagQuery.trim() || t.name.toLowerCase().includes(tagQuery.trim().toLowerCase())
          );
          if (filteredTags.length === 0) {
            listContainer.replaceChildren(
              elNode("div", { className: "bm-empty-desc", style: { padding: "18px", textAlign: "center" }, text: "没有匹配的标签" })
            );
            return;
          }
          listContainer.replaceChildren(
            ...filteredTags.map((t) => {
              const g = store.tagGroups.find((x) => x.id === t.groupId);
              return elNode(
                "div",
                { className: "bm-sheet-row is-compact" },
                elNode(
                  "div",
                  { className: "bm-inline-row", style: { minWidth: "0", flexWrap: "nowrap" } },
                  createTagPillButton(t, { selected: false }),
                  elNode("span", {
                    className: "bm-muted-hint bm-truncate",
                    text: g ? g.name : "默认分组"
                  })
                ),
                elNode(
                  "div",
                  { className: "bm-inline-row", style: { flexShrink: "0", flexWrap: "nowrap" } },
                  elNode("button", {
                    type: "button",
                    className: `bm-op-btn ${t.pinned ? "is-on" : ""}`,
                    text: t.pinned ? "已固定" : "固定",
                    onclick: () => {
                      updateTag(store, t.id, { pinned: !t.pinned });
                      scheduleSave();
                      renderSidebarAndPinned();
                      renderTagRows();
                    }
                  }),
                  elNode("button", {
                    type: "button",
                    className: "bm-op-btn",
                    text: "编辑",
                    onclick: () =>
                      openTagEditorModal(
                        t,
                        null,
                        () => openTagManagerModal("tags"),
                        () => openTagManagerModal("tags")
                      )
                  }),
                  elNode("button", {
                    type: "button",
                    className: "bm-op-btn is-del",
                    text: "删除",
                    onclick: () => {
                      const snap = cloneSnapshot();
                      const removed = deleteTag(store, t.id);
                      ui.selectedTags = ui.selectedTags.filter((x) => x !== t.id);
                      scheduleSave();
                      renderSidebarAndPinned();
                      applyFilter(false);
                      draw();
                      if (removed) {
                        notify(`已删除标签「${removed.name}」，书签均完整保留`, "info", snap);
                      }
                    }
                  })
                )
              );
            })
          );
        };
        renderTagRows();

        let mergeCard = null;
        if (mergeOpen && store.tags.length >= 2) {
          const srcSel = elNode(
            "select",
            {
              id: "bmMergeSrcTag",
              name: "mergeSrcTag",
              className: "bm-select bm-flex-fill",
              "aria-label": "待合并的源标签"
            },
            store.tags.map((t, idx) =>
              elNode("option", { value: t.id, selected: idx === 0, text: t.name })
            )
          );
          const dstSel = elNode(
            "select",
            {
              id: "bmMergeDstTag",
              name: "mergeDstTag",
              className: "bm-select bm-flex-fill",
              "aria-label": "合并目标标签"
            },
            store.tags.map((t, idx) =>
              elNode("option", { value: t.id, selected: idx === 1, text: t.name })
            )
          );
          mergeCard = elNode(
            "div",
            { className: "bm-sheet-card" },
            elNode("div", { className: "bm-sec-head", text: "把两个重复标签合二为一（自动去重）" }),
            elNode(
              "div",
              { className: "bm-inline-row" },
              srcSel,
              elNode("span", { className: "bm-muted-hint", text: "合并进" }),
              dstSel,
              elNode("button", {
                type: "button",
                className: "bm-btn is-primary",
                text: "合并",
                onclick: () => {
                  try {
                    const snap = cloneSnapshot();
                    const res = mergeTags(store, srcSel.value, dstSel.value);
                    ui.selectedTags = Array.from(
                      new Set(
                        ui.selectedTags.map((x) => (x === res.source.id ? res.target.id : x))
                      )
                    );
                    mergeOpen = false;
                    scheduleSave();
                    renderSidebarAndPinned();
                    applyFilter(false);
                    draw();
                    notify(
                      `已将「${res.source.name}」合并进「${res.target.name}」`,
                      "success",
                      snap
                    );
                  } catch (err) {
                    notify(err.message || "合并失败", "error");
                  }
                }
              })
            )
          );
        }

        const searchInp = elNode("input", {
          type: "text",
          id: "bmTagManagerSearch",
          name: "tagSearch",
          className: "bm-input",
          placeholder: "查找标签名称…",
          "aria-label": "查找标签名称",
          value: tagQuery,
          oninput: () => {
            tagQuery = searchInp.value;
            renderTagRows();
          }
        });

        refs.modalBody.replaceChildren(
          ...[topRow, mergeCard, searchInp, listContainer].filter(Boolean)
        );
      } else if (tab === "groups") {
        const rows = store.tagGroups.map((g, idx) => {
          const inp = elNode("input", {
            type: "text",
            id: `bmGroupEdit_${g.id}`,
            name: `groupName_${idx}`,
            className: "bm-input bm-input-compact bm-flex-fill",
            "aria-label": `分组名称：${g.name}`,
            dataset: { grpEdit: g.id },
            value: g.name,
            onchange: () => {
              const val = inp.value.trim();
              if (val) {
                renameTagGroup(store, g.id, val);
                inp.setAttribute("aria-label", `分组名称：${val}`);
                scheduleSave();
                renderSidebarAndPinned();
              } else {
                inp.value = g.name;
              }
            }
          });
          return elNode(
            "div",
            { className: "bm-sheet-row is-compact" },
            inp,
            elNode(
              "div",
              { className: "bm-inline-row", style: { flexShrink: "0", flexWrap: "nowrap" } },
              elNode("button", {
                type: "button",
                className: "bm-op-btn",
                disabled: idx === 0,
                text: "上移",
                onclick: () => {
                  moveTagGroup(store, g.id, -1);
                  scheduleSave();
                  renderSidebarAndPinned();
                  draw();
                }
              }),
              elNode("button", {
                type: "button",
                className: "bm-op-btn",
                disabled: idx === store.tagGroups.length - 1,
                text: "下移",
                onclick: () => {
                  moveTagGroup(store, g.id, 1);
                  scheduleSave();
                  renderSidebarAndPinned();
                  draw();
                }
              }),
              elNode("button", {
                type: "button",
                className: "bm-op-btn is-del",
                disabled: store.tagGroups.length <= 1,
                text: "删除",
                onclick: () => {
                  try {
                    const snap = cloneSnapshot();
                    const res = deleteTagGroup(store, g.id);
                    scheduleSave();
                    renderSidebarAndPinned();
                    draw();
                    if (res) {
                      notify(
                        `已删除分组「${res.removed.name}」，组内标签已移入「${res.fallbackGroup.name}」`,
                        "info",
                        snap
                      );
                    }
                  } catch (err) {
                    notify(err.message || "无法删除", "error");
                  }
                }
              })
            )
          );
        });
        refs.modalBody.replaceChildren(topRow, elNode("div", { className: "bm-stack" }, rows));
      } else {
        let submitRule = () => {};
        const kwInput = elNode("input", {
          type: "text",
          id: "bmRuleKeywordInput",
          name: "ruleKeyword",
          className: "bm-input bm-flex-fill",
          placeholder: "网址或关键词（如 feishu.cn）",
          "aria-label": "网址或关键词",
          onkeydown: (e) => {
            if (isImeSafeEnter(e)) {
              e.preventDefault();
              submitRule();
            }
          }
        });
        const tagSelect = elNode(
          "select",
          {
            id: "bmRuleTagSelect",
            name: "ruleTagId",
            className: "bm-select",
            "aria-label": "自动贴入的标签",
            style: { width: "136px" }
          },
          store.tags.length > 0
            ? store.tags.map((t) => elNode("option", { value: t.id, text: t.name }))
            : elNode("option", { value: "", text: "请先新建标签" })
        );

        submitRule = () => {
          try {
            addAutoRule(store, { match: kwInput.value, tagId: tagSelect.value });
            scheduleSave();
            draw();
            notify(`已新增自动规则：包含「${kwInput.value.trim()}」`, "success");
          } catch (err) {
            notify(err.message || "添加规则失败", "error");
          }
        };

        const addRuleCard = elNode(
          "div",
          { className: "bm-sheet-card" },
          elNode("div", { className: "bm-sec-head", text: "添加按网站自动贴标规则（零等待、免额度）" }),
          elNode(
            "div",
            { className: "bm-inline-row" },
            kwInput,
            tagSelect,
            elNode("button", {
              type: "button",
              className: "bm-btn is-primary",
              text: "添加规则",
              onclick: submitRule
            })
          )
        );

        const ruleRows =
          store.autoRules.length > 0
            ? store.autoRules.map((r) => {
                const t = getTagById(store, r.tagId);
                return elNode(
                  "div",
                  { className: "bm-sheet-row is-compact" },
                  elNode(
                    "div",
                    { className: "bm-inline-row", style: { minWidth: "0" } },
                    elNode("span", { style: { fontSize: "12px" }, text: `网址包含「${r.match}」` }),
                    elNode("span", { className: "bm-muted-hint", text: "自动贴入" }),
                    t ? createTagPillButton(t, { selected: false }) : null
                  ),
                  elNode("button", {
                    type: "button",
                    className: "bm-op-btn is-del",
                    text: "删除",
                    onclick: () => {
                      deleteAutoRule(store, r.id);
                      scheduleSave();
                      draw();
                    }
                  })
                );
              })
            : [
                elNode("div", {
                  className: "bm-muted-hint",
                  style: { padding: "12px", textAlign: "center" },
                  text: "还没有自动规则，可在上方按网站域名添加一条"
                })
              ];

        const runRulesRow = elNode(
          "div",
          { className: "bm-sheet-row" },
          elNode("span", {
            className: "bm-muted-hint",
            text: "把上面规则马上跑一遍，自动补全现有书签标签"
          }),
          elNode("button", {
            type: "button",
            className: "bm-btn",
            text: "立即整理现有书签",
            onclick: () => {
              const snap = cloneSnapshot();
              const updated = applyAutoRulesToBookmarks(store);
              if (updated === 0) {
                notify("现有书签已全部符合规则", "info");
                return;
              }
              scheduleSave();
              renderSidebarAndPinned();
              applyFilter(false);
              notify(`已为 ${updated} 条书签自动补全标签`, "success", snap);
            }
          })
        );

        refs.modalBody.replaceChildren(
          topRow,
          addRuleCard,
          elNode("div", { className: "bm-stack" }, ruleRows),
          runRulesRow
        );
      }
    };

    draw();
    refs.modalFoot.replaceChildren(
      elNode("span", { text: "所有更改实时生效" }),
      elNode("button", {
        type: "button",
        className: "bm-btn is-primary",
        text: "完成",
        onclick: () => closeModal()
      })
    );
  }

  function openBatchTagModal() {
    const pickedIds = store.bookmarks
      .filter((b) => ui.picked.has(b.id) && !b.deletedAt)
      .map((b) => b.id);
    if (pickedIds.length === 0) return;

    const snap = cloneSnapshot();
    let changed = false;

    openModalSurface();
    refs.modalTitle.textContent = "为所选书签批量贴标签";
    refs.modalSub.textContent = "点选彩色标签即可加上或取消，也可把卡片直接拖到左侧标签上";

    const draw = () => {
      if (store.tags.length === 0) {
        refs.modalBody.replaceChildren(
          elNode(
            "div",
            { className: "bm-sheet-row" },
            elNode("span", { className: "bm-muted-hint", text: "还没有创建彩色标签" }),
            elNode("button", {
              type: "button",
              className: "bm-btn is-primary",
              text: "+ 新建标签",
              onclick: () =>
                openTagEditorModal(
                  null,
                  null,
                  () => openBatchTagModal(),
                  () => openBatchTagModal()
                )
            })
          )
        );
        return;
      }

      const targets = store.bookmarks.filter((b) => ui.picked.has(b.id) && !b.deletedAt);
      const wrap = elNode(
        "div",
        { className: "bm-pills-wrap" },
        store.tags.map((t) => {
          const hitCount = targets.filter((b) => b.tags.includes(t.id)).length;
          const allHave = targets.length > 0 && hitCount === targets.length;
          const partial = hitCount > 0 && hitCount < targets.length;
          const btn = createTagPillButton(t, {
            selected: allHave,
            partial,
            count: partial ? `${hitCount}/${targets.length}` : null
          });
          if (partial) {
            btn.title = `${t.name}（已贴 ${hitCount}/${targets.length} 条，点击补齐到全部所选）`;
          }
          btn.setAttribute("aria-pressed", allHave ? "true" : partial ? "mixed" : "false");
          btn.onclick = () => {
            changed = true;
            if (allHave) {
              removeTagFromBookmarks(store, pickedIds, t.id);
            } else {
              addTagToBookmarks(store, pickedIds, t.id);
            }
            scheduleSave();
            renderSidebarAndPinned();
            applyFilter(false);
            draw();
          };
          return btn;
        })
      );
      refs.modalBody.replaceChildren(wrap);
    };

    draw();
    refs.modalFoot.replaceChildren(
      elNode("span", { text: "随时可修改或取消" }),
      elNode("button", {
        type: "button",
        className: "bm-btn is-primary",
        text: "完成",
        onclick: () => {
          closeModal();
          if (changed) notify(`已更新 ${pickedIds.length} 条所选书签的标签`, "success", snap);
        }
      })
    );
  }

  function openPerfSettingsModal(returnToVaultArgs = null) {
    openModalSurface({
      onCancel: Array.isArray(returnToVaultArgs) ? () => openSafetyVault(...returnToVaultArgs) : null
    });
    refs.modalTitle.textContent = "零损耗与批量打开保护设置";
    refs.modalSub.textContent = "不预加载任何网页，不在后台测死链，切走或关页即零内存负担";

    const draw = () => {
      const seg = elNode(
        "div",
        { className: "bm-seg-group" },
        BATCH_SIZE_OPTIONS.map((num) =>
          elNode("button", {
            type: "button",
            className: `bm-seg-btn ${store.defaultBatchSize === num ? "is-active" : ""}`,
            text: `${num} 条`,
            onclick: () => {
              store.defaultBatchSize = num;
              scheduleSave();
              draw();
              notify(`默认分批数量已设为每次 ${num} 条`, "success");
            }
          })
        )
      );

      refs.modalBody.replaceChildren(
        elNode(
          "div",
          { className: "bm-sheet-row" },
          elNode(
            "div",
            {},
            elNode("div", { className: "bm-sec-head", text: "大组安全分批默认条数" }),
            elNode("div", {
              className: "bm-muted-hint",
              text: "超过 15 条时，每次推荐温和打开的数量"
            })
          ),
          seg
        )
      );
    };

    draw();
    refs.modalFoot.replaceChildren(
      elNode("span", { text: "单次分批错峰打开上限 20 条（防浏览器卡顿）· 单点不限" }),
      elNode("button", {
        type: "button",
        className: "bm-btn is-primary",
        text: returnToVaultArgs ? "返回" : "知道了",
        onclick: () => closeModal()
      })
    );
  }

  async function runSafeGroupOpenWithProgress(targetItems, { title, colorHex, collapseGroup, nextOffsetUpdater }) {
    if (!targetItems || targetItems.length === 0) return;

    const controller = new AbortController();
    activeOpenAbortController = controller;

    const progressBanner = elNode(
      "div",
      { className: "bm-progress-note" },
      elNode("span", { text: `正在后台错峰打开 0 / ${targetItems.length} 个网页（自动防卡顿）…` }),
      elNode("button", {
        type: "button",
        className: "bm-btn bm-btn-compact",
        text: "停止继续打开",
        onclick: () => controller.abort()
      })
    );
    const labelSpan = progressBanner.firstChild;

    refs.modalTitle.textContent = `正在安全打开「${title}」`;
    refs.modalSub.textContent = "逐个在后台错峰打开，你可以随时中断";
    refs.modalBody.replaceChildren(progressBanner);
    refs.modalFoot.replaceChildren(
      elNode("span", { text: collapseGroup ? "打开完成后将自动折叠收进 Chrome 标签组" : "后台打开中" }),
      elNode("button", {
        type: "button",
        className: "bm-btn",
        text: "收起并取消剩余",
        onclick: () => closeModal({ force: true })
      })
    );

    const res = await openBookmarkGroupSafely(targetItems, {
      title,
      colorHex,
      collapseGroup,
      delayMs: DEFAULT_OPEN_DELAY_MS,
      maxCap: HARD_MAX_BATCH_OPEN,
      signal: controller.signal,
      onProgress: ({ opened, total }) => {
        if (labelSpan) {
          labelSpan.textContent = `正在后台错峰打开 ${opened} / ${total} 个网页…`;
        }
      }
    });

    if (activeOpenAbortController === controller) {
      activeOpenAbortController = null;
    }

    if (typeof nextOffsetUpdater === "function" && res.openedCount > 0) {
      nextOffsetUpdater();
      scheduleSave();
    }

    closeModal({ force: true });

    if (res.aborted) {
      notify(`已中断，已安全打开前 ${res.openedCount} 个网页`, "info");
    } else if (res.collapsed) {
      notify(`已创建折叠标签组「${title}」（共 ${res.openedCount} 个网页）`, "success");
    } else {
      notify(`已安全错峰打开 ${res.openedCount} 个网页`, "success");
    }
  }

  function openSafetyVault(rawItems, title, scopeKey, accentColor = "#007AFF") {
    const items = (Array.isArray(rawItems) ? rawItems : []).filter((b) => !b.deletedAt);
    const total = items.length;
    if (total === 0) return;

    const tier = classifyOpenTier(total);
    openModalSurface();

    const collapseCheckbox = elNode("input", {
      type: "checkbox",
      id: "bmVaultCollapseGroup",
      name: "collapseGroup",
      checked: true
    });
    const collapseOption = elNode(
      "label",
      { className: "bm-checkbox-row", for: "bmVaultCollapseGroup" },
      collapseCheckbox,
      elNode("span", { text: "自动折叠为彩色标签组，后台逐个打开" })
    );

    if (tier === "safe") {
      refs.modalTitle.textContent = `确认打开「${title}」`;
      refs.modalSub.textContent = `共 ${total} 个网页，在安全范围内；打开前可临时取消不想看的那一条`;

      const checkedSet = new Set(items.map((b) => b.id));
      const goBtn = elNode("button", {
        type: "button",
        className: "bm-btn is-primary",
        text: `确认打开 ${total} 页`,
        onclick: () => {
          const chosen = items.filter((b) => checkedSet.has(b.id));
          runSafeGroupOpenWithProgress(chosen, {
            title,
            colorHex: accentColor,
            collapseGroup: collapseCheckbox.checked
          });
        }
      });

      const checkList = elNode(
        "div",
        { className: "bm-check-list" },
        items.map((b, idx) => {
          const itemInputId = `bmVaultItem_${b.id}`;
          const chk = elNode("input", {
            type: "checkbox",
            id: itemInputId,
            name: "vaultItems",
            checked: true,
            onchange: () => {
              if (chk.checked) checkedSet.add(b.id);
              else checkedSet.delete(b.id);
              goBtn.disabled = checkedSet.size === 0;
              goBtn.textContent = `确认打开 ${checkedSet.size} 页`;
            }
          });
          return elNode(
            "label",
            { className: "bm-check-item", for: itemInputId },
            elNode(
              "span",
              { className: "bm-check-item-left" },
              chk,
              elNode("span", { className: "bm-check-item-title", text: `${idx + 1}. ${b.title}` })
            ),
            elNode("span", { className: "bm-check-item-domain", text: b.domain })
          );
        })
      );

      refs.modalBody.replaceChildren(checkList, collapseOption);
      refs.modalFoot.replaceChildren(
        elNode("button", {
          type: "button",
          className: "bm-btn bm-link-btn",
          text: "性能保护设置",
          onclick: () => openPerfSettingsModal([items, title, scopeKey, accentColor])
        }),
        elNode(
          "div",
          { className: "bm-modal-actions" },
          elNode("button", { type: "button", className: "bm-btn", text: "取消", onclick: () => closeModal() }),
          goBtn
        )
      );
      return;
    }

    if (tier === "warn") {
      const step = Math.min(store.defaultBatchSize, total);
      refs.modalTitle.textContent = `即将同时打开 ${total} 个网页`;
      refs.modalSub.textContent = `同时打开会占用较多内存；推荐先开前 ${step} 条，也可以向右推开滑块错峰全开`;

      const sliceCard = elNode(
        "div",
        { className: "bm-slice-card" },
        elNode(
          "div",
          {},
          elNode("div", { className: "bm-sec-head is-green", text: `省内存推荐：先开前 ${step} 条` }),
          elNode("div", { className: "bm-muted-hint", text: "看完随时继续，其余保持 0 占用" })
        ),
        elNode("button", {
          type: "button",
          className: "bm-btn is-primary",
          text: `先开 ${step} 条`,
          onclick: () =>
            runSafeGroupOpenWithProgress(items.slice(0, step), {
              title,
              colorHex: accentColor,
              collapseGroup: collapseCheckbox.checked
            })
        })
      );

      const knob = elNode("button", {
        type: "button",
        className: "bm-slide-knob",
        text: "滑动",
        "aria-label": `滑动或按两下回车确认：错峰打开全部 ${total} 页`
      });
      const slideHint = elNode("span", {
        className: "bm-slide-hint",
        text: `向右滑动推开确认，错峰打开全部 ${total} 页`
      });
      const rail = elNode("div", { className: "bm-slide-rail" }, knob, slideHint);

      let dragging = false;
      let startX = 0;
      let curX = 0;
      let kbArmed = false;
      const maxX = () => Math.max(0, rail.clientWidth - knob.clientWidth - 8);
      const triggerWarnOpen = () => {
        runSafeGroupOpenWithProgress(items, {
          title,
          colorHex: accentColor,
          collapseGroup: collapseCheckbox.checked
        });
      };
      const disarmKb = () => {
        if (!kbArmed) return;
        kbArmed = false;
        knob.textContent = "滑动";
        slideHint.textContent = `向右滑动推开确认，错峰打开全部 ${total} 页`;
      };

      knob.addEventListener("pointerdown", (ev) => {
        disarmKb();
        dragging = true;
        startX = ev.clientX - curX;
        knob.setPointerCapture?.(ev.pointerId);
      });
      knob.addEventListener("pointermove", (ev) => {
        if (!dragging) return;
        const limit = maxX();
        curX = Math.max(0, Math.min(limit, ev.clientX - startX));
        knob.style.transform = `translateX(${curX}px)`;
        if (limit > 0 && curX >= limit - 6) {
          dragging = false;
          triggerWarnOpen();
        }
      });
      const resetKnob = () => {
        if (!dragging) return;
        dragging = false;
        curX = 0;
        knob.style.transition = "transform 180ms ease";
        knob.style.transform = "translateX(0px)";
        setTimeout(() => {
          knob.style.transition = "";
        }, 190);
      };
      knob.addEventListener("pointerup", resetKnob);
      knob.addEventListener("pointercancel", resetKnob);
      knob.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === "ArrowRight" || ev.key === " ") {
          ev.preventDefault();
          if (!kbArmed) {
            kbArmed = true;
            knob.textContent = "确认";
            slideHint.textContent = `再次按回车或 → 确认错峰打开全部 ${total} 页`;
            return;
          }
          triggerWarnOpen();
        } else if (ev.key === "ArrowLeft" || ev.key === "Escape") {
          if (kbArmed) {
            ev.stopPropagation();
            ev.preventDefault();
            disarmKb();
          }
        }
      });
      knob.addEventListener("blur", disarmKb);

      refs.modalBody.replaceChildren(sliceCard, collapseOption, rail);
      refs.modalFoot.replaceChildren(
        elNode("button", {
          type: "button",
          className: "bm-btn bm-link-btn",
          text: "性能保护设置",
          onclick: () => openPerfSettingsModal([items, title, scopeKey, accentColor])
        }),
        elNode("button", { type: "button", className: "bm-btn", text: "取消", onclick: () => closeModal() })
      );
      return;
    }

    const offset = store.batchOffsets[scopeKey] || 0;
    const batch = computeBatchSlice(items, offset, store.defaultBatchSize);
    const startNo = batch.startIndex + 1;
    const endNo = batch.endIndex;
    const nextStartNo = batch.nextOffset + 1;
    const checkedBatchIds = new Set(batch.slice.map((b) => b.id));

    refs.modalTitle.textContent = `已拦截全量打开（共 ${total} 条）`;
    refs.modalSub.textContent =
      "禁止一次性放出几十上百个网页以免卡死电脑；建议分批打开，或逐个单点打开";

    const sliceGoBtn = elNode("button", {
      type: "button",
      className: "bm-btn is-primary",
      text: `打开本批 ${batch.slice.length} 条`,
      onclick: () => {
        const chosen = batch.slice.filter((b) => checkedBatchIds.has(b.id));
        runSafeGroupOpenWithProgress(chosen, {
          title: `${title} · 第${batch.batchNo}批`,
          colorHex: accentColor,
          collapseGroup: collapseCheckbox.checked,
          nextOffsetUpdater: () => {
            store.batchOffsets[scopeKey] = batch.nextOffset;
          }
        });
      }
    });

    const sliceCard = elNode(
      "div",
      { className: "bm-slice-card" },
      elNode(
        "div",
        {},
        elNode("div", {
          className: "bm-sec-head is-green",
          text: `安全分批 · 第 ${batch.batchNo} / ${batch.totalBatches} 批（第 ${startNo}–${endNo} 条）`
        }),
        elNode("div", {
          className: "bm-muted-hint",
          text: `自动记住位置，下次从第 ${nextStartNo} 条接续`
        })
      ),
      sliceGoBtn
    );

    const checkList = elNode(
      "div",
      { className: "bm-check-list" },
      batch.slice.map((b, i) => {
        const itemInputId = `bmVaultItem_${b.id}`;
        const chk = elNode("input", {
          type: "checkbox",
          id: itemInputId,
          name: "vaultItems",
          checked: true,
          onchange: () => {
            if (chk.checked) checkedBatchIds.add(b.id);
            else checkedBatchIds.delete(b.id);
            sliceGoBtn.disabled = checkedBatchIds.size === 0;
            sliceGoBtn.textContent = `打开本批 ${checkedBatchIds.size} 条`;
          }
        });
        return elNode(
          "label",
          { className: "bm-check-item", for: itemInputId },
          elNode(
            "span",
            { className: "bm-check-item-left" },
            chk,
            elNode("span", { className: "bm-check-item-title", text: `${startNo + i}. ${b.title}` })
          ),
          elNode("span", { className: "bm-check-item-domain", text: b.domain })
        );
      })
    );

    const capSlice = items.slice(batch.startIndex, batch.startIndex + HARD_MAX_BATCH_OPEN);
    const capEndNo = batch.startIndex + capSlice.length;
    const directOpenBtn = elNode("button", {
      type: "button",
      className: "bm-btn is-primary",
      text: `分批错峰打开第 ${startNo}–${capEndNo} 条（上限 ${HARD_MAX_BATCH_OPEN} 条）`,
      onclick: () => {
        const nextCapOff = capEndNo >= total ? 0 : capEndNo;
        runSafeGroupOpenWithProgress(capSlice, {
          title: `${title} · 批量`,
          colorHex: accentColor,
          collapseGroup: collapseCheckbox.checked,
          nextOffsetUpdater: () => {
            store.batchOffsets[scopeKey] = nextCapOff;
          }
        });
      }
    });

    refs.modalBody.replaceChildren(sliceCard, collapseOption, checkList);
    refs.modalFoot.replaceChildren(
      elNode(
        "span",
        { className: "bm-inline-row" },
        elNode("button", {
          type: "button",
          className: "bm-btn bm-link-btn",
          text: "性能保护设置",
          onclick: () => openPerfSettingsModal([items, title, scopeKey, accentColor])
        }),
        batch.startIndex > 0
          ? elNode("button", {
              type: "button",
              className: "bm-btn bm-link-btn is-blue",
              text: "重置进度",
              onclick: () => {
                store.batchOffsets[scopeKey] = 0;
                scheduleSave();
                openSafetyVault(items, title, scopeKey, accentColor);
              }
            })
          : null
      ),
      elNode(
        "div",
        { className: "bm-modal-actions" },
        elNode("button", { type: "button", className: "bm-btn", text: "返回", onclick: () => closeModal() }),
        directOpenBtn
      )
    );
  }

  async function ensureInitialLoad() {
    if (loadedFromStorage) return;
    if (storage?.get) {
      const data = await storage.get(BOOKMARKS_STORAGE_KEY);
      if (data && data[BOOKMARKS_STORAGE_KEY]) {
        store = normalizeBookmarksState(data[BOOKMARKS_STORAGE_KEY]);
      }
    }
    loadedFromStorage = true;

    // Refresh old URL-deduplicated libraries on first visit, too.
    pendingChromeSync = true;
  }

  async function mount() {
    if (mounted) return;
    buildShellDom();
    mounted = true;
    await ensureInitialLoad();
    if (!mounted) return;
    if (pendingChromeSync && typeof chrome !== "undefined" && chrome?.bookmarks?.getTree) {
      pendingChromeSync = false;
      await performChromeSync({ folderNamesToTags: false });
      if (!mounted) return;
    }

    if (!resizeObserver && typeof ResizeObserver === "function" && refs?.scrollArea) {
      let lastWidth = 0;
      resizeObserver = new ResizeObserver((entries) => {
        if (!mounted) return;
        const w = entries[0]?.contentRect?.width || 0;
        if (Math.abs(w - lastWidth) >= 2) {
          lastWidth = w;
          renderSidebarAndPinned();
          renderItems();
        }
      });
      resizeObserver.observe(refs.scrollArea);
    }

    if (!themeObserver && typeof MutationObserver === "function") {
      themeObserver = new MutationObserver(() => {
        if (!mounted) return;
        renderSidebarAndPinned();
        renderScopeBar();
        renderItems();
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"]
      });
    }

    renderAll();
  }

  function unmount() {
    if (!mounted) return;
    mounted = false;
    closeModal({ force: true });
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
    if (scrollRaf) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
    resizeObserver?.disconnect();
    resizeObserver = null;
    themeObserver?.disconnect();
    themeObserver = null;
    flushSave();

    ui.inlineTagId = null;
    ui.picked.clear();
    ui.filtered = [];
    if (refs) {
      refs.layer.replaceChildren();
      refs.sideScroll.replaceChildren();
      refs.pinnedStrip.replaceChildren();
      refs.scopeLeft.replaceChildren();
      syncDock();
    }
  }

  function handleEscape() {
    if (!mounted) return false;
    if (refs?.mask?.classList.contains("is-open")) {
      closeModal();
      return true;
    }
    if (ui.inlineTagId) {
      ui.inlineTagId = null;
      applyFilter(false);
      return true;
    }
    if (ui.mobileSidebarOpen) {
      closeMobileSidebarIfOpen();
      return true;
    }
    if (ui.search) {
      ui.search = "";
      if (refs?.searchInput) refs.searchInput.value = "";
      applyFilter(true);
      return true;
    }
    return false;
  }

  function focusSearch() {
    if (!mounted || !refs?.searchInput) return;
    if (refs.mask.classList.contains("is-open")) return;
    refs.searchInput.focus();
    refs.searchInput.select();
  }

  function markExternalSyncPending() {
    pendingChromeSync = true;
  }

  return {
    mount,
    unmount,
    handleEscape,
    focusSearch,
    flushSave,
    markExternalSyncPending,
    openImportExportModal,
    scanBookmarks: () => performChromeSync({ folderNamesToTags: false }),
    async getTagNames() {
      await ensureInitialLoad();
      return store.tags.map(t => t.name);
    },
    isMounted: () => mounted,
    hasOpenModal: () => Boolean(mounted && refs?.mask?.classList.contains("is-open"))
  };
}
