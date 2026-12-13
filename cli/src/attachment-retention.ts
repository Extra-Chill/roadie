import fs from 'node:fs/promises'
import path from 'node:path'
import { createLogger, LogPrefix } from './logger.js'

const logger = createLogger(LogPrefix.CLI)
const HOUR_MS = 60 * 60 * 1000
const MAX_AGE_MS = 30 * 24 * HOUR_MS
const MAX_BYTES = 5 * 1024 ** 3
const SWEEP_INTERVAL_MS = 6 * HOUR_MS

type CachedFile = { path: string; size: number; mtimeMs: number }

async function cacheOperation<T>(operation: () => Promise<T>, ignoredCodes = ['ENOENT']): Promise<T | undefined> {
  try {
    return await operation()
  } catch (error) {
    if (!ignoredCodes.includes((error as NodeJS.ErrnoException).code ?? '')) {
      logger.warn('Attachment cache cleanup failed:', error)
    }
    return undefined
  }
}

export async function pruneAttachments({ directory, maxAgeMs, maxBytes, now }: {
  directory: string
  maxAgeMs: number
  maxBytes: number
  now: number
}): Promise<{ deletedFiles: number; deletedBytes: number; deletedDirectories: number }> {
  const counts = { deletedFiles: 0, deletedBytes: 0, deletedDirectories: 0 }
  const candidates: CachedFile[] = []
  const directories: string[] = []
  let totalBytes = 0

  async function remove(file: CachedFile) {
    const removed = await cacheOperation(() => fs.unlink(file.path).then(() => true, (error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }))
    if (removed) {
      counts.deletedFiles++
      counts.deletedBytes += file.size
    }
    // An already-removed file no longer contributes to the size cap either.
    if (removed !== undefined) totalBytes -= file.size
  }

  async function walk(dir: string) {
    const entries = await cacheOperation(() => fs.readdir(dir))
    for (const name of entries ?? []) {
      const target = path.join(dir, name)
      // Do not follow symlinks out of the cache.
      const stat = await cacheOperation(() => fs.lstat(target))
      if (stat?.isDirectory()) {
        await walk(target)
        directories.push(target)
      } else if (stat?.isFile()) {
        const file = { path: target, size: stat.size, mtimeMs: stat.mtimeMs }
        totalBytes += file.size
        if (name.endsWith('.part') && now - file.mtimeMs < HOUR_MS) continue
        if (now - file.mtimeMs > maxAgeMs) await remove(file)
        else candidates.push(file)
      }
    }
  }

  const root = await cacheOperation(() => fs.lstat(directory))
  if (!root?.isDirectory()) return counts
  await walk(directory)
  if (totalBytes > maxBytes) {
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const file of candidates) {
      if (totalBytes <= maxBytes) break
      await remove(file)
    }
  }
  // Children precede parents. Keep the cache root and never recursively remove
  // a directory: a writer may have added a file since we scanned it.
  for (const dir of directories) {
    await cacheOperation(async () => {
      await fs.rmdir(dir)
      counts.deletedDirectories++
    }, ['ENOENT', 'ENOTEMPTY', 'EEXIST'])
  }
  return counts
}

export function startAttachmentRetention(directory: string): () => void {
  let sweeping = false
  const sweep = async () => {
    if (sweeping) return
    sweeping = true
    try {
      await pruneAttachments({ directory, maxAgeMs: MAX_AGE_MS, maxBytes: MAX_BYTES, now: Date.now() })
    } catch (error) {
      logger.warn('Attachment cache sweep failed:', error)
    } finally {
      sweeping = false
    }
  }

  void sweep()
  const timer = setInterval(() => void sweep(), SWEEP_INTERVAL_MS).unref()
  return () => clearInterval(timer)
}
