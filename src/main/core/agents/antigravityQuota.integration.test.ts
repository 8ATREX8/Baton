import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { parseAntigravityQuota, readAntigravityQuota } from './antigravityQuota'
import { canReadQuota, readQuota } from './index'

// Representative fields of agy 1.5.12's built-in /usage envelope, with synthetic values.
const weekly = {id:'g-week',name:'Weekly Limit Remaining',window:'weekly',remaining_fraction:0.75,reset_time:'2026-11-26T06:41:48Z'}
const fiveHour = {id:'g-5h',name:'Five Hour Limit Remaining',window:'5h',remaining_fraction:0}
const report = {status:'SUCCESS',num_turns:0,usage:{total_tokens:0},command:{name:'usage',data:{groups:[
  {name:'Gemini Models',buckets:[weekly,fiveHour]},
  {name:'Claude and GPT models',buckets:[{...weekly,id:'other-week',remaining_fraction:1}]}
]}}}
let root: string
afterEach(async () => {
  vi.unstubAllEnvs()
  if (root) await rm(root, {recursive:true,force:true,maxRetries:3})
})

it('retains each independent pool and its window, converts remaining fraction once, and preserves reset time', () => {
  expect(parseAntigravityQuota(report)).toEqual([
    {name:'Gemini Models · Weekly Limit Remaining',scope:'Gemini Models',utilization:0.25,windowDurationMins:10080,resetsAt:Date.parse(weekly.reset_time)},
    {name:'Gemini Models · Five Hour Limit Remaining',scope:'Gemini Models',utilization:1,windowDurationMins:300},
    {name:'Claude and GPT models · Weekly Limit Remaining',scope:'Claude and GPT models',utilization:0,windowDurationMins:10080,resetsAt:Date.parse(weekly.reset_time)}
  ])
})

it('requires a zero-turn built-in command, ignores credits and malformed readings, and preserves unknown period names', () => {
  expect(()=>parseAntigravityQuota({...report,num_turns:1})).toThrow()
  expect(()=>parseAntigravityQuota({...report,command:{name:'credits',data:{groups:[]}}})).toThrow()
  expect(()=>parseAntigravityQuota({status:'SUCCESS',response:'99% remaining',usage:{total_tokens:123}})).toThrow()
  expect(parseAntigravityQuota({...report,command:{name:'usage',data:{groups:[]}}})).toEqual([])
  const buckets = [{name:'Credits',balance:200}, {...weekly,remaining_fraction:1.1},
    {...weekly,name:'Season pass',window:'seasonal',reset_time:'not a timestamp'}]
  expect(parseAntigravityQuota({...report,command:{name:'usage',data:{groups:[{name:'New family',buckets}]}}})).toEqual([
    {name:'New family · Season pass',scope:'New family',utilization:0.25}
  ])
})

it('only runs the CLI’s fixed /usage command with the account environment and treats a nonzero exit as a failed refresh', async () => {
  root = await mkdtemp(join(tmpdir(),'baton-agy-quota-'))
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('HOME', root)
  vi.stubEnv('AGY_ADC_AUTH','true')
  vi.stubEnv('GEMINI_API_KEY','fixture')
  const script = join(root,'agy.cjs'), log = join(root,'request.json')
  const version = "if (process.argv.includes('--version')) {console.log('1.5.12');process.exit(0)}"
  await writeFile(script, [
    version,
    "const fs=require('node:fs');",
    "fs.writeFileSync("+JSON.stringify(log)+",JSON.stringify({args:process.argv.slice(2),stdin:fs.readFileSync(0,'utf8'),",
    "  alternateCredentials:!!process.env.AGY_ADC_AUTH||!!process.env.GEMINI_API_KEY}));",
    "console.log("+JSON.stringify(JSON.stringify(report))+");"
  ].join('\n'))
  const connection = {id:'my-google-login',protocol:'antigravity-cli',executable:process.execPath,args:[script]}
  expect(canReadQuota(connection)).toBe(true)
  expect(await readQuota(connection,new AbortController().signal)).toEqual({
    kind:'limit',agent:'my-google-login',windows:parseAntigravityQuota(report)
  })
  expect(JSON.parse(await readFile(log,'utf8'))).toEqual({args:['--print','/usage','--disable-slash-commands=false',
    '--output-format','json','--print-timeout','15s'],stdin:'',alternateCredentials:false})
  await writeFile(script,"if(process.argv.includes('--version'))console.log('1.1.10');else process.exit(1);")
  expect(await readAntigravityQuota(connection,new AbortController().signal)).toEqual([])
  await writeFile(script,version + "\nconsole.error('private diagnostic'); process.exitCode=1;")
  await expect(readAntigravityQuota(connection,new AbortController().signal)).rejects.toThrow('未能读取套餐额度')
  await expect(readAntigravityQuota(connection,AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'})
  await writeFile(script,'setInterval(()=>{},1000)')
  const controller = new AbortController()
  const pending = readAntigravityQuota(connection, controller.signal)
  controller.abort()
  await expect(pending).rejects.toThrow('已取消')
})
