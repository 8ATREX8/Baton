import { describe, expect, it } from 'vitest'
import type { JobInfo, ModelConnection } from '../../shared/types'
import { identifyModel } from '../../shared/modelIdentity'
import type { JobContext } from './context'
import { chatContinuation } from './executorSession'
import {
  applyConversationMemoryPatch,
  buildArchivedSummary,
  buildMemoryDistillPrompt,
  deriveConversationMemory,
  formatConversationMemoryForPrompt,
  formatMemorySyncNote,
  parseDistilledMemory,
  validateConversationMemoryPatch
} from './conversationMemory'

function makeTurn(overrides: Partial<JobInfo> = {}): JobInfo {
  return {
    id: 't1',
    conversationId: 't1',
    title: '初始任务',
    prompt: '构建跨平台桌面记账工具，要求离线优先并支持本地加密',
    repoPath: 'C:/repo',
    mode: 'manual',
    status: 'answered',
    createdAt: 1000,
    finishedAt: 2000,
    worktreePath: '',
    branch: 'baton/t1',
    baseBranch: 'main',
    subtasks: [],
    ...overrides
  }
}

describe('conversationMemory', () => {
  it('derives structured cross-mode memory automatically across 私聊 -> 讨论 -> 派单 turns', () => {
    const t1 = makeTurn({
      id: 't1',
      mode: 'manual',
      prompt: '开发记账工具：必须使用本地 SQLite，禁止上传云端',
      answer: '好的，我们确定离线优先方案。'
    })
    const t2 = makeTurn({
      id: 't2',
      parentId: 't1',
      mode: 'consensus',
      prompt: '讨论加密库与目录结构选型',
      createdAt: 2000,
      finishedAt: 3000,
      consensus: {
        opinions: [],
        synthesis: {
          decision: '采用 SQLCipher + 按模块分层目录',
          agreement: '离线安全和迁移脚本一致认可',
          dissent: '是否在首版引入多币种汇率缓存',
          nextSteps: ['初始化数据库层', '补充密钥派生单测']
        }
      }
    })
    const t3 = makeTurn({
      id: 't3',
      parentId: 't2',
      mode: 'auto',
      status: 'review',
      prompt: '按结论初始化数据库层',
      planSummary: '落地 SQLite 加密连接与基础表结构',
      createdAt: 3000,
      finishedAt: 4000,
      subtasks: [
        {
          id: 't3-db',
          key: 'db',
          title: '初始化数据库',
          prompt: '实现 db.ts',
          type: 'feature',
          difficulty: 2,
          acceptance: '单测通过',
          dependsOn: [],
          mustNotDo: ['不要引入远程同步 SDK'],
          status: 'passed',
          ladder: [],
          attempts: []
        }
      ],
      changedFiles: [{ path: 'src/db/sqlite.ts', status: 'A', additions: 80, deletions: 0 }]
    })

    const memory = deriveConversationMemory(t1, [t1, t2, t3])
    expect(memory.source).toBe('auto')
    expect(memory.coveredTurns).toBe(3)
    expect(memory.totalTurns).toBe(3)
    expect(memory.goal).toContain('开发记账工具')
    expect(memory.decisions).toContain('采用 SQLCipher + 按模块分层目录')
    expect(memory.decisions).toContain('落地 SQLite 加密连接与基础表结构')
    expect(memory.constraints).toContain('不要引入远程同步 SDK')
    expect(memory.openQuestions).toContain('初始化数据库层')
    expect(memory.openQuestions.some(q => q.includes('多币种汇率缓存'))).toBe(true)
    expect(memory.keyFiles).toEqual(['src/db/sqlite.ts'])

    const formatted = formatConversationMemoryForPrompt(memory)
    expect(formatted).toContain('【对话记忆简报')
    expect(formatted).toContain('采用 SQLCipher + 按模块分层目录')
    expect(formatted).toContain('不要引入远程同步 SDK')
    expect(formatted).toContain('src/db/sqlite.ts')
  })

  it('builds a bounded rollover archive for turns older than the verbatim window while preserving Turn 1', () => {
    const turns = Array.from({ length: 30 }, (_, i) => makeTurn({
      id: `t-${i + 1}`,
      parentId: i ? `t-${i}` : undefined,
      mode: i === 0 ? 'manual' : i % 3 === 0 ? 'consensus' : 'auto',
      prompt: i === 0 ? '核心建项需求：多端同步协议 V1' : `第 ${i + 1} 轮迭代需求 ` + '详'.repeat(120),
      answer: `第 ${i + 1} 轮结果 ` + '答'.repeat(120),
      createdAt: (i + 1) * 1000
    }))
    const archive = buildArchivedSummary(turns, undefined, 20)
    expect(archive).toBeDefined()
    expect(archive!).toContain('第 1 轮（私聊）')
    expect(archive!).toContain('核心建项需求：多端同步协议 V1')
    expect(archive!).toContain('第 10 轮')
    expect(archive!).not.toContain('第 11 轮')
    expect(Array.from(archive!).length).toBeLessThanOrEqual(4000)

    const derived = deriveConversationMemory(turns[0], turns)
    expect(derived.archivedSummary).toBe(archive)
    expect(formatConversationMemoryForPrompt(derived)).toContain('早期轮次归档摘要')
  })

  it('handles pinnedNotes edits, user overrides, resetToAuto, and strict patch validation', () => {
    const t1 = makeTurn({ id: 'r1', answer: '收到需求' })
    const t2 = makeTurn({ id: 'r2', parentId: 'r1', prompt: '第二轮', answer: '完成第二轮', createdAt: 2000 })

    // 1. Adding only pinnedNotes keeps source='auto' so derived fields still stay live.
    const pinned = applyConversationMemoryPatch(t1, [t1, t2], { pinnedNotes: ['永远不要修改数据库列名', '  ', '永远不要修改数据库列名'] }, undefined, 5000)
    expect(pinned.effective.source).toBe('auto')
    expect(pinned.effective.pinnedNotes).toEqual(['永远不要修改数据库列名'])
    expect(pinned.stored?.updatedAt).toBe(5000)
    expect(formatConversationMemoryForPrompt(pinned.effective)).toContain('固定约束（用户置顶，不可违背）')
    expect(formatMemorySyncNote(pinned.effective)).toContain('永远不要修改数据库列名')

    // 2. Editing structured fields switches source='user'.
    const rootWithPin: JobInfo = { ...t1, conversationMemory: pinned.stored }
    const edited = applyConversationMemoryPatch(rootWithPin, [rootWithPin, t2], {
      goal: '用户手工精修的目标',
      decisions: ['仅支持 Node 22+']
    }, undefined, 6000)
    expect(edited.effective.source).toBe('user')
    expect(edited.effective.goal).toBe('用户手工精修的目标')
    expect(edited.effective.decisions).toEqual(['仅支持 Node 22+'])
    expect(edited.effective.pinnedNotes).toEqual(['永远不要修改数据库列名'])

    // 3. resetToAuto reverts structured fields to auto while keeping pinnedNotes intact.
    const rootEdited: JobInfo = { ...t1, conversationMemory: edited.stored }
    const resetKeepPins = applyConversationMemoryPatch(rootEdited, [rootEdited, t2], { resetToAuto: true }, undefined, 7000)
    expect(resetKeepPins.effective.source).toBe('auto')
    expect(resetKeepPins.effective.goal).toContain('构建跨平台桌面记账工具')
    expect(resetKeepPins.effective.pinnedNotes).toEqual(['永远不要修改数据库列名'])
    expect(resetKeepPins.stored).toBeDefined()

    // 4. resetToAuto with empty pinnedNotes clears stored memory cleanly.
    const resetClearAll = applyConversationMemoryPatch(rootEdited, [rootEdited, t2], { resetToAuto: true, pinnedNotes: [] }, undefined, 8000)
    expect(resetClearAll.stored).toBeUndefined()
    expect(resetClearAll.effective.pinnedNotes).toEqual([])

    // 5. Validation rejects bad shapes.
    expect(() => validateConversationMemoryPatch(null)).toThrow('参数无效')
    expect(() => validateConversationMemoryPatch({ goal: 123 })).toThrow('核心目标')
    expect(() => validateConversationMemoryPatch({ pinnedNotes: 'not-array' })).toThrow('字符串数组')
    expect(() => validateConversationMemoryPatch({ decisions: [1] })).toThrow('字符串数组')
  })

  it('builds distillation prompts and parses AI memory while strictly preserving pinnedNotes and merging changed files', () => {
    const t1 = makeTurn({
      id: 'd1',
      prompt: '做一份代码审计平台',
      answer: '明确第一版范围',
      changedFiles: [{ path: 'src/audit.ts', status: 'A', additions: 20, deletions: 0 }]
    })
    const existing = {
      ...deriveConversationMemory(t1, [t1]),
      pinnedNotes: ['所有接口必须兼容旧版配置']
    }
    const prompt = buildMemoryDistillPrompt(t1, [t1], existing)
    expect(prompt).toContain('跨模式对话记忆整理器')
    expect(prompt).toContain('所有接口必须兼容旧版配置')
    expect(prompt).toContain('src/audit.ts')

    const parsed = parseDistilledMemory(
      {
        goal: '构建离线代码审计平台 MVP',
        decisions: ['采用只读沙盒执行器'],
        constraints: ['禁止访问公网'],
        openQuestions: ['确认报告导出格式'],
        keyFiles: ['src/report.ts']
      },
      t1,
      [t1],
      existing,
      { agent: 'google', model: 'gemini-4-neon-high' },
      { inputTokens: 1200, outputTokens: 240 },
      undefined,
      9000
    )
    expect(parsed).toMatchObject({
      source: 'ai',
      goal: '构建离线代码审计平台 MVP',
      decisions: ['采用只读沙盒执行器'],
      constraints: ['禁止访问公网'],
      openQuestions: ['确认报告导出格式'],
      pinnedNotes: ['所有接口必须兼容旧版配置'],
      keyFiles: ['src/report.ts', 'src/audit.ts'],
      coveredTurns: 1,
      totalTurns: 1,
      updatedAt: 9000,
      refreshedBy: { agent: 'google', model: 'gemini-4-neon-high' },
      refreshUsage: { inputTokens: 1200, outputTokens: 240 }
    })

    // Preserves AI brief on later read while reporting new totalTurns and newly changed files.
    const t2 = makeTurn({
      id: 'd2',
      parentId: 'd1',
      changedFiles: [{ path: 'src/new.ts', status: 'A', additions: 5, deletions: 0 }],
      createdAt: 3000
    })
    const rootSaved: JobInfo = { ...t1, conversationMemory: parsed }
    const derived = deriveConversationMemory(rootSaved, [rootSaved, t2])
    expect(derived.source).toBe('ai')
    expect(derived.coveredTurns).toBe(1)
    expect(derived.totalTurns).toBe(2)
    expect(derived.keyFiles).toEqual(['src/report.ts', 'src/audit.ts', 'src/new.ts'])
  })

  it('omits the memory block for trivial single-turn auto memories to keep simple chats lean', () => {
    const trivial = makeTurn({ id: 'solo', prompt: '你好', answer: '你好！' })
    const memory = deriveConversationMemory(trivial, [trivial])
    expect(formatConversationMemoryForPrompt(memory)).toBe('')
  })

  it.runIf(process.platform === 'win32')('tracks memoryUpdatedAt on native chat continuation (including antigravity-cli) and emits sync deltas only on updates', () => {
    const ref = { agent: 'agy', model: 'gemini-4-neon-high' }
    const model = { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', enabled: true, level: 'high' as const }
    const connection: ModelConnection = {
      id: 'agy',
      name: 'Antigravity',
      provider: 'google',
      protocol: 'antigravity-cli',
      tierCount: 3,
      models: [model]
    }
    const identity = identifyModel(ref, model, connection.provider, connection.protocol)
    const cwd = 'C:/wt/chat-1'
    const lease = { id: 'cw-1', base: 'abc', start: 'abc' }

    const root = makeTurn({
      id: 'c1',
      conversationId: 'c1',
      manualChat: true,
      permissionMode: 'plan',
      chatWorkspace: lease,
      conversationMemory: {
        goal: '实现记忆同步',
        decisions: [],
        constraints: [],
        openQuestions: [],
        keyFiles: [],
        pinnedNotes: ['规则一'],
        source: 'auto',
        coveredTurns: 1,
        updatedAt: 5000
      },
      chatSession: {
        id: '1aadc6ff-20f5-4860-8b83-029c79666faf',
        identity,
        permissionMode: 'plan',
        cwd,
        baseRevision: 'abc',
        usageTotal: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0 },
        memoryUpdatedAt: 5000
      }
    })
    const turn2 = makeTurn({
      id: 'c2',
      parentId: 'c1',
      conversationId: 'c1',
      manualChat: true,
      permissionMode: 'plan',
      chatWorkspace: lease
    })
    const jobs = new Map<string, JobInfo>([[root.id, root], [turn2.id, turn2]])
    const ctx = { store: { jobs, push: () => {} } } as unknown as JobContext

    // Unchanged memory -> resumes natively without extra sync note.
    const steady = chatContinuation(ctx, turn2, connection, ref, cwd)
    expect(steady?.native).toBe(true)
    expect(steady?.session?.id).toBe(root.chatSession!.id)
    expect(steady?.memorySyncNote).toBeUndefined()

    // User pins a new constraint -> memoryUpdatedAt advances -> resumed turn receives compact sync note.
    root.conversationMemory = {
      ...root.conversationMemory!,
      pinnedNotes: ['规则一', '不要修改旧接口'],
      updatedAt: 9000
    }
    const updated = chatContinuation(ctx, turn2, connection, ref, cwd)
    expect(updated?.session?.id).toBe(root.chatSession!.id)
    expect(updated?.memorySyncNote).toContain('对话记忆简报或固定约束已更新')
    expect(updated?.memorySyncNote).toContain('不要修改旧接口')

    // remember() snapshots the new memoryUpdatedAt onto turn2.chatSession.
    updated?.remember({
      sessionId: root.chatSession!.id,
      sessionUsageTotal: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 10 }
    })
    expect(turn2.chatSession?.memoryUpdatedAt).toBe(9000)
  })
})

