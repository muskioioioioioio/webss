<p align="center">
  <img src="assets/logo.png" alt="TabPrism" width="96" />
</p>

<h1 align="center">TabPrism (webss)</h1>

<p align="center">
  <strong>Chrome 标签页与多浏览器书签 AI 批量分类整理扩展（Manifest V3）</strong><br/>
  只读扫描全窗口标签页 · URL 规范化去重 · 多轮对话定制分类目录 · 大分类二级拆分 · 非破坏性写入书签与标签组
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Chrome-Manifest%20V3-4f8cff?style=flat-square" alt="Chrome Manifest V3" />
  <img src="https://img.shields.io/badge/Version-2.2.0-22c55e?style=flat-square" alt="Version 2.2.0" />
  <img src="https://img.shields.io/badge/Zero%20Build-Vanilla%20ESM-a855f7?style=flat-square" alt="Zero Build Vanilla ESM" />
  <img src="https://img.shields.io/badge/License-MIT-94a3b8?style=flat-square" alt="MIT License" />
</p>

---

## 这个项目是做什么的

**TabPrism** 是一个**纯前端、零后端、免构建**的 Chrome Manifest V3 扩展，面向同时打开了几百到几千个标签页（或跨多个浏览器 / 多个 Chrome Profile 积累了大量网页）的用户。

它解决的实际问题很简单：
1. 打开的网页大部分都有用，不敢直接全关，但手动逐个建书签夹整理太耗时。
2. 同一个网页经常带着不同的 `utm_*` / `spm` 跟踪参数在多个窗口重复打开。
3. 直接让普通聊天大模型逐页分类速度慢、费用高、容易强行错分。

### 核心安全原则（默认非破坏性）
- **只读扫描**：读取所有窗口标签页，**不唤醒休眠标签页（discarded tabs）**，也**不会自动关闭任何原标签页**。
- **不覆盖旧书签**：保存到 Chrome 书签时，始终新建一个带日期的独立根文件夹。
- **低置信度兜底**：置信度低于设定阈值（默认 `0.70`）或命中 `other` 的网页自动归入「待人工确认」，提供 Top-2 候选一键修正，不静默错分。
- **数据只存本机**：所有 API Key 与分类缓存仅存放在浏览器本地 `chrome.storage.local`，直连所选模型接口，不经过任何第三方中转服务器。

---

## 完整工作流程

```text
1. 采集与去重（本地 0 Token）
   ├─ 扫描当前 Chrome 全部窗口标签页（含原有 Tab Group 信息）
   └─ 可选拖入多份 TabPrism JSON 备份 / 标准书签 HTML（Chrome / Edge / Firefox / Safari）
      └─ 自动去除 utm_*/fbclid/gclid/spm 等跟踪参数，跨来源去重并记录来源标签
         │
         ▼
2. 定制分类目录与判断标准（阶段一 · 可选多轮对话）
   ├─ 可直接套用内置 6 套分类模板（综合全景 / PARA / GTD / 研发技术 / 内容创作 / 学术研究）与 4 种命名格式
   ├─ 可使用生成模型与工作台多轮对话调整分类边界，预览「新增 / 修改 / 删除」Diff 后手动确认应用（支持撤回）
   └─ 也可在目录编辑器中手动增删改，或复制提示词到网页版 Gemini / Ask Gemini 讨论后粘贴回 JSON
         │
         ▼
3. 批量分类与二次细分（阶段二）
   ├─ 首选 Google Gemini Decisions API (gemini-decision-1)：单次共享输入、输出 0 Token，并行评估 3 项：
   │    ├─ category (choice)：主题分类 + 校准概率 + 置信度 + Top-2 候选
   │    ├─ keep_value (score)：0~3 长期收藏价值评分（临时页 / 短期参考 / 值得收藏 / 核心资产）
   │    └─ is_useful (noul)：是否为实质网页内容（识别空白页、登录/OAuth 回调页、404/500 报错页）
   ├─ 也支持切换为 DeepSeek / 本地 Codex CLI / Groq / OpenRouter / 硅基流动 / Chrome 内置 AI / Ollama 批量打包分类
   ├─ 低于置信度阈值自动进入「待人工确认」，并可把低置信度样本送回对话让模型修补分类标准
   └─ 单个一级分类超过 50 条（≥ 6 条可手动触发）时，可一键拆分 4~8 个二级子目录并仅重跑该大类
         │
         ▼
4. 复核与一键输出
   ├─ 保存为 Chrome 三层书签树（根目录 → 一级目录 → 二级子目录，按收藏价值降序排列）
   ├─ 按一级分类创建 Chrome 彩色标签页分组（Tab Groups，自动跳过外部导入项）
   ├─ 导出标准 Netscape 书签 HTML（含三层嵌套与可选来源标签）/ Markdown 报告 / JSON 备份
   └─ 可选（需二次确认）：仅关闭当前浏览器中 URL 重复的副本页，每个唯一网址保留 1 个主页面
```

