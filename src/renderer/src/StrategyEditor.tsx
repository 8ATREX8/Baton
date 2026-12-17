import { msg } from '../../shared/locale'
import { useState } from 'react'
import type { ModelRef, Strategy } from '../../shared/types'
import { BANDS, BAND_NAMES, validateStrategy } from '../../shared/strategyRules'
import { cleanError, connectionLabel, modelLabel, type Models } from './ui'
import { defaultModels } from '../../shared/modelReasoning'
import GroupedModelPicker from './ModelPicker'

function ModelPicker({ label, value, models, excludeProvider, update }: {
  label: string; value: ModelRef; models: Models; excludeProvider?: string; update: (v: ModelRef) => void
}) {
  const allowed = Object.fromEntries(Object.entries(models).map(([agent,ms]) => {
    const saved = agent === value.agent ? ms.find(m => m.id === value.model && m.reasoning) : undefined
    const families = defaultModels(ms)
    return [agent, (saved && !families.some(m => m.id === saved.id) ? [...families,saved] : families).filter(m => (m.provider ?? agent) !== excludeProvider)]
  }))
  return <GroupedModelPicker label={label} showLabel={false} models={allowed} value={value} onChange={ref => { if (ref) update(ref) }}/>
}

export default function StrategyEditor({ initial, models, onClose, onSaved }: {
  initial: Strategy; models: Models; onClose: () => void; onSaved: (list: Strategy[]) => void
}) {
  const [s, set] = useState<Strategy>(() => structuredClone(initial))
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  let invalid = ''
  try { validateStrategy(s, models) } catch (err) { invalid = cleanError(err) }
  const issue = (label: string) => invalid.startsWith(label) && <span className="bad-text" role="alert">{invalid}</span>
  const options = Object.entries(models).flatMap(([agent, ms]) => defaultModels(ms).map(m => ({ agent, model: m.id })))
  const reviewers = s.reviewers ?? []
  const nextReviewer = options.find(r => !reviewers.some(other => r.agent === other.agent && r.model === other.model))
  async function save() {
    setSaving(true)
    try { onSaved(await window.baton.saveStrategy(s)) }
    catch (err) { setError(cleanError(err)) }
    finally { setSaving(false) }
  }
  return <fieldset className="strategy-editor"><legend>{msg("编辑自定义策略")}</legend>
    <label>{msg("名称")}<input aria-label={msg("策略名称")} value={s.name} onChange={e => set({ ...s, name: e.target.value })}/>{issue(msg('策略名称'))}</label>
    <label>{msg("描述")}<input aria-label={msg("策略描述")} value={s.description} onChange={e => set({ ...s, description: e.target.value })}/></label>
    <label>{msg("旧任务候补范围")}<select value={s.replacementPolicy ?? 'fixed'} onChange={e=>set({...s,
      replacementPolicy:e.target.value==='current-pool'?'current-pool':'fixed'})}>
      <option value="fixed">{msg("固定创建时的名单")}</option><option value="current-pool">{msg("允许同连接、同档位的当前策略候补")}</option>
    </select></label>
    {(['planner','reviewer'] as const).map((key, i) => <label key={key}>{[msg('规划'),msg('验收')][i]}<ModelPicker label={key} value={s[key]} models={models} update={ref => set({ ...s, [key]: ref })}/></label>)}
    {Object.entries(s.altReviewers ?? {}).map(([agent,ref]) => <div className="ladder-edit" key={agent}>
      <label>{connectionLabel(models,agent)} {msg("提交后的交叉验收")}<ModelPicker label={msg('交叉验收 ') + agent} models={models} value={ref} excludeProvider={models[agent]?.[0]?.provider ?? agent}
          update={replacement => set({ ...s, altReviewers: { ...s.altReviewers, [agent]: replacement } })}/>
      </label><button onClick={() => {
        const rest = { ...s.altReviewers }; delete rest[agent]; set({ ...s, altReviewers: rest })
      }}>{msg("移除")}</button>
    </div>)}
    <fieldset><legend>{msg("跨厂商验收优先顺序")}</legend>
      {reviewers.map((r,i) => <div key={i} className="ladder-edit">
        <ModelPicker label={msg('备选验收员 ') + (i+1)} value={r} models={models} update={v => set({ ...s, reviewers:reviewers.map((e,j) => i===j ? v : e) })}/>
        <button aria-label={msg("优先")} disabled={!i} onClick={() => {
          const next = [...reviewers]; [next[i-1],next[i]] = [next[i],next[i-1]]; set({ ...s, reviewers:next })
        }}>↑</button><button onClick={() => set({ ...s, reviewers:reviewers.length === 1 ? undefined : reviewers.filter((_,j) => i!==j) })}>{msg("移除")}</button>
      </div>)}
      <button className="link" disabled={!nextReviewer} onClick={() => nextReviewer && set({ ...s, reviewers:[...reviewers,nextReviewer] })}>{msg("＋ 添加验收员")}</button>
      {issue(msg('交叉验收'))}
    </fieldset>
    {BANDS.map(b => {
      const ladder = s.ladders[b]
      const replace = (next: ModelRef[]) => set({ ...s, ladders: { ...s.ladders, [b]: next } })
      const move = (i: number, to: number) => { const next = [...ladder]; [next[i], next[to]] = [next[to], next[i]]; replace(next) }
      const newRef = options.find(r => !ladder.some(l => l.agent === r.agent && l.model === r.model))
      return <fieldset key={b} data-band={b}><legend>{BAND_NAMES[b]}{msg("档")}</legend>
        {ladder.map((r,i) => <div className="ladder-edit" key={i}>
          <ModelPicker label={BAND_NAMES[b] + msg('档第') + (i+1) + msg('阶')} models={models} value={r} update={ref => replace(ladder.map((old,j) => i===j ? ref : old))}/>
          <button aria-label={msg("上移")} disabled={!i} onClick={() => move(i,i-1)}>↑</button><button aria-label={msg("下移")} disabled={i===ladder.length-1} onClick={() => move(i,i+1)}>↓</button>
          <button aria-label={msg('移除 ') + modelLabel(models,r)} onClick={() => replace(ladder.filter((_,j) => i!==j))}>{msg("移除")}</button>
        </div>)}
        <button className="link" disabled={!newRef || ladder.length>=4} onClick={() => newRef && replace([...ladder,newRef])}>{msg("＋ 增加一阶")}</button> {issue(BAND_NAMES[b]+msg('档'))}
      </fieldset>
    })}
    {(error || invalid) && <div className="error-box" role="alert">{error || invalid}</div>}
    <div className="actions"><button className="btn" onClick={onClose}>{msg("取消编辑")}</button><button className="btn primary" disabled={!!invalid || saving} onClick={save}>{msg("保存策略")}</button></div>
  </fieldset>
}
