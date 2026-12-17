// Run after building: node scripts/perf/send-feedback.cjs
const assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {execFile}=require('node:child_process')
const {promisify}=require('node:util')
const {setTimeout:delay}=require('node:timers/promises')
const title='LATENCY-SEND-FIXTURE', id='synthetic-send', count=30
async function main(){
  const tmp=fs.realpathSync(os.tmpdir())
  const scratch=fs.realpathSync(fs.mkdtempSync(path.join(tmp,'baton-send-feedback-')))
  assert.equal(path.dirname(scratch),tmp)
  assert.ok(path.basename(scratch).startsWith('baton-send-feedback-'))
  try {
  fs.writeFileSync(path.join(scratch,'jobs.json'), JSON.stringify([{
    id, mode:'auto',title,prompt:title,answer:'Previous sample response', repoPath:scratch,
    createdAt:1,finishedAt:2,status:'answered',branch:'',baseBranch:'main',worktreePath:'',subtasks:[]
  }]))
  fs.writeFileSync(path.join(scratch,'connections.json'),'[]')
  const env={...process.env,BATON_DATA_DIR:scratch}
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  await promisify(execFile)(require('electron'),[__filename,scratch],{env,windowsHide:true,timeout:75000})
  console.log(fs.readFileSync(path.join(scratch,'result.json'),'utf8'))
  } finally { fs.rmSync(scratch,{recursive:true,force:true,maxRetries:3,retryDelay:100}) }
}
function windowTest(){
  const {app,ipcMain,session}=require('electron')
  const handle=ipcMain.handle.bind(ipcMain)
  let attempts=0
  ipcMain.handle=(channel,fn)=>handle(channel, channel==='baton:followUp'?async ()=>{
    attempts++
    await delay(280)
    throw new Error('SYNTHETIC_QUEUE_REJECTION')
  }:fn)
  app.whenReady().then(()=>session.defaultSession.webRequest.onBeforeRequest({urls:['https://*/*','http://*/*']},(_e,done)=>done({cancel:true})))
  app.once('browser-window-created',(_e,win)=>win.webContents.once('did-finish-load',async()=>{
    const wc=win.webContents
    wc.setBackgroundThrottling(false)
    const js=(fn,...args)=>wc.executeJavaScript('('+fn.toString()+')(...'+JSON.stringify(args)+')')
    const until=async(fn,...args)=>{for(let n=0;n<320;n++){if(await js(fn,...args))return;await delay(24)}throw new Error('Timed out '+fn)}
    try{
      await until(t=>[...document.querySelectorAll('.task-title')].some(e=>e.firstChild?.textContent===t),title)
      await js(t=>[...document.querySelectorAll('.task-title')].find(e=>e.firstChild?.textContent===t).closest('button').click(),title)
      await until(()=>!!document.querySelector('textarea[aria-label="继续对话"]'))
      wc.debugger.attach('1.3')
      const values=[]
      for(let i=0;i<count;i++){
        const result=await js((i)=>{
          const el=document.querySelector('textarea[aria-label="继续对话"]')
          el.focus()
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,'Synthetic '+i)
          el.dispatchEvent(new InputEvent('input',{bubbles:true}))
          return el.value
        },i)
        assert.equal(result,'Synthetic '+i)
        const observation=js(()=>new Promise(resolve=>{
          const begin=()=>{
            window.batonClickAt=performance.now()
          }
          const input=document.querySelector('textarea[aria-label="继续对话"]')
          input.addEventListener('keydown',begin,{once:true})
          const observer=new MutationObserver(()=>{
            const node=document.querySelector('[aria-label="消息发送进度"]')
            if(node&&window.batonClickAt!==undefined){
              clearTimeout(timeout)
              observer.disconnect()
              const elapsed=performance.now()-window.batonClickAt
              delete window.batonClickAt
              resolve(elapsed)
            }
          })
          const timeout=setTimeout(()=>{observer.disconnect();input.removeEventListener('keydown',begin);resolve(-1)},2500)
          observer.observe(document.querySelector('main'),{childList:true,subtree:true,characterData:true})
        }))
        // Arm the observer in the renderer before delivering a native Enter.
        await delay(20)
        await wc.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13})
        await wc.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13})
        const ms=await observation
        assert.ok(ms>=0,'No sending progress')
        values.push(ms)
        await until(()=>document.body.textContent.includes('SYNTHETIC_QUEUE_REJECTION')&&!document.querySelector('[aria-label="消息发送进度"]')&&!document.querySelector('textarea[aria-label="继续对话"]').readOnly)
        assert.equal(await js(()=>document.querySelector('textarea[aria-label="继续对话"]').value),'Synthetic '+i)
      }
      assert.equal(attempts,count)
      values.sort((a,b)=>a-b)
      const out={electron:process.versions.electron,trials:count,feedbackP50Ms:values[Math.ceil(count*.5)-1],feedbackP95Ms:values[Math.ceil(count*.95)-1],delayBeforeRejectMs:280}
      fs.writeFileSync(path.join(process.argv[2],'result.json'),JSON.stringify(out))
      app.quit()
    }catch(e){console.error(e);app.exit(1)}
  }))
  require(path.resolve('out/main/index.js'))
}
if(process.versions.electron)windowTest()
else main().catch(e=>{console.error(e.stdout||'',e.stderr||'',e.message);process.exitCode=1})
