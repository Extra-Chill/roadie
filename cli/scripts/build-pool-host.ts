// Build the standalone pool host bundle (#530, docs/credential-pools.md).
//
//   pnpm --filter @extrachill/roadie run build:pool-host  [--out <dir>]
//
// Bundles src/credentials/pool-host-standalone.ts (the headless `credentials`
// verbs: serve, client add, client pi-agent-dir, add-key, add-access-token,
// rotation set) with esbuild into one ESM file for Node 22,
// roadie-pool-host-<version>.mjs, plus its `<file>.sha256` in `sha256sum`
// format. Unlike the session host, nothing stays external: the pool proxy's
// pi-ai translation is bundled, so the file runs with no node_modules and no
// installed Pi. It loads no chat platform, bot database or agent backend.
// Needs no prior `pnpm build`. Prints the bundle path on the last line of
// stdout. Used by scripts/release-package.sh.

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
  const outfile = path.join(outDir, `roadie-pool-host-${version}.mjs`)
  fs.mkdirSync(outDir, { recursive: true })

  await build({
    entryPoints: [path.join(cliDir, 'src', 'credentials', 'pool-host-standalone.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // Bundled CommonJS dependencies call require(); ESM output has none.
    banner: { js: "import { createRequire as __roadieCreateRequire } from 'node:module';\nconst require = __roadieCreateRequire(import.meta.url);" },
    define: { __ROADIE_VERSION__: JSON.stringify(version) },
    legalComments: 'none',
    logLevel: 'warning',
  })

  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(outfile)).digest('hex')
  fs.writeFileSync(`${outfile}.sha256`, `${sha256}  ${path.basename(outfile)}\n`)
  console.log(outfile)
}

await main()
