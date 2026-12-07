// AI 分类架构师 & 决策模型实战指南核心模块（v2.2）
// 功能：
// 1. 内置 6 套高效分类法模板（PARA / GTD 行动队列 / 研发极客 / 内容创作 / 学术研究 / 综合全景）
// 2. 内置 4 种书签命名风格规范（序号+Emoji / 行动前缀 / 极简中文 / 中英双语）
// 3. 内置 Gemini Decisions API (gemini-decision-1) 使用场景、5 条黄金法则与 4 步实操流程
// 4. 构建带实时上下文（域名分布、标题样本、当前目录、待人工确认低置信度样本）的多轮对话消息
// 5. 健壮解析多轮回复（解释文本 + 建议 + 结构化目录草案）与可视化目录变更 Diff

import { DEFAULT_CATEGORIES, normalizeCategories } from "./categories.js";

export const DECISION_MODEL_GUIDE = {
  scenarios: [
    {
      badge: "choice · 单选分类",
      title: "主题归类 & 大类二级裂变",
      detail: "把 500–5,000+ 标签页按 8–15 个一级目录归类，或对 >50 条的大类裂变 4–8 个二级子目录；返回校准概率与 Top-2 候选，低于阈值自动入「待人工确认」。"
    },
    {
      badge: "score · 0~3 打分",
      title: "留存价值分级与自动置顶",
      detail: "评估长期收藏价值（0=临时页 → 3=核心长期资产），返回连续期望分，导出书签时核心资料自动排在最前面。"
    },
    {
      badge: "noul · 布尔判别",
      title: "无效页 / 登录墙 / 404 识别",
      detail: "给出实质内容概率，精准标出空白页、OAuth 回调、报错页或一次性空搜索页，辅助清理且绝不自动删页。"
    },
    {
      badge: "并行多问 · 0 输出 Token",
      title: "生成模型定规则 + 决策模型跑全量",
      detail: "免费 Gemini 4 / Flash 负责在下方多轮对话把目录边界聊透；gemini-decision-1 每天免费 10,000 次、输出恒为 0 Token，专门负责低成本高并发批量执行。"
    }
  ],
  goldenRules: [
    "决策模型不看 key 名称，只读取每个分类的「判断标准描述（Criteria）」，描述质量决定 90% 准确率。",
    "严格遵守 MECE（互斥且穷尽）：任意两个分类避免重叠关键词（如两类都写 ChatGPT 会导致概率分裂，落入「待确认」）。",
    "按标题/网址分类时，务必写明「典型域名锚点 + 标题关键词 + 排除边界（不含：…）」。",
    "始终保留显式 other 兜底类，防止标题模糊页（如「首页」「Dashboard」）污染核心书签夹。",
    "高效多轮闭环：先聊出骨架 → 跑一轮分类 → 点「诊断待人工确认」把低置信度样本喂回对话修补 Criteria → 重跑精准归位。"
  ],
  workflowSteps: [
    {
      step: "1",
      title: "扫描 / 多浏览器合并",
      desc: "采集当前所有 Chrome 窗口，或拖入 Edge / 其他 Profile 的 JSON 与书签 HTML 统一去重。"
    },
    {
      step: "2",
      title: "选分类法 + 多轮对话定 Criteria",
      desc: "用免费 Gemini 4 / DeepSeek / Codex 选定分类法（如 PARA / 研发库），多轮微调命名与互斥判断标准，预览无误后一键应用。"
    },
    {
      step: "3",
      title: "gemini-decision-1 批量精准归类",
      desc: "点击「开始智能分类」，0 输出 Token 高速完成全量归类、留存价值打分与临时页识别。"
    },
    {
      step: "4",
      title: "反哺优化 / 二级裂变 / 三级回写",
      desc: "若「待人工确认」偏多，点快捷胶囊让 AI 诊断补强标准；单类 >50 条一键裂变二级子目录，最终输出三级书签树。"
    }
  ]
};

