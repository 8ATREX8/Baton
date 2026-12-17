// Run after npm run build. Every boot loads the production main, preload and renderer.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { execFileSync, spawn } = require('node:child_process')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const bundle = join(__dirname, '../out/main/index.js')
const seat = model => ({ agent: 'local', model })
const first = seat('first-opinion'), second = seat('missing-opinion'), leader = seat('chair')
const attachmentText = '附件首行\r\n末行 🧪\n'
const fullText = '这是合成记录，包含中文和 emoji 🧪。\r\n'.repeat(280) + '全文末尾-84179'
const retryAnswer = { recommendation: '补答-4185', reasoning: '本地验证', confidence: 4 }
const conclusion = { decision: '恢复完成-8294', agreement: '同意', dissent: '无', nextSteps: [] }
const streams = ['chat-root', 'chat-turn', 'discussion', 'discussion-p1', 'discussion-p2', 'reviewed-task']

function seed(scratch, profile, url) {
  const repo = join(scratch, 'project')
  fs.mkdirSync(repo)
  const git = (...args) => execFileSync('git', args, {cwd: repo, encoding: 'utf8', windowsHide: true}).trim()
  git('init', '-q', '-b', 'main')
  fs.writeFileSync(join(repo, 'README.md'), 'Original discussion snapshot\n')
  git('add', 'README.md')
  git('-c', 'user.name=Baton Probe', '-c', 'user.email=probe@example.invalid', 'commit', '-qm', 'Fixture')
  const commit = git('rev-parse', 'HEAD')
  const options = [first, second, leader].map(ref => ({id:ref.model, label:ref.model, enabled:true, level:'single'}))
  const connection = {id:'local', name:'Local fixture', provider:'local', protocol:'openai-api', baseUrl:url,
    billing:'local', tierCount:1, models:options}
  const base = {repoPath:repo, repoRoot:repo, worktreePath:'', branch:'', baseBranch:'main', subtasks:[],
    connectionSnapshot:{local:{name:connection.name, provider:connection.provider,
      models:Object.fromEntries(options.map(m => [m.id, m.label]))}}}
  const opinion = {ref:first, streamId:'discussion-p1', status:'done', recommendation:'原答-7194',
    reasoning:fullText, confidence:5, startedAt:30, finishedAt:40, usage:{inputTokens:13, outputTokens:8}}
  const jobs = [
    {...base, id:'chat-root', mode:'manual', manual:first, manualChat:true, title:'旧聊天', prompt:'第一轮问题', answer:fullText,
      status:'answered', createdAt:1, finishedAt:2},
    {...base, id:'chat-turn', conversationId:'chat-root', mode:'manual', manual:first, manualChat:true, title:'第二轮',
      prompt:'查看附件', answer:'已收到附件', status:'answered', createdAt:3, finishedAt:4,
      attachments:[{id:'1', name:'证据.txt', kind:'file', mimeType:'text/plain', size:Buffer.byteLength(attachmentText)}]},
    {...base, id:'reviewed', mode:'auto', title:'历史评审', prompt:'修正文档', createdAt:5, finishedAt:9, status:'merged',
      subtasks:[{id:'reviewed-task', key:'task', title:'文档', prompt:'修改文档', type:'docs', difficulty:1,
        acceptance:'文档已更新', dependsOn:[], ladder:[first], status:'passed',
        attempts:[{n:1, ref:first, startedAt:5, finishedAt:8, result:'passed', phase:'integrated', candidateRevision:commit,
          usage:{inputTokens:19,outputTokens:10}, reviews:[{ref:leader, pass:true, feedback:'已核对', usage:{inputTokens:8,outputTokens:1}}]}]}],
      finalReview:{ref:leader, verdict:'pass', issues:[], summary:'最终评审完成'}},
    {...base, id:'discussion', mode:'consensus', title:'中断的讨论', prompt:'请各自作答', leader, createdAt:10,
      startedAt:12, status:'running', consensus:{snapshotCommit:commit, opinions:[opinion,
        {ref:second, streamId:'discussion-p2', status:'running', startedAt:31, usage:{inputTokens:2, outputTokens:0}}]}}
  ]
  const events = Object.fromEntries(streams.map(taskId => [taskId, [
    {taskId, ts:4, event:{kind:'phase',text:'旧版本第一行'}},
    {taskId, sequence:1, ts:6, event:{kind:'text',text:fullText}}
  ]]))
  fs.mkdirSync(join(profile,'events'), {recursive:true})
  fs.mkdirSync(join(profile,'attachments/chat-root/chat-turn'), {recursive:true})
  fs.writeFileSync(join(profile,'connections.json'), JSON.stringify([{connection}]))
  const legacy = {'jobs.json': JSON.stringify(jobs, null, 2), 'attachments/chat-root/chat-turn/1':attachmentText}
  for (const [id, rows] of Object.entries(events)) legacy['events/' + id + '.jsonl'] = rows.map(r => JSON.stringify(r)).join('\r\n') + '\r\n'
  for (const [name, body] of Object.entries(legacy)) fs.writeFileSync(join(profile,name), body)
  return {jobs, events, legacy}
}

