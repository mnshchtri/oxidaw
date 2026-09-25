#!/usr/bin/env node
// Cross-compiles the real oxidaw-wasm engine crate to wasm32-unknown-unknown
// (nightly + `-Z build-std=core,panic_abort` — see .cargo/config.toml and
// docs/dsp/wasm-abi.md for why plain `--release` on stable doesn't work)
// and copies the artifact into src/lib/audio/wasm-engine/, where
// engine-loader.ts's `sharedWasmUrl` import (`?url`) expects to find it for
// the SharedArrayBuffer/cross-origin-isolated transport path.
//
// Like build-wasm-stub.mjs's output, the built .wasm is committed to the
// repo (it's tiny — ~13KB) so `npm run test`/`build`/`e2e` never need a Rust
// toolchain present just to resolve that `?url` import. Run this manually
// after changing any of the DSP/engine/wasm crates:
//
//   npm run build:wasm-engine
//
// Requires: `rustup toolchain install nightly --component rust-src` once
// (see .cargo/config.toml's header comment for the full explanation of why
// nightly + build-std is required here).

import { spawnSync } from 'node:child_process';
import { copyFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT_DIR = fileURLToPath(new URL('../src/lib/audio/wasm-engine/', import.meta.url));

const CARGO_ARGS = [
  '+nightly',
  'build',
  '--target',
  'wasm32-unknown-unknown',
  '--profile',
  'wasm-release',
  '-p',
  'oxidaw-wasm',
  '-Z',
  'build-std=core,panic_abort',
];

console.log(`running: cargo ${CARGO_ARGS.join(' ')}  (cwd: ${REPO_ROOT})`);
const result = spawnSync('cargo', CARGO_ARGS, { cwd: REPO_ROOT, stdio: 'inherit' });
if (result.status !== 0) {
  console.error(
    'cargo build failed — see docs/dsp/wasm-abi.md if this is a toolchain/build-std issue.',
  );
  process.exit(result.status ?? 1);
}

// Cargo names the artifact after the crate's lib name (underscores, not the
// package name's hyphens): oxidaw-wasm -> oxidaw_wasm.wasm.
const builtPath = fileURLToPath(
  new URL('target/wasm32-unknown-unknown/wasm-release/oxidaw_wasm.wasm', `file://${REPO_ROOT}/`),
);
const destPath = fileURLToPath(new URL('oxidaw-engine.wasm', `file://${OUT_DIR}`));

await copyFile(builtPath, destPath);
const { size } = await stat(destPath);
console.log(`copied ${builtPath} -> ${destPath} (${size} bytes)`);
