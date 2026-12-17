// Used both by npm run build and by the portable Windows launcher (Electron in Node mode).
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const marker = 'out/.baton-build.json'
const entries = ['out/main/index.js', 'out/preload/index.js', 'out/renderer/index.html']

// Include names as well as bytes to detect added, renamed and deleted files, even after a ZIP extraction.
function digest(paths, excludeTests = false) {
  const hash = createHash('sha256')
  function visit(path) {
    if (excludeTests && /\.(test|spec)\.[^/]+$/.test(path)) return
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(path + '/' + name)
    } else {
      hash.update(path).update('\0').update(createHash('sha256').update(readFileSync(path)).digest())
    }
  }
  for (const path of paths.sort()) visit(path)
  return hash.digest('hex')
}

function inputs() {
  const config = readdirSync('.').filter(name => /^(?:package(?:-lock)?\.json|tsconfig(?:\..+)?\.json|electron\.vite\.config\.[^.]+|\.env(?:\.local|\.production(?:\.local)?)?)$/.test(name))
  return digest([...config, ...['src', 'scripts', 'resources', 'public'].filter(existsSync)], true)
}

function outputs() {
  return entries.every(existsSync) ? digest(['out/main', 'out/preload', 'out/renderer']) : undefined
}

function savedBuild() {
  try { return JSON.parse(readFileSync(marker, 'utf8')) } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return null
    throw err
  }
}

// Windows releases the named pipe even when the user closes the console mid-build.
async function windowsBuildLock() {
  const key = createHash('sha256').update(realpathSync('.').toLowerCase()).digest('hex')
  const pipe = '\\\\.\\pipe\\baton-build-' + key
  const server = createServer(socket => socket.end())
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(pipe, () => { server.off('error', reject); resolve() })
      })
      return server
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err
      server.removeAllListeners('listening')
      await delay(200)
    }
  }
}

function prepare() {
  const [option, ...rest] = process.argv.slice(2)
  const check = option === '--if-needed'
  const args = check || !option ? rest : [option, ...rest]
  const source = inputs()
  if (check) {
    const saved = savedBuild()
    if (saved?.version === 1 && saved.source === source && saved.output && saved.output === outputs()) return
    console.log('正在重新构建 Baton…')
  }
  rmSync(marker, { force: true })
  const cli = join('node_modules', 'electron-vite', 'bin', 'electron-vite.js')
  if (!existsSync(cli)) throw new Error('缺少构建工具。请在 Baton 目录运行 npm.cmd ci，或重新解压完整迁移包。')
  const build = spawnSync(process.execPath, [cli, 'build', ...args], { stdio: 'inherit', windowsHide: true })
  if (build.error) throw build.error
  if (build.status !== 0) throw new Error('Baton 构建失败，请查看上方构建输出。')
  // A custom build may use another mode, config or output directory.
  if (args.length) return
  const output = outputs()
  if (!output) throw new Error('构建缺少主进程、预加载或界面入口，请重新构建。')
  if (inputs() !== source) throw new Error('构建期间源码已更改，请再次启动 Baton。')
  const temp = marker + '.' + randomUUID()
  try {
    writeFileSync(temp, JSON.stringify({ version: 1, source, output }))
    renameSync(temp, marker)
  } finally { rmSync(temp, { force: true }) }
}

let lock
try {
  if (process.platform === 'win32') lock = await windowsBuildLock()
  prepare()
} catch (err) {
  console.error(err.message)
  process.exitCode = 1
} finally { lock?.close() }
