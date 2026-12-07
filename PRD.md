# TabPrism — 产品需求文档（PRD）

> **版本**：v2.2（已完成 P0 超大规模能力 + AI 分类架构师多轮共创工作台）  
> **定位**：面向重度浏览器用户的 Chrome Manifest V3 AI 标签页整理扩展（零后端、零误删、多模型/本地 Codex 混合架构）  
> **目标仓库**：`muskioioioioioio/webss`（项目品牌名：`TabPrism`）

---

## 1. 背景与核心痛点

重度知识工作者与开发者常同时在 Chrome（及多个 Profile / 多个浏览器）中打开 **数百至数千个标签页**，核心痛点包括：
1. **大部分都有用、舍不得删**：标签页充当了「临时知识库」，直接关闭怕丢失重要资料，但手动逐一建文件夹收藏成本过高。
2. **同类混杂、重复打开严重**：相同主题分散在不同窗口，且同一网址常带不同 `utm_*` / `spm` 参数被重复打开多次。
3. **传统聊天大模型逐页分类又慢又贵**：让生成式 LLM 对 1,000+ 标签页逐条输出 JSON 耗时长、输出 token 费高、且缺乏可靠置信度（容易强行错分）。
4. **本地账号与免费额度诉求**：用户希望最大限度利用 **Google Gemini Decisions API (`gemini-decision-1`) 每天 10,000 次免费额度**、**免费生成模型 (`gemini-4-hydrogen` / `gemini-3.8-flash` / Groq / OpenRouter / 硅基流动)**、**低成本 DeepSeek V4** 或 **本机已登录的 OpenAI Codex CLI**，且不触碰服务条款红线（不抓网页版 Cookie、不违规桥接不允许外部调用的应用）。

---

## 2. 产品目标与核心原则

| 原则 | 具体落地要求 |
|---|---|
| **零数据丢失（Non-Destructive）** | 扫描只读、不唤醒休眠标签页（discarded tabs）、不关闭任何原标签页；写入书签始终新建带日期的独立根文件夹，绝不覆盖或删除原有书签。 |
| **概率驱动 + 置信度兜底** | 基于 `gemini-decision-1` 的校准概率输出，低于阈值（默认 `0.70`）或命中兜底类 `other` 的页面自动进入「⚠️ 待人工确认」，杜绝静默错分。 |
| **免费优先 + 多引擎混搭** | 支持「阶段一多轮对话定制目录」与「阶段二全量分类」使用不同引擎（例如：免费 Gemini 4 / 本地 Codex / DeepSeek 多轮打磨目录 + `gemini-decision-1` 免费跑全量分类）。 |
| **开箱即用（Zero-Build MV3）** | 纯原生 ES Modules + 严格遵守 MV3 CSP（无内联脚本/事件、无外部 CDN），解压后 `chrome://extensions/` 加载即用。 |

---

## 3. 核心业务流程（三步漏斗 + 多轮共创 + 二级裂变架构）

```text
[当前 Chrome 全窗口标签页 + 多浏览器 JSON / 书签 HTML 合并输入]
        │
        ▼ (1. 本地只读扫描 / 多源解析 + URL 规范化去重 + 来源聚合，0 Token)
[去重唯一列表 + 来源标签集合 + 域名分布全景摘要 (2K~4K tokens)]
        │
        ▼ (2. 阶段一：AI 分类架构师多轮对话 + 6套分类法/4种命名规范，预览 Diff 后应用)
[严格 MECE 的结构化分类树 Criteria (含显式 other 兜底项)]
        │
        ▼ (3. 阶段二：gemini-decision-1 逐页并行 3 问 / 或多模型 25 页打包分类)
   ├─ choice: 主题分类 + 校准概率 + confidence
   ├─ score:  0~3 留存价值等级（核心资产 / 值得收藏 / 短期参考 / 临时页）
   └─ noul:   是否实质内容（筛出空白页 / 登录页 / 404 / 跳转页）
        │
        ├─ confidence >= 阈值 ──▶ 自动归入对应一级分类（按价值降序排列）
        │      └─ 单类 > 50 条（可手动触发）──▶ ✨ 一键裂变 4~8 个二级子目录并定向重跑
        └─ confidence < 阈值或 other ──▶ 进入「待人工确认」+ Top-2 快捷建议芯片
               └─ 可一键把低置信度样本送回「AI 分类架构师」反哺优化 Criteria！
        │
        ▼ (4. 交互式复核 + 一键输出)
   ├─ Chrome 书签树（自动支持 根目录 → 一级目录 → 二级子目录 三层结构）
   ├─ Chrome 彩色标签页分组（Tab Groups，自动跳过外部导入项）
   ├─ Netscape 标准书签 HTML（三层嵌套）/ Markdown 报告 / JSON 备份（含来源元数据）
   └─ （可选，需二次确认）仅关闭当前浏览器中的重复副本标签页
```

