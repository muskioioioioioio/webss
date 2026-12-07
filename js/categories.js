// 默认分类目录：key 必须满足 Gemini Decisions API 的 [A-Za-z0-9_-]+ 规范
// 注意：gemini-decision-1 不会读取 key 名称本身，只读取 criteria 中的文字描述，
// 因此每个分类都需要清晰、互不重叠的描述，并保留显式的 "other" 兜底类。

export const DEFAULT_CATEGORIES = [
  {
    key: "ai_llm",
    label: "AI 与大模型",
    color: "purple",
    description:
      "人工智能、大语言模型（ChatGPT、Gemini、Claude、DeepSeek）、AI Agent、提示词、模型 API、AI 绘画/视频工具、AI 论文与开源项目。"
  },
  {
    key: "dev_code",
    label: "编程与开发技术",
    color: "blue",
    description:
      "软件开发、编程语言、GitHub/GitLab 仓库、技术文档、API 手册、云计算、服务器运维、前端/后端框架、数据库、StackOverflow 与技术博客。"
  },
  {
    key: "work_productivity",
    label: "办公协作与效率工具",
    color: "cyan",
    description:
      "在线文档、飞书/钉钉/Notion/Google Docs、项目管理、邮件、日历、流程图、笔记软件、浏览器工具、在线转换器与日常效率 SaaS。"
  },
  {
    key: "design_media",
    label: "设计、素材与创意",
    color: "pink",
    description:
      "UI/UX 设计、Figma、字体、图标、配色、图库、剪辑素材、原型参考、设计灵感网站与视觉创意作品。"
  },
  {
    key: "learning_research",
    label: "学习资料与深度阅读",
    color: "green",
    description:
      "在线课程、教程、电子书、学术论文、行业报告、知识库、百科、深度长文、方法论与技能学习内容。"
  },
  {
    key: "news_social",
    label: "资讯、社区与讨论",
    color: "yellow",
    description:
      "科技新闻、行业动态、Twitter/X、Reddit、知乎、即刻、微信公众号文章、论坛讨论贴与热点资讯。"
  },
  {
    key: "video_entertainment",
    label: "视频、影音与娱乐",
    color: "red",
    description:
      "YouTube、Bilibili、播客、音乐、影视剧、游戏攻略、直播、娱乐休闲类网页。"
  },
  {
    key: "finance_business",
    label: "商业、金融与理财",
    color: "orange",
    description:
      "股票基金、加密货币、宏观经济、财报分析、商业模式、营销增长、跨境电商、创业与副业变现资料。"
  },
  {
    key: "shopping_life",
    label: "购物、消费与生活服务",
    color: "grey",
    description:
      "淘宝、京东、亚马逊、商品比价、数码评测、旅行攻略、地图、机酒预订、租房、健康医疗与本地生活服务。"
  },
  {
    key: "other",
    label: "其他 / 暂未归类",
    color: "grey",
    description:
      "无法归入以上任何明确主题的网页，或标题与网址信息过于模糊、通用首页、杂项页面。"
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
      label: "其他 / 综合",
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
      label: "其他 / 暂未归类",
      color: "grey",
      description: "无法归入以上任何明确主题的网页，或信息过于模糊、通用页面。",
      children: []
    });
  }

  return result;
}

/**
 * 可选的阶段一能力：调用生成式 Gemini 模型（如 gemini-2.5-flash）
 * 一次性浏览所有标签页的域名与标题样本，为用户定制最贴合的分类目录。
 */
export async function suggestCategoriesWithGemini(tabs, apiKey, model = "gemini-2.5-flash") {
  if (!apiKey) {
    throw new Error("请先填写 Google AI Studio API Key");
  }

  // 按域名聚合统计，再抽取代表性标题，确保几百上千个标签页也能轻松塞进一次请求
  const domainMap = new Map();
  for (const t of tabs) {
    const host = t.domain || "unknown";
    if (!domainMap.has(host)) {
      domainMap.set(host, { count: 0, samples: [] });
    }
    const entry = domainMap.get(host);
    entry.count += 1;
    if (entry.samples.length < 4 && t.title) {
      entry.samples.push(t.title.slice(0, 80));
    }
  }

  const sortedDomains = [...domainMap.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 120);

  const summaryLines = sortedDomains.map(
    ([host, info]) => `- ${host} (${info.count}个): ${info.samples.join(" | ")}`
  );

  const prompt = `你是一位信息架构专家。下面是一位用户 Chrome 浏览器中当前打开的 ${tabs.length} 个标签页的域名与代表性标题汇总。
请你为用户设计一套最清晰、互斥、易管理的书签分类目录（8 到 15 个分类），用于后续交给 Google Gemini Decisions API (gemini-decision-1) 做单选归类。

要求：
1. 返回严格的 JSON 数组，不要包含 Markdown 代码块或任何额外解释文字。
2. 每个对象必须包含字段：
   - "key": 简短英文下划线标识符（仅含小写字母、数字、下划线，如 "ai_tools"）
   - "label": 简洁中文目录名（4~10个字）
   - "description": 清晰具体的分类判断标准（中文，25~80字，列举典型网站/主题，方便决策模型精准区分，且不同分类尽量避免重叠）
3. 最后一个分类必须是 key 为 "other" 的兜底类。

用户标签页汇总：
${summaryLines.join("\n")}`;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json"
      }
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`自动生成目录失败 (HTTP ${response.status}): ${errText.slice(0, 300)}`);
  }

  const data = await response.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new Error("Gemini 未返回有效的目录 JSON");
  }

  let parsed;
  try {
    const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
    parsed = JSON.parse(cleaned);
  } catch (e) {
    throw new Error(`解析生成的分类 JSON 失败: ${e.message}`);
  }

  if (!Array.isArray(parsed) || parsed.length < 2) {
    throw new Error("返回的分类数量不足，请重试");
  }

  return normalizeCategories(parsed);
}
