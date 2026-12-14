#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
link="$(npm root -g)/@tengen-agent/cli"
if [[ ! -L "$link" || ! "$link" -ef apps/cli-host/dist/npm ]]; then
	echo "No global @tengen-agent/cli link to this workspace; nothing to remove."
	exit 0
fi
npm unlink --global @tengen-agent/cli
