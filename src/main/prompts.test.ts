import { expect, it } from 'vitest'
import type { Attempt, JobInfo, PlannedSubtask } from '../shared/types'
import { COMPACT_BLOCKED_MARKER, COMPACT_DONE_MARKER } from '../shared/dispatchTransport'
import { latestReviewRejection } from './jobs/handoffLedger'
import { ALTAR_WORK_KERNEL, buildExecutorPromptParts, executorPrompt, finalReviewPrompt, NEEDS_PROJECT_MARKER, plannerPrompt, reportPrompt, reviewerPrompt } from './prompts'

it('keeps the Altar Work kernel within 450 characters and limits the dispatch prompt to this step', () => {
  expect(ALTAR_WORK_KERNEL.length).toBeLessThanOrEqual(450)
  expect(ALTAR_WORK_KERNEL).not.toMatch(/Lead|DISPATCH|SELF/)
  for (const transportMode of ['pseudo-4b','pseudo-4b-self'] as const) {
    const inputs = {...task,type:'feature' as const,prompt:'specific change',acceptance:'specific acceptance',
      writePaths:['src/update.ts'],contextPaths:['src/context.ts'],mustNotDo:['retain fixture']}
    const work = buildExecutorPromptParts(inputs,'unrelated plan',[],undefined,'node check.cjs',[],
      {transportMode,projectRules:'stable project rules\n \n'})
    expect(work.systemPrefix).toBe(ALTAR_WORK_KERNEL + '\n\nstable project rules')
    expect(work.systemPrefix).toContain('{"s":"OK"}')
    expect(work.systemPrefix).toContain('{"s":"BLOCKED"')
    for (const value of ['specific change','specific acceptance','src/update.ts','src/context.ts','retain fixture','node check.cjs'])
      expect(work.userBody).toContain(value)
    expect(work.userBody).not.toMatch(/unrelated/)
    expect(work.userBody).not.toContain('stable project rules')
    for (const projectRules of [undefined,'',' \n\t']) {
      const empty = buildExecutorPromptParts(inputs,undefined,[],undefined,undefined,[],{transportMode,projectRules})
      expect(empty.systemPrefix).toBe(ALTAR_WORK_KERNEL)
    }
    const inspect = buildExecutorPromptParts({...inputs,type:'inspect'},undefined,[],undefined,undefined,[],{transportMode})
    expect(inspect.systemPrefix).toContain('findings 简述')
    expect(inspect.systemPrefix).not.toContain(ALTAR_WORK_KERNEL)
  }
})


it('keeps stable instructions ahead of changing plan, task, host evidence and revision data',()=>{
  const edits = (prompt:string) => ({...task,type:'simple_edit' as const,prompt,acceptance:'accept '+prompt})
  const finals = (prompt:string) => ({prompt,planSummary:'plan '+prompt,subtasks:[]} as unknown as JobInfo)
  const variants = ['a-unique','b-unique'] as const
  const prefix=(prompt:string,marker:string)=>{
    const i=prompt.indexOf(marker)
    expect(i).toBeGreaterThan(95)
    return prompt.slice(0,i)
  }
  const compare=(build:(key:string)=>string,marker:string)=>{
    const [a,b]=variants.map(build)
    expect(prefix(a,marker)).toBe(prefix(b,marker))
    expect(prefix(a,marker)).not.toMatch(/a-unique|b-unique/)
    expect(a).toContain('a-unique')
    expect(b).toContain('b-unique')
  }
  compare(key=>plannerPrompt(key,'routing '+key),'本轮路由与范围：')
  compare(key=>executorPrompt(edits(key),'plan '+key,[],undefined,'check '+key),'本轮任务：')
  compare(key=>executorPrompt({...task,prompt:key},undefined,[]),'本轮任务：')
  compare(key=>reviewerPrompt(edits(key),'+diff '+key,'evidence '+key,'sha '+key),'\n任务：')
  compare(key=>finalReviewPrompt(finals(key),'+diff '+key),'原始命令')
  expect(reviewerPrompt(edits('a-unique'),'+diff a-unique','evidence a-unique','sha a-unique').trimEnd())
    .toMatch(/sha a-unique[^\n]*\n<<<\n\+diff a-unique\n>>>$/)
})

const task: PlannedSubtask = { key:'step',title:'步骤',prompt:'目标',acceptance:'结果可见',type:'inspect',difficulty:2,dependsOn:[] }

