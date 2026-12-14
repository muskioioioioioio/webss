// 全局 API 速率限制器（60 秒滑动窗口 TPM + RPM + 并发控制）、429 指数退避与紧凑输入清洗工具

export const GEMINI_DECISION_LIMITS = {
  windowMs: 60_000,
  maxTpm: 40_000, // 低于免费层 50,000 TPM 硬限，预留 20% 安全缓冲
  maxRpm: 120,    // 低于免费层 200 RPM 硬限
  maxConcurrent: 2
};

export const BACKOFF_429_BASE_MS = [5_000, 10_000, 20_000, 35_000];

const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/g;

function normalizeSpaces(str) {
  return String(str || "").replace(/\s+/g, " ").trim();
}

function isSearchEngineHost(host) {
  return (
    /(^|\.)google\.[a-z.]+$/i.test(host) ||
    /(^|\.)bing\.com$/i.test(host) ||
    /(^|\.)duckduckgo\.com$/i.test(host) ||
    /(^|\.)baidu\.com$/i.test(host) ||
    /(^|\.)sogou\.com$/i.test(host) ||
    host === "search.yahoo.com"
  );
}

/**
 * 清洗并压缩用于模型分类的 URL：
 * - 去掉协议头、www. 与 #锚点
 * - 默认剥离全部 ?查询参数（utm_ 等跟踪参数与超长签名串）
 * - 仅对少数依赖查询参数识别内容的域名保留短核心参数（YouTube v / HN id / 搜索引擎 q,wd）
 */
