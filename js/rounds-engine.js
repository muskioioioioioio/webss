/**
 * 逐轮分类的模型调用层：决策模型（Decision API，按次计费，逐条判断）；
 * 引擎严格跟随工作台设置：选决策模型就只用决策模型；选「当前服务商批量」才用聊天模型。不做静默回退。
 */
import { callGeminiDecisions } from "./decisions-api.js";
import { callGenerativeChat } from "./llm-providers.js";
import {
  buildChoiceChatMessages,
  buildChoiceDecisionRequest,
  interpretChoiceDecision,
  parseChoiceChatResponse,
  tabKeyOf
} from "./rounds.js";

export function resolveEngine(settings = {}) {
  // 严格跟随工作台「2 引擎」里的选择：gemini_decision=决策模型；其余=当前服务商聊天批量
  const configs = settings.providerConfigs || {};
  const geminiCfg = configs.gemini || {};
  const geminiKey = String(geminiCfg.apiKey || "").trim();
  const vertex = String(geminiCfg.baseUrl || "").includes("aiplatform.googleapis.com");
  const providerId = settings.providerId || "gemini";
  const pcfg = { providerId, ...(configs[providerId] || {}) };
  const wantsDecision = settings.classifyEngine !== "active_provider_batch";
  const chatHasKey =
    providerId === "local_codex" || providerId === "chrome_builtin" || providerId === "custom_openai" || Boolean(String(pcfg.apiKey || "").trim());
  let error = "";
  if (wantsDecision && !geminiKey) error = "当前引擎是决策模型，但还没填写 Google AI Studio API Key（工作台「2 引擎」）";
  else if (wantsDecision && vertex) error = "决策模型不支持 Vertex 接口地址，请在工作台「2 引擎」改用 AI Studio Key，或明确切换为「当前服务商批量」";
  else if (!wantsDecision && !chatHasKey) error = "当前引擎是「当前服务商批量」，但还没填写该服务商的 API Key";
  return {
    mode: wantsDecision ? "decision" : "chat",
    decisionOk: wantsDecision && !error,
    geminiKey,
    chatOk: !wantsDecision && !error,
    chatConfig: pcfg,
    // 文本生成（聚类提议 / 生成标准）只能用聊天模型，与分类引擎无关
    textOk: chatHasKey,
    error
  };
}

async function runPool(items, limit, worker, signal) {
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      if (signal?.aborted) return;
      const i = next++;
      await worker(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}

/**
 * 对 tabs 做单选判断。返回 [{key, choice, confidence}]（失败项 choice=null）
 */
export async function classifyChoices(
  tabs,
  options,
  instructions,
  engine,
  { signal, onProgress, concurrency = 4, chatBatch = 20, deps = {} } = {}
) {
  const callDecisions = deps.callDecisions || callGeminiDecisions;
  const callChat = deps.callChat || callGenerativeChat;
  const results = new Array(tabs.length).fill(null);
  let done = 0;
  const tick = () => onProgress?.(done, tabs.length);

  // 严格按用户选定的引擎走：决策模型就只用决策模型，绝不静默换成聊天模型
  if (engine.decisionOk) {
    let lastErr = null;
    // 真实接口受限流器约束，并发压到 2；测试注入的 mock 不受限
    const effectiveConc = deps.callDecisions ? concurrency : Math.max(1, Math.min(concurrency, 2));
    await runPool(
      tabs.map((t, i) => i),
      effectiveConc,
      async (i) => {
        try {
          const body = buildChoiceDecisionRequest(tabs[i], options, instructions);
          const resp = await callDecisions(body, engine.geminiKey, { signal });
          results[i] = { key: tabKeyOf(tabs[i]), ...interpretChoiceDecision(resp, options) };
        } catch (err) {
          if (err?.name === "AbortError") throw err;
          lastErr = err;
        }
        done += 1;
        tick();
      },
      signal
    );
    if (lastErr && results.every((r) => !r)) {
      throw new Error(`决策模型全部请求失败：${lastErr.message}（未自动切换其它模型；可在工作台「2 引擎」检查 Key 或改用聊天批量模式）`);
    }
  } else if (engine.chatOk) {
    const batches = [];
    for (let i = 0; i < tabs.length; i += chatBatch) batches.push(Array.from({ length: Math.min(chatBatch, tabs.length - i) }, (_, j) => i + j));
    let lastErr = null;
    await runPool(
      batches,
      2,
      async (idxs) => {
        try {
          const sub = idxs.map((i) => tabs[i]);
          const { text } = await callChat(buildChoiceChatMessages(sub, options, instructions), { ...engine.chatConfig, signal, expectJson: true });
          parseChoiceChatResponse(text, sub, options).forEach((p, j) => {
            if (p) results[idxs[j]] = { key: tabKeyOf(tabs[idxs[j]]), ...p };
          });
        } catch (err) {
          if (err?.name === "AbortError") throw err;
          lastErr = err;
        }
        done += idxs.length;
        tick();
      },
      signal
    );
    if (lastErr && results.every((r) => !r)) throw new Error(`聊天模型全部请求失败：${lastErr.message}`);
  }

  return tabs.map((t, i) => results[i] || { key: tabKeyOf(t), choice: null, confidence: 0 });
}

/** 用聊天模型做一次 JSON 对话（聚类提议 / 标准生成） */
export async function chatJson(messages, engine, { signal, deps = {} } = {}) {
  const callChat = deps.callChat || callGenerativeChat;
  if (!engine.textOk) {
    throw new Error("聚类提议与标准生成需要聊天模型：请先在工作台「2 引擎」配置当前服务商的 API Key");
  }
  const { text } = await callChat(messages, { ...engine.chatConfig, signal, expectJson: true });
  return text;
}