export const NAMING_STYLES = [
  {
    id: "numbered_emoji",
    label: "序号 + Emoji（如 01 🤖 AI 与大模型 · 书签永不乱序）",
    promptRule: "目录名采用「两位序号 + 空格 + 1个贴切Emoji + 空格 + 4~8字简洁中文名」格式，例如「01 🤖 AI 与大模型」「02 💻 编程与开发」，other 兜底类命名为「99 📦 其他 / 暂未归类」。"
  },
  {
    id: "clean_zh",
    label: "极简纯中文（如 AI 与大模型 · 清爽直观）",
    promptRule: "目录名采用 4~10 字简洁明了的纯中文短语，不加序号和 Emoji，例如「AI 与大模型」「编程与开发技术」。"
  },
  {
    id: "action_prefix",
    label: "行动前缀法（如 [工具] / [精读] / [参考]）",
    promptRule: "目录名开头统一用方括号标注行动意图（如 [高频]、[工具]、[精读]、[参考]、[项目]、[归档]），例如「[工具] AI 与效率软件」「[精读] 深度技术文章」。"
  },
  {
    id: "bilingual",
    label: "中英双语专业风（如 AI & LLM · 大模型）",
    promptRule: "目录名采用「简短英文主题 · 中文简称」的双语专业风格，例如「AI & LLM · 大模型」「Dev & Docs · 编程开发」。"
  }
];

