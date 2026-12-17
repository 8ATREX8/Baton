import { expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SettingsStore } from './settings'
import { ConnectionRegistry } from './connections'
import { MODEL_OPTIONS } from './core/agents'
import { LEGACY_STRATEGIES } from './core/legacyStrategies'
import { validateStrategy } from './core/router'
import type { ModelRef, Recommendation, Strategy } from '../shared/types'

it('sets two checks for the Baton repository and respects saved overrides on restart', () => {
  const dir = mkdtempSync(join(tmpdir(),'baton-check-settings-'))
  try {
    const path = join(dir,'settings.json')
    const baton = join(dir,'baton')
    const other = join(dir,'other')
    const old = {checkCommand:'npm.cmd test',linkNodeModules:false}
    writeFileSync(path, JSON.stringify({repos:{[baton]:old,[other]:old}}))
    const store = new SettingsStore(dir,undefined,baton)
    expect(store.repo(baton)).toEqual({checkCommand:'npm.cmd run typecheck && npm.cmd run test:unit', finalCheckCommand:'npm.cmd test',linkNodeModules:false})
    expect(store.repo(other)).toEqual(old)
    store.save({...store.get(), repos:{[baton]:{...old,finalCheckCommand:'',finalCheckMode:'off'},[other]:{...old,finalCheckMode:'full'}}})
    const reloaded = new SettingsStore(dir,undefined,baton)
    expect(reloaded.repo(baton).finalCheckCommand).toBe('')
    expect(reloaded.repo(baton).finalCheckMode).toBe('off')
    expect(reloaded.repo(other).finalCheckMode).toBe('full')
    writeFileSync(path, JSON.stringify({repos:{[baton]:{...old,finalCheckMode:'invalid'}}}))
    expect(new SettingsStore(dir,undefined,baton).repo(baton).finalCheckMode).toBeUndefined()
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

const base = LEGACY_STRATEGIES[0]
const strong = base.ladders.easy.at(-1)!
const custom = (): Strategy => structuredClone({ ...base, id:'custom-test', custom:true })
const invalid: ModelRef = {agent:'codex',model:'missing'}
it('allows a single-provider reviewer without any alternates', () => {
  expect(() => validateStrategy({...custom(), altReviewers: undefined, reviewers: []}, MODEL_OPTIONS)).not.toThrow()
})
it('keeps opted-out legacy models for chat, rejects their custom strategy, and preserves switches across catalog saves', () => {
  const dir=mkdtempSync(join(tmpdir(),'baton-pools-'))
  try {
    const registry=new ConnectionRegistry(dir,async ()=>'')
    const settings=new SettingsStore(dir,registry)
    const s={...settings.strategy(), id:'custom-pools', name:'用户方案', custom:true as const}
    settings.saveStrategy(s)
    settings.save({...settings.get(),activeStrategyId:s.id})
    const c=registry.get('codex')!
    const family=c.models.find(m=>m.enabled)!
    registry.saveEdit({...c, models:c.models.map(m=>({...m, dispatchable:false}))},undefined,{kind:'models',previous:c})
    expect(registry.options().codex.some(m=>m.id===family.id)).toBe(true)
    expect(registry.dispatchOptions().codex).toEqual([])
    expect(settings.get().activeStrategyId).toBe(s.id)
    expect(()=>settings.strategy()).toThrow('未参与自动派单')
    expect(()=>settings.saveStrategy(s)).toThrow()
    expect(settings.strategy(s.id,false).id).toBe(s.id)
    registry.saveEdit({...c, maxParallel:2},undefined,{kind:'connection',discovered:[{id:family.id,label:family.label},{id:'new-local',label:'Local'}]})
    const refreshed=registry.get('codex')!
    expect(refreshed.maxParallel).toBe(2)
    expect(refreshed.models.find(m=>m.id===family.id)?.dispatchable).toBe(false)
    expect(refreshed.models.find(m=>m.id==='new-local')).toMatchObject({enabled:false,dispatchable:false})
    expect(()=>registry.saveEdit(c,undefined,{kind:'models',previous:c})).toThrow('已变化')
    registry.reload()
    expect(registry.dispatchOptions().codex).toEqual([])
    expect(settings.get().activeStrategyId).toBe(s.id)
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
it.each<[string,(s:Strategy)=>void]>([
  ['标识', s=>{s.id='codex-first'}], ['名称',s=>{s.name='  '}],
  ['规划',s=>{s.planner=invalid}], ['验收',s=>{s.reviewer=invalid}],
  ['交叉',s=>{s.altReviewers!.codex=strong}],
  ['交叉',s=>{s.altReviewers!.claude={agent:'claude',model:'haiku'}}],
  ['阶',s=>{s.ladders.easy=[]}], ['阶',s=>{s.ladders.easy=Array(5).fill(strong)}],
  ['重复',s=>{s.ladders.easy=[strong,strong]}],
  ['无效',s=>{s.ladders.medium=[invalid]}]
])('rejects invalid strategy field %s', (reason, mutate) => {
  const s=custom();mutate(s);expect(()=>validateStrategy(s,MODEL_OPTIONS)).toThrow(reason)
})
it('saves a custom ladder built entirely from a new single-tier connection without promoting its rank', () => {
  const dir=mkdtempSync(join(tmpdir(),'baton-custom-tail-'))
  try {
    const registry=new ConnectionRegistry(dir,async ()=>'')
    const incoming={id:'novel',name:'Novel',provider:'novel',protocol:'openai-api' as const,baseUrl:'http://localhost/v1',
      tierCount:1 as const,models:[]}
    registry.saveEdit(incoming,undefined,{kind:'connection',discovered:[{id:'only',label:'Only'}]})
    const c=registry.get('novel')!
    registry.saveEdit({...c, models:c.models.map(m=>({...m,enabled:true,dispatchable:true}))},undefined,{kind:'models',previous:c})
    const store=new SettingsStore(dir,registry)
    const builtin=store.strategy('connection-novel')
    const custom={...builtin,id:'custom-novel',name:'Only new models',custom:true as const}
    expect(registry.dispatchOptions().novel[0].tier).toBe('mid')
    store.saveStrategy(custom)
    expect(store.strategy(custom.id).ladders.hard).toEqual([{agent:'novel',model:'only'}])
    expect(store.strategy(builtin.id).ladders).toEqual(builtin.ladders)
    const enabled=registry.get('novel')!
    registry.save({...enabled, models:enabled.models.map(m=>({...m,dispatchable:false}))})
    expect(()=>store.saveStrategy(custom)).toThrow('模型无效')
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
it('falls back for new dispatch while keeping explicit score analysis and saved connection scope intact', () => {
  const dir=mkdtempSync(join(tmpdir(),'baton-default-pool-'))
  try {
    const registry=new ConnectionRegistry(dir,async ()=>'')
    const store=new SettingsStore(dir,registry)
    store.save({...store.get(),activeStrategyId:'connection-codex'})
    const codex=registry.get('codex')!, claude=registry.get('claude')!
    const withoutDispatch=(c:typeof codex)=>({...c,models:c.models.map(m=>({...m,dispatchable:false}))})
    registry.save(withoutDispatch(codex))
    const effective=store.get()
    expect(effective).toMatchObject({activeStrategyId:'balanced', manualAnalystConnection:'codex'})
    expect(store.strategy(effective.activeStrategyId).planner.agent).toBe('claude')
    store.save({...effective,maxParallel:2})
    expect(store.get().manualAnalystConnection).toBe('codex')
    registry.save(withoutDispatch(claude))
    expect(()=>store.strategy()).toThrow('参与自动派单')
    expect(()=>store.checkManualScoreAnalyst(codex)).not.toThrow()
    expect(()=>store.checkManualScoreAnalyst(claude)).toThrow('不属于当前策略')
    registry.save(codex)
    expect(store.get()).toMatchObject({activeStrategyId:'connection-codex',maxParallel:2})
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
it('migrates Codex priority, persists other vendors and regenerates every preset on connection changes', () => {
  const dir=mkdtempSync(join(tmpdir(),'baton-settings-'))
  try {
    const registry=new ConnectionRegistry(dir,{isEncryptionAvailable:()=>false,encryptString:()=>Buffer.alloc(0),decryptString:()=>''})
    const store=new SettingsStore(dir,registry)
    expect(store.get().activeStrategyId).toBe('balanced')
    writeFileSync(join(dir,'settings.json'), JSON.stringify({activeStrategyId:'codex-first'}))
    const migrated=new SettingsStore(dir,registry)
    expect(migrated.get()).toMatchObject({activeStrategyId:'provider-first',preferredProvider:'openai'})
    expect(migrated.strategy('codex-first').planner.agent).toBe('codex')
    registry.save({id:'new',name:'南方',provider:'south',protocol:'openai-api',baseUrl:'http://localhost/v1',tierCount:3,
      models:[{id:'custom@v1',label:'甲',level:'high',enabled:true},{id:'custom@v2',label:'乙',level:'low',enabled:true}]})
    migrated.save({...migrated.get(),preferredProvider:'south'})
    const again = new SettingsStore(dir,registry)
    expect(again.strategy().planner.model).toBe('custom@v1')
    const c=registry.get('new')!
    registry.save({...c,models:c.models.map(m=>({...m,level:m.id.endsWith('v2')?'high':'low'}))})
    expect(again.strategy().planner.model).toBe('custom@v2')
    registry.save({...c,models:c.models.map(m=>({...m,enabled:false}))})
    expect(again.strategy().ladders).toEqual(again.strategy('balanced').ladders)
    expect(again.get().preferredProvider).toBe('south')
    registry.delete('codex'); registry.delete('claude')
    expect(again.strategies()).toEqual([])
    expect(again.get().maxParallel).toBe(3)
    expect(()=>again.strategy()).toThrow('参与自动派单')
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
it('keeps tuned copies for two priority providers independent', () => {
  const dir=mkdtempSync(join(tmpdir(),'baton-settings-'))
  try {
    const store=new SettingsStore(dir)
    const tune=(preferredProvider:string) => {
      store.save({...store.get(),activeStrategyId:'provider-first',preferredProvider})
      const policy=store.strategy()
      const estimate={ladder:[policy.planner],expClaudeUsd:0,pFailAll:.1,minSamples:10}
      return store.applyRecommendation(policy.id,'easy',{strategyId:policy.id,band:'easy',current:estimate,suggested:estimate,reason:'测试'})
    }
    const a=tune('openai'), b=tune('anthropic')
    expect(a.id).not.toBe(b.id)
    expect([a.planner.agent,b.planner.agent]).toEqual(['codex','claude'])
    expect(store.strategy(a.id).ladders.easy).toEqual([a.planner])
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
it('applies each recommendation to the same tuned copy and preserves explicit defaults across restart', () => {
  const dir=mkdtempSync(join(tmpdir(),'baton-settings-'))
  try {
    const store=new SettingsStore(dir)
    const base=store.strategy()
    const rec=(strategyId:string,band:Recommendation['band']):Recommendation=>{
      const estimate={ladder:[strong],expClaudeUsd:0,pFailAll:.1,minSamples:12}
      return {strategyId,band,current:estimate,suggested:estimate,reason:'测试'}
    }
    const tuned=store.applyRecommendation(base.id,'easy',rec(base.id,'easy'))
    store.applyRecommendation(base.id,'design',rec(base.id,'design'))
    expect(store.strategy(tuned.id).ladders).toMatchObject({easy:[strong],design:[strong]})
    expect(store.strategy(base.id)).toEqual(base)
    expect(store.get().activeStrategyId).toBe(base.id)
    store.saveStrategy(custom())
    expect(store.applyRecommendation('custom-test','medium',rec('custom-test','medium')).id).toBe('custom-test')
    expect(store.get().activeStrategyId).toBe(base.id)
    store.save({...store.get(),activeStrategyId:'custom-test'})
    const again=new SettingsStore(dir)
    expect(again.strategy().ladders.medium).toEqual([strong])
    expect(()=>again.saveStrategy(base)).toThrow()
    expect(()=>again.deleteStrategy(base.id)).toThrow()
    again.deleteStrategy('custom-test')
    expect(again.get().activeStrategyId).toBe(base.id)
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

it('defaults reviewMode and unknown values to cross, and persists all four modes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-review-mode-'))
  try {
    const fresh = new SettingsStore(dir)
    expect(fresh.get().reviewMode).toBe('cross')
    expect(fresh.get().finalReview).toBe(true)

    for (const mode of ['single', 'cross', 'dual', 'off'] as const) {
      fresh.save({ ...fresh.get(), reviewMode: mode })
      expect(new SettingsStore(dir).get().reviewMode).toBe(mode)
    }

    writeFileSync(join(dir,'settings.json'),JSON.stringify({activeStrategyId:'balanced'}))
    expect(new SettingsStore(dir).get().reviewMode).toBe('off')
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ reviewMode: 'invalid-mode' }))
    expect(new SettingsStore(dir).get().reviewMode).toBe('cross')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('opens legacy settings, validates slash templates, and preserves their exact bodies across restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-templates-'))
  try {
    const file = join(dir,'settings.json')
    writeFileSync(file, '{}')
    const store = new SettingsStore(dir)
    expect(store.get().promptTemplates).toEqual([])
    const template = { id: 'id1', trigger: 'review', title: '检查改动', content: '读 diff\n  保留缩进\n' }
    store.save({ ...store.get(), promptTemplates: [template] })
    for (const invalid of [{ ...template, trigger: 'plan' }, { ...template, trigger: '/x' }, { ...template, title: '' },
      { ...template, content: ' ' }, { ...template, id: '' }]) {
      expect(() => store.save({ ...store.get(), promptTemplates: [invalid] })).toThrow('模板')
    }
    expect(() => store.save({ ...store.get(), promptTemplates: [template, { ...template, id: '2' }] })).toThrow('模板')
    expect(new SettingsStore(dir).get().promptTemplates).toEqual([template])
    writeFileSync(file, JSON.stringify({ promptTemplates: [null, template, { ...template, trigger: 'bad word' }] }))
    expect(new SettingsStore(dir).get().promptTemplates).toEqual([template])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('persists only valid MCP declarations and leaves older settings opt-out by default', () => {
  const dir = mkdtempSync(join(tmpdir(),'baton-mcp-settings-'))
  try {
    const file = join(dir,'settings.json')
    const store = new SettingsStore(dir)
    expect(store.get().mcpServers).toBeUndefined()
    const servers = [
      {id:'local-id',name:'local',transport:'stdio' as const,command:'node',args:['C:\\Program Files\\mcp\\server.js','--mode=readonly'],
        envKeys:['MCP_TEST_TOKEN'],enabled:true,readOnly:true},
      {id:'remote-id',name:'remote',transport:'http' as const,url:'https://example.invalid/mcp',envKeys:['REMOTE_TOKEN'],enabled:false}
    ]
    expect(store.save({...store.get(),mcpServers:servers}).mcpServers).toEqual(servers)
    expect(new SettingsStore(dir).get().mcpServers).toEqual(servers)
    const original = readFileSync(file,'utf8')
    expect(JSON.parse(original).mcpServers).toEqual(servers)

    const local = servers[0]
    const remote = servers[1]
    const invalid: unknown[] = [
      null, {}, [null], [{...local,enabled:'true'}], [{...local,readOnly:'yes'}], [{...local,id:'bad id'}],
      [{...local,name:'bad name'}], [{...local,name:'constructor'}], [local,{...remote,id:'LOCAL-ID'}], [local,{...remote,name:'LOCAL'}],
      [{...local,transport:'sse'}], [{...local,command:undefined}], [{...local,command:'node server.js'}],
      [{...local,command:'../node.exe'}], [{...local,command:'./node'}], [{...local,command:'cmd.exe'}],
      [{...local,command:'C:\\Windows\\System32\\cmd.exe'}], [{...local,command:'powershell'}],
      [{...local,command:'npx.cmd'}], [{...local,command:'node & other'}], [{...local,command:'node\nother'}],
      [{...local,args:'server.js'}], [{...local,args:[1]}], [{...local,args:['--api-key','test-value']}],
      [{...local,args:['--token=test-value']}], [{...local,args:['TOKEN=test-value']}],
      [{...local,args:['--header','Authorization: test-value']}], [{...local,args:['${TOKEN}']}],
      [{...local,envKeys:['TOKEN=value']}], [{...local,envKeys:['T','t']}], [{...local,envKeys:['ENABLE_CLAUDEAI_MCP_SERVERS']}],
      [{...local,env:{TOKEN:'test-value'}}], [{...local,apiKey:'test-value'}], [{...remote,headers:{Authorization:'test-value'}}],
      [{...remote,url:'file:///tmp/server'}], [{...remote,url:'https://user:test-value@example.invalid/mcp'}],
      [{...remote,url:'https://example.invalid/mcp?token=test-value'}], [{...remote,url:'https://example.invalid/mcp#extra'}],
      [{...remote,url:'http://localhost:9000/mcp'}], [{...remote,envKeys:['TOKEN','SECOND']}],
      [{...remote,command:'node'}], [{...local,url:'https://example.invalid/mcp'}]
    ]
    for (const mcpServers of invalid) {
      expect(() => store.save({...store.get(),mcpServers} as ReturnType<SettingsStore['get']>)).toThrow('MCP')
      expect(readFileSync(file,'utf8')).toBe(original)
    }
    writeFileSync(file, JSON.stringify({...store.get(),mcpServers:[local,{...remote,id:local.id}]}))
    expect(new SettingsStore(dir).get().mcpServers).toEqual([])
    expect(original).not.toContain('test-value')
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

it('persists validated search settings, discards credential fields, and defaults safely for older storage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-web-search-settings-'))
  try {
    const file = join(dir, 'settings.json')
    const store = new SettingsStore(dir)
    expect(store.get().webSearch).toBeUndefined()
    const webSearch = { provider:'tavily' as const, baseUrl:'https://api.tavily.com/search', apiKey:'not-saved' }
    expect(store.save({ ...store.get(), webSearch }).webSearch).toEqual({
      provider:'tavily', baseUrl:'https://api.tavily.com/search'
    })
    expect(readFileSync(file,'utf8')).not.toMatch(/not-saved|apiKey/)
    expect(new SettingsStore(dir).get().webSearch).toEqual({ provider:'tavily', baseUrl:'https://api.tavily.com/search' })
    for (const invalid of [
      { provider:'tavily', baseUrl:'https://api.tavily.com.example/secret' },
      { provider:'brave', baseUrl:'https://someone@api.search.brave.com' },
      { provider:'brave', baseUrl:'https://api.search.brave.com:8080' },
      { provider:'searxng' },
      { provider:'searxng', baseUrl:'https://search.example/?key=secret' },
      { provider:'auto', baseUrl:'https://search.example/' }
    ] as const) {
      expect(() => store.save({ ...store.get(), webSearch:invalid })).toThrow()
    }
    expect(new SettingsStore(dir).get().webSearch?.provider).toBe('tavily')
    expect(store.save({ ...store.get(), webSearch:{ provider:'searxng', baseUrl:'https://search.example/instance' } }).webSearch)
      .toEqual({ provider:'searxng', baseUrl:'https://search.example/instance' })
    writeFileSync(file, JSON.stringify({ webSearch:{ provider:'unsupported' } }))
    expect(new SettingsStore(dir).get().webSearch).toBeUndefined()
  } finally { rmSync(dir, { recursive:true, force:true }) }
})

it('keeps SOUL, captain and model specialties through catalogue changes and a restart', () => {
  const dir=mkdtempSync(join(tmpdir(),'baton-soul-'))
  try {
    const connections = new ConnectionRegistry(dir,async ()=>'')
    const saved = connections.get('codex')!
    const first = saved.models.find(m=>m.enabled)!
    const captainRef = {agent:saved.id,model:first.id}
    const settings = new SettingsStore(dir,connections)
    settings.save({...settings.get(),dispatchSoul:'  优先本地调查  ',captainRef})
    connections.saveEdit({...saved,models:saved.models.map(m=>m.id===first.id ? {...m,note:'  复杂\u0001\n测试  '} : m)},
      undefined,{kind:'models',previous:saved})
    const changed = connections.get('codex')!
    connections.saveEdit(changed,undefined,{kind:'connection',discovered:[
      {id:first.id,label:first.label},{id:'fresh',label:'New model'}
    ]})
    const reopened = new ConnectionRegistry(dir,async ()=>'')
    expect(new SettingsStore(dir,reopened).get()).toMatchObject({dispatchSoul:'优先本地调查',captainRef})
    expect(reopened.dispatchOptions().codex.find(m=>m.id===first.id)?.note).toBe('复杂 测试')
    expect(reopened.get('codex')!.models.find(m=>m.id==='fresh')?.note).toBeUndefined()
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

it('keeps a missing legacy connection locked across restart until the user explicitly clears it',()=>{
  const dir=mkdtempSync(join(tmpdir(),'baton-soul-lost-connection-'))
  try {
    const registry=new ConnectionRegistry(dir,async ()=>'')
    const store=new SettingsStore(dir,registry)
    store.save({...store.get(),activeStrategyId:'connection-codex'})
    registry.delete('codex')
    const missing=new SettingsStore(dir,registry)
    expect(missing.get()).toMatchObject({activeStrategyId:'balanced',lockedDispatchConnection:'codex'})
    missing.save({...missing.get(),maxParallel:2})
    const reopened=new SettingsStore(dir,registry)
    expect(reopened.get().lockedDispatchConnection).toBe('codex')
    reopened.save({...reopened.get(),activeStrategyId:'provider-first',providerOnly:false})
    expect(new SettingsStore(dir,registry).get().lockedDispatchConnection).toBeUndefined()
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