export function cleanUrlForClassification(rawUrl, { maxLen = 96 } = {}) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return "";

  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const pathname = (u.pathname || "/").replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "";

    let keptQuery = "";
    if ((host === "youtube.com" || host === "m.youtube.com") && pathname === "/watch") {
      const v = u.searchParams.get("v");
      if (v) keptQuery = `?${new URLSearchParams([["v", v.slice(0, 16)]]).toString()}`;
    } else if (host === "news.ycombinator.com" && pathname === "/item") {
      const id = u.searchParams.get("id");
      if (id) keptQuery = `?${new URLSearchParams([["id", id.slice(0, 16)]]).toString()}`;
    } else if (isSearchEngineHost(host) && (pathname === "/search" || pathname === "/s" || pathname === "")) {
      const q = u.searchParams.get("q") || u.searchParams.get("wd");
      if (q) keptQuery = `?${new URLSearchParams([["q", normalizeSpaces(q).slice(0, 28)]]).toString()}`;
    }

    if (!keptQuery) {
      const relevant = new URLSearchParams();
      for (const [key,value] of u.searchParams) {
        if (/^(id|doc_?id|article_?id|product_?id|item_?id|post_?id|page|p|q|query|keyword|category|topic|project|video_?id|v|file_?id|slug|wd|tab|order|since|sort|lang|time|t)$/i.test(key)
            && value.length <= 64 && !/https?:|@|[a-z0-9_-]{40}/i.test(value)) relevant.append(key,value);
      }
      if (relevant.size) keptQuery = "?" + relevant;
    }
    if (u.protocol === "file:") return "local/" + pathname.split("/").at(-1).slice(-64);
    const route = /^#!?\//.test(u.hash) && !/token|secret|password|[0-9a-z_-]{40}/i.test(u.hash) ? u.hash.split(/[?&]/)[0].slice(0,100) : "";
    const compact = host + pathname + keptQuery + route;
    return compact.length > maxLen ? compact.slice(0, Math.ceil(maxLen/2)) + "…" + compact.slice(1-Math.floor(maxLen/2)) : compact;
  } catch {
    return raw
      .replace(/^https?:\/\//i, "")
      .replace(/^www\./i, "")
      .split(/[?#]/)[0]
      .slice(0, maxLen);
  }
}

/**
 * 构造极简紧凑的单条标签页输入（仅保留 id / 截断 title / 清洗 url，可选 group）
 */
export function prepareCompactTabItem(tab, id) {
  const full = normalizeSpaces(tab?.title === tab?.url ? tab?.domain : tab?.title || "");
  const title = full.length > 128 ? full.slice(0,88) + "…" + full.slice(-39) : full;
  const url = cleanUrlForClassification(tab?.cleanUrl || tab?.url || "", { maxLen: 168 });
  const item = {
    id: String(id),
    title: title || url.slice(0, 128),
    url
  };
  const group = normalizeSpaces(tab?.existingGroupTitle || "");
  if (group) {
    item.group = group.slice(-72);
  }
  const tags = Array.isArray(tab?.manualTags) ? tab.manualTags.slice(0, 8).join(" ") : "";
  const context = normalizeSpaces(tags + " " + (tab?.description || "")).replace(/https?:\/\/\S+|\S+@\S+|(?:token|password|secret|key)\s*[:=]\s*\S+/gi, "[已隐藏]").slice(0,120);
  if (context && globalThis.document?.getElementById("includeNotes")?.checked) item.context = context;
  return item;
}

/**
 * 估算文本 Token 数（兼容中英文混合文本）
 */
export function estimateTextTokens(text) {
  const s = String(text || "");
  if (!s) return 0;
  const cjkMatches = s.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, s.length - cjkCount);
  return Math.ceil(cjkCount * 1.0 + otherCount / 3.2);
}

/**
 * 估算 Decisions API 请求体输入 Token 数（含 10% 安全余量）
 */
export function estimateDecisionRequestTokens(body) {
  if (!body || typeof body !== "object") return 32;
  let tokens = 0;

  const inputStr = typeof body.input === "string" ? body.input : JSON.stringify(body.input || "");
  tokens += estimateTextTokens(inputStr);

  const questions = body.questions && typeof body.questions === "object" ? Object.values(body.questions) : [];
  for (const q of questions) {
    if (!q || typeof q !== "object") continue;
    tokens += 22;
    tokens += estimateTextTokens(typeof q.instructions === "string" ? q.instructions : JSON.stringify(q.instructions || ""));
    if (Array.isArray(q.criteria)) {
      for (const item of q.criteria) {
        tokens += estimateTextTokens(String(item || "")) + 4;
      }
    } else if (q.criteria && typeof q.criteria === "object") {
      for (const [k, v] of Object.entries(q.criteria)) {
        tokens += estimateTextTokens(k) + estimateTextTokens(String(v || "")) + 4;
      }
    }
  }

  return Math.max(32, Math.ceil(tokens * 1.1));
}

/**
 * 估算生成式 Prompt 输入 Token 数（含 10% 安全余量）
 */
export function estimatePromptTokens(text) {
  return Math.max(16, Math.ceil(estimateTextTokens(text) * 1.1));
}

/**
 * 判断 HTTP 响应是否属于限流 / 配额保护错误（429 或 RESOURCE_EXHAUSTED）
 */
export function isRateLimitResponse(status, rawText = "") {
  if (status === 429) return true;
  return /RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED/i.test(String(rawText || ""));
}

/**
 * 解析 Retry-After 响应头（支持秒数或 HTTP-date），无有效头时返回 null
 */
export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (headerValue == null) return null;
  const raw = String(headerValue).trim();
  if (!raw) return null;

  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const sec = Number(raw);
    if (!Number.isFinite(sec) || sec < 0) return null;
    if (sec === 0) return 250;
    return Math.min(Math.round(sec * 1000) + 300, 90_000);
  }

  const parsedMs = Date.parse(raw);
  if (Number.isFinite(parsedMs)) {
    return Math.min(Math.max(250, parsedMs - nowMs + 300), 90_000);
  }

  return null;
}

/**
 * 计算 429 退避等待毫秒数：优先 Retry-After，否则按 5s -> 10s -> 20s -> 35s + 随机抖动
 */
export function compute429BackoffMs(
  retryIndex,
  retryAfterHeader,
  { randomFn = Math.random, nowMs = Date.now() } = {}
) {
  const fromHeader = parseRetryAfterMs(retryAfterHeader, nowMs);
  if (fromHeader !== null) {
    return { delayMs: fromHeader, source: "retry-after" };
  }
  const idx = Math.min(Math.max(0, Number(retryIndex) || 0), BACKOFF_429_BASE_MS.length - 1);
  const base = BACKOFF_429_BASE_MS[idx];
  const r = typeof randomFn === "function" ? randomFn() : Math.random();
  const jitter = Math.round(Math.max(0, Math.min(1, Number(r) || 0)) * 1500);
  return { delayMs: base + jitter, source: "backoff" };
}

