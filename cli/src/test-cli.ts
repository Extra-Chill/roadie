// Real Node subprocesses share the build prepared by Vitest global setup.
// Use this for CLI entries and fixture scripts; in-process tests import as usual.
import path from 'node:path'
import { inject } from 'vitest'

declare module 'vitest' {
  export interface ProvidedContext {
    testCliSourceDir: string
  }
}

export function builtCliPath(file: string): string {
  return path.join(inject('testCliSourceDir'), file)
}

export function testNodeCommand(...args: string[]) {
  return { command: process.execPath, args: ['--enable-source-maps', ...args] }
}

export function testCliCommand(entry: string, ...args: string[]) {
  return testNodeCommand(builtCliPath(entry), ...args)
}
