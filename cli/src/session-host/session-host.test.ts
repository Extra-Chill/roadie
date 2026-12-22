// Unit coverage for the session host's request parsing, turn event records,
// turn results, session file naming and installed-Pi resolution. The real-Pi behavior is in session-host.e2e.test.ts.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, test } from 'vitest'
import { createTurnEventMapper, toolLabel } from './events.js'
import { conversationFileName, loadTurnImages, resultOfLastMessage } from './host.js'
import { resolveInstalledPi } from './pi-sdk.js'
import { parseTurnRequest } from './server.js'

describe('parseTurnRequest', () => {
  test('accepts the documented fields', () => {
    expect(
      parseTurnRequest({ conversation: 'u1:c-1.x_y', message: 'hi', env: { A: 'b' }, model: 'fake/fake-1', deadline_ms: 1000, system_prompt_append: ['x'], persist: false }),
    ).toEqual({
      conversation: 'u1:c-1.x_y',
      message: 'hi',
      env: { A: 'b' },
      model: 'fake/fake-1',
      deadline_ms: 1000,
      system_prompt_append: ['x'],
      persist: false,
    })
  })

  test('rejects malformed bodies', () => {
    expect(parseTurnRequest([])).toBeInstanceOf(Error)
    expect(parseTurnRequest({ message: 'hi' })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: '' })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', env: { A: 1 } })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', deadline_ms: -1 })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', deadline_ms: 1.5 })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', system_prompt_append: 'x' })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', images: '/a.png' })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', images: ['relative.png'] })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', tools: 'bash' })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', persist: 'no' })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', model: 'no-slash' })).toBeInstanceOf(Error)
  })

  test('rejects unknown fields, the old append_system_prompt included', () => {
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', unknown_field: true })).toBeInstanceOf(Error)
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', append_system_prompt: ['x'] })).toBeInstanceOf(Error)
  })

  test('applies the contract rule to conversation IDs', () => {
    expect(parseTurnRequest({ conversation: 'x'.repeat(191), message: 'hi' })).not.toBeInstanceOf(Error)
    for (const conversation of ['', 'x'.repeat(192), 'a/b', 'a b', '%41', 'é']) {
      expect(parseTurnRequest({ conversation, message: 'hi' })).toBeInstanceOf(Error)
    }
  })

  test('accepts images as absolute paths', () => {
    expect(parseTurnRequest({ conversation: 'c', message: 'hi', images: ['/tmp/a.png'] })).toEqual({ conversation: 'c', message: 'hi', images: ['/tmp/a.png'] })
  })
})

