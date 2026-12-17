import { astra, callsFor, dir, jobs, reopenManager, repo, script, settle, sonnet } from './jobManager.integration.kit'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { JobInfo } from '../shared/types'
import { MEMORY_BRIEF_SCHEMA, OPINION_SCHEMA, PLAN_SCHEMA } from './core/router'
import type { SerializedConversationTurn } from './jobs/conversationContext'

function seedChat(count: number, answer = '', prepare?: (turns: JobInfo[]) => void) {
  const turns = Array.from({ length: count }, (_, index): JobInfo => ({
    id: 'turn-' + index, conversationId: 'turn-0', parentId: index ? 'turn-' + (index - 1) : undefined,
    title: '私聊', prompt: '问题-' + index, answer: answer || '回答-' + index, createdAt: index + 1,
    mode: 'manual', manual: astra, manualChat: true, status: 'answered', repoPath: repo,
    worktreePath: '', branch: '', baseBranch: 'main', subtasks: []
  }))
  prepare?.(turns)
  writeFileSync(join(dir, 'data', 'jobs.json'), JSON.stringify(turns))
  reopenManager('JSON')
  jobs.updateConversationModel('turn-0', astra)
  script.exec = () => true
  script.execEvent = () => ({ kind: 'text', text: '收到' })
  return turns
}

function sentHistory(call: { prompt: string; systemPrompt?: string }, count = 20): SerializedConversationTurn[] {
  const header = '本会话之前的消息和实际结果（按时间顺序，仅供理解本次追问）\n'
  expect(call.systemPrompt ?? '').not.toContain('对话记忆简报')
  expect(call.systemPrompt ?? '').not.toContain(header)
  const json = call.prompt.split(header)[1].split('\n')[0]
  expect(json.length).toBeLessThanOrEqual(48_000)
  const turns = JSON.parse(json)
  expect(turns).toHaveLength(count)
  return turns
}

it.each(['decision', 'chat'])('keeps recent short %s fields alongside escaped discussion text', async kind => {
  const escaped = '\u0001'.repeat(2500)
  const question = '问'.repeat(994) + 'KEEP-Q'
  const answer = '答'.repeat(994) + 'KEEP-A'
  const decision = '定'.repeat(794) + 'KEEP-D'
  const turns = seedChat(3, '', history => {
    for (const [index, turn] of history.entries()) {
      if (index === 0 && kind === 'chat') {
        turn.prompt = question
        turn.answer = answer
        continue
      }
      turn.mode = 'consensus'
      turn.prompt = escaped
      turn.answer = undefined
      turn.consensus = { opinions: [], synthesis: {
        decision: index === 0 ? decision : escaped, agreement: escaped, dissent: escaped, nextSteps: []
      } }
    }
  })
  const id = turns[2].id
  jobs.updateConversationMemory(id, { goal: '', decisions: [], constraints: [], openQuestions: [], keyFiles: [] })
  const next = await settle(jobs.followUp(id, '继续', undefined, 'plan', true, { mode: 'manual', manual: astra }).id)
  expect(next.status, next.error).toBe('answered')
  const [third] = sentHistory(script.executions[0], 3)
  if (kind === 'chat') expect(third).toMatchObject({ question, reply: answer })
  else expect(third.synthesis?.decision).toBe(decision)
})

it('keeps the 30-turn distillation input independent of the ordinary follow-up JSON limit', async () => {
  const history = seedChat(30, '答'.repeat(1800), turns => {
    turns[0].answer = '答'.repeat(1782) + 'KEY-DECISION-ALPHA'
  })
  script.answer = async call => call.schema === MEMORY_BRIEF_SCHEMA ? {
    ok: true, value: { goal: '整理', decisions: [], constraints: [], openQuestions: [], keyFiles: [] }
  } : undefined
  const memory = await jobs.refreshConversationMemory(history[29].id, astra)
  expect(memory.source).toBe('ai')
  const json = callsFor(MEMORY_BRIEF_SCHEMA)[0].prompt.split('按时间顺序的对话轮次记录：\n')[1]
  expect(json.length).toBeGreaterThan(48_000)
  const turns: SerializedConversationTurn[] = JSON.parse(json)
  expect(turns).toHaveLength(30)
  expect(turns.map(turn => turn.reply)).toEqual(history.map(turn => turn.answer))
})

it.each([20, 21, 26])('keeps the rolling window and archive after clearing the brief with %i turns', async count => {
  const turns = seedChat(count)
  const id = turns.at(-1)!.id
  const cleared = jobs.updateConversationMemory(id, {
    goal: '', decisions: [], constraints: [], openQuestions: [], keyFiles: [], pinnedNotes: []
  })
  expect(cleared.source).toBe('user')
  const next = await settle(jobs.followUp(id, '继续').id)
  expect(next.status, next.error).toBe('answered')
  const call = script.executions[0]
  expect(sentHistory(call).map(turn => [turn.question, turn.reply]))
    .toEqual(turns.slice(-20).map(turn => [turn.prompt, turn.answer]))
  const archive = call.prompt.split('早期轮次归档摘要')[1]?.split('本会话之前的消息')[0]
  if (count === 20) expect(archive).toBeUndefined()
  else {
    expect(archive).toContain('问题-0')
    expect(archive).toContain('回答-' + (count - 21))
    expect(archive).not.toContain('问题-' + (count - 20))
  }
})

it('bounds model history in chat, writable attempts, discussion and planning while keeping the pending diff inline', async () => {
  const history = seedChat(26, '答"\\🚀'.repeat(2000))
  const id = history.at(-1)!.id
  jobs.updateConversationMemory(id, { goal: '保留用户简报' })
  const chat = await settle(jobs.followUp(id, '只读').id)
  expect(chat.status, chat.error).toBe('answered')
  script.exec = cwd => {
    writeFileSync(join(cwd, 'pending.txt'), '待审'.repeat(4000))
    return true
  }
  const write = await settle(jobs.followUp(chat.id, '写入', undefined, 'auto').id)
  expect(write.status, write.error).toBe('review')
  const discussion = await settle(jobs.followUp(write.id, '讨论', undefined, undefined, undefined,
    { mode: 'consensus', leader: astra, participants: [astra, sonnet] }).id)
  expect(discussion.status, discussion.error).toBe('answered')
  script.plan = { summary: '无需改动', subtasks: [] }
  const plan = await settle(jobs.followUp(discussion.id, '规划', undefined, 'auto', undefined, { mode: 'auto', leader: astra }).id)
  expect(plan.status, plan.error).toBe('answered')
  expect(script.executions).toHaveLength(2)
  expect(callsFor(OPINION_SCHEMA)).toHaveLength(2)
  expect(callsFor(PLAN_SCHEMA)).toHaveLength(1)
  for (const call of [...script.executions, ...callsFor(OPINION_SCHEMA), ...callsFor(PLAN_SCHEMA)]) {
    expect(call.prompt).toContain('保留用户简报')
    expect(call.systemPrompt ?? '').not.toContain('保留用户简报')
    expect(sentHistory(call)[0].question).toMatch(/^问题-/)
  }
  const diff = (await jobs.getDiff(write.id)).map(file => file.path + '\n' + file.patch).join('\n')
  expect(diff.length).toBeGreaterThan(6000)
  const inline = callsFor(OPINION_SCHEMA)[0].prompt.split('上一轮待审改动，仅供参考。当前工作树基于项目已提交版本。\n')[1]
  expect(inline.split('\n\n当前用户消息')[0]).toBe(diff.slice(0, 6000))
})
