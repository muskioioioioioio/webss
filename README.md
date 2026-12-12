<p align="center">
  <img src="assets/logo.png" alt="webss" width="96" />
</p>

<h1 align="center">webss</h1>

<p align="center">
  <strong>Chrome 标签页与多浏览器书签 AI 批量分类整理扩展（Manifest V3）</strong><br/>
  只读扫描全窗口标签页 · URL 规范化去重 · 多轮对话定制分类目录 · 大分类二级拆分 · 非破坏性写入书签与标签组
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Chrome-Manifest%20V3-4f8cff?style=flat-square" alt="Chrome Manifest V3" />
  <img src="https://img.shields.io/badge/Version-2.8.2-22c55e?style=flat-square" alt="Version 2.8.2" />
  <img src="https://img.shields.io/badge/Zero%20Build-Vanilla%20ESM-a855f7?style=flat-square" alt="Zero Build Vanilla ESM" />
  <img src="https://img.shields.io/badge/License-MIT-94a3b8?style=flat-square" alt="MIT License" />
</p>

---

## 这个项目是做什么的

**webss** 是一个**纯前端、零后端、免构建**的 Chrome Manifest V3 扩展，采用可拖动 macOS 灵动岛控制台 + 浅色 / 黑岛 / 深色三主题工作台 + 默认 3D Bento 实时分拣视图，面向同时打开了几百到几千个标签页（或跨多个浏览器 / 多个 Chrome Profile 积累了大量网页）的用户。

它解决的实际问题很简单：
1. 打开的网页大部分都有用，不敢直接全关，但手动逐个建书签夹整理太耗时。
2. 同一个网页经常带着不同的 `utm_*` / `spm` 跟踪参数在多个窗口重复打开。
3. 直接让普通聊天大模型逐页分类速度慢、费用高、容易强行错分。

### 核心安全原则（默认非破坏性）
- **只读扫描**：读取所有窗口标签页，**不唤醒休眠标签页（discarded tabs）**，也**不会自动关闭任何原标签页**。
- **不覆盖旧书签**：保存到 Chrome 书签时，始终新建一个带日期的独立根文件夹。
- **零模拟真实驱动**：智能分拣台严格由真实 AI `decision` 与置信度阈值驱动，绝不伪造概率分布或截断目录，分类前诚实提示等待分拣。
- **低置信度兜底与历史目录兼容**：置信度低于设定阈值（默认 `0.70`）或命中 `other` 的网页自动归入「待人工确认」；若分类目录曾删改导致旧结果 key 失效，输出阶段自动安全回退到 `other`，绝不静默丢数据。
- **按需申请自定义域名权限 & 数据只存本机**：所有 API Key 与分类缓存仅存放在浏览器本地 `chrome.storage.local`，直连所选模型接口，非预设自定义域名通过 `optional_host_permissions` 按需申请。

---

## 逐轮分类与批量限流（v2.8.2）

工作台顶栏与灵动岛统一提供 `分拣 | 清单 | AI 对话 | 逐轮分类` 四视图切换（共用三套主题、引擎配置与会话网页，支持目录与归属**双向同步互通**）：

