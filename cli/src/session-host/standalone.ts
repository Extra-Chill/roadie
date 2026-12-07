// Entry of the standalone session host bundle (#517, docs/session-host.md):
//   node roadie-session-host-<version>.mjs --socket <path> --session-dir <dir> --cwd <dir> [...]
// scripts/build-session-host.ts bundles this file into one .mjs with no
// runtime dependencies; Pi still loads from the installed `pi` (pi-sdk.ts).
// The bundle takes the flags of `roadie sessions serve` without that prefix.
import { runSessionsServe } from '../cli-commands/sessions.js'

const [node = process.execPath, script = '', ...args] = process.argv
runSessionsServe([node, script, 'sessions', 'serve', ...args])
