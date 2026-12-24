#!/usr/bin/env bash
# Fail if a flag-less `npm install` cannot resolve the dependency tree
# (e.g. ERESOLVE on grammar peer ranges). Runs on a clean copy of the
# manifest, so the working tree's node_modules is never touched. No lockfile:
# it resolves what a user installing today would get.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cp "$root/package.json" "$tmp/"
cd "$tmp"
npm install --ignore-scripts --no-audit --no-fund --no-package-lock
echo "plain npm install: ok"
