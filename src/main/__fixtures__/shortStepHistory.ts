import type { JobInfo, ModelRef } from '../../shared/types'

/** Chronological input for the default 20-turn window, close to the JSON limit after escaping. */
export function shortStepHistory(mode: 'consensus' | 'manual', repoPath: string, manual?: ModelRef): JobInfo[] {
  const question = '\u0001'.repeat(1194) + 'KEEP-Q'
  const decision = '\u0001'.repeat(1194) + 'KEEP-D'
  const answer = '\u0001'.repeat(1259) + 'KEEP-A'
  const older = '🔥'.repeat(14)
  return Array.from({ length: 20 }, (_, index): JobInfo => {
    const recent = index >= 17
    const turn = {
      id: 'turn-' + index, conversationId: 'turn-0', parentId: index ? 'turn-' + (index - 1) : undefined,
      title: '对话', repoPath, worktreePath: '', branch: '', baseBranch: 'main',
      status: 'answered' as const, createdAt: index + 1, subtasks: []
    }
    if (mode === 'manual' && recent) {
      return { ...turn, mode, manual, manualChat: true, prompt: question, answer }
    }
    const synthesis = mode === 'manual'
      ? { decision: '答'.repeat(500), agreement: '同'.repeat(500), dissent: '异'.repeat(500), nextSteps: ['首'] }
      : {
          decision: recent ? decision : older, agreement: recent ? '同'.repeat(3500) : older,
          dissent: recent ? '异'.repeat(3500) : older, nextSteps: ['验收']
        }
    const prompt = mode === 'manual' ? '问'.repeat(500) : recent ? question : older
    return { ...turn, mode: 'consensus', prompt, consensus: { opinions: [], synthesis } }
  })
}
