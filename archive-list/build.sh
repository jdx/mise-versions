#!/usr/bin/env bash
# Builds mise's archive reader as WebAssembly for the archive-list Worker:
# fetches crates/mise-archive-list and the aqua registry from the mise revision
# in archive-list/mise-rev, builds src/archive-list/mise_archive_list.wasm, and
# regenerates src/archive-list/aqua-hosts.ts from that registry.
#
# Needs rustup with the wasm32-unknown-unknown target.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(dirname "$here")"
rev="$(tr -d '[:space:]' <"$here/mise-rev")"
src="$here/.mise-src"

if [ "$(cat "$src/.rev" 2>/dev/null || true)" != "$rev" ]; then
	rm -rf "$src"
	mkdir -p "$src"
	# A tarball holds no history: about 45 MB, where a git dependency would
	# clone all of mise.
	curl -fsSL --retry 3 "https://codeload.github.com/jdx/mise/tar.gz/$rev" |
		tar -xz -C "$src" --strip-components=1 \
			"mise-$rev/crates/mise-archive-list" \
			"mise-$rev/vendor/aqua-registry/registry.yml"
	echo "$rev" >"$src/.rev"
fi

# The dependency updater needs the pinned path dependency for Cargo metadata.
if [ "${1:-}" = "--fetch-only" ]; then
	exit 0
fi

# Run from the crate so cargo reads its .cargo/config.toml.
(cd "$here/wasm" && cargo build --release --locked --target wasm32-unknown-unknown)
cp "$here/wasm/target/wasm32-unknown-unknown/release/mise_archive_list_wasm.wasm" \
	"$root/src/archive-list/mise_archive_list.wasm"

node "$here/generate-hosts.mjs" \
	"$root/src/archive-list/mise_archive_list.wasm" \
	"$src/vendor/aqua-registry/registry.yml" \
	"$rev" >"$root/src/archive-list/aqua-hosts.ts"
