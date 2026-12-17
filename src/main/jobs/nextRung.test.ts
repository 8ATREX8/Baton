import { describe, expect, it } from 'vitest'
import type { Attempt, ModelRef, Strategy, SubtaskInfo } from '../../shared/types'
import { retryConstraints } from '../../shared/retryLadder'
import { formatReviewBreakerStopReason, nextRung, retryFloor, retryStart, reviewRejectionBreaker, type RetryCatalog } from './nextRung'

const ref = (model: string): ModelRef => ({agent:'c',model})
const sol=ref('sol'), astra=ref('astra'), luna=ref('luna')
const catalog: RetryCatalog = {c:[{id:'sol',label:'Sol',tier:'mid'},{id:'astra',label:'Astra',tier:'strong'},{id:'luna',label:'Luna',tier:'cheap'}]}
const rejected: Attempt = {n:1,rung:0,ref:sol,startedAt:1,phase:'rejected',result:'failed',cause:'quality',
  failureCode:'review-rejected',pinned:true,candidateRevision:'a',feedback:'保存后 high 被停用'}
const task = (attempts:Attempt[],ladder=[sol,astra,luna]): SubtaskInfo => ({id:'task',key:'task',title:'test',prompt:'test',
  acceptance:'test',type:'feature',difficulty:3,dependsOn:[],ladder,attempts,status:'running'})
const next = (s:SubtaskInfo, start:number, available=(r:ModelRef)=>!!r, manual=false) =>
  nextRung(s,start,3,catalog,()=>true,available,manual)

