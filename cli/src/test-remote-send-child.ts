// Host process for the remote-send data-directory integration test.
import { setDataDir } from './config.js'
import { spawnRoadieSend } from './remote-send.js'

setDataDir(process.argv[2]!)
process.exitCode = await spawnRoadieSend(['project', 'list', '--json'], (event) => {
  if ('stream' in event) process[event.stream].write(event.data)
})
