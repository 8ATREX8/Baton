import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT_DOCS = ['README.md', 'README.en.md', 'SECURITY.md', 'CONTRIBUTING.md', 'THIRD_PARTY_NOTICES.md']
const REQUIRED_DOCS = ['LICENSE', ...ROOT_DOCS]
const HOME = '/' + 'home/'
const WIN = 'C:/' + 'Users/'
// Match complete synthetic paths in the indicated fixtures, never the rest of the file.
const FIXTURE_PATHS = new Map([
  ['src/main/windowNavigation.test.ts', { values: [WIN + 'test/private.html'], reason: 'Synthetic local navigation target' }],
  ['src/shared/markdown.test.ts', { values: [WIN + 'a.png'], reason: 'Synthetic blocked remote-image target' }],
  ['src/shared/titles.test.ts', { values: [HOME + 'me/repo，看下测试'], reason: 'Synthetic path and prompt used to test title generation' }],
  ['src/shared/answer.test.ts', { values: [WIN + 'a b/开发日志.md'], reason: 'Synthetic link containing a space' }],
  ['src/renderer/src/fileReferences.test.ts', {
    values: [WIN + 'me/AppData/Roaming/baton/worktrees/shop-1a2b/261121-abc',
      WIN + 'me/AppData/Roaming/baton/worktrees/shop-1a2b/261121-abc/src/store.ts',
      WIN + 'other/AppData/Roaming/baton/worktrees/x-1/261120-p1-a1/docs/a.md'],
    reason: 'Synthetic paths used to check worktree-relative file references'
  }],
  ['src/renderer/src/projects.test.tsx', {
    values: [WIN + 'me/AppData/Local/Temp/claude/example-long-dir/scratchpad/accept/projects/shop',
      HOME + 'me/code/site/', HOME + 'me/code'],
    reason: 'Synthetic paths used to render project labels'
  }]
])

// Only the literal addresses used in offline SSRF checks are allowed.
const TEST_NETWORKS = new Map([
  ['src/main/core/webSnapshot.ts', ['10.' + '0.0.0', '100.' + '64.0.0', '172.' + '16.0.0', '192.' + '168.0.0']],
  ['src/main/core/webSnapshot.test.ts', ['10.' + '1.2.3', '10.' + '0.0.1', '192.' + '168.1.1', '172.' + '31.0.1']],
  ['src/main/core/webSearch.test.ts', ['10.' + '3.0.1', '10.' + '0.0.9', '192.' + '168.1.3']]
])

