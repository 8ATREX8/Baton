import { currentLocale, msg, type MessageKey } from '../../shared/locale'

// Match only messages emitted for this field. Provider errors, model output and user data stay verbatim.
const quotaReasons = new Set<string>([
  '预算已用完',
  '正在使用付费额度',
  '额度已用尽',
  '套餐额度已用尽，按设置自动避开',
  '连接不可用',
  'Claude 需要重新登录',
  '请在 Claude 登录窗口完成授权',
  'Claude 登录未完成，请点击「需要登录」重试',
  'Claude 仍需要登录，请重新打开登录窗口并完成授权',
  '无法确认 Claude CLI 登录状态，请检查连接后重试',
  '每日 Token 上限为 0，已暂停调用',
  '每日美元上限为 0，已暂停调用',
  '已达每日 Token 上限',
  '已达每日美元上限',
  '今日费用不完整，已暂停。请核对模型单价或改用 Token 上限',
  '今日 Token 用量不完整，已暂停。请检查连接或调整上限'
] satisfies MessageKey[])

const goalReasons = new Set<string>([
  'Baton 已重启，继续前请核对目标与候选。',
  '已手动暂停，保留当前候选。',
  '已取消目标，未删除候选。',
  '宿主检查已通过，请逐项核对当前版本。',
  '复验已停止，候选已保留。',
  '已完成聊天答复；没有可作代码验收的本轮改动。',
  '已核对当前候选的本地检查；未自动合并或验证外部交付。',
  '检查已中断，候选已保留。',
  '全量检查未通过',
  '已停止当前执行，保留候选，可手动继续。',
  '触发用量限制，已停止派出后续轮次。',
  '终审未通过，候选已保留。',
  '当前只得到答复，没有可验收的代码候选。',
  '聊天目标的当前阶段未通过，已保留答复与候选；没有自动改换模型或权限。',
  '派单未通过；不自动重复没有进展的轮次，候选和诊断已保留。',
  '已完成只读答复；没有代码验收，外部结果仍需独立核对。',
  '工作台已更新候选，请继续目标以重新验证当前版本。',
  '检查设置已变化，请继续目标以重新验证当前版本。',
  '检查设置已变化，请重新验证此版本。',
  '候选包含已批准清单之外的改动，已留在隔离工作树；请先人工核对，目标不会自动继续或验收。',
  '模型报告目标受阻；请先核对答复或补充条件。',
  '模型未说明已完成或有明确的下一步，已停止自动续跑。',
  '下一阶段没有看到新进展，已停止自动续跑。',
  '达到本次聊天目标的自动阶段上限，已保留进度，可手动继续。',
  '目标补修包含未授权的文件改动，未验收或集成。',
  '候选已保留。请在「设置 → 当前项目」配置并启用全量检查，再手动继续目标。',
  '项目全量检查配置已改变，请核对后继续。',
  '候选含人工放行项，不能将其标为自动验收通过。',
  '无法确认当前集成候选，请先核对工作台。',
  '本轮目标没有保留下来的净代码改动，不能标为代码验收通过。',
  '当前候选不包含每个子任务已验收的版本。',
  '候选、目标分支或检查配置已变化，请重新验证。',
  '当前分支与已验收版本不一致，请重新验证工作台候选。',
  '会话分支已经变化，请从对应版本的聊天候选合并',
  '当前工作树未检出目标分支',
  '主仓库有进行中的 Git 操作',
  '当前 Git 版本无法安全合并有本地改动的主仓库',
  '目标分支与候选提交存在 Git 合并冲突',
  '本地文件需要先处理',
  '无法完成主仓库合并预检',
  '合并前全量检查未获授权',
  '合并前全量检查改变了待验证代码，请核对检查命令。',
  '当前项目未配置全量检查命令，请在「设置 → 当前项目」填写后再运行全量检查。',
  '工作台候选已变化，请保存后重新验证当前版本。',
  '缺少完整的原验收条件，请保留草稿并重新规划。',
  '工作台没有可验收的净改动，请核对文件或丢弃本轮。',
  '工作台提交缺少同一版本的宿主通过记录。',
  '宿主检查留下未提交文件，无法确认工作台版本。',
  '本次验证缺少必要验收席位。',
  '验收过程中核验副本被修改，未采纳本次结果。',
  '工作台候选尚未获得完整验收票。'
] satisfies MessageKey[])

const fallbackReasons = new Set<string>([
  '需要符合原定独立性和计费限制的验收员，候选已保留。',
  '节点故障冷却中',
  '原模型停用、暂不可用或已超出授权范围，已保留草稿，请重新选择模型',
  '历史模型授权不明，已保留草稿，请重新选择模型'
] satisfies MessageKey[])

const teamReasons = new Set<string>([
  '保留队长，确保下次能发起派单。',
  '队长推荐参与分工。',
  '本次未安排自动分工，可按需手选。'
] satisfies MessageKey[])

