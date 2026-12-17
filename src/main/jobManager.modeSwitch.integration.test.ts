// Switching the way of working inside one conversation: 聊天 → 讨论 → 派单 on the discussion's conclusion.
// Shared fakes, fixtures and hooks live in jobManager.integration.kit.ts (imported first: it registers the agent mock).
import { ask, astra, auto, backends, callsFor, jobs, rendezvous, reopenManager, repo, script, settle, sonnet, sub, synthesis } from './jobManager.integration.kit'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { JobInfo, TurnSetup } from '../shared/types'
import { OPINION_SCHEMA, PLAN_SCHEMA } from './core/router'

const turnsOf = (id: string) => jobs.list().filter(j => (j.conversationId ?? j.id) === id).sort((a, b) => a.createdAt - b.createdAt)
const switchTo = (id: string, prompt: string, setup: TurnSetup, permission?: JobInfo['permissionMode']) =>
  jobs.followUp(id, prompt, undefined, permission, setup.mode === 'manual' || undefined, setup)

it.each(backends)('runs 聊天, then 讨论, then 派单 on the conclusion in one conversation and keeps every turn across a restart (%s)', async backend => {
  reopenManager(backend)
  script.exec = () => true
  script.execEvent = () => ({ kind: 'text', text: '项目现在用 node:test。' })
  const chat = await settle((await jobs.run({ repoPath: repo, mode: 'manual', manual: astra, manualChat: true, prompt: '这个项目用什么测试框架？',
    permissionMode: 'auto' })).id)
  expect(chat).toMatchObject({ mode: 'manual', status: 'answered', answer: '项目现在用 node:test。' })
  // Another conversation that never switches, to compare after the restart.
  const untouched = await settle((await ask()).id)
  const otherConversation = structuredClone(jobs.list().find(j => j.id === untouched.id)!)

  script.execEvent = () => undefined
  const discussion = await settle(switchTo(chat.id, '要不要换成 vitest？', { mode: 'consensus', leader: sonnet, participants: [astra, sonnet] }).id)
  expect(discussion).toMatchObject({ mode: 'consensus', status: 'answered', permissionMode: 'plan', conversationId: chat.id, parentId: chat.id,
    leader: sonnet, manualChat: undefined })
  expect(discussion.consensus!.opinions.map(o => [o.ref, o.status])).toEqual([[astra, 'done'], [sonnet, 'done']])
  expect(discussion.consensus!.synthesis).toEqual(synthesis)
  // The participants read the chat that came before, as context for the new question.
  const asked = callsFor(OPINION_SCHEMA).filter(c => c.prompt.includes('要不要换成 vitest'))
  expect(asked).toHaveLength(2)
  for (const call of asked) expect(call.prompt).toContain('项目现在用 node:test。')

  // 按结论执行 sends the conclusion as a 派单 message in the same conversation.
  script.plan = { summary: '按结论补边界用例', subtasks: [sub('edge')] }
  script.exec = (cwd, _model, prompt) => {
    const key = /write (\w+)\.txt/.exec(prompt)![1]
    writeFileSync(join(cwd, key + '.txt'), key)
    return true
  }
  const conclusion = ['要不要换成 vitest？', '讨论结论\n' + synthesis.decision, '下一步\n' + synthesis.nextSteps.join('\n')].join('\n\n')
  const work = await settle(switchTo(discussion.id, conclusion, { mode: 'auto', leader: astra }, 'acceptEdits').id)
  expect(work).toMatchObject({ mode: 'auto', status: 'review', permissionMode: 'acceptEdits', leader: astra, conversationId: chat.id,
    parentId: discussion.id, consensus: undefined, manual: undefined })
  expect(work.leaderGrant?.selected.connection).toBe(astra.agent)
  expect(work.roleAuthorization).toBeDefined()
  expect(callsFor(PLAN_SCHEMA).at(-1)!.prompt).toContain(synthesis.decision)
  expect(work.subtasks.map(s => s.status)).toEqual(['passed'])

  // The switches became the conversation's selection, so the next message in each way of working continues with it.
  const saved = (turns: JobInfo[]) => turns.map(j => [j.mode, j.status, j.permissionMode, j.leader ?? j.manual])
  const before = turnsOf(chat.id)
  expect(saved(before)).toEqual([['manual', 'answered', 'auto', astra], ['consensus', 'answered', 'plan', sonnet], ['auto', 'review', 'acceptEdits', astra]])
  expect(before[0]).toMatchObject({ conversationModel: astra, conversationParticipants: [astra, sonnet], conversationPermissionMode: 'acceptEdits',
    conversationStrategyId: work.strategyId })

  reopenManager(backend)
  const after = turnsOf(chat.id)
  expect(saved(after)).toEqual(saved(before))
  expect(after[0]).toMatchObject({ conversationModel: astra, conversationParticipants: [astra, sonnet], conversationPermissionMode: 'acceptEdits',
    conversationStrategyId: work.strategyId })
  expect(after[1].consensus?.synthesis).toEqual(synthesis)
  // A conversation that never switched reads back exactly as it was.
  expect(jobs.list().find(j => j.id === untouched.id)).toEqual(otherConversation)

  // A plain follow-up after the restart stays in 派单 with the leader picked at the switch.
  script.plan = { summary: '再补一个', subtasks: [sub('more')] }
  const next = await settle(jobs.followUp(work.id, '再补一个用例').id)
  expect(next).toMatchObject({ mode: 'auto', leader: astra, strategyId: work.strategyId })
})

