import { expect, it } from 'vitest'
import { searchHistory } from './historySearch'
import type { JobInfo } from '../../shared/types'

it('matches title, prompt and reply independently, excluding hidden conversations and deleted turns', () => {
  const entry = (id: string, extra: Partial<Pick<JobInfo, 'conversationId' | 'deletedAt' | 'archivedAt' | 'title' | 'prompt' | 'answer'>> = {}) =>
    [id, { id, title: '', prompt: '', ...extra }] as const
  const turns = new Map([
    entry('active', { title: 'needle' }),
    entry('follow', { conversationId: 'active', prompt: 'Needle' }),
    entry('reply', { answer: '回复正文 NEEDLE' }),
    entry('archived', { archivedAt: 0, title: 'needle' }),
    entry('child', { conversationId: 'archived', answer: 'needle' }),
    entry('deleted', { deletedAt: 0, prompt: 'needle' }),
    entry('deleted-child', { conversationId: 'deleted', answer: 'needle' }),
    entry('deleted-follow', { conversationId: 'active', deletedAt: 1, answer: 'needle' })
  ])
  expect(searchHistory(turns,'  NeEdLe  ')).toEqual(['active', 'follow', 'reply'])
  expect(searchHistory(turns,'回复')).toEqual(['reply'])
  expect(searchHistory(turns,' ')).toEqual([])
})
