#!/usr/bin/env bash
set -euo pipefail

exec bash "${AGENTS_REPO:-$HOME/.agents}/skills/lint/action.sh" "$@"