it('refuses a switch while a turn runs or with what the new way of working cannot take, and adds nothing', async () => {
  const gate = rendezvous()
  script.plan = { summary: 's', subtasks: [sub('a')] }
  script.exec = async () => { await gate.ready; return true }
  const first = await auto()
  // Reaching the executor means planning and creating a worktree: well over waitFor's 1 s default on a busy machine.
  await vi.waitFor(() => expect(script.calls.some(c => c.startsWith('exec:'))).toBe(true), { timeout: 20_000 })
  expect(() => switchTo(first.id, '换成讨论', { mode: 'consensus', participants: [astra, sonnet] })).toThrow('请等当前回合结束后再切换工作方式')
  gate.release()
  await settle(first.id)

  const refused: [TurnSetup | unknown, string, JobInfo['permissionMode']?][] = [
    [{ mode: 'consensus', participants: [astra] }, '请选择 2–3 个互不相同的有效参与模型'],
    [{ mode: 'consensus', participants: [astra, astra] }, '请选择 2–3 个互不相同的有效参与模型'],
    [{ mode: 'consensus', participants: [astra, sonnet] }, '讨论投票始终只读', 'auto'],
    [{ mode: 'manual' }, '手动模型无效'],
    [{ mode: 'manual', manual: { agent: 'codex', model: 'missing' } }, '手动模型无效'],
    [{ mode: 'manual', manual: astra, strategyId: first.strategyId }, '只有派单可以选择派单规则'],
    [{ mode: 'manual', manual: astra, leader: sonnet }, '聊天不需要主导模型'],
    [{ mode: 'consensus', participants: [astra, sonnet], manual: astra }, '只有聊天可以指定单个模型'],
    [{ mode: 'bogus' }, '无效的工作方式'],
    ['consensus', '无效的工作方式']
  ]
  for (const [setup, message, permission] of refused)
    expect(() => jobs.followUp(first.id, '换个方式', undefined, permission, undefined, setup as TurnSetup)).toThrow(message)
  expect(turnsOf(first.id)).toHaveLength(1)
  expect(turnsOf(first.id)[0].conversationModel).toBeUndefined()

  // Naming the way of working the conversation already uses changes nothing: the saved selection applies.
  script.plan = { summary: 's', subtasks: [sub('b')] }
  const same = await settle(jobs.followUp(first.id, '继续', undefined, 'auto', undefined, { mode: 'auto', leader: sonnet }).id)
  expect(same).toMatchObject({ mode: 'auto', leader: first.leader })
})

it('lets the permission change again once a discussion switches to work', async () => {
  const discussion = await settle((await ask()).id)
  expect(() => jobs.updateConversationPermissionMode(discussion.id, 'ask')).toThrow('讨论投票始终只读')
  script.plan = { summary: 's', subtasks: [sub('c')] }
  const work = await settle(switchTo(discussion.id, '按结论做', { mode: 'auto' }, 'plan').id)
  // No leader picked: the dispatch rule's planner leads, as in a new conversation.
  expect(work).toMatchObject({ mode: 'auto', permissionMode: 'plan', leader: work.strategy!.planner })
  expect(jobs.updateConversationPermissionMode(work.id, 'ask').conversationPermissionMode).toBe('ask')
})
