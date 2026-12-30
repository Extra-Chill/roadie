// The CLI's only release build. Keep all runtime entry points in one esbuild
// graph so that entry points and plugins see the same module instances.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { releaseExternals } from '../src/release-packaging.js'

const cliDir = fileURLToPath(new URL('../', import.meta.url))
const srcDir = path.join(cliDir, 'src')
const outDir = path.join(cliDir, 'dist')
const require = createRequire(import.meta.url)

// Keep the built module paths that host plugins can import by absolute path.
// These are entry facades into the same split graph, not separate compilations.
const testSupport = /(?:\.test|\.d|-e2e-(?:setup|checks)|-test-(?:backend|utils)|\/test-[^/]+|\/fake-[^/]+|\/agent-bot-fixture)\.ts$/
const entryPoints = fs.readdirSync(srcDir, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
  .map(entry => path.join(entry.parentPath, entry.name))
  .filter(file => !testSupport.test(file.split(path.sep).join('/')) && !['standalone.ts', 'pool-host-standalone.ts'].includes(path.basename(file)))
  .sort()

fs.rmSync(outDir, { recursive: true, force: true })
await build({
  absWorkingDir: cliDir,
  entryPoints,
  outdir: outDir,
  outbase: srcDir,
  chunkNames: 'chunk-[hash]', // runtime-layout.ts resolves paths from this directory
  bundle: true,
  splitting: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: 'linked',
  legalComments: 'linked',
  external: releaseExternals,
  // CommonJS codecs expect __dirname. The codec chunks and Opus WASM are
  // emitted together at the dist root. Don't inject ESM syntax into their
  // CommonJS source, which would change how esbuild wraps their exports.
  define: { __dirname: '__roadieChunkDir' },
  // A few bundled CommonJS packages probe for optional packages at runtime.
  banner: { js: "import { createRequire as __roadieCreateRequire } from 'node:module';\nconst require = __roadieCreateRequire(import.meta.url);\nconst __roadieChunkDir = import.meta.dirname;" },
  plugins: [{
    name: 'bundled-codecs',
    setup(builder) {
      // Prism probes for native Opus implementations before its WASM fallback.
      // Make the fallback a literal require so esbuild can resolve it.
      builder.onLoad({ filter: /prism-media[/\\]src[/\\]util[/\\]loader\.js$/ }, ({ path: file }) => {
        const source = fs.readFileSync(file, 'utf8')
        if (!source.includes('require(name)')) throw new Error('Prism loader changed; check the bundled Opus fallback')
        return { contents: source.replace('require(name)', "name === 'opusscript' ? require('opusscript') : require(name)") }
      })
    },
  }],
})
fs.copyFileSync(require.resolve('opusscript/build/opusscript_native_wasm.wasm'), path.join(outDir, 'opusscript_native_wasm.wasm'))
