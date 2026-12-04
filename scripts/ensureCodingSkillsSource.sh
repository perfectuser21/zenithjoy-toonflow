#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
if ! bun --no-install -e 'await import(Bun.resolveSync("@toonflow/file", Bun.argv[1]))' "$root/packages/file" >/dev/null 2>&1; then
  echo '请先运行 bun install --frozen-lockfile --filter @toonflow/file' >&2
  exit 2
fi
exec bun --no-install "$root/scripts/skillsSource.ts"