---

## 4. 已实现功能清单（v2.2 基线）

### 4.1 扫描与去重引擎 (`js/scanner.js`)
- 全窗口采集：`chrome.tabs.query({})` + `chrome.tabGroups.query({})`，保留窗口编号、休眠状态、固定状态、原有分组名与当前浏览器来源标签。
- URL 规范化：剥离 `utm_*`、`fbclid`、`gclid`、`spm`、`vd_source` 等跟踪参数与末尾斜杠，精准识别重复副本。
- 重复页复用策略：仅对唯一主页面调用模型，副本自动继承分类结果，零重复 Token 消耗。

### 4.2 判别式决策引擎 (`js/decisions-api.js`)
- 接口：`POST https://generativelanguage.googleapis.com/v1beta/decisions`，模型：`gemini-decision-1`。
- 单次请求共享 `input`（只计 1 次输入 token，输出恒为 0 token），并行评估 `category (choice)`、`keep_value (score)`、`is_useful (noul)`；二级裂变阶段采用轻量单问 `subcategory (choice)` 极速定向细分。
- 工程健壮性：
  - 严格校验返回概率分布与 `confidence`；
  - `429 / 5xx` 遵循 `Retry-After` 指数退避重试；
  - `400` 安全过滤拦截优雅降级归入「待人工确认 / 其他」，绝不中断整批任务。

### 4.3 多模型引擎与自动推荐 (`js/llm-providers.js`)
- **API Key 前缀自动识别**：`AIza` → Google Gemini；`sk-or-v1-` → OpenRouter；`gsk_` → Groq；`sk-` → DeepSeek（可切换硅基流动/自定义）。
- **实时 `/models` 探测与多轮对话底层 (`callGenerativeChat`)**：
  - Google Gemini：`gemini-decision-1`（10,000 RPD 免费）+ 免费生成模型（`gemini-4-hydrogen` / `gemini-3.8-flash` / `gemini-3.5-flash-lite`）
  - DeepSeek 官方 API：`deepseek-flash`（V4.1）/ `deepseek-v4-pro`（每批 25 页打包）
  - Groq / OpenRouter (`:free`) / 硅基流动 SiliconFlow / 自定义 OpenAI 兼容（含本地 Ollama）
  - Chrome 官方内置端侧 AI：`LanguageModel.create()` (Gemini Nano，100% 离线免费)
  - 网页版 Gemini / Chrome 右上角「Ask Gemini」零风控剪贴板协作（复制完整带上下文提示词 → 粘贴回 JSON）

### 4.4 本地 Codex CLI 只读安全桥接 (`local-codex-bridge/`)
- 零依赖 Node.js HTTP 服务，仅监听 `127.0.0.1:18765`。
- 严格校验 `Origin`，仅放行 `chrome-extension://` 来源，拦截一切外部网页请求（HTTP 403）。
- 通过 `stdin` 传入提示词并强制以 `codex exec --skip-git-repo-check --sandbox read-only -o <tmpfile> -` 只读执行，串行队列调度防止进程争抢。

### 4.5 交互工作台与一键回写 (`dashboard.html`, `js/app.js`, `js/organizer.js`)
- 点击图标打开独立全屏工作台标签页（解决 Chrome Popup 失焦关闭问题）。
- 每 5 条自动保存断点至 `chrome.storage.local`，支持暂停/续跑、分页渲染（支持千级列表无卡顿）、实时拖动置信度滑块重算一级与二级路由。
- 支持一键保存到 Chrome 书签、一键创建 Chrome 标签组、导出 Netscape Bookmark HTML / Markdown / JSON，以及带确认弹窗的「仅关闭重复副本页」。

### 4.6 大分类一键自动裂变二级子目录（v2.1 · `js/categories.js`, `js/decisions-api.js`, `js/organizer.js`）
- **自动提示与阈值检测**：当某一级分类下唯一网页数超过 `50` 条时，左侧导航显示「可拆分」徽标，右侧展示高亮引导横幅与「✨ 自动拆分二级子目录」按钮（≥ 6 条亦可按需手动触发）。
- **定向摘要 + 定向细分**：仅提取该大类下的域名/标题样本调用生成式模型产出 4–8 个互斥二级子目录（含显式 `other` 兜底），再用 `gemini-decision-1` 或当前批量模型仅重跑该大类（支持暂停、断点续跑与撤销拆分）。
- **三级交互与三层书签输出**：左侧分类树嵌套展示二级子目录、列表支持候选芯片一键细分及下拉框 `一级 ↳ 二级` 精确调整；Chrome 书签、Netscape HTML 与 Markdown 报告自动升级为 `根目录 → 一级目录 → 二级子目录` 三层树。

