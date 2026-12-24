// Shared by the channel sandbox e2e suites.
import fs from 'node:fs'
import path from 'node:path'

/** `nobody` stands in for the sandbox account; its home is created per suite. */
export const NOBODY = 65534

export const canRunSandbox = process.platform === 'linux'
  && process.getuid?.() === 0
  && fs.existsSync('/run/systemd/system')
  && ['bwrap', 'setpriv', 'systemd-run'].every((name) => fs.existsSync(`/usr/bin/${name}`))

export function sandboxHome(root: string): string {
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  fs.chownSync(home, NOBODY, NOBODY)
  return home
}
