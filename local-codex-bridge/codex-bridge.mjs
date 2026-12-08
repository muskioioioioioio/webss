#!/usr/bin/env node
/**
 * 本地 Codex CLI 安全桥接服务（零第三方依赖，仅监听 127.0.0.1）
 * 用途：让 Chrome 扩展能够通过官方非交互命令 `codex exec --sandbox read-only`
 *       复用你本机已登录的 OpenAI Codex CLI，无需额外购买 API Key。
 *
 * 启动方式：
 *   node codex-bridge.mjs
 * 可选环境变量：
 *   CODEX_BRIDGE_PORT=18765   监听端口（默认 18765）
 *   CODEX_BIN=codex           指定 codex 可执行文件路径
 */

import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const HOST = "127.0.0.1";
const PORT = Number(process.env.CODEX_BRIDGE_PORT || 18765);
const CODEX_BIN = process.env.CODEX_BIN || "codex";
const IS_WIN = process.platform === "win32";
const REQUEST_TIMEOUT_MS = 180_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2MB

function isAllowedOrigin(origin) {
  if (!origin) return true; // 本地 curl / 健康检查
  return origin.startsWith("chrome-extension://");
}

function sendJson(res, statusCode, payload, origin = "") {
  const headers = {
    "Cache-Control": "no-store",
    Vary: "Origin"
  };
  if (origin && isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Headers"] = "Content-Type";
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
  }
  if (statusCode === 204) {
    res.writeHead(204, headers);
    res.end();
    return;
  }
  headers["Content-Type"] = "application/json; charset=utf-8";
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("请求体超过 2MB 限制"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(new Error(`无效的 JSON 请求体: ${e.message}`, { cause: e }));
      }
    });
    req.on("error", reject);
  });
}

function checkCodexVersion() {
  return new Promise((resolve) => {
    const child = spawn(CODEX_BIN, ["--version"], {
      shell: IS_WIN,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (err += d.toString("utf8")));
    child.on("error", (e) => {
      resolve({ ok: false, error: `未找到 codex 命令 (${e.message})，请先安装并登录 OpenAI Codex CLI` });
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ ok: true, version: (out || err).trim() });
      } else {
        resolve({ ok: false, error: `codex --version 返回退出码 ${code}: ${(err || out).trim()}` });
      }
    });
  });
}

function runCodexExec(prompt, model = "") {
  return new Promise((resolve, reject) => {
    const outFile = path.join(
      os.tmpdir(),
      `webss-codex-${crypto.randomBytes(8).toString("hex")}.txt`
    );

    const args = [
      "exec",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--color",
      "never",
      "-o",
      outFile
    ];
    if (model && /^[A-Za-z0-9._:/-]+$/.test(model)) {
      args.push("-m", model);
    }
    args.push("-"); // 从 stdin 读取 prompt，避免命令行长度限制与转义问题

    const child = spawn(CODEX_BIN, args, {
      shell: IS_WIN,
      cwd: os.tmpdir(),
      stdio: ["pipe", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killEscalationTimer = null;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killEscalationTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, 3000);
    }, REQUEST_TIMEOUT_MS);

    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));

    child.on("error", (e) => {
      clearTimeout(timer);
      clearTimeout(killEscalationTimer);
      try { fs.unlinkSync(outFile); } catch {}
      reject(new Error(`启动 codex 失败: ${e.message}`, { cause: e }));
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killEscalationTimer);
      let fileText = "";
      try {
        if (fs.existsSync(outFile)) {
          fileText = fs.readFileSync(outFile, "utf8").trim();
          fs.unlinkSync(outFile);
        }
      } catch {}

      if (timedOut) {
        reject(new Error(`codex exec 超时（超过 ${REQUEST_TIMEOUT_MS / 1000} 秒）`));
        return;
      }

      const finalText = fileText || stdout.trim();
      if (code !== 0 && !finalText) {
        reject(new Error(`codex exec 执行失败 (exit ${code}): ${(stderr || stdout).slice(0, 400)}`));
        return;
      }

      if (!finalText) {
        reject(new Error(`codex exec 未返回任何内容。stderr: ${stderr.slice(0, 300)}`));
        return;
      }

      resolve(finalText);
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
}

// 简单串行队列，避免本机同时启动多个 codex 进程引发资源争抢
let queueTail = Promise.resolve();
function enqueue(taskFn) {
  const run = queueTail.then(taskFn, taskFn);
  queueTail = run.catch(() => {});
  return run;
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || "";
  if (!isAllowedOrigin(origin)) {
    sendJson(res, 403, { ok: false, error: "Forbidden origin: only Chrome extensions may access this bridge." });
    return;
  }

  const pathname = new URL(req.url || "/", `http://${HOST}:${PORT}`).pathname;

  if (req.method === "OPTIONS") {
    sendJson(res, 204, null, origin);
    return;
  }

  if (req.method === "GET" && pathname === "/health") {
    const ver = await checkCodexVersion();
    if (!ver.ok) {
      sendJson(res, 503, { ok: false, error: ver.error }, origin);
      return;
    }
    sendJson(
      res,
      200,
      {
        ok: true,
        bridge: "local-codex-bridge",
        sandbox: "read-only",
        codexVersion: ver.version
      },
      origin
    );
    return;
  }

  if (req.method === "POST" && pathname === "/v1/prompt") {
    try {
      const body = await readJsonBody(req);
      const prompt = String(body.prompt || "").trim();
      const model = String(body.model || "").trim();
      if (!prompt) {
        sendJson(res, 400, { ok: false, error: "prompt 不能为空" }, origin);
        return;
      }
      const text = await enqueue(() => runCodexExec(prompt, model));
      sendJson(res, 200, { ok: true, text }, origin);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message }, origin);
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found" }, origin);
});

server.listen(PORT, HOST, async () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : PORT;
  const ver = await checkCodexVersion();
  console.log("=========================================================");
  console.log(`本地 Codex CLI 安全桥接服务已启动: http://${HOST}:${actualPort}`);
  console.log(`安全限制: 仅监听本机 127.0.0.1 | 仅允许 chrome-extension:// | read-only 沙箱`);
  console.log(ver.ok ? `✓ 已检测到 Codex CLI: ${ver.version}` : `⚠ ${ver.error}`);
  console.log("按 Ctrl+C 可随时停止服务。");
  console.log("=========================================================");
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
