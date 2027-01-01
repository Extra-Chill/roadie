import { globSync, readFileSync } from 'node:fs'
import ts from 'typescript'
import { expect, test } from 'vitest'

const source = new URL('../', import.meta.url)
const exceptions = new Set(readFileSync(new URL('./discord-import-exceptions.txt', import.meta.url), 'utf8').trim().split('\n'))

test('production code does not add Discord dependencies outside the adapter', () => {
  const unexpected: string[] = []
  const unusedExceptions = new Set(exceptions)
  const files = globSync('**/*.{ts,tsx,js,mjs,cjs,mts,cts,jsx}', { cwd: source })
  for (const file of files.sort()) {
    if (/\.(test|spec)\.[^.]+$/.test(file) || file === 'chat-platform/discord.ts' || file.startsWith('chat-platform/discord/')) continue
    const { importedFiles } = ts.preProcessFile(readFileSync(new URL(file, source), 'utf8'), true, true)
    for (const { fileName } of importedFiles) {
      const sdk = fileName === 'discord.js' || fileName.startsWith('discord.js/')
      if (sdk) unusedExceptions.delete(file)
      const discordDependency = sdk || /(?:^|\/)(?:discord-utils|chat-platform\/discord)(?:[./]|$)/.test(fileName)
      if ((sdk && !exceptions.has(file)) || (file.startsWith('session-handler/') && discordDependency)) {
        unexpected.push(`${file}: ${fileName}`)
      }
    }
  }
  expect(unexpected).toEqual([])
  expect([...unusedExceptions], 'Remove unused Discord import exceptions').toEqual([])
})