const PATTERNS = [
  ['private network', /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b/g],
  ['private host', /(?:(?:^|(?<=[:/'"\x60]))[\w-]+\.local\b(?=$|[:/'"\x60])|:8{4}\b|\b[\w.-]+\.ts\.net\b)/gi],
  ['internal workspace', /(?:[a-z]:[\\/]+app[\\/]+|baton[ -](?:develop|dev)\b|\bor[c]a\b|\be\d{2,3}pro\b|\b\w+notaserious\b|\b[\w.-]+@baton\b(?!\.invalid))/gi],
  ['credential', /(?:\bBearer\s+[a-z0-9._~+/-]{12,}|\bcookie:\s*[\w-]+=[^\s'";]+|(?:api[_-]?key|password|secret|access[_-]?token|token)["']?\s*[:=]\s*["'][\w.+/=-]{12,}["']|SHA256:[A-Za-z0-9+/]{43})/gi],
  ['personal email', /\b[\w.+-]+@(?:gmail|outlook|hotmail|icloud|qq|163|protonmail)\.[a-z.]+\b/gi],
  ['local absolute path', /(?:(?<![A-Za-z0-9_])[a-z]:[\\/]+Users[\\/]+|(?<![A-Za-z0-9_.\\-])(?<!https:\/)(?<!http:\/)\/(?:Users|home)\/)[^\s"'`<>,;，。；()[\]{}]+/gi],
  ['API secret key', /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{14,}/g],
  ['GitHub token', /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ['AWS access key', /(?<![A-Za-z0-9_])AKIA[0-9A-Z]{16}(?![A-Za-z0-9_])/g],
  ['Google API key', /(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{20,}/g],
  ['Slack token', /(?<![A-Za-z0-9_])xox[baprs]-[0-9A-Za-z-]{10,}/g],
  ['private key block', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g]
]

function isFixture(file, line, match) {
  const known = FIXTURE_PATHS.get(file)?.values
  if (!known) return false
  // A quoted or bracketed fixture must match through its closing delimiter.
  const closer = { '<': '>', "'": "'", '"': '"' }[line[match.index - 1]]
  const end = closer ? line.indexOf(closer, match.index) : -1
  const value = end === -1 ? match[0] : line.slice(match.index, end)
  return known.includes(value.replace(/[\\/]+/g, '/'))
}

export function findLeaks(file, contents) {
  const issues = []
  for (const [index, line] of contents.split(/\r?\n/).entries()) {
    for (const [kind, pattern] of PATTERNS) {
      for (const match of line.matchAll(pattern)) {
        if (kind === 'private network' && TEST_NETWORKS.get(file)?.includes(match[0]) &&
          line[match.index + match[0].length] !== ':') continue
        if (kind === 'local absolute path' && isFixture(file, line, match)) continue
        issues.push({ file, line: index + 1, column: match.index + 1, kind })
      }
    }
  }
  return issues
}

function markdownLines(contents) {
  let fence
  return contents.replace(/<!--[\s\S]*?-->/g, comment => comment.replace(/[^\n]/g, ' ')).split(/\r?\n/).map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined
      return ''
    }
    if (!marker) return line
    fence = marker
    return ''
  })
}

export function markdownLinks(contents) {
  const links = []
  for (const [index, source] of markdownLines(contents).entries()) {
    const line = source.replace(/(`+).*?\1/g, '')
    const inline = /(?<!\\)\]\(\s*(?:<([^>\n]+)>|([^\s()]+(?:\([^\s()]*\)[^\s()]*)*))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g
    const reference = /^ {0,3}\[[^\]]+\]:[ \t]*(?:<([^>]+)>|(\S+))/
    for (const match of line.matchAll(inline)) links.push({ target: match[1] ?? match[2], line: index + 1 })
    const match = reference.exec(line)
    if (match) links.push({ target: match[1] ?? match[2], line: index + 1 })
  }
  return links
}

function markdownAnchors(contents) {
  const anchors = new Set()
  const lines = markdownLines(contents)
  for (const [index, line] of lines.entries()) {
    for (const match of line.matchAll(/<[A-Za-z][^>]*\s(?:id|name)=["']([^"']+)["'][^>]*>/g)) anchors.add(match[1])
    const heading = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line)?.[1] ??
      (/^ {0,3}(?:=+|-+)[ \t]*$/.test(lines[index + 1] ?? '') ? line.trim() : '')
    if (!heading) continue
    const slug = heading.toLowerCase().replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, '').replace(/\s/g, '-')
    let anchor = slug
    for (let duplicate = 1; anchors.has(anchor); duplicate++) anchor = slug + '-' + duplicate
    anchors.add(anchor)
  }
  return anchors
}

function within(root, file) {
  const local = relative(root, file)
  return !isAbsolute(local) && !/^\.\.(?:[\\/]|$)/.test(local)
}

export function checkRootDocs(root) {
  const issues = []
  const documents = new Map()
  for (const file of REQUIRED_DOCS) {
    try {
      const path = realpathSync(join(root, file))
      if (within(root, path) && statSync(path).isFile()) {
        const contents = readFileSync(path, 'utf8')
        if (contents.trim()) {
          documents.set(file, contents)
          continue
        }
      }
    } catch { /* Report unreadable files along with missing and empty documents. */ }
    issues.push({ file, kind: 'required root document is missing, empty or unreadable' })
  }
  for (const file of ROOT_DOCS) {
    const contents = documents.get(file)
    if (!contents) continue
    const expected = file === 'README.md' ? 'README.en.md' : file === 'README.en.md' ? 'README.md' : undefined
    let crossLinked = false
    for (const { target, line } of markdownLinks(contents)) {
      if (/^[a-z][a-z\d+.-]*:/i.test(target) || target.startsWith('//')) continue
      const [urlPath, fragment] = target.split('#', 2)
      try {
        const path = resolve(root, decodeURIComponent(urlPath.split('?')[0] || file).replace(/^\/+/, ''))
        if (!within(root, path)) throw new Error()
        const realPath = realpathSync(path)
        if (!within(root, realPath)) throw new Error()
        if (fragment && /\.md$/i.test(realPath) && !markdownAnchors(readFileSync(realPath, 'utf8')).has(decodeURIComponent(fragment))) throw new Error()
        if (expected && path === join(root, expected)) crossLinked = true
      } catch { issues.push({ file, line, kind: 'broken relative Markdown link' }) }
    }
    if (expected && !crossLinked) issues.push({ file, kind: 'missing link to ' + expected })
  }
  return issues
}

function trackedFiles(root) {
  return execFileSync('git', ['ls-files', '-z', '--cached'], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split('\0').filter(Boolean)
}

function readTrackedText(path) {
  if (lstatSync(path).isSymbolicLink()) return readlinkSync(path)
  const bytes = readFileSync(path)
  // Respect Unicode BOMs and scan binary data for ASCII credentials.
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: true }).decode(bytes)
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be', { fatal: true }).decode(bytes)
    if (bytes.includes(0)) return bytes.toString('latin1')
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch { return bytes.toString('latin1') }
}

export function scanRepository(root, { listFiles = trackedFiles } = {}) {
  root = realpathSync(root)
  const issues = checkRootDocs(root)
  for (const file of new Set(listFiles(root))) {
    if (/(?:^|\/)(?:node_modules|release|out|dist|docs\/handoffs)\//i.test(file))
      issues.push({ file, kind: 'unexpected tracked directory' })
    issues.push(...findLeaks(file, file))
    const path = resolve(root, file)
    try {
      if (!within(root, path)) throw new Error()
      const contents = readTrackedText(path)
      if (contents !== undefined) issues.push(...findLeaks(file, contents))
    } catch (error) {
      issues.push({ file, kind: 'could not scan tracked file' })
    }
  }
  return issues
}

export function parseArguments(args) {
  const options = { root: process.cwd(), strict: true }
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--strict') options.strict = true
    else if (args[index] === '--root' && args[index + 1] && !args[index + 1].startsWith('--')) options.root = args[++index]
    else throw new Error('Usage: node scripts/check-oss-hygiene.mjs [--strict] [--root <dir>]')
  }
  return options
}

export function runCli(args, { log = console.log, error = console.error, listFiles } = {}) {
  let options
  try { options = parseArguments(args) } catch (err) { error(err.message); return 2 }
  let issues
  try { issues = scanRepository(options.root, { listFiles }) }
  catch { error('OSS hygiene could not read the Git working tree'); return 2 }
  for (const issue of issues) {
    const location = [issue.file, issue.line, issue.column].filter(value => value !== undefined).join(':')
    error(location + ': ' + issue.kind)
  }
  if (issues.length) return 1
  log('OSS hygiene passed (all tracked files)')
  return 0
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = runCli(process.argv.slice(2))
}
