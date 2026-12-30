import { execFile, execFileSync, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { processGroupAlive, signalProcessGroup, terminateProcessGroup } from './process-group.js'

const PS_ARGS = ['-axo', 'pid=,ppid=,pgid=']
const PS_OPTIONS = { encoding: 'utf8', timeout: 5_000, maxBuffer: 4 * 1024 * 1024 } as const

/** Own groups, not just their leaders: tools may outlive the shell/Pi process. */
export class ChildProcessLifecycle {
  private groups = new Set<number>()
  private stopping = false
  onGroupsChanged?: (groups: number[]) => void

  track<T extends ChildProcess>(child: T): T {
    if (!child.pid) return child
    const pid = child.pid
    // Also prune groups whose last descendant exited after the leader closed.
    for (const group of this.groups) {
      if (!processGroupAlive(group)) this.groups.delete(group)
    }
    this.groups.add(pid)
    this.onGroupsChanged?.([...this.groups])
    child.once('close', () => {
      if (!processGroupAlive(pid)) this.groups.delete(pid)
      this.onGroupsChanged?.([...this.groups])
    })
    // A cleanup callback may race shutdown and launch another command.
    if (this.stopping) signalProcessGroup(pid, 'SIGKILL')
    return child
  }

  /** Pi tools may create separate sessions; capture them before Pi exits. */
  captureDescendants(): void {
    if (process.platform === 'win32') return
    try {
      this.addDescendants(execFileSync('ps', PS_ARGS, PS_OPTIONS))
    } catch {
      // Minimal hosts without ps still get cleanup of explicitly owned groups.
    }
    this.onGroupsChanged?.([...this.groups])
  }

  /** The same capture without blocking the event loop, for periodic use. */
  async refreshDescendants(): Promise<void> {
    if (process.platform === 'win32' || this.groups.size === 0) return
    const listed = await promisify(execFile)('ps', PS_ARGS, PS_OPTIONS).catch(() => undefined)
    if (!listed) return
    this.addDescendants(listed.stdout)
    this.onGroupsChanged?.([...this.groups])
  }

  private addDescendants(ps: string): void {
    const rows = ps.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number))
    const descendants = new Set(this.groups)
    // A group can survive its leader; its remaining members are still roots.
    for (const [pid, , pgid] of rows) {
      if (this.groups.has(pgid!)) descendants.add(pid!)
    }
    let changed = true
    while (changed) {
      changed = false
      for (const [pid, ppid, pgid] of rows) {
        if (!pid || !ppid || !pgid || descendants.has(pid) || !descendants.has(ppid)) continue
        descendants.add(pid)
        changed = true
        // Only isolated groups led by a descendant are ours to signal.
        if (pid === pgid) this.groups.add(pgid)
      }
    }
  }

  forceStop(): void {
    this.captureDescendants()
    this.stopping = true
    for (const pid of this.groups) {
      try {
        signalProcessGroup(pid, 'SIGKILL')
      } catch {
        // Still attempt every other owned group.
      }
    }
  }

  async stop({ graceMs = 5_000, killMs = 500 } = {}): Promise<void> {
    this.captureDescendants()
    this.stopping = true
    await Promise.all([...this.groups].map(async (pid) => {
      try {
        await terminateProcessGroup({ pid }, { graceMs, killMs })
      } finally {
        if (!processGroupAlive(pid)) this.groups.delete(pid)
      }
    }))
  }
}

export const childProcesses = new ChildProcessLifecycle()

/** Single-flight shutdown with a deadline even when a cleanup step never resolves. */
export function createShutdown({
  cleanup,
  children = childProcesses,
  exit = (code: number) => process.exit(code),
  deadlineMs = 10_000,
}: {
  cleanup: () => Promise<void>
  children?: ChildProcessLifecycle
  exit?: (code: number) => void
  deadlineMs?: number
}) {
  let pending: Promise<void> | undefined
  return ({ skipExit = false } = {}): Promise<void> => {
    if (pending) return pending
    const watchdog = setTimeout(() => {
      children.forceStop()
      exit(1)
    }, deadlineMs)
    watchdog.unref()
    pending = (async () => {
      let code = 0
      children.captureDescendants()
      try {
        await cleanup()
      } catch {
        code = 1
      } finally {
        // Let cleanup snapshot interrupted runs and stop the backend gracefully
        // first. The watchdog still kills all groups if cleanup hangs.
        try {
          await children.stop()
        } catch {
          children.forceStop()
          code = 1
        }
        if (!skipExit) exit(code)
        clearTimeout(watchdog)
      }
    })()
    return pending
  }
}