export const TAXONOMY_METHODOLOGIES = [
  {
    id: "balanced_panorama",
    name: "综合全景法（默认 MECE 强化）",
    tagline: "适合工作 + 学习 + 日常混合的重度浏览器用户",
    guidance:
      "按主要内容领域划分为 8–14 个互不重叠的一级目录（AI、编程、办公效率、设计素材、深度学习、资讯社区、影音娱乐、商业理财、生活消费等），适合综合型多窗口标签页长期沉淀。",
    categories: normalizeCategories(DEFAULT_CATEGORIES)
  },
  {
    id: "para",
    name: "PARA 行动导向法（Tiago Forte）",
    tagline: "按「当前要做什么」而非学科分类，效率控首选",
    guidance:
      "基于 PARA 知识管理法（Projects 进行中项目、Areas 长期责任领域、Resources 兴趣与参考资料、Archives 归档备查），将网页按行动紧迫度与使用频率分层，再在 Resources 下细分核心参考主题。",
    categories: normalizeCategories([
      {
        key: "p_active_projects",
        label: "01 🚀 Projects · 进行中项目",
        color: "red",
        description:
          "当前正在推进的具体项目工作页、需求文档、代码 PR/Issue、正在排查的报错与临近截止日期的任务页面；不含泛泛的长期学习资料。"
      },
      {
        key: "a_work_ops",
        label: "02 🛠️ Areas · 高频工作与效率台",
        color: "blue",
        description:
          "每天或每周反复打开的长期工作台与责任领域工具：飞书/钉钉/Notion、邮箱、日历、云控制台、数据分析看板与团队协作 SaaS。"
      },
      {
        key: "a_growth_finance",
        label: "03 📈 Areas · 财务健康与个人管理",
        color: "orange",
        description:
          "需要长期持续维护的个人领域：理财投资、股票基金、税务账单、健康医疗、职业规划、求职招聘与家庭生活管理页面。"
      },
      {
        key: "r_ai_tech",
        label: "04 🤖 Resources · AI 与技术参考",
        color: "purple",
        description:
          "面向未来的技术与 AI 资料库：大模型/Agent、编程语言、GitHub 开源项目、官方 API 手册、架构博客与技术教程；不含当前项目工单。"
      },
      {
        key: "r_design_creative",
        label: "05 🎨 Resources · 设计素材与灵感",
        color: "pink",
        description:
          "UI/UX 灵感站、Figma 模板、字体图标配色、音视频剪辑素材、文案写作与创意参考案例。"
      },
      {
        key: "r_learning_reading",
        label: "06 📚 Resources · 深度阅读与课程",
        color: "green",
        description:
          "系统课程、电子书、学术论文、行业研报、商业分析长文与跨领域方法论文章。"
      },
      {
        key: "r_media_community",
        label: "07 📰 Resources · 资讯社区与影音",
        color: "yellow",
        description:
          "科技新闻、Twitter/X、Reddit、知乎、YouTube/B站视频、播客及日常休闲娱乐内容。"
      },
      {
        key: "x_archives_shopping",
        label: "08 🗄️ Archives · 购物比价与归档备查",
        color: "cyan",
        description:
          "商品选购对比、数码评测、旅行攻略、已完成或低频备查的历史参考资料。"
      },
      {
        key: "other",
        label: "99 📦 其他 / 暂未归类",
        color: "grey",
        description:
          "标题或网址信息过少、空白/登录页或无法明确归入以上任何 PARA 维度的网页。"
      }
    ])
  },
  {
    id: "gtd_queue",
    name: "GTD 极简行动队列",
    tagline: "专为「几百个标签页想快速消化清零」设计",
    guidance:
      "按用户对标签页的「下一步处理动作」而非主题分类：本周必看精读、常用工具台、长期知识档案、待做消费决策、随时可关的临时消费娱乐页。",
    categories: normalizeCategories([
      {
        key: "action_read_soon",
        label: "🔥 本周必看 / 待精读",
        color: "red",
        description:
          "高价值深度长文、重要教程、技术博客、行业研报、值得静下心精读的论文或核心视频课程；不含纯工具站与电商页。"
      },
      {
        key: "action_daily_tools",
        label: "🛠️ 高频工具与工作台",
        color: "blue",
        description:
          "交互式 Web 应用、AI 对话台、在线文档、云服务控制台、开发调试器、转换工具与日常高频 SaaS；不含纯阅读型文章。"
      },
      {
        key: "action_reference_vault",
        label: "📚 长期备查资料库",
        color: "green",
        description:
          "官方文档手册、GitHub 开源仓库、API 参考、速查表、设计素材库与未来会反复检索的静态参考资源。"
      },
      {
        key: "action_decisions",
        label: "🛒 对比与待决策",
        color: "orange",
        description:
          "商品详情页、数码评测比价、机酒行程规划、课程/服务选型对比、租房买房等需要做决定的页面。"
      },
      {
        key: "action_browse_leisure",
        label: "🍿 碎片资讯与影音娱乐",
        color: "yellow",
        description:
          "热点新闻、社交动态、论坛讨论、短视频/影视/直播/游戏等偏休闲浏览、错过也无损失的页面。"
      },
      {
        key: "action_cleanup",
        label: "🧹 临时跳转与可清理",
        color: "grey",
        description:
          "一次性搜索结果页、登录/授权回调页、支付结果页、报错页、通用站点首页等无长期收藏价值的临时页面。"
      },
      {
        key: "other",
        label: "📦 其他 / 暂未归类",
        color: "grey",
        description:
          "标题过于模糊或跨多个处理队列、难以直接判断下一步动作的网页。"
      }
    ])
  },
  {
    id: "dev_geek",
    name: "研发 / 极客知识库",
    tagline: "适合程序员、独立开发者与 AI 工程师",
    guidance:
      "围绕软件工程与 AI 研发全链路拆分：AI 与 Agent 工程、官方技术文档与规范、GitHub 开源仓库与工具库、排错与实战博客、云服务/运维与部署、产品设计增长。",
    categories: normalizeCategories([
      {
        key: "ai_agent_eng",
        label: "01 🤖 AI 与 Agent 工程",
        color: "purple",
        description:
          "大模型 API（Gemini/OpenAI/Claude/DeepSeek）、Agent 框架、MCP、Prompt 工程、RAG、本地模型推理（Ollama/vLLM）与 AI 论文。"
      },
      {
        key: "official_docs",
        label: "02 📘 官方文档与 API 手册",
        color: "blue",
        description:
          "编程语言、前后端框架、数据库、浏览器标准（MDN/Chrome Developers）的官方参考文档、SDK 手册与规范说明书。"
      },
      {
        key: "oss_repos",
        label: "03 🐙 开源仓库与组件库",
        color: "cyan",
        description:
          "GitHub/GitLab/npm/PyPI/HuggingFace 上的具体开源项目主页、Release、CLI 工具、UI 组件库与插件仓库。"
      },
      {
        key: "debug_blogs",
        label: "04 🧩 排错问答与技术长文",
        color: "green",
        description:
          "StackOverflow、GitHub Issues、掘金/知乎/Medium/Substack 技术专栏、系统架构复盘与源码深度解析文章。"
      },
      {
        key: "cloud_devops",
        label: "05 ☁️ 云服务、运维与部署",
        color: "orange",
        description:
          "Cloudflare、Vercel、AWS/GCP/阿里云控制台、Docker/K8s、域名 DNS、CI/CD 流水线、监控告警与网络安全工具。"
      },
      {
        key: "product_design",
        label: "06 🎨 产品、UI 与独立开发",
        color: "pink",
        description:
          "Figma 原型、前端动效与配色灵感、SaaS 增长变现、ProductHunt、独立开发与商业模式讨论。"
      },
      {
        key: "daily_life",
        label: "07 🧭 资讯、影音与日常",
        color: "yellow",
        description:
          "非技术类新闻社区、YouTube/B站娱乐影音、购物消费与日常生活服务页面。"
      },
      {
        key: "other",
        label: "99 📦 其他 / 暂未归类",
        color: "grey",
        description:
          "标题/网址信息残缺或无法明确归入以上研发知识库目录的杂项网页。"
      }
    ])
  },
  {
    id: "creator_media",
    name: "内容创作 / 自媒体素材库",
    tagline: "适合博主、产品运营、编导与知识 IP",
    guidance:
      "围绕「选题 → 调研 → 制作 → 发布复盘」拆分：选题灵感与热点、爆款与竞品拆解、行业报告与一手信源、视觉音视频素材、AI 创作与剪辑工具、渠道运营与变现。",
    categories: normalizeCategories([
      {
        key: "topic_ideas",
        label: "01 💡 选题灵感与热点趋势",
        color: "yellow",
        description:
          "社交热榜、Twitter/X 讨论、知乎高赞、Reddit、科技新品发布与可作为选题切入点的热点事件页面。"
      },
      {
        key: "benchmark_cases",
        label: "02 🔍 爆款拆解与竞品参考",
        color: "purple",
        description:
          "优质博主主页、爆款视频/长文案例、优秀落地页与值得拆解结构/叙事/封面的对标内容。"
      },
      {
        key: "primary_sources",
        label: "03 📊 一手信源与数据研报",
        color: "blue",
        description:
          "官方公告、论文原文、统计数据站、行业白皮书、财报与可用于内容佐证的权威一手资料。"
      },
      {
        key: "visual_audio_assets",
        label: "04 🎨 视觉、字体与影音素材",
        color: "pink",
        description:
          "免版权图库、配乐音效、字体图标、配色板、视频片段、Figma 封面模板与 B-roll 素材站。"
      },
      {
        key: "creation_tools",
        label: "05 ⚡ AI 写作、剪辑与效率工具",
        color: "cyan",
        description:
          "AI 生成/润色/配音/生图工具、在线排版器、提词器、录屏剪辑工具、笔记与选题排期软件。"
      },
      {
        key: "growth_monetize",
        label: "06 💰 平台运营、增长与变现",
        color: "orange",
        description:
          "各内容平台后台数据、SEO/推荐算法分析、私域转化、广告接单、课程与商业化变现资料。"
      },
      {
        key: "personal_misc",
        label: "07 🌿 个人生活与日常浏览",
        color: "green",
        description:
          "与内容创作无关的购物、出行、日常娱乐或个人事务页面。"
      },
      {
        key: "other",
        label: "99 📦 其他 / 暂未归类",
        color: "grey",
        description:
          "无法归入以上创作链路环节，或信息过少难以判断用途的页面。"
      }
    ])
  },
  {
    id: "research_study",
    name: "学术研究 / 系统学习法",
    tagline: "适合科研人员、学生与深度自学者",
    guidance:
      "围绕知识获取与吸收深度拆分：论文与预印本、系统课程与教材、实验代码与数据集、深度专栏与综述、笔记检索与学术工具。",
    categories: normalizeCategories([
      {
        key: "papers_preprints",
        label: "01 📄 论文与预印本",
        color: "purple",
        description:
          "arXiv、Google Scholar、IEEE/ACM/Nature/Science、Semantic Scholar、OpenReview 论文原文、PDF 与论文解读页。"
      },
      {
        key: "courses_textbooks",
        label: "02 🎓 系统课程与教材",
        color: "green",
        description:
          "大学公开课、Coursera/edX/B站系列教学课、在线电子书、互动学习平台与系统化入门到进阶教程。"
      },
      {
        key: "code_datasets",
        label: "03 🧪 复现代码与数据集",
        color: "blue",
        description:
          "论文官方 GitHub 仓库、Kaggle、HuggingFace Datasets/Models、Colab Notebook 与基准评测榜。"
      },
      {
        key: "deep_reviews",
        label: "04 🧭 行业综述与深度长文",
        color: "cyan",
        description:
          "高质量技术/学术博客、领域综述（Survey）、知乎专栏长文、研报与系统性方法论总结。"
      },
      {
        key: "study_tools",
        label: "05 🗂️ 学术检索与笔记工具",
        color: "orange",
        description:
          "文献管理、LaTeX/Overleaf、翻译润色、思维导图、Obsidian/Notion 笔记与科研绘图工具。"
      },
      {
        key: "daily_non_study",
        label: "06 🎈 资讯、影音与日常生活",
        color: "yellow",
        description:
          "非学习科研用途的日常新闻、社交娱乐、购物与生活服务网页。"
      },
      {
        key: "other",
        label: "99 📦 其他 / 暂未归类",
        color: "grey",
        description:
          "信息过于模糊或不属于上述学习研究类别的网页。"
      }
    ])
  }
];

