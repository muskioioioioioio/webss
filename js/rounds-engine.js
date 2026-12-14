/**
 * 逐轮分类的模型调用层：
 * - 决策模型（gemini-decision-1）：18 页打包请求，复用全局 40K TPM 滑动限流与 429 恢复
 * - 聊天批量模式：按服务商特性并发与分批，严格跟随工作台「2 引擎」选择，绝不静默切换模型
 */

import {
  DECISION_BATCH_SIZE,
  DecisionApiError,
  resolveDecisionProfile,
  callGeminiDecisions
} from "./decisions-api.js";
import {
  PROVIDER_PRESETS,
  callGenerativeChat
} from "./llm-providers.js";
import {
  buildChoiceBatchDecisionRequest,
  buildChoiceChatMessages,
  interpretChoiceBatchDecision,
  parseChoiceChatResponse,
  tabKeyOf
} from "./rounds.js";

function isValidHttpUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function isAuthError(err) {
  return Boolean(err?.isAuthError || err?.status === 401 || err?.status === 403);
}

function isRateLimitError(err) {
  return Boolean(err?.isRateLimit || err?.status === 429);
}

export function resolveEngine(settings = {}) {
  const configs = settings.providerConfigs || {};
  const decision = resolveDecisionProfile(settings);
  const geminiKey = decision.apiKey;
  const providerId = PROVIDER_PRESETS[settings.providerId] ? settings.providerId : "gemini";
  const preset = PROVIDER_PRESETS[providerId] || PROVIDER_PRESETS.gemini;
  const pcfg = {
    providerId,
    baseUrl: preset.baseUrl,
    model: preset.defaultGenModel,
    ...(configs[providerId] || {})
  };
  const wantsDecision = settings.classifyEngine !== "active_provider_batch";

  let chatHasKey = false;
  let customUrlInvalid = false;
  if (providerId === "local_codex" || providerId === "chrome_builtin") {
    chatHasKey = true;
  } else if (providerId === "custom_openai") {
    chatHasKey = isValidHttpUrl(pcfg.baseUrl);
    customUrlInvalid = !chatHasKey;
  } else {
    chatHasKey = Boolean(String(pcfg.apiKey || "").trim());
  }

  let error = "";
  if (wantsDecision && decision.error) {
    error = decision.error;
  } else if (wantsDecision && !geminiKey) {
    error = "当前分类引擎是决策模型，但还没填写「决策模型专用 API Key」（请在「2 引擎」填写，与对话 Key 独立隔离）";
  } else if (!wantsDecision && customUrlInvalid) {
    error = "当前引擎是自定义接口，请先在工作台「2 引擎」填写合法的 http/https 接口地址";
  } else if (!wantsDecision && !chatHasKey) {
    error = `当前引擎是「${preset.name}」批量模式，但还没填写对话模型专用 API Key`;
  }

  let textError = "";
  if (customUrlInvalid) {
    textError = "聚类提议与标准生成需要可用的聊天模型：请先在工作台「2 引擎」填写合法的自定义接口地址";
  } else if (!chatHasKey) {
    textError = `聚类提议与标准生成需要聊天模型（${preset.name}）：请先在工作台「2 引擎」配置对话模型专用 API Key（与决策 Key 独立隔离）`;
  }

  const chatBatchSize = preset.batchSize || 18;
  const chatConcurrency = providerId === "local_codex" || providerId === "chrome_builtin" ? 1 : 2;

  return {
    mode: wantsDecision ? "decision" : "chat",
    providerId,
    decisionOk: wantsDecision && !error,
    geminiKey,
    decisionEndpoint: decision.endpoint,
    decisionModel: decision.model,
    chatOk: !wantsDecision && !error,
    chatConfig: pcfg,
    textOk: chatHasKey,
    chatBatchSize,
    chatConcurrency,
    decisionBatchSize: DECISION_BATCH_SIZE,
    decisionConcurrency: 2,
    error,
    textError
  };
}

