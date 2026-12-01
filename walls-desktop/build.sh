#!/usr/bin/env bash
# Builds the Windows desktop app (Electron) from the web app in ../walls.
# Usage: ./build.sh   → out/HighTable-Windows.zip
set -euo pipefail
cd "$(dirname "$0")"
cp ../walls/index.html ../walls/manifest.webmanifest ../walls/icon-192.png ../walls/icon-512.png ../walls/icon-maskable-512.png .
npm i --no-save @electron/packager@18 resedit@2 pe-library@1 >/dev/null
VER=$(node -p "require('./package.json').version")
npx electron-packager . "High Table" --platform=win32 --arch=x64 --electron-version=38.2.0 \
  --out=out --overwrite --asar --app-version="$VER" --ignore='^/out' --ignore='^/node_modules' --ignore='build.sh' --ignore='set-exe-icon.mjs'
node set-exe-icon.mjs "out/High Table-win32-x64/High Table.exe" icon.ico
cd out && rm -rf "High Table" HighTable-Windows.zip && mv "High Table-win32-x64" "High Table"
zip -qr -9 HighTable-Windows.zip "High Table" && echo "built out/HighTable-Windows.zip"