it.each(['prefix-cache', 'compact+prefix-cache'] as const)('splits stable rules from changing task and retry context in %s', transportMode => {
  const parts = (key: string) => buildExecutorPromptParts({
    ...task,type:'feature',prompt:'task ' + key,acceptance:'accept ' + key
  }, 'plan ' + key, [{n:1,startedAt:1,ref:{agent:'codex',model:'fixture'},result:'failed',feedback:'retry ' + key}],
  undefined, 'check ' + key, [], {transportMode,projectRules:'stable repo rule'})
  const first = parts('alpha'), second = parts('beta')
  expect(first.systemPrefix).toBe(second.systemPrefix)
  expect(first.systemPrefix).toContain('stable repo rule')
  expect(first.systemPrefix).toContain('从正常用户入口验证新增行为')
  expect(first.systemPrefix).toContain(NEEDS_PROJECT_MARKER)
  expect(first.systemPrefix).not.toMatch(/alpha|beta/)
  expect(first.systemPrefix.includes(COMPACT_DONE_MARKER)).toBe(transportMode === 'compact+prefix-cache')
  for (const item of ['task alpha','accept alpha','plan alpha','check alpha','retry alpha']) expect(first.userBody).toContain(item)
  expect(first.userBody).not.toContain('stable repo rule')
  expect(first.handoffChars).toBe(first.userBody.slice(first.userBody.indexOf('\n\n作业内交接账本')).length)
})

it('requests a marker-only compact success and preserves structured inspection instructions', () => {
  const write = {...task,type:'feature' as const}
  const compact = buildExecutorPromptParts(write,undefined,[],undefined,undefined,[],{transportMode:'compact'})
  expect(compact.systemPrefix).toContain('只输出单独一行 ' + COMPACT_DONE_MARKER)
  expect(compact.systemPrefix).toContain('第一行单独写 ' + COMPACT_BLOCKED_MARKER)
  expect(compact.systemPrefix).toContain('不超过 200 字符')
  expect(compact.systemPrefix).toContain(NEEDS_PROJECT_MARKER)
  expect(executorPrompt(write,undefined,[])).not.toContain(COMPACT_DONE_MARKER)
  const inspect = {...task,requiredTools:['external-read' as const]}
  const compactInspect = buildExecutorPromptParts(inspect,undefined,[],undefined,undefined,[],{transportMode:'compact'})
  expect(compactInspect.systemPrefix + '\n\n' + compactInspect.userBody).toBe(executorPrompt(inspect,undefined,[]))
  const cachedInspect = buildExecutorPromptParts(inspect,undefined,[],undefined,undefined,[],{transportMode:'compact+prefix-cache'})
  expect(cachedInspect.systemPrefix).toContain('findings 简述')
  expect(cachedInspect.systemPrefix).not.toMatch(/BATON_DONE|BATON_BLOCKED|https:/)
  expect(cachedInspect.userBody).toContain('引用实际核对的来源 URL')
})

it('requests representative local and public evidence, either separately or in the same inspection', () => {
  const prompt = plannerPrompt('核对项目与官方指南','')
  expect(prompt).toContain('读取项目快照用 workspace-read，检索外部公开资料用 external-read')
  expect(prompt).toContain('拆为两个调查步骤，也可以在同一步同时声明两项')
})

it('instructs the selected inspector according to the evidence required on this step', () => {
  const local = executorPrompt(task,undefined,[])
  expect(local).toContain('引用实际核对的项目相对路径')
  expect(local).not.toContain('只读检索获取外部公开资料')
  const remote = executorPrompt({...task,requiredTools:['external-read']},undefined,[])
  expect(remote).not.toContain('引用实际核对的项目相对路径')
  expect(remote).toContain('引用实际核对的来源 URL')
  expect(remote).toContain('优先把 https://... 写入 evidence[].source')
  expect(remote).toContain('确无直链时写明具体文献、文档或项目名称并在 limitations 说明')
  expect(remote).toContain('在 limitations 写明缺少的证据')
  const both = executorPrompt({...task,requiredTools:['workspace-read','external-read']},undefined,[])
  expect(both).toContain('引用实际核对的项目相对路径')
  expect(both).toContain('引用实际核对的来源 URL')
  const summary = reportPrompt({
    id:'j',title:'调研',prompt:'查外部资料',repoPath:'',mode:'auto',status:'running',createdAt:1,
    worktreePath:'',branch:'',baseBranch:'main',planSummary:'外部调研',subtasks:[]
  } as JobInfo)
  expect(summary).toContain('未附直链 URL')
  expect(summary).toContain('不将未直连核实的线索包装为已验证事实')
})

it.each<[PlannedSubtask['type'],string]>([
  ['simple_edit','直接受影响的调用'], ['docs','示例和操作步骤'], ['feature','正常用户入口'],
  ['test','指定输入及用户可观察的结果'], ['refactor','原有调用入口'], ['debug','相同输入复验'],
  ['design','接口、依赖关系'], ['inspect','逐项记录证据来源']
])('includes the %s work instructions, explicit constraints and reference-only context', (type,guidance) => {
  const prompt = executorPrompt({...task,type,mustDo:['保留旧编号'],mustNotDo:['修改全局配置'],contextPaths:['docs/接口.md']},'',[])
  for (const text of [guidance,'必须完成：["保留旧编号"]','禁止事项：["修改全局配置"]',
    '仅作阅读线索，仍按本轮权限访问','docs/接口.md']) expect(prompt).toContain(text)
})