---

## 已实现功能清单（v2.2.0）

| 模块 | 核心实现能力 | 对应文件 |
|---|---|---|
| **全窗口只读扫描与去重** | 采集全部 Chrome 窗口标签页与原有分组；剥离 `utm_*` / `fbclid` / `gclid` / `msclkid` / `spm` / `vd_source` / `ref` 等参数做 URL 规范化；重复副本自动继承主记录分类，不重复消耗额度。 | [`js/scanner.js`](js/scanner.js) |
| **多浏览器 / 多 Profile 合并导入** | 一次性选择或拖拽多份 TabPrism JSON 备份与标准 Netscape 书签 HTML（Chrome / Edge / Firefox / Safari）；跨来源去重（同 URL 优先保留本机实时标签页）；自动合并来源标签，支持按来源筛选、按来源移除，以及可选复用 JSON 中兼容的已有分类。 | [`js/importer.js`](js/importer.js) |
| **多轮对话目录定制与模板预设** | 注入当前域名分布、标题样本、现行目录及「待人工确认」低置信度样本（最多 15 条）；内置 6 套分类模板、4 种命名格式、6 个常用场景快捷提示词与 `gemini-decision-1` 规则编写指南；返回目录草案以 Diff 卡片展示，需手动应用且支持撤回。 | [`js/taxonomy-architect.js`](js/taxonomy-architect.js) |
| **判别式决策 API 客户端** | 对接 `POST https://generativelanguage.googleapis.com/v1beta/decisions` (`gemini-decision-1`)；一级分类单次并行返回 `choice` / `score` / `noul`，二级拆分使用轻量单问；内置 `429/5xx` 退避重试与 `400` 安全拦截降级处理。 | [`js/decisions-api.js`](js/decisions-api.js) |
| **多模型服务商与自动识别** | 根据 API Key 前缀自动匹配服务商（`AIza` / `sk-or-` / `gsk_` / `sk-`），支持 `/models` 实时探测；支持阶段一（定制目录）与阶段二（批量分类）混搭不同引擎；内置网页版 Gemini 剪贴板协作模式。 | [`js/llm-providers.js`](js/llm-providers.js) |
| **大分类二级子目录拆分** | 单类超过 50 条自动提示拆分（≥ 6 条可手动触发）；按该类样本生成 4–8 个互斥二级子目录（含 `other` 兜底）并定向重跑，支持暂停、断点续跑、撤销拆分与单条手动修改一级/二级归属。 | [`js/categories.js`](js/categories.js) [`js/app.js`](js/app.js) |
| **全屏工作台与断点续跑** | 点击扩展图标打开独立全屏标签页（避免 Popup 失焦关闭）；每 5 条自动保存进度到 `chrome.storage.local`，支持暂停/续跑、分页浏览、关键词搜索、按价值/置信度/原窗口排序、实时拖动置信度阈值重算分流。 | [`dashboard.html`](dashboard.html) [`js/app.js`](js/app.js) |
| **非破坏性回写与多格式导出** | 一键写入 Chrome 三层书签树（3 分核心资产带 `★` 前缀）、一键创建 Chrome 标签组、导出 Netscape 书签 HTML / Markdown / JSON，以及带确认弹窗的「仅关闭重复副本页」。 | [`js/organizer.js`](js/organizer.js) |
| **本地 Codex CLI 只读桥接** | 零第三方依赖 Node.js 服务，仅监听 `127.0.0.1:18765`，仅放行 `chrome-extension://` Origin，调用 `codex exec --skip-git-repo-check --sandbox read-only` 复用本机已登录 Codex CLI。 | [`local-codex-bridge/`](local-codex-bridge/) |

