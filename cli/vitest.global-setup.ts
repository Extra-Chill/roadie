// Vitest global setup: isolate subrouter state and build the CLI once for child processes.
//
// OpenCode servers spawned by e2e tests load the @subrouter/opencode plugin and
// inherit VITEST from this process. Subrouter refuses to run under vitest with
// its default home (~/.subrouter) so tests never touch real accounts, and its
// config hook throws "SUBROUTER_HOME must be a temp directory in tests". That
// left the OpenCode server never ready (ServerNotReadyError), so e2e turns
// posted the model banner and then nothing.
//
// Give the whole run one throwaway SUBROUTER_HOME unless the caller set one.
//
// It also runs the suite under a clean Roadie environment (#156). An agent
// tool shell exports the live session's ROADIE_*, OPENCODE_* and Pi PI_*
// variables. Code under test reads them as its defaults, so a suite run from
// that shell tested the live session instead of its fixtures. They are removed
// here, before the worker forks inherit this process's environment. The test
// inputs below are kept: an operator sets them on purpose.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { TestProject } from 'vitest/node'
import { clearAmbientRoadieEnv } from './src/test-env.js'

const cliRoot = fileURLToPath(new URL('.', import.meta.url))
const source = path.join(cliRoot, 'src')

async function buildTestCli(root: string) {
  // Use the canonical path so child entries that compare argv[1] with their
  // module URL also work when the system temp directory is a symlink.
  const output = path.join(fs.realpathSync(root), 'src')
  const entries: string[] = []
  for (const file of fs.globSync('**/*', { cwd: source, withFileTypes: true, exclude: ['**/tmp', '**/__snapshots__'] })) {
    if (!file.isFile()) continue
    const input = path.join(file.parentPath, file.name)
    if (file.name.endsWith('.ts')) {
      if (!/\.(?:test|d)\.ts$/.test(file.name)) entries.push(input)
    } else {
      // Preserve module-relative assets (including the generated schema).
      const asset = path.join(output, path.relative(source, input))
      fs.mkdirSync(path.dirname(asset), { recursive: true })
      fs.copyFileSync(input, asset)
    }
  }
  fs.copyFileSync(path.join(cliRoot, 'package.json'), path.join(root, 'package.json'))
  fs.symlinkSync(path.join(cliRoot, 'node_modules'), path.join(root, 'node_modules'), 'junction')
  // No bundling: keep native dependencies external and module locations intact.
  await build({
    absWorkingDir: cliRoot,
    entryPoints: entries,
    outbase: source,
    outdir: output,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: 'linked',
  })
  return output
}

export default async function setup(project: TestProject) {
  clearAmbientRoadieEnv()
  // Vitest has selected the files but has not created the fork workers yet.
  // Watch stays serial because it keeps the same pool when selection changes.
  const { config, state } = project.vitest
  if (config.watch || state.getPaths().some(file => file.endsWith('.e2e.test.ts'))) {
    config.maxWorkers = 1
  }
  let root: string | undefined
  const home = process.env.SUBROUTER_HOME ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-vitest-subrouter-'))
  if (home) process.env.SUBROUTER_HOME = home

  function cleanBuild() {
    if (root) fs.rmSync(root, { recursive: true, force: true })
  }
  async function rebuild() {
    cleanBuild()
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-vitest-cli-'))
    try {
      project.provide('testCliSourceDir', await buildTestCli(root))
    } catch (error) {
      cleanBuild()
      throw error
    }
  }
  function teardown() {
    cleanBuild()
    if (home) {
      delete process.env.SUBROUTER_HOME
      fs.rmSync(home, { recursive: true, force: true })
    }
  }
  try {
    await rebuild()
    project.onTestsRerun(rebuild)
  } catch (error) {
    teardown()
    throw error
  }
  return teardown
}
