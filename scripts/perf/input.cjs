// Windows production probe: node scripts/perf/input.cjs [built checkout] [trials] [input|stream]

const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const {execFileSync,spawnSync} = require('node:child_process')
const {setTimeout:delay} = require('node:timers/promises')
const title = 'BATON PERFORMANCE SAMPLE'
const corpus = 'row ' + '*sample* and **bold**'.repeat(10) + '\n\n' + String.fromCharCode(96).repeat(3) + 'ts\nconst value = 42\nconsole.log(value)\n' + String.fromCharCode(96).repeat(3) + '\n\n'
function distribution(values) {
  const s = values.toSorted((a,b)=>a-b)
  return {n:s.length,p50:+s[Math.ceil(s.length*.5)-1].toFixed(2),p95:+s[Math.ceil(s.length*.95)-1].toFixed(2)}
}
function seed(root) {
  const profile = path.join(root,'profile'); fs.mkdirSync(profile)
  const now = Date.now()
  const jobs = Array.from({length:1600},(_,i)=>{
    const id = 'perf-'+i
    return {id,conversationId:id,title:i?('History '+i):title,prompt:'Fixture prompt '+i,answer:i?'Small answer.':corpus.repeat(105)+'\nPERF-ANSWER-END',
      repoPath:path.join(root,'synthetic-project'),createdAt:now-i*60000,startedAt:now-i*60000,finishedAt:now-i*60000+1,
      mode:'manual',manualChat:true,manual:{agent:'codex',model:'gpt-6.2-sol'},permissionMode:'plan',subtasks:[],status:'answered'}
  })
  fs.writeFileSync(path.join(profile,'jobs.json'), JSON.stringify(jobs))
  fs.writeFileSync(path.join(profile,'connections.json'),'[]')
  return profile
}
async function child(root,build,mode) {
  const {app,session,ipcMain}=require('electron')
  if(mode==='stream'){
    const handle=ipcMain.handle.bind(ipcMain)
    ipcMain.handle=(channel,fn)=>handle(channel,async (...args)=>{
      const v=await fn(...args)
      if(channel!=='baton:syncJobs')return v
      return {...v,details:v.details.map(j=>j.id==='perf-0'?{...j,status:'running',finishedAt:undefined,answer:undefined}:j)}
    })
  }
  const tmp = path.join(root,'temp');fs.mkdirSync(tmp,{recursive:true});app.setPath('temp',tmp)
  app.whenReady().then(()=>session.defaultSession.webRequest.onBeforeRequest({urls:['https://*/*','http://*/*']},(_e,done)=>done({cancel:true})))
  const started=performance.now()
  app.once('browser-window-created',(_e,win)=>win.webContents.once('did-finish-load', async()=>{
    const wc=win.webContents; if(mode==='stream')wc.setBackgroundThrottling(false);
    const evaluate=(fn,...a)=>wc.executeJavaScript('('+fn.toString()+')(...'+JSON.stringify(a)+')')
    try {
      const until=async(f,...a)=>{for(let i=0;i<140;i++){if(await evaluate(f,...a))return;await delay(30)}throw Error('Timed out '+String(f))}
      await until(t=>[...document.querySelectorAll('.task-title')].some(e=>e.firstChild?.textContent===t),title)
      const readyMs=Math.round(performance.now()-started)
      await evaluate(t=>[...document.querySelectorAll('.task-title')].find(e=>e.firstChild?.textContent===t).closest('button').click(),title)
      if(mode==='stream'){
        const body=corpus.repeat(105)
        await until(()=>!!document.querySelector('main .turn-status'))
        wc.debugger.attach('1.3');const send=(m,a)=>wc.debugger.sendCommand(m,a);await send('Performance.enable')
        const render=async i=>{
          const marker='PERF-LIVE-'+i+'-END'
          wc.send('baton:taskEventBatch',[{taskId:'perf-0',ts:Date.now(),event:{kind:'chat_preview',preview:{body:body+'Growing '+('x'.repeat(i))+' '+marker}}}])
          const found=await evaluate(t=>new Promise(resolve=>{
            const root=document.querySelector('main')
            let timer
            const observer=new MutationObserver(check)
            function finish(v){observer.disconnect();clearTimeout(timer);resolve(v)}
            function check(){if(root.querySelector('.turn-answer')?.textContent.endsWith(t))finish(true)}
            observer.observe(root,{childList:true,subtree:true,characterData:true})
            timer=setTimeout(()=>finish(false),2500)
            check()
          }),marker)
          assert.equal(found,true,'stream frame missing '+marker)
        }
        await render(0)
        const metrics=async()=>Object.fromEntries((await send('Performance.getMetrics')).metrics.map(({name,value})=>[name,value]))
        const before=await metrics(), times=[]
        for(let i=1;i<=30;i++){const t=performance.now();await render(i);times.push(performance.now()-t)}
        const after=await metrics()
        assert.equal(await evaluate(()=>document.querySelectorAll('main .md code').length),105)
        fs.writeFileSync(path.join(root,'probe.json'),JSON.stringify({electron:process.versions.electron,readyMs,streamMs:distribution(times),scriptMs:+(1000*(after.ScriptDuration-before.ScriptDuration)).toFixed(2)}))
        wc.debugger.detach();app.quit();return
      }
      await until(()=>document.querySelector('main')?.textContent.includes('PERF-ANSWER-END')&&!!document.querySelector('main textarea'))
      await evaluate(()=>document.querySelector('main textarea').focus())
      wc.debugger.attach('1.3');const send=(m,a)=>wc.debugger.sendCommand(m,a)
      await send('Performance.enable')
      for(let i=0;i<8;i++)await send('Input.insertText',{text:'x'})
      await delay(400)
      const metrics=async()=>Object.fromEntries((await send('Performance.getMetrics')).metrics.map(({name,value})=>[name,value]))
      const before=await metrics()
      const times=[]
      for(let i=0;i<60;i++){
        const t=performance.now()
        await send('Input.insertText',{text:'x'})
        await until(n=>document.querySelector('main textarea').value.length===n,9+i)
        times.push(performance.now()-t)
      }
      const after=await metrics()
      assert.equal(await evaluate(()=>document.querySelector('main textarea').value),'x'.repeat(68))
      assert.equal(await evaluate(()=>document.querySelectorAll('main .md code').length),105)
      const cpu=+(1000*(after.ScriptDuration-before.ScriptDuration)).toFixed(2)
      fs.writeFileSync(path.join(root,'probe.json'),JSON.stringify({electron:process.versions.electron,readyMs,inputMs:distribution(times),scriptMs:cpu,layoutMs:+(1000*(after.LayoutDuration-before.LayoutDuration)).toFixed(2)}))
      wc.debugger.detach();app.quit()
    }catch(e){console.error(e);app.exit(1)}
  }))
  require(path.join(build,'out','main','index.js'))
}
async function main(){
  const build=path.resolve(process.argv[2]??process.cwd())
  const trials=Number(process.argv[3]??3), mode=process.argv[4]??'input'; const values=[]
  assert.ok(['input','stream'].includes(mode))
  assert.ok(Number.isSafeInteger(trials) && trials > 0 && trials <= 20)
  for(let i=0;i<trials;i++){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'baton-input-bench-'))
    const env={...process.env,BATON_DATA_DIR:seed(root)}; delete env.ELECTRON_RUN_AS_NODE;delete env.ELECTRON_RENDERER_URL
    const p=spawnSync(require('electron'),[__filename,root,build,mode],{env,windowsHide:true,timeout:50000,encoding:'utf8'})
    if(p.error||p.status!==0)throw Error(String(p.error??p.status)+' '+(p.stderr??''))
    values.push(JSON.parse(fs.readFileSync(path.join(root,'probe.json'),'utf8')))
    const real = fs.realpathSync(root)
    assert.equal(path.dirname(real), fs.realpathSync(os.tmpdir()))
    assert.ok(path.basename(real).startsWith('baton-input-bench-'))
    fs.rmSync(real,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  }
  console.log(JSON.stringify({harnessCommit:execFileSync('git',['rev-parse','--short','HEAD'],{encoding:'utf8'}).trim(),mode,rows:1600,codeBlocks:105,values}))
}
if(process.versions.electron)child(...process.argv.slice(2))
else main().catch(e=>{console.error(e);process.exitCode=1})
