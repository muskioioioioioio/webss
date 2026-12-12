# webss — 产品需求文档（PRD）

> **版本**：v2.9.0（五视图统一工作台：`分拣 | 清单 | AI 对话 | 逐轮分类 | 书签` · 书签标签化管理 · 双栏主从无限级目录工作台 · 18 页/批限流）  
> **定位**：面向重度浏览器用户的 Chrome Manifest V3 AI 标签页整理扩展（零后端、零误删、多模型/本地 Codex 混合架构）  
> **目标仓库**：`muskioioioioioio/webss`（项目名：`webss`）

---

## 1. 背景与核心痛点

重度知识工作者与开发者常同时在 Chrome（及多个 Profile / 多个浏览器）中打开 **数百至几千个标签页**，核心痛点包括：
1. **大部分都有用、舍不得删**：标签页充当了「临时知识库」，直接关闭怕丢失重要资料，但手动逐一建文件夹收藏成本过高。
2. **同类混杂、重复打开严重**：相同主题分散在不同窗口，且同一网址常带不同 `utm_*` / `spm` 参数被重复打开多次。
3. **传统聊天大模型逐页分类又慢又贵**：让生成式 LLM 对 1,000+ 标签页逐条输出 JSON 耗时长、输出 token 费高、且缺乏可靠置信度（容易强行错分）。
4. **本地账号与免费额度诉求**：用户希望最大限度利用 **Google Gemini Decisions API (`gemini-decision-1`) 每天 10,000 次免费额度**、**免费生成模型 (`gemini-4-hydrogen` / `gemini-3.8-flash` / Groq / OpenRouter / 硅基流动)**、**低成本 DeepSeek V4** 或 **本机已登录的 OpenAI Codex CLI**，且不触碰服务条款红线（不抓网页版 Cookie、不违规桥接不允许外部调用的应用）。

---

## 2. 产品目标与核心原则

| 原则 | 具体落地要求 |
|---|---|
| **零数据丢失（Non-Destructive）** | 扫描只读、不唤醒休眠标签页（discarded tabs）、不关闭任何原标签页；写入书签始终新建带日期的独立根文件夹；分类目录变动后旧 key 通过 `resolveEffectiveCategoryKey` 安全回退 `other`，重分时默认保护手动调整过的标签页；关闭重复页实时查询存活状态并保护固定页与最后 1 个存活主页面。 |
| **零模拟 · 真实概率驱动** | 所有列表统计与 3D Bento 分拣台严格使用真实 AI 决策与校准置信度，绝不使用哈希伪造概率分布或截断目录；低于阈值（默认 `0.70`）或命中 `other` 自动进入「待人工确认」。 |
| **精简标签 + 无限次重验闭环** | 目录名坚持 2–5 字精准标签风格（边界约束沉淀在 `description`），拒绝冗长泛化命名；支持任意修改/新增目录后无限次按新目录重分、仅重验待确认、或针对单个分类/单页原地重新验证。 |
| **免费优先 + 多引擎混搭** | 支持「阶段一多轮对话定制目录」与「阶段二全量分类」使用不同引擎；统一使用 45s 超时 + `Retry-After` 指数退避重试 + `401/403` 快速失败保护；非本机自定义 OpenAI 域名通过 `optional_host_permissions` 按需授权。 |
| **开箱即用（Zero-Build MV3）** | 纯原生 ES Modules + 严格遵守 MV3 CSP（无内联脚本/事件、无外部 CDN、无 `innerHTML` 动态拼装），提供 `scripts/package.mjs` 一键全检并构建纯净安装包。 |

---

## 3. 核心业务流程（5 步闭环 + 无限次定向重验 + 3D Bento 分拣）

```text
[当前 Chrome 全窗口标签页 + 多浏览器 JSON / 书签 HTML 合并输入]
        │
        ▼ (1. 收集与去重：只读扫描 / 多源导入 + URL 规范化去重，0 Token)
[去重唯一列表 + 来源标签集合 + 域名分布全景摘要 (2K~4K tokens)]
        │
        ▼ (2. 连接引擎：实测并优选 Gemini 4 / DeepSeek / 本地 Codex / Ollama)
[实测可用模型 + 每日 10,000 次免费 gemini-decision-1 判别配置]
        │
        ▼ (3. 信息架构师 & 自定义目录编辑器：5 种命名规范 · 默认 2-5 字精准标签 · 9 色可视化选色板 + 细分标签芯片)
[严格 MECE 的结构化分类树 Criteria (含显式 other 兜底项，支持 Diff 预览、撤回与「保存并立即重分」)]
        │
        ▼ (4. 分类分拣：默认 3D Bento 分拣舞台实时流式归位 + 无限次定向重验 + 二级拆分)
   ├─ choice: 主题分类 + 校准概率 + confidence
   ├─ score:  0~3 留存价值等级（核心资产 / 值得收藏 / 短期参考 / 临时页）
   └─ noul:   是否实质内容（筛出空白页 / 登录页 / 404 / 跳转页）
        │
        ├─ 目录改动检测 (categoriesFingerprint) ──▶ 一键「按新目录重分」（默认保护手动改过的结果）
        ├─ 定向重验 ──▶ 仅重验待确认 / 检视器「重验本组」 / 单条「重验」
        ├─ confidence >= 阈值 ──▶ 卡片流式飞入对应 Bento 坞站（单类 > 50 条可拆分二级子目录）
        └─ confidence < 阈值或 other ──▶ 进入「待人工确认」坞站（原位打开检视器调整或重验）
        │
        ▼ (5. 保存输出：实时预览预计条数 + 一键写入/导出)
   ├─ 可选「跳过低价值/临时页」（optSkipTemp）过滤临时网页
   ├─ Chrome 书签树（根目录 → 一级目录 → 二级子目录 三层结构）
   ├─ Chrome 彩色标签页分组（Tab Groups，自动跳过外部导入项与固定标签页）
   ├─ Netscape 标准书签 HTML（三层嵌套）/ Markdown 报告 / JSON 备份
   └─ （可选，原生 <dialog> 二次确认）安全关闭当前浏览器中存活的重复副本标签页
```

