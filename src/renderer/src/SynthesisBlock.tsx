import { msg } from '../../shared/locale'
import type { JobInfo, Synthesis } from '../../shared/types'
import Markdown from './Markdown'

/** Who summarized and how many answers the conclusion rests on, shown as quiet badges over the decision. */
export interface SynthesisMeta { leader?: string; included?: number; total?: number }

/** How many answered opinions the standing conclusion used: the ones picked for it, or every answer. */
export function synthesisMeta(job: JobInfo, leader?: string): SynthesisMeta {
  const { opinions = [], includedStreams } = job.consensus ?? {}
  const answered = opinions.filter(o => o.status === 'done').map(o => o.streamId)
  const included = includedStreams ? answered.filter(id => includedStreams.includes(id)).length : answered.length
  return { leader, included, total: opinions.length }
}

/**
 * The leader's conclusion as a structured card: the decision first, then what everyone agreed on and where they
 * differ side by side when there is room, then the steps to take. Shared by the conversation and the 结论 page.
 */
export default function SynthesisBlock({ synthesis, previous, className, meta }: {
  synthesis: Synthesis; previous?: boolean; className?: string; meta?: SynthesisMeta
}) {
  const counted = meta?.included !== undefined && !!meta.total
  return <div className={'turn-answer turn-synthesis synth' + (className ? ' ' + className : '')}>
    <section className="synth-decision" aria-label={msg("结论")}>
      <div className="synth-head">
        <b className={'synth-kicker' + (previous ? ' muted' : '')}>{previous ? msg('上次汇总') : msg('结论')}</b>
        {counted && <span className="synth-badge" title={msg("主导模型汇总时采用的意见份数")}>{msg("综合")} {meta.included}/{meta.total} {msg("份意见")}</span>}
        {meta?.leader && <span className="synth-badge" title={msg("负责汇总的主导模型")}>{msg("汇总 ·")} {meta.leader}</span>}
      </div>
      <Markdown source={synthesis.decision}/>
    </section>
    {(synthesis.agreement || synthesis.dissent) && <div className="synth-grid">
      {synthesis.agreement && <section className="synth-block agree" aria-label={msg("已达成共识")}><b>{msg("已达成共识")}</b><Markdown source={synthesis.agreement}/></section>}
      {synthesis.dissent && <section className="synth-block dissent" aria-label={msg("核心分歧与权衡")}><b>{msg("核心分歧与权衡")}</b><Markdown source={synthesis.dissent}/></section>}
    </div>}
    {!!synthesis.nextSteps.length && <section className="synth-steps" aria-label={msg("推荐落地步骤")}><b>{msg("推荐落地步骤")}</b>
      <ol>{synthesis.nextSteps.map((step, i) => <li key={i}><Markdown source={step}/></li>)}</ol></section>}
  </div>
}
