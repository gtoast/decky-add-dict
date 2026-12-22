#!/usr/bin/env bash
set -euo pipefail

PLUGIN_DIR="decky-add-dict"
OUT_ZIP="decky-add-dict.zip"

if [ ! -f "dist/index.js" ]; then
  echo "dist/index.js not found. Run 'npm run build' first."
  exit 1
fi

rm -rf "out" "$OUT_ZIP"
mkdir -p "out/$PLUGIN_DIR/dist"

cp dist/index.js "out/$PLUGIN_DIR/dist/index.js"
cp main.py "out/$PLUGIN_DIR/main.py"
cp plugin.json "out/$PLUGIN_DIR/plugin.json"
cp package.json "out/$PLUGIN_DIR/package.json"
if [ -d "bin" ]; then
  cp -r bin "out/$PLUGIN_DIR/bin"
fi

(cd out && zip -r "../$OUT_ZIP" "$PLUGIN_DIR")
echo "Packaged: $OUT_ZIP"
