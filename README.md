<p align="center">
  <img src="assets/logo.png" alt="TabPrism Logo" width="120" />
</p>

<h1 align="center">TabPrism</h1>

<p align="center">
  <strong>把几百个杂乱 Chrome 标签页折射为清晰分类的 AI 棱镜整理器</strong><br/>
  Powered by Google <code>gemini-decision-1</code> · <code>gemini-4-hydrogen</code> · DeepSeek V4 · Local Codex CLI · Chrome Built-in AI
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Chrome-Manifest%20V3-4f8cff?style=flat-square" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/Decision%20Model-gemini--decision--1-22c55e?style=flat-square" alt="Gemini Decision 1" />
  <img src="https://img.shields.io/badge/Zero%20Build-Vanilla%20ESM-a855f7?style=flat-square" alt="Zero Build" />
  <img src="https://img.shields.io/badge/License-MIT-94a3b8?style=flat-square" alt="MIT License" />
</p>

---

## 为什么做 TabPrism？

当你的 Chrome 开了几百个标签页、**大部分都是有用资料舍不得删**，手动整理极其耗时，而传统聊天大模型逐页分类又慢、又贵、还容易胡乱归类。

**TabPrism** 采用「两阶段 + 判别式决策模型」架构，零构建依赖、零隐私上传第三方服务器、绝不误删你的任何标签页：

1. **全窗口只读扫描 + 多浏览器合并导入**：一秒采集所有 Chrome 窗口的全部标签页，并支持一次性拖入多份 **TabPrism JSON 备份** 或 **标准书签 HTML**（Chrome / Edge / Firefox / Safari），自动去除 `utm_*`/`spm` 等跟踪参数、跨来源去重并标注来源标签（如 `[Chrome-工作]` / `[Edge-个人]`），**不唤醒休眠页、不关闭任何页面**。
2. **AI 分类架构师多轮共创 + 决策模型实战指南（阶段一 · v2.2 新增）**：
   - 内置 **决策模型（`gemini-decision-1`）实战指南**：4 大核心适用场景、5 条 Criteria 黄金法则与 4 步高效整理闭环；
   - 内置 **6 套高效分类法**（PARA 行动法 / GTD 队列 / 研发极客 / 内容创作 / 学术研究 / 综合全景）与 **4 种命名风格**（`01 🤖 序号+Emoji` / `[工具] 行动前缀` / 极简中文 / 中英双语）；
   - 支持使用免费 `gemini-4-hydrogen` / `gemini-3.8-flash` / DeepSeek V4 / 本地 Codex CLI 与 AI **多轮对话**反复打磨分类边界，甚至把「待人工确认」里的低置信度页面喂回对话让 AI 反哺修补 Criteria，每轮输出可视化 **目录变更 Diff 预览卡片**，确认后一键应用且支持撤回。
3. **校准概率精准归类 + 大分类自动二级裂变（阶段二）**：首选调用 Google **Gemini Decisions API (`gemini-decision-1`)**，单次并行评估 3 项指标（输出 0 token，免费层每天 **10,000 次**）：
   - `choice`：主题分类 + 每个分类的校准概率与 `confidence`
   - `score`：0–3 长期收藏价值评分（核心资产 / 值得收藏 / 短期参考 / 临时页）
   - `noul`：实质内容判别（识别登录页、空白页、404 等）
   - 置信度低于阈值自动分流至 **「⚠️ 待人工确认」**，并提供 Top-2 候选一键归类。
   - **大分类一键裂变二级子目录（v2.1 新增）**：当某一级分类超过阈值（默认 > 50 个唯一网页）时自动提示「✨ 自动拆分二级子目录」，仅对该大类生成 4–8 个互斥子目录并定向重跑细分（支持暂停续跑与单条手动微调）。
4. **一键整理回写（零丢失，支持三级书签树）**：
   - 一键保存到 Chrome 书签（新建独立带日期根文件夹，自动输出 `根目录 → 一级目录 → 二级子目录` 三级树，绝不覆盖旧书签）
   - 一键按分类生成 Chrome 彩色标签页分组（Tab Groups）
   - 一键导出标准 Netscape 书签 HTML（含三级嵌套目录与可选来源标签）/ Markdown 梳理报告 / JSON 备份
   - 可选仅关闭当前浏览器中完全重复的副本标签页（每个网址保留 1 个主页面）

---

## 支持的引擎与免费方案