---

## 支持的模型与执行引擎

| 引擎 | 默认/支持模型 | 自动识别 Key 前缀 | 适用阶段与特点 |
|---|---|---|---|
| **Google Gemini Decisions API** | `gemini-decision-1` | `AIza...` | **阶段二批量分类 & 二级拆分首选**：免费层每天 10,000 次，输出 0 Token，返回校准概率 |
| **Google Gemini 生成模型** | `gemini-3.8-flash` / `gemini-3.5-flash-lite` / `gemini-4-hydrogen` / `gemini-2.5-flash` | `AIza...` | 阶段一多轮对话定制目录、规划二级子目录，或作为批量打包分类模型 |
| **DeepSeek 官方 API** | `deepseek-flash` / `deepseek-v4-pro` | `sk-...` | 国内直连，每批 25 页打包分类与多轮目录定制 |
| **本地 Codex CLI 桥接** | 本机 Codex CLI 默认模型（支持指定模型） | 无需 Key | 通过 `local-codex-bridge` 复用本机 Codex CLI，不消耗额外 API Key |
| **Groq 官方 API** | `llama-3.3-70b-versatile` / `qwen/qwen3-32b` / `llama-3.1-8b-instant` 等 | `gsk_...` | 免费高速推理，每批 20 页打包 |
| **OpenRouter** | `openrouter/free` 及多款 `:free` 免费模型 | `sk-or-v1-...` | 每天 50 次免费请求 × 每批 25 页 |
| **硅基流动 SiliconFlow** | `Qwen/Qwen3-8B` / `Qwen/Qwen2.5-7B-Instruct` / `THUDM/GLM-4-9B-0414` 等 | `sk-...` | 国内直连，内置多款免费中文模型 |
| **Chrome 内置端侧 AI** | `LanguageModel` (`gemini-nano`) | 无需 Key | 100% 本地离线运行，零网络请求（需桌面版 Chrome 已启用 Gemini Nano） |
| **自定义 OpenAI 兼容接口** | 任意 `/v1/chat/completions` 模型（如本地 Ollama / LM Studio） | 按需填写 | 自定义 Base URL 与模型名 |
| **网页版 Gemini / Ask Gemini** | 手动剪贴板协作 | 无需 Key | 一键复制带上下文提示词，粘贴讨论结果 JSON 导入，不抓取网页 Cookie |

---

## 安装与使用

### 1. 安装 Chrome 扩展

方式 A — 克隆仓库：
```bash
git clone https://github.com/muskioioioioioio/webss.git
```