// Run only inside the isolated Electron child. All application actions cross the ordinary preload API.
async function bootElectron(phase, scratch) {
  const { app, session } = require('electron')
  const report = join(scratch, phase + '.json')
  app.whenReady().then(() => {
    // No leaderboard or external service is needed. Node's model adapter uses our loopback-only connection.
    session.defaultSession.webRequest.onBeforeRequest({urls:['https://*/*', 'http://*/*']}, (_details, done) => done({cancel:true}))
  })
  app.once('browser-window-created', (_event, win) => {
    win.hide()
    win.webContents.once('did-finish-load', async () => {
      try {
        const invoke = (method, ...args) => win.webContents.executeJavaScript(
          'window.baton[' + JSON.stringify(method) + '](...' + JSON.stringify(args) + ')')
        const started = await invoke('listJobs')
        if (phase === 'migrate') await invoke('renameConversation', 'chat-root', '重启仍在-5639')
        let streamTraffic
        if (phase === 'interrupt') {
          const observed = 'discussion-p2'
          const before = (await invoke('getEvents',observed)).length
          const chairBefore = (await invoke('getEvents','discussion')).length
          const batches = []
          const send = win.webContents.send.bind(win.webContents)
          win.webContents.send = (channel, ...args) => {
            if (channel === 'baton:taskEventBatch') batches.push(args[0])
            return send(channel, ...args)
          }
          await win.webContents.executeJavaScript(`
            window.probeEvents = []
            window.probeOff = window.baton.onStreamEvents("discussion-p2", rows => window.probeEvents.push(...rows))
            void 0
          `)
          await invoke('retryDiscussion', 'discussion', 'discussion-p2')
          // The loopback server holds the chair's network request until this real Baton process closes.
          const arrived = join(scratch,'synthesis-started')
          const end = Date.now() + 30_000
          while (!fs.existsSync(arrived) && Date.now() < end) {
            const task = (await invoke('listJobs')).find(j => j.id === 'discussion')
            assert.notEqual(task.status, 'failed', task.error)
            await delay(40)
          }
          assert.ok(fs.existsSync(arrived), '讨论汇总未启动')
          const saved = (await invoke('getEvents',observed)).slice(before)
          const hiddenCount = (await invoke('getEvents','discussion')).length - chairBefore
          assert.ok(saved.length > 0 && hiddenCount > 0, '试点需要同时产生已订阅和后台日志')
          const deliveryDeadline = Date.now() + 5000
          while (await win.webContents.executeJavaScript('window.probeEvents.length') < saved.length && Date.now() < deliveryDeadline)
            await delay(20)
          const received = await win.webContents.executeJavaScript('window.probeOff(); window.probeEvents')
          // The stored JSON omits optional undefined properties (for example usage.costUsd).
          assert.deepEqual(JSON.parse(JSON.stringify(received)),saved)
          assert.deepEqual(JSON.parse(JSON.stringify(batches.flat())),saved)
          streamTraffic = { visibleRows:received.length, batches:batches.length, hiddenRowsOnDisk:hiddenCount, hiddenRowsSent:0 }
        }
        if (phase === 'resume') {
          await invoke('retryDiscussion', 'discussion')
          const end = Date.now() + 30_000
          let task
          do {
            task = (await invoke('listJobs')).find(j => j.id === 'discussion')
            if (task.status === 'answered' || task.status === 'failed') break
            await delay(40)
          } while (Date.now() < end)
          assert.equal(task.status, 'answered', task.error ?? '讨论超时')
        }
        const events = Object.fromEntries(await Promise.all(streams.map(async id => [id, await invoke('getEvents', id)])))
        const attachment = Array.from(await invoke('readAttachment', 'chat-turn', '1'))
        fs.writeFileSync(report, JSON.stringify({pid:process.pid, version:process.versions.electron, started,
          ended:await invoke('listJobs'), events, attachment, streamTraffic}))
        app.quit()
      } catch (error) {
        fs.writeFileSync(report, JSON.stringify({error:error.stack}))
        app.exit(1)
      }
    })
  })
  require(bundle)
}

async function launch(phase, scratch, profile) {
  const env = {...process.env, BATON_DATA_DIR:profile}
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  const child = spawn(require('electron'), [__filename, phase, scratch], {env, windowsHide:true, stdio:['ignore','ignore','pipe']})
  let stderr = ''
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-3000) })
  const timeout = setTimeout(() => child.kill(), 60_000)
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  }).finally(() => clearTimeout(timeout))
  const output = join(scratch, phase + '.json')
  const result = fs.existsSync(output) && JSON.parse(fs.readFileSync(output,'utf8'))
  assert.ok(result && !result.error && code === 0, phase + ': ' + (result?.error || stderr || 'Electron did not report'))
  return result
}

