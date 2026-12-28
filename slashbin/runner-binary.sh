#!/usr/bin/env bash
# Build the fork's Rust runner and write the executable to <out-file>.
# Needs the toolchain in packages/paperclip-runner/rust-toolchain.toml and a C linker.
# Usage: slashbin/runner-binary.sh <out-file>
set -euo pipefail
out="${1:?usage: runner-binary.sh <out-file>}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
command -v cargo >/dev/null || { echo "runner-binary: cargo is required (see packages/paperclip-runner/rust-toolchain.toml)" >&2; exit 1; }
cd "$REPO_ROOT/packages/paperclip-runner/runner"
cargo build --release --locked -p paperclip-runner-core --bin paperclip-runnerd
install -D -m 0755 "${CARGO_TARGET_DIR:-target}/release/paperclip-runnerd" "$out"
