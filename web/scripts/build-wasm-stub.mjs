#!/usr/bin/env node
// Compiles the hand-written placeholder engine in
// src/lib/audio/wasm-stub/*.wat to .wasm, using the `wabt` devDependency.
//
// This is NOT part of `npm run build`/`test`/`check` — the compiled .wasm
// files are committed to the repo so the standard verify commands never need
// wabt at all. Run this manually after editing a .wat source:
//
//   npm run build:wasm-stub
//
// See src/lib/audio/wasm-stub/oxidaw-stub-fallback.wat for what this
// placeholder is (and is not) standing in for. The SharedArrayBuffer path
// runs the real Rust engine (build:wasm-engine), so it has no stub.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';

const STUB_DIR = fileURLToPath(new URL('../src/lib/audio/wasm-stub/', import.meta.url));

const MODULES = ['oxidaw-stub-fallback.wat'];

const wabt = await wabtInit();

for (const name of MODULES) {
  const watPath = new URL(name, `file://${STUB_DIR}`);
  const wasmPath = new URL(name.replace(/\.wat$/, '.wasm'), `file://${STUB_DIR}`);
  const source = await readFile(watPath, 'utf8');

  // The same feature set as Rust's `-C target-feature=+atomics,+bulk-memory`
  // build (ADR-0001); the stub itself needs `memory.fill` (bulk-memory). wabt.js's `validate()` re-checks feature flags
  // internally and (unlike what its .d.ts signature suggests) does accept
  // — and require, to agree with parseWat — the same options object passed
  // again, so we pass it to both calls.
  const features = {
    threads: true,
    bulk_memory: true,
    sign_extension: true,
    mutable_globals: true,
  };
  const module = wabt.parseWat(name, source, features);
  module.validate(features);
  const { buffer } = module.toBinary({ log: false, write_debug_names: true });
  await writeFile(wasmPath, buffer);
  module.destroy();
  console.log(`built ${name} -> ${name.replace(/\.wat$/, '.wasm')} (${buffer.length} bytes)`);
}
