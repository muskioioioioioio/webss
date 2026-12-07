#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
echo "正在启动本地 Codex CLI 安全桥接服务 (http://127.0.0.1:18765)..."
exec node "$DIR/codex-bridge.mjs"
