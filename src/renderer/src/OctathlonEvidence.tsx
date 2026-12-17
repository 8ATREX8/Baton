import { msg } from '../../shared/locale'
import type { OctathlonSnapshot, OctathlonPoint } from '../../shared/octathlon'
import './octathlon.css'

// Evidence for the capability panel and routing tier advice; the cost preview uses ARC-AGI-2.
export function OctathlonLoadNotice({ data, error }: { data?: OctathlonSnapshot; error: string }) {
  const detail = error || data?.error
  if (!error && !data?.offline) return detail ? <p role="status">{detail}</p> : null
  return <p className="oct-note" role="status">{msg("拉取 Octathlon 公开评测榜单失败。")}{data?.publishedAt ? msg('当前继续使用本地缓存快照（') + data.publishedAt.slice(0,10) + msg("）。") : msg('暂无可用的本地缓存快照。')}{msg("模型连接独立运行，正常对话与派单可继续使用。")}{detail && <><br/>{detail}</>}
  </p>
}

export const cny = (n: number | null | undefined) => n == null ? msg('缺费') : '¥' + n.toFixed(2)
export const scoreLabel = (n: number | null) => n == null ? '—' : n.toFixed(1)
export const scoreWithUnit = (n:number | null) => n == null ? msg('未评分') : scoreLabel(n) + msg(' 分')
export function priceDetails(p: OctathlonPoint) {
  return cny(p.costCny) + msg(' / 整套 · 覆盖 ') + (p.costTasks ?? msg('未知')) + '/' + p.suiteTasks + msg(' 题 · ') + (p.costBasis === 'subscription' ? msg('订阅计价') : p.costBasis ? msg('计价依据 ') + p.costBasis : msg('未提供计价依据'))
}

export function notesFor(p: OctathlonPoint) {
  return [p.provisional && msg('暂定'), p.ambiguous && (p.matchReason || msg('匹配不唯一')), p.score == null && msg('该维度未评分'), p.costPerTaskCny == null && msg('缺少可均摊费用'),
    p.costTasks !== p.suiteTasks && msg('计费覆盖不完整'), ...p.zeroReasons].filter(Boolean).join(' · ')
}
