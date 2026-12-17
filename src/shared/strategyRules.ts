import { msg } from './locale'
import type { AgentId, Band, ModelOption, ModelRef, Strategy } from './types'

export const BANDS: readonly Band[] = Object.freeze(['easy', 'medium', 'hard', 'design'] as const)
export const BAND_NAMES: Record<Band, string> = { get easy() { return msg('简单') }, get medium() { return msg('中等') }, get hard() { return msg('困难') }, get design() { return msg('设计') } }

export function validateStrategy(s: Strategy, options: Record<AgentId, ModelOption[]>) {
  if (!s || !/^custom-[a-z0-9-]{1,40}$/.test(s.id)) throw new Error(msg('策略标识必须以 custom- 开头，后接 1–40 个小写字母、数字或连字符'))
  if (typeof s.name !== 'string' || !s.name.trim()) throw new Error(msg('策略名称不能为空'))
  if (s.replacementPolicy !== undefined && !['current-pool','fixed'].includes(s.replacementPolicy)) throw new Error(msg('无效的旧任务候补范围'))
  function model(ref: ModelRef | undefined, label: string) {
    const option = ref && Object.hasOwn(options, ref.agent) && options[ref.agent]?.find(x => x.id === ref.model)
    if (!option) throw new Error(label + msg('模型无效'))
    if (s.allowedProvider && (option.provider ?? ref.agent) !== s.allowedProvider) throw new Error(label + msg('模型不属于限定供应商'))
    return option
  }
  model(s.planner, msg('规划'))
  model(s.reviewer, msg('验收'))
  if (s.reviewers !== undefined) {
    if (!Array.isArray(s.reviewers)) throw new Error(msg('候选验收模型列表无效'))
    for (const ref of s.reviewers) model(ref, msg('候选验收'))
    if (new Set(s.reviewers.map(r => r.agent + ':' + r.model)).size !== s.reviewers.length) throw new Error(msg('候选验收模型不能重复'))
  }
  for (const [id, ref] of Object.entries(s.altReviewers ?? {})) {
    const target = model(ref, msg('交叉验收'))
    if (!Object.hasOwn(options, id) || !options[id]?.length) throw new Error(msg('交叉验收来源连接无效'))
    if ((target.provider ?? ref.agent) === (options[id]?.[0]?.provider ?? id)) throw new Error(msg('交叉验收必须选择另一家模型'))
  }
  for (const band of BANDS) {
    const ladder = s.ladders?.[band]
    const label = BAND_NAMES[band] + msg('档')
    if (!Array.isArray(ladder) || ladder.length < 1 || ladder.length > 4) throw new Error(label + msg('需要 1–4 阶'))
    for (const ref of ladder) model(ref, label)
    if (new Set(ladder.map(r => r.agent + ':' + r.model)).size !== ladder.length) throw new Error(label + msg('阶梯模型不能重复'))
  }
}
