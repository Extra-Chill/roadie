// Build the standalone session host bundle (#517, docs/session-host.md).
//
//   pnpm --filter @extrachill/roadie run build:session-host  [--out <dir>]
//
// Bundles src/session-host/standalone.ts (runSessionsServe) with esbuild into
// one ESM file for Node 22, roadie-session-host-<version>.mjs, plus its
// `<file>.sha256` in `sha256sum` format. The bundle has no runtime
// dependencies: Pi stays a runtime import, resolved from the installed `pi`
// (session-host/pi-sdk.ts). Needs no prior `pnpm build`. Prints the bundle
// path on the last line of stdout. Used by CI and scripts/release-package.sh.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function main(): Promise<void> {
  const outIndex = process.argv.indexOf('--out')
  const outDir = path.resolve(outIndex > 0 ? process.argv[outIndex + 1]! : path.join(cliDir, 'release'))
  const { version } = JSON.parse(fs.readFileSync(path.join(cliDir, 'package.json'), 'utf8')) as { version: string }
  const outfile = path.join(outDir, `roadie-session-host-${version}.mjs`)
  fs.mkdirSync(outDir, { recursive: true })

  await build({
    entryPoints: [path.join(cliDir, 'src', 'session-host', 'standalone.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // Bundled CommonJS dependencies call require(); ESM output has none.
    banner: { js: "import { createRequire as __roadieCreateRequire } from 'node:module';\nconst require = __roadieCreateRequire(import.meta.url);" },
    // Pi loads at runtime from the installed `pi`, never from the bundle.
    external: ['@earendil-works/*'],
    // The bundle reports Roadie's version in /v1/status without a package.json next to it.
    define: { __ROADIE_VERSION__: JSON.stringify(version) },
    legalComments: 'none',
    logLevel: 'warning',
  })

  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(outfile)).digest('hex')
  fs.writeFileSync(`${outfile}.sha256`, `${sha256}  ${path.basename(outfile)}\n`)
  console.log(outfile)
}

await main()
