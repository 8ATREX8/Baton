import { expect, it } from 'vitest'
import { checkInspection, MISSING_EXTERNAL_URL_WARNING, MISSING_WORKSPACE_PATH_WARNING } from './inspection'

it('passes external-read with direct URLs without adding a soft warning', () => {
  const res = checkInspection({
    findings: '上游仓库实现了双阶段钩子',
    limitations: '',
    evidence: [{ source: 'https://github.com/example/omo/blob/main/src/hook.ts', observation: '定义 beforeDispatch 与 afterDispatch' }]
  }, ['external-read'])
  expect(res.kind).toBe('passed')
  expect(res.softWarning).toBeUndefined()
  expect(res.text).toContain('上游仓库实现了双阶段钩子')
  expect(res.text).not.toContain('未覆盖或限制')
})

it('requests URL on first pass, then soft-passes with a forced limitation warning when substantive findings and evidence exist', () => {
  const withoutLimits = {
    findings: '论文指出自适应派单可降低 32% 成本',
    limitations: '',
    evidence: [{ source: 'ACM 2025 论文《Adaptive Model Routing》', observation: '第 4 节给出实验对比表' }]
  }
  const first = checkInspection(withoutLimits, ['external-read'])
  expect(first).toMatchObject({ kind: 'incomplete', missingSourceFormat: 'external-url' })

  const soft = checkInspection(withoutLimits, ['external-read'], { allowSoftSourceWarning: true })
  expect(soft).toMatchObject({ kind: 'passed', softWarning: true, missingSourceFormat: 'external-url' })
  expect(soft.text).toContain('论文指出自适应派单可降低 32% 成本')
  expect(soft.text).toContain('ACM 2025 论文《Adaptive Model Routing》')
  expect(soft.text).toContain('未覆盖或限制：' + MISSING_EXTERNAL_URL_WARNING)

  const withLongLimits = { ...withoutLimits, limitations: '检索摘要未提供原文链接。' + '限'.repeat(700) }
  const firstWithLimits = checkInspection(withLongLimits, ['external-read'])
  expect(firstWithLimits).toMatchObject({ kind: 'limited', missingSourceFormat: 'external-url' })
  const softWithLimits = checkInspection(withLongLimits, ['external-read'], { allowSoftSourceWarning: true })
  expect(softWithLimits).toMatchObject({ kind: 'passed', softWarning: true })
  expect(softWithLimits.text).toContain('检索摘要未提供原文链接')
  expect(softWithLimits.text).toContain(MISSING_EXTERNAL_URL_WARNING)
})

it('handles mixed workspace-read + external-read missing either half under soft warning mode', () => {
  const required = ['workspace-read', 'external-read'] as const
  const onlyUrl = {
    findings: '对比结论',
    limitations: '',
    evidence: [{ source: 'https://example.test/doc', observation: '文档说明' }]
  }
  expect(checkInspection(onlyUrl, required)).toMatchObject({ kind: 'incomplete', missingSourceFormat: 'workspace-path' })
  const softPath = checkInspection(onlyUrl, required, { allowSoftSourceWarning: true })
  expect(softPath).toMatchObject({ kind: 'passed', softWarning: true, missingSourceFormat: 'workspace-path' })
  expect(softPath.text).toContain(MISSING_WORKSPACE_PATH_WARNING)

  const onlyLocal = {
    findings: '对比结论',
    limitations: '无法直连上游',
    evidence: [{ source: 'src/main/core/router.ts', observation: '本地路由规则' }]
  }
  expect(checkInspection(onlyLocal, required)).toMatchObject({ kind: 'limited', missingSourceFormat: 'external-url' })
  const softUrl = checkInspection(onlyLocal, required, { allowSoftSourceWarning: true })
  expect(softUrl).toMatchObject({ kind: 'passed', softWarning: true, missingSourceFormat: 'external-url' })
  expect(softUrl.text).toContain('无法直连上游；' + MISSING_EXTERNAL_URL_WARNING)
})

it('always blocks empty findings, empty evidence, blank fields, and memory-only sources even when soft warning is allowed', () => {
  const opts = { allowSoftSourceWarning: true }
  expect(checkInspection({ findings: '', limitations: '无外网权限，拒绝用记忆猜测', evidence: [] }, ['external-read'], opts).kind).toBe('limited')
  expect(checkInspection({ findings: '', limitations: '', evidence: [{ source: '论文 A', observation: '摘要' }] }, ['external-read'], opts).kind).toBe('incomplete')
  expect(checkInspection({ findings: '有结论但没证据', limitations: '', evidence: [] }, ['external-read'], opts).kind).toBe('incomplete')
  expect(checkInspection({ findings: '有结论但来源为空', limitations: '', evidence: [{ source: '  ', observation: '观察' }] }, ['external-read'], opts).kind).toBe('incomplete')
  for (const memorySource of ['模型记忆', 'model memory', 'prior knowledge', '无', 'N/A']) {
    expect(checkInspection({
      findings: '凭记忆推测结论',
      limitations: '未联网',
      evidence: [{ source: memorySource, observation: '未检索外部资料' }]
    }, ['external-read'], opts).kind).toBe('incomplete')
  }
})