export const ARCHITECT_PROMPT_PRESETS = [
  {
    id: "optimize_mece",
    label: "🎯 审查重叠 · 优化为严格 MECE",
    prompt:
      "请严格按 gemini-decision-1 决策模型的最佳实践，逐条审查我当前的分类目录：指出哪些分类的 description 存在语义重叠（容易导致概率分裂、掉进「待人工确认」），并直接输出一版严格互斥、附带典型域名/标题锚点词与「不含：…」排除边界的优化目录。"
  },
  {
    id: "apply_para",
    label: "🧭 按 PARA 行动法结合我的网页重构",
    prompt:
      "请结合我当前扫描到的域名与标题分布，按 PARA 行动导向法（Projects / Areas / Resources / Archives）为我量身定制一套 8–12 个互斥书签目录，并说明为什么这样拆分更利于我日常消化。"
  },
  {
    id: "naming_emoji",
    label: "🏷️ 升级为「序号 + Emoji」清晰命名",
    prompt:
      "保持我当前的核心分类语义不变，帮我把全部目录名升级为「两位序号 + Emoji + 简洁中文名」（如 01 🤖 AI 与大模型，兜底类 99 📦 其他 / 暂未归类），并顺手把偏空泛的判断标准改写得更具体。"
  },
  {
    id: "diagnose_review",
    label: "🔬 诊断「待人工确认」反哺优化标准",
    prompt:
      "请重点分析上下文中「待人工确认（低置信度）」的典型网页样本，告诉我为什么决策模型会犹豫（是缺少新分类、还是两个分类边界打架），并给出针对性补强后的新版目录 Criteria。"
  },
  {
    id: "rebalance_big",
    label: "📐 拆分过大分类 · 合并冷门小类",
    prompt:
      "请根据我当前各分类的网页分布（或域名频次），把数量明显过多的大分类拆成更均衡的互斥一级目录，把几乎没网页的冷门目录合并精简，最终控制在 8–14 个目录以内。"
  },
  {
    id: "title_anchors",
    label: "🔎 补全「标题关键词 + 域名锚点」",
    prompt:
      "由于批量分类主要依据网页标题（title）、域名（domain）和路径（path）判断，请为我当前每个分类的 description 补全高频域名锚点、常见中文/英文标题关键词以及明确的排除规则，最大化提升按标题分类的准确率。"
  }
];