function fixedReason(keys: ReadonlySet<string>, text: string) {
  return keys.has(text) ? msg(text as MessageKey) : text
}

export function availabilityReason(text: string) {
  const rateLimit = /^请求限流 · ([\s\S]*)$/.exec(text)
  return rateLimit ? msg('请求限流 · {0}', rateLimit[1]) : fixedReason(quotaReasons, text)
}

export function goalReason(text: string) {
  const missing = /^工作台候选缺少「(.+)」的分项验收证据。$/.exec(text)
  if (missing) return msg('工作台候选缺少「{0}」的分项验收证据。', missing[1])
  // Only the fixed diagnostic headline belongs to the UI. Test output stays untouched.
  const check = /^合并前全量检查(?:(超时)|未通过)(?:（耗时 (不到 1 秒|\d+ 分 \d+ 秒|\d+ 分|\d+ 秒)( · .+)?）)?，已保留候选。$/.exec(text)
  if (check && currentLocale() === 'en') {
    const title = msg(check[1] ? '{0}超时' : '{0}未通过', msg('合并前全量检查'))
    const time = check[2]?.replace('不到 1 秒', msg('不到 1 秒')).replace(' 分', ' min').replace(' 秒', ' sec')
    return msg('{0}{1}，已保留候选。', title, time ? ' (' + msg('耗时 {0}', time) + (check[3] ?? '') + ')' : '')
  }
  return fixedReason(goalReasons, text)
}

export function fallbackReason(text: string) {
  if (currentLocale() !== 'en') return text
  const retry = /^可直接点击「(重新验证此版本|补验收)」，或换用其他模型完成本次验收。$/.exec(text)
  const replacement = /^点击「(重新验证此版本|补验收)」将自动改用 (.+)，也可以手动指定其他模型。$/.exec(text)
  const action = retry?.[1] ?? replacement?.[1]
  if (action === '重新验证此版本' || action === '补验收') {
    return replacement
      ? msg('点击「{0}」将自动改用 {1}，也可以手动指定其他模型。', msg(action), replacement[2])
      : msg('可直接点击「{0}」，或换用其他模型完成本次验收。', msg(action))
  }
  const wait = /^原模型预计 (\d{1,2}:\d{2}) 恢复，已保留草稿，可等待或主动重选$/.exec(text)
  if (wait) return msg('原模型预计 {0} 恢复，已保留草稿，可等待或主动重选', wait[1])
  const tools = /^当前派单策略内没有具备所需工具（(.+)）的可选执行连接。请启用具备这些工具的连接并确认派单范围后重新发起调查。$/.exec(text)
  if (tools) {
    const names = tools[1].split('、').map(tool => tool === '外部资料读取' || tool === '本地工作区只读' ? msg(tool) : tool)
    return msg('当前派单策略内没有具备所需工具（{0}）的可选执行连接。请启用具备这些工具的连接并确认派单范围后重新发起调查。', names.join(', '))
  }
  return fixedReason(fallbackReasons, text)
}

export function teamReason(text: string) {
  return fixedReason(teamReasons, text)
}

// Host-generated suffixes only. The original choice (including billing data) goes back to IPC unchanged.
export function fallbackLabel(text: string) {
  if (currentLocale() !== 'en') return text
  return text.replace(/ · (订阅|按量 API|计费未知)( · 同厂审查)?( · 计费变更)?$/, (_, billing, same, changed) =>
    ' · ' + msg(billing) + (same ? ' · ' + msg('同厂审查') : '') + (changed ? ' · ' + msg('计费变更') : ''))
}

export function fallbackDescription(text: string) {
  if (currentLocale() !== 'en') return text
  const suffix = /。仅本子任务未完成的(?:第 (\d+) 个评审席位|执行步骤)生效。$/.exec(text)
  if (!suffix) return text
  const details = text.slice(0, suffix.index)
    .replace(/（历史授权不明） → /, msg('（历史授权不明）') + ' → ')
    .replace(/ · (默认推理 · )?派单档 (\d+) · /g, (_, effort, rank) =>
      ' · ' + (effort ? msg('默认推理') + ' · ' : '') + msg('派单档 {0}', rank) + ' · ')
    .replace(/ · USD\/百万 token (?=\{)/g, ' · ' + msg('USD/百万 token '))
    .replace(/（(同厂审查|计费方式或单价与原授权不同)(；计费方式或单价与原授权不同)?）$/, (_, first, extra) =>
      ' (' + msg(first) + (extra ? ', ' + msg('计费方式或单价与原授权不同') : '') + ')')
  return details + (suffix[1] ? msg('。仅本子任务未完成的第 {0} 个评审席位生效。', suffix[1]) : msg('。仅本子任务未完成的执行步骤生效。'))
}