async function runPool(items, limit, worker, signal) {
  let next = 0;
  const count = Math.max(1, Math.min(limit, items.length || 1));
  const run = async () => {
    while (next < items.length) {
      if (signal?.aborted) return;
      const i = next++;
      await worker(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: count }, run));
}

/**
 * 对 tabs 做批量单选判断。
 * 返回 { items: [{key, choice, confidence}], failedCount, fatalError, totalPromptTokens, aborted }
 */
export async function classifyChoices(
  tabs,
  options,
  instructions,
  engine,
  {
    signal,
    onProgress,
    onBatchDone,
    onRateLimitStatus,
    decisionBatchSize,
    chatBatchSize,
    concurrency,
    deps = {}
  } = {}
) {
  if (!engine || (!engine.decisionOk && !engine.chatOk)) {
    throw new Error(engine?.error || "尚未配置可用分类引擎");
  }
  if (!Array.isArray(tabs) || tabs.length === 0) {
    return { items: [], failedCount: 0, fatalError: "", totalPromptTokens: 0, aborted: false };
  }

  const callDecisions = deps.callDecisions || callGeminiDecisions;
  const callChat = deps.callChat || callGenerativeChat;
  const results = new Array(tabs.length).fill(null);
  let done = 0;
  let totalPromptTokens = 0;
  let fatalError = "";
  let lastErr = null;
  const tick = () => onProgress?.(Math.min(done, tabs.length), tabs.length);

  const loopCtrl = new AbortController();
  const onCallerAbort = () => loopCtrl.abort();
  if (signal?.aborted) loopCtrl.abort();
  else signal?.addEventListener("abort", onCallerAbort, { once: true });

  const runDecisionBatch = async (subTabs, batchLabel, depth = 0) => {
    const batchResults = new Array(subTabs.length).fill(null);
    let promptTokens = 0;
    const { body, idMap } = buildChoiceBatchDecisionRequest(subTabs, options, instructions);

    try {
      const resp = await callDecisions(body, engine.geminiKey, {
        endpoint: engine.decisionEndpoint, model: engine.decisionModel,
        signal: loopCtrl.signal,
        onRateLimitStatus,
        batchSize: subTabs.length,
        batchLabel
      });
      const parsed = interpretChoiceBatchDecision(resp, subTabs, options, idMap);
      promptTokens += parsed.actualPromptTokens || 0;
      for (const [idx, res] of parsed.resultsByIndex.entries()) {
        batchResults[idx] = { key: tabKeyOf(subTabs[idx]), ...res };
      }

      if (parsed.missingIndices.length > 0 && depth < 2 && !loopCtrl.signal.aborted) {
        const subSize = Math.min(parsed.missingIndices.length, Math.max(1, Math.floor(subTabs.length / 2)));
        for (let s = 0; s < parsed.missingIndices.length; s += subSize) {
          if (loopCtrl.signal.aborted) break;
          const chunkIdxs = parsed.missingIndices.slice(s, s + subSize);
          const subRes = await runDecisionBatch(
            chunkIdxs.map((idx) => subTabs[idx]),
            `${batchLabel}-m${depth + 1}`,
            depth + 1
          );
          promptTokens += subRes.promptTokens;
          for (let j = 0; j < chunkIdxs.length; j++) {
            if (subRes.batchResults[j]) batchResults[chunkIdxs[j]] = subRes.batchResults[j];
          }
        }
      }
      return { batchResults, promptTokens };
    } catch (err) {
      if (err?.name === "AbortError" || loopCtrl.signal.aborted) throw err;
      if ((err instanceof DecisionApiError && err.isSafety) || err?.isSafety) {
        if (subTabs.length === 1) {
          return {
            batchResults: [{ key: tabKeyOf(subTabs[0]), choice: null, confidence: 0, safetyBlocked: true }],
            promptTokens: 0
          };
        }
        const mid = Math.ceil(subTabs.length / 2);
        const left = await runDecisionBatch(subTabs.slice(0, mid), `${batchLabel}-sL`, depth);
        const right = await runDecisionBatch(subTabs.slice(mid), `${batchLabel}-sR`, depth);
        return {
          batchResults: [...left.batchResults, ...right.batchResults],
          promptTokens: left.promptTokens + right.promptTokens
        };
      }
      throw err;
    }
  };

  const runChatBatch = async (subTabs, depth = 0) => {
    const { text, inputTokens } = await callChat(
      buildChoiceChatMessages(subTabs, options, instructions),
      { ...engine.chatConfig, signal: loopCtrl.signal, expectJson: true }
    );
    const parsed = parseChoiceChatResponse(text, subTabs, options);
    if (parsed.every((p) => !p)) {
      if (subTabs.length > 1 && depth < 1 && !loopCtrl.signal.aborted) {
        const mid = Math.ceil(subTabs.length / 2);
        const left = await runChatBatch(subTabs.slice(0, mid), depth + 1);
        const right = await runChatBatch(subTabs.slice(mid), depth + 1);
        return {
          batchResults: [...left.batchResults, ...right.batchResults],
          promptTokens: left.promptTokens + right.promptTokens
        };
      }
      throw new Error("模型返回结果无法解析为有效 JSON");
    }
    const batchResults = parsed.map((p, idx) => p ? { key: tabKeyOf(subTabs[idx]), ...p } : null);
    let promptTokens = Number(inputTokens) || 0;
    const missing = parsed.flatMap((p,i)=> p ? [] : [i]);
    if (missing.length && depth < 2 && !loopCtrl.signal.aborted) {
      try {
        const retry = await runChatBatch(missing.map(i => subTabs[i]), depth+1);
        promptTokens += retry.promptTokens;
        missing.forEach((i,j) => { batchResults[i] = retry.batchResults[j]; });
      } catch (err) {
        if (loopCtrl.signal.aborted || isAuthError(err) || isRateLimitError(err)) throw err;
      }
    }
    return {batchResults,promptTokens};
  };

  try {
    if (engine.decisionOk) {
      const bSize = Math.max(1, decisionBatchSize || engine.decisionBatchSize || DECISION_BATCH_SIZE);
      const batches = [];
      for (let i = 0; i < tabs.length; i += bSize) {
        batches.push(Array.from({ length: Math.min(bSize, tabs.length - i) }, (_, j) => i + j));
      }
      const maxConc = engine.decisionConcurrency || 2;
      const effectiveConc = deps.callDecisions
        ? Math.max(1, concurrency || maxConc)
        : Math.max(1, Math.min(concurrency || maxConc, maxConc));
      let consecutiveErrors = 0;

      await runPool(
        batches,
        effectiveConc,
        async (idxs, batchIdx) => {
          if (loopCtrl.signal.aborted) return;
          const sub = idxs.map((i) => tabs[i]);
          try {
            const { batchResults, promptTokens } = await runDecisionBatch(sub, `${batchIdx + 1}/${batches.length}`);
            const validItems = [];
            for (let j = 0; j < idxs.length; j++) {
              if (batchResults[j]) {
                results[idxs[j]] = batchResults[j];
                if (batchResults[j].choice) validItems.push(batchResults[j]);
              }
            }
            totalPromptTokens += promptTokens;
            consecutiveErrors = 0;
            done += sub.length;
            tick();
            await onBatchDone?.(validItems, { done: Math.min(done, tabs.length), total: tabs.length, promptTokens });
          } catch (err) {
            if (signal?.aborted || (err?.name === "AbortError" && signal?.aborted)) return;
            if (loopCtrl.signal.aborted) return;
            lastErr = err;
            if (isAuthError(err)) {
              fatalError = err.message || "API 认证失败";
              loopCtrl.abort();
              return;
            }
            if (isRateLimitError(err)) {
              fatalError = "触发 API 速率保护上限，已保留已完成进度，请稍后继续";
              loopCtrl.abort();
              return;
            }
            consecutiveErrors += 1;
            done += sub.length;
            tick();
            if (consecutiveErrors >= 3) {
              fatalError = err.message || "连续请求失败";
              loopCtrl.abort();
            }
          }
        },
        loopCtrl.signal
      );
    } else if (engine.chatOk) {
      const bSize = Math.max(1, chatBatchSize || engine.chatBatchSize || 18);
      const batches = [];
      for (let i = 0; i < tabs.length; i += bSize) {
        batches.push(Array.from({ length: Math.min(bSize, tabs.length - i) }, (_, j) => i + j));
      }
      const maxConc = engine.chatConcurrency || 2;
      const effectiveConc = deps.callChat
        ? Math.max(1, concurrency || maxConc)
        : Math.max(1, Math.min(concurrency || maxConc, maxConc));
      let consecutiveErrors = 0;

      await runPool(
        batches,
        effectiveConc,
        async (idxs) => {
          if (loopCtrl.signal.aborted) return;
          const sub = idxs.map((i) => tabs[i]);
          try {
            const { batchResults, promptTokens } = await runChatBatch(sub);
            const validItems = [];
            for (let j = 0; j < idxs.length; j++) {
              if (batchResults[j]) {
                results[idxs[j]] = batchResults[j];
                if (batchResults[j].choice) validItems.push(batchResults[j]);
              }
            }
            totalPromptTokens += promptTokens;
            consecutiveErrors = 0;
            done += sub.length;
            tick();
            await onBatchDone?.(validItems, { done: Math.min(done, tabs.length), total: tabs.length, promptTokens });
          } catch (err) {
            if (signal?.aborted || (err?.name === "AbortError" && signal?.aborted)) return;
            if (loopCtrl.signal.aborted) return;
            lastErr = err;
            if (isAuthError(err)) {
              fatalError = err.message || "API 认证失败";
              loopCtrl.abort();
              return;
            }
            if (isRateLimitError(err)) {
              fatalError = "触发 API 速率保护上限，已保留已完成进度，请稍后继续";
              loopCtrl.abort();
              return;
            }
            consecutiveErrors += 1;
            done += sub.length;
            tick();
            if (consecutiveErrors >= 3) {
              fatalError = err.message || "连续请求失败";
              loopCtrl.abort();
            }
          }
        },
        loopCtrl.signal
      );
    }
  } finally {
    signal?.removeEventListener("abort", onCallerAbort);
    onRateLimitStatus?.(null);
  }

  const items = tabs.map((t, i) => results[i] || { key: tabKeyOf(t), choice: null, confidence: 0 });
  const failedCount = items.filter((x) => !x.choice).length;
  const allFailed = items.every((x) => !x.choice);

  if (!signal?.aborted && allFailed && (fatalError || lastErr)) {
    const reason = fatalError || lastErr?.message || "请求失败";
    if (engine.decisionOk) {
      throw new Error(`决策模型请求失败：${reason}（未自动切换其他模型；可在工作台「2 引擎」检查 Key 或手动切换引擎）`);
    }
    throw new Error(`聊天模型请求失败：${reason}`);
  }

  if (!fatalError && lastErr && failedCount > 0 && !signal?.aborted) {
    fatalError = lastErr.message || `有 ${failedCount} 个网页未返回有效结果`;
  }

  return {
    items,
    failedCount,
    fatalError,
    totalPromptTokens,
    aborted: Boolean(signal?.aborted)
  };
}

/** 用聊天模型做一次 JSON 对话（聚类提议 / 标准生成） */
export async function chatJson(messages, engine, { signal, deps = {} } = {}) {
  const callChat = deps.callChat || callGenerativeChat;
  if (!engine?.textOk) {
    throw new Error(engine?.textError || "聚类提议与标准生成需要聊天模型：请先在工作台「2 引擎」配置当前服务商的 API Key");
  }
  const { text } = await callChat(messages, { ...engine.chatConfig, signal, expectJson: true });
  return text;
}