- **未分类池与增量新增**：尚未归入目录的网页留在池里；新扫描或导入的网页自动进池并显示来源标签与「新增」标记，不自动乱归类。
- **任意深度目录树 + 每层「其他」兜底**：可任意建多级子目录，重名防冲突不吞规则；每层支持一键补建「其他」兜底目录。
- **18 页/批打包与 40K TPM 限流**：决策模型与聊天批量统一遵循工作台「2 引擎」选择（绝不静默切换模型，且**决策 Key 与对话 Key 严格物理隔离**，各自独立填写、独立实测、绝不互通），按 18 页/批复用共享输入并内置 60s 滑动窗口限流、429 倒计时重试、错误快速中断与逐批断点存盘。
- **聚焦轮 + 显式迁移检查**：聚焦轮仅扫描未分类池（或父目录直属网页）；需跨目录检查时手动触发「检查已归类迁移建议」，所有确认弹窗默认不预勾。
- **当前目录直属细分 + 聚类提议**：在目录里发起「AI 建议子目录」默认只分析该目录现有直属网页，也可切到未分类池；建目录默认不强行覆盖归类。
- **放回池子与标准收紧**：支持单条/批量/整目录放回未分类池并记为负例；反复被退回触发「AI 建议收紧标准」，采纳后自动清理提示；人工重新确认移回自动消除冲突负例。
- **全量验证与备份恢复**：只读重判已归类网页并显式统计失败未判条数，逐条决定采纳/保留/放回；支持层级树写入 Chrome 书签、HTML/Markdown 导出及 **JSON 备份导出与导入恢复**。

## 完整工作流程

```text
1. 采集与去重（本地 0 Token）
   ├─ 扫描当前 Chrome 全部窗口标签页（含原有 Tab Group 信息，自动过滤不安全的内部 favicon）
   └─ 可选拖入多份本扩展导出的 JSON 备份 / 标准书签 HTML（Chrome / Edge / Firefox / Safari）
      └─ 自动去除 utm_*/fbclid/gclid/yclid/igshid/mc_cid/spm 等跟踪参数，跨来源去重并记录来源标签
         │
         ▼
2. 连接引擎与实测优选（1–2 分钟配好）
   ├─ 支持 Google Gemini（默认实测免费 Gemini 4 Hydrogen）、DeepSeek、本地 Codex CLI、Groq、OpenRouter、硅基流动、Chrome 内置 AI 与 Ollama
   └─ 自动识别 API Key 前缀并按顺序实测模型可用性，不可用时自动顺延
         │
         ▼
3. 信息架构师 & 自定义标签目录（精简标签 · 高度可定制）
   ├─ 默认采用 2–5 字精简标签命名规范（支持 5 种命名格式 + 6 套分类模板：综合全景 / PARA / GTD / 研发技术 / 内容创作 / 学术研究）
   ├─ 多轮对话调整互斥目录与分类判断标准（Criteria），预览「新增 / 修改 / 移除」Diff 后手动确认应用（支持撤回）
   └─ 全新可视化目录编辑器：快速新增栏 + 9 色可视化色板 + 10 个常用细分标签一键添加 + 排序/字数提醒，支持「保存并立即重分」
         │
         ▼
4. 批量分类、无限次重新验证 & 3D Bento 分拣舞台
   ├─ 首选 Google Gemini Decisions API (gemini-decision-1)：单次共享输入、输出 0 Token，并行评估 3 项：
   │    ├─ category (choice)：主题分类 + 校准概率 + confidence + Top-2 候选
   │    ├─ keep_value (score)：0~3 长期收藏价值评分（临时页 / 短期参考 / 值得收藏 / 核心资产）
   │    └─ is_useful (noul)：是否为实质网页内容（识别空白页、登录/OAuth 回调页、404/500 报错页）
   ├─ 支持任意多次重新验证分拣（全量按新目录重分 / 仅重验待确认 / 单组「重验本组」/ 单条「重验」），默认保护手动调整结果
   └─ 默认直接在 3D Bento 分拣视图实时流式观看 AI 分类飞入全部分类坞站；单类超过 50 条（≥ 6 条可手动触发）一键拆分 4~8 个二级子目录
         │
         ▼
5. 复核预览与一键输出
   ├─ 实时预览「预计输出条数」，支持勾选「跳过低价值/临时页」（optSkipTemp）与去重保留高价值页
   ├─ 保存为 Chrome 三层书签树（根目录 → 一级目录 → 二级子目录，按收藏价值降序排列）
   ├─ 按一级分类创建 Chrome 彩色标签页分组（Tab Groups，自动跳过外部导入项与固定标签页）
   ├─ 导出标准 Netscape 书签 HTML（含三层嵌套与可选来源标签）/ Markdown 报告 / JSON 备份
   └─ 可选（原生模态确认弹窗）：仅关闭当前浏览器中存活的重复副本页，跳过固定页并保证每个网址至少保留 1 个存活主页面
```