### 4.7 多浏览器 / 多 Chrome Profile 合并导入（v2.1 · `js/importer.js`）
- **多格式批量导入**：支持一次性选择或拖拽多份 TabPrism JSON 备份与标准 Netscape Bookmark HTML（Chrome / Edge / Firefox / Safari），自动识别文件格式并保留原书签目录路径作为上下文提示。
- **跨来源去重与来源聚合**：统一 URL 规范化去重（同 URL 优先以本机实时标签页为主记录），自动聚合来源标签（如 `[Chrome-当前 · Edge-个人]`），支持自定义本机来源名、按来源筛选、单来源一键移除，以及可选复用兼容的已有分类结果。
- **安全回写隔离**：创建 Chrome Tab Groups 与「仅关闭重复页」自动跳过外部导入条目；保存到书签 / 导出 HTML / Markdown 时支持可选附加来源标签前缀，导出 JSON 附带 `version` 与 `sourceLabel` 便于跨 Profile 往返合并。

### 4.8 AI 分类架构师多轮对话 & 决策模型实战指南（v2.2 新增 · `js/taxonomy-architect.js`）
- **内置决策模型实战指南（`DECISION_MODEL_GUIDE`）**：在工作台内直观呈现 `gemini-decision-1` 的 4 大高频适用场景（`choice` / `score` / `noul` / 并行多问零输出 Token）、5 条 Criteria 黄金法则（不看 key 只看 description、MECE 互斥、标题/域名锚点与排除边界、`other` 兜底、低置信度反哺迭代）以及 4 步标准整理流程。
- **6 套高效分类法 + 4 种命名规范预设**：内置综合全景法、PARA 行动导向法、GTD 极简行动队列、研发/极客知识库、内容创作/自媒体素材库、学术研究/系统学习法，以及「序号 + Emoji」「极简中文」「行动前缀」「中英双语」命名风格，支持一键直接套用或结合当前扫描网页发给 AI 定制。
- **上下文感知的多轮对话迭代**：自动注入当前域名分布、标题样本、现行目录与「待人工确认」中置信度最低的 15 个样本；内置 6 枚预制场景提示词胶囊（MECE 重叠审查、PARA 重构、序号+Emoji 命名、诊断待确认反哺 Criteria、拆大合小、补全标题与域名锚点），支持自由多轮追问。
- **双通道结构化预览 + 一键撤回 + 零 Key 剪贴板**：每轮回复同时展示中文解释、决策调优提示与「目录变更 Diff 预览卡片（`+新增 / ~调整 / -移除`）」，绝不静默覆盖，点击「✓ 应用此版目录」后支持「↶ 撤回上次应用」；无 API Key 时亦可一键复制带完整上下文的提示词去网页版 Gemini 讨论。

---

## 5. 后续扩展优化路线图（供后续会话直接迭代）

### P0（已完成 ✅ — v2.1 / v2.2）
- [x] **大分类一键自动裂变二级子目录（Hierarchical Split）**
- [x] **多浏览器 / 多 Chrome Profile 合并导入**
- [x] **AI 分类架构师多轮对话调整目录 + 决策模型使用场景/分类法指南**

### P1（分类准确率增强）
1. **模糊标题正文摘要抓取（可选权限）**
   - 仅针对「待人工确认」中的已加载标签页，按需申请 `activeTab` / `scripting` 抓取 `<meta name="description">` 与首屏前 300 字，进行二次精准决策。
2. **多模态低清截图辅助判别**
   - 利用 `gemini-decision-1` 原生图片能力（`resolution: "low"`），对登录墙外但标题无意义（如「首页」「Dashboard」）的当前标签页截屏二次分类。

### P2（体验与自动化）
3. **自定义规则引擎（零 Token 前置分流）**
   - 允许用户配置域名/关键字强制规则（如 `*.feishu.cn` 必进「办公协作」），在调用 AI 前直接命中，进一步提速省额。
4. **增量定期整理（Incremental Sync）**
   - 记录历史已归档 URL 指纹，后续每次打开仅扫描并分类「新增未归档标签页」，并追加到指定书签夹。
5. **GitHub Actions CI & Release 自动打包**
   - 增加自动化测试工作流（基于已有 `tests/*.test.mjs` 校验 MV3 manifest、CSP 合规、核心模块单测）并在打 tag 时自动发布 `tabprism.zip` Release。

---

## 6. 技术约束与安全边界

- **Manifest V3 严格 CSP**：禁止任何内联 `<script>` 与内联 `on*` 事件属性。
- **隐私安全**：API Key 仅存本机 `chrome.storage.local`，不经过任何中间服务器；付费项目隐私数据建议避开免费层（Google Free Tier 允许将输入用于模型改进）。
- **合规边界**：不逆向抓取 `gemini.google.com` Cookie，不破解 Chrome 右上角 Ask Gemini 侧边栏，不违规调用不允许外部接入的桌面客户端。
