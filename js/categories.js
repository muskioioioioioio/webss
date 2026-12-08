// 默认分类目录：key 必须满足 Gemini Decisions API 的 [A-Za-z0-9_-]+ 规范
// 注意：gemini-decision-1 不会读取 key 名称本身，只读取 criteria 中的文字描述，
// 因此每个分类保持精简标签式命名，并在 description 中写清域名锚点、主题关键词与排除边界。

export const DEFAULT_CATEGORIES = [
  {
    key: "ai_llm",
    label: "AI 大模型",
    color: "purple",
    description:
      "ChatGPT、Gemini、Claude、DeepSeek、AI Agent、提示词、RAG、模型 API、AI 生图/视频工具与大模型开源项目（不含纯通用软件教程）。"
  },
  {
    key: "dev_code",
    label: "编程开发",
    color: "blue",
    description:
      "编程语言、GitHub/GitLab 仓库、官方技术文档、API 手册、前后端框架、云计算部署、运维监控与技术排错博客（不含纯大模型对话产品）。"
  },
  {
    key: "work_productivity",
    label: "效率工具",
    color: "cyan",
    description:
      "飞书/钉钉/Notion/Google Docs 在线文档、项目管理、邮箱日历、笔记软件、思维导图、在线格式转换器与日常效率 SaaS。"
  },
  {
    key: "design_media",
    label: "设计素材",
    color: "pink",
    description:
      "UI/UX 灵感、Figma 模板、字体图标、配色板、免版权图库、音视频剪辑素材、原型设计与视觉创意作品集。"
  },
  {
    key: "learning_research",
    label: "深度学习",
    color: "green",
    description:
      "系统在线课程、系列教程、电子书、arXiv 学术论文、行业研究报告、百科知识库与深度长文解析。"
  },
  {
    key: "news_social",
    label: "资讯社区",
    color: "yellow",
    description:
      "科技新闻、行业动态、Twitter/X、Reddit、知乎、即刻、微信公众号文章、论坛讨论帖与热点快讯。"
  },
  {
    key: "video_entertainment",
    label: "影音娱乐",
    color: "red",
    description:
      "YouTube、Bilibili、播客、音乐流媒体、影视剧、游戏攻略、直播与日常休闲娱乐网页。"
  },
  {
    key: "finance_business",
    label: "商业金融",
    color: "orange",
    description:
      "股票基金、宏观经济、财报分析、加密货币、商业模式、营销增长、独立开发变现、跨境电商与创业资讯。"
  },
  {
    key: "shopping_life",
    label: "生活消费",
    color: "grey",
    description:
      "电商商品对比、数码评测、旅行攻略、地图导航、机酒预订、租房购房、健康医疗与本地生活服务。"
  },
  {
    key: "other",
    label: "其他",
    color: "grey",
    description:
      "无法归入以上任何明确标签的网页，或标题与网址信息过于模糊、通用首页及空白杂项页面。"
  }
];

export const TAB_GROUP_COLORS = [
  "blue",
  "purple",
  "cyan",
  "green",
  "yellow",
  "orange",
  "pink",
  "red",
  "grey"
];

export const TAB_GROUP_COLOR_META = {
  blue:   { id: "blue",   name: "蓝色", hex: "#007AFF" },
  purple: { id: "purple", name: "紫色", hex: "#9333EA" },
  cyan:   { id: "cyan",   name: "青色", hex: "#0284C7" },
  green:  { id: "green",  name: "绿色", hex: "#16A34A" },
  yellow: { id: "yellow", name: "黄色", hex: "#CA8A04" },
  orange: { id: "orange", name: "橙色", hex: "#D97706" },
  pink:   { id: "pink",   name: "粉色", hex: "#E11D48" },
  red:    { id: "red",    name: "红色", hex: "#DC2626" },
  grey:   { id: "grey",   name: "灰色", hex: "#71717A" }
};

export const CUSTOM_TAG_PRESETS = [
  {
    key: "ai_agent",
    label: "AI Agent",
    color: "purple",
    description: "Agent 框架、MCP、工具调用、LangGraph、工作流编排与智能体实践。"
  },
  {
    key: "frontend_dev",
    label: "前端工程",
    color: "blue",
    description: "React、Vue、TypeScript、CSS、Vite、浏览器 Web API 与前端架构实践。"
  },
  {
    key: "backend_arch",
    label: "后端架构",
    color: "cyan",
    description: "Go/Rust/Java/Python 服务端、数据库、分布式系统、API 网关与高性能架构。"
  },
  {
    key: "cloud_devops",
    label: "云原生",
    color: "orange",
    description: "Docker、Kubernetes、Cloudflare、Vercel、AWS/GCP、CI/CD 与服务器运维。"
  },
  {
    key: "oss_repos",
    label: "开源项目",
    color: "green",
    description: "GitHub/GitLab 开源仓库主页、Release 发布页、CLI 工具与组件库项目。"
  },
  {
    key: "ui_inspiration",
    label: "UI 灵感",
    color: "pink",
    description: "网页视觉参考、Figma 组件库、排版配色方案、动效案例与优秀落地页。"
  },
  {
    key: "papers_reports",
    label: "论文研报",
    color: "green",
    description: "arXiv 预印本、学术论文 PDF、行业白皮书、统计数据与权威研究报告。"
  },
  {
    key: "indie_maker",
    label: "独立开发",
    color: "yellow",
    description: "SaaS 出海、ProductHunt、定价增长、SEO 流量与个人产品变现经验。"
  },
  {
    key: "investing",
    label: "投资理财",
    color: "red",
    description: "美股港股行情、指数基金、公司财报、资产配置与金融财经资讯。"
  },
  {
    key: "productivity_saas",
    label: "在线工具",
    color: "cyan",
    description: "可直接在浏览器使用的转换器、正则调试、图表绘制、文档与实用工具站。"
  }
];

