/**
 * 逐轮分类的模型调用层：优先 Gemini Decision API（按次计费，逐条判断），
 * 失败或无 Gemini Key 时回退到当前服务商的聊天模型（批量 JSON）。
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
  const configs = settings.providerConfigs || {};
  const geminiCfg = configs.gemini || {};
  const geminiKey = String(geminiCfg.apiKey || "").trim();
  const vertex = String(geminiCfg.baseUrl || "").includes("aiplatform.googleapis.com");
  const providerId = settings.providerId || "gemini";
  const pcfg = { providerId, ...(configs[providerId] || {}) };
  const decisionOk = Boolean(geminiKey) && !vertex && settings.classifyEngine !== "active_provider_batch";
  const chatOk =
    providerId === "local_codex" || providerId === "chrome_builtin" || providerId === "custom_openai" || Boolean(String(pcfg.apiKey || "").trim());
  return { decisionOk, geminiKey, chatOk, chatConfig: pcfg };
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

  let useChat = !engine.decisionOk;
  if (!useChat) {
    let consecutiveFail = 0;
    let anySuccess = false;
    const effectiveConc = deps.callDecisions ? concurrency : Math.max(1, Math.min(concurrency, 2));
    await runPool(
      tabs.map((t, i) => i),
      effectiveConc,
      async (i) => {
        if (useChat) return;
        try {
          const body = buildChoiceDecisionRequest(tabs[i], options, instructions);
          const resp = await callDecisions(body, engine.geminiKey, { signal });
          const r = interpretChoiceDecision(resp, options);
          results[i] = { key: tabKeyOf(tabs[i]), ...r };
          anySuccess = true;
          consecutiveFail = 0;
        } catch (err) {
          if (err?.name === "AbortError") throw err;
          consecutiveFail += 1;
          if (!anySuccess && consecutiveFail >= 3 && engine.chatOk) useChat = true; // 密钥不支持 decision → 回退聊天
        }
        done += 1;
        tick();
      },
      signal
    );
    if (useChat) {
      // 回退时清空，交给聊天模型重判全部未成功项
      done = results.filter(Boolean).length;
    }
  }

  const pendingIdx = results.map((r, i) => (r ? -1 : i)).filter((i) => i >= 0);
  if (pendingIdx.length && engine.chatOk && (useChat || !engine.decisionOk)) {
    const batches = [];
    for (let i = 0; i < pendingIdx.length; i += chatBatch) batches.push(pendingIdx.slice(i, i + chatBatch));
    await runPool(
      batches,
      2,
      async (idxs) => {
        try {
          const sub = idxs.map((i) => tabs[i]);
          const { text } = await callChat(buildChoiceChatMessages(sub, options, instructions), {
            ...engine.chatConfig,
            signal,
            expectJson: true
          });
          const parsed = parseChoiceChatResponse(text, sub, options);
          parsed.forEach((p, j) => {
            if (p) results[idxs[j]] = { key: tabKeyOf(tabs[idxs[j]]), ...p };
          });
        } catch (err) {
          if (err?.name === "AbortError") throw err;
        }
        done += idxs.length;
        tick();
      },
      signal
    );
  }

  return tabs.map((t, i) => results[i] || { key: tabKeyOf(t), choice: null, confidence: 0 });
}

/** 用聊天模型做一次 JSON 对话（聚类提议 / 标准生成） */
export async function chatJson(messages, engine, { signal, deps = {} } = {}) {
  const callChat = deps.callChat || callGenerativeChat;
  if (!engine.chatOk) {
    throw new Error("聚类提议与标准生成需要聊天模型：请先在工作台「2 引擎」配置当前服务商的 API Key");
  }
  const { text } = await callChat(messages, { ...engine.chatConfig, signal, expectJson: true });
  return text;
}