export function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    if (ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 支持逐秒倒计时回调与 AbortSignal 取消的等待函数
 */
export async function sleepWithCountdown(ms, { signal, onTick = null, sleepFn = null } = {}) {
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const totalMs = Math.max(0, Math.round(Number(ms) || 0));
  if (totalMs === 0) return;

  if (typeof sleepFn === "function") {
    onTick?.(Math.max(1, Math.ceil(totalMs / 1000)), totalMs);
    await sleepFn(totalMs, signal);
    return;
  }

  const deadline = Date.now() + totalMs;
  while (true) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    onTick?.(Math.max(1, Math.ceil(remaining / 1000)), remaining);
    await sleepAbortable(Math.min(1000, remaining), signal);
  }
}

/**
 * 60 秒滑动窗口全局限流器（同时约束 TPM、RPM、最大并发数与 429 冷却惩罚）
 */
export class SlidingWindowRateLimiter {
  constructor({
    name = "rate-limiter",
    windowMs = GEMINI_DECISION_LIMITS.windowMs,
    maxTpm = GEMINI_DECISION_LIMITS.maxTpm,
    maxRpm = GEMINI_DECISION_LIMITS.maxRpm,
    maxConcurrent = GEMINI_DECISION_LIMITS.maxConcurrent,
    nowFn = () => Date.now(),
    sleepFn = null
  } = {}) {
    this.name = name;
    this.windowMs = windowMs;
    this.maxTpm = maxTpm;
    this.maxRpm = maxRpm;
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.nowFn = nowFn;
    this.sleepFn = sleepFn;

    this.entries = []; // { id, timestamp, tokens, inFlight }
    this.inFlight = 0;
    this.slotWaiters = [];
    this.cooldownUntil = 0;
    this.totalWaitMs = 0;
    this._seq = 0;
  }

  _prune(now) {
    this.entries = this.entries.filter((e) => e.inFlight || now - e.timestamp < this.windowMs);
  }

  getStats() {
    const now = this.nowFn();
    this._prune(now);
    let windowTpm = 0;
    for (const e of this.entries) {
      windowTpm += e.tokens;
    }
    return {
      name: this.name,
      windowTpm,
      maxTpm: this.maxTpm,
      windowRpm: this.entries.length,
      maxRpm: this.maxRpm,
      inFlight: this.inFlight,
      maxConcurrent: this.maxConcurrent,
      cooldownRemainingMs: Math.max(0, this.cooldownUntil - now),
      totalWaitMs: this.totalWaitMs
    };
  }

  penalize(cooldownMs) {
    const ms = Math.max(0, Number(cooldownMs) || 0);
    if (ms <= 0) return;
    const until = this.nowFn() + ms;
    if (until > this.cooldownUntil) {
      this.cooldownUntil = until;
    }
  }

  reset() {
    this.entries = [];
    this.cooldownUntil = 0;
    this.totalWaitMs = 0;
    this.inFlight = 0;
    const waiters = this.slotWaiters.splice(0);
    for (const w of waiters) {
      w.cleanup?.();
      w.reject(new DOMException("Aborted", "AbortError"));
    }
  }

