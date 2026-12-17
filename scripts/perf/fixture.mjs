// All data is synthetic. A fixed Sydney midnight keeps the role counts and bytes reproducible.
export const seed = 0x4241544f
export const midnight = Date.parse('2026-11-23T00:00:00+11:00')
export const now = midnight + 12 * 3600000
export const marker = 'SYNTHETIC-WORK-SUMMARY'
export const eventCount = 10000

export function makeJobs(refs) {
  let state = seed
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0)
  const usage = () => ({ inputTokens:100 + random() % 1000, outputTokens:25 + random() % 125,
    costUsd:(1 + random() % 100) / 100000 })
  const snap = Object.fromEntries(refs.map(ref => [ref.agent, { name:ref.agent, provider:ref.agent === 'claude' ? 'anthropic' : 'openai',
    models:Object.fromEntries(refs.filter(r => r.agent === ref.agent).map(r => [r.model, r.model])) }]))
  return Array.from({length:1000}, (_, i) => {
    const mode = ['auto','manual','consensus'][i % 3]
    const id = 'synthetic-' + String(i).padStart(4, '0')
    const start = midnight + (i % 4 === 0 ? -1500 : (random() % 600 - 300) * 1000)
    const job = { id, mode, title:'合成作业 ' + i, prompt:'Synthetic fixture ' + i, repoPath:'synthetic-project',
      worktreePath:'', branch:'', baseBranch:'main', status:'answered', subtasks:[], createdAt:start, startedAt:start, finishedAt:start + 10000,
      ...(i % 7 !== 0 && {connectionSnapshot:snap}), ...(i && i % 17 === 0 && {deletedAt:start + 15000}) }
    if (mode === 'manual') return {...job, manualChat:true, manual:refs[0], planStartedAt:start, planUsage:usage(), answer:'合成回复'}
    if (mode === 'consensus') return {...job, leader:refs[1], consensus:{
      opinions:refs.slice(0,2).map((ref, j) => ({ ref, streamId:id + '-op' + j, status:'done', startedAt:start, usage:usage(), recommendation:'合成意见' })),
      synthRef:refs[0], synthStartedAt:start + 5000, synthUsage:usage(),
      previousCalls:[{role:'opinion', ref:refs[0], startedAt:start - 1000, usage:usage()},
        {role:'synthesis', ref:refs[0], startedAt:start + 500, usage:usage()}] }}
    const reviews = () => refs.slice(0,2).map((ref, j) => ({ ref, pass:true, feedback:'', startedAt:start + 4000 + j, usage:usage() }))
    job.status = i === 0 ? 'failed' : 'merged'
    job.planRef = refs[0]
    job.planStartedAt = start
    job.planUsage = usage()
    job.finalReview = { ref:refs[0], startedAt:start + 8000, verdict:'pass', issues:[], summary:'合成终审', usage:usage() }
    job.reportSynthesis = { ref:refs[0], startedAt:start + 6000, usage:usage() }
    if (i % 2) job.roleAuthorization = {policy:'fixed', models:refs.map(({agent,model}) => ({
      identity:{connection:agent, provider:snap[agent].provider, optionId:model, modelId:model}, rank:3, billing:'subscription' }))}
    job.subtasks = ['edit','test'].map((key, j) => ({key, id:id + '-' + key, type:j ? 'test' : 'feature', title:key,
      description:'合成修改', acceptance:'合成检查', dependsOn:j ? ['edit'] : [], difficulty:3, status:i === 0 ? 'failed' : 'passed',
      ladder:refs, attempts:[{n:1, ref:refs[0], startedAt:start, execFinishedAt:start + 3000, finishedAt:start + 6500,
        result:i === 0 ? 'failed' : 'passed', usage:usage(), reviewers:refs.slice(0,2), reviews:reviews(),
        reviewHistory:[{revision:'a'.repeat(40), reviewers:refs.slice(0,2), reviews:reviews()}]}] }))
    return job
  })
}

export function makeEvents(taskId) {
  return Array.from({length:eventCount}, (_, i) => {
    let event
    if (i === 0) event = {kind:'phase', text:'第 1 次尝试 · 合成执行者'}
    else if (i === eventCount - 1) event = {kind:'phase', text:'✓ 完成'}
    else if (i === eventCount - 2) event = {kind:'phase', text:'验收'}
    else if (i === eventCount - 3) event = {kind:'text', text:marker}
    else if (i % 10 === 1) event = {kind:'tool', name:'Read', detail:'synthetic/doc-' + i}
    else if (i % 10 === 2) event = {kind:'tool_result', detail:'synthetic result ' + i, ok:true}
    else event = {kind:'text', text:'合成工作记录 ' + i}
    return { taskId, sequence:i, ts:midnight + i, event }
  })
}