it.runIf(process.platform === 'win32').each(['codex-cli', 'antigravity-cli'] as const)(
  'does not resume %s chat when per-turn hosted web search changes', protocol => {
  const ref = { agent: 'connection', model: 'example' }
  const model = { id: ref.model, label: 'Example', enabled: true, level: 'single' as const }
  const connection: ModelConnection = { id: ref.agent, name: 'Test', provider: protocol === 'codex-cli' ? 'openai' : 'google',
    protocol, tierCount: 1, models: [model] }
  const enabled = protocol === 'codex-cli' ? 'cached' : 'live'
  const identity = identifyModel(ref, model, connection.provider, connection.protocol)
  const cwd = 'C:/wt/chat-1', chatWorkspace = { id: 'chat-1', base: 'abc', start: 'abc' }
  const usageTotal = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const root = makeTurn({ id: 'root', conversationId: 'root', manualChat: true, permissionMode: 'plan', chatWorkspace,
    chatSession: { id: 'thread', identity, permissionMode: 'plan', cwd, baseRevision: 'abc', usageTotal } })
  const next = makeTurn({ id: 'next', conversationId: 'root', parentId: 'root', manualChat: true, permissionMode: 'plan', chatWorkspace })
  const ctx = { store: { jobs: new Map([[root.id, root], [next.id, next]]), push: () => {} } } as unknown as JobContext
  expect(chatContinuation(ctx, { ...next, webSearch: 'off' }, connection, ref, cwd)?.session?.id).toBe('thread')
  expect(chatContinuation(ctx, { ...next, webSearch: enabled }, connection, ref, cwd)?.session).toBeUndefined()
  root.chatSession!.webSearch = enabled
  expect(chatContinuation(ctx, { ...next, webSearch: 'off' }, connection, ref, cwd)?.session).toBeUndefined()
  next.webSearch = enabled
  const resume = chatContinuation(ctx, next, connection, ref, cwd)
  expect(resume?.session?.id).toBe('thread')
  resume?.remember({ sessionId: 'next-thread', sessionUsageTotal: usageTotal })
  expect(next.chatSession?.webSearch).toBe(enabled)
  expect(chatContinuation(ctx, { ...next, webSearch: undefined }, connection, ref, cwd)?.session).toBeUndefined()
})