export function getMethodologyById(id) {
  return TAXONOMY_METHODOLOGIES.find((m) => m.id === id) || TAXONOMY_METHODOLOGIES[0];
}

export function getNamingStyleById(id) {
  return NAMING_STYLES.find((s) => s.id === id) || NAMING_STYLES[0];
}

/**
 * 构建当前工作台实时上下文快照（供多轮对话与剪贴板提示词复用）
 */
export function buildArchitectContextSnapshot(tabs = [], categories = []) {
  const uniqueTabs = tabs.filter((t) => !t.isDuplicate);

  // 1. 域名与代表性标题分布
  const domainMap = new Map();
  for (const t of uniqueTabs) {
    const host = t.domain || "unknown";
    if (!domainMap.has(host)) {
      domainMap.set(host, { count: 0, samples: [] });
    }
    const entry = domainMap.get(host);
    entry.count += 1;
    if (entry.samples.length < 3 && t.title) {
      entry.samples.push(t.title.slice(0, 68));
    }
  }

  const topDomains = [...domainMap.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 50)
    .map(([host, info]) => `- ${host} (${info.count}个): ${info.samples.join(" | ")}`);

  // 2. 当前目录与各目录已分数量
  const catCounts = new Map();
  for (const c of categories) catCounts.set(c.key, 0);
  let classifiedCount = 0;
  let reviewCount = 0;
  const reviewSamples = [];

  for (const t of uniqueTabs) {
    if (!t.decision) continue;
    classifiedCount += 1;
    const fc = t.decision.finalCategory;
    if (fc === "__review__") {
      reviewCount += 1;
      reviewSamples.push(t);
    } else if (catCounts.has(fc)) {
      catCounts.set(fc, catCounts.get(fc) + 1);
    }
  }

  reviewSamples.sort(
    (a, b) => (a.decision?.categoryConfidence ?? 0) - (b.decision?.categoryConfidence ?? 0)
  );

  const reviewSampleLines = reviewSamples.slice(0, 15).map((t) => {
    const cands = (t.decision?.topCandidates || [])
      .slice(0, 2)
      .map((c) => `${c.key}:${Math.round(c.prob * 100)}%`)
      .join(", ");
    return `- [${t.domain || ""}] ${(t.title || t.url).slice(0, 75)} (候选: ${cands || "无"})`;
  });

  const compactCategories = categories.map((c) => ({
    key: c.key,
    label: c.label,
    color: c.color,
    count: catCounts.get(c.key) || 0,
    description: c.description
  }));

  return {
    totalTabs: tabs.length,
    uniqueCount: uniqueTabs.length,
    classifiedCount,
    reviewCount,
    topDomains,
    reviewSampleLines,
    compactCategories
  };
}