  _acquireSlot(signal) {
    if (signal?.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    if (this.inFlight < this.maxConcurrent) {
      this.inFlight += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        cleanup: null
      };
      const onAbort = () => {
        const idx = this.slotWaiters.indexOf(waiter);
        if (idx >= 0) this.slotWaiters.splice(idx, 1);
        reject(new DOMException("Aborted", "AbortError"));
      };
      waiter.cleanup = () => signal?.removeEventListener("abort", onAbort);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.slotWaiters.push(waiter);
    });
  }

  _releaseSlot() {
    this.inFlight = Math.max(0, this.inFlight - 1);
    while (this.inFlight < this.maxConcurrent && this.slotWaiters.length > 0) {
      const next = this.slotWaiters.shift();
      next.cleanup?.();
      this.inFlight += 1;
      next.resolve();
      break;
    }
  }

  async acquire(estimatedTokens, { signal, onWait = null } = {}) {
    const est = Math.max(1, Math.round(Number(estimatedTokens) || 0));
    await this._acquireSlot(signal);

    let waitedMs = 0;
    try {
      while (true) {
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }

        const now = this.nowFn();
        this._prune(now);

        let windowTpm = 0;
        for (const e of this.entries) windowTpm += e.tokens;
        const windowRpm = this.entries.length;

        const cooldownWait = this.cooldownUntil > now ? this.cooldownUntil - now : 0;
        const rpmBlocked = windowRpm + 1 > this.maxRpm;
        const tpmBlocked = this.entries.length > 0 && windowTpm + est > this.maxTpm;

        if (cooldownWait === 0 && !rpmBlocked && !tpmBlocked) {
          break;
        }

        const completed = this.entries
          .filter((e) => !e.inFlight)
          .sort((a, b) => a.timestamp - b.timestamp);

        let rpmWait = 0;
        if (rpmBlocked) {
          if (completed.length > 0) {
            rpmWait = Math.max(150, completed[0].timestamp + this.windowMs - now + 150);
          } else {
            rpmWait = 250;
          }
        }

        let tpmWait = 0;
        if (tpmBlocked) {
          const needToFree = windowTpm + est - this.maxTpm;
          let freed = 0;
          let expireAt = null;
          for (const e of completed) {
            freed += e.tokens;
            if (freed >= needToFree) {
              expireAt = e.timestamp + this.windowMs;
              break;
            }
          }
          if (expireAt !== null) {
            tpmWait = Math.max(150, expireAt - now + 150);
          } else {
            tpmWait = 250;
          }
        }

        const waitMs = Math.max(150, cooldownWait, rpmWait, tpmWait);
        const reason =
          cooldownWait >= Math.max(rpmWait, tpmWait)
            ? "cooldown"
            : tpmWait >= rpmWait
              ? "tpm"
              : "rpm";

        waitedMs += waitMs;
        this.totalWaitMs += waitMs;

        await sleepWithCountdown(waitMs, {
          signal,
          sleepFn: this.sleepFn,
          onTick: (remainSec, remainingMs) => {
            onWait?.({
              waitMs,
              remainSec,
              remainingMs,
              reason,
              windowTpm,
              maxTpm: this.maxTpm,
              windowRpm,
              maxRpm: this.maxRpm,
              estimatedTokens: est
            });
          }
        });
      }
    } catch (err) {
      this._releaseSlot();
      throw err;
    }

    const entry = {
      id: ++this._seq,
      timestamp: this.nowFn(),
      tokens: est,
      inFlight: true
    };
    this.entries.push(entry);

    let settled = false;
    return {
      id: entry.id,
      estimatedTokens: est,
      waitedMs,
      commit: (actualTokens) => {
        if (settled) return;
        settled = true;
        entry.inFlight = false;
        entry.timestamp = this.nowFn();
        if (Number.isFinite(actualTokens) && actualTokens > 0) {
          entry.tokens = Math.round(actualTokens);
        }
        this._releaseSlot();
      },
      release: (consumedTokens = 0) => {
        if (settled) return;
        settled = true;
        entry.inFlight = false;
        if (Number.isFinite(consumedTokens) && consumedTokens > 0) {
          entry.tokens = Math.round(consumedTokens);
          entry.timestamp = this.nowFn();
        } else {
          this.entries = this.entries.filter((e) => e.id !== entry.id);
        }
        this._releaseSlot();
      }
    };
  }
}

export const geminiDecisionRateLimiter = new SlidingWindowRateLimiter({
  name: "gemini-decision-1",
  ...GEMINI_DECISION_LIMITS
});

export const geminiGenerativeRateLimiter = new SlidingWindowRateLimiter({
  name: "gemini-generative",
  ...GEMINI_DECISION_LIMITS
});
