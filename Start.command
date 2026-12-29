#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
# Keep the terminal's selected Node (nvm, fnm, Volta, etc.) ahead of fallbacks.
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"
bridge_check_only=false
if [ "${1:-}" = "--check-node" ]; then
  bridge_check_only=true
elif [ "$#" -ne 0 ]; then
  echo "用法：bash Start.command [--check-node]"
  exit 2
fi

on_exit() {
  result=$?
  if [ "$result" -ne 0 ] && [ -t 0 ] && [ "$bridge_check_only" = false ]; then
    echo "启动未完成，请查看上方提示。按回车关闭。"
    read -r || true
  fi
}
trap on_exit EXIT

bridge_context_shown=false
show_node_context() {
  bridge_context_shown=true
  echo "系统：$(uname -s)；当前进程架构：$(uname -m)"
  if command -v sw_vers >/dev/null 2>&1; then sw_vers; fi
  echo "PATH 中的 Node 可执行文件（按查找顺序）："
  type -ap node || true
  if [ -n "${bridge_node:-}" ] && command -v file >/dev/null 2>&1; then
    file -L "$bridge_node" || true
  fi
  if [ -n "${NODE_OPTIONS:-}" ]; then
    echo "NODE_OPTIONS 已设置（不输出其内容）。"
  fi
}

node_failed() {
  bridge_node_status=$1
  echo "Node 自检失败，退出码：$bridge_node_status。调用路径：$bridge_node"
  if [ "$bridge_context_shown" = false ]; then show_node_context; fi
  echo "尚未安装依赖或启动企业微信/Codex。请保留上方完整报错。"
  exit "$bridge_node_status"
}

bridge_node=$(type -P node || true)
if [ -z "$bridge_node" ]; then
  echo "需要 Node.js 20 或更新版本。请先安装 Node.js，然后重新运行。"
  echo "若你通过 nvm 安装，请在已启用 Node 的终端进入此目录，运行 bash Start.command。"
  exit 1
fi
echo "本次使用 Node：$bridge_node"
if [ "$bridge_check_only" = true ]; then show_node_context; fi
if "$bridge_node" --version; then :; else node_failed "$?"; fi
if "$bridge_node" -e 'if (Number(process.versions.node.split(".")[0]) < 20) { console.error("需要 Node.js 20 或更新版本。"); process.exit(2); } console.log("Node JavaScript 检查通过：" + process.version + " / " + process.arch);'; then
  :
else
  node_failed "$?"
fi
if [ "$bridge_check_only" = true ]; then
  echo "Node 运行检查通过；本次仅诊断，没有安装依赖或连接企业微信。"
  exit 0
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "找不到 npm。请在同一个终端启用包含 npm 的 Node.js 安装后重试。"
  exit 1
fi

if ! "$bridge_node" --input-type=module -e 'await import("@wecom/aibot-node-sdk")' >/dev/null 2>&1; then
  echo "首次启动：安装锁定版本的依赖。"
  npm ci --ignore-scripts --no-audit --no-fund
fi

if ! "$bridge_node" --input-type=module -e 'import {access} from "node:fs/promises"; import {defaultConfigPath} from "./src/config.mjs"; await access(defaultConfigPath());' >/dev/null 2>&1; then
  "$bridge_node" src/cli.mjs setup
fi
"$bridge_node" src/cli.mjs doctor
"$bridge_node" src/cli.mjs start
