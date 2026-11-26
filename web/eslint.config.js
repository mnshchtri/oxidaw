import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import svelte from 'eslint-plugin-svelte';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...svelte.configs.recommended,
  prettier,
  {
    // Browser runtime globals for app + worklet + test source. `AudioWorklet`-
    // scope-only globals (sampleRate, currentFrame, registerProcessor, etc.)
    // aren't in this list — they're declared ambiently in
    // src/lib/audio/worklet/audioworklet-globals.d.ts instead, and TypeScript
    // (not this `languageOptions.globals` list) is what resolves those.
    files: ['**/*.{ts,svelte}'],
    languageOptions: {
      globals: globals.browser,
    },
    rules: {
      // TypeScript already catches genuine undefined-variable references
      // (`tsc`/`svelte-check`, run separately via `npm run check`); ESLint's
      // own `no-undef` can't see ambient `lib.dom.d.ts` *types* (e.g.
      // `AudioContextState` used only as a type annotation) and flags them as
      // false positives. This is typescript-eslint's own documented
      // recommendation: https://typescript-eslint.io/rules/no-undef
      'no-undef': 'off',
    },
  },
  {
    // Browser behaviour shipped with the generated docs pages.
    files: ['docs-assets/**/*.js'],
    languageOptions: {
      globals: globals.browser,
    },
  },
  {
    // Node-run build scripts (not part of the browser bundle).
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    // `.svelte` files, plus Svelte 5 runes-mode shared-state modules
    // (`*.svelte.ts`/`*.svelte.js`, e.g. engine-store.svelte.ts) — both are
    // routed through svelte-eslint-parser by eslint-plugin-svelte's base
    // config (see node_modules/eslint-plugin-svelte/lib/configs/flat/base.js),
    // which otherwise falls back to parsing their script content as plain JS
    // and chokes on TS-only syntax (e.g. inline `type` import specifiers).
    files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser,
      },
    },
  },
  {
    ignores: [
      'dist/',
      'build/',
      'public/docs/',
      '.svelte-kit/',
      'playwright-report/',
      'test-results/',
    ],
  },
);
