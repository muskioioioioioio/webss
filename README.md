<p align="center">
  <img src="assets/logo.png" alt="webss" width="96" />
</p>

<h1 align="center">webss Beta</h1>

**[下载分支测试包 v2.9.1-beta.1](https://github.com/muskioioioioioio/webss/raw/refs/heads/fix/bookmark-scan-and-tab-management/releases/webss-v2.9.1-beta.1.zip)** · [正式版发布页](https://github.com/muskioioioioioio/webss/releases/latest)

将测试包解压到单独的文件夹，例如 `webss-beta`。在 Chrome 扩展管理页开启开发者模式，加载该文件夹。标题栏会显示 Beta。保留正式版原目录，以便两个版本分别加载。两个版本仍可访问同一浏览器配置的标签页和书签，建议用独立的 Chrome 测试配置验证写入和关页功能。

此分支的测试包仅放在 `releases/` 目录。打包时按 `manifest.json` 中的 `version_name` 命名，每次更新递增 beta 编号。测试包不需要创建 GitHub Release 或切换 Latest。

<p align="center">
  <strong>Chrome 标签页与多浏览器书签 AI 批量分类整理扩展（Manifest V3）</strong><br/>
  只读扫描全窗口标签页 · URL 规范化去重 · 多轮对话定制分类目录 · 大分类二级拆分 · 非破坏性写入书签与标签组
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Chrome-Manifest%20V3-4f8cff?style=flat-square" alt="Chrome Manifest V3" />
  <img src="https://img.shields.io/badge/Version-2.9.1-22c55e?style=flat-square" alt="Version 2.9.1" />
  <img src="https://img.shields.io/badge/Zero%20Build-Vanilla%20ESM-a855f7?style=flat-square" alt="Zero Build Vanilla ESM" />
  <img src="https://img.shields.io/badge/License-MIT-94a3b8?style=flat-square" alt="MIT License" />
</p>

---

## 这个项目是做什么的

**webss** 是一个**纯前端、零后端、免构建**的 Chrome Manifest V3 扩展，采用可拖动 macOS 灵动岛控制台 + 浅色 / 黑岛 / 深色三主题工作台 + 默认 3D Bento 实时分拣视图，面向同时打开了几百到几千个标签页（或跨多个浏览器 / 多个 Chrome Profile 积累了大量网页与书签）的用户。

它解决的实际问题很简单：
1. 打开的网页大部分都有用，不敢直接全关，但手动逐个建书签夹整理太耗时。
2. 同一个网页经常带着不同的 `utm_*` / `spm` 跟踪参数在多个窗口重复打开。
3. 直接让普通聊天大模型逐页分类速度慢、费用高、容易强行错分。

### 核心安全原则（默认非破坏性）
- **只读扫描**：读取所有窗口标签页，**不唤醒休眠标签页（discarded tabs）**，也**不会自动关闭任何原标签页**。
- **不覆盖旧书签**：保存到 Chrome 书签时，始终新建带日期的独立根文件夹；书签工作台同步支持按自定义标签安全防重入库与导出。
- **零模拟真实驱动**：智能分拣台严格由真实 AI `decision` 与置信度阈值驱动，绝不伪造概率分布或截断目录，分类前诚实提示等待分拣。
- **低置信度兜底与历史目录兼容**：置信度低于设定阈值（默认 `0.70`）或命中 `other` 的网页自动归入「待人工确认」；若分类目录曾删改导致旧结果 key 失效，输出阶段自动安全回退到 `other`，绝不静默丢数据。
- **按需申请自定义域名权限 & 数据只存本机**：所有 API Key 与分类缓存仅存放在浏览器本地 `chrome.storage.local`，直连所选模型接口，非预设自定义域名通过 `optional_host_permissions` 按需申请。

---

## v2.9.1 扫描、对比与备份

- **扫描标签页**读取当前浏览器配置内已打开的窗口。**扫描书签**读取同一配置中的书签树，包含子文件夹。其他浏览器或其他用户配置的书签需导出为 HTML 或 JSON 再导入。
- 扫描统计中的总数包含不支持的链接，书签库仅收录 HTTP 和 HTTPS。书签库还可能包含手动添加、历史同步和文件导入的记录。重扫按浏览器书签 ID 更新，回收站中的副本不会因重扫被还原。选择父文件夹可同时查看子目录内容。
- **清单 → 重复对比**保留当前来源、分类和搜索范围，同一组在同一页。选择「保留此条」后仅移除当前范围内的其他副本，手动标签合并到保留项。移出清单后 8 秒内可点击撤销。关闭浏览器标签页需要另行确认。对比页的关闭按钮仅处理当前筛选内的副本，保存面板的关闭按钮处理全部来源。
- **书签 → 重复对比**可逐组或批量合并筛选内的重复项，回收站保留副本 30 天。切换筛选会取消隐藏项的勾选。导出时优先使用已勾选项，无勾选时默认导出当前筛选结果。
- **文件导入**先查看数量再确认。收集面板将网页放进清单，书签页的导入按钮将内容存入书签库。
- 在清单逐行添加或选用标签，可按标签名称搜索。转入书签库时，同一网址各副本的手动标签会合并。浏览器没有提供页面描述时，清单使用导入备注、分类理由或域名与分类状态。
- 跨浏览器迁移优先用书签工作台的 **JSON 备份**，保留有效书签、标签、分组、规则和备注，不含回收站和密钥。**HTML 按原文件夹**每条记录导出一次，仅包含有书签的目录。**HTML 按标签**可把多标签记录放入多个目录。Markdown 用于分享。
- **引擎 → 决策配置**提供 Google 官方与 JEV 备用两个独立配置，手动切换。备用项预填 Google 官方 Gemini Decisions 接口，可更换为使用相同请求格式及 `x-goog-api-key` 鉴权的可信 HTTPS 地址，变更地址后需重新输入备用密钥。仅将待分类内容发送给你信任的服务。

## v2.9.0 核心升级亮点

工作台顶栏与灵动岛统一提供 `分拣 | 清单 | AI 对话 | 逐轮分类 | 书签` **五视图切换**（共用浅色 / 黑岛 / 深色三主题、引擎配置与会话网页，支持全链路**双向同步互通**）：

- **书签与标签化管理工作台（`书签` 视图）**：支持多选标签筛选与自定义标签/分组、自动化域名/路径/关键词分流规则、URL 去重防误删、导入 Chrome 现有书签与 `webss` 分类会话、JSON/HTML 双向导出，以及安全分批错峰创建 Chrome 标签页组（单批上限 `20` 条，无需冗余解锁互锁）。
- **书签级双栏主从（Master-Detail）无限 N 级目录工作台**：突破早期 2 层目录限制！左栏支持无限级树形缩进、搜索高亮、拖拽跨层移动与撤回；右栏支持名称、上级目录归属、9 色预览、AI 判断标准编辑与常用细分标签一键添加，关闭灵动岛时自动保存并支持 Toast 撤回。
- **全链路 N 级同步与导出**：无限 N 级目录树及 `finalCategoryPath` 在主工作台清单筛选、逐轮分类双向往返（`importMainCategoriesIntoRounds` / `exportRoundsToMainState`）、Chrome 书签写入、Netscape HTML 与 Markdown 导出之间无损流转。
- **零跳动工具栏 & 解除锁定摩擦**：清单检索/排序/子目录控件独立收拢至 `#listSubbar`，切换视图或聚焦 `#searchInput` 时主工具栏右切换胶囊实现 **0px** 跳动；逐轮分类支持对父级人工确认网页继续细分（`node-direct`）并提供「允许AI重判」/「可重判」切换，全面通过 Apple HIG macOS 排印审计与 Lighthouse 无障碍 **100/100**。

## 逐轮分类与批量限流（v2.8.2 基线能力）

工作台顶栏与灵动岛继续完整保留并强化「逐轮分类」收敛流程：

- **未分类池与增量新增**：尚未归入目录的网页留在池里；新扫描或导入的网页自动进池并显示来源标签与「新增」标记，不自动乱归类。
- **任意深度目录树 + 每层「其他」兜底**：可任意建多级子目录，重名防冲突不吞规则；每层支持一键补建「其他」兜底目录，前端目录树默认保持整洁隐藏空内部子兜底。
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
3. 信息架构师 & 双栏主从无限级目录工作台（精简标签 · 高度可定制）
   ├─ 默认采用 2–5 字精简标签命名规范（支持 5 种命名格式 + 6 套分类模板：综合全景 / PARA / GTD / 研发技术 / 内容创作 / 学术研究）
   ├─ 多轮对话调整互斥目录与分类判断标准（Criteria），预览「新增 / 修改 / 移除」Diff 后手动确认应用（支持撤回）
   └─ 左树右表单 Master-Detail 工作台：支持任意 N 级嵌套、拖拽跨层移动、跨层级合并、9 色色板、常用标签一键添加、撤回及关闭自动保存
         │
         ▼
4. 批量分类、无限次重新验证 & 3D Bento 分拣舞台
   ├─ 首选 Google Gemini Decisions API (gemini-decision-1)：单次共享输入、输出 0 Token，并行评估 3 项：
   │    ├─ category (choice)：主题分类 + 校准概率 + confidence + Top-2 候选
   │    ├─ keep_value (score)：0~3 长期收藏价值评分（临时页 / 短期参考 / 值得收藏 / 核心资产）
   │    └─ is_useful (noul)：是否为实质网页内容（识别空白页、登录/OAuth 回调页、404/500 报错页）
   ├─ 支持任意多次重新验证分拣（全量按新目录重分 / 仅重验待确认 / 单组「重验本组」/ 单条「重验」），默认保护手动调整结果
   └─ 默认直接在 3D Bento 分拣视图实时流式观看 AI 分类飞入全部分类坞站；单类超过 50 条（≥ 6 条可手动触发）一键拆分多级子目录
         │
         ▼
5. 复核预览、书签标签化管理与一键输出
   ├─ 实时预览「预计输出条数」，支持勾选「跳过低价值/临时页」（optSkipTemp）与去重保留高价值页
   ├─ 写入 Chrome 多级书签树（支持任意 N 级嵌套，按收藏价值降序排列）或同步至内置「书签」标签化管理工作台
   ├─ 按一级分类创建 Chrome 彩色标签页分组（Tab Groups，自动跳过外部导入项与固定标签页）；书签页支持安全分批错峰打开（≤20 条/批）
   ├─ 导出标准 Netscape 书签 HTML（含 N 级嵌套与可选来源标签）/ Markdown 报告 / JSON 备份
   └─ 可选（原生模态确认弹窗）：仅关闭当前浏览器中存活的重复副本页，跳过固定页并保证每个网址至少保留 1 个存活主页面
```

---

## 已实现功能清单（v2.9.1）

| 模块 | 核心实现能力 | 对应文件 |
|---|---|---|
| **5 步连贯控制台 + 三主题可拖动灵动岛** | 顶部 macOS 风格灵动岛按 `1 收集 → 2 引擎 → 3 架构师 → 4 分类 → 5 保存` + `视图` / `目录` / `逐轮分类` / `书签` 组织，支持 `⌘/Ctrl+K`、`1-7`、`Esc`、`/` 快捷键与自由拖动记忆位置；原生 **浅色 / 黑岛 / 深色** 三主题切换与 `#listSubbar` 零跳动工具栏。 | [`dashboard.html`](dashboard.html) [`styles.css`](styles.css) [`js/app.js`](js/app.js) |
| **五视图工作台 + 书签标签化管理** | 提供 `分拣 \| 清单 \| AI 对话 \| 逐轮分类 \| 书签` 五视图切换；`书签` 模块支持标签筛选、自动化分流规则、URL 去重防误删、Chrome 书签导入与一键分批错峰安全打开（`≤20` 条/批 Tab Group）。 | [`bookmarks.css`](bookmarks.css) [`js/bookmarks-store.js`](js/bookmarks-store.js) [`js/bookmarks-safe-opener.js`](js/bookmarks-safe-opener.js) [`js/bookmarks-ui.js`](js/bookmarks-ui.js) |
| **逐轮收敛与无损双向互通** | 逐轮视图支持未分类池、无限深度目录树、18 页/批聚焦轮、显式迁移检查、当前目录直属聚类细分（含解除父级确认锁死）、`允许AI重判`/`可重判` 切换、放回负例与标准收紧、只读全量验证，以及含完整 N 级 `finalCategoryPath` 的双向互通。 | [`js/rounds.js`](js/rounds.js) [`js/rounds-engine.js`](js/rounds-engine.js) [`js/rounds-view.js`](js/rounds-view.js) |
| **无限次定向重验 + 默认 3D Bento 分拣舞台** | 支持 **全量重分 / 按新目录重分 / 仅重验待确认 / 检视器「重验本组」/ 单页「重验」** 无限次重新验证，可选「重分时保留我手动调整过的标签页」；100% 由真实 AI 决策驱动，展示全部真实分类坞站 + `待人工确认`。 | [`js/sorting-stage.js`](js/sorting-stage.js) [`js/app.js`](js/app.js) |
| **双栏主从无限 N 级目录工作台** | 采用书签级左树右详情双栏 Master-Detail 布局：支持任意 N 级嵌套创建与父级变更、拖拽跨层移动（防环校验）、跨层级合并、9 色圆点选色板、常用标签一键添加、撤回及关闭灵动岛自动保存。 | [`js/categories.js`](js/categories.js) [`js/taxonomy-architect.js`](js/taxonomy-architect.js) [`js/app.js`](js/app.js) |
| **全窗口只读扫描与多浏览器合并导入** | 采集全部 Chrome 窗口标签页与原有分组；剥离各类营销跟踪参数去重；支持一次导入多份 JSON 备份与标准书签 HTML，跨来源去重与来源筛选。 | [`js/scanner.js`](js/scanner.js) [`js/importer.js`](js/importer.js) |
| **全屏多会话 AI 对话工作台** | 独立全屏两栏聊天工作室（左侧多会话管理与删除 + 上下文卡片，右侧自适应 `field-sizing` 输入框、`停止` 生成控制、思考动效、错误行内重试及 Diff 预览撤回），严格使用对话模型与独立对话密钥。 | [`dashboard.html`](dashboard.html) [`js/taxonomy-architect.js`](js/taxonomy-architect.js) [`js/app.js`](js/app.js) |
| **18 页打包决策、40K TPM 限流与 Key 诊断** | `gemini-decision-1` 与聊天批量统一按 18 页/批复用共享输入，内置 60s 滑动窗口限流（40K TPM / 120 RPM）、`429` 倒计时恢复、缺失补跑、安全拦截二分及 `401/403` 可读中文快速诊断。 | [`js/decisions-api.js`](js/decisions-api.js) [`js/rate-limiter.js`](js/rate-limiter.js) [`js/llm-providers.js`](js/llm-providers.js) |
| **多级子目录拆分与安全回写** | 单类超过 50 条自动提示拆分（≥ 6 条可手动触发）；`resolveEffectiveCategoryKey` 防止旧目录 key 导出丢数据；支持多级 Chrome 书签树、Tab Groups、Netscape HTML / Markdown / JSON 导出及基于存活状态的安全关闭重复页。 | [`js/categories.js`](js/categories.js) [`js/organizer.js`](js/organizer.js) |
| **本地 Codex CLI 只读桥接与打包** | 零依赖 Node.js 本地服务（仅监听 `127.0.0.1:18765`、空体 204、优雅停机）；提供发布打包脚本 `scripts/package.mjs`，一键运行全量单测并校验 MV3 清单、图标与 CSP 后输出纯净的 `dist/webss-v2.9.1-beta.1.zip`。 | [`local-codex-bridge/`](local-codex-bridge/) [`scripts/package.mjs`](scripts/package.mjs) |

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
# 生成纯净安装包 dist/webss-v2.9.1-beta.1.zip，解压后在 chrome://extensions/ 加载即可
```

方式 B — 直接克隆仓库开发加载：
```bash
git clone --branch fix/bookmark-scan-and-tab-management https://github.com/muskioioioioioio/webss.git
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
├── manifest.json                 # Chrome Extension Manifest V3 清单 (v2.9.1)
├── background.js                 # 扩展后台脚本：点击图标打开/聚焦工作台标签页
├── dashboard.html                # 全屏工作台页面（可拖动灵动岛 + 分拣/清单/AI对话/逐轮分类/书签五视图 + 原生 <dialog>）
├── styles.css                    # 主工作台样式表（浅色/黑岛/深色三主题 + Bento 分拣 + AI 对话 + 逐轮分类 + 主从目录工作台）
├── bookmarks.css                 # 书签与标签化管理模块专属样式表
├── PRD.md                        # 完整产品需求文档与版本路线图
├── README.md                     # 项目说明文档
├── LICENSE                       # MIT 开源协议
├── assets/logo.png               # 仓库展示图
├── icons/                        # Chrome 扩展 16 / 48 / 128 像素图标
├── scripts/
│   └── package.mjs               # 零依赖校验与纯净生产 ZIP 发布打包脚本
├── js/
│   ├── app.js                    # 主控制器（状态管理、主从 N 级目录工作台、多会话 AI 对话、无限次重验、五视图同步）
│   ├── sorting-stage.js            # 实时 Bento 3D 分拣台与检视器（100% 真实决策驱动 + 定向重验）
│   ├── bookmarks-store.js        # 书签与自定义标签存储核心（规则匹配、URL 去重、导入导出、兼容桥接）
│   ├── bookmarks-safe-opener.js  # 书签安全分批错峰打开器（单批 ≤20 条 + Tab Group + 进度控制）
│   ├── bookmarks-ui.js           # 书签与标签化管理纯 DOM 视图（筛选、拖拽、规则编辑、安全打开面板）
│   ├── rounds.js                 # 逐轮分类核心逻辑（未分类池、任意 N 级目录树、去锁定细分、全量验证与无损双向互通）
│   ├── rounds-engine.js          # 逐轮分类调用层（18 页/批 Decision API、限流保护、快速中断、严格不切模型）
│   ├── rounds-view.js            # 逐轮分类纯 DOM 视图（三主题融合、搜索分页、显式迁移、可重判切换、备份恢复）
│   ├── rate-limiter.js           # 全局 60s 滑动窗口限流器（40K TPM / 120 RPM / 并发≤2）与 429 恢复
│   ├── scanner.js                # Chrome 全窗口标签页只读扫描、favicon 净化与 URL 规范化去重
│   ├── importer.js               # 多浏览器 JSON / Netscape HTML 导入与跨源去重合并
│   ├── categories.js             # 精简标签目录、任意 N 级递归归一化/遍历工具、9 色元数据与指纹漂移检测
│   ├── taxonomy-architect.js     # 多轮目录对话上下文构造、6 套分类模板、5 种命名格式与 Diff
│   ├── decisions-api.js          # Google Gemini Decisions API 客户端（18 页/批打包、Key 清洗、可读报错）
│   ├── llm-providers.js          # 多服务商识别、Key 诊断、模型探测、多轮对话与 fetchWithRetry
│   └── organizer.js              # 多级 Chrome 书签树/Tab Groups 回写、HTML/Markdown 导出与安全关闭重复页
├── local-codex-bridge/           # 本地 OpenAI Codex CLI 只读 HTTP 桥接服务
│   ├── codex-bridge.mjs
│   ├── start-codex-bridge.bat
│   └── start-codex-bridge.sh
└── tests/                        # Node.js 零依赖单元测试与真实本地服务集成测试
    ├── webss-v21.test.mjs
    ├── webss-v22.test.mjs
    ├── webss-v23.test.mjs
    ├── webss-bookmarks.test.mjs
    ├── webss-v28-batching.test.mjs
    └── webss-v28-rounds.test.mjs
```

---

## 路线图（与 PRD.md 同步）

- **已完成（v2.0 – v2.9.0）**
  - [x] Chrome 全窗口只读扫描、URL 去重、多模型接入与本地 Codex CLI 桥接
  - [x] 大分类一键拆分多级子目录 & 多级书签树输出
  - [x] 多浏览器 / 多 Chrome Profile 的 JSON 与书签 HTML 合并导入
  - [x] 信息架构师多轮对话定制分类目录、分类法/命名预设与 Diff 预览撤回
  - [x] macOS 灵动岛重构、全量真实数据驱动 3D Bento 智能分拣台、按需权限与生产级 ZIP 发布打包
  - [x] 交互降噪与 Gemini 4 Hydrogen 实测优选
  - [x] 默认 3D Bento 分拣舞台、浅色/黑岛/深色三主题、5 步连贯流程与可拖动灵动岛
  - [x] 无限次重新验证（目录漂移检测 / 仅重验待确认 / 单组「重验本组」/ 单条「重验」/ 保护手动调整）、2–5 字精简标签命名规范 & 自定义可视化目录编辑器
  - [x] 全屏多会话 AI 对话工作台（`分拣 | 清单 | AI 对话` + `field-sizing` 固定底栏 + 中断/重试/思考态）与 API Key 智能清洗、可读错误诊断及切换状态自愈
  - [x] **v2.8.1**：18 页/批 Gemini Decision 打包请求、40K TPM 滑动限流、429 倒计时重试与缺失补跑
  - [x] **v2.8.2**：四视图统一工作台（融入「逐轮分类」纯 DOM 视图 + 18 页打包限流接入 + 显式迁移检查 + 当前目录细分 + 双向数据同步与 JSON 备份恢复）
  - [x] **v2.9.0**：五视图统一工作台（新增「书签」标签化管理与安全分批错峰打开）+ 书签级双栏主从无限 N 级目录工作台 + 零跳动 `#listSubbar` 工具栏 + 解除锁定摩擦 + Apple HIG 排印与 Lighthouse 无障碍 100/100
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
