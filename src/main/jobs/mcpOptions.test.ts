import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { JobInfo, McpServerConfig } from '../../shared/types'
import { SettingsStore } from '../settings'
import { JobStore } from './store'
import { JobModels } from './models'
import * as agents from '../core/agents'

it('carries saved MCP declarations through job options, read-only calls and ephemeral calls', async () => {
  const dir = mkdtempSync(join(tmpdir(),'baton-mcp-options-'))
  const settings = new SettingsStore(dir)
  const store = new JobStore(dir,()=>{},()=>{})
  const models = new JobModels(settings,store)
  const ref = {agent:'claude',model:'sonnet'}
  const job:JobInfo = {id:'read',title:'read',prompt:'read',mode:'consensus',status:'running',repoPath:dir,
    worktreePath:dir,branch:'fixture',baseBranch:'main',createdAt:1,subtasks:[]}
  const server:McpServerConfig = {id:'reader',name:'reader',transport:'http',url:'https://example.invalid/mcp',enabled:true,readOnly:true}
  const call = vi.spyOn(agents,'runStructured').mockResolvedValue({ok:true,value:{ok:true}})
  try {
    expect((await models.runOptions(ref,job)).mcpServers).toBeUndefined()
    settings.save({...settings.get(),mcpServers:[server]})
    const snapshot = await models.runOptions(ref,job)
    expect(snapshot.mcpServers).toEqual([server])
    expect((await models.ephemeralRunOptions(ref)).mcpServers).toEqual([server])
    await models.readModel(job,ref,'fixture',{},dir,job.id,new AbortController().signal)
    expect(call).toHaveBeenLastCalledWith(expect.objectContaining({permissionMode:'plan',mcpServers:[server]}))
    settings.save({...settings.get(),mcpServers:[]})
    // Disabling a server takes effect before the next call, even when connection and attachments were captured earlier.
    expect((await models.ephemeralRunOptions(ref)).mcpServers).toEqual([])
    await models.readModel(job,ref,'fixture',{},dir,job.id,new AbortController().signal,snapshot)
    expect(call).toHaveBeenLastCalledWith(expect.objectContaining({permissionMode:'plan',mcpServers:[]}))
  } finally {
    call.mockRestore()
    store.close()
    rmSync(dir,{recursive:true,force:true})
  }
})
