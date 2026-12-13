import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { pruneAttachments } from './attachment-retention.js'

const hour = 60 * 60 * 1000
const day = 24 * hour
const now = Date.parse('2026-07-01T00:00:00Z')

describe('attachment retention', () => {
  let temp: string
  let directory: string

  beforeEach(async () => {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'roadie-attachment-retention-'))
    directory = path.join(temp, 'attachments')
  })

  afterEach(async () => {
    await fs.rm(temp, { recursive: true, force: true })
  })

  async function write(name: string, age: number) {
    const target = path.join(directory, name)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, '1234')
    const timestamp = new Date(now - age)
    await fs.utimes(target, timestamp, timestamp)
  }

  const prune = (maxBytes = 100) => pruneAttachments({ directory, maxAgeMs: 30 * day, maxBytes, now })

  test('evicts expired files by mtime before applying the size cap and removes empty directories', async () => {
    await write('thread/id/expired.txt', 31 * day)
    await write('recent.txt', 29 * day)
    expect(await prune(4)).toEqual({ deletedFiles: 1, deletedBytes: 4, deletedDirectories: 2 })
    expect(await fs.readdir(directory)).toEqual(['recent.txt'])
  })

  test('evicts the oldest files first when over the size cap', async () => {
    await write('a-newest.txt', day)
    await write('z-oldest.txt', 3 * day)
    await write('nested/middle.txt', 2 * day)
    expect(await prune(8)).toEqual({ deletedFiles: 1, deletedBytes: 4, deletedDirectories: 0 })
    expect((await fs.readdir(directory)).sort()).toEqual(['a-newest.txt', 'nested'])
  })

  test('counts recent .part files toward the cap but evicts only stale parts', async () => {
    await write('in-progress.part', hour / 2)
    await write('stale.part', 2 * hour)
    await write('newest.txt', 0)
    expect(await prune(4)).toEqual({ deletedFiles: 2, deletedBytes: 8, deletedDirectories: 0 })
    expect(await fs.readdir(directory)).toEqual(['in-progress.part'])
  })

  test('does not follow directory symlinks out of the cache', async () => {
    const outside = path.join(temp, 'outside.txt')
    await fs.writeFile(outside, 'keep')
    await fs.mkdir(directory)
    await fs.symlink(temp, path.join(directory, 'link'), 'dir')
    expect(await prune(0)).toEqual({ deletedFiles: 0, deletedBytes: 0, deletedDirectories: 0 })
    expect(await fs.readFile(outside, 'utf8')).toBe('keep')
  })

  test('a missing cache is fine', async () => {
    expect(await prune()).toEqual({ deletedFiles: 0, deletedBytes: 0, deletedDirectories: 0 })
  })
})
