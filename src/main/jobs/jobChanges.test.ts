import { expect, it, vi } from 'vitest'
import type { JobInfo } from '../../shared/types'
import { JobChanges } from './jobChanges'

it('sends a replacement snapshot to a client that missed the bounded journal, including deletion state', () => {
  const rows = new Map<string,JobInfo>([['j',{id:'j',title:'removed',prompt:'',repoPath:'r',mode:'auto',
    status:'discarded',createdAt:1,deletedAt:2,worktreePath:'',branch:'',baseBranch:'main',subtasks:[]}]])
  const feed = new JobChanges(), detail = vi.fn((j:JobInfo) => structuredClone(j))
  const start = feed.read(rows,detail)
  for (let n=0;n<600;n++) feed.record('j')
  const snapshot = feed.read(rows,detail,start.cursor,'j')
  expect(snapshot).toMatchObject({reset:true,summaries:[{id:'j',deletedAt:2}],details:[]})
  expect(feed.read(rows,detail,snapshot.cursor)).toMatchObject({reset:false,summaries:[],details:[]})
  expect(detail).not.toHaveBeenCalled()
})
