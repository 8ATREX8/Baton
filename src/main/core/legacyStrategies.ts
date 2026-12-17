import type { ModelRef, Strategy } from '../../shared/types'

// Historical jobs predating strategy snapshots only recorded a preset ID.
const haiku: ModelRef = { agent: 'claude', model: 'haiku' }
const sonnet: ModelRef = { agent: 'claude', model: 'sonnet' }
const opus: ModelRef = { agent: 'claude', model: 'opus' }
const luna: ModelRef = { agent: 'codex', model: 'gpt-6-luna@low' }
const sol: ModelRef = { agent: 'codex', model: 'gpt-6.2-sol@medium' }
const astraHigh: ModelRef = { agent: 'codex', model: 'gpt-6.2-astra@high' }
const astraMax: ModelRef = { agent: 'codex', model: 'gpt-6.2-astra@max' }

export const LEGACY_STRATEGIES: Strategy[] = [
  {
    id: 'codex-first', name: 'Codex 优先',
    description: '几乎全部交给 Codex，节省 Claude 额度；只有设计类任务优先用 Opus',
    planner: astraHigh, reviewer: sol, altReviewers: { codex: sonnet, claude: astraHigh },
    ladders: { easy: [luna, sol, astraMax], medium: [sol, astraMax], hard: [astraMax, opus], design: [opus, astraMax] }
  },
  {
    id: 'balanced', name: '均衡',
    description: '简单活交给 Claude Haiku（快），中高难度交给 Codex，设计类交给 Opus',
    planner: astraHigh, reviewer: haiku, altReviewers: { codex: sonnet, claude: astraHigh },
    ladders: { easy: [haiku, sol, astraMax], medium: [sol, sonnet, astraMax], hard: [astraMax, opus], design: [opus, astraMax] }
  },
  {
    id: 'quality', name: '质量优先',
    description: '一开始就用强模型，Opus 与 Astra max 互为后备',
    planner: opus, reviewer: astraHigh, altReviewers: { codex: opus, claude: astraHigh },
    ladders: { easy: [sol, astraMax], medium: [astraMax, opus], hard: [opus, astraMax], design: [opus, astraMax] }
  }
]
