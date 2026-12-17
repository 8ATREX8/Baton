import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, createReadStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { verifyNotices } from './release-notices.mjs'
import { findLeaks } from './check-oss-hygiene.mjs'
import { dirname, join, resolve } from 'node:path'

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64 required')
const require = createRequire(import.meta.url)
const { name, productName, version, main, repository } = require('../package.json')
const runtime = dirname(require('electron'))
const notices = readFileSync('THIRD_PARTY_NOTICES.md', 'utf8').replace(/\r\n/g, '\n')
if (findLeaks('THIRD_PARTY_NOTICES.md', notices).length) throw new Error('Review third-party notices for private data')
console.log('Verified third-party notices', verifyNotices(notices))
const release = resolve('release')
mkdirSync(release, { recursive: true })
const staging = mkdtempSync(join(release, 'stage-'))
const archive = 'Baton-' + version + '-win-x64.zip'
try {
  // Stage only the pinned Electron runtime and production bundles, never the checkout or user profile.
  const folder = join(staging, 'Baton')
  cpSync(runtime, folder, { recursive: true })
  renameSync(join(folder, 'electron.exe'), join(folder, 'Baton.exe'))
  rmSync(join(folder, 'resources/default_app.asar'), { force: true })
  const app = join(folder, 'resources/app')
  mkdirSync(app)
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name, productName, version, main, repository }))
  for (const part of ['main', 'preload', 'renderer']) {
    cpSync(join('out', part), join(app, 'out', part), { recursive: true })
  }
  for (const file of [main, 'out/preload/index.js', 'out/renderer/index.html']) {
    if (!readFileSync(join(app, file)).length) throw new Error('Missing production entry ' + file)
  }
  for (const file of readdirSync(app, { recursive: true })) {
    if (!/\.(?:js|json|html|css|map)$/i.test(file)) continue
    const contents = readFileSync(join(app, file), 'utf8')
    // Only the bundled SSRF deny-list has private network literals.
    const source = /^out[\\/]main[\\/]workerRpc-[\w-]+\.js$/.test(file) ? 'src/main/core/webSnapshot.ts' : file
    const issues = findLeaks(source, contents)
    if (issues.length) throw new Error(file + ': ' + issues.map(issue => issue.kind).join(', '))
  }
  cpSync('LICENSE', join(folder, 'LICENSE.Baton.txt'))
  writeFileSync(join(folder, 'THIRD_PARTY_NOTICES.md'), notices)
  for (const file of ['LICENSE', 'LICENSES.chromium.html']) {
    if (!readFileSync(join(folder, file)).length) throw new Error('Missing runtime notice ' + file)
  }
  execFileSync('tar.exe', ['-a', '-cf', archive, 'Baton'], { cwd: staging })
  for (const file of ['THIRD_PARTY_NOTICES.md', 'LICENSE', 'LICENSES.chromium.html', 'LICENSE.Baton.txt']) {
    const archived = execFileSync('tar.exe', ['-xOf', archive, 'Baton/' + file], { cwd: staging, maxBuffer: 32 * 1024 * 1024 })
    if (!archived.equals(readFileSync(join(folder, file)))) throw new Error('Invalid notice in archive: ' + file)
  }
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(join(staging, archive))) hash.update(chunk)
  const checksum = hash.digest('hex') + '  ' + archive + '\n'
  renameSync(join(staging, archive), join(release, archive))
  writeFileSync(join(release, 'SHA256SUMS.txt'), checksum)
  console.log(checksum)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
