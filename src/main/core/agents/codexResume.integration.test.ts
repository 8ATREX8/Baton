import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, Usage } from '../../../shared/types'
import { runAgent } from './index'

const id = '019019b3-ecdc-7411-913d-fbc6442d7891'
const firstTotals = {inputTokens:2400,outputTokens:25,cacheReadTokens:206,cacheWriteTokens:0}

describe.runIf(process.platform === 'win32')('verified native Codex continuation', () => {
  let dir: string
  let bin: string
  let pkg: string
  let a: string
  let b: string

  beforeEach(async () => {
    const tmp = resolve('.tmp-test')
    await mkdir(tmp,{recursive:true})
    dir = await mkdtemp(join(tmp,'codex-session-'))
    bin = join(dir,'bin')
    pkg = join(bin,'node_modules','@openai','codex')
    a = join(dir,'A')
    b = join(dir,'B fresh')
    await Promise.all([mkdir(pkg,{recursive:true}), mkdir(a), mkdir(b)])
    await writeFile(join(bin,'codex.cmd'),'@exit /B 97')
    await writeFile(join(pkg,'package.json'),JSON.stringify({bin:{codex:'./cli.cjs'}}))
    await writeFile(join(pkg,'version.txt'),'codex-cli 0.170.0')
    await writeFile(join(pkg,'cli.cjs'),[
      "const fs = require('node:fs'), path = require('node:path')",
      "const argv = process.argv.slice(2)",
      "if (argv.includes('--version')) { console.log(fs.readFileSync(path.join(__dirname,'version.txt'),'utf8')); process.exit(0) }",
      "fs.writeFileSync('wire.json',JSON.stringify({argv,input:fs.readFileSync(0,'utf8')}))",
      "const scenario = fs.existsSync('scenario') ? fs.readFileSync('scenario','utf8') : 'valid'",
      "const id = " + JSON.stringify(id),
      "if (scenario === 'started') console.log(JSON.stringify({type:'turn.started'}))",
      "const missingId = scenario === 'other-id' ? '019019b3-ecdc-7411-913d-000000000000' : id",
      "if (scenario !== 'valid') {console.error('Error: thread/resume: thread/resume failed: no rollout found for thread id '+missingId+' (code -32600)'); process.exit(1)}",
      "if (argv.includes('resume') && fs.existsSync('early')) console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'unconfirmed preface'}}))",
      "console.log(JSON.stringify({type:'thread.started',thread_id:id}))",
      "console.log(JSON.stringify({type:'turn.started'}))",
      "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'synthetic reply'}}))",
      "const [input_tokens,output_tokens,cached_input_tokens,cache_write_input_tokens] = fs.existsSync('totals.json') ? JSON.parse(fs.readFileSync('totals.json','utf8')) : argv.includes('resume') ? [6000,57,620,0] : [2400,25,206,0]",
      "console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens,output_tokens,cached_input_tokens,cache_write_input_tokens}}))"
    ].join('\n'))
    vi.stubEnv('PATH',[bin,dirname(process.execPath)].join(delimiter))
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(dir,{recursive:true,force:true,maxRetries:3})
  })

  const send = (cwd: string, resumeSessionId?: string, resumeUsageBaseline?: Usage, onEvent: (event: AgentEvent) => void = ()=>{}) => runAgent({agent:'codex',model:'gpt-6.2-sol@high',cwd,
    permissionMode:'auto',prompt:'synthetic staged draft and failure feedback',signal:new AbortController().signal,
    resumeSessionId,resumeUsageBaseline,onEvent})

  it('streams a resumed chat only after the CLI confirms its thread ID', async () => {
    await writeFile(join(b,'early'),'fixture')
    const previews: string[] = [], events: AgentEvent[] = []
    const result = await runAgent({agent:'codex',model:'gpt-6.2-sol@high',cwd:b,nativeChat:true,readOnlyChat:true,
      permissionMode:'plan',resumeSessionId:id,resumeUsageBaseline:firstTotals,prompt:'new message',signal:new AbortController().signal,
      preview:d=>previews.push(d.text), onEvent:e=>events.push(e)})
    expect(result.ok).toBe(true)
    expect(previews).toContain('synthetic reply')
    expect(previews).not.toContain('unconfirmed preface')
    expect(events.filter(e=>e.kind==='text')).toEqual([{kind:'text',text:'synthetic reply'}])
  })

  it('captures native thread.started and resumes the exact ID with the original model, limits and new working directory', async () => {
    const first = await send(a)
    expect(first).toMatchObject({ok:true,sessionId:id,sessionUsageTotal:firstTotals})
    const events: AgentEvent[] = []
    const result = await send(b,first.sessionId,first.sessionUsageTotal,event=>events.push(event))
    const secondUsage = {inputTokens:3600,outputTokens:32,cacheReadTokens:414,cacheWriteTokens:0}
    expect(result).toMatchObject({ok:true,sessionId:id,usage:secondUsage,
      sessionUsageTotal:{inputTokens:6000,outputTokens:57,cacheReadTokens:620,cacheWriteTokens:0}})
    expect(events.filter(event=>event.kind==='usage')).toEqual([{kind:'usage',...secondUsage,costUsd:undefined}])
    const sent = JSON.parse(await readFile(join(b,'wire.json'),'utf8'))
    expect(sent.argv).toEqual(['exec','--sandbox','workspace-write','-c','sandbox_workspace_write.writable_roots=[]',
      '-c','sandbox_workspace_write.exclude_tmpdir_env_var=true','-c','sandbox_workspace_write.exclude_slash_tmp=true',
      '-C',b,'resume','--json','-m','gpt-6.2-sol','-c','model_reasoning_effort="high"','--skip-git-repo-check',id,'-'])
    expect(sent.input).toContain('synthetic staged draft and failure feedback')

    const c = join(dir,'C')
    await mkdir(c)
    await writeFile(join(c,'totals.json'),'[8000,72,620,100]')
    const third = await send(c,result.sessionId,result.sessionUsageTotal)
    expect(third).toMatchObject({ok:true,usage:{inputTokens:2000,outputTokens:15,cacheReadTokens:0,cacheWriteTokens:100}})
  })

  it.each(['missing','started','other-id'])('only permits replay of a confirmed missing ID before any model activity (%s)', async scenario => {
    await writeFile(join(b,'scenario'),scenario)
    const failed = await send(b,id,firstTotals)
    expect(failed.ok).toBe(false)
    expect(!!failed.resumeUnavailable).toBe(scenario==='missing')
  })

  it('uses the draft fallback without sending the payload through an unverified CLI version', async () => {
    await writeFile(join(pkg,'version.txt'),'codex-cli 0.169.0')
    expect(await send(b,id,firstTotals)).toMatchObject({ok:false,resumeUnavailable:true})
    await expect(readFile(join(b,'wire.json'))).rejects.toMatchObject({code:'ENOENT'})
  })

  it('keeps a missing or incomplete accounting baseline off the resume path before a model call', async () => {
    for (const baseline of [undefined,{inputTokens:2400}, {...firstTotals,cacheReadTokens:-1}]) {
      expect(await send(b,id,baseline)).toMatchObject({ok:false,resumeUnavailable:true})
      await expect(readFile(join(b,'wire.json'))).rejects.toMatchObject({code:'ENOENT'})
    }
  })

  it('records only known per-turn deltas and drops a regressed or incomplete total as a future baseline', async () => {
    await writeFile(join(b,'totals.json'),'[9,32,null,0]')
    const result = await send(b,id,firstTotals)
    expect(result).toMatchObject({ok:true,usage:{outputTokens:7,cacheWriteTokens:0,incompleteCost:true}})
    expect(result.usage?.inputTokens).toBeUndefined()
    expect(result.usage?.cacheReadTokens).toBeUndefined()
    expect(result.sessionUsageTotal).toBeUndefined()
  })
})
