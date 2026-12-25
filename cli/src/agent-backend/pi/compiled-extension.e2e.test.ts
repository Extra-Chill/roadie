// Releases ship the Pi extension as compiled JavaScript, which Pi loads another
// way than the TypeScript source the other tests use: a bare import of Pi's own
// package works in one and not in the other. Runs it compiled, in a real Pi.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, test } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))
const pi = path.resolve(here, '../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')
let root = ''

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-compiled-extension-'))
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}')
  await build({
    stdin: {
      contents: `
        import roadieExtension from './roadie-extension.ts'
        export default async (pi) => {
          const tools = []
          let compact
          await roadieExtension({ ...pi,
            registerTool: (tool) => { tools.push(tool.name) },
            on: (name, handler) => { if (name === 'session_before_compact') compact = handler },
          })
          console.error('registered:' + tools.includes('bash'))
          const preparation = { messagesToSummarize: [], turnPrefixMessages: [], fileOps: { read: new Set(), edited: new Set(), written: new Set() }, firstKeptEntryId: 'a', tokensBefore: 1 }
          const model = { reasoning: false }
          const modelRegistry = { streamSimple: () => ({ result: async () => ({ stopReason: 'stop', content: [{ type: 'text', text: 'the summary' }] }) }) }
          const result = await compact({ preparation, signal: new AbortController().signal }, { model, modelRegistry })
          console.error('compacted:' + result?.compaction?.summary)
        }`,
      resolveDir: here,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'esm', external: ['@earendil-works/*'],
    outfile: path.join(root, 'extension.js'),
  })
}, 30_000)

afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

test('the compiled extension can use the SDK of the Pi that runs it', async () => {
  const { stderr } = await promisify(execFile)(process.execPath, [
    pi, '-p', '--no-session', '--no-extensions', '-e', path.join(root, 'extension.js'), '--list-models', 'none',
  ], { cwd: root, timeout: 30_000, env: { ...process.env, PI_CODING_AGENT_DIR: root, PI_OFFLINE: '1', ROADIE_PI_SANDBOX: '1' } })
  expect(stderr).toContain('registered:true')
  expect(stderr).toContain('compacted:the summary')
}, 40_000)
