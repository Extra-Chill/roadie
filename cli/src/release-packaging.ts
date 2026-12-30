// Pure helpers for building the release tarball (cli/scripts/pack-release.ts).
// Kept in src so they are typechecked and unit tested with the rest of the CLI.

export type PackageJson = {
  name: string
  version: string
  files?: string[]
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  [key: string]: unknown
}

const nativeDependencies = ['libsql']
const optionalNativeDependencies = ['@snazzah/davey', 'sharp']

export const releaseExternals = [
  ...nativeDependencies,
  ...optionalNativeDependencies,
  // The session host and extension use the SDK of the separately installed Pi.
  '@earendil-works/pi-coding-agent',
  // Prism's optional probes; bundled OpusScript and system ffmpeg are fallbacks.
  '@discordjs/opus', 'node-opus', 'ffmpeg-static',
]

function selectDependencies(names: string[], declared: Record<string, string> = {}): Record<string, string> {
  return Object.fromEntries(names.map(name => {
    const spec = declared[name]
    if (!spec || /^(workspace|link|file):/.test(spec)) throw new Error(`Runtime dependency must come from npm: ${name}`)
    return [name, spec]
  }))
}

/** The CLI manifest as shipped: only native modules need a separate install. */
export function releasePackageJson(cli: PackageJson): PackageJson {
  const { devDependencies: _dev, scripts: _scripts, ...rest } = cli
  return {
    ...rest,
    dependencies: selectDependencies(nativeDependencies, cli.dependencies),
    optionalDependencies: selectDependencies(optionalNativeDependencies, cli.optionalDependencies),
  }
}