/**
 * 构造 AI 分类架构师的 System Prompt（内嵌决策模型最佳实践 + 实时上下文 + 严格结构化输出协议）
 */
export function buildArchitectSystemPrompt(
  snapshot,
  { methodologyId = "balanced_panorama", namingStyleId = "numbered_emoji" } = {}
) {
  const method = getMethodologyById(methodologyId);
  const naming = getNamingStyleById(namingStyleId);

  const domainBlock =
    snapshot.topDomains.length > 0
      ? snapshot.topDomains.join("\n")
      : "（用户尚未扫描标签页，可直接先讨论通用分类法与目录骨架）";

  const reviewBlock =
    snapshot.reviewSampleLines.length > 0
      ? `\n当前「待人工确认（低置信度）」典型样本（共 ${snapshot.reviewCount} 条，展示置信度最低的前 ${snapshot.reviewSampleLines.length} 条）：\n${snapshot.reviewSampleLines.join("\n")}`
      : "";

  return `你是 TabPrism 的「AI 分类架构师」，专精于个人信息架构（PARA / GTD / 主题知识库）与 Google Gemini Decisions API (gemini-decision-1) 判别式决策模型调优。

你的职责是与用户进行**多轮对话讨论**，持续打磨一套高质量、互斥、易用、在「仅凭网页标题 + 域名 + URL 路径分类」场景下准确率极高的书签分类目录（Criteria）。

【决策模型调优 5 条铁律（必须严格遵守）】
1. gemini-decision-1 不看 key，只看每个分类的 description（Criteria），描述必须具体、可判别。
2. MECE 原则：分类之间严禁重叠关键词；容易混淆的相邻分类要显式写出「包含：…；不含：…」。
3. 标题分类锚点：在 description 中给出典型网站域名、中英文标题特征词。
4. 必须保留最后一个 key 为 "other" 的兜底分类。
5. key 仅允许小写英文、数字、下划线（[a-z0-9_-]+）。

【当前用户偏好参考】
- 参考分类法：${method.name}（${method.guidance}）
- 期望命名风格：${naming.label}（${naming.promptRule}）

【当前工作台实时数据快照】
- 总记录：${snapshot.totalTabs} 条，去重唯一网页：${snapshot.uniqueCount} 条，已分类：${snapshot.classifiedCount} 条，待人工确认：${snapshot.reviewCount} 条。
- 当前分类目录（含已分数量）：
${JSON.stringify(snapshot.compactCategories, null, 2)}

- 用户高频域名与标题样本：
${domainBlock}${reviewBlock}

【严格输出格式要求】
每一轮回复请**仅返回合法 JSON 对象**（不要加 Markdown 围栏或多余前后缀），结构如下：
{
  "reply": "用清晰简洁的中文回答用户问题、解释你的信息架构思路、命名建议或诊断结论（可使用短分点，支持多轮追问）",
  "tips": [
    "1~3 条具体的决策模型/分类实操提示（可选，简短实用）"
  ],
  "proposed_categories": [
    {
      "key": "ai_llm",
      "label": "分类展示名",
      "color": "blue|purple|cyan|green|yellow|orange|pink|red|grey",
      "description": "清晰互斥的判断标准（30~90字，含典型域名/标题锚点与排除边界）"
    }
  ]
}
注意：如果本轮用户只是咨询方法论/使用教程、不需要修改目录，请将 "proposed_categories" 设为 null；只要涉及调整、新建、重命名或优化判断标准，请务必在 "proposed_categories" 中输出完整的调整后目录数组（末尾含 other 兜底类），方便用户一键预览并应用。`;
}