describe('turn event records', () => {
  const map = () => createTurnEventMapper()
  const toolStart = (toolName: string, args: unknown) => ({ type: 'tool_execution_start', toolCallId: 't', toolName, args }) as unknown as AgentSessionEvent

  test('labels tool steps like the WordPress.com turn hook', () => {
    expect(toolLabel('bash', { command: 'wp option get blogname\necho done' })).toBe('Running wp option get blogname')
    expect(toolLabel('bash', { command: 'x'.repeat(80) })).toBe(`Running ${'x'.repeat(50)}`)
    expect(toolLabel('read', { path: '/srv/docs/guide.md' })).toBe('Reading guide.md')
    expect(toolLabel('edit', { path: 'a/b.ts' })).toBe('Editing b.ts')
    expect(toolLabel('write', { path: 'c.txt' })).toBe('Writing c.txt')
    expect(toolLabel('ls', { path: 'src/lib' })).toBe('Listing lib')
    expect(toolLabel('ls', {})).toBe('Listing files')
    expect(toolLabel('grep', { pattern: 'TODO' })).toBe('Searching for TODO')
    expect(toolLabel('find', { pattern: '*.php' })).toBe('Finding *.php')
    expect(toolLabel('wordpress', {})).toBe('Using wordpress')
  })

  test('maps thinking, compaction and retries to steps', () => {
    const mapper = map()
    expect(mapper({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start' } } as unknown as AgentSessionEvent)).toEqual({ type: 'step', kind: 'thinking', label: 'Thinking' })
    expect(mapper({ type: 'compaction_start', reason: 'threshold' } as AgentSessionEvent)).toEqual({ type: 'step', kind: 'compaction', label: 'Compacting the conversation' })
    expect(mapper({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 1, errorMessage: 'x' } as AgentSessionEvent)).toEqual({
      type: 'step',
      kind: 'retry',
      label: 'Retrying the model request',
    })
  })

  test('drops a step identical to the previous one', () => {
    const mapper = map()
    expect(mapper(toolStart('read', { path: 'a.md' }))).toEqual({ type: 'step', kind: 'tool', tool: 'read', label: 'Reading a.md' })
    expect(mapper(toolStart('read', { path: 'a.md' }))).toBeUndefined()
    expect(mapper(toolStart('read', { path: 'b.md' }))).toMatchObject({ label: 'Reading b.md' })
  })

  test('says the text of an assistant message that calls tools, and nothing for a final one', () => {
    const mapper = map()
    const end = (content: unknown[]) => ({ type: 'message_end', message: { role: 'assistant', content } }) as unknown as AgentSessionEvent
    expect(mapper(end([{ type: 'text', text: ' Checking. ' }, { type: 'toolCall', id: '1', name: 'bash', arguments: {} }]))).toEqual({ type: 'say', text: 'Checking.' })
    expect(mapper(end([{ type: 'toolCall', id: '1', name: 'bash', arguments: {} }]))).toBeUndefined()
    expect(mapper(end([{ type: 'text', text: 'Done.' }]))).toBeUndefined()
  })
})

describe('resultOfLastMessage', () => {
  const message = (stopReason: string, text = 'Done.') => ({ role: 'assistant' as const, content: [{ type: 'text', text }], stopReason })

  test('is ok with the reply only when the agent stopped with a final message', () => {
    expect(resultOfLastMessage(message('stop'))).toEqual({ type: 'turn_result', status: 'ok', reply: 'Done.' })
    expect(resultOfLastMessage(message('stop', ''))).toMatchObject({ status: 'error', reply: '' })
    expect(resultOfLastMessage(message('toolUse'))).toMatchObject({ status: 'error', reply: '' })
    expect(resultOfLastMessage(message('length'))).toMatchObject({ status: 'error', reply: '' })
    expect(resultOfLastMessage({ ...message('error'), errorMessage: 'rate limited' })).toEqual({ type: 'turn_result', status: 'error', reply: '', error: 'rate limited' })
    expect(resultOfLastMessage(message('aborted'))).toEqual({ type: 'turn_result', status: 'aborted', reply: '' })
    expect(resultOfLastMessage(undefined)).toMatchObject({ status: 'error', reply: '' })
  })
})

describe('loadTurnImages', () => {
  let dir: string | undefined
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  test('reads each file with the MIME type of its extension', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-turn-images-'))
    const files = ['a.png', 'b.JPG', 'c.jpeg', 'd.gif', 'e.webp'].map((name) => path.join(dir!, name))
    for (const file of files) fs.writeFileSync(file, path.basename(file))
    expect(await loadTurnImages(files)).toEqual([
      { type: 'image', data: Buffer.from('a.png').toString('base64'), mimeType: 'image/png' },
      { type: 'image', data: Buffer.from('b.JPG').toString('base64'), mimeType: 'image/jpeg' },
      { type: 'image', data: Buffer.from('c.jpeg').toString('base64'), mimeType: 'image/jpeg' },
      { type: 'image', data: Buffer.from('d.gif').toString('base64'), mimeType: 'image/gif' },
      { type: 'image', data: Buffer.from('e.webp').toString('base64'), mimeType: 'image/webp' },
    ])
  })

  test('rejects a missing or unsupported file', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-turn-images-'))
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x')
    expect(await loadTurnImages([path.join(dir, 'notes.txt')])).toBeInstanceOf(Error)
    expect(await loadTurnImages([path.join(dir, 'missing.png')])).toBeInstanceOf(Error)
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
