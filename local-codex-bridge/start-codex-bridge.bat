@echo off
chcp 65001 >nul
echo 正在启动本地 Codex CLI 安全桥接服务 (http://127.0.0.1:18765)...
node "%~dp0codex-bridge.mjs"
pause
