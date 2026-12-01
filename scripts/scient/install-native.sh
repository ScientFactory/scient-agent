#!/usr/bin/env bash
# Install the exact addon this run produced for one platform.
set -euo pipefail

artifacts=${1:?native artifact directory required}
target=${2:?native target required}
destination=packages/natives/native
artifact="$artifacts/natives-$target"
addon="pi_natives.${target/#windows-/win32-}.node"

for file in "$addon" index.d.ts; do
   if [[ ! -s "$artifact/$file" ]]; then
      printf 'Missing or empty native build output: %s\n' "$artifact/$file" >&2
      exit 1
   fi
done
cp "$artifact/$addon" "$artifact/index.d.ts" "$destination/"
bun packages/natives/scripts/gen-enums.ts
