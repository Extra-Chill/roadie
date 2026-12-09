// Entry of the standalone pool host bundle (#530, docs/credential-pools.md):
//   node roadie-pool-host-<version>.mjs credentials serve --port <n> [--host <addr>]
//   node roadie-pool-host-<version>.mjs credentials client add <name> [--pools <id,id>]
//   node roadie-pool-host-<version>.mjs credentials client pi-agent-dir <dir> --base-url <url> [--pools <id,id>]
//   node roadie-pool-host-<version>.mjs credentials add-key --provider <p>            (key on stdin)
//   node roadie-pool-host-<version>.mjs credentials add-access-token --provider <p>   ({access, expires} on stdin)
//   node roadie-pool-host-<version>.mjs credentials rotation set <name> <provider/model>...
// scripts/build-pool-host.ts bundles this file into one .mjs with no runtime
// dependencies. It serves only the headless pool verbs
// (cli-commands/credentials-pool-host.ts): no chat platform, bot database or
// agent backend. The leading `credentials` may be left out. The data dir is
// ROADIE_DATA_DIR (default ~/.roadie).
import { goke } from 'goke'
import { poolHostCommands } from '../cli-commands/credentials-pool-host.js'

const [node = process.execPath, script = '', ...args] = process.argv
const verbs = args[0] === 'credentials' ? args : ['credentials', ...args]
const standalone = goke('roadie-pool-host')
standalone.use(poolHostCommands())
standalone.help()
void standalone.parse([node, script, ...verbs])
