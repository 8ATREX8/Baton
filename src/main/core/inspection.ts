import type { InspectTool } from '../../shared/types'

export interface Inspection {
  findings: string
  limitations: string
  evidence: {source:string; observation:string}[]
  outcomes?: unknown
  retainPlan?: boolean // advisory only, when prompted for a bounded downstream edit
}

export interface CheckInspectionOptions {
  /** Allow passing substantive findings + evidence with an explicit limitation warning when bare URL / local path format is still absent after retry. */
  allowSoftSourceWarning?: boolean
}

export interface InspectionCheck {
  kind: 'passed' | 'limited' | 'incomplete'
  text: string
  missingSourceFormat?: 'external-url' | 'workspace-path'
  softWarning?: true
}

export const MISSING_EXTERNAL_URL_WARNING = '部分外部来源未附直链 URL，结论仅作线索参考，请自行核实原始资料'
export const MISSING_WORKSPACE_PATH_WARNING = '部分本地工作区来源未附项目相对路径，结论仅作线索参考，请自行核实本地代码'

const MEMORY_ONLY_SOURCE = /^(?:模型记忆|个人记忆|记忆|已有知识|训练数据|先验知识|无|暂无|无来源|none|n\/a|memory|model memory|prior knowledge|internal knowledge)$/i

export function checkInspection(value?: Inspection, required?: readonly InspectTool[], options?: CheckInspectionOptions): InspectionCheck {
  if (typeof value?.findings !== 'string' || typeof value.limitations !== 'string') {
    return {kind:'incomplete',text:'调查需要返回发现、证据和覆盖限制。'}
  }
  const facts = value.findings.trim(), limits = value.limitations.trim().slice(0,600)
  if (!facts && limits) return {kind:'limited',text:limits}
  const requireExternal = !!required?.includes('external-read')
  const evidence = Array.isArray(value.evidence) ? value.evidence.filter(e =>
    typeof e?.source === 'string' && e.source.trim() &&
    !(requireExternal && MEMORY_ONLY_SOURCE.test(e.source.trim())) &&
    typeof e.observation === 'string' && e.observation.trim()) : []
  if (!facts || !evidence.length) return {kind:'incomplete',text:'请补充实际查到的结论，并给出至少一项来源和对应观察。零条结果也请列出查询范围。'}
  let missingSourceFormat: InspectionCheck['missingSourceFormat']
  if (requireExternal) {
    const hasUrl = (item: Inspection['evidence'][number]) => /https?:\/\/[^\s)]+/i.test(item.source)
    missingSourceFormat = !evidence.some(hasUrl) ? 'external-url' :
      required?.includes('workspace-read') && evidence.every(hasUrl) ? 'workspace-path' : undefined
    if (missingSourceFormat && !options?.allowSoftSourceWarning) {
      const missing = missingSourceFormat === 'external-url' ? '外部资料的来源 URL' : '本地工作区的来源路径'
      return {
        kind: limits ? 'limited' : 'incomplete',
        missingSourceFormat,
        text: '本项调查缺少' + missing + (limits ? '。' + limits : '，请分别列出来源与观察。')
      }
    }
  }
  const warning = missingSourceFormat === 'external-url' ? MISSING_EXTERNAL_URL_WARNING :
    missingSourceFormat === 'workspace-path' ? MISSING_WORKSPACE_PATH_WARNING : undefined
  const combinedLimits = [limits, warning].filter(Boolean).join('；')
  const entries = evidence.slice(0,3).map(e => e.source.trim().slice(0,150) + ' — ' + e.observation.trim().slice(0,220))
  return {
    kind: 'passed',
    ...(warning && { softWarning: true as const, missingSourceFormat }),
    text: (facts.length > 2400 ? facts.slice(0,2400)+'…（已截取摘要）' : facts) +
      '\n证据：' + entries.join('\n') + (combinedLimits ? '\n未覆盖或限制：' + combinedLimits : '')
  }
}