async function main() {
  assert.ok(fs.existsSync(bundle), 'Build Baton first with npm run build')
  const scratch = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()),'baton-sqlite-restart-'))
  const profile = join(scratch, 'profile'), calls = []
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions')
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      const role = body.response_format.json_schema.schema.properties.decision ? 'synthesis' : 'opinion'
      calls.push([role,body.model])
      if (role === 'synthesis') {
        assert.match(raw, /原答-7194/)
        assert.match(raw, /补答-4185/)
        if (calls.filter(([kind]) => kind === 'synthesis').length === 1) {
          fs.writeFileSync(join(scratch,'synthesis-started'), '')
          return
        }
      }
      res.setHeader('Content-Type','application/json')
      res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(role === 'opinion' ? retryAnswer : conclusion)}}],
        usage:{prompt_tokens:7, completion_tokens:2}}))
    } catch (error) {
      res.writeHead(400)
      res.end(JSON.stringify({error:{message:error.message}}))
    }
  })
  try {
    await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve))
    const {jobs,events,legacy} = seed(scratch, profile, 'http://127.0.0.1:' + server.address().port + '/v1')
    const migrated = await launch('migrate',scratch,profile)
    assert.deepEqual(calls, [])
    assert.equal(migrated.started.length,jobs.length)
    for (const original of jobs.slice(0,3)) assert.deepEqual(migrated.started.find(j=>j.id===original.id),original)
    const recovered = migrated.started.find(j=>j.id==='discussion')
    assert.equal(recovered.failureCode, 'interrupted')
    assert.equal(recovered.consensus.opinions[1].status,'error')
    assert.deepEqual(recovered.consensus.opinions[0], jobs[3].consensus.opinions[0])
    assert.deepEqual(migrated.events,events)
    const dbHeader = fs.readFileSync(join(profile,'baton.sqlite')).subarray(0,16).toString()
    assert.equal(dbHeader, 'SQLite format 3\0')
    const interrupted = await launch('interrupt',scratch,profile)
    assert.deepEqual(interrupted.started,migrated.ended)
    assert.equal(interrupted.started.find(j=>j.id==='chat-root').title,'重启仍在-5639')
    const expectedCalls = [['opinion',second.model], ['synthesis',leader.model]]
    assert.deepEqual(calls,expectedCalls)
    const atClose = interrupted.ended.find(j=>j.id==='discussion')
    assert.equal(atClose.status,'running')
    assert.deepEqual(atClose.consensus.opinions.map(o=>o.status), ['done','done'])
    const resumed = await launch('resume',scratch,profile)
    const afterRestart = resumed.started.find(j=>j.id==='discussion')
    assert.equal(afterRestart.status,'failed')
    assert.deepEqual(afterRestart.consensus.opinions,atClose.consensus.opinions)
    assert.equal(afterRestart.consensus.needsSynthesis,true)
    expectedCalls.push(['synthesis',leader.model])
    assert.deepEqual(calls,expectedCalls)
    const finished = resumed.ended.find(j=>j.id==='discussion')
    assert.equal(finished.consensus.snapshotCommit, jobs[3].consensus.snapshotCommit)
    assert.deepEqual(finished.consensus.opinions[0],recovered.consensus.opinions[0])
    assert.deepEqual(finished.consensus.previousCalls[0].usage,{inputTokens:2,outputTokens:0})
    assert.deepEqual(finished.consensus.synthesis,conclusion)
    for (const id of streams) assert.deepEqual(resumed.events[id].slice(0,events[id].length),events[id])
    assert.ok(resumed.events['discussion-p2'].length > events['discussion-p2'].length)
    const reopened = await launch('readback',scratch,profile)
    assert.deepEqual(reopened.started,resumed.ended)
    assert.deepEqual(reopened.events,resumed.events)
    assert.deepEqual(calls,expectedCalls)
    const boots = [migrated,interrupted,resumed,reopened]
    assert.equal(new Set(boots.map(boot=>boot.pid)).size, boots.length)
    for (const boot of boots) assert.deepEqual(Buffer.from(boot.attachment),Buffer.from(attachmentText))
    for (const [name,body] of Object.entries(legacy)) assert.deepEqual(fs.readFileSync(join(profile,name)),Buffer.from(body),name)
    console.log(JSON.stringify({electron:migrated.version, boots:boots.map(boot=>boot.pid),
      jobs:jobs.length, eventStreams:streams.length, legacyEvents:Object.values(events).flat().length,
      unchangedLegacyFiles:Object.keys(legacy).length, attachmentBytes:Buffer.byteLength(attachmentText), calls,
      streamTraffic:interrupted.streamTraffic, finalStatus:finished.status}))
  } finally {
    server.closeAllConnections()
    server.close()
    fs.rmSync(scratch,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  }
}

if (process.versions.electron) bootElectron(process.argv[2],process.argv[3]).catch(error => {
  console.error(error)
  require('electron').app.exit(1)
})
else main().catch(error => { console.error(error); process.exitCode = 1 })
