// Run after installing the tarball, with cwd outside the checkout. Only the
// test inputs come from the checkout; every Roadie import is from the install.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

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

// Remote send must find the installed cli.js even when called from a chunk.
const { spawnRoadieSend } = await load('remote-send')
let output = ''
assert.equal(await spawnRoadieSend(['send', '--help'], (event) => {
  if ('data' in event) output += event.data
}, { HOME: process.cwd(), ROADIE_DATA_DIR: process.cwd(), ROADIE_PLUGINS: '' }), 0, output)
assert.match(output, /roadie send/i)
