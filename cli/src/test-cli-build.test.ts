import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from 'vitest'
import { execAsync } from './exec-async.js'
import { builtCliPath, testCliCommand } from './test-cli.js'

const source = import.meta.dirname

test('runs the current CLI build with plain Node from outside the checkout', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(source, '..', 'package.json'), 'utf8'))
  const child = testCliCommand('cli.js', '--version')
  expect(child.args).toEqual(['--enable-source-maps', builtCliPath('cli.js'), '--version'])
  expect(path.basename(path.resolve(builtCliPath('..')))).toMatch(/^roadie-vitest-cli-/)
  const { stdout } = await execAsync(child, { cwd: path.dirname(process.execPath), env: { NODE_ENV: 'test' } })
  expect(stdout.trim()).toContain(manifest.version)
  expect(fs.readFileSync(builtCliPath('schema.sql'), 'utf8')).toBe(fs.readFileSync(path.join(source, 'schema.sql'), 'utf8'))
  const map = JSON.parse(fs.readFileSync(builtCliPath('cli.js.map'), 'utf8'))
  expect(map.sourcesContent).toEqual([fs.readFileSync(path.join(source, 'cli.ts'), 'utf8')])
})

test('non-e2e tests do not launch Roadie with tsx', () => {
  const violations = fs.globSync('**/*.test.ts', { cwd: source, exclude: ['**/*.e2e.test.ts'] })
    .filter(file => !['test-cli-build.test.ts', 'remote-send.test.ts'].includes(file)) // the scanner and the dedicated loader test
    .filter(file => {
      const text = fs.readFileSync(path.join(source, file), 'utf8')
      // The scheduled task launches a user hook, not Roadie.
      const sourceText = file === 'task-schedule.test.ts' ? text.replace("'tsx should-run.ts'", '') : text
      // Recognize quoted loaders/binaries, shell invocations and .bin paths,
      // but not the escaped Markdown fences in the code-block fixtures.
      return /(?:['"/]|(?<!\\)`|--(?:import|loader)[=\s]+)tsx(?=['"`/\s])/.test(sourceText)
    })
  expect(violations).toEqual([])
})
