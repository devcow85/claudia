#!/bin/bash
# Build Claudia.app on a Mac (Apple Silicon) and zip it.
#   ./scripts/build-mac.sh 0.9.2 [build-number]
# Output: dist/Claudia-<version>-mac.zip (+ .sha256)
set -euo pipefail
VER="${1:?usage: $0 <version> [build-number]}"
BUILD="${2:-1}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "==> frontend"
(cd frontend && npm ci --no-audit --no-fund && npx vite build)

echo "==> backend"
(cd backend && go mod tidy && GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 \
  go build -trimpath -ldflags="-s -w -X main.appVersion=$VER" -o ../dist/Claudia-bin .)

echo "==> Claudia.app"
APP=dist/Claudia.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
mv dist/Claudia-bin "$APP/Contents/MacOS/Claudia"
chmod 755 "$APP/Contents/MacOS/Claudia"
cp macos/Claudia.icns "$APP/Contents/Resources/"
sed -e "s/__VERSION__/$VER/" -e "s/__BUILD__/$BUILD/" macos/Info.plist > "$APP/Contents/Info.plist"
codesign --force --deep -s - "$APP"   # ad-hoc signature (no Apple Developer ID yet)

ZIP="dist/Claudia-$VER-mac.zip"
rm -f "$ZIP"
(cd dist && ditto -c -k --sequesterRsrc --keepParent Claudia.app "Claudia-$VER-mac.zip")
shasum -a 256 "$ZIP" | awk '{print $1}' > "$ZIP.sha256"
echo "==> $ZIP  sha256=$(cat "$ZIP.sha256")"
