// Build the installable release tarball.
//
//   pnpm --filter @extrachill/roadie run pack:release  [--out <dir>]
//
// Expects the bundled `pnpm build` to have run. Stage only the release files
// and the native dependency manifest. Prints the tarball path on the last line.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { releasePackageJson, type PackageJson } from '../src/release-packaging.js'

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoDir = path.resolve(cliDir, '..')

function run(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
}

function pack(sourceDir: string, dest: string): string {
  return path.join(dest, run('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', dest, sourceDir], dest).split('\n').at(-1)!)
}

function main(): void {
  const outIndex = process.argv.indexOf('--out')
  const outDir = path.resolve(outIndex > 0 ? process.argv[outIndex + 1]! : path.join(cliDir, 'release'))
  if (!fs.existsSync(path.join(cliDir, 'dist', 'cli-source-maps.js'))) throw new Error('The bundled CLI build is missing. Run pnpm build first.')

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-release-'))
  const stage = path.join(scratch, 'stage')
  try {
    fs.mkdirSync(path.join(stage, 'src'), { recursive: true })
    fs.cpSync(path.join(cliDir, 'dist'), path.join(stage, 'dist'), { recursive: true })
    for (const file of ['bin.js', 'src/schema.sql']) fs.copyFileSync(path.join(cliDir, file), path.join(stage, file))
    for (const file of ['README.md', 'LICENSE']) fs.copyFileSync(path.join(repoDir, file), path.join(stage, file))
    const cli = JSON.parse(fs.readFileSync(path.join(cliDir, 'package.json'), 'utf8')) as PackageJson
    fs.writeFileSync(path.join(stage, 'package.json'), `${JSON.stringify(releasePackageJson(cli), null, 2)}\n`)
    fs.mkdirSync(outDir, { recursive: true })
    console.log(pack(stage, outDir))
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

main()
