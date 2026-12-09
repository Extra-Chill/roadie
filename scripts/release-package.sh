#!/usr/bin/env bash
# Homeboy release package step (nodejs extension `release_package_script`).
#
# Builds everything the CLI needs, packs the installable Roadie tarball, the
# standalone session host bundle (roadie-session-host-<version>.mjs and its
# .sha256, docs/session-host.md) and the standalone pool host bundle
# (roadie-pool-host-<version>.mjs and its .sha256, docs/credential-pools.md),
# and prints their artifact JSON array as the last line of stdout. All other
# output goes to stderr, as the package step contract requires.
set -euo pipefail

exec 3>&1 1>&2
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

# The release runner may not have pnpm on PATH (and Node 25+ no longer ships
# corepack), so fall back to the version pinned in package.json.
if ! command -v pnpm >/dev/null 2>&1; then
  pnpm_spec="$(node -p "require('./package.json').packageManager")"
  pnpm() { npx --yes "$pnpm_spec" "$@"; }
fi

pnpm install --frozen-lockfile
# The CLI typecheck covers tests for both chat adapters. Use the canonical
# workspace generation contract so clean release workers have both clients.
pnpm run generate
(cd discord-digital-twin && pnpm build)
(cd cli && pnpm build)

tarball="$(cd cli && pnpm exec tsx scripts/pack-release.ts --out "$root/cli/release" | tail -n 1)"
[[ -f "$tarball" ]] || { echo "pack-release did not produce a tarball" >&2; exit 1; }

session_host="$(cd cli && pnpm exec tsx scripts/build-session-host.ts --out "$root/cli/release" | tail -n 1)"
[[ -f "$session_host" && -f "$session_host.sha256" ]] || { echo "build-session-host did not produce the bundle and its .sha256" >&2; exit 1; }

pool_host="$(cd cli && pnpm exec tsx scripts/build-pool-host.ts --out "$root/cli/release" | tail -n 1)"
[[ -f "$pool_host" && -f "$pool_host.sha256" ]] || { echo "build-pool-host did not produce the bundle and its .sha256" >&2; exit 1; }

printf '[{"path":"%s","type":"npm_tarball","platform":null},{"path":"%s","type":"file","platform":null},{"path":"%s","type":"file","platform":null},{"path":"%s","type":"file","platform":null},{"path":"%s","type":"file","platform":null}]\n' \
  "$tarball" "$session_host" "$session_host.sha256" "$pool_host" "$pool_host.sha256" >&3
