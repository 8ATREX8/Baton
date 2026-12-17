import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const read = file => readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
const normalized = text => text.replace(/[ \t]+$/gm, '').trim()

// Follow upstream source maps too. Mermaid ships several dependencies inside
// already-built chunks, so they are absent from the application's lockfile.
function embeddedPackages(file) {
  if (!existsSync(file + '.map')) return []
  const { sources } = JSON.parse(read(file + '.map'))
  return sources.flatMap(source => {
    const nested = source.match(/\.pnpm\/([^/]+?)@(\d[^/_]*)[^/]*\/node_modules\//)
    if (nested) return [nested[1].replace('+', '/') + '@' + nested[2]]
    const vendored = source.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//)
    return vendored ? [vendored[1]] : []
  })
}

// Pin the reviewed rows together with their full texts. For vendored code
// without installed license files, update pins only after checking upstream.
const reviewed = JSON.parse(read(new URL('./embedded-notices.json', import.meta.url)))
const digest = (...parts) => createHash('sha256').update(parts.join('\n')).digest('hex')

export function isNoticeFile(name) {
  return /^(?:licen[sc]e|notice|copying|third[-_. ]*party[-_. ]*(?:notice|licen[sc]e)|copyright|patent)/i.test(name)
}

function buildInputs() {
  return ['main', 'preload', 'renderer'].flatMap(target => {
    const files = JSON.parse(read('out/notices/' + target + '.json'))
    if (target === 'renderer' && !files.length) throw new Error('Missing renderer inputs')
    return files
  })
}

export function verifyNotices(document, inputs = buildInputs()) {
  document = document.replace(/\r\n/g, '\n')
  const runtime = document.split('## Runtime, embedded code and assets\n')[1]?.split('## Fonts and artwork\n')[0]
  const fonts = document.split('## Fonts and artwork\n')[1]?.split('## Source availability and packaging\n')[0]
  if (!runtime || !fonts || digest(normalized(fonts)) !== reviewed.fonts) throw new Error('Review font attribution')
  const rows = new Map()
  const texts = new Map()
  for (const match of document.matchAll(/^### (L\d+)\n\n~~~~text\n([\s\S]+?)\n~~~~$/gm)) {
    if (texts.has(match[1])) throw new Error('Duplicate notice ' + match[1])
    texts.set(match[1], normalized(match[2]))
  }
  for (const match of document.matchAll(/^\| `([^`]+)` \| ([^|]+) \| (L\d+(?:, L\d+)*) \|.*$/gm)) {
    const [, name, license, ids] = match
    const records = ids.split(', ').map(id => {
      if (!texts.get(id)) throw new Error('Missing notice text for ' + name + ': ' + id)
      return texts.get(id)
    })
    if (rows.has(name)) throw new Error('Duplicate notice for ' + name)
    if (runtime.includes(match[0]) && !Object.hasOwn(reviewed.rows, name)) {
      throw new Error('Unreviewed embedded notice for ' + name)
    }
    rows.set(name, { license, records, line: match[0] })
  }
  for (const [name, expected] of Object.entries(reviewed.rows)) {
    const row = rows.get(name)
    if (!row || !runtime.includes(row.line) || digest(row.line, ...row.records) !== expected) {
      throw new Error('Review embedded notice for ' + name)
    }
  }
  const roots = new Set([
    'electron', 'rolldown', 'electron-vite', 'vite', 'hachure-fill',
    'path-data-parser', 'points-on-curve', 'points-on-path', 'internmap'
  ].map(name => 'node_modules/' + name))
  const embedded = new Set()
  for (const file of inputs) {
    const root = file.match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/u)?.[0]
    if (!root || file.split('/').includes('..')) throw new Error('Invalid package input')
    roots.add(root)
    for (const name of embeddedPackages(file)) embedded.add(name)
  }
  for (const root of roots) {
    const pkg = JSON.parse(read(join(root, 'package.json')))
    const key = pkg.name + '@' + pkg.version
    const row = rows.get(key)
    if (!row || (pkg.license && row.license !== pkg.license)) throw new Error('Review license for ' + key)
    const files = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isFile() && isNoticeFile(entry.name))
      // Cytoscape's copyright year updater is a script, not a notice.
      .filter(entry => !(pkg.name === 'cytoscape' && entry.name === 'license-update.mjs'))
      .map(entry => entry.name)
    if (!files.length) throw new Error('No license found for ' + key)
    for (const file of files) {
      let body = read(join(root, file))
      // Vite's remaining notices apply to the build tool's own dependency bundle.
      if (pkg.name === 'vite' && file === 'LICENSE.md') body = body.split('# Licenses of bundled dependencies')[0]
      if (!row.records.includes(normalized(body))) throw new Error('Missing or stale ' + file + ' for ' + key)
    }
  }
  for (const name of embedded) {
    if (!rows.has(name)) throw new Error('Review embedded license for ' + name)
  }
  return { rows: rows.size, texts: texts.size, packages: roots.size }
}
