#!/usr/bin/env node
// Builds oxidaw-project's decoder (symphonia + rubato, see
// crates/oxidaw-project/src/decoder_abi.rs and docs/adr/0009-audio-tracks.md)
// as a standalone wasm module for the decode Worker, and copies it into
// src/lib/audio/wasm-decoder/.
//
// Unlike the engine, this is an ordinary stable-Rust `std` build with its
// own private (non-shared) memory — it runs in a Worker, not the audio
// thread. `RUSTFLAGS` in the environment replaces .cargo/config.toml's
// wasm32 rustflags, which is how the engine's shared-memory flags are kept
// out of this build. A separate --target-dir keeps the two builds from
// invalidating each other's caches.
//
// The artifact is committed (like the engine's) so `npm test`/`build` don't
// need Rust. Run after changing oxidaw-project's audio code:
//
//   npm run build:wasm-decoder
//
// Requires: `rustup target add wasm32-unknown-unknown`.

import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const OUT_DIR = fileURLToPath(new URL('../src/lib/audio/wasm-decoder/', import.meta.url));

const CARGO_ARGS = [
  'rustc',
  '-p',
  'oxidaw-project',
  '--lib',
  '--crate-type',
  'cdylib',
  '--target',
  'wasm32-unknown-unknown',
  '--profile',
  'wasm-release',
  '--target-dir',
  'target/wasm-decoder',
];

console.log(`running: cargo ${CARGO_ARGS.join(' ')}  (cwd: ${REPO_ROOT})`);
const result = spawnSync('cargo', CARGO_ARGS, {
  cwd: REPO_ROOT,
  stdio: 'inherit',
  env: { ...process.env, RUSTFLAGS: '-C strip=symbols' },
});
if (result.status !== 0) {
  console.error('cargo build of the decoder failed.');
  process.exit(result.status ?? 1);
}

const builtPath = fileURLToPath(
  new URL(
    'target/wasm-decoder/wasm32-unknown-unknown/wasm-release/oxidaw_project.wasm',
    `file://${REPO_ROOT}/`,
  ),
);
const destPath = fileURLToPath(new URL('oxidaw-decoder.wasm', `file://${OUT_DIR}`));

await mkdir(OUT_DIR, { recursive: true });
await copyFile(builtPath, destPath);
const { size } = await stat(destPath);
console.log(`copied ${builtPath} -> ${destPath} (${size} bytes)`);