---

## 已实现功能清单（v2.8.2）

| 模块 | 核心实现能力 | 对应文件 |
|---|---|---|
| **5 步连贯控制台 + 三主题可拖动灵动岛** | 顶部 macOS 风格灵动岛按 `1 收集 → 2 引擎 → 3 架构师 → 4 分类 → 5 保存` + `视图` / `目录` / `逐轮分类` 组织，支持 `⌘/Ctrl+K`、`1-7`、`Esc`、`/` 快捷键与按住把手/顶栏自由拖动（自动夹紧、`chrome.storage.local` 位置记忆、`归位`/双击顶部居中回弹）；原生 **浅色 / 黑岛（浅底黑曜石岛）/ 深色** 三主题切换；目录改动自动触发漂移检测引导重分。 | [`dashboard.html`](dashboard.html) [`styles.css`](styles.css) [`js/app.js`](js/app.js) |
| **四视图工作台 + 逐轮收敛与双向互通** | 提供 `分拣 \| 清单 \| AI 对话 \| 逐轮分类` 四视图切换；逐轮视图支持未分类池、任意深度目录树（含每层「其他」兜底）、18 页/批聚焦轮、显式迁移检查、当前目录直属聚类细分、放回负例与标准收紧、只读全量验证、JSON 备份恢复及与主工作台目录/结果双向同步。 | [`js/rounds.js`](js/rounds.js) [`js/rounds-engine.js`](js/rounds-engine.js) [`js/rounds-view.js`](js/rounds-view.js) |
| **无限次定向重验 + 默认 3D Bento 分拣舞台** | 支持 **全量重分 / 按新目录重分 / 仅重验待确认 / 检视器「重验本组」/ 单页「重验」** 无限次重新验证，可选「重分时保留我手动调整过的标签页」；100% 由真实 AI 决策驱动，展示全部真实分类坞站 + `待人工确认`，支持流式飞入、重分配动画与子目录拆分直达。 | [`js/sorting-stage.js`](js/sorting-stage.js) [`js/app.js`](js/app.js) |
| **精简标签命名 & 自定义可视化目录编辑器** | 默认 2–5 字精准标签命名（如 `AI 大模型`、`编程开发`、`效率工具`），拒绝冗长泛化大类名；目录编辑器提供快速自定义表单（IME 安全回车）、9 色可视化圆点选色板、10 个细分标签一键添加芯片、排序按钮与「保存并立即重分」。 | [`js/categories.js`](js/categories.js) [`js/taxonomy-architect.js`](js/taxonomy-architect.js) |
| **全窗口只读扫描与多浏览器合并导入** | 采集全部 Chrome 窗口标签页与原有分组；剥离各类营销跟踪参数去重；支持一次导入多份 JSON 备份与标准书签 HTML，跨来源去重与来源筛选。 | [`js/scanner.js`](js/scanner.js) [`js/importer.js`](js/importer.js) |
| **全屏多会话 AI 对话工作台** | 独立全屏两栏聊天工作室（左侧多会话管理与删除 + 上下文卡片，右侧自适应 `field-sizing` 输入框、`停止` 生成控制、思考动效、错误行内重试及 Diff 预览撤回），自动忽略错误轮次，不再挤在灵动岛弹窗中。 | [`dashboard.html`](dashboard.html) [`js/taxonomy-architect.js`](js/taxonomy-architect.js) [`js/app.js`](js/app.js) |
| **18 页打包决策、40K TPM 限流与 Key 诊断** | `gemini-decision-1` 与聊天批量统一按 18 页/批复用共享输入，内置 60s 滑动窗口限流（40K TPM / 120 RPM）、`429` 倒计时恢复、缺失补跑、安全拦截二分及 `401/403` 可读中文快速诊断。 | [`js/decisions-api.js`](js/decisions-api.js) [`js/rate-limiter.js`](js/rate-limiter.js) [`js/llm-providers.js`](js/llm-providers.js) |
| **大分类二级子目录拆分与安全回写** | 单类超过 50 条自动提示拆分（≥ 6 条可手动触发）；`resolveEffectiveCategoryKey` 防止旧目录 key 导出丢数据；支持输出条数实时预览、三层 Chrome 书签与 Tab Groups，以及基于存活状态的安全关闭重复页。 | [`js/categories.js`](js/categories.js) [`js/organizer.js`](js/organizer.js) |
| **本地 Codex CLI 只读桥接与打包** | 零依赖 Node.js 本地服务（仅监听 `127.0.0.1:18765`、空体 204、优雅停机）；提供发布打包脚本 `scripts/package.mjs`，一键运行全量单测并校验 MV3 清单、图标与 CSP 后输出纯净的 `dist/webss-v2.8.2.zip`。 | [`local-codex-bridge/`](local-codex-bridge/) [`scripts/package.mjs`](scripts/package.mjs) |

