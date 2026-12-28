#!/usr/bin/env bash
# Compile the server files Slashbin patches into <out>, laid out like server/dist,
# for overlaying onto a published build (install.sh, and the jerky/slashbin
# Railway image). Only the files in SERVER_FILES are compiled; every other server
# file stays exactly as published. tsconfig sets isolatedModules, so a per-file
# transpile emits what tsc would.
#
# Usage: slashbin/server-overlay.sh <out-dir>
set -euo pipefail

# Paths under server/src. Add a file here when a patch touches it (PATCHES.md).
SERVER_FILES=(
  middleware/auth.ts
  middleware/comment-author.ts
  middleware/comment-only-key.ts
  middleware/em-steward-key.ts
  routes/issues.ts
  routes/cases.ts
  routes/cases-schemas.ts
  slashbin/protected-cases.ts
  slashbin/git-source-ref.ts
  slashbin/document-publications.ts
  index.ts
  services/companies.ts
  routes/projects.ts
  services/heartbeat.ts
  services/native-runtime/native-stopped-session-release.ts
  services/native-runtime/native-session-executor.ts
  services/native-runtime/native-safe-replacement.ts
  services/native-runtime/paperclip-control-plane-port.ts
  services/native-runtime/stored-event-redaction.ts
  services/execution-recovery-resolution.ts
  services/activity-log.ts
  agent-run-cancellation.ts
  modules/wake-queue/adapters/postgres.ts
  services/recovery/service.ts
  services/execution-blocker.ts
  services/execution-continuation.ts
  services/conversation-continuation.ts
  services/routable-blocked.ts
  services/activity.ts
)

# Paths under packages/paperclip-runner/src. The published server carries its own copy of
# the runner's TypeScript build in dist/vendor/paperclip-runner and imports that copy, so a
# patched file replaces it there. The Rust runner is not built here: runner-binary.sh builds it.
RUNNER_FILES=(
  control-plane/durable-prp-control-plane.ts
  live/runnerd-codex-transport.ts
  native-session-runtime.ts
  semantic-tools/dispatcher.ts
  semantic-tools/paperclip-dispatcher.ts
  semantic-tools/redaction.ts
)

out="${1:?usage: server-overlay.sh <out-dir>}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# Every server file the fork changed must be overlaid: an unlisted one ships as the
# published upstream module, so its patch silently never deploys (2026-12-03: the
# ownership-lookup fix reached review without services/conversation-continuation.ts).
# Tests and type declarations are not compiled into dist and are exempt.
base="v$(sed -n 's/^VERSION="\(.*\)"$/\1/p' "$REPO_ROOT/slashbin/install.sh")"
if ! git -C "$REPO_ROOT" rev-parse -q --verify "$base^{commit}" >/dev/null; then
  git -C "$REPO_ROOT" fetch -q --depth 1 https://github.com/paperclipai/paperclip.git "refs/tags/$base:refs/tags/$base" \
    || { echo "server-overlay: cannot fetch upstream $base to check overlay coverage" >&2; exit 1; }
fi
missing="$(git -C "$REPO_ROOT" diff --name-only "$base" -- server/src \
  | grep -vE '(\.test\.ts|\.d\.ts)$|/__tests__/' | sed 's#^server/src/##' \
  | grep -vxF -f <(printf '%s\n' "${SERVER_FILES[@]}") || true)"
if [ -n "$missing" ]; then
  { echo "server-overlay: changed from upstream $base but not in SERVER_FILES (add each, see PATCHES.md):"; echo "$missing"; } >&2
  exit 1
fi
runner_missing="$(git -C "$REPO_ROOT" diff --name-only "$base" -- packages/paperclip-runner \
  | grep -vE '\.test\.ts$|\.fixture\.json$|\.d\.ts$|/__tests__/|^packages/paperclip-runner/runner/' | sed 's#^packages/paperclip-runner/src/##' \
  | grep -vxF -f <(printf '%s\n' "${RUNNER_FILES[@]}") || true)"
if [ -n "$runner_missing" ]; then
  { echo "server-overlay: runner files changed from upstream $base but not in RUNNER_FILES (Rust ships through runner-binary.sh; other non-src changes have no install path):"; echo "$runner_missing"; } >&2
  exit 1
fi
esbuild="$REPO_ROOT/node_modules/.bin/esbuild"
[ -x "$esbuild" ] || { echo "esbuild missing: run pnpm install first" >&2; exit 1; }

for f in "${SERVER_FILES[@]}"; do
  "$esbuild" "$REPO_ROOT/server/src/$f" --format=esm --platform=node --target=es2023 \
    --log-level=warning --outfile="$out/${f%.ts}.js"
done
for f in "${RUNNER_FILES[@]}"; do
  "$esbuild" "$REPO_ROOT/packages/paperclip-runner/src/$f" --format=esm --platform=node --target=es2023 \
    --log-level=warning --outfile="$out/vendor/paperclip-runner/${f%.ts}.js"
done
{
  printf '%s\n' "${SERVER_FILES[@]/%.ts/.js}"
  printf 'vendor/paperclip-runner/%s\n' "${RUNNER_FILES[@]/%.ts/.js}"
} > "$out/.slashbin-overlay"
