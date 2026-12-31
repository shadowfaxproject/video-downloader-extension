#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="$ROOT_DIR/dist/firefox"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

cp "$ROOT_DIR/manifest.firefox.json" "$OUT_DIR/manifest.json"
cp "$ROOT_DIR/background.js" "$OUT_DIR/"
cp "$ROOT_DIR/content.js" "$OUT_DIR/"
cp "$ROOT_DIR/hlsDownloader.js" "$OUT_DIR/"
cp -R "$ROOT_DIR/icons" "$OUT_DIR/icons"
cp -R "$ROOT_DIR/popup" "$OUT_DIR/popup"

echo "Firefox extension built at: $OUT_DIR"
