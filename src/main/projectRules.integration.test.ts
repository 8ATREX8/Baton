import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { formatProjectRulesForPrompt, initProjectRules, inspectProjectRules } from './projectRules'
import { gitEnv } from './projects'
import { LocalSkills } from './skills'

it('resolves a picked subfolder and reads the turn commit after the discussion worktree is gone', async () => {
  const base = await mkdtemp(join(tmpdir(),'baton-rule-snapshot-'))
  const repo = join(base,'repo')
  const sub = join(repo,'src')
  const user = join(base,'userData')
  const exec = promisify(execFile)
  const git = async (...args: string[]) => (await exec('git', args, {cwd:repo, env:gitEnv(), windowsHide:true})).stdout.trim()
  try {
    await mkdir(sub,{recursive:true})
    await mkdir(user)
    await git('init','-b','main')
    await initProjectRules(sub)
    const path = join(repo,'.baton','rules.md')
    await writeFile(path,'提交中的约定')
    await git('add','.baton/rules.md')
    await git('-c','user.name=Test','-c','user.email=test@local','commit','-m','rules')
    const revision = await git('rev-parse','HEAD')
    const checkout = join(base,'discussion')
    await git('worktree','add','--detach',checkout,revision)
    await writeFile(path,'主目录未提交的规范')
    expect(await formatProjectRulesForPrompt(checkout)).toContain('提交中的约定')
    expect((await inspectProjectRules(sub)).preview).toContain('主目录未提交的规范')
    await git('worktree','remove',checkout)
    const side = await formatProjectRulesForPrompt(repo,true,2000,revision)
    expect(side).toContain('提交中的约定')
    expect(side).not.toContain('主目录')
    const skills = new LocalSkills(user)
    await skills.save({trigger:'sample',scope:'project',title:'测试',content:'测试正文'},sub)
    expect(await readFile(join(repo,'.baton','skills','sample.md'),'utf8')).toContain('测试正文')
    await expect(skills.save({trigger:'invalid',scope:'project',title:'测试',content:'内容'},user)).rejects.toThrow('Git')
  } finally {
    await rm(base,{recursive:true,force:true,maxRetries:3})
  }
}, 30000)
