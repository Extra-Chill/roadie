import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

/** Check a Unix socket without touching a listener owned by another process. */
export async function claimSocket(socket: string): Promise<void | Error> {
  if (!fs.existsSync(socket)) return
  const result = await new Promise<string>((resolve) => {
    const probe = net.connect(socket)
    probe.once('connect', () => { probe.destroy(); resolve('live') })
    probe.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'unknown'))
  })
  if (result !== 'ECONNREFUSED' && result !== 'ENOENT') return new Error(`Cannot claim local socket ${socket}: ${result}`)
  fs.rmSync(socket, { force: true })
}

/** Bind privately from the first instant, not just after chmod. */
export async function listenPrivateSocket(server: net.Server, socket: string): Promise<void> {
  const limit = process.platform === 'darwin' ? 103 : 107
  if (Buffer.byteLength(socket) > limit) throw new Error(`Unix socket path is too long (${limit} bytes maximum); choose a shorter data directory`)
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 })
  const mask = process.umask(0o177)
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socket, () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
  } finally {
    process.umask(mask)
  }
}
