/**
 * 灵动岛视觉标注与学习提炼器 (Annotator)
 * macOS Dynamic Island 流体弹簧动效 + DOM 元素相对锚定 + 实时可二次调整选区 + 最低性能架构：
 * 1. 统一指向上方手指指针（无抓手切换、无冗余拖动文字提示），点击按钮直接切换，再点即取消（无多余退出条）
 * 2. 按钮提示优雅集成至按钮悬停轻量气泡
 * 3. 画框/点选/划词弹出编辑窗时，实时保留可拖拽移动与 8 向调整大小的翡翠绿选区框，保存自动同步清单与导出
 * 4. DOM 相对锚定防分屏漂移 + 三大意图（修改/提炼/提问）+ 按需挂载零开销
 */
(function (global) {
  'use strict';

  if (global.__ANNOTATOR_INSTANCE__) {
    return;
  }

  const INTENTS = [
    {
      id: 'modify',
      label: '修改',
      placeholder: '描述要怎么修改（如：间距调成 16px、颜色改成主蓝）...',
      hint: '生成带 CSS 选择器与坐标的改代码指令'
    },
    {
      id: 'extract',
      label: '提炼',
      placeholder: '备注想提炼的设计点（留空也可直接保存提取到的样式规范）...',
      hint: '自动提取字体、字号、圆角、色值与间距规范'
    },
    {
      id: 'ask',
      label: '提问',
      placeholder: '写下你的疑问（如：这里的设计逻辑或术语怎么理解？）...',
      hint: '整理选中内容与上下文，方便直接向 AI 提问梳理'
    }
  ];

  const EXPORT_LEVELS = { compact: '精简', standard: '标准', forensic: '完整' };
  const MODE_LABELS = { idle: '浏览', element: '点选', region: '框选', text: '划词' };

  /**
   * 轻量纯 DOM 构建辅助函数（不使用 innerHTML，100% 兼容 Google/GitHub 等严格 TrustedTypes CSP 站点）
   */
  function dom(tag, props = null, ...children) {
    const node = document.createElement(tag);
    if (props) {
      Object.entries(props).forEach(([k, v]) => {
        if (v === null || v === undefined) return;
        if (k === 'className') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'style') node.style.cssText = v;
        else if (k.startsWith('data-')) node.setAttribute(k, String(v));
        else node[k] = v;
      });
    }
    children.flat().forEach((ch) => {
      if (ch === null || ch === undefined || ch === false) return;
      node.appendChild(typeof ch === 'string' || typeof ch === 'number' ? document.createTextNode(String(ch)) : ch);
    });
    return node;
  }

  function safeStorageGet(key, fallback = null) {
    try {
      return localStorage.getItem(key);
    } catch {
      return fallback;
    }
  }

  function safeStorageSet(key, val) {
    try {
      localStorage.setItem(key, val);
    } catch (err) {
      console.warn('[Annotator] 本地存储写入受限:', err);
    }
  }

  function safeStorageRemove(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      // 忽略沙箱页面存储受限异常
    }
  }

  function escapeCssIdent(val) {
    if (global.CSS && typeof global.CSS.escape === 'function') {
      return global.CSS.escape(String(val));
    }
    return String(val).replace(/([^\w-])/g, '\\$1');
  }

  function escapeAttrVal(val) {
    return String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function buildCssSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) return `#${escapeCssIdent(el.id)}`;

    const testId = el.getAttribute('data-testid') || el.getAttribute('data-node-id');
    if (testId) {
      const attrName = el.hasAttribute('data-testid') ? 'data-testid' : 'data-node-id';
      return `[${attrName}="${escapeAttrVal(testId)}"]`;
    }

    const parts = [];
    let current = el;
    let depth = 0;
    // shortcut: 限制 5 层父级选择器以保持可读性；超深无特征 DOM 可能命中首个匹配项
    while (current && current.nodeType === 1 && current !== document.body && depth < 5) {
      let selector = current.tagName.toLowerCase();
      if (current.id) {
        parts.unshift(`#${escapeCssIdent(current.id)}`);
        break;
      }
      const clsList = Array.from(current.classList || []).filter(
        (c) => c && !c.startsWith('uva-') && !c.startsWith('is-')
      );
      if (clsList.length > 0) {
        selector += `.${clsList.slice(0, 2).map((c) => escapeCssIdent(c)).join('.')}`;
      }
      const parent = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((ch) => ch.tagName === current.tagName);
        if (siblings.length > 1) {
          selector += `:nth-of-type(${siblings.indexOf(current) + 1})`;
        }
      }
      parts.unshift(selector);
      current = parent;
      depth += 1;
    }
    return parts.join(' > ');
  }

  function extractElementContext(el) {
    if (!el || el.nodeType !== 1) {
      return {
        selector: '',
        tagName: '',
        targetName: '自定义画布区域',
        styles: {},
        svgSummary: '',
        htmlSnippet: '',
        elRect: null
      };
    }

    const cs = global.getComputedStyle(el);
    const styles = {
      fontFamily: cs.fontFamily.split(',')[0].replace(/['"]/g, '').trim(),
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      color: cs.color,
      backgroundColor: cs.backgroundColor,
      padding: cs.padding,
      margin: cs.margin,
      borderRadius: cs.borderRadius,
      boxShadow: cs.boxShadow === 'none' ? '' : cs.boxShadow,
      gap: cs.gap
    };

    let svgSummary = '';
    const svgPath = el.tagName.toLowerCase() === 'path' ? el : el.querySelector && el.querySelector('path');
    if (svgPath) {
      const d = svgPath.getAttribute('d') || '';
      const sw = svgPath.getAttribute('stroke-width') || '';
      svgSummary = `SVG path d="${d.slice(0, 120)}${d.length > 120 ? '...' : ''}"${sw ? ` stroke-width=${sw}` : ''}`;
    }

    const nodeLabel = el.dataset && el.dataset.nodeLabel;
    const rawText = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
    let targetName = '';
    if (nodeLabel) {
      targetName = `节点：${nodeLabel}`;
    } else if (rawText) {
      targetName = `<${el.tagName.toLowerCase()}>「${rawText.slice(0, 26)}${rawText.length > 26 ? '…' : ''}」`;
    } else {
      targetName = `<${el.tagName.toLowerCase()}> ${buildCssSelector(el).slice(0, 34)}`;
    }

    const r = el.getBoundingClientRect();
    const outer = (el.outerHTML || '').replace(/\s+/g, ' ').trim();
    return {
      selector: buildCssSelector(el),
      tagName: el.tagName.toLowerCase(),
      targetName,
      styles,
      svgSummary,
      htmlSnippet: outer.slice(0, 240) + (outer.length > 240 ? '…' : ''),
      elRect: {
        x: r.left + global.scrollX,
        y: r.top + global.scrollY,
        w: r.width,
        h: r.height
      }
    };
  }

  class AnnotatorApp {
    constructor(options = {}) {
      const pathKey = global.location ? `${global.location.pathname || ''}${global.location.search || ''}` : 'default';
      this.storageKey = options.storageKey || `annotator_items::${pathKey || 'default'}`;
      this.posStorageKey = 'annotator_island_pos_v1';
      this.exportLevel = 'standard';
      this.mode = 'idle';
      this.isVisible = true;
      this.isFrozen = false;
      this.isDrawerOpen = false;
      this.isExpanded = false;
      this.activeId = null;
      this.editingId = null;
      this.pendingPayload = null;
      this.dragRect = null;
      this.activeBoxDrag = null;
      this.customPos = null;
      this._suppressNextClick = false;
      this._hoverRaf = 0;
      this._dragRaf = 0;
      this._boxRaf = 0;
      this._resizeRaf = 0;

      this.annotations = this._load();

      this._onElementMouseMove = this._handleElementMouseMove.bind(this);
      this._onRegionMouseMove = this._handleRegionMouseMove.bind(this);
      this._onCaptureMouseUp = this._handleCaptureMouseUp.bind(this);
      this._onActiveBoxMove = this._handleActiveBoxMove.bind(this);
      this._onActiveBoxUp = this._handleActiveBoxUp.bind(this);

      this._createPageOverlay();
      this._createShadowHost();
      this._bindCoreEvents();
      this.renderAll();
    }

    _load() {
      try {
        const parsed = JSON.parse(safeStorageGet(this.storageKey, '[]') || '[]');
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(
          (it) => it && typeof it === 'object' && it.id && Number.isFinite(Number(it.x)) && Number.isFinite(Number(it.y))
        );
      } catch {
        return [];
      }
    }

    _save() {
      safeStorageSet(this.storageKey, JSON.stringify(this.annotations));
      this.renderAll();
    }

    _createPageOverlay() {
      const style = document.createElement('style');
      style.id = 'uva-host-overlay-style';
      style.textContent = `
        .uva-overlay {
          position: absolute;
          top: 0; left: 0;
          pointer-events: none;
          z-index: 2147483640;
          contain: layout style;
        }
        .uva-overlay.is-capturing { pointer-events: auto; cursor: crosshair; }
        .uva-overlay.is-element-mode { cursor: pointer; }
        .uva-hover-box {
          position: absolute;
          border: 1.5px solid #0A84FF;
          background: rgba(10, 132, 255, 0.08);
          border-radius: 6px;
          pointer-events: none;
          display: none;
          box-sizing: border-box;
          will-change: left, top, width, height;
        }
        .uva-hover-badge {
          position: absolute;
          left: 0;
          top: -23px;
          background: rgba(28, 28, 30, 0.9);
          color: #FFFFFF;
          font-family: 'SF Mono', ui-monospace, Menlo, monospace;
          font-size: 10.5px;
          padding: 2px 8px;
          border-radius: 6px;
          white-space: nowrap;
        }
        .uva-draft-box {
          position: absolute;
          border: 1.5px dashed #30D158;
          background: rgba(48, 209, 88, 0.12);
          border-radius: 6px;
          pointer-events: none;
          display: none;
          box-sizing: border-box;
        }
        .uva-draft-dim {
          position: absolute;
          right: 0;
          bottom: -23px;
          background: #30D158;
          color: #052E16;
          font-family: 'SF Mono', ui-monospace, Menlo, monospace;
          font-size: 10.5px;
          font-weight: 700;
          padding: 2px 7px;
          border-radius: 6px;
          white-space: nowrap;
          box-shadow: 0 2px 8px rgba(48, 209, 88, 0.35);
        }
        /* 弹出批注编辑窗时的可移动/8向缩放实时选区框 */
        .uva-active-box {
          position: absolute;
          border: 2px solid #30D158;
          background: rgba(48, 209, 88, 0.12);
          border-radius: 6px;
          pointer-events: auto;
          cursor: move;
          display: none;
          box-sizing: border-box;
          box-shadow: 0 0 0 3px rgba(48, 209, 88, 0.22);
          z-index: 2147483642;
        }
        .uva-active-dim {
          position: absolute;
          left: 0;
          top: -22px;
          background: #30D158;
          color: #052E16;
          font-family: 'SF Mono', ui-monospace, Menlo, monospace;
          font-size: 10.5px;
          font-weight: 700;
          padding: 2px 7px;
          border-radius: 5px;
          white-space: nowrap;
          pointer-events: none;
        }
        .uva-handle {
          position: absolute;
          width: 9px;
          height: 9px;
          background: #FFFFFF;
          border: 1.5px solid #30D158;
          border-radius: 2px;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
        }
        .uva-handle[data-dir="nw"] { left: -5px; top: -5px; cursor: nwse-resize; }
        .uva-handle[data-dir="n"]  { left: calc(50% - 4.5px); top: -5px; cursor: ns-resize; }
        .uva-handle[data-dir="ne"] { right: -5px; top: -5px; cursor: nesw-resize; }
        .uva-handle[data-dir="e"]  { right: -5px; top: calc(50% - 4.5px); cursor: ew-resize; }
        .uva-handle[data-dir="se"] { right: -5px; bottom: -5px; cursor: nwse-resize; }
        .uva-handle[data-dir="s"]  { left: calc(50% - 4.5px); bottom: -5px; cursor: ns-resize; }
        .uva-handle[data-dir="sw"] { left: -5px; bottom: -5px; cursor: nesw-resize; }
        .uva-handle[data-dir="w"]  { left: -5px; top: calc(50% - 4.5px); cursor: ew-resize; }

        .uva-pin-box {
          position: absolute;
          border: 1.5px dashed #30D158;
          background: rgba(48, 209, 88, 0.06);
          border-radius: 6px;
          pointer-events: auto;
          cursor: pointer;
          box-sizing: border-box;
          transition: background-color 0.15s ease, box-shadow 0.15s ease;
        }
        .uva-pin-box:hover {
          background: rgba(48, 209, 88, 0.14);
          box-shadow: 0 0 0 3px rgba(48, 209, 88, 0.2);
        }
        /* 清单选中/定位时：切换为醒目淡粉（Apple Rose Pink），快速区分对应批注框 */
        .uva-pin-box.is-active {
          border: 2px dashed #FF375F;
          background: rgba(255, 55, 95, 0.14);
          box-shadow: 0 0 0 4px rgba(255, 55, 95, 0.22);
          z-index: 2147483641;
        }
        .uva-pin-box.is-active .uva-pin-num {
          background: #FF375F;
          color: #FFFFFF;
          box-shadow: 0 2px 8px rgba(255, 55, 95, 0.45);
        }
        .uva-pin-box.is-done {
          border-color: #8E8E93;
          background: rgba(142, 142, 147, 0.05);
          opacity: 0.52;
        }
        .uva-pin-box.is-editing-hidden {
          display: none;
        }
        .uva-pin-num {
          position: absolute;
          top: -10px; left: -10px;
          width: 20px; height: 20px;
          border-radius: 50%;
          background: #30D158;
          color: #052E16;
          font-size: 10.5px; font-weight: 700;
          display: flex; align-items: center; justify-content: center;
          line-height: 1;
          border: 2px solid #FFFFFF;
          box-shadow: 0 2px 8px rgba(48, 209, 88, 0.45);
          font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif;
        }
        .uva-pin-box.is-done .uva-pin-num {
          background: #8E8E93;
          color: #FFFFFF;
          box-shadow: 0 2px 5px rgba(142, 142, 147, 0.25);
        }
        .uva-freeze-all *, .uva-freeze-all *::before, .uva-freeze-all *::after {
          animation-play-state: paused !important;
          transition: none !important;
        }
      `;
      (document.head || document.documentElement).appendChild(style);

      this.overlay = document.createElement('div');
      this.overlay.className = 'uva-overlay';

      this.hoverBox = document.createElement('div');
      this.hoverBox.className = 'uva-hover-box';
      this.hoverBadge = document.createElement('span');
      this.hoverBadge.className = 'uva-hover-badge';
      this.hoverBox.appendChild(this.hoverBadge);

      this.draftBox = document.createElement('div');
      this.draftBox.className = 'uva-draft-box';
      this.draftDim = document.createElement('span');
      this.draftDim.className = 'uva-draft-dim';
      this.draftBox.appendChild(this.draftDim);

      // 实时可调整/移动的活跃选区框
      this.activeBox = document.createElement('div');
      this.activeBox.className = 'uva-active-box';
      this.activeDim = document.createElement('span');
      this.activeDim.className = 'uva-active-dim';
      this.activeBox.appendChild(this.activeDim);
      ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].forEach((dir) => {
        const h = document.createElement('span');
        h.className = 'uva-handle';
        h.dataset.dir = dir;
        this.activeBox.appendChild(h);
      });

      this.overlay.appendChild(this.hoverBox);
      this.overlay.appendChild(this.draftBox);
      this.overlay.appendChild(this.activeBox);
      (document.body || document.documentElement).appendChild(this.overlay);
    }

    _createShadowHost() {
      this.host = document.createElement('div');
      this.host.id = 'ui-visual-annotator-root';
      this.host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
      this.shadow = this.host.attachShadow({ mode: 'open' });

      const styleEl = document.createElement('style');
      styleEl.textContent = `
          * {
            box-sizing: border-box;
            font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'SF Pro Display', 'PingFang SC', 'Helvetica Neue', sans-serif;
            -webkit-font-smoothing: antialiased;
            -moz-osx-font-smoothing: grayscale;
          }

          @keyframes islandSpringIn {
            0% { opacity: 0; transform: scale(0.95); }
            100% { opacity: 1; transform: scale(1); }
          }
          @keyframes badgeBump {
            0% { transform: scale(1); }
            45% { transform: scale(1.22); }
            100% { transform: scale(1); }
          }
          @keyframes dotPulse {
            0%, 100% { box-shadow: 0 0 0 0 rgba(48, 209, 88, 0.55); }
            50% { box-shadow: 0 0 0 4px rgba(48, 209, 88, 0); }
          }

          .island-anchor {
            position: fixed;
            top: 12px;
            left: 50%;
            transform: translateX(-50%);
            pointer-events: auto;
            display: flex;
            flex-direction: column;
            align-items: center;
            will-change: left, top;
          }
          .island-anchor.is-returning {
            transition: left 0.34s cubic-bezier(0.32, 0.72, 0, 1), top 0.34s cubic-bezier(0.32, 0.72, 0, 1);
          }

          /* 整颗灵动岛统一为手指向上指针，无抓手切换与多余悬停文字 */
          .island {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 2px;
            height: 34px;
            padding: 0 5px;
            border-radius: 999px;
            background: rgba(24, 24, 27, 0.9);
            backdrop-filter: blur(6px);
            -webkit-backdrop-filter: blur(6px);
            color: #F5F5F7;
            border: 0.5px solid rgba(255, 255, 255, 0.16);
            box-shadow: 0 10px 30px rgba(0, 0, 0, 0.22), inset 0 0.5px 0 rgba(255, 255, 255, 0.18);
            user-select: none;
            cursor: pointer;
            transition: box-shadow 0.24s ease, transform 0.3s cubic-bezier(0.32, 0.72, 0, 1);
          }
          .island.is-dragging {
            cursor: pointer;
            transform: scale(1.025);
            box-shadow: 0 16px 38px rgba(0, 0, 0, 0.28), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
          }

          /* 收缩态：1fr auto 1fr 对称网格，数字紧贴文字左侧(5px)，右侧自然留出等宽平衡空间，确保「视觉批注」在灵动岛内绝对居中 */
          .cap-expand-btn {
            position: relative;
            border: none;
            background: transparent;
            color: rgba(245, 245, 247, 0.95);
            font-size: 12.5px;
            font-weight: 500;
            letter-spacing: 0;
            line-height: 1;
            height: 26px;
            padding: 0 12px;
            border-radius: 999px;
            cursor: pointer;
            display: grid;
            grid-template-columns: 1fr auto 1fr;
            align-items: center;
            gap: 0;
            white-space: nowrap;
            animation: islandSpringIn 0.26s cubic-bezier(0.32, 0.72, 0, 1);
            transition: background-color 0.16s ease, color 0.16s ease;
          }
          .cap-expand-btn:hover { background: rgba(255, 255, 255, 0.1); color: #FFFFFF; }
          .cap-expand-left {
            justify-self: end;
            display: inline-flex;
            align-items: center;
            padding-right: 5px;
          }
          .cap-expand-btn > .lbl {
            justify-self: center;
            display: inline-flex;
            align-items: center;
            line-height: 1;
          }
          .cap-expand-right {
            justify-self: start;
            display: inline-flex;
            align-items: center;
            padding-left: 5px;
          }

          .cap-btn {
            position: relative;
            border: none;
            background: transparent;
            color: rgba(245, 245, 247, 0.9);
            font-size: 12.5px;
            font-weight: 500;
            letter-spacing: 0;
            line-height: 1;
            height: 26px;
            padding: 0 10px;
            border-radius: 999px;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 6px;
            white-space: nowrap;
            transition: background-color 0.16s ease, color 0.16s ease, transform 0.12s ease, box-shadow 0.2s ease, border-color 0.2s ease;
          }
          .cap-btn > span.lbl {
            display: inline-flex;
            align-items: center;
            line-height: 1;
          }
          .cap-btn:hover { background: rgba(255, 255, 255, 0.12); color: #FFFFFF; }
          .cap-btn:active { transform: scale(0.94); }
          .cap-btn:active::after,
          .island.is-dragging [data-tip]::after {
            opacity: 0 !important;
            transition-delay: 0s !important;
          }
          .cap-btn.is-active { background: #0A84FF; color: #FFFFFF; font-weight: 600; }
          .cap-btn.is-active-green {
            background: #30D158;
            color: #052E16;
            font-weight: 600;
            box-shadow: 0 0 12px rgba(48, 209, 88, 0.42);
          }
          .cap-btn.is-warn { background: #FF9F0A; color: #1C1C1E; font-weight: 600; }

          /* 按钮悬停苹果液态玻璃 (Liquid Glass) 轻提示：0.9s 停顿后浮现，通透折射质感不抢灵动岛焦点 */
          [data-tip]::after {
            content: attr(data-tip);
            position: absolute;
            top: calc(100% + 10px);
            left: 50%;
            transform: translateX(-50%) translateY(-4px) scale(0.97);
            background: linear-gradient(180deg, rgba(255, 255, 255, 0.68) 0%, rgba(241, 245, 249, 0.52) 100%);
            backdrop-filter: blur(6px);
            -webkit-backdrop-filter: blur(6px);
            color: rgba(15, 23, 42, 0.88);
            text-shadow: 0 0.5px 0 rgba(255, 255, 255, 0.75);
            font-size: 11px;
            font-weight: 500;
            letter-spacing: 0;
            line-height: 1.2;
            padding: 5px 10px;
            border-radius: 9px;
            border: 0.5px solid rgba(255, 255, 255, 0.75);
            box-shadow:
              0 8px 24px rgba(15, 23, 42, 0.1),
              0 1px 3px rgba(15, 23, 42, 0.06),
              inset 0 1px 0 rgba(255, 255, 255, 0.9),
              inset 0 -0.5px 0 rgba(15, 23, 42, 0.08);
            white-space: nowrap;
            pointer-events: none;
            opacity: 0;
            transition: opacity 0.14s ease 0s, transform 0.14s ease 0s;
            z-index: 10;
          }
          [data-tip]:hover::after {
            opacity: 1;
            transform: translateX(-50%) translateY(0) scale(1);
            transition: opacity 0.22s cubic-bezier(0.32, 0.72, 0, 1) 0.9s, transform 0.22s cubic-bezier(0.32, 0.72, 0, 1) 0.9s;
          }

          /* 语义状态灯：闲置时宽度与外边距均为0不占空间，激活时丝滑扩开，体现灵动岛自适应伸缩美学 */
          .cap-status-dot {
            width: 0;
            height: 6px;
            margin-left: 0;
            margin-right: 0;
            border-radius: 50%;
            flex-shrink: 0;
            opacity: 0;
            transform: scale(0.4);
            transition: width 0.26s cubic-bezier(0.32, 0.72, 0, 1), margin 0.26s cubic-bezier(0.32, 0.72, 0, 1), opacity 0.2s ease, transform 0.26s cubic-bezier(0.32, 0.72, 0, 1);
          }
          .cap-collapse-btn .cap-status-dot.state-green,
          .cap-collapse-btn .cap-status-dot.state-blue,
          .cap-collapse-btn .cap-status-dot.state-orange {
            margin-right: 6px;
          }
          .cap-status-dot.state-green {
            width: 6px;
            opacity: 1;
            transform: scale(1);
            background: #30D158;
            animation: dotPulse 1.8s infinite ease-in-out;
          }
          .cap-status-dot.state-blue {
            width: 6px;
            opacity: 1;
            transform: scale(1);
            background: #0A84FF;
            box-shadow: 0 0 6px rgba(10, 132, 255, 0.8);
          }
          .cap-status-dot.state-orange {
            width: 6px;
            opacity: 1;
            transform: scale(1);
            background: #FF9F0A;
            box-shadow: 0 0 6px rgba(255, 159, 10, 0.8);
          }

          .cap-collapse-btn {
            background: rgba(255, 255, 255, 0.14);
            color: #FFFFFF;
            border: 0.5px solid rgba(255, 255, 255, 0.18);
            gap: 0;
          }
          .cap-collapse-btn:hover { background: rgba(255, 255, 255, 0.24); }

          /* 无背景球极简纯数字：恢复与苹果文字完全一致的 12.5px 字号与同源字体栈，上下基线严格齐平 */
          .cap-badge {
            font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'SF Pro Display', 'PingFang SC', 'Helvetica Neue', sans-serif;
            font-variant-numeric: tabular-nums;
            background: transparent;
            color: #30D158;
            font-size: 12.5px;
            font-weight: 700;
            letter-spacing: 0;
            line-height: 1;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
            transition: color 0.2s ease, opacity 0.2s ease;
          }
          .cap-badge.is-zero {
            color: rgba(245, 245, 247, 0.45);
            font-weight: 600;
          }
          .cap-badge.is-bump {
            animation: badgeBump 0.28s cubic-bezier(0.32, 0.72, 0, 1);
          }
          .cap-btn-drawer {
            gap: 0;
          }
          .cap-btn-drawer .cap-badge {
            margin-right: 5px;
          }

          .cap-divider {
            width: 0.5px;
            height: 14px;
            background: rgba(255, 255, 255, 0.16);
            margin: 0 2px;
            flex-shrink: 0;
          }

          .cap-group {
            display: inline-flex;
            align-items: center;
            gap: 2px;
            animation: islandSpringIn 0.22s cubic-bezier(0.32, 0.72, 0, 1);
          }
          .is-hidden { display: none !important; }

          .popover {
            position: fixed;
            width: 332px;
            max-width: calc(100vw - 24px);
            max-height: calc(100vh - 72px);
            overflow-y: auto;
            pointer-events: none;
            visibility: hidden;
            opacity: 0;
            transform: translateY(-6px) scale(0.96);
            background: rgba(255, 255, 255, 0.94);
            backdrop-filter: blur(6px);
            -webkit-backdrop-filter: blur(6px);
            color: #1D1D1F;
            border: 0.5px solid rgba(0, 0, 0, 0.12);
            border-radius: 14px;
            padding: 14px;
            box-shadow: 0 18px 48px rgba(0, 0, 0, 0.16);
            transition: opacity 0.16s cubic-bezier(0.32, 0.72, 0, 1), transform 0.18s cubic-bezier(0.32, 0.72, 0, 1), visibility 0s linear 0.18s;
          }
          .popover.show {
            pointer-events: auto;
            visibility: visible;
            opacity: 1;
            transform: translateY(0) scale(1);
            transition: opacity 0.18s cubic-bezier(0.32, 0.72, 0, 1), transform 0.22s cubic-bezier(0.32, 0.72, 0, 1), visibility 0s;
          }
          .pop-meta {
            font-size: 11.5px;
            line-height: 1.48;
            color: #6E6E73;
            background: rgba(118, 118, 128, 0.08);
            border-radius: 8px;
            padding: 8px 10px;
            margin-bottom: 10px;
            word-break: break-all;
          }
          .pop-meta strong { color: #1D1D1F; font-weight: 600; }
          .pop-meta code { font-family: 'SF Mono', ui-monospace, Menlo, monospace; font-size: 10.5px; color: #007AFF; }

          .intent-header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 6px;
            font-size: 11px;
            color: #6E6E73;
          }
          .segmented {
            display: grid;
            grid-template-columns: repeat(3, 1fr);
            gap: 2px;
            background: rgba(118, 118, 128, 0.12);
            padding: 2px;
            border-radius: 8px;
            margin-bottom: 8px;
          }
          .seg-btn {
            border: none;
            background: transparent;
            color: #3A3A3C;
            font-size: 12px;
            font-weight: 500;
            padding: 5px 0;
            border-radius: 6px;
            cursor: pointer;
            transition: background-color 0.14s ease, color 0.14s ease, box-shadow 0.14s ease;
          }
          .seg-btn.is-picked {
            background: #FFFFFF;
            color: #1D1D1F;
            font-weight: 600;
            box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
          }

          .extract-preview {
            display: none;
            background: rgba(48, 209, 88, 0.08);
            border: 0.5px solid rgba(48, 209, 88, 0.35);
            border-radius: 8px;
            padding: 7px 9px;
            margin-bottom: 8px;
            font-family: 'SF Mono', ui-monospace, Menlo, monospace;
            font-size: 10.5px;
            color: #15803D;
            line-height: 1.5;
          }
          .extract-preview.show { display: block; }

          .pop-input {
            width: 100%;
            min-height: 70px;
            border: 0.5px solid rgba(0, 0, 0, 0.16);
            border-radius: 9px;
            background: rgba(255, 255, 255, 0.9);
            padding: 8px 10px;
            font-size: 12.5px;
            line-height: 1.48;
            color: #1D1D1F;
            resize: vertical;
            margin-bottom: 10px;
          }
          .pop-input:focus { outline: none; border-color: #30D158; box-shadow: 0 0 0 3px rgba(48, 209, 88, 0.22); }
          .pop-footer { display: flex; justify-content: space-between; align-items: center; }
          .pop-hint { font-size: 11px; color: #8E8E93; }
          .btn {
            font-size: 12px;
            font-weight: 500;
            padding: 5px 12px;
            border-radius: 7px;
            border: 0.5px solid rgba(0, 0, 0, 0.12);
            background: rgba(255, 255, 255, 0.9);
            color: #1D1D1F;
            cursor: pointer;
          }
          .btn:hover { background: #F2F2F7; }
          .btn-primary { background: #30D158; border-color: #30D158; color: #052E16; font-weight: 600; }
          .btn-primary:hover { background: #28CD41; }
          .btn-danger-soft {
            background: rgba(255, 59, 48, 0.1);
            border-color: rgba(255, 59, 48, 0.28);
            color: #D70015;
          }
          .btn-danger-soft:hover { background: rgba(255, 59, 48, 0.18); }
          .btn-danger-solid {
            background: #FF3B30;
            border-color: #FF3B30;
            color: #FFFFFF;
            font-weight: 600;
          }
          .btn-danger-solid:hover { background: #E02E24; }

          .drawer {
            position: fixed;
            top: 58px;
            left: 50%;
            --drawer-tx: -50%;
            transform: translate3d(var(--drawer-tx), -6px, 0) scale(0.97);
            width: 360px;
            max-width: calc(100vw - 24px);
            max-height: 68vh;
            pointer-events: none;
            visibility: hidden;
            opacity: 0;
            background: rgba(255, 255, 255, 0.94);
            backdrop-filter: blur(6px);
            -webkit-backdrop-filter: blur(6px);
            border: 0.5px solid rgba(0, 0, 0, 0.12);
            border-radius: 14px;
            box-shadow: 0 20px 54px rgba(0, 0, 0, 0.18);
            display: flex;
            flex-direction: column;
            overflow: hidden;
            color: #1D1D1F;
            transition: opacity 0.16s cubic-bezier(0.32, 0.72, 0, 1), transform 0.2s cubic-bezier(0.32, 0.72, 0, 1), visibility 0s linear 0.2s;
          }
          .drawer.show {
            pointer-events: auto;
            visibility: visible;
            opacity: 1;
            transform: translate3d(var(--drawer-tx), 0, 0) scale(1);
            transition: opacity 0.18s cubic-bezier(0.32, 0.72, 0, 1), transform 0.24s cubic-bezier(0.32, 0.72, 0, 1), visibility 0s;
          }
          .drawer-head {
            padding: 12px 14px;
            border-bottom: 0.5px solid rgba(0, 0, 0, 0.08);
            display: flex;
            justify-content: space-between;
            align-items: center;
            font-size: 13px;
            font-weight: 600;
          }
          .drawer-bar {
            padding: 8px 14px;
            background: rgba(118, 118, 128, 0.06);
            border-bottom: 0.5px solid rgba(0, 0, 0, 0.08);
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 8px;
            font-size: 11.5px;
            color: #3A3A3C;
          }
          .level-select {
            font-size: 11.5px;
            padding: 3px 7px;
            border-radius: 6px;
            border: 0.5px solid rgba(0, 0, 0, 0.16);
            background: #FFFFFF;
            color: #1D1D1F;
          }
          .drawer-list {
            padding: 10px 14px;
            overflow-y: auto;
            display: flex;
            flex-direction: column;
            gap: 8px;
            flex: 1;
          }
          .note-card {
            background: rgba(48, 209, 88, 0.08);
            border: 0.5px solid rgba(48, 209, 88, 0.35);
            border-radius: 10px;
            padding: 9px 11px;
            font-size: 12px;
            cursor: pointer;
            transition: background-color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
          }
          .note-card.is-active {
            background: rgba(255, 55, 95, 0.11);
            border: 1px solid rgba(255, 55, 95, 0.65);
            box-shadow: 0 2px 10px rgba(255, 55, 95, 0.12);
          }
          .note-card.is-active .note-head { color: #D70040; }
          .note-card.is-done { background: rgba(118, 118, 128, 0.06); border-color: rgba(0, 0, 0, 0.08); opacity: 0.65; }
          .note-head { display: flex; justify-content: space-between; font-weight: 600; color: #15803D; margin-bottom: 3px; }
          .note-card.is-done .note-head { color: #6E6E73; }
          .note-sel { font-family: 'SF Mono', ui-monospace, Menlo, monospace; font-size: 10.5px; color: #8E8E93; margin-bottom: 4px; word-break: break-all; }
          .note-body { color: #1D1D1F; line-height: 1.48; white-space: pre-wrap; }
          .note-ops { display: flex; gap: 12px; margin-top: 6px; }
          .note-op { background: none; border: none; padding: 0; font-size: 11px; color: #007AFF; cursor: pointer; }
          .note-op:hover { text-decoration: underline; }

          .toast {
            position: fixed;
            bottom: 24px;
            left: 50%;
            transform: translateX(-50%) translateY(6px);
            background: rgba(28, 28, 30, 0.9);
            color: #FFFFFF;
            padding: 7px 15px;
            border-radius: 999px;
            font-size: 12px;
            opacity: 0;
            pointer-events: none;
            transition: opacity 0.2s ease, transform 0.24s cubic-bezier(0.32, 0.72, 0, 1);
          }
          .toast.show {
            opacity: 1;
            transform: translateX(-50%) translateY(0);
          }
      `;
      this.shadow.appendChild(styleEl);

      const mkBtn = (id, cls, tip, mode, ...kids) => {
        const props = { type: 'button', className: cls };
        if (id) props.id = id;
        if (tip) props['data-tip'] = tip;
        if (mode) props['data-mode'] = mode;
        return dom('button', props, ...kids);
      };

      const islandAnchor = dom('div', { className: 'island-anchor', id: 'island-anchor' },
        dom('div', { className: 'island', id: 'island' },
          mkBtn('btn-expand', 'cap-expand-btn', '展开批注工具', null,
            dom('span', { className: 'cap-expand-left' },
              dom('span', { className: 'cap-badge is-zero', id: 'cap-count-idle', text: '0' })
            ),
            dom('span', { className: 'lbl', text: '视觉批注' }),
            dom('span', { className: 'cap-expand-right' },
              dom('span', { className: 'cap-status-dot', id: 'dot-idle' })
            )
          ),
          dom('div', { className: 'cap-group is-hidden', id: 'cap-tools' },
            mkBtn(null, 'cap-btn', '拖拽画框或单击打点', 'region', dom('span', { className: 'lbl', text: '框选' })),
            mkBtn(null, 'cap-btn', '拖选页面文字批注', 'text', dom('span', { className: 'lbl', text: '划词' })),
            mkBtn(null, 'cap-btn', '悬停并点选组件', 'element', dom('span', { className: 'lbl', text: '点选' })),
            dom('span', { className: 'cap-divider' }),
            mkBtn('btn-drawer', 'cap-btn cap-btn-drawer', '查看全部批注清单', null,
              dom('span', { className: 'cap-badge is-zero', id: 'cap-count-exp', text: '0' }),
              dom('span', { className: 'lbl', text: '清单' })
            ),
            mkBtn('btn-freeze', 'cap-btn', '暂停或恢复页面动画', null, dom('span', { className: 'lbl', text: '冻结' })),
            mkBtn('btn-vis', 'cap-btn', '隐藏或恢复显示标注框', null, dom('span', { className: 'lbl', text: '隐藏' })),
            mkBtn('btn-quick-copy', 'cap-btn', '复制清单给 AI', null, dom('span', { className: 'lbl', text: '复制' })),
            dom('span', { className: 'cap-divider' }),
            mkBtn('btn-collapse', 'cap-btn cap-collapse-btn', '收起灵动岛', null,
              dom('span', { className: 'cap-status-dot', id: 'dot-exp' }),
              dom('span', { className: 'lbl', text: '收起' })
            )
          )
        )
      );

      const popoverEl = dom('div', { className: 'popover', id: 'popover' },
        dom('div', { className: 'pop-meta', id: 'pop-meta' }),
        dom('div', { className: 'intent-header' },
          dom('span', { text: '选择批注用途（可直接拖动调整绿框位置与大小）' }),
          dom('span', { id: 'intent-hint' })
        ),
        dom('div', { className: 'segmented', id: 'intent-seg' }),
        dom('div', { className: 'extract-preview', id: 'extract-preview' }),
        dom('textarea', { className: 'pop-input', id: 'pop-input' }),
        dom('div', { className: 'pop-footer' },
          dom('div', { style: 'display:flex;align-items:center;gap:8px;' },
            dom('button', { type: 'button', className: 'btn btn-danger-soft is-hidden', id: 'pop-delete', text: '删除' }),
            dom('span', { className: 'pop-hint', id: 'pop-hint', text: 'Ctrl+Enter 保存' })
          ),
          dom('div', { style: 'display:flex;gap:6px;' },
            dom('button', { type: 'button', className: 'btn', id: 'pop-cancel', text: '取消' }),
            dom('button', { type: 'button', className: 'btn btn-primary', id: 'pop-save', text: '保存' })
          )
        )
      );

      const levelSelect = dom('select', { className: 'level-select', id: 'export-level' },
        dom('option', { value: 'compact', text: '精简' }),
        dom('option', { value: 'standard', selected: true, text: '标准（含选择器/视口）' }),
        dom('option', { value: 'forensic', text: '完整（含样式与源码）' })
      );

      const drawerEl = dom('div', { className: 'drawer', id: 'drawer' },
        dom('div', { className: 'drawer-head' },
          dom('span', { text: '批注清单' }),
          dom('div', { style: 'display:flex;gap:6px;' },
            dom('button', { type: 'button', className: 'btn', id: 'btn-clear-done', text: '清理已解决' }),
            dom('button', { type: 'button', className: 'btn', id: 'btn-drawer-close', text: '关闭' })
          )
        ),
        dom('div', { className: 'drawer-bar' },
          dom('label', null, '导出粒度：', levelSelect),
          dom('button', { type: 'button', className: 'btn btn-primary', id: 'btn-drawer-copy', text: '复制给 AI' })
        ),
        dom('div', { className: 'drawer-list', id: 'drawer-list' })
      );

      const toastEl = dom('div', { className: 'toast', id: 'toast', text: '已复制' });
      this.shadow.append(islandAnchor, popoverEl, drawerEl, toastEl);

      (document.body || document.documentElement).appendChild(this.host);
      this._restoreIslandPosition();
      this._wireShadowDom();
    }

    _syncStatusDots(skipMorph = false) {
      let stateClass = '';
      if (this.mode === 'region') {
        stateClass = 'state-green';
      } else if (this.mode === 'element' || this.mode === 'text') {
        stateClass = 'state-blue';
      } else if (this.isFrozen) {
        stateClass = 'state-orange';
      }
      const nextCls = `cap-status-dot ${stateClass}`.trim();
      if (this.ui.dotIdle.className === nextCls && this.ui.dotExp.className === nextCls) return;

      const applyCls = () => {
        [this.ui.dotIdle, this.ui.dotExp].forEach((dot) => {
          dot.className = nextCls;
        });
      };
      if (skipMorph) applyCls();
      else this._morphIsland(applyCls);
    }

    _applyPlacement() {
      const anchor = this.ui.anchor;
      const drawer = this.ui.drawer;
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      if (!this.customPos) {
        anchor.style.left = '50%';
        anchor.style.right = 'auto';
        anchor.style.top = '12px';
        anchor.style.bottom = 'auto';
        anchor.style.transform = 'translateX(-50%)';

        drawer.style.setProperty('--drawer-tx', '-50%');
        drawer.style.left = '50%';
        drawer.style.right = 'auto';
        drawer.style.top = '58px';
        drawer.style.bottom = 'auto';
        return;
      }

      const rect = anchor.getBoundingClientRect();
      const boxW = rect.width || 120;
      const boxH = rect.height || 36;
      const minCenter = Math.min(vw / 2, 8 + boxW / 2);
      const maxCenter = Math.max(minCenter, vw - boxW / 2 - 8);
      const clampedCenterX = Math.max(minCenter, Math.min(maxCenter, this.customPos.centerX));
      const clampedTop = Math.max(8, Math.min(vh - boxH - 8, this.customPos.top));

      anchor.style.transform = 'translateX(-50%)';
      anchor.style.right = 'auto';
      anchor.style.bottom = 'auto';
      anchor.style.left = `${clampedCenterX}px`;
      anchor.style.top = `${clampedTop}px`;

      const drawerLeft = Math.max(12, Math.min(vw - 372, clampedCenterX - 180));
      drawer.style.setProperty('--drawer-tx', '0px');
      drawer.style.right = 'auto';
      drawer.style.left = `${drawerLeft}px`;
      if (clampedTop > vh * 0.58) {
        drawer.style.top = 'auto';
        drawer.style.bottom = `${vh - clampedTop + 10}px`;
      } else {
        drawer.style.bottom = 'auto';
        drawer.style.top = `${clampedTop + 46}px`;
      }
    }

    _restoreIslandPosition() {
      try {
        const saved = JSON.parse(safeStorageGet(this.posStorageKey, 'null') || 'null');
        if (saved && typeof saved.top === 'number') {
          const cx = typeof saved.centerX === 'number'
            ? saved.centerX
            : (typeof saved.left === 'number' ? saved.left + 60 : null);
          if (cx !== null) {
            this.customPos = { centerX: cx, top: saved.top };
          }
        }
      } catch {
        this.customPos = null;
      }
    }

    /**
     * 共享灵动岛流体宽度过渡：所有影响胶囊宽度的状态变更（展开/收起、状态灯、数字位数、冻结字样）统一走此动画
     */
    _morphIsland(mutateFn) {
      const island = this.ui && this.ui.island;
      if (!island) {
        mutateFn();
        return;
      }
      const startW = island.getBoundingClientRect().width;
      clearTimeout(this._morphTimer);
      island.style.transition = 'none';
      island.style.width = 'auto';

      mutateFn();

      const endW = island.getBoundingClientRect().width;
      this._applyPlacement();

      if (startW > 0 && endW > 0 && Math.abs(endW - startW) > 1) {
        island.style.overflow = 'hidden';
        island.style.width = `${startW}px`;
        void island.offsetWidth;
        island.style.transition = 'width 0.36s cubic-bezier(0.32, 0.72, 0, 1), box-shadow 0.24s ease, transform 0.3s cubic-bezier(0.32, 0.72, 0, 1)';
        island.style.width = `${endW}px`;
        this._morphTimer = setTimeout(() => {
          island.style.width = '';
          island.style.overflow = '';
          island.style.transition = '';
        }, 380);
      } else {
        island.style.width = '';
        island.style.overflow = '';
        island.style.transition = '';
      }
    }

    _setExpanded(expanded) {
      this._morphIsland(() => {
        this.isExpanded = expanded;
        this.ui.btnExpand.classList.toggle('is-hidden', expanded);
        this.ui.capTools.classList.toggle('is-hidden', !expanded);
        if (!expanded) {
          if (this.mode !== 'idle') this.setMode('idle', true);
          if (this.ui.popover.classList.contains('show')) this._closePopover();
          if (this.isDrawerOpen) this._setDrawerOpen(false);
        }
      });
    }

    _setDrawerOpen(open) {
      this.isDrawerOpen = open;
      const btn = this.shadow.getElementById('btn-drawer');
      if (btn) btn.classList.toggle('is-active', open);
      if (open) this._applyPlacement();
      this.ui.drawer.classList.toggle('show', open);
    }

    _selectIntent(intentId) {
      this.selectedIntent = intentId;
      const cfg = INTENTS.find((it) => it.id === intentId) || INTENTS[0];
      this.ui.intentSeg.querySelectorAll('.seg-btn').forEach((b) => {
        b.classList.toggle('is-picked', b.dataset.intent === intentId);
      });
      this.ui.intentHint.textContent = cfg.hint;
      this.ui.popInput.placeholder = cfg.placeholder;

      if (intentId === 'extract' && this.pendingPayload && this.pendingPayload.styles) {
        const s = this.pendingPayload.styles;
        this.ui.extractPreview.replaceChildren(
          `字体: ${s.fontFamily || '-'} ${s.fontSize || ''} (weight ${s.fontWeight || '-'})`,
          dom('br'),
          `文字色: ${s.color || '-'} · 背景: ${s.backgroundColor || '-'}`,
          dom('br'),
          `内边距: ${s.padding || '-'} · 圆角: ${s.borderRadius || '-'}`
        );
        this.ui.extractPreview.classList.add('show');
      } else {
        this.ui.extractPreview.classList.remove('show');
      }
    }

    _wireShadowDom() {
      const $ = (id) => this.shadow.getElementById(id);
      this.ui = {
        anchor: $('island-anchor'),
        island: $('island'),
        btnExpand: $('btn-expand'),
        btnCollapse: $('btn-collapse'),
        capTools: $('cap-tools'),
        capCountIdle: $('cap-count-idle'),
        capCountExp: $('cap-count-exp'),
        dotIdle: $('dot-idle'),
        dotExp: $('dot-exp'),
        popover: $('popover'),
        popMeta: $('pop-meta'),
        popInput: $('pop-input'),
        intentSeg: $('intent-seg'),
        intentHint: $('intent-hint'),
        extractPreview: $('extract-preview'),
        drawer: $('drawer'),
        drawerList: $('drawer-list'),
        toast: $('toast'),
        btnFreeze: $('btn-freeze'),
        btnVis: $('btn-vis')
      };

      this._applyPlacement();
      this._syncStatusDots();

      const segButtons = INTENTS.map((it) => {
        const btn = dom('button', { type: 'button', className: 'seg-btn', 'data-intent': it.id, text: it.label });
        btn.onclick = () => this._selectIntent(it.id);
        return btn;
      });
      this.ui.intentSeg.replaceChildren(...segButtons);
      this._selectIntent('modify');

      this.ui.btnExpand.onclick = () => {
        if (this._suppressNextClick) return;
        this._setExpanded(true);
      };
      this.ui.btnCollapse.onclick = () => {
        if (this._suppressNextClick) return;
        this._setExpanded(false);
      };

      this.shadow.querySelectorAll('[data-mode]').forEach((btn) => {
        btn.onclick = () => {
          if (this._suppressNextClick) return;
          const targetMode = btn.dataset.mode;
          this.setMode(this.mode === targetMode ? 'idle' : targetMode);
        };
      });

      this.ui.btnFreeze.onclick = () => {
        if (this._suppressNextClick) return;
        this._morphIsland(() => {
          this.isFrozen = !this.isFrozen;
          document.documentElement.classList.toggle('uva-freeze-all', this.isFrozen);
          this.ui.btnFreeze.classList.toggle('is-warn', this.isFrozen);
          this.ui.btnFreeze.querySelector('.lbl').textContent = this.isFrozen ? '恢复' : '冻结';
          this._syncStatusDots(true);
        });
      };

      this.ui.btnVis.onclick = () => {
        if (this._suppressNextClick) return;
        this.isVisible = !this.isVisible;
        // 按钮文字始终保持「隐藏」，隐藏状态时以清晰选中高亮色显示
        this.ui.btnVis.classList.toggle('is-active', !this.isVisible);
        this.renderPins();
      };

      $('btn-drawer').onclick = () => {
        if (this._suppressNextClick) return;
        this._setDrawerOpen(!this.isDrawerOpen);
      };
      $('btn-drawer-close').onclick = () => this._setDrawerOpen(false);

      $('export-level').onchange = (e) => { this.exportLevel = e.target.value; };
      const doCopy = () => {
        if (this._suppressNextClick) return;
        this.copyMarkdown();
      };
      $('btn-quick-copy').onclick = doCopy;
      $('btn-drawer-copy').onclick = doCopy;
      $('btn-clear-done').onclick = () => {
        const removedIds = new Set(this.annotations.filter((a) => a.done).map((a) => a.id));
        this.annotations = this.annotations.filter((a) => !a.done);
        if (this.editingId && removedIds.has(this.editingId)) {
          this._closePopover();
        } else if (this.activeId && removedIds.has(this.activeId)) {
          this.activeId = null;
        }
        this._save();
        this.toast('已清理已解决批注');
      };

      $('pop-cancel').onclick = () => this._closePopover();
      $('pop-save').onclick = () => this._commitPending();
      $('pop-delete').onclick = () => {
        if (!this.editingId) return;
        const btn = $('pop-delete');
        if (!this._confirmingDelete) {
          this._confirmingDelete = true;
          btn.classList.remove('btn-danger-soft');
          btn.classList.add('btn-danger-solid');
          btn.textContent = '确认删除';
          return;
        }
        const delId = this.editingId;
        this.annotations = this.annotations.filter((a) => a.id !== delId);
        this._closePopover();
        this._save();
        this.toast('已删除批注');
      };
      this.ui.popInput.addEventListener('keydown', (e) => {
        if (e.ctrlKey && e.key === 'Enter') this._commitPending();
      });

      this.ui.island.addEventListener('dblclick', () => {
        if (!this.customPos) return;
        this.ui.anchor.classList.add('is-returning');
        this.customPos = null;
        safeStorageRemove(this.posStorageKey);
        this._applyPlacement();
        clearTimeout(this._returnTimer);
        this._returnTimer = setTimeout(() => {
          this.ui.anchor.classList.remove('is-returning');
        }, 360);
      });

      let dragState = null;
      this.ui.island.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        const r = this.ui.anchor.getBoundingClientRect();
        this.ui.anchor.classList.remove('is-returning');
        dragState = {
          startX: e.clientX,
          startY: e.clientY,
          offsetCenterX: e.clientX - (r.left + r.width / 2),
          offsetY: e.clientY - r.top,
          boxW: r.width,
          boxH: r.height,
          moved: false
        };
      });

      const syncIslandPos = (clientX, clientY, boxW, boxH) => {
        const vw = window.innerWidth;
        const minCenter = Math.min(vw / 2, 8 + boxW / 2);
        const maxCenter = Math.max(minCenter, vw - boxW / 2 - 8);
        this.customPos = {
          centerX: Math.max(minCenter, Math.min(maxCenter, clientX - dragState.offsetCenterX)),
          top: Math.max(8, Math.min(window.innerHeight - boxH - 8, clientY - dragState.offsetY))
        };
      };

      window.addEventListener('mousemove', (e) => {
        if (!dragState) return;
        const dx = e.clientX - dragState.startX;
        const dy = e.clientY - dragState.startY;
        if (!dragState.moved && Math.hypot(dx, dy) > 4) {
          dragState.moved = true;
          this.ui.island.classList.add('is-dragging');
        }
        if (!dragState.moved) return;

        syncIslandPos(e.clientX, e.clientY, dragState.boxW, dragState.boxH);
        if (this._dragRaf) cancelAnimationFrame(this._dragRaf);
        this._dragRaf = requestAnimationFrame(() => {
          this._dragRaf = 0;
          this._applyPlacement();
        });
      }, { passive: true });

      const finishIslandDrag = () => {
        if (!dragState) return;
        const wasMoved = dragState.moved;
        dragState = null;
        if (this._dragRaf) {
          cancelAnimationFrame(this._dragRaf);
          this._dragRaf = 0;
        }
        this.ui.island.classList.remove('is-dragging');
        if (wasMoved && this.customPos) {
          this._applyPlacement();
          this._suppressNextClick = true;
          safeStorageSet(this.posStorageKey, JSON.stringify(this.customPos));
          setTimeout(() => { this._suppressNextClick = false; }, 60);
        }
      };
      window.addEventListener('mouseup', finishIslandDrag);
      window.addEventListener('blur', finishIslandDrag);
    }

    _syncOverlaySize() {
      const h = Math.max(document.documentElement.scrollHeight, window.innerHeight);
      const w = Math.max(document.documentElement.scrollWidth, window.innerWidth);
      this.overlay.style.height = `${h}px`;
      this.overlay.style.width = `${w}px`;
    }

    _bindCoreEvents() {
      window.addEventListener('resize', () => {
        this._applyPlacement();
        if (this.mode !== 'idle' || this.annotations.length > 0) {
          if (this._resizeRaf) cancelAnimationFrame(this._resizeRaf);
          this._resizeRaf = requestAnimationFrame(() => {
            this.renderPins();
          });
        }
      }, { passive: true });

      document.addEventListener('keydown', (e) => {
        if (e.altKey && (e.key === 'a' || e.key === 'A')) {
          e.preventDefault();
          if (!this.isExpanded) {
            this._setExpanded(true);
            this.setMode('region');
          } else {
            this._setExpanded(false);
          }
        } else if (e.key === 'Escape') {
          if (this.ui.popover.classList.contains('show')) {
            this._closePopover();
          } else if (this.mode !== 'idle') {
            this.setMode('idle');
          }
        }
      });

      this.overlay.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || e.target !== this.overlay) return;
        if (this.mode === 'element') {
          e.preventDefault();
          const el = this._elementFromClientPoint(e.clientX, e.clientY);
          if (!el) return;
          const ctx = extractElementContext(el);
          this._openPopover({
            captureType: 'element',
            x: ctx.elRect.x,
            y: ctx.elRect.y,
            w: Math.max(20, ctx.elRect.w),
            h: Math.max(20, ctx.elRect.h),
            ...ctx
          });
        } else if (this.mode === 'region') {
          e.preventDefault();
          this._closePopover();
          this._syncOverlaySize();
          this.dragRect = { sx: e.pageX, sy: e.pageY, cx: e.pageX, cy: e.pageY };
          this.draftBox.style.display = 'block';
          this._renderDraft();
        }
      });

      // 实时可二次编辑绿框：支持整体移动或 8 个方向手柄缩放
      this.activeBox.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || !this.pendingPayload) return;
        e.preventDefault();
        e.stopPropagation();
        const handle = e.target.closest('.uva-handle');
        this.activeBoxDrag = {
          dir: handle ? handle.dataset.dir : 'move',
          startX: e.pageX,
          startY: e.pageY,
          origX: this.pendingPayload.x,
          origY: this.pendingPayload.y,
          origW: this.pendingPayload.w,
          origH: this.pendingPayload.h
        };
        window.addEventListener('mousemove', this._onActiveBoxMove, { passive: true });
        window.addEventListener('mouseup', this._onActiveBoxUp);
        window.addEventListener('blur', this._onActiveBoxUp);
      });
    }

    _handleActiveBoxMove(e) {
      if (!this.activeBoxDrag || !this.pendingPayload) return;
      const d = this.activeBoxDrag;
      const dx = e.pageX - d.startX;
      const dy = e.pageY - d.startY;
      const minSize = 16;

      let x = d.origX;
      let y = d.origY;
      let w = d.origW;
      let h = d.origH;

      if (d.dir === 'move') {
        x = Math.max(0, d.origX + dx);
        y = Math.max(0, d.origY + dy);
      } else {
        if (d.dir.includes('e')) w = Math.max(minSize, d.origW + dx);
        if (d.dir.includes('s')) h = Math.max(minSize, d.origH + dy);
        if (d.dir.includes('w')) {
          const nw = Math.max(minSize, d.origW - dx);
          const nx = d.origX + (d.origW - nw);
          if (nx < 0) {
            x = 0;
            w = Math.max(minSize, d.origX + d.origW);
          } else {
            x = nx;
            w = nw;
          }
        }
        if (d.dir.includes('n')) {
          const nh = Math.max(minSize, d.origH - dy);
          const ny = d.origY + (d.origH - nh);
          if (ny < 0) {
            y = 0;
            h = Math.max(minSize, d.origY + d.origH);
          } else {
            y = ny;
            h = nh;
          }
        }
      }

      this.pendingPayload.x = Math.round(x);
      this.pendingPayload.y = Math.round(y);
      this.pendingPayload.w = Math.round(w);
      this.pendingPayload.h = Math.round(h);
      this.pendingPayload._geometryEdited = true;

      if (this._boxRaf) cancelAnimationFrame(this._boxRaf);
      this._boxRaf = requestAnimationFrame(() => {
        this._renderActiveBox();
      });
    }

    _handleActiveBoxUp() {
      window.removeEventListener('mousemove', this._onActiveBoxMove);
      window.removeEventListener('mouseup', this._onActiveBoxUp);
      window.removeEventListener('blur', this._onActiveBoxUp);
      if (!this.activeBoxDrag || !this.pendingPayload) return;
      this.activeBoxDrag = null;

      // 重新探测调整后区域中心命中的 DOM 元素，同步更新选择器与样式信息
      const p = this.pendingPayload;
      const el = this._elementFromClientPoint(p.x + p.w / 2 - window.scrollX, p.y + p.h / 2 - window.scrollY);
      if (el) {
        const ctx = extractElementContext(el);
        p.selector = ctx.selector;
        p.targetName = ctx.targetName;
        p.styles = ctx.styles;
        p.svgSummary = ctx.svgSummary;
        p.htmlSnippet = ctx.htmlSnippet;
        p.elRect = ctx.elRect;
      }
      this._refreshPopoverMeta();
      if (this.selectedIntent === 'extract') {
        this._selectIntent('extract');
      }
    }

    _renderActiveBox() {
      if (!this.pendingPayload) {
        this.activeBox.style.display = 'none';
        return;
      }
      const p = this.pendingPayload;
      this._syncOverlaySize();
      this.activeBox.style.display = 'block';
      this.activeBox.style.left = `${p.x}px`;
      this.activeBox.style.top = `${p.y}px`;
      this.activeBox.style.width = `${p.w}px`;
      this.activeBox.style.height = `${p.h}px`;
      this.activeDim.textContent = `${Math.round(p.w)}×${Math.round(p.h)} px`;
    }

    _handleElementMouseMove(e) {
      if (this.mode !== 'element') return;
      const cx = e.clientX;
      const cy = e.clientY;
      if (this._hoverRaf) return;
      this._hoverRaf = requestAnimationFrame(() => {
        this._hoverRaf = 0;
        const el = this._elementFromClientPoint(cx, cy);
        if (!el) {
          this.hoverBox.style.display = 'none';
          return;
        }
        const rect = el.getBoundingClientRect();
        this.hoverBox.style.display = 'block';
        this.hoverBox.style.left = `${rect.left + window.scrollX}px`;
        this.hoverBox.style.top = `${rect.top + window.scrollY}px`;
        this.hoverBox.style.width = `${rect.width}px`;
        this.hoverBox.style.height = `${rect.height}px`;
        this.hoverBadge.textContent = `<${el.tagName.toLowerCase()}> ${Math.round(rect.width)}×${Math.round(rect.height)}`;
      });
    }

    _handleRegionMouseMove(e) {
      if (!this.dragRect) return;
      this.dragRect.cx = e.pageX;
      this.dragRect.cy = e.pageY;
      this._renderDraft();
    }

    _handleCaptureMouseUp() {
      if (this.dragRect) {
        const { sx, sy, cx, cy } = this.dragRect;
        this.dragRect = null;
        this.draftBox.style.display = 'none';
        let x = Math.min(sx, cx);
        let y = Math.min(sy, cy);
        let w = Math.abs(cx - sx);
        let h = Math.abs(cy - sy);
        if (w < 10 && h < 10) {
          w = 32; h = 32; x = Math.max(4, x - 16); y = Math.max(4, y - 16);
        }
        const el = this._elementFromClientPoint(x + w / 2 - window.scrollX, y + h / 2 - window.scrollY);
        const ctx = extractElementContext(el);
        this._openPopover({ captureType: 'region', x, y, w, h, ...ctx });
        return;
      }

      if (this.mode === 'text') {
        const sel = window.getSelection();
        const selectedText = sel ? sel.toString().trim() : '';
        if (selectedText && sel.rangeCount > 0) {
          const range = sel.getRangeAt(0);
          if (this.host && this.host.contains(range.commonAncestorContainer)) return;
          const r = range.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            const containerEl =
              range.commonAncestorContainer.nodeType === 1
                ? range.commonAncestorContainer
                : range.commonAncestorContainer.parentElement;
            const ctx = extractElementContext(containerEl);
            sel.removeAllRanges();
            this._openPopover({
              captureType: 'text',
              x: r.left + window.scrollX,
              y: r.top + window.scrollY,
              w: Math.max(24, r.width),
              h: Math.max(20, r.height),
              ...ctx,
              selectedQuote: selectedText.slice(0, 140)
            });
          }
        }
      }
    }

    _elementFromClientPoint(clientX, clientY) {
      const prev = this.overlay.style.pointerEvents;
      const prevActive = this.activeBox.style.pointerEvents;
      this.overlay.style.pointerEvents = 'none';
      this.activeBox.style.pointerEvents = 'none';
      const el = document.elementFromPoint(clientX, clientY);
      this.overlay.style.pointerEvents = prev;
      this.activeBox.style.pointerEvents = prevActive;
      if (!el || el === this.host || el.closest('#ui-visual-annotator-root') || el.closest('.uva-overlay')) {
        return null;
      }
      if (el === document.documentElement || el === document.body) return null;
      return el;
    }

    _renderDraft() {
      const { sx, sy, cx, cy } = this.dragRect;
      const x = Math.min(sx, cx);
      const y = Math.min(sy, cy);
      const w = Math.abs(cx - sx);
      const h = Math.abs(cy - sy);
      this.draftBox.style.left = `${x}px`;
      this.draftBox.style.top = `${y}px`;
      this.draftBox.style.width = `${w}px`;
      this.draftBox.style.height = `${h}px`;
      this.draftDim.textContent = `${Math.round(w)}×${Math.round(h)}`;
    }

    setMode(nextMode, skipMorph = false) {
      this.overlay.removeEventListener('mousemove', this._onElementMouseMove);
      window.removeEventListener('mousemove', this._onRegionMouseMove);
      window.removeEventListener('mouseup', this._onCaptureMouseUp);
      window.removeEventListener('blur', this._onCaptureMouseUp);

      // 切换模式时同步清理未完成的拖拽草稿框
      this.dragRect = null;
      this.draftBox.style.display = 'none';
      this.hoverBox.style.display = 'none';
      this.mode = nextMode;

      const isCapturing = nextMode === 'element' || nextMode === 'region';
      if (nextMode !== 'idle') {
        this._syncOverlaySize();
      }
      this.overlay.classList.toggle('is-capturing', isCapturing);
      this.overlay.classList.toggle('is-element-mode', nextMode === 'element');

      if (nextMode === 'element') {
        this.overlay.addEventListener('mousemove', this._onElementMouseMove, { passive: true });
      } else if (nextMode === 'region') {
        window.addEventListener('mousemove', this._onRegionMouseMove, { passive: true });
        window.addEventListener('mouseup', this._onCaptureMouseUp);
        window.addEventListener('blur', this._onCaptureMouseUp);
      } else if (nextMode === 'text') {
        window.addEventListener('mouseup', this._onCaptureMouseUp);
      }

      this.shadow.querySelectorAll('[data-mode]').forEach((btn) => {
        const active = btn.dataset.mode === nextMode;
        btn.classList.toggle('is-active', active && nextMode !== 'region');
        btn.classList.toggle('is-active-green', active && nextMode === 'region');
      });

      this._syncStatusDots(skipMorph);
    }

    _refreshPopoverMeta() {
      const p = this.pendingPayload;
      if (!p) return;
      const parts = [dom('strong', { text: p.targetName })];
      if (p.selectedQuote) {
        parts.push(dom('br'), `引用：「${p.selectedQuote}」`);
      }
      parts.push(
        dom('br'),
        dom('code', { text: p.selector || '自定义区域' }),
        ` · X=${Math.round(p.x)}, Y=${Math.round(p.y)} · `,
        dom('span', { style: 'white-space:nowrap;', text: `${Math.round(p.w)}×${Math.round(p.h)} px` })
      );
      if (p.svgSummary) {
        parts.push(dom('br'), dom('code', { text: p.svgSummary }));
      }
      this.ui.popMeta.replaceChildren(...parts);
    }

    _resetDeleteConfirm() {
      this._confirmingDelete = false;
      const btn = this.shadow.getElementById('pop-delete');
      const hint = this.shadow.getElementById('pop-hint');
      if (!btn) return;
      btn.classList.toggle('is-hidden', !this.editingId);
      btn.classList.remove('btn-danger-solid');
      btn.classList.add('btn-danger-soft');
      btn.textContent = '删除';
      if (hint) hint.classList.toggle('is-hidden', Boolean(this.editingId));
    }

    _openPopover(payload, existingItem = null) {
      // 深拷贝一份临时编辑坐标，取消时不影响已保存项
      this.pendingPayload = { ...payload };
      this.editingId = existingItem ? existingItem.id : null;
      this.activeId = this.editingId;
      this._resetDeleteConfirm();

      // 弹出编辑窗的同时关闭清单抽屉与抓取模式，避免遮挡活跃绿框；并在页面实时显示可调整绿框
      if (this.isDrawerOpen) {
        this._setDrawerOpen(false);
      }
      if (this.mode !== 'idle') {
        this.setMode('idle');
      }
      this._renderActiveBox();
      this.renderPins();

      const defaultIntent = payload.captureType === 'text' ? 'ask' : 'modify';
      this._selectIntent((existingItem && existingItem.intent) || defaultIntent);
      this._refreshPopoverMeta();
      this.ui.popInput.value = existingItem ? existingItem.text : '';

      const viewX = payload.x - window.scrollX;
      const viewY = payload.y - window.scrollY;
      const popW = Math.min(332, Math.max(220, window.innerWidth - 24));
      let left = viewX + payload.w + 14;
      if (left + popW > window.innerWidth - 12) {
        left = viewX - popW - 14;
      }
      left = Math.max(12, Math.min(window.innerWidth - popW - 12, left));

      this.ui.popover.style.left = `${left}px`;
      this.ui.popover.style.top = `${Math.max(60, viewY)}px`;
      this.ui.popover.classList.add('show');

      // 弹窗显形后按真实渲染高度做底边防裁切限制
      const popH = this.ui.popover.offsetHeight || 320;
      const maxTop = Math.max(60, window.innerHeight - popH - 12);
      const top = Math.max(60, Math.min(maxTop, viewY));
      this.ui.popover.style.top = `${top}px`;
      setTimeout(() => this.ui.popInput.focus(), 20);
    }

    _closePopover() {
      this.ui.popover.classList.remove('show');
      this.activeBox.style.display = 'none';
      this.pendingPayload = null;
      this.editingId = null;
      this.activeId = null;
      this.renderPins();
    }

    _commitPending() {
      if (!this.pendingPayload) return;
      let text = this.ui.popInput.value.trim();
      if (!text && this.selectedIntent === 'extract') {
        text = '提炼该元素/区域的设计样式与布局规范';
      }
      if (!text) return;

      const now = new Date();
      const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const p = this.pendingPayload;

      // 重新计算基于最终坐标的相对锚定偏移
      let relOffset = null;
      if (p.selector) {
        try {
          const el = document.querySelector(p.selector);
          if (el) {
            const r = el.getBoundingClientRect();
            const elX = r.left + window.scrollX;
            const elY = r.top + window.scrollY;
            relOffset = {
              dx: Math.round(p.x - elX),
              dy: Math.round(p.y - elY),
              isExactElement: p.captureType === 'element' && !p._geometryEdited
            };
          }
        } catch {
          relOffset = null;
        }
      }

      if (this.editingId) {
        const target = this.annotations.find((a) => a.id === this.editingId);
        if (target) {
          target.x = Math.round(p.x);
          target.y = Math.round(p.y);
          target.w = Math.round(p.w);
          target.h = Math.round(p.h);
          target.viewport = { w: window.innerWidth, h: window.innerHeight };
          target.relOffset = relOffset;
          target.targetName = p.targetName;
          target.selector = p.selector || '';
          target.styles = p.styles || target.styles || {};
          target.svgSummary = p.svgSummary || '';
          target.htmlSnippet = p.htmlSnippet || '';
          target.text = text;
          target.intent = this.selectedIntent;
          target.time = timeStr;
        }
      } else {
        this.annotations.push({
          id: Date.now() + '_' + Math.random().toString(36).slice(2, 6),
          captureType: p.captureType,
          x: Math.round(p.x),
          y: Math.round(p.y),
          w: Math.round(p.w),
          h: Math.round(p.h),
          viewport: { w: window.innerWidth, h: window.innerHeight },
          relOffset,
          targetName: p.targetName,
          selector: p.selector || '',
          styles: p.styles || {},
          svgSummary: p.svgSummary || '',
          htmlSnippet: p.htmlSnippet || '',
          selectedQuote: p.selectedQuote || '',
          intent: this.selectedIntent,
          text,
          time: timeStr,
          done: false
        });
      }

      this._closePopover();
      this._save();
      this.toast('已自动保存并同步清单');
    }

    _resolveLiveRect(item) {
      if (item.selector) {
        try {
          const el = document.querySelector(item.selector);
          if (el) {
            const r = el.getBoundingClientRect();
            // 目标元素处于隐藏或折叠态时跳过重定位，防止坐标塌缩到 (0, 0)
            if (r.width === 0 && r.height === 0 && el.getClientRects().length === 0) {
              return { x: item.x, y: item.y, w: item.w, h: item.h };
            }
            const liveX = r.left + window.scrollX;
            const liveY = r.top + window.scrollY;
            if (item.relOffset && item.relOffset.isExactElement) {
              return { x: liveX, y: liveY, w: Math.max(20, r.width), h: Math.max(20, r.height) };
            }
            if (item.relOffset) {
              return {
                x: liveX + item.relOffset.dx,
                y: liveY + item.relOffset.dy,
                w: item.w,
                h: item.h
              };
            }
          }
        } catch {
          // 忽略无效选择器
        }
      }
      return { x: item.x, y: item.y, w: item.w, h: item.h };
    }

    exportMarkdown() {
      if (this.annotations.length === 0) return '';
      const level = this.exportLevel;
      const vpNow = `${window.innerWidth}×${window.innerHeight}`;
      let fullUrl = '本地页面';
      try {
        fullUrl = decodeURIComponent(global.location.href || '');
      } catch {
        fullUrl = global.location.href || global.location.pathname || '本地页面';
      }
      const pageTitle = (document.title || '未命名页面').trim();
      const header = [
        `## 视觉标注与提炼清单（${EXPORT_LEVELS[level]}模式）`,
        `- **来源页面**：${pageTitle}`,
        `- **完整地址**：\`${fullUrl}\``,
        `- **当前视口**：${vpNow} px\n`
      ].join('\n');

      const lines = this.annotations.map((a, idx) => {
        const status = a.done ? '已解决' : '待处理';
        const intentObj = INTENTS.find((it) => it.id === a.intent) || INTENTS[0];
        const modeTag = MODE_LABELS[a.captureType] || '框选';
        const vpCap = a.viewport ? `${a.viewport.w}×${a.viewport.h}` : vpNow;
        const head = `${idx + 1}. [${status}][${intentObj.label}][${modeTag}] **${a.targetName}**`;

        if (level === 'compact') {
          return `${head}\n   - 内容：${a.text}`;
        }

        const details = [
          `   - 内容：${a.text}`,
          `   - 选择器：\`${a.selector || '无（纯区域）'}\``,
          `   - 截取视口与坐标：视口 ${vpCap} px · X=${a.x}, Y=${a.y}, ${a.w}×${a.h} px`
        ];
        if (a.selectedQuote) details.push(`   - 划选原文：「${a.selectedQuote}」`);
        if (a.svgSummary) details.push(`   - 矢量路径：\`${a.svgSummary}\``);

        if (a.intent === 'extract' || level === 'forensic') {
          const s = a.styles || {};
          details.push(
            `   - 设计样式：font=${s.fontFamily} ${s.fontSize} (w${s.fontWeight}), color=${s.color}, bg=${s.backgroundColor}, padding=${s.padding}, radius=${s.borderRadius}${s.boxShadow ? `, shadow=${s.boxShadow}` : ''}`
          );
          if (level === 'forensic' && a.htmlSnippet) {
            details.push(`   - 源码快照：\`${a.htmlSnippet}\``);
          }
        }
        return `${head}\n${details.join('\n')}`;
      });
      return `${header}\n${lines.join('\n\n')}`;
    }

    async copyMarkdown() {
      const md = this.exportMarkdown();
      if (!md) {
        this.toast('暂无批注');
        return;
      }
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(md);
          this.toast('已复制到剪贴板');
          return;
        }
      } catch {
        // 回退至 execCommand 方案以兼容非 HTTPS 或 file:// 环境
      }
      try {
        const ta = document.createElement('textarea');
        ta.value = md;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
        (document.body || document.documentElement).appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        this.toast(ok ? '已复制到剪贴板' : '剪贴板受限，请手动复制');
      } catch {
        this.toast('剪贴板受限，请手动复制');
      }
    }

    toast(msg) {
      this.ui.toast.textContent = msg;
      this.ui.toast.classList.add('show');
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => this.ui.toast.classList.remove('show'), 1600);
    }

    renderPins() {
      this.overlay.querySelectorAll('.uva-pin-box').forEach((el) => el.remove());
      if (!this.isVisible || this.annotations.length === 0) return;

      this._syncOverlaySize();
      const frag = document.createDocumentFragment();
      this.annotations.forEach((item, idx) => {
        const live = this._resolveLiveRect(item);
        const intentObj = INTENTS.find((it) => it.id === item.intent) || INTENTS[0];
        const isEditingThis = this.editingId === item.id;
        const box = document.createElement('div');
        box.className = `uva-pin-box ${item.done ? 'is-done' : ''} ${this.activeId === item.id ? 'is-active' : ''} ${isEditingThis ? 'is-editing-hidden' : ''}`;
        box.style.left = `${live.x}px`;
        box.style.top = `${live.y}px`;
        box.style.width = `${live.w}px`;
        box.style.height = `${live.h}px`;
        box.title = `#${idx + 1} [${intentObj.label}] ${item.text}`;

        const num = document.createElement('span');
        num.className = 'uva-pin-num';
        num.textContent = String(idx + 1);
        box.appendChild(num);

        box.onclick = (e) => {
          e.stopPropagation();
          this._openPopover({ ...item, ...live }, item);
        };
        frag.appendChild(box);
      });
      this.overlay.appendChild(frag);
    }

    renderDrawer() {
      const activeCount = this.annotations.filter((a) => !a.done).length;
      const nextCountStr = String(activeCount);
      const changed = this._lastCountStr !== undefined && this._lastCountStr !== nextCountStr;
      this._lastCountStr = nextCountStr;

      const applyBadges = () => {
        [this.ui.capCountIdle, this.ui.capCountExp].forEach((badge) => {
          badge.textContent = nextCountStr;
          badge.classList.toggle('is-zero', activeCount === 0);
          if (changed) {
            badge.classList.remove('is-bump');
            void badge.offsetWidth;
            badge.classList.add('is-bump');
          }
        });
      };

      if (changed) {
        this._morphIsland(applyBadges);
      } else {
        applyBadges();
      }

      if (this.annotations.length === 0) {
        this.ui.drawerList.replaceChildren(
          dom('div', {
            style: 'text-align:center;color:#8E8E93;font-size:12px;padding:24px 0;',
            text: '在顶部灵动岛选择「框选 / 划词 / 点选」即可开始标注、提炼或提问'
          })
        );
        return;
      }

      const frag = document.createDocumentFragment();
      this.annotations.forEach((item, idx) => {
        const intentObj = INTENTS.find((it) => it.id === item.intent) || INTENTS[0];
        const card = dom('div', {
          className: `note-card ${item.done ? 'is-done' : ''} ${this.activeId === item.id ? 'is-active' : ''}`
        },
          dom('div', { className: 'note-head' },
            dom('span', { text: `#${idx + 1} [${intentObj.label}] ${item.targetName}` }),
            dom('span', { text: item.time })
          ),
          dom('div', { className: 'note-sel', text: `${item.selector || '自定义区域'} · ${item.w}×${item.h} px` }),
          dom('div', { className: 'note-body', text: item.text }),
          dom('div', { className: 'note-ops' },
            dom('button', {
              type: 'button',
              className: 'note-op',
              text: '编辑',
              onclick: (e) => {
                e.stopPropagation();
                const live = this._resolveLiveRect(item);
                this._openPopover({ ...item, ...live }, item);
              }
            }),
            dom('button', {
              type: 'button',
              className: 'note-op',
              text: item.done ? '重开' : '已解决',
              onclick: (e) => {
                e.stopPropagation();
                item.done = !item.done;
                this._save();
              }
            }),
            dom('button', {
              type: 'button',
              className: 'note-op',
              text: '删除',
              onclick: (e) => {
                e.stopPropagation();
                this.annotations = this.annotations.filter((a) => a.id !== item.id);
                if (this.editingId === item.id) {
                  this._closePopover();
                } else if (this.activeId === item.id) {
                  this.activeId = null;
                }
                this._save();
                this.toast('已删除批注');
              }
            })
          )
        );
        card.onclick = () => {
          this.activeId = item.id;
          const live = this._resolveLiveRect(item);
          this.renderPins();
          this.ui.drawerList.querySelectorAll('.note-card').forEach((c) => c.classList.remove('is-active'));
          card.classList.add('is-active');
          window.scrollTo({ top: Math.max(0, live.y - 140), behavior: 'smooth' });
        };
        frag.appendChild(card);
      });
      this.ui.drawerList.replaceChildren(frag);
    }

    renderAll() {
      this.renderPins();
      this.renderDrawer();
    }
  }

  global.AnnotatorApp = AnnotatorApp;
  const bootstrapAnnotator = () => {
    if (global.__ANNOTATOR_INSTANCE__) return;
    const app = new AnnotatorApp();
    global.__ANNOTATOR_INSTANCE__ = app;
    if (global.__ANNOTATOR_AUTO_EXPAND__ && !app.isExpanded) {
      global.requestAnimationFrame(() => !app.isExpanded && app._setExpanded(true));
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrapAnnotator);
  } else {
    bootstrapAnnotator();
  }
})(window);
