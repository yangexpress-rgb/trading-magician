#!/usr/bin/env bash
# Decides which path-filtered CI jobs run (docs/ci.md). Reads changed file
# paths on stdin, one per line, or the single line "*" for "run everything",
# and prints e2e=, scan=, ml=, audit= as true/false lines for $GITHUB_OUTPUT.
#
# A job runs when any changed path is one it exercises. Changes to CI itself
# run everything, so a workflow edit always tests the jobs it touches.
set -euo pipefail

# Files every Node job depends on: the toolchain, workspace and CI itself.
shared='^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.nvmrc|tsconfig\.base\.json|turbo\.json|\.github/workflows/ci\.yml|\.github/scripts/ci-changes\.sh|\.github/scripts/e2e-shard\.mjs)$'

# e2e drives the web app and the worker against the database; web + worker
# import every package under packages/ (see each package.json).
e2e="$shared|^apps/web/|^apps/worker/|^packages/"

# The image build and the two Trivy scans: what the image installs (manifests,
# lockfile, base image, Python requirements) and the deploy configuration
# Trivy's config scan reads.
scan="$shared|(^|/)package\.json$|(^|/)Dockerfile[^/]*$|^\.dockerignore$|^\.trivyignore$|^docker-compose[^/]*\.ya?ml$|^deploy/|\.tf$|^apps/ml-trainer/requirements[^/]*\.txt$"

# The Python trainer, the migrations it runs (packages/db and what db imports),
# and the domain fixtures its parity tests read.
ml="$shared|^apps/ml-trainer/|^packages/(db|domain|backtest|broker|config|market-data)/"

# pnpm audit reads the lockfile, the manifests and the workspace ignore list.
audit="$shared|(^|/)package\.json$"

files="$(cat)"
decide() {
  if [ "$files" = "*" ] || printf '%s\n' "$files" | grep -qE "$1"; then
    echo true
  else
    echo false
  fi
}
echo "e2e=$(decide "$e2e")"
echo "scan=$(decide "$scan")"
echo "ml=$(decide "$ml")"
echo "audit=$(decide "$audit")"
