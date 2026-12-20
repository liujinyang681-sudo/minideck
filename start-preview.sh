#!/usr/bin/env bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "[MiniDeck Preview] 未检测到 Node.js，请先安装 Node.js (18+): https://nodejs.org/"
  exit 1
fi

TARGET_DIR="${1:-$SCRIPT_DIR/examples/demo-miniapp}"
node "$SCRIPT_DIR/packages/cli/bin/wxa-runner.js" dev "$TARGET_DIR" --edition preview --port 5173 --open
