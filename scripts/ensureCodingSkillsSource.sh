#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
workspace="$root/.claude/skills"
pythonBin=python3
command -v python3 >/dev/null 2>&1 || pythonBin=python
args=(--workspace "$workspace")
if [[ -n "${CODING_SKILLS_SOURCE_DIR:-}" ]]; then
  args+=(--source "$CODING_SKILLS_SOURCE_DIR")
fi
"$pythonBin" "$root/scripts/skillsSource.py" install "${args[@]}"
"$pythonBin" "$root/scripts/skillsSource.py" verify "${args[@]}"