describe('automatic retry decisions after a draft', () => {
  it('moves to an eligible rung first and gives the last qualified executor one repair', () => {
    expect(next(task([rejected]),1)).toEqual({rung:1,ref:astra})
    const high: Attempt={...rejected,ref:astra,n:2,rung:1,failureCode:'check-failed',feedback:'检查命令未通过：\nAssertionError: expected high'}
    expect(next(task([rejected,high]),2)).toEqual({rung:1,ref:astra,repair:'auto'})
    const used: Attempt={...high,n:3,selection:{transition:'self-retry',auto:true,localSamples:0,reason:'定向自修'}}
    expect(next(task([rejected,high,used]),2)).toBeUndefined()
    expect(next(task([rejected,high,used]),2,()=>true,true)).toEqual({rung:1,ref:astra,repair:'manual'})
    expect(next(task([rejected,high]),2,r=>r.model!=='astra')).toBeUndefined()
  })
  it.each(['no-changes','execution-failed','merge-conflict','review-call-failed','integration-failed'] as const)('does not self-repair %s',code=>{
    expect(next(task([{...rejected,failureCode:code}],[sol]),1)).toBeUndefined()
  })
  it('requires actionable feedback, a pin, a revision and a quality rejection',()=>{
    for (const patch of [{feedback:''},{pinned:false},{candidateRevision:undefined},{cause:'environment' as const},
      {phase:'checking' as const},{feedback:'【验收】验收未通过（验收员未说明原因）'},{feedback:'检查命令未通过：\n',failureCode:'check-failed' as const}]) {
      expect(next(task([{...rejected,...patch}],[sol]),1)).toBeUndefined()
    }
  })
  it('keeps a legacy rejected draft when its executor was removed and the remaining tiers could be lower',()=>{
    const old={...rejected,ref:ref('removed'),rung:0}
    const s=task([old],[old.ref,sol,luna])
    expect(next(s,retryStart(s))).toBeUndefined()
    expect(next(task([old],[old.ref,sol,astra]),1)).toEqual({rung:2,ref:astra})
  })
  it.each(['codex-cli','openai-api'] as const)('reuses the saved floor and effort lock when the %s starting model was removed',protocol=>{
    const pinned=ref('sol@high'), otherEffort=ref('sol@medium')
    const old:Attempt={...rejected,ref:pinned,selection:{transition:'initial',floorRank:3,rank:3,localSamples:0,reason:'榜单'}}
    const s=task([old],[pinned,luna,otherEffort,astra])
    const options:RetryCatalog={c:[...catalog.c.map(m=>({...m,protocol})),
      {id:otherEffort.model,label:'Sol medium',tier:'mid',protocol,reasoning:{model:'sol',effort:'medium'}}]}
    const base=[pinned]
    const strategy:Strategy={id:'balanced',name:'balanced',description:'',planner:astra,reviewer:astra,
      ladders:{easy:base,medium:base,hard:base,design:base}}
    const floor=retryFloor(s,strategy,options)
    const policy=retryConstraints(strategy,base,options,floor)
    expect(floor).toBe(3)
    expect(policy.eligible(luna)).toBe(false)
    expect(policy.eligible(otherEffort)).toBe(false)
    expect(policy.eligible(sol)).toBe(false)
    expect(nextRung(s,retryStart(s),floor,options,policy.eligible,()=>true,true)).toEqual({rung:3,ref:astra})
  })
  it('restarts at zero when every previous rung was skipped, without treating skips as executed tiers',()=>{
    const skip:Attempt={n:1,ref:astra,startedAt:0,result:'skipped',cause:'quota',rung:1}
    expect(retryStart(task([skip]))).toBe(0)
    expect(next(task([skip]),0)).toEqual({rung:0,ref:sol})
    expect(retryStart(task([rejected,skip]))).toBe(1)
    expect(next(task([rejected,skip]),1,()=>false)).toEqual({rung:1,ref:astra})
  })
  it('keeps the high rung on ordinary continuation after a fallback and an unavailable high retry',()=>{
    const high:Attempt={...rejected,n:2,rung:1,ref:astra}
    const low:Attempt={...rejected,n:3,ref:luna,fallbackDraftSha:high.candidateRevision}
    const skipped:Attempt={n:4,ref:astra,rung:1,result:'skipped',cause:'quota',startedAt:4}
    const s=task([rejected,high,low,skipped],[sol,astra])
    expect(retryStart(s)).toBe(2)
    expect(next(s,retryStart(s),()=>true,true)).toEqual({rung:1,ref:astra,repair:'manual'})
  })
  it('trips the review-rejection circuit breaker at 3 consecutive quality rejections while keeping manual retry open', () => {
    const a1: Attempt = { ...rejected, n: 1, rung: 0, ref: luna, feedback: '【Claude】缺陷一' }
    const a2: Attempt = { ...rejected, n: 2, rung: 1, ref: sol, feedback: '【Codex】缺陷二' }
    const a3: Attempt = { ...rejected, n: 3, rung: 2, ref: astra, checkedRevision: 'a', feedback: '【Claude】缺陷三' }
    const four = [luna, sol, astra, ref('astra-alt')]
    const extCatalog: RetryCatalog = { c: [...catalog.c, { id: 'astra-alt', label: 'Astra Alt', tier: 'strong' }] }
    expect(reviewRejectionBreaker([a1, a2], extCatalog)).toBeUndefined()
    const breaker = reviewRejectionBreaker([a1, a2, a3], extCatalog)
    expect(breaker).toEqual({
      reason: 'limit',
      rounds: 3,
      summaries: ['第 1 次：缺陷一', '第 2 次：缺陷二', '第 3 次：缺陷三']
    })
    expect(nextRung(task([a1, a2, a3], four), 3, 1, extCatalog, () => true, () => true, false)).toBeUndefined()
    expect(nextRung(task([a1, a2, a3], four), 3, 1, extCatalog, () => true, () => true, true)).toEqual({ rung: 3, ref: four[3] })
    const reason = formatReviewBreakerStopReason(breaker!, a3)
    expect(reason).toContain('连续 3 轮复审未收敛，已保留最新草稿供你审阅决定')
    expect(reason).toContain('已通过宿主检查')
    expect(reason).toContain('第 1 次：缺陷一')
    expect(reason).toContain('第 3 次：缺陷三')
  })
  it('trips on 2 consecutive same-tier identical review rejections, but allows escalating tiers and distinct reasons', () => {
    const peer = ref('sol-alt')
    const extCatalog: RetryCatalog = { c: [...catalog.c, { id: 'sol-alt', label: 'Sol Alt', tier: 'mid' }] }
    const s1: Attempt = { ...rejected, n: 1, rung: 0, ref: sol, feedback: '【Codex Sol】缺少空值保护！' }
    const escalated: Attempt = { ...rejected, n: 2, rung: 1, ref: astra, feedback: '【Claude Sonnet】缺少空值保护。' }
    // Escalating from mid (rank 3) to strong (rank 5) must NOT trip early before the strong model's self-repair.
    expect(reviewRejectionBreaker([s1, escalated], extCatalog)).toBeUndefined()
    // Same-tier (mid -> mid) with substantially identical feedback trips after 2 rounds.
    const sameTier: Attempt = { ...rejected, n: 2, rung: 1, ref: peer, feedback: '【Claude Sonnet】 缺少空值保护。 ' }
    const breaker = reviewRejectionBreaker([s1, sameTier], extCatalog)
    expect(breaker).toMatchObject({ reason: 'same-reason', rounds: 2 })
    expect(nextRung(task([s1, sameTier], [sol, peer, astra]), 2, 3, extCatalog, () => true, () => true, false)).toBeUndefined()
    expect(formatReviewBreakerStopReason(breaker!, sameTier)).toContain('同档位连续返回相同退回理由')
    // Distinct feedback at the same tier does NOT trip same-reason.
    const different: Attempt = { ...rejected, n: 2, rung: 1, ref: peer, feedback: '【Claude Sonnet】返回码应为 400' }
    expect(reviewRejectionBreaker([s1, different], extCatalog)).toBeUndefined()
    // A non-review-rejected attempt (e.g. check-failed) resets the review-rejection streak.
    const checkFail: Attempt = { ...rejected, n: 2, rung: 1, ref: peer, failureCode: 'check-failed', feedback: '断言失败' }
    expect(reviewRejectionBreaker([s1, checkFail, { ...sameTier, n: 3 }], extCatalog)).toBeUndefined()
  })
})
