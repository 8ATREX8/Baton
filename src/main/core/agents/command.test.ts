import { expect, it } from 'vitest'
import { command, type NativeAgent } from './command'

const reserved: Record<NativeAgent,string[]> = {
  claude:['--dangerously-skip-permissions','--allow-dangerously-skip-permissions','--permission-mode','--permission-mode=acceptEdits',
    '--permission-prompt-tool=stdio','--permission-prompts','--allowedTools','--settings','--tools','--mcp-config','--mcp-config=local.json','--strict-mcp-config','--resume', '--session-id=evil',
    '--continue','-r','-c','-pr','--fork-session','--worktree','-w','--cwd','--cloud','attach','--system-prompt-snapshot=on','--'],
  codex:['--dangerously-bypass-approvals-and-sandbox','--ask-for-approval','-a','--sandbox','-s','--full-auto','--sandbox=read-only',
    '-sread-only','--config','-c','resume','fork','--last','--cd','-C','--'],
  gemini:['--yolo','-y','--approval-mode','--approval-mode=plan','--sandbox','--'],
  antigravity:['--dangerously-skip-permissions','--settings','--settings=custom','--sandbox','--add-dir','--conversation','--resume','-r','--continue','-c','--']
}
it.each(Object.entries(reserved))('rejects user-supplied policy overrides for %s', (agent, flags) => {
  for (const flag of flags) {
    expect(() => command(agent as NativeAgent,[],{executable:'test.exe',args:[flag,'value']}),flag).toThrow('额外选项')
  }
  expect(command(agent as NativeAgent,['--version'],{executable:'test.exe',args:['local-wrapper.cjs']}))
    .toMatchObject({args:['local-wrapper.cjs','--version']})
})
