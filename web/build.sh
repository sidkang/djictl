#!/bin/sh
# Build the static site with no JS runtime dependencies.
set -eu
cd "$(dirname "$0")/.."
out=target/web
mkdir -p target
stage=$(mktemp -d target/web-build.XXXXXX)
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
CARGO_PROFILE_RELEASE_STRIP=none cargo build --locked --release -p djictl-wasm --target wasm32-unknown-unknown --target-dir target
wasm-bindgen --target web --out-dir web/pkg target/wasm32-unknown-unknown/release/djictl_wasm.wasm
npm exec --yes --package=typescript@5.9.3 -- tsc --strict --lib es2022,dom,dom.iterable,esnext.disposable --target es2022 --module es2022 --moduleResolution bundler --rewriteRelativeImportExtensions --rootDir web --outDir "$stage" web/main.ts
mkdir -p "$stage/pkg" "$stage/icons"
cp web/index.html web/*.css web/manifest.webmanifest "$stage/"
cp web/icons/*.png "$stage/icons/"
cp web/pkg/djictl_wasm.js web/pkg/djictl_wasm_bg.wasm "$stage/pkg/"
node web/pwa-build.mjs "$stage"
# Cloudflare consumes this file at deploy time; it is not a cacheable asset.
cp web/_headers "$stage/"
rm -rf "$out"
mv "$stage" "$out"
