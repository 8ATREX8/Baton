import { expect, it } from 'vitest'
import type { Attempt, SubtaskInfo } from '../../shared/types'
import { altarPointerCard } from './candidate'
import { handoffLedger } from './handoffLedger'

const step:SubtaskInfo = {id:'s',key:'s',type:'feature',difficulty:3,title:'s',prompt:'',acceptance:'',
  dependsOn:['p'],status:'waiting',ladder:[],attempts:[]}
const attempt:Attempt = {n:1,startedAt:1,ref:{agent:'executor',model:'A'},result:'passed'}

it('reconstructs a bounded ledger from saved attempts and only the completed direct dependencies', () => {
  const parent:SubtaskInfo = {...step,key:'p',status:'passed',attempts:[{...attempt,lastResponse:'parent value',
    reviews:[{ref:attempt.ref,pass:true,feedback:'',followUps:['parent suggestion']}] }]}
  const sibling:SubtaskInfo = {...parent,key:'other',attempts:[{...attempt,lastResponse:'unrelated value'}]}
  const saved:SubtaskInfo[] = JSON.parse(JSON.stringify([parent,sibling]))
  const huge = 'x'.repeat(16000)
  const recent:Attempt = {...attempt,n:9,failureCode:'check-failed',result:'failed',checkFailureSummary:'AssertionError: unique assertion',
    feedback:huge+'end of check',lastResponse:huge+'end of executor'}
  const ledger=handoffLedger(step,saved,Array.from({length:9},(_,i)=>({...recent,n:i+1})))
  for (const value of ['parent value','parent suggestion','unique assertion','end of check','end of executor','第 9 次'])
    expect(ledger).toContain(value)
  expect(ledger).not.toContain('unrelated value')
  expect(ledger.length).toBeLessThan(9600)
  expect(handoffLedger(step,[{...parent,status:'failed'},sibling],[])).toBe('')
  expect(handoffLedger(step,[],[attempt])).toBe('')
})

it('builds a bounded Altar card from export declarations and substitutes it for passed write prose', () => {
  const tag = 'T1 s:OK f:ptr:change-set#r1@aaaaaaaa v:host-pass e:- a:-'
  const card = altarPointerCard(tag,[
    {path:'src/helper.ts',status:'A',additions:2,deletions:0,
      patch:'-export const old = 0\n+export function displayName(name: string) { return name }\n+const token = "private"'},
    {path:'docs/' + 'x'.repeat(400),status:'M',additions:1,deletions:1,patch:'-one\n+two'}
  ])
  expect(card).toContain('src/helper.ts: export function displayName(name: string)')
  expect(card.startsWith(tag + '\n')).toBe(true)
  expect(card.length).toBeLessThanOrEqual(300)
  expect(card).not.toMatch(/return name|private|old/)
  const passed: SubtaskInfo = {...step,key:'p',status:'passed',attempts:[
    {...attempt,n:1,result:'failed',checkFailureSummary:'previous check failed'},
    {...attempt,n:2,handoffPointer:card,lastResponse:'long prose',
      reviews:[{ref:attempt.ref,pass:true,feedback:'',followUps:['keep follow-up']}]}
  ]}
  const legacy: SubtaskInfo = {...passed,key:'legacy',attempts:[{...attempt,candidateRevision:'a'.repeat(40),lastResponse:'legacy prose'}]}
  const read: SubtaskInfo = {...passed,key:'read',type:'inspect',findings:'structured findings',attempts:[]}
  const ledger = handoffLedger({...step,dependsOn:['p','legacy','read']},[passed,legacy,read],[],undefined,{pseudo4b:true})
  for (const entry of [card,'候选提交 aaaaaaaaaaaa','structured findings','previous check failed','keep follow-up']) expect(ledger).toContain(entry)
  expect(ledger).not.toMatch(/long prose|legacy prose/)
})

it('drops only passed write responses in compact dependency handoffs', () => {
  const failed: Attempt = {...attempt,result:'failed',failureCode:'check-failed',checkFailureSummary:'failing assertion',
    feedback:'full output\ncheck tail',lastResponse:'failed executor tail'}
  const modifying: SubtaskInfo = {...step,key:'p',status:'passed',attempts:[
    {...failed,checkFailureSummary:'dependency feedback',feedback:'dependency check tail'},
    {...attempt,n:2,lastResponse:'passed executor summary',reviews:[{ref:attempt.ref,pass:true,feedback:'',followUps:['review suggestion']}]}
  ]}
  const inspect: SubtaskInfo = {...step,key:'read',type:'inspect',status:'passed',findings:'structured findings',attempts:[attempt]}
  const current = {...step,dependsOn:['p','read']}
  const baseline = handoffLedger(current,[modifying,inspect],[failed])
  expect(handoffLedger(current,[modifying,inspect],[failed],undefined,{compact:false})).toBe(baseline)
  expect(baseline).toContain('passed executor summary')
  const compact = handoffLedger(current,[modifying,inspect],[failed],undefined,{compact:true})
  expect(compact).not.toContain('passed executor summary')
  for (const value of ['structured findings','failing assertion','check tail','failed executor tail','dependency feedback','dependency check tail','review suggestion'])
    expect(compact).toContain(value)
})
