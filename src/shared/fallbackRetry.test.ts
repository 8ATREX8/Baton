import { describe, expect, it } from 'vitest'
import { fallbackChoices, fallbackModelsForDraft, retainedDraft } from './fallbackRetry'
import type { Attempt, JobInfo, ModelOption, ModelRef, Strategy, SubtaskInfo } from './types'

const ref=(model:string,agent='codex'):ModelRef=>({agent,model})
const sol=ref('sol@xhigh'), astra=ref('astra@xhigh'), luna=ref('luna@xhigh'), tiny=ref('tiny@xhigh')
function model(id:string,tier:ModelOption['tier'],provider='openai'):ModelOption {
  const [base,effort]=id.split('@')
  return {id,label:id,tier,provider,protocol:'codex-cli',...(effort && {reasoning:{model:base,effort}})}
}
const catalog={codex:[model(sol.model,'mid'),model(astra.model,'strong'),model(luna.model,'cheap'),
  model(tiny.model,'cheap'),model('luna@low','cheap'),model('luna','cheap')],
  mirror:[model('mirror@xhigh','cheap')],other:[model('alien@xhigh','cheap','other')]}
const strategy:Strategy={id:'connection-codex',allowedProvider:'openai',name:'',description:'',planner:astra,reviewer:sol,
  ladders:{easy:[luna,sol,astra],medium:[sol,astra],hard:[astra],design:[astra]}}
const high:Attempt={n:2,ref:astra,startedAt:0,result:'failed',pinned:true,phase:'rejected',cause:'quality',
  baseRevision:'base',candidateRevision:'high-sha',feedback:'fix failing test',selection:{rank:5,floorRank:3,transition:'escalate',localSamples:0,reason:''}}
const low:Attempt={...high,n:3,ref:luna,fallbackDraftSha:'high-sha',candidateRevision:'low-sha',
  selection:{rank:1,fromRank:5,floorRank:3,transition:'downgrade',trigger:'manual',from:astra,draftFromAttempt:2,localSamples:0,reason:''}}
const task:SubtaskInfo={id:'s',key:'s',title:'',prompt:'',acceptance:'',type:'feature',difficulty:3,dependsOn:[],
  status:'failed',attempts:[high],ladder:[sol,astra]}
const job:JobInfo={id:'j',title:'',repoPath:'main',branch:'baton/j',baseBranch:'main',worktreePath:'tree',prompt:'',mode:'auto',
  strategy,status:'failed',createdAt:0,subtasks:[task]}

describe('confirmed fallback source and scope',()=>{
  it('keeps the highest rejected pin and picks the newest within the same rank after reload',()=>{
    const evenNewer={...high,n:4,candidateRevision:'high-v2'}
    const reloaded=JSON.parse(JSON.stringify({...task,attempts:[high,low,evenNewer]}))
    expect(retainedDraft(reloaded)?.candidateRevision).toBe('high-v2')
    expect(retainedDraft({...task,attempts:[high,low,{...evenNewer,pinned:false}]})).toBe(high)
    expect(retainedDraft({...task,attempts:[high,low,{...evenNewer,phase:'checking'}]})).toBe(high)
    for (const mark of [low,{...low,fallbackDraftSha:undefined}]) {
      const old={...high,selection:undefined}
      expect(retainedDraft({...task,attempts:[old,mark]})).toBe(old)
      expect(fallbackChoices(job,{...task,attempts:[old,mark]},catalog)).toEqual([tiny])
    }
  })
  it('requires a strictly lower tier than both the source and the original floor, preserving the exact effort',()=>{
    expect(fallbackChoices(job,task,catalog)).toEqual([luna,tiny])
    const mid={...high,ref:sol,selection:{...high.selection!,rank:3,floorRank:5}}
    expect(fallbackChoices(job,{...task,attempts:[mid]},catalog)).toEqual([luna,tiny])
    const off={...catalog,codex:catalog.codex.filter(m=>m.id!==astra.model)}
    expect(fallbackChoices(job,task,off)).toEqual([luna,tiny]) // The retired Codex wire ID still proves xhigh.
    const literal={...high,ref:ref('unrecognized')}
    expect(fallbackChoices(job,{...task,attempts:[literal]},off)).toEqual([])
    const fromDefault={...high,ref:ref('astra')}
    expect(fallbackChoices(job,{...task,attempts:[fromDefault]},{...catalog,codex:[...catalog.codex,model('astra','strong')]})).toEqual([ref('luna')])
  })
  it('enforces supplier and connection locks and excludes a model previously authorized for this same SHA',()=>{
    const used={...low,phase:'executing' as const,result:'cancelled' as const,candidateRevision:undefined,pinned:false}
    expect(fallbackChoices(job,{...task,status:'cancelled',attempts:[high,used]},catalog)).toEqual([tiny])
    const newer={...high,n:4,candidateRevision:'new-content'}
    expect(fallbackChoices(job,{...task,attempts:[high,used,newer]},catalog)).toEqual([luna,tiny])
    const sameSha={...newer,candidateRevision:high.candidateRevision}
    const replay={...task,attempts:[high,used,sameSha]}
    expect(fallbackModelsForDraft(job,replay,high,catalog)).toEqual([])
    expect(fallbackModelsForDraft(job,replay,sameSha,catalog)).toEqual([tiny])
    expect(fallbackModelsForDraft(job,replay,{...sameSha,ref:sol},catalog)).toEqual([])
    expect(fallbackModelsForDraft(job,replay,{...sameSha,candidateRevision:'replaced'},catalog)).toEqual([])
    expect(fallbackChoices({...job,strategy:{...strategy,id:'balanced'}},task,catalog)).toEqual([luna,tiny,ref('mirror@xhigh','mirror')])
    const pinned={...strategy,ladders:{...strategy.ladders,medium:[sol,ref('luna@low'),astra]}}
    expect(fallbackChoices({...job,strategy:pinned},task,catalog)).toEqual([tiny])
  })
  it('requires an automatic stopped write task, a saved workspace, passed dependencies and a rejected pin',()=>{
    for (const j of [{...job,mode:'manual' as const},{...job,mode:'consensus' as const},{...job,status:'review' as const},
      {...job,worktreePath:''},{...job,deletedAt:0},{...job,mergeIntent:{revision:'x',files:[]}},
      {...job,strategy:undefined},{...job,strategy:{...strategy,custom:true}},{...job,subtasks:[]}]) {
      expect(fallbackChoices(j,task,catalog)).toEqual([])
    }
    for (const s of [{...task,status:'running' as const},{...task,type:'inspect' as const},{...task,dependsOn:['other']},
      {...task,attempts:[{...high,pinned:false}]},{...task,attempts:[{...high,candidateRevision:undefined}]}]) expect(fallbackChoices(job,s,catalog)).toEqual([])
    for (const phase of ['checking','reviewing','integrating'] as const) {
      expect(fallbackChoices(job,{...task,attempts:[high,{...low,phase}]},catalog)).toEqual([])
    }
    const dep={...task,key:'dep',id:'dep',status:'passed' as const}
    expect(fallbackChoices({...job,status:'cancelled',subtasks:[dep,task]},{...task,dependsOn:['dep']},catalog)).toEqual([luna,tiny])
  })
})
