// The session store's startup list runs in the background: the host answers
// before it finishes, and a restore waits for it only when it needs it.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { SessionStore } from './store.js'

test('init returns before a slow list finishes, and restore still honours the list', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-list-'))
  const restored = path.join(dir, 'restored')
  const store = new SessionStore({
    list: 'sleep 2; echo alpha',
    restore: `echo "$1" >> ${restored}; printf 'session of %s' "$1"`,
  })

  const started = Date.now()
  await store.init()
  expect(Date.now() - started).toBeLessThan(1000)

  // Listed: restored once the list arrives.
  expect(await store.restore('alpha', path.join(dir, 'alpha.jsonl'))).toBe(true)
  expect(fs.readFileSync(path.join(dir, 'alpha.jsonl'), 'utf8')).toBe('session of alpha')
  // Missing from the list: new, so restore is never run for it.
  expect(await store.restore('zulu', path.join(dir, 'zulu.jsonl'))).toBe(false)
  expect(fs.readFileSync(restored, 'utf8')).toBe('alpha\n')
})