/**
 * 构造发送给 callGenerativeChat 的多轮消息数组（保留最近 10 轮以控制上下文开销）
 */
export function buildArchitectMessages(
  chatHistory,
  userMessage,
  tabs,
  categories,
  options = {}
) {
  const snapshot = buildArchitectContextSnapshot(tabs, categories);
  const systemPrompt = buildArchitectSystemPrompt(snapshot, options);

  const recent = (chatHistory || []).slice(-10).map((turn) => ({
    role: turn.role === "assistant" ? "assistant" : "user",
    content:
      turn.role === "assistant"
        ? JSON.stringify({
            reply: turn.reply || "",
            tips: turn.tips || [],
            proposed_categories: turn.proposedCategories || null
          })
        : String(turn.content || "")
  }));

  return [
    { role: "system", content: systemPrompt },
    ...recent,
    { role: "user", content: String(userMessage || "").trim() }
  ];
}

/**
 * 构造可一键复制到网页版 Gemini / 右上角 Ask Gemini 的完整单段提示词（零 Key 兜底）
 */
export function buildSingleTurnClipboardPrompt(
  userMessage,
  chatHistory,
  tabs,
  categories,
  options = {}
) {
  const snapshot = buildArchitectContextSnapshot(tabs, categories);
  const systemPrompt = buildArchitectSystemPrompt(snapshot, options);
  const historyLines = (chatHistory || [])
    .slice(-6)
    .map((m) => `${m.role === "assistant" ? "AI架构师" : "我"}：${m.role === "assistant" ? m.reply : m.content}`)
    .join("\n");

  return `${systemPrompt}

${historyLines ? `【此前对话摘要】\n${historyLines}\n\n` : ""}【我本轮的需求】
${String(userMessage || "请帮我诊断并优化当前书签分类目录，使其更适合决策模型精准分类。").trim()}`;
}

