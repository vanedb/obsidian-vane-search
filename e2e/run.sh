#!/usr/bin/env bash
# Runs one app test after setup.sh. Usage: run.sh <name of a script in this folder>
set -euo pipefail
W="$RUNNER_TEMP/app-tests"
export WORK="$W" PLUGIN="$W/plugin" OLD_PLUGIN="$W/previous" BRAT="$W/brat" APK="$W/obsidian.apk" NODE_PATH="$W/node/node_modules"
cd "$(dirname "$0")"
if [ "$RUNNER_OS" = Linux ] && [ "$1" != android ]; then
  xvfb-run -a -s "-screen 0 1400x900x24" node "$1.cjs"
else
  node "$1.cjs"
fi
