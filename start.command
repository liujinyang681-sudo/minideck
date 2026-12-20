#!/usr/bin/env bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "[MiniDeck] 未检测到 Node.js，请先安装 Node.js (18+): https://nodejs.org/"
  exit 1
fi

TARGET_DIR="${1:-$SCRIPT_DIR/examples/demo-miniapp}"

echo ""
echo "============================================================"
echo "  MiniDeck Studio (代码编辑版 / macOS) 正在启动..."
echo "  目标项目: $TARGET_DIR"
echo "  提示: 如需纯预览只读版请运行 start-preview.command"
echo "  按 Ctrl + C 可随时停止服务"
echo "============================================================"
echo ""

node "$SCRIPT_DIR/packages/cli/bin/wxa-runner.js" dev "$TARGET_DIR" --edition studio --port 5173 --open
