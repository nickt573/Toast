#!/bin/bash
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"

if [ "${1:-}" = "version" ]; then
  grep -o '"version": "[^"]*"' "$REPO/src-tauri/tauri.conf.json" | cut -d'"' -f4
  exit 0
fi

if [ "${1:-}" != "update" ] || [ -z "${2:-}" ]; then
  echo "Usage: toast update vX.X.X | toast update vX.X.X-beta.N | toast version"
  exit 1
fi

TAG="$2"
if [[ ! "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?$ ]]; then
  echo "Version must look like v1.2.3 or v1.2.3-beta.1, got: $TAG"
  exit 1
fi
VERSION="${TAG#v}"

cd "$REPO"

sed -i '' "s/\"version\": \"[^\"]*\"/\"version\": \"$VERSION\"/" src-tauri/tauri.conf.json
sed -i '' "1,/^version = /s/^version = \".*\"/version = \"$VERSION\"/" src-tauri/Cargo.toml
sed -i '' "/^name = \"toast\"\$/{n;s/^version = \".*\"/version = \"$VERSION\"/;}" src-tauri/Cargo.lock

git add src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock
# The version may already be set, and then there is nothing to commit
git diff --cached --quiet || git commit -m "release $TAG"
git push --force origin main
git tag "$TAG"
git push origin "$TAG"

echo "Successfully updated Toast to $TAG"
