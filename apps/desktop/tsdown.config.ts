import { defineConfig } from 'tsdown'

/** Build the Electron main entry and the Node-mode command worker as separate ESM bundles, and the sandbox preload as CommonJS. */
export default defineConfig([
  {
    entry: ['src/entry.ts'], outDir: 'lib', format: ['esm'], platform: 'node', target: 'es2024',
    fixedExtension: false, outputOptions: { codeSplitting: false }, dts: false, clean: false,
    external: ['electron'],
    // Harness workspace imports inline into the single main bundle; the
    // packaged app ships no workspace node_modules.
    noExternal: [/^@deepseek-ai\//],
  },
  {
    // The command worker runs under administrator authorization in Electron's Node mode, never as the app.
    entry: ['src/command-manager-entry.ts'], outDir: 'lib', format: ['esm'], platform: 'node', target: 'es2024',
    fixedExtension: false, outputOptions: { codeSplitting: false }, dts: false, clean: false,
    noExternal: [/^@deepseek-ai\//],
  },
  {
    entry: ['src/preload.ts'], outDir: 'lib', format: ['cjs'], platform: 'node', target: 'es2024',
    fixedExtension: true, outputOptions: { codeSplitting: false }, dts: false, clean: false,
    external: ['electron'],
  },
])
