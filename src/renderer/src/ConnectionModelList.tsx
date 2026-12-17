import { msg } from '../../shared/locale'
import { useState } from 'react'
import type { ConnectionModel, ModelConnection } from '../../shared/types'
import {
  confirmRetired, groupConnectionModels, isCatalogAvailable, keepAsManual, modelReasoning, removeModel, setDefault, updateFamilySelection
} from '../../shared/modelReasoning'
import { effortLabel } from './ui'

export default function ConnectionModelList({ connection, query, newIds, onChange }: {
  connection: ModelConnection; query: string; newIds: ReadonlySet<string>; onChange: (c: ModelConnection) => void
}) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const groups = groupConnectionModels(connection).filter(g => {
    const text = [g.id, g.label, ...g.options.flatMap(m => [m.id, m.label])].join(' ').toLowerCase()
    return terms.every(t => text.includes(t))
  })
  if (!groups.length) return <p className="model-empty" role="status">{terms.length ? msg('没有匹配的模型，试试其他名称或 ID。') : msg('在「连接管理」拉取模型目录，或在下方手动添加模型 ID。')}</p>

  function row(group: typeof groups[number], m: ConnectionModel) {
    const available = isCatalogAvailable(m, group.options,connection.protocol)
    const effort = modelReasoning(m,connection.protocol)?.effort
    const name = group.hasEfforts ? effortLabel(effort) : m.label
    const preferred = connection.defaultReasoning?.[group.id]
    const needsPublishedId = !!m.withdrawnId || !!m.reasoning?.effortInId ||
      (connection.protocol === 'gemini-cli' && !!m.reasoning)
    const status = [newIds.has(m.id) && msg('新增'),
      !m.unlisted && !available && msg('已选档暂不可派发 · 等待可调用的目录 ID'),
      m.unlisted && (!available ? (m.enabled ? msg('已勾选 · 目录暂缺 · 已退出派单') : msg('目录暂缺 · 已退出派单')) :
        m.source === 'manual' ? msg('目录未列出 · 手动保留') : msg('来源待确认 · 可派单'))].filter(Boolean)
    // Left: who the model is and its state; right: the default choice and the actions, wrapping together as one group.
    return <div key={m.id} className={'catalog-choice' + (group.hasEfforts ? ' child' : '') + (available ? '' : ' retired')}>
      <div className="catalog-identity">
        <label className="check">
          <input type="checkbox" aria-label={msg('启用选项 ') + m.id} checked={m.enabled}
            onChange={e => onChange(updateFamilySelection(connection,group.id,{model:m.id,enabled:e.target.checked}))}/>
          <span>{name}<small className="model-id mono">{m.withdrawnId ?? m.id}</small></span>
        </label>
        <input className="skill-note" type="text" maxLength={120} value={m.note ?? ''}
          placeholder={msg("特长备注（可选，供 SOUL 队长参考）")} aria-label={msg('特长备注 ') + m.id}
          onChange={event => onChange({...connection,models:connection.models.map(item=>item.id===m.id ?
            {...item,note:event.target.value.slice(0,120)} : item)})}/>
        {status.map(text => <small key={String(text)} className="catalog-status">{text}</small>)}
      </div>
      <div className="catalog-actions">
        {group.hasEfforts && <label className="check catalog-default" title={msg("此模型的首选默认档")}>
          <input type="radio" name={'default-' + group.id} aria-label={msg('设为默认 ') + m.id}
            checked={preferred === m.id} disabled={!available || !m.enabled}
            onChange={() => onChange(setDefault(connection,group.id,m.id))}/>{msg("默认")}</label>}
        {m.unlisted && !needsPublishedId && m.source !== 'manual' && <button type="button" className="link" aria-label={msg('保留为手动模型 ') + m.id}
          onClick={() => onChange(keepAsManual(connection,m.id))}>{msg("保留为手动模型")}</button>}
        {m.unlisted && m.source !== 'catalog' && <button type="button" className="link" aria-label={msg('确认已下线 ') + m.id}
          onClick={() => onChange(confirmRetired(connection,m.id))}>{msg("确认已下线")}</button>}
        <button type="button" className="link" aria-label={msg('移除选项 ') + m.id} onClick={() => onChange(removeModel(connection,m.id))}>{msg("移除")}</button>
      </div>
    </div>
  }

  return <div className="connection-model-scroll model-catalog">{groups.map(g => {
    const dispatch = <label className="check catalog-dispatch">
      <input type="checkbox" aria-label={msg('参与自动派单 ') + g.id} checked={g.options[0].dispatchable !== false}
        onChange={e => onChange(updateFamilySelection(connection,g.id,{dispatchable:e.target.checked}))}/>{msg("参与自动派单")}</label>
    if (!g.hasEfforts) return <div key={g.id} className="catalog-family">
      {g.options.map(m => row(g,m))}<div className="catalog-family-head">{dispatch}</div></div>
    const open = expanded.has(g.id)
    const enabled = g.options.filter(m => m.enabled).length
    return <div className="catalog-family" key={g.id}>
      <div className="catalog-family-head">
        <label className="check"><input type="checkbox" aria-label={msg('启用 ') + g.id} checked={enabled > 0}
          onChange={e => onChange(updateFamilySelection(connection,g.id,{enabled:e.target.checked}))}/>{g.label}</label>
        {dispatch}
        <button type="button" className="catalog-disclosure" aria-expanded={open}
          aria-label={(open ? msg('收起 ') : msg('展开 ')) + g.id + msg(' 推理档')} onClick={() => setExpanded(previous => {
            const next = new Set(previous)
            if (!next.delete(g.id)) next.add(g.id)
            return next
          })}>{msg("推理档 · 已选")} {enabled}/{g.options.length} {open ? '▴' : '▾'}</button>
      </div>
      {open && <>
        {!connection.defaultReasoning?.[g.id] && g.defaultModel && <p className="catalog-fallback">{msg("当前默认使用")} {g.defaultModel.id}{msg("。")}</p>}
        {connection.defaultReasoning?.[g.id] && g.defaultModel?.id !== connection.defaultReasoning[g.id] &&
          <p className="catalog-fallback">{msg("首选")} {connection.defaultReasoning[g.id]} {msg("暂不可用。")}{g.defaultModel ? msg('当前使用 ') + g.defaultModel.id : msg('当前没有可派档位')}{msg("。")}</p>}
        {g.options.map(m => row(g,m))}
      </>}
    </div>
  })}</div>
}
