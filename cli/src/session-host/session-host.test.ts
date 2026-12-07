// Unit coverage for the session host's request parsing, session file naming
// and installed-Pi resolution. The real-Pi behavior is in session-host.e2e.test.ts.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { conversationFileName } from './host.js'
import { resolveInstalledPi } from './pi-sdk.js'
import { parseTurnRequest } from './server.js'

describe('parseTurnRequest', () => {
  test('accepts the documented fields', () => {
    expect(parseTurnRequest({ conversation: 'c1', message: 'hi', env: { A: 'b' }, model: 'fake/fake-1', deadline_ms: 1000, append_system_prompt: ['x'] })).toEqual({
      conversation: 'c1',
      message: 'hi',
      env: { A: 'b' },
      model: 'fake/fake-1',
      deadline_ms: 1000,
      append_system_prompt: ['x'],
    })
  })

  test('rejects malformed bodies', () => {
    expect(parseTurnRequest([])).toBeInstanceOf(Error)
    expect(parseTurnRequest({ message: 'hi' })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: '' })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', env: { A: 1 } })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', deadline_ms: -1 })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', append_system_prompt: 'x' })).toBeInstanceOf(Error)
  })
})

describe('conversationFileName', () => {
  test('keeps path separators out of the file name', () => {
    expect(conversationFileName('site/42')).toBe('site%2F42.jsonl')
    expect(conversationFileName('../x')).toBe('..%2Fx.jsonl')
    expect(conversationFileName('x'.repeat(300))).toMatch(/^[0-9a-f]{64}\.jsonl$/)
  })
})

describe('resolveInstalledPi', () => {
  let root: string | undefined
  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true })
    root = undefined
  })

  function fakeInstall() {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-pi-install-'))
    const pkg = path.join(root, 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent')
    fs.mkdirSync(path.join(pkg, 'dist', 'bundle'), { recursive: true })
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '9.9.9' }))
    fs.writeFileSync(path.join(pkg, 'dist', 'bundle', 'index.js'), '')
    fs.writeFileSync(path.join(pkg, 'dist', 'bundle', 'cli.js'), '#!/usr/bin/env node\n', { mode: 0o755 })
    fs.mkdirSync(path.join(root, 'bin'))
    return { root, pkg }
  }

  test.skipIf(process.platform === 'win32')('follows a symlinked pi to its package', () => {
    const { root, pkg } = fakeInstall()
    fs.symlinkSync(path.join(pkg, 'dist', 'bundle', 'cli.js'), path.join(root, 'bin', 'pi'))
    const installed = resolveInstalledPi({ bin: 'pi', envPath: path.join(root, 'bin') })
    if (installed instanceof Error) throw installed
    expect(installed.version).toBe('9.9.9')
    expect(installed.bundleEntry).toBe(path.join(fs.realpathSync(pkg), 'dist', 'bundle', 'index.js'))
  })

  test.skipIf(process.platform === 'win32')('follows a package-manager shim script', () => {
    const { root } = fakeInstall()
    fs.writeFileSync(
      path.join(root, 'bin', 'pi'),
      '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node  "$basedir/../lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" "$@"\n',
      { mode: 0o755 },
    )
    const installed = resolveInstalledPi({ bin: 'pi', envPath: path.join(root, 'bin') })
    if (installed instanceof Error) throw installed
    expect(installed.version).toBe('9.9.9')
  })

  test('reports a missing pi', () => {
    expect(resolveInstalledPi({ bin: 'pi-does-not-exist', envPath: os.tmpdir() })).toBeInstanceOf(Error)
  })
})
