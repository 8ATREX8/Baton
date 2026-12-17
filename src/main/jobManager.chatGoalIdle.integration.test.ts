import { backends, git, jobs, reopenManager, repo, script, settle, sonnet } from './jobManager.integration.kit'
import { existsSync } from 'node:fs'
import { expect, it } from 'vitest'

it.each(backends)('keeps a resumable writable chat Goal out of idle parking across a %s restart', async backend => {
  reopenManager(backend)
  await jobs.recovered
  const baseline = (await git(repo, 'rev-parse', 'HEAD')).trim()
  const revisions: string[] = []
  script.exec = async cwd => {
    revisions.push((await git(cwd, 'rev-parse', 'HEAD')).trim())
    return true
  }
  script.execEvent = () => ({kind:'text', text: revisions.length === 1
    ? 'BATON_GOAL_BLOCKED\nPaused after inspecting the repository.'
    : 'BATON_GOAL_DONE\nFinished checking the same checkout.'})

  const {id} = await jobs.run({repoPath:repo, mode:'manual', manualChat:true, manual:sonnet,
    permissionMode:'auto', prompt:'Check the repository in phases', goal:true})
  const first = await settle(id)
  expect(first).toMatchObject({status:'answered', goal:{kind:'chat', status:'blocked', rounds:1}})
  expect(first.worktreePath && existsSync(first.worktreePath)).toBe(true)

  await jobs.releaseIdleChatWorkspaces()
  expect(jobs.list().find(job => job.id === id)).toMatchObject({worktreePath:first.worktreePath, chatWorkspace:{id:first.chatWorkspace!.id}})
  expect(existsSync(first.worktreePath)).toBe(true)
  await git(repo, 'commit', '--allow-empty', '-qm', 'advance the project while stopped')
  reopenManager(backend)
  await jobs.recovered
  await jobs.controlGoal(id, 'resume')
  const resumed = await settle(id)
  expect(resumed).toMatchObject({status:'answered', manual:sonnet, permissionMode:'auto',
    goal:{kind:'chat', status:'answered', rounds:2}, worktreePath:first.worktreePath})
  expect(revisions).toEqual([baseline, baseline])

  await jobs.releaseIdleChatWorkspaces()
  expect(existsSync(first.worktreePath)).toBe(false)
  expect(jobs.list().find(job => job.id === id)).toMatchObject({worktreePath:'', chatWorkspace:{parked:true}})
})
