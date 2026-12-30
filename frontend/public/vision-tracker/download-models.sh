#!/usr/bin/env bash
# Optional local download script for MediaPipe vision-tracker runtime + models.
# Total download size is ~41 MB, so these binaries are intentionally not committed to git.
# When absent, frontend/public/vision-tracker/index.html falls back to jsDelivr/GCS CDN.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$DIR/vendor/wasm" "$DIR/models"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "Downloading @mediapipe/tasks-vision@1.4.0..."
(cd "$TMP" && npm pack @mediapipe/tasks-vision@1.4.0 --silent && tar -xzf mediapipe-tasks-vision-1.4.0.tgz)
cp "$TMP/package/vision_bundle.mjs" "$DIR/vendor/vision_bundle.mjs"
cp "$TMP/package/wasm/"* "$DIR/vendor/wasm/"

echo "Downloading gesture_recognizer.task (~8 MB)..."
curl -fSL "https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task" \
  -o "$DIR/models/gesture_recognizer.task"

echo "Downloading efficientdet_lite0.tflite (~4.4 MB)..."
curl -fSL "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite" \
  -o "$DIR/models/efficientdet_lite0.tflite"

echo "Done! Local MediaPipe assets installed under $DIR/{vendor,models}"
