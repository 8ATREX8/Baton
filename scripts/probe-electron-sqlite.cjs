// Run node scripts/probe-electron-sqlite.cjs to launch the installed Electron.
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { isMainThread, parentPort, Worker, workerData } = require('node:worker_threads')
const { setImmediate: nextTurn } = require('node:timers/promises')

async function probe(file) {
  const warnings = []
  const onWarning = warning => warnings.push({ name: warning.name, message: warning.message })
  process.on('warning', onWarning)
  const report = { electron: process.versions.electron, node: process.versions.node, warnings }
  let db
  try {
    const { DatabaseSync } = require('node:sqlite')
    db = new DatabaseSync(file)
    report.journalMode = db.prepare('PRAGMA journal_mode=WAL').get().journal_mode
    db.exec('PRAGMA synchronous=FULL')
    report.synchronous = db.prepare('PRAGMA synchronous').get().synchronous
    assert.equal(report.journalMode, 'wal')
    assert.equal(report.synchronous, 2)
    db.exec("BEGIN; CREATE TABLE probe(value TEXT); INSERT INTO probe VALUES('committed'); COMMIT")
    db.close()
    db = undefined
    db = new DatabaseSync(file)
    report.reopenedValue = db.prepare('SELECT value FROM probe').get().value
    assert.equal(report.reopenedValue, 'committed')
    report.ok = true
  } catch (err) {
    report.ok = false
    report.error = String(err)
  } finally {
    db?.close()
    await nextTurn()
    process.off('warning', onWarning)
  }
  return report
}

if (!process.versions.electron && isMainThread) {
  // The launcher only owns the temporary profile. Both probes execute inside Electron.
  const dir = mkdtempSync(join(tmpdir(), 'baton-sqlite-probe-'))
  try {
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const run = require('node:child_process').spawnSync(require('electron'), [__filename, dir], { stdio: 'inherit', env })
    if (run.error) throw run.error
    process.exitCode = run.status ?? 1
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
} else if (!isMainThread) {
  probe(workerData).then(result => parentPort.postMessage(result))
} else {
  if (!process.versions.electron || process.type !== 'browser') throw new Error('Run this probe in the installed Electron main process')
  const { app } = require('electron')
  const dir = process.argv[2]
  if (!dir) throw new Error('Use node scripts/probe-electron-sqlite.cjs to create the disposable profile')
  app.setPath('userData', dir)
  app.whenReady().then(async () => {
    const main = await probe(join(dir, 'main.db'))
    const worker = await new Promise((resolve, reject) => {
      const thread = new Worker(__filename, { workerData: join(dir, 'worker.db') })
      let result
      thread.once('message', message => { result = message })
      thread.once('error', reject)
      thread.once('exit', code => code === 0 && result ? resolve(result) : reject(new Error('Worker exit ' + code)))
    }).catch(err => ({ ok: false, error: String(err) }))
    console.log(JSON.stringify({ main, worker }, null, 2))
    app.exit(main.ok && worker.ok ? 0 : 1)
  }).catch(err => { console.error(err); app.exit(1) })
}
