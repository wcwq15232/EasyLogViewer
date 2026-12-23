#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APPS_DIR="$HOME/.local/share/applications"
mkdir -p "$APPS_DIR"
DESKTOP_FILE="$APPS_DIR/easy-log-viewer.desktop"
cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=EasyLogViewer
GenericName=PX4 ULog 日志分析工具
Comment=本地 PX4 ULog 日志管理、3D 轨迹回放与 PID / 频谱分析工具
Exec=$SCRIPT_DIR/run.sh
Icon=$SCRIPT_DIR/assets/icon.png
Terminal=false
Categories=Development;Science;Engineering;
StartupWMClass=easy-log-viewer
EOF
chmod +x "$DESKTOP_FILE" "$SCRIPT_DIR/run.sh"
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
fi
echo "Installed desktop entry: $DESKTOP_FILE"