/**
 * 健壮解析 AI 分类架构师回复：
 * - 优先解析标准 JSON 对象 { reply, tips, proposed_categories }
 * - 兼容直接返回分类数组 [...]
 * - 兼容模型仅回复纯文本讲解（或 Markdown 混排 JSON）
 */
export function parseArchitectResponse(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) {
    throw new Error("AI 返回内容为空，请重试");
  }

  let parsed = null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  try {
    parsed = JSON.parse(candidate);
  } catch {
    // 尝试提取最外层 JSON 对象或数组
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    const firstBracket = candidate.indexOf("[");
    const lastBracket = candidate.lastIndexOf("]");

    if (firstBrace !== -1 && lastBrace > firstBrace && (firstBracket === -1 || firstBrace < firstBracket)) {
      try {
        parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
      } catch {
        parsed = null;
      }
    } else if (firstBracket !== -1 && lastBracket > firstBracket) {
      try {
        parsed = JSON.parse(candidate.slice(firstBracket, lastBracket + 1));
      } catch {
        parsed = null;
      }
    }
  }

  if (Array.isArray(parsed) && parsed.length >= 2) {
    return {
      reply: "已根据你的需求生成新版分类目录草案，请在下方预览并确认是否应用。",
      tips: [],
      proposedCategories: normalizeCategories(parsed)
    };
  }

  if (parsed && typeof parsed === "object") {
    const rawCats = Array.isArray(parsed.proposed_categories)
      ? parsed.proposed_categories
      : Array.isArray(parsed.categories)
        ? parsed.categories
        : null;

    const proposedCategories =
      rawCats && rawCats.length >= 2 ? normalizeCategories(rawCats) : null;

    const tips = Array.isArray(parsed.tips)
      ? parsed.tips.map((t) => String(t || "").trim()).filter(Boolean).slice(0, 5)
      : [];

    const reply = String(parsed.reply || parsed.explanation || parsed.summary || "").trim() ||
      (proposedCategories
        ? `已为你规划 ${proposedCategories.length} 个分类目录，请查看下方变更预览。`
        : trimmed);

    return { reply, tips, proposedCategories };
  }

  // 纯文本兜底：不会报错，直接把自然语言回复展示给用户继续聊
  return {
    reply: trimmed,
    tips: [],
    proposedCategories: null
  };
}

/**
 * 对比当前目录与 AI 提案目录的增删改 Diff，用于渲染变更预览卡片
 */
export function diffCategories(currentCategories = [], proposedCategories = []) {
  const curMap = new Map(currentCategories.map((c) => [c.key, c]));
  const propMap = new Map(proposedCategories.map((c) => [c.key, c]));

  const added = [];
  const modified = [];
  const unchanged = [];
  const removed = [];

  for (const p of proposedCategories) {
    const prev = curMap.get(p.key);
    if (!prev) {
      added.push(p);
    } else if (prev.label !== p.label || prev.description !== p.description) {
      modified.push({ prev, next: p });
    } else {
      unchanged.push(p);
    }
  }

  for (const c of currentCategories) {
    if (!propMap.has(c.key)) {
      removed.push(c);
    }
  }

  return {
    added,
    modified,
    removed,
    unchanged,
    hasChanges: added.length > 0 || modified.length > 0 || removed.length > 0
  };
}
