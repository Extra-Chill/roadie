// This module and the release's shared chunks both live at the runtime root
// (src/ under tsx, dist/ in the release). Nested callers must not use their
// own import.meta.url: bundling can move them to a shared chunk.
import { fileURLToPath } from 'node:url'

export const isSourceRuntime = import.meta.url.endsWith('.ts')
export const packageManifest = new URL('../package.json', import.meta.url)
export const schemaFile = new URL('../src/schema.sql', import.meta.url)

export function releaseChildExecArgv(): string[] {
  return isSourceRuntime ? process.execArgv : ['--import', new URL('./cli-source-maps.js', import.meta.url).href, ...process.execArgv]
}

export function runtimeEntry(name: string): string {
  return fileURLToPath(new URL(`${name}.${isSourceRuntime ? 'ts' : 'js'}`, import.meta.url))
}