方式 B — 下载发行版：前往 [Releases](https://github.com/muskioioioioioio/webss/releases) 下载最新版本的 **`Source code (zip)`** 并解压（`manifest.json` 位于根目录）。

加载到 Chrome：
1. 地址栏打开 `chrome://extensions/`。
2. 开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择项目根目录。
4. 点击浏览器工具栏的 **TabPrism** 图标，打开全屏工作台。

### 2. 可选：启动本地 Codex CLI 桥接

如果你本机已安装并登录 OpenAI Codex CLI（终端可正常执行 `codex --version`），且想复用本机 Codex 而不配置云端 API Key：

- **Windows**：运行 [`local-codex-bridge/start-codex-bridge.bat`](local-codex-bridge/start-codex-bridge.bat)
- **macOS / Linux**：运行 `bash local-codex-bridge/start-codex-bridge.sh`

桥接服务安全限制：
- 仅使用 Node.js 18+ 原生模块，无第三方依赖。
- 仅绑定 `127.0.0.1:18765`，拒绝所有非 `chrome-extension://` 来源的跨域请求（HTTP 403）。
- 强制以 `codex exec --skip-git-repo-check --sandbox read-only` 只读沙箱串行执行。

---

## 运行单元测试

项目使用 Node.js 原生测试运行器，零外部依赖：

```bash
node --test tests/*.test.mjs
```

测试覆盖：二级子目录规范化与决策路由、Netscape HTML 与 JSON 多浏览器合并去重、三级书签/HTML/Markdown 导出、多轮目录对话解析与 Diff 计算，以及 Manifest V3 与 CSP 静态完整性校验。

---

## 仓库目录结构

```text
webss/
├── manifest.json                 # Chrome Extension Manifest V3 清单 (v2.2.0)
├── background.js                 # 扩展后台脚本：点击图标打开/聚焦工作台标签页
├── dashboard.html                # 全屏工作台页面（严格遵守 MV3 CSP，无内联脚本）
├── styles.css                    # 工作台样式表
├── PRD.md                        # 完整产品需求文档与版本路线图
├── README.md                     # 项目说明文档
├── LICENSE                       # MIT 开源协议
├── assets/logo.png               # 图标资源
├── icons/                        # Chrome 扩展 16 / 48 / 128 像素图标
├── js/
│   ├── app.js                    # 主控制器（状态管理、断点续跑、并发调度、交互绑定）
│   ├── scanner.js                # Chrome 全窗口标签页只读扫描与 URL 规范化去重
│   ├── importer.js               # 多浏览器 JSON / Netscape HTML 导入与跨源去重合并
│   ├── categories.js             # 默认一级目录、一级/二级子目录校验与规范化
│   ├── taxonomy-architect.js     # 多轮目录对话上下文构造、6 套分类模板、4 种命名格式与 Diff
│   ├── decisions-api.js          # Google Gemini Decisions API (gemini-decision-1) 客户端
│   ├── llm-providers.js          # 多服务商识别、模型探测、多轮对话与批量打包分类
│   └── organizer.js              # Chrome 三级书签写入、Tab Groups 分组与 HTML/MD/JSON 导出
├── local-codex-bridge/           # 本地 OpenAI Codex CLI 只读 HTTP 桥接服务
│   ├── codex-bridge.mjs
│   ├── start-codex-bridge.bat
│   └── start-codex-bridge.sh
└── tests/                        # Node.js 零依赖单元测试
    ├── tabprism-v21.test.mjs
    └── tabprism-v22.test.mjs
```

---

## 路线图（与 PRD.md 同步）

- **已完成（v2.0 – v2.2）**
  - [x] Chrome 全窗口只读扫描、URL 去重、多模型接入与本地 Codex CLI 桥接
  - [x] 大分类一键拆分二级子目录 & 三层书签树输出
  - [x] 多浏览器 / 多 Chrome Profile 的 JSON 与书签 HTML 合并导入
  - [x] 工作台多轮对话定制分类目录、分类法/命名预设与 Diff 预览撤回
- **规划中（尚未实现，详见 [`PRD.md`](PRD.md)）**
  - [ ] P1：针对「待人工确认」的已加载页面按需抓取摘要正文做二次判别
  - [ ] P1：结合低清页面截图辅助分类无意义标题页
  - [ ] P2：自定义域名/关键字零 Token 前置分流规则引擎
  - [ ] P2：增量定期整理（仅分类新增未归档标签页）
  - [ ] P2：GitHub Actions CI 自动化测试与 Tag 自动打包 Release

---

## 隐私与合规说明

- 严格遵守 Chrome Manifest V3 CSP（无内联 `<script>`、无内联事件处理器、无外部 CDN）。
- 不抓取 `gemini.google.com` Cookie，不破解 Chrome 内置 Ask Gemini 侧边栏。
- 若使用各模型厂商的免费层（如 Google AI Studio Free Tier），请注意对应服务商的数据使用条款；敏感页面建议使用本地模型（Chrome 内置 AI / Ollama）或付费隐私层。

## License

[MIT](LICENSE)