---

## 4. 已实现功能清单（v2.5 基线）

### 4.1 扫描与去重引擎 (`js/scanner.js`)
- 全窗口采集：`chrome.tabs.query({})` + `chrome.tabGroups.query({})`，保留窗口编号、休眠状态、固定状态、原有分组名与当前浏览器来源标签；使用 `sanitizeFavIconUrl` 过滤内部/非安全图标 URL。
- URL 规范化：剥离 `utm_*`、`fbclid`、`fb_action_ids`、`gclid`、`msclkid`、`yclid`、`igshid`、`mc_cid`、`mc_eid`、`spm`、`vd_source`、`_hsenc`、`_hsmi` 等跟踪参数与末尾斜杠。
- 重复页复用策略：仅对唯一主页面调用模型，副本自动继承分类结果，零重复 Token 消耗。

### 4.2 判别式决策引擎与全局限流 (`js/decisions-api.js`, `js/rate-limiter.js`)
- 接口：`POST https://generativelanguage.googleapis.com/v1beta/decisions`，模型：`gemini-decision-1`。
- **18 页/批共享 input 打包**：分类定义表与评价标准只放在共享 `input`（整批只计 1 次输入，输出恒为 0 token），每条按 ID 绑定独立问题，缺失条目只重跑缺失子集，安全过滤拦截自动二分隔离；同步支持 `keep_value (score)` 与 `subcategory (choice)` 批量判别。
- **40K TPM / 120 RPM 滑动窗口限流与 429 恢复**：`SlidingWindowRateLimiter` 限制并发 ≤ 2、60s 滑动窗口 40,000 TPM 与 120 RPM（按实际 `promptTokenCount` 校准），`429` 优先遵循 `Retry-After` 否则 `5s→10s→20s→35s` 退避并向界面回调倒计时；`401/403` 快速失败。

### 4.3 多模型引擎、Gemini 4 实测优选与按需域名权限 (`js/llm-providers.js`, `manifest.json`)
- **API Key 前缀自动识别**：`AIza` → Google Gemini；`sk-or-v1-` → OpenRouter；`gsk_` → Groq；`sk-` → DeepSeek（可切换硅基流动/自定义）。
- **Gemini 4 Hydrogen 默认优先 + 真实可用性探测**：默认推荐 `gemini-4-hydrogen`（自动适配 `thinkingConfig.thinkingLevel`，移除不兼容的 `temperature`/`topP`/`topK`），点击「实测并优选」会按候选顺序发送真实 `generateContent` 探针，401 快速失败、配额/权限不足自动顺延到首个实测可用的免费模型。
- **统一重试与超时 (`fetchWithRetry`)**：模型探测、对话与批量分类请求均具备 45s 超时、遵循 `Retry-After` 的 `429/5xx` 退避重试，以及 `401/403` 快速失败保护。
- **按需权限 (`optional_host_permissions`)**：使用非本机 `custom_openai` 地址时，在用户手势同步触发阶段按需请求对应 Origin 访问权限，避免上架过度索权。

### 4.4 本地 Codex CLI 只读安全桥接 (`local-codex-bridge/`)
- 零依赖 Node.js HTTP 服务，仅监听 `127.0.0.1:18765`，严格放行 `chrome-extension://` Origin 拒绝外部跨域（403），`OPTIONS` 204 返回空响应体并携带 `Vary: Origin`，支持 3s `SIGKILL` 兜底回收与 `SIGINT/SIGTERM` 优雅关闭。

