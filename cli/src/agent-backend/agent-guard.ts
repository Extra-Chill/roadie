// Separate process: the IPC pipe closes even if the agent server is SIGKILLed.
import { signalProcessGroup } from '../process-group.js'

const groups = new Set<number>()
process.on('message', ({ groups: tracked }: { groups: number[] }) => {
  groups.clear()
  for (const pid of tracked) groups.add(pid)
})
process.on('disconnect', () => {
  for (const pid of groups) {
    try { signalProcessGroup(pid, 'SIGKILL') } catch {}
  }
})