| 引擎 | 免费额度 / 成本 | 自动识别 Key 前缀 | 推荐用途 |
|---|---|---|---|
| **Google Gemini (`gemini-decision-1`)** | 免费层 **10,000 次/天**（200 RPM，输出 0 token） | `AIza...` | **阶段二批量分类 & 二级细分（最强首选）** |
| **Google Gemini 免费生成模型** | 未绑计费卡项目免费：`gemini-4-hydrogen` / `gemini-3.8-flash` / `gemini-3.5-flash-lite` | `AIza...` | 阶段一多轮共创目录 & 规划二级子目录 |
| **DeepSeek 官方 API** | `deepseek-flash`（V4.1）/ `deepseek-v4-pro`，极低成本、国内直连 | `sk-...` | 阶段一多轮讨论目录 & 每批 25 页打包分类 |
| **本地 Codex CLI 桥接** | **免额外 API 费**（复用本机 Codex CLI 账号） | 无需 Key | 通过本仓库 `local-codex-bridge` 本地只读桥接 |
| **Groq 官方免费 API** | 每日数千次免费额度，极速推理 | `gsk_...` | 免费目录讨论 & 批量分类 |
| **OpenRouter (`:free`)** | 每天 50 次免费请求（× 每批 25 页 = 1,250 页/天） | `sk-or-v1-...` | 自动路由 `:free` 免费模型 |
| **硅基流动 SiliconFlow** | 国内直连，内置永久免费 Qwen / GLM 模型 | `sk-...` | 国内零门槛免费使用 |
| **Chrome 内置 AI (`LanguageModel`)** | **100% 免费、完全离线端侧推理** | 无需 Key | 零网络隐私模式 |
| **网页版 Gemini / 右上角 Ask Gemini** | **100% 免费、零 Key、零风控** | 无需 Key | 一键复制带上下文提示词 → 讨论后粘贴回 JSON |

---

## 快速安装（30 秒）

```bash
git clone https://github.com/muskioioioioioio/webss.git
```

1. 在 Chrome 地址栏输入 `chrome://extensions/` 并回车。
2. 开启右上角 **「开发者模式」**。
3. 点击 **「加载已解压的扩展程序」**，选择 `webss` 文件夹。
4. 点击工具栏中的 **TabPrism** 棱镜图标，打开全屏工作台即可开始使用。

---

## 可选：接入本地 OpenAI Codex CLI

如果你本机已安装并登录 OpenAI Codex CLI（终端可执行 `codex --version`）：

- **Windows**：双击运行 `local-codex-bridge/start-codex-bridge.bat`
- **macOS / Linux**：终端运行 `bash local-codex-bridge/start-codex-bridge.sh`

安全机制：
- 零第三方依赖（Node.js 18+ 原生模块）
- 仅监听 `127.0.0.1:18765`，严格拒绝所有非 `chrome-extension://` 来源的跨域请求
- 强制使用 `codex exec --skip-git-repo-check --sandbox read-only` 只读沙箱执行

---

## 运行核心单元测试（零依赖）

```bash
node --test tests/*.test.mjs
```

---

## 目录结构

```text
webss/
├── manifest.json                 # Chrome Extension Manifest V3 配置 (v2.2.0)
├── background.js                 # 点击图标打开/聚焦全屏工作台
├── dashboard.html                # 全屏工作台界面（严格遵守 MV3 CSP）
├── styles.css                    # 暗色现代 UI 样式
├── PRD.md                        # 产品需求文档与迭代路线图
├── assets/logo.png               # 项目主 Logo
├── icons/                        # 16 / 48 / 128 透明圆角 PNG 图标
├── js/
│   ├── app.js                    # 主控制器（状态持久化、断点续跑、并发池、多轮对话、二级裂变）
│   ├── taxonomy-architect.js     # AI 分类架构师多轮对话、6 套分类法、4 种命名风与决策模型指南
│   ├── categories.js             # 默认分类树、一级与二级子目录规范化
│   ├── decisions-api.js          # Google Gemini Decisions API (gemini-decision-1) 一级/二级决策客户端
│   ├── llm-providers.js          # 多服务商自动识别、多轮对话、目录/二级子目录生成与批量分类
│   ├── scanner.js                # 全窗口标签页只读扫描与 URL 规范化去重
│   ├── importer.js               # 多浏览器 / 多 Profile JSON & Netscape HTML 解析与跨源去重合并
│   └── organizer.js              # 三级 Chrome 书签树写入、Tab Groups 分组与 HTML/MD/JSON 导出
├── local-codex-bridge/           # 本地 Codex CLI 只读安全桥接服务
│   ├── codex-bridge.mjs
│   ├── start-codex-bridge.bat
│   └── start-codex-bridge.sh
└── tests/                        # Node.js 零依赖自动化单测（覆盖多轮架构师、三级树、合并导入、CSP）
```

## License

[MIT](LICENSE)
