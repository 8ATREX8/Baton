import { expect, it, vi } from 'vitest'
import type { Attempt, JobInfo, SubtaskInfo } from '../../shared/types'
import { setDraftRef } from '../core/worktree'
import type { JobStore } from './store'
import { JobWorkspaces } from './workspaces'

vi.mock('../core/worktree',()=>({setDraftRef:vi.fn().mockResolvedValue(undefined)}))

it('retains the original and highest pins after a rejected fallback and releases every pin on final cleanup',async()=>{
  const store={save:vi.fn()}, trees=new JobWorkspaces('data',store as unknown as JobStore)
  const high:Attempt={n:1,ref:{agent:'cli',model:'high'},startedAt:0,phase:'rejected',pinned:true,candidateRevision:'source'}
  const latest:Attempt={...high,n:2,candidateRevision:'other',selection:{transition:'same-tier',rank:5,localSamples:0,reason:''}}
  const low:Attempt={...high,n:3,ref:{agent:'cli',model:'low'},candidateRevision:'low',fallbackDraftSha:'source',
    selection:{transition:'downgrade',trigger:'manual',rank:1,from:high.ref,fromRank:5,draftFromAttempt:1,localSamples:0,reason:''}}
  const s:SubtaskInfo={id:'s',key:'s',type:'feature',difficulty:3,title:'',prompt:'',acceptance:'',dependsOn:[],
    status:'failed',ladder:[high.ref],attempts:JSON.parse(JSON.stringify([high,latest,low]))}
  const j:JobInfo={id:'j',mode:'auto',repoPath:'main',worktreePath:'tree',branch:'branch',baseBranch:'main',title:'',
    prompt:'',strategyId:'balanced',status:'failed',createdAt:0,subtasks:[s]}
  await trees.releasePins(j,s,s.attempts[2])
  expect(setDraftRef).not.toHaveBeenCalled()
  expect(s.attempts.every(a=>a.pinned)).toBe(true)
  await trees.releasePins(j,s)
  expect(vi.mocked(setDraftRef).mock.calls).toEqual([['main','s',1],['main','s',2],['main','s',3]])
  expect(s.attempts.every(a=>a.pinned===undefined)).toBe(true)

  const custom:JobInfo={...j,strategy:{id:'custom',custom:true,name:'',description:'',planner:high.ref,reviewer:high.ref,
    ladders:{easy:[],medium:[],hard:[],design:[]}}}
  s.attempts=structuredClone([high,low])
  await trees.releasePins(custom,s,s.attempts[1])
  expect(s.attempts.map(a=>a.pinned)).toEqual([undefined,true])
})