### 4.5 可拖动灵动岛 + 三主题 + 四视图工作台 (`dashboard.html`, `styles.css`, `js/app.js`, `js/sorting-stage.js`, `js/rounds*.js`)
- 顶部 macOS 风格灵动岛支持按住把手或标题空白区自由拖动，自动边界夹紧、记住上次位置、`归位`/双击顶部居中回弹，并按 `1 收集 → 2 引擎 → 3 架构师 → 4 分类 → 5 保存` + `视图` / `目录` / `逐轮分类` 组织工作流。
- 右上角三段式主题切换（**浅色**：白画布+白岛；**黑岛** `obsidian`：浅色工作台+OLED 黑曜石灵动岛/Toast；**深色** `dark`：暗色工作台+暗色灵动岛），全量写入 `chrome.storage.local`。
- **四视图协同（`分拣 | 清单 | AI 对话 | 逐轮分类`）**：默认进入 3D Bento 实时分拣台；「逐轮分类」直接融入工作台作为第 4 主视图，支持未分类池、无限深度目录树（含每层「其他」兜底与重名校验）、18 页/批聚焦轮、显式迁移检查、当前目录直属聚类细分、单条/批量/整目录放回池子与标准收紧、只读全量验证（显式统计未返回项）、JSON 备份导出/导入恢复，以及与主工作台的目录/结果双向同步。
- 目录编辑器草稿隔离保存，批量操作防抖落盘并于 `pagehide` 自动刷新保存；核心脚本（`app.js` / `rounds*.js`）严格使用纯 DOM API 与 `replaceChildren`，全量消除 `innerHTML` 与开发期遗留文件。

### 4.6 大分类二级拆分、多源导入与安全回写 (`js/categories.js`, `js/importer.js`, `js/organizer.js`)
- `resolveEffectiveCategoryKey` 保障历史/已删分类数据零静默丢失；`optSkipTemp` 可选过滤低价值临时页面；`closeDuplicateTabs` 基于实时标签页状态跳过后置固定页并绝不关闭任何 URL 的最后一个存活主页面。

### 4.7 多格式测试与零依赖发布打包 (`tests/`, `scripts/package.mjs`)
- `node scripts/package.mjs` 运行全量测试，校验 MV3 清单、版本号、描述长度、PNG 图标像素尺寸、CSP 合规、核心模块零 `innerHTML` 及零 `dev/` 残留后，输出仅包含运行时必需文件的 `dist/webss-v2.9.0.zip`。

---

## 5. 后续扩展优化路线图

### P0（已完成 ✅ — v2.1 – v2.9.0）
- [x] **大分类一键自动拆分二级子目录（Hierarchical Split）**
- [x] **多浏览器 / 多 Chrome Profile 合并导入**
- [x] **信息架构师多轮对话调整目录 + 决策模型使用场景/分类法指南**
- [x] **v2.3 生产级重构与真实端到端全流程验证（移除全部开发残留与模拟数据、灵动岛 + 真实 Bento 分拣台、统一超时重试、安全关闭重复页、纯净 ZIP 发布脚本）**
- [x] **v2.4 交互降噪与 Gemini 4 Hydrogen 实测优选**
- [x] **v2.5 默认 3D Bento 分拣舞台 + 浅色/黑岛/深色三主题 + 5 步连贯工作流 + 可拖动灵动岛**
- [x] **v2.6 无限次重新验证（目录漂移检测 / 仅重验待确认 / 单组与单页重验 / 保护手动调整）+ 2–5 字精准标签命名规范 + 自定义可视化目录编辑器**
- [x] **v2.7 全屏多会话 AI 对话工作台（`分拣 | 清单 | AI 对话` + `field-sizing` 固定底栏 + 中断/重试/思考态）与 API Key 智能清洗、可读错误诊断**
- [x] **v2.8.1 18 页/批 Gemini Decision 打包请求、40K TPM / 120 RPM 滑动窗口限流与 429 倒计时恢复**
- [x] **v2.8.2 四视图统一工作台（融入「逐轮分类」纯 DOM 视图 + 18 页打包限流接入 + 显式迁移检查 + 当前目录细分 + 双向数据同步与 JSON 备份恢复 + 决策 Key 与对话 Key 严格物理隔离）**
- [x] **v2.9.0 五视图统一工作台 + 书签标签化管理（安全分批错峰打开 ≤20 条/批）+ 书签级双栏主从无限 N 级目录工作台（零跳动 `#listSubbar` 工具栏、解除锁定摩擦、Apple HIG macOS 排印对齐与 Lighthouse 无障碍 100/100）**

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
   - 增加自动化测试工作流（基于已有 `tests/*.test.mjs` 与 `scripts/package.mjs` 校验）并在打 tag 时自动发布 `webss-v<version>.zip` Release。

---

## 6. 技术约束与安全边界

- **Manifest V3 严格 CSP**：禁止任何内联 `<script>` 与内联 `on*` 事件属性。
- **隐私安全**：API Key 仅存本机 `chrome.storage.local`，不经过任何中间服务器；付费项目隐私数据建议避开免费层（Google Free Tier 允许将输入用于模型改进）。
- **合规边界**：不逆向抓取 `gemini.google.com` Cookie，不破解 Chrome 右上角 Ask Gemini 侧边栏，不违规调用不允许外部接入的桌面客户端。
