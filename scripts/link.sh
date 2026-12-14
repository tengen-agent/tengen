#!/usr/bin/env bash
# Link the same CLI package that users install, not private workspace entrypoints.
set -euo pipefail

cd "$(dirname "$0")/.."
pnpm install --frozen-lockfile
pnpm --filter @tengen/cli-host run build:npm
cd apps/cli-host/dist/npm
npm link --ignore-scripts --no-audit --no-fund
