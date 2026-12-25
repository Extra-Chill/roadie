// Load Pi's SDK from the installed `pi`, not Roadie's own dependency, so the
// session host runs whatever Pi version the install pins (#511).
//
// The `pi` on PATH (or ROADIE_PI_BIN) is resolved to its real file, then the
// directories above it are searched for the package that owns it. The host
// imports that package's bundled entry (`dist/bundle/index.js`), which boots
// several times faster than the unbundled `dist/index.js`.

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** The SDK surface the host uses. Types come from Roadie's pinned copy; the code from the install. */
export type PiSdk = typeof import('@earendil-works/pi-coding-agent')

export const PI_PACKAGE_NAME = '@earendil-works/pi-coding-agent'

export type InstalledPi = {
  /** The `pi` executable that was resolved. */
  bin: string
  packageDir: string
  version: string
  /** Absolute path of `dist/bundle/index.js`. */
  bundleEntry: string
}

/** First executable named `name` on PATH, or `name` itself when it already is a path. */
function whichSync(name: string, envPath = process.env['PATH'] ?? ''): string | undefined {
  if (name.includes('/') || name.includes(path.sep)) return fs.existsSync(name) ? path.resolve(name) : undefined
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return undefined
}

/**
 * Scripts the executable launches, for package-manager shims (pnpm, npm
 * cmd-shim): quoted `.js` paths, absolute or relative to `$basedir`.
 */
function shimTargets(file: string): string[] {
  try {
    if (fs.statSync(file).size > 256 * 1024) return []
    const text = fs.readFileSync(file, 'utf8')
    if (!text.startsWith('#!')) return []
    const dir = path.dirname(file)
    return [...text.matchAll(/"((?:\$basedir\/|\/)[^"$]*\.m?js)"/g)]
      .map((match) => path.resolve(dir, match[1]!.replace(/^\$basedir\//, '')))
      .filter((target) => fs.existsSync(target))
      .map((target) => fs.realpathSync(target))
  } catch {
    return []
  }
}

function owningPiPackage(file: string, found: string): InstalledPi | Error | undefined {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'package.json')
    if (fs.existsSync(manifest)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { name?: string; version?: string }
        if (pkg.name === PI_PACKAGE_NAME) {
          const bundleEntry = path.join(dir, 'dist', 'bundle', 'index.js')
          if (!fs.existsSync(bundleEntry)) return new Error(`Pi ${pkg.version ?? ''} at ${dir} has no dist/bundle/index.js; upgrade Pi.`)
          return { bin: found, packageDir: dir, version: pkg.version ?? 'unknown', bundleEntry }
        }
      } catch {}
    }
    if (path.dirname(dir) === dir) return undefined
  }
}

/** Resolve the Pi package the `pi` executable belongs to. */
export function resolveInstalledPi({ bin = process.env['ROADIE_PI_BIN'] || 'pi', envPath }: { bin?: string; envPath?: string } = {}): InstalledPi | Error {
  const found = whichSync(bin, envPath)
  if (!found) return new Error(`Cannot find the pi executable (${bin}) on PATH. Install Pi or set ROADIE_PI_BIN.`)
  const real = fs.realpathSync(found)
  for (const file of [real, ...shimTargets(real)]) {
    const owner = owningPiPackage(file, found)
    if (owner) return owner
  }
  return new Error(`${found} (${real}) does not belong to an installed ${PI_PACKAGE_NAME} package.`)
}

/** Import the installed Pi's bundled SDK entry. */
export async function loadPiSdk(installed: InstalledPi): Promise<PiSdk> {
  return (await import(pathToFileURL(installed.bundleEntry).href)) as PiSdk
}

/**
 * The SDK of the Pi process this code runs in, for Roadie's Pi extension. Pi
 * provides the bare import to TypeScript extensions only: the compiled `.js`
 * one that releases ship is imported by Node, which cannot find the package.
 */
export async function loadRunningPiSdk(): Promise<PiSdk> {
  const installed = resolveInstalledPi({ bin: process.argv[1] })
  if (installed instanceof Error) return import('@earendil-works/pi-coding-agent')
  return loadPiSdk(installed)
}