it('guides planner and reviewer to separate verifyBy manual outcomes from offline auto verification', () => {
  const plan = plannerPrompt('实现桌面弹窗并接入真实账号登录', '')
  expect(plan).toContain('verifyBy: "manual"')
  expect(plan).toContain('真实账号登录')
  expect(plan).toContain('严禁要求断网沙盒内的 AI 产出现场联网证据')
  const review = reviewerPrompt({
    ...task, type: 'feature',
    outcomes: [{ key: 'desktop', title: '桌面目检', steps: '真机打开窗口', rejectWhen: '逻辑缺失', protocols: [], verifyBy: 'manual' }]
  }, '+diff', 'host ok')
  expect(review).toContain('verifyBy: "manual"')
  expect(review).toContain('当全部 auto 项通过且 0 条 rejected 时 pass=true')
})

it('keeps free-form executor handoffs out of automatic acceptance and rejection criteria', () => {
  const prompt = plannerPrompt('先改规范化，再用已交付接口渲染', '')
  expect(prompt).toContain('acceptance 与 outcomes（含 steps 和 rejectWhen）只能依据候选提交差异、仓库文件或项目配置的宿主检查')
  expect(prompt).toContain('禁止把执行者的自由回复文本或口头交接说明列为 auto 验收项或退回条件')
  expect(prompt).toContain('前置 inspect 的 findings 和已集成源码传递')
})

it('routes required runtime checks to the host and sets terminal boundaries per seat',()=>{
  expect(plannerPrompt('fix','')).toContain('不得要求审阅者自己执行终端命令')
  expect(plannerPrompt('fix','')).toContain('项目配置的宿主检查（checkCommand）')
  const filesOnly = reviewerPrompt(task,'+diff','host ok','sha')
  expect(filesOnly).toContain('不要调用 run_command、Bash 或任何终端命令')
  expect(filesOnly).toContain('源码中发现的真实缺陷必须标 rejected')
  expect(filesOnly).toContain('要求的宿主检查未跑则标 host-pending')
  const withCommands = reviewerPrompt(task,'+diff','host ok','sha',undefined,true)
  expect(withCommands).toContain('按现有沙盒权限运行只读命令')
  expect(withCommands).not.toContain('不要调用 run_command')
})

it('includes tiered blocking vs non-blocking review rubric on first review without scope freeze', () => {
  const first = reviewerPrompt({ ...task, type: 'feature' }, '+const a = 1', 'host ok', 'abc123')
  expect(first).toContain('评审分级红线（阻塞缺陷 vs 非阻塞改进）')
  expect(first).toContain('必须退回（pass=false / rejected）')
  expect(first).toContain('核心用户需求未落实')
  expect(first).toContain('不得退回（写入 followUps 供后续跟进')
  expect(first).toContain('代码风格偏好、可选重构、超出本次需求范围的历史老配置极深边缘加固、额外防御性优化')
  expect(first).not.toContain('本轮为复审')
  expect(first).not.toContain('复审范围冻结要求')
})

it('attaches prior rejection defect summary and scope-freeze directives on re-review', () => {
  const ref = { agent: 'codex', model: 'sol' }
  const attempts: Attempt[] = [
    {
      n: 1, ref, startedAt: 1, finishedAt: 2, result: 'failed', cause: 'quality',
      failureCode: 'review-rejected', feedback: '【Codex Sol】保存设置后未持久化开关状态',
      reviews: [{
        ref, pass: false, feedback: '保存设置后未持久化开关状态',
        outcomes: [{ key: 'persist', delivery: 'step', title: '持久化', steps: '保存并重启', rejectWhen: '状态丢失', status: 'rejected', revision: 'rev1', protocols: [], evidence: '重启后 toggle 重置为 false' }]
      }]
    },
    { n: 2, ref, startedAt: 3, finishedAt: 4, result: 'failed', cause: 'quality', failureCode: 'check-failed', feedback: '检查命令未通过：test failed' },
    { n: 3, ref, startedAt: 5 }
  ]
  expect(latestReviewRejection(attempts, attempts[0])).toBeUndefined()
  const prior = latestReviewRejection(attempts, attempts[2])
  expect(prior).toMatchObject({ attemptN: 3, priorAttemptN: 1, rejectedCount: 1 })
  expect(prior?.feedback).toContain('保存设置后未持久化开关状态')
  expect(prior?.feedback).toContain('persist：重启后 toggle 重置为 false')

  const prompt = reviewerPrompt({ ...task, type: 'feature' }, '+const fixed = true', 'host ok', 'abc123', prior)
  expect(prompt).toContain('本轮为复审（第 3 次尝试，此前已因评审退回 1 次）')
  expect(prompt).toContain('上一轮（第 1 次尝试）退回的阻塞缺陷摘要')
  expect(prompt).toContain('保存设置后未持久化开关状态')
  expect(prompt).toContain('复审范围冻结要求')
  expect(prompt).toContain('只核对上一轮列出的阻塞缺陷是否已修复')
  expect(prompt).toContain('核对本次修复改动本身是否引入了新的真实 bug 或测试回归')
  expect(prompt).toContain('禁止在复审轮不断追加全新的边缘兼容或重构要求')
})
