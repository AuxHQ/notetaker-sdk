import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    main: 'src/main.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  splitting: false,
  treeshake: true,
  target: 'es2022',
  external: ['electron', 'koffi', '@deepgram/sdk'],
  // Make `const NoteTaker = require('notetaker-sdk/main')` return the
  // NoteTaker object directly rather than `{ default: NoteTaker }`.
  // We inject a footer for CJS only that unwraps the default export in
  // place. This is more reliable than tsup's `cjsInterop` option, which
  // assumes the default export is exposed as `exports.default` — but
  // esbuild emits `module.exports = <value>` directly for single-default
  // bundles, so the built-in unwrap overwrites with undefined.
  footer: ctx => {
    if (ctx.format === 'cjs') {
      return {
        js: 'if (module.exports && module.exports.default) { module.exports = module.exports.default; }',
      }
    }
    return {}
  },
})
