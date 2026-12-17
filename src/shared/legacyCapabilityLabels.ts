import { msg } from './locale'
import { capabilityNames, type Capability } from './octathlonData'
import type { Metric } from './octathlonRouting'

// Archived job evidence is rendered as it was stored. Never use these keys to classify or route a new task.
const legacyCapabilities:Record<string,string> = {
  get writing_and_instruction_following() { return msg('写作与指令遵循') }, get factual_accuracy() { return msg('知识与事实准确性') },
  get long_documents_and_multimodal() { return msg('长文档与图文理解') }, get math_and_rule_induction() { return msg('数学推导与规律归纳') },
  get exploration_and_planning() { return msg('探索、规划与纠错') }, get tool_use_and_workflows() { return msg('工具调用与工作流') },
  get frontend_visual_design() { return msg('前端视觉设计') }, get frontend_interaction() { return msg('前端交互与功能实现') },
  get backend_engineering() { return msg('后端服务与数据可靠性') }
}
const legacyBenchmarks:Record<string,string> = {
  get writing() { return msg('WritingBench · 综合写作') },
  get medscribe() { return msg('MedScribe · 临床访谈记录写作') },
  get design() { return msg('DesignArena · 前端对战胜率') },
  get copy() { return msg('21st Copy Bench · 自查后还原') },
  get ifbench() { return msg('IFBench · 指令遵循') },
  get omniscience() { return msg('AA-Omniscience v1.1 · 净分') },
  get mmlu() { return msg('Vals MMLU-Pro · 多学科知识') },
  get gdp() { return msg('GDP.pdf · 全部通过率') },
  get mmmu() { return msg('MMMU-Pro · 图文理解') },
  get valsMmmu() { return msg('Vals MMMU-Pro · 图文理解') },
  get hlab() { return msg('HLAB-Vals 1.1 · 法律文档处理') },
  get matharena() { return msg('MathArena · 加权预期表现') },
  get arc2() { return msg('ARC-AGI-2 · 半私有集') },
  get arc3() { return msg('ARC-AGI-3 · 半私有集') },
  get automation() { return msg('AutomationBench-AA · 部分得分') },
  get terminal() { return msg('Terminal-Bench 4.0 · 终端任务') },
  get aesthetic() { return msg('ModelDial · 视觉审美') },
  vibe:'Vals Vibe Code v1.1 · OpenHands',
  get frontend() { return msg('ModelDial · 前端交互') },
  get backend() { return msg('ModelDial · 后端工程') },
  get program() { return msg('ProgramBench · 程序重建') }
}
interface LegacyMetric {benchmark?:string; usd?:number | null; unit?:string}
export function capabilityLabel(key?:string) {
  if (key && Object.hasOwn(capabilityNames,key)) return capabilityNames[key as Capability]
  if (key && Object.hasOwn(legacyCapabilities,key)) return legacyCapabilities[key] + msg('（旧分类）')
  return key && key !== 'general' ? key : msg('通用')
}
export function metricSourceLabel(metric:Partial<Metric> & LegacyMetric | string) {
  const key = typeof metric === 'string' ? metric : metric.benchmark
  if (key) return Object.hasOwn(legacyBenchmarks,key) ? legacyBenchmarks[key] : key
  return typeof metric !== 'string' && metric.category && metric.category !== 'total' ?
    'Octathlon · ' + capabilityLabel(metric.category) : msg('Octathlon · 综合')
}
export function costLabel(m:Partial<Metric> & LegacyMetric) {
  if (typeof m.costCny === 'number') {
    return (typeof m.costPerTaskCny === 'number' ? '¥' + m.costPerTaskCny.toFixed(2) + msg(' / 题 · ') : '') +
      '¥' + m.costCny.toFixed(2) + (m.costScope === 'category' ? msg(' / 细类') : m.costScope === 'task' ? msg(' / 单题') : msg(' / 整套'))
  }
  if (typeof m.usd !== 'number') return msg('暂无可核对费用')
  const unit = m.unit === 'task' ? msg('题') : m.unit === 'generation' ? msg('次生成') : m.unit === 'leaderboard' ? msg('榜单所列成本') : msg('整项评测')
  return '$' + Number(m.usd.toPrecision(3)) + ' / ' + unit
}
