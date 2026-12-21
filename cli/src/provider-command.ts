import { spawn } from 'node:child_process'
import { childProcesses } from './child-process-lifecycle.js'
import { PROCESS_GROUP_SPAWN_OPTIONS, signalProcessGroup } from './process-group.js'

const MAX_OUTPUT_BYTES = 256 * 1024

export function execProvider({ command, input, timeoutMs }: {
  command: string
  input: string
  timeoutMs: number
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = childProcesses.track(spawn(command, { shell: true, ...PROCESS_GROUP_SPAWN_OPTIONS, stdio: ['pipe', 'pipe', 'pipe'] }))
    const chunks: Buffer[] = []
    let bytes = 0
    let stderr = ''
    let settled = false
    const finish = (complete: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      complete()
    }
    const fail = (error: Error) => finish(() => {
      if (child.pid) signalProcessGroup(child.pid, 'SIGKILL')
      reject(error)
    })
    const timer = setTimeout(() => fail(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > MAX_OUTPUT_BYTES) fail(new Error('output too large'))
      else chunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 2048) stderr += chunk.toString('utf8')
    })
    child.on('error', fail)
    child.on('close', (code) => finish(() => {
      if (code === 0) resolve(Buffer.concat(chunks).toString('utf8').trim())
      else reject(new Error(`exited ${code}${stderr ? `: ${stderr.trim().slice(0, 300)}` : ''}`))
    }))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}
