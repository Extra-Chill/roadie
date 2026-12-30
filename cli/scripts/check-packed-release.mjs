// Run after installing the tarball, with cwd outside the checkout. Only the
// test inputs come from the checkout; every Roadie import is from the install.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

const root = path.resolve('node_modules/@extrachill/roadie')
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
assert.deepEqual(Object.keys(manifest.dependencies).sort(), ['libsql'])
assert.deepEqual(Object.keys(manifest.optionalDependencies).sort(), ['@snazzah/davey', 'sharp'])
for (const field of ['devDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
  assert.equal(manifest[field], undefined, `Unexpected manifest field: ${field}`)
}
assert.deepEqual(manifest.bin, { roadie: 'bin.js' })

const load = (name) => import(pathToFileURL(path.join(root, 'dist', `${name}.js`)).href)
await load('cli-source-maps')
const { runtimeEntry } = await load('runtime-layout')
assert.throws(() => runtimeEntry(Symbol()), (error) => /src[/\\]runtime-layout\.ts:\d+/.test(error.stack))

// A synthetic 16x16 red HEVC still, encoded with libx265 and wrapped in HEIF.
// Exercises the bundled libheif WASM decoder and installed native sharp.
const heic = fs.readFileSync(new URL('../src/fixtures/release-probe.heic', import.meta.url))
const { processImage } = await load('image-utils')
const { buffer, mime } = await processImage(heic, 'image/heic', { strict: true })
assert.equal(mime, 'image/jpeg')
const sharp = createRequire(path.join(root, 'package.json'))('sharp')
const { width, height, format } = await sharp(buffer).metadata()
assert.deepEqual({ width, height, format }, { width: 16, height: 16, format: 'jpeg' })

// Scripts read the version, so it is all that --version prints.
const version = spawnSync(process.execPath, [path.join(root, 'bin.js'), '--version'], { encoding: 'utf8', env: { ...process.env, ROADIE_PLUGINS: '' } })
assert.equal(version.stdout.trim(), manifest.version)

// Remote send must find the installed cli.js even when called from a chunk.
const { spawnRoadieSend } = await load('remote-send')
let output = ''
assert.equal(await spawnRoadieSend(['send', '--help'], (event) => {
  if ('data' in event) output += event.data
}, { HOME: process.cwd(), ROADIE_DATA_DIR: process.cwd(), ROADIE_PLUGINS: '' }), 0, output)
assert.match(stripVTControlCharacters(output), /roadie send/i)

// A process that outlives an upgrade keeps serving models after npm has
// replaced its files. Runs last: it moves the installed files away.
const { addPoolAccount, setPoolRotation } = await load('credentials/store')
const { startMessagesProxy } = await load('credentials/messages-proxy')
const dataDir = path.resolve('pool-data')
const upstream = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/event-stream')
  res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'still serving' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
const account = await addPoolAccount({ dataDir, poolId: 'shared', provider: 'probe', key: 'probe-key', baseURL: `http://127.0.0.1:${upstream.address().port}/v1` })
assert(!(account instanceof Error), String(account))
assert.equal(await setPoolRotation({ dataDir, poolId: 'shared', name: 'probe', entries: ['probe/model'] }), true)
const proxy = await startMessagesProxy({ dataDir, resolvePools: async () => 'shared', catalog: {} })
const key = proxy.issueKey(() => 'probe-session')
fs.renameSync(path.join(root, 'dist'), path.join(root, 'dist-replaced'))
try {
  const response = await fetch(`${proxy.baseUrl.replace(/\/v1$/, '')}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-roadie-key': key },
    body: JSON.stringify({ model: 'probe', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'Hello' }] }),
  })
  assert.match(await response.text(), /still serving/)
} finally {
  fs.renameSync(path.join(root, 'dist-replaced'), path.join(root, 'dist'))
}
await proxy.close()
upstream.close()