---

## 支持的模型与执行引擎

| 引擎 | 默认/支持模型 | 自动识别 Key 前缀 | 适用阶段与特点 |
|---|---|---|---|
| **Google Gemini Decisions API** | `gemini-decision-1` | `AIza...` | **阶段二批量分类 & 逐轮聚焦首选**：18 页/批共享输入 + 40K TPM 保护，输出 0 Token，返回校准概率 |
| **Google Gemini 生成模型** | `gemini-4-hydrogen`（默认优先实测）/ `gemini-3.8-flash` / `gemini-3.5-flash-lite` / `gemini-2.5-flash` | `AIza...` | 信息架构师多轮对话、聚类提议、标准生成，或作为批量打包分类模型 |
| **DeepSeek 官方 API** | `deepseek-flash` / `deepseek-v4-pro` | `sk-...` | 国内直连，每批 25 页打包分类与多轮目录定制 |
| **本地 Codex CLI 桥接** | 本机 Codex CLI 默认模型（支持指定模型） | 无需 Key | 通过 `local-codex-bridge` 复用本机 Codex CLI，不消耗额外 API Key |
| **Groq 官方 API** | `llama-3.3-70b-versatile` / `qwen/qwen3-32b` / `llama-3.1-8b-instant` 等 | `gsk_...` | 免费高速推理，每批 20 页打包 |
| **OpenRouter** | `openrouter/free` 及多款 `:free` 免费模型 | `sk-or-v1-...` | 每天 50 次免费请求 × 每批 25 页 |
| **硅基流动 SiliconFlow** | `Qwen/Qwen3-8B` / `Qwen/Qwen2.5-7B-Instruct` / `THUDM/GLM-4-9B-0414` 等 | `sk-...` | 国内直连，内置多款免费中文模型 |
| **Chrome 内置端侧 AI** | `LanguageModel` (`gemini-nano`) | 无需 Key | 100% 本地离线运行，零网络请求（需桌面版 Chrome 已启用 Gemini Nano） |
| **自定义 OpenAI 兼容接口** | 任意 `/v1/chat/completions` 模型（如本地 Ollama / LM Studio） | 按需填写 | 自定义 Base URL 与模型名（非本机域名通过 `optional_host_permissions` 按需授权） |
| **网页版 Gemini / Ask Gemini** | 手动剪贴板协作 | 无需 Key | 一键复制带上下文提示词，粘贴讨论结果 JSON 导入，不抓取网页 Cookie |

---

## 安装与打包发布

### 1. 安装 Chrome 扩展