export const SUBCATEGORY_SPLIT_RECOMMENDED_THRESHOLD = 50;
export const SUBCATEGORY_SPLIT_MIN_TABS = 6;

/**
 * 清洗并校验某个一级分类下的二级子目录列表，保证 key 合法唯一且包含 other 兜底项
 */
export function normalizeSubcategories(subcategories, parentLabel = "") {
  const seen = new Set();
  const result = [];

  for (let i = 0; i < (subcategories || []).length; i++) {
    const raw = subcategories[i];
    if (!raw || typeof raw !== "object") continue;
    const label = String(raw.label || "").trim();
    const description = String(raw.description || "").trim();
    if (!label) continue;

    let key = String(raw.key || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48);

    if (!key) {
      key = `sub_${String(i + 1).padStart(2, "0")}`;
    }
    let uniqueKey = key;
    let suffix = 2;
    while (seen.has(uniqueKey)) {
      uniqueKey = `${key}_${suffix++}`.slice(0, 60);
    }
    seen.add(uniqueKey);

    result.push({
      key: uniqueKey,
      label,
      description: description || `${parentLabel ? `${parentLabel}下的` : ""}${label}相关网页。`
    });
  }

  // 确保二级子目录也存在显式 other 兜底项
  if (!seen.has("other")) {
    result.push({
      key: "other",
      label: "其他",
      description: `属于${parentLabel || "该大类"}但无法明确归入以上细分方向的网页。`
    });
  }

  return result;
}

/**
 * 清洗并校验分类列表，保证 key 合法唯一、包含 other 兜底项，并保留合法的二级子目录 children
 */
export function normalizeCategories(categories) {
  const seen = new Set();
  const result = [];

  for (let i = 0; i < categories.length; i++) {
    const raw = categories[i];
    if (!raw || typeof raw !== "object") continue;
    const label = String(raw.label || "").trim();
    const description = String(raw.description || "").trim();
    if (!label) continue;

    let key = String(raw.key || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48);

    if (!key) {
      key = `cat_${String(i + 1).padStart(2, "0")}`;
    }
    let uniqueKey = key;
    let suffix = 2;
    while (seen.has(uniqueKey)) {
      uniqueKey = `${key}_${suffix++}`.slice(0, 60);
    }
    seen.add(uniqueKey);

    const color = TAB_GROUP_COLORS.includes(raw.color)
      ? raw.color
      : TAB_GROUP_COLORS[result.length % TAB_GROUP_COLORS.length];

    const children =
      uniqueKey !== "other" && Array.isArray(raw.children) && raw.children.length > 0
        ? normalizeSubcategories(raw.children, label)
        : [];

    result.push({
      key: uniqueKey,
      label,
      color,
      description: description || `${label}相关的网页与资源。`,
      children
    });
  }

  // 确保存在显式 other 兜底分类（Google Decisions API 最佳实践）
  if (!seen.has("other")) {
    result.push({
      key: "other",
      label: "其他",
      color: "grey",
      description: "无法归入以上任何明确标签的网页，或信息过于模糊、通用页面。",
      children: []
    });
  }

  return result;
}

/**
 * 计算分类目录的结构指纹（key + label + description + children）：
 * 当用户新增、删除、改名或修改判断标准时指纹必然变化，用于提醒用户可按新目录重验分拣。
 */
export function computeCategoriesFingerprint(categories) {
  const normalized = normalizeCategories(Array.isArray(categories) ? categories : []);
  const canonical = normalized.map((c) => ({
    key: c.key,
    label: c.label,
    description: c.description,
    children: (c.children || []).map((s) => ({
      key: s.key,
      label: s.label,
      description: s.description
    }))
  }));
  const raw = JSON.stringify(canonical);
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `cfp_${(hash >>> 0).toString(16)}`;
}

/**
 * 将 tab.decision 解析为当前分类体系下合法的有效分组 key：
 * - 无 decision 或未分类 → "__unclassified__"
 * - 待人工确认 → "__review__"
 * - finalCategory 仍在当前分类目录中 → 原 key
 * - finalCategory 已被删除/改名 → 安全回退到 "other"（零数据静默丢失）
 */
export function resolveEffectiveCategoryKey(decision, validCategoryKeys) {
  if (!decision || !decision.finalCategory || decision.finalCategory === "__unclassified__") {
    return "__unclassified__";
  }
  const raw = decision.finalCategory;
  if (raw === "__review__") return "__review__";
  if (!validCategoryKeys) return raw;
  if (typeof validCategoryKeys.has === "function") {
    return validCategoryKeys.has(raw) ? raw : "other";
  }
  if (Array.isArray(validCategoryKeys)) {
    const found = validCategoryKeys.some((c) => (typeof c === "string" ? c === raw : c?.key === raw));
    return found ? raw : "other";
  }
  return "other";
}
