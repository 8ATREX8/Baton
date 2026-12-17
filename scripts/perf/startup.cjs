// Run after building Baton. An optional checkout path measures an older production build.
const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { promisify } = require('node:util')

const selected = 'synthetic-0001'
const marker = 'BATON-SAVED-ANSWER-7849'
const title = '最近一轮合成对话'

async function measureWindow(profile, build, phase) {
  const { app, ipcMain, session } = require('electron')
  const { DatabaseSync } = require('node:sqlite')
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  const traces = []
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (channel, fn) => handle(channel, async (...args) => {
    const value = await fn(...args)
    if (channel === 'baton:listJobs' || channel === 'baton:syncJobs') {
      traces.push({channel, atMs:elapsed(), bytes:Buffer.byteLength(JSON.stringify(value)),
        summaries:value.summaries?.length ?? 0, details:(value.details ?? value).length})
    }
    return value
  })
  const report = {phase, electron:process.versions.electron}
  let release
  if (phase === 'contended' || phase === 'closeWhileRecovering') {
    // Hold a real writer transaction during the first import. The worker may wait, but the window can open.
    const db = new DatabaseSync(join(profile,'baton.sqlite'))
    db.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE')
    release = () => { db.exec('ROLLBACK'); db.close(); report.releaseMs = elapsed() }
  }
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest({urls:['https://*/*','http://*/*']}, (_request, done) => done({cancel:true}))
    if (release) setTimeout(release,1800)
  })
  app.once('browser-window-created', (_event, win) => {
    report.windowMs = elapsed()
    win.webContents.once('did-finish-load', async () => {
      const js = code => win.webContents.executeJavaScript(code)
      async function until(predicate) {
        const end = Date.now() + 15_000
        while (Date.now() < end) {
          if (await js(predicate)) return
          await delay(20)
        }
        throw new Error('Window did not reach ' + predicate)
      }
      try {
        report.documentMs = elapsed()
        report.incremental = await js('typeof window.baton.syncJobs === "function"')
        if (phase === 'closeWhileRecovering') {
          assert.equal(await js('document.querySelector(".startup-status")?.textContent'), '正在恢复聊天记录…')
          assert.equal(report.releaseMs, undefined)
          writeFileSync(join(profile,phase+'.json'),JSON.stringify(report))
          app.quit()
          return
        }
        if (phase === 'contended' && report.incremental) {
          assert.equal(await js('document.querySelector(".startup-status")?.textContent'), '正在恢复聊天记录…')
          assert.equal(await js('!!document.querySelector("textarea")'), false)
          assert.equal(report.releaseMs, undefined)
          // An existing client may call the old API as soon as the document loads.
          const reading = js('window.baton.getSettings()')
          await reading
          assert.ok(report.releaseMs !== undefined)
        }
        await until('!!document.querySelector(".task-item")')
        report.sidebarMs = elapsed()
        report.sidebarRows = await js('document.querySelectorAll(".task-item").length')
        report.bootstrap = traces.slice()
        if (phase === 'contended') {
          await js('Array.from(document.querySelectorAll(".task-item")).find(b=>b.textContent.includes(' +
            JSON.stringify(title) + ')).click()')
          // React persists the selection in its click handler or a later effect.
          await until('localStorage.getItem("baton.turn") === ' + JSON.stringify(selected))
        }
        await until('document.querySelector("main")?.textContent.includes(' + JSON.stringify(marker) + ')')
        report.answerMs = elapsed()
        report.reads = traces.slice()
        if (report.incremental) {
          assert.equal(traces.some(r => r.channel === 'baton:listJobs'),false)
          assert.equal(traces.reduce((n,r) => n + r.details,0),1)
          assert.ok(traces.some(r => r.summaries === 1000 && r.details === 0))
        }
        writeFileSync(join(profile,phase+'.json'),JSON.stringify(report))
        app.quit()
      } catch (error) { console.error(error); app.exit(1) }
    })
  })
  require(join(build,'out/main/index.js'))
}

async function main() {
  const build = resolve(process.argv[2] ?? process.cwd())
  const { makeJobs } = await import('./fixture.mjs')
  const rows = makeJobs([{agent:'codex',model:'a'},{agent:'claude',model:'b'},{agent:'codex',model:'c'}])
  Object.assign(rows[1], {createdAt:Math.max(...rows.map(r=>r.createdAt))+1,title,answer:marker})
  const dir = mkdtempSync(join(tmpdir(),'baton-startup-')), profile = join(dir,'profile')
  try {
    mkdirSync(profile)
    writeFileSync(join(profile,'connections.json'),'[]')
    writeFileSync(join(profile,'jobs.json'),JSON.stringify(rows))
    const env = {...process.env, BATON_DATA_DIR:profile}
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_RENDERER_URL
    const results = []
    for (const phase of ['contended','reopen']) {
      await promisify(execFile)(require('electron'), [__filename,profile,build,phase], {env,timeout:35000,windowsHide:true})
      results.push(JSON.parse(readFileSync(join(profile,phase+'.json'),'utf8')))
    }
    if (results[0].incremental) {
      const quitProfile = join(dir,'quit-during-import')
      mkdirSync(quitProfile)
      writeFileSync(join(quitProfile,'connections.json'),'[]')
      writeFileSync(join(quitProfile,'jobs.json'),JSON.stringify([{...rows[1],status:'queued',answer:undefined,startedAt:undefined,finishedAt:undefined}]))
      const phase = 'closeWhileRecovering'
      await promisify(execFile)(require('electron'),[__filename,quitProfile,build,phase],
        {env:{...env,BATON_DATA_DIR:quitProfile},timeout:35000,windowsHide:true})
      const { DatabaseSync } = require('node:sqlite')
      const saved = new DatabaseSync(join(quitProfile,'baton.sqlite'),{readOnly:true})
      try {
        const job = JSON.parse(saved.prepare('SELECT body FROM jobs WHERE id=?').get(selected).body)
        const events = saved.prepare('SELECT count(*) AS count FROM events').get().count
        assert.equal(job.status,'queued')
        assert.equal(job.startedAt,undefined)
        assert.equal(events,0)
        results.push({...JSON.parse(readFileSync(join(quitProfile,phase+'.json'),'utf8')),savedStatus:job.status,events})
      } finally { saved.close() }
    }
    console.log(JSON.stringify(results,null,2))
  } finally { rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}) }
}
if (process.versions.electron) measureWindow(...process.argv.slice(2)).catch(error => { console.error(error); require('electron').app.exit(1) })
else main().catch(error => { console.error(error); process.exitCode = 1 })