方式 A — 构建纯净发布包后解压加载（推荐）：
```bash
node scripts/package.mjs
# 生成纯净安装包 dist/webss-v2.8.2.zip，解压后在 chrome://extensions/ 加载即可
```

方式 B — 直接克隆仓库开发加载：
```bash
git clone https://github.com/muskioioioioioio/webss.git
```

加载到 Chrome：
1. 地址栏打开 `chrome://extensions/`。
2. 开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择解压后的扩展根目录（含 `manifest.json`）。
4. 点击浏览器工具栏的 **webss** 扩展图标，打开全屏工作台。

### 2. 可选：启动本地 Codex CLI 桥接

如果你本机已安装并登录 OpenAI Codex CLI（终端可正常执行 `codex --version`），且想复用本机 Codex 而不配置云端 API Key：

- **Windows**：运行 [`local-codex-bridge/start-codex-bridge.bat`](local-codex-bridge/start-codex-bridge.bat)
- **macOS / Linux**：运行 `bash local-codex-bridge/start-codex-bridge.sh`

桥接服务安全限制：
- 仅使用 Node.js 18+ 原生模块，无第三方依赖。
- 仅绑定 `127.0.0.1:18765`，拒绝所有非 `chrome-extension://` 来源的跨域请求（HTTP 403）。
- 强制以 `codex exec --skip-git-repo-check --sandbox read-only` 只读沙箱串行执行，支持优雅超时清理与信号关闭。

---

## 运行自动化测试与发布校验

项目使用 Node.js 原生测试运行器，零外部依赖：

```bash
# 运行全部单元测试、真实 HTTP 重试测试与本地 Codex Bridge 进程集成测试
node --test tests/*.test.mjs

# 一键运行全量校验并打包纯净可上架 ZIP
node scripts/package.mjs
```

---

## 仓库目录结构

```text
webss/
├── manifest.json                 # Chrome Extension Manifest V3 清单 (v2.8.2)
├── background.js                 # 扩展后台脚本：点击图标打开/聚焦工作台标签页
├── dashboard.html                # 全屏工作台页面（可拖动灵动岛 + 分拣/清单/AI对话/逐轮分类四视图 + 原生 <dialog>）
├── styles.css                    # 工作台样式表（浅色/黑岛/深色三主题 + Bento 分拣 + AI 对话 + 逐轮分类）
├── PRD.md                        # 完整产品需求文档与版本路线图
├── README.md                     # 项目说明文档
├── LICENSE                       # MIT 开源协议
├── assets/logo.png               # 仓库展示图
├── icons/                        # Chrome 扩展 16 / 48 / 128 像素图标
├── scripts/
│   └── package.mjs               # 零依赖校验与纯净生产 ZIP 发布打包脚本
├── js/
│   ├── app.js                    # 主控制器（状态管理、多会话 AI 对话、草稿隔离、无限次重验、四视图同步）
│   ├── sorting-stage.js            # 实时 Bento 3D 分拣台与检视器（100% 真实决策驱动 + 定向重验）
│   ├── rounds.js                 # 逐轮分类核心逻辑（未分类池、任意级目录树、负例退回、全量验证与双向互通）
│   ├── rounds-engine.js          # 逐轮分类调用层（18 页/批 Decision API、限流保护、快速中断、严格不切模型）
│   ├── rounds-view.js            # 逐轮分类纯 DOM 视图（三主题融合、搜索分页、显式迁移、备份恢复）
│   ├── rate-limiter.js           # 全局 60s 滑动窗口限流器（40K TPM / 120 RPM / 并发≤2）与 429 恢复
│   ├── scanner.js                # Chrome 全窗口标签页只读扫描、favicon 净化与 URL 规范化去重
│   ├── importer.js               # 多浏览器 JSON / Netscape HTML 导入与跨源去重合并
│   ├── categories.js             # 精简标签目录、9 色元数据、指纹漂移检测与回退保护
│   ├── taxonomy-architect.js     # 多轮目录对话上下文构造、6 套分类模板、5 种命名格式与 Diff
│   ├── decisions-api.js          # Google Gemini Decisions API 客户端（18 页/批打包、Key 清洗、可读报错）
│   ├── llm-providers.js          # 多服务商识别、Key 诊断、模型探测、多轮对话与 fetchWithRetry
│   └── organizer.js              # 三层 Chrome 书签/Tab Groups 回写、安全关闭重复页与导出
├── local-codex-bridge/           # 本地 OpenAI Codex CLI 只读 HTTP 桥接服务
│   ├── codex-bridge.mjs
│   ├── start-codex-bridge.bat
│   └── start-codex-bridge.sh
└── tests/                        # Node.js 零依赖单元测试与真实本地服务集成测试
    ├── webss-v21.test.mjs
    ├── webss-v22.test.mjs
    ├── webss-v23.test.mjs
    ├── webss-v28-batching.test.mjs
    └── webss-v28-rounds.test.mjs
```

