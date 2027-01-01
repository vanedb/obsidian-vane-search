#!/usr/bin/env bash
# Downloads what the app tests need into $RUNNER_TEMP/app-tests and starts Ollama. Usage: setup.sh desktop|android
set -euo pipefail
W="$RUNNER_TEMP/app-tests"
mkdir -p "$W"/{plugin,previous,brat,ollama,shots,dl}
get() { curl -fsSL --retry 4 --retry-all-errors -o "$2" "https://github.com/$1"; }
OBS="obsidianmd/obsidian-releases/releases/download/v$OBSIDIAN_VERSION"
OLL="ollama/ollama/releases/download/v$OLLAMA_VERSION"

for f in main.js manifest.json LICENSE; do
  get "vanedb/obsidian-vane-search/releases/download/$VERSION/$f" "$W/plugin/$f"
  get "vanedb/obsidian-vane-search/releases/download/$PREVIOUS/$f" "$W/previous/$f"
done
npm install --silent --no-fund --no-audit --ignore-scripts --prefix "$W/node" "playwright-core@$PLAYWRIGHT_VERSION"

if [ "$1" = android ]; then
  get "$OBS/Obsidian-$OBSIDIAN_VERSION.apk" "$W/obsidian.apk"
else
  for f in main.js manifest.json styles.css; do get "TfTHacker/obsidian42-brat/releases/download/$BRAT_VERSION/$f" "$W/brat/$f"; done
  case "$RUNNER_OS" in
    Linux)
      get "$OBS/obsidian_${OBSIDIAN_VERSION}_amd64.deb" "$W/dl/obsidian.deb"
      dpkg -x "$W/dl/obsidian.deb" "$W/obsidian"
      app="$W/obsidian/opt/Obsidian/obsidian" ;;
    macOS)
      get "$OBS/Obsidian-$OBSIDIAN_VERSION.dmg" "$W/dl/obsidian.dmg"
      hdiutil attach -quiet -nobrowse -mountpoint "$W/dmg" "$W/dl/obsidian.dmg"
      cp -R "$W/dmg/Obsidian.app" /Applications/
      hdiutil detach -quiet "$W/dmg"
      app=/Applications/Obsidian.app/Contents/MacOS/Obsidian ;;
    Windows)
      get "$OBS/Obsidian-$OBSIDIAN_VERSION.exe" "$W/dl/obsidian-setup.exe"
      MSYS_NO_PATHCONV=1 "$W/dl/obsidian-setup.exe" /S
      app=$(find "$LOCALAPPDATA/Programs/Obsidian" "$LOCALAPPDATA/Obsidian" -maxdepth 1 -iname obsidian.exe 2>/dev/null | head -1 || true)
      app=$(cygpath -w "$app") ;;
  esac
  echo "OBSIDIAN=$app" >>"$GITHUB_ENV"
  echo "Obsidian: $app"
fi

# Only the CPU parts of Ollama are needed.
case "$RUNNER_OS" in
  Linux) get "$OLL/ollama-linux-amd64.tar.zst" "$W/dl/o.tar.zst"; tar --zstd -xf "$W/dl/o.tar.zst" -C "$W/ollama" --exclude='*cuda*' --exclude='*mlx*' --exclude='*vulkan*'; bin="$W/ollama/bin/ollama" ;;
  macOS) get "$OLL/ollama-darwin.tgz" "$W/dl/o.tgz"; tar -xzf "$W/dl/o.tgz" -C "$W/ollama"; bin="$W/ollama/ollama" ;;
  Windows) get "$OLL/ollama-windows-amd64.zip" "$W/dl/o.zip"; 7z x -bso0 -bsp0 -o"$W/ollama" "$W/dl/o.zip" '-xr!*cuda*' '-xr!*mlx*' '-xr!*vulkan*' '-xr!*rocm*'; bin="$W/ollama/ollama.exe" ;;
esac
rm -rf "$W/dl"
nohup "$bin" serve >"$W/ollama.log" 2>&1 &
for _ in $(seq 30); do curl -fs http://127.0.0.1:11434/api/version && break; sleep 1; done
for _ in 1 2 3; do "$bin" pull nomic-embed-text >/dev/null 2>&1 && break; sleep 5; done
curl -fsS http://127.0.0.1:11434/v1/embeddings -d '{"model":"nomic-embed-text","input":"ready"}' | head -c 80 || { tail -40 "$W/ollama.log"; exit 1; }
echo
