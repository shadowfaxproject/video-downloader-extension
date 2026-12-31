#!/usr/bin/env bash
set -euo pipefail

HOST_NAME="com.mainvideodownloader.native"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOST_PATH="$SCRIPT_DIR/host.py"
FIREFOX_EXT_ID="main-video-downloader@local.dev"
CHROME_EXT_ID="${1:-}"

chmod +x "$HOST_PATH"

# 1. Install for Firefox on macOS
FIREFOX_DIR="$HOME/Library/Application Support/Mozilla/NativeMessagingHosts"
mkdir -p "$FIREFOX_DIR"
cat > "$FIREFOX_DIR/$HOST_NAME.json" <<EOF
{
  "name": "$HOST_NAME",
  "description": "Main Video Downloader native host (yt-dlp + ffmpeg)",
  "path": "$HOST_PATH",
  "type": "stdio",
  "allowed_extensions": [
    "$FIREFOX_EXT_ID"
  ]
}
EOF
echo "Installed Firefox native host: $FIREFOX_DIR/$HOST_NAME.json"

# 2. Optionally install for Chrome on macOS if extension ID is provided
if [[ -n "$CHROME_EXT_ID" ]]; then
  CHROME_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
  mkdir -p "$CHROME_DIR"
  cat > "$CHROME_DIR/$HOST_NAME.json" <<EOF
{
  "name": "$HOST_NAME",
  "description": "Main Video Downloader native host (yt-dlp + ffmpeg)",
  "path": "$HOST_PATH",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$CHROME_EXT_ID/"
  ]
}
EOF
  echo "Installed Chrome native host:  $CHROME_DIR/$HOST_NAME.json"
else
  echo "Tip: To also enable Chrome, re-run with your Chrome extension ID:"
  echo "  ./native-host/install.sh <chrome-extension-id>"
fi