---

## 路线图（与 PRD.md 同步）

- **已完成（v2.0 – v2.8.2）**
  - [x] Chrome 全窗口只读扫描、URL 去重、多模型接入与本地 Codex CLI 桥接
  - [x] 大分类一键拆分二级子目录 & 三层书签树输出
  - [x] 多浏览器 / 多 Chrome Profile 的 JSON 与书签 HTML 合并导入
  - [x] 信息架构师多轮对话定制分类目录、分类法/命名预设与 Diff 预览撤回
  - [x] macOS 灵动岛重构、全量真实数据驱动 3D Bento 智能分拣台、按需权限与生产级 ZIP 发布打包
  - [x] 交互降噪与 Gemini 4 Hydrogen 实测优选
  - [x] 默认 3D Bento 分拣舞台、浅色/黑岛/深色三主题、5 步连贯流程与可拖动灵动岛
  - [x] 无限次重新验证（目录漂移检测 / 仅重验待确认 / 单组「重验本组」/ 单条「重验」/ 保护手动调整）、2–5 字精简标签命名规范 & 自定义可视化目录编辑器
  - [x] 全屏多会话 AI 对话工作台（`分拣 | 清单 | AI 对话` + `field-sizing` 固定底栏 + 中断/重试/思考态）与 API Key 智能清洗、可读错误诊断及切换状态自愈
  - [x] **v2.8.1**：18 页/批 Gemini Decision 打包、40K TPM 滑动限流、429 倒计时重试与缺失补跑
  - [x] **v2.8.2**：四视图统一工作台（融入「逐轮分类」纯 DOM 视图 + 18 页打包接入 + 显式迁移检查 + 当前目录细分 + 双向数据同步与 JSON 备份恢复）
- **规划中（尚未实现，详见 [`PRD.md`](PRD.md)）**
  - [ ] P1：针对「待人工确认」的已加载页面按需抓取摘要正文做二次判别
  - [ ] P1：结合低清页面截图辅助分类无意义标题页
  - [ ] P2：自定义域名/关键字零 Token 前置分流规则引擎
  - [ ] P2：增量定期整理（仅分类新增未归档标签页）
  - [ ] P2：GitHub Actions CI 自动化测试与 Tag 自动打包 Release

---

## 隐私与合规说明

- 严格遵守 Chrome Manifest V3 CSP（无内联 `<script>`、无内联事件处理器、无外部 CDN、无 `innerHTML` 动态注入）。
- 不抓取 `gemini.google.com` Cookie，不破解 Chrome 内置 Ask Gemini 侧边栏。
- 若使用各模型厂商的免费层（如 Google AI Studio Free Tier），请注意对应服务商的数据使用条款；敏感页面建议使用本地模型（Chrome 内置 AI / Ollama）或付费隐私层。

## License

[MIT](LICENSE)
