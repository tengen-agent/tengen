#!/usr/bin/env bash
# The CLI is distributed as a portable npm tarball. Desktop ships its own Go launcher.
set -euo pipefail

cd "$(dirname "$0")/.."
if [[ $# -gt 1 || ( $# -eq 1 && "$1" != --skip-deps ) ]]; then
	echo 'Usage: scripts/build-binaries.sh [--skip-deps] (native targets are no longer built)' >&2
	exit 1
fi
if [[ $# -eq 0 ]]; then
	pnpm install --frozen-lockfile
fi
pnpm --filter @tengen/cli-host run pack:npm
