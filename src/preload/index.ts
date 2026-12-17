import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { BatonApi, JobInfo, MergeResult, TaskEvent } from '../shared/types'
import { checkedAttachmentInputs } from '../shared/attachments'
import { StreamListeners } from './streamListeners'

let ready: Promise<void> | undefined
function whenReady(): Promise<void> {
  return ready ??= ipcRenderer.invoke('baton:whenReady')
}
function invoke(channel: string, ...args: unknown[]) {
  return whenReady().then(() => ipcRenderer.invoke(channel, ...args))
}

function subscribe<T>(channel: string, cb: (data: T) => void): () => void {
  const handler = (_e: IpcRendererEvent, data: T) => cb(data)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const streams = new StreamListeners(ids => {
  void invoke('baton:setEventStreams', ids).catch(error => console.warn('无法订阅运行记录',error))
})
subscribe<TaskEvent[]>('baton:taskEventBatch', rows => streams.deliver(rows))

let legacyJobListeners = 0
const api: BatonApi = {
  whenReady,
  getUpdateState: () => invoke('baton:getUpdateState'),
  checkForUpdates: () => invoke('baton:checkForUpdates'),
  setUpdateCheckEnabled: enabled => invoke('baton:setUpdateCheckEnabled', enabled),
  dismissUpdateVersion: version => invoke('baton:dismissUpdateVersion', version),
  openUpdateRelease: releaseUrl => invoke('baton:openUpdateRelease', releaseUrl),
  onUpdateState: cb => subscribe('baton:updateState', cb),
  interpretCapabilityScores: (target, analyst) => invoke('baton:interpretCapabilityScores', target, analyst),
  getOctathlon: (refresh, connectionIds) => invoke('baton:getOctathlon', refresh, connectionIds),
  getArcAgi2: (refresh, connectionIds) => invoke('baton:getArcAgi2', refresh, connectionIds),
  openArcAgi2: () => invoke('baton:openArcAgi2'),
  openOctathlon: () => invoke('baton:openOctathlon'),
  setTheme: theme => invoke('baton:setTheme', theme),
  designSoulTeam: request => invoke('baton:designSoulTeam', request),
  cancelSoulTeamDesign: () => invoke('baton:cancelSoulTeamDesign'),
  applySoulTeam: changes => invoke('baton:applySoulTeam', changes),
  listConnections: () => invoke('baton:listConnections'),
  checkMcpEnvKeys: keys => invoke('baton:checkMcpEnvKeys', keys),
  getClaudeApprovalSupport: id => invoke('baton:getClaudeApprovalSupport', id),
  saveConnection: (c, key, edit) => invoke('baton:saveConnection', c, key, edit),
  deleteConnection: id => invoke('baton:deleteConnection', id),
  discoverModels: (c, key) => invoke('baton:discoverModels', c, key),
  getStats: q => invoke('baton:getStats', q),
  saveStrategy: s => invoke('baton:saveStrategy', s),
  deleteStrategy: id => invoke('baton:deleteStrategy', id),
  getAvailability: refreshQuota => invoke('baton:getAvailability', refreshQuota),
  loginConnection: agent => invoke('baton:loginConnection', agent),
  clearBlock: agent => invoke('baton:clearBlock', agent),
  exportCsv: q => invoke('baton:exportCsv', q),
  onAvailability: cb => subscribe('baton:availability', cb),
  pickRepo: () => invoke('baton:pickRepo'),
  createProject: name => invoke('baton:createProject', name),
  listSkills: repoPath => invoke('baton:listSkills', repoPath),
  saveSkill: (draft, repoPath) => invoke('baton:saveSkill', draft, repoPath),
  deleteSkill: (trigger, scope, repoPath) => invoke('baton:deleteSkill', trigger, scope, repoPath),
  inspectProjectRules: repoPath => invoke('baton:inspectProjectRules', repoPath),
  initProjectRules: repoPath => invoke('baton:initProjectRules', repoPath),
  listRepoFiles: repoPath => invoke('baton:listRepoFiles', repoPath),
  checkFolder: path => invoke('baton:checkFolder', path),
  initRepo: path => invoke('baton:initRepo', path),
  renameConversation: (id, title) => invoke('baton:renameConversation', id, title),
  setConversationArchived: (id, archived) => invoke('baton:setConversationArchived', id, archived),
  updateConversationModel: (id, model, participants, allowEffortFallback) => invoke('baton:updateConversationModel', id, model, participants, allowEffortFallback),
  deleteConversation: id => invoke('baton:deleteConversation', id),
  fetchUrlSnapshots: (urls, count, usedBytes) => invoke('baton:fetchUrlSnapshot', urls, count, usedBytes),
  pickAttachments: () => invoke('baton:pickAttachments'),
  readAttachment: (id, attachmentId) => invoke('baton:readAttachment', id, attachmentId),
  readOutput: (id, outputId) => invoke('baton:readOutput', id, outputId),
  readConversationPdf: ref => invoke('baton:readConversationPdf', ref),
  registerPdfPreviewDownload: (url,name) => invoke('baton:registerPdfPreviewDownload',url,name),
  unregisterPdfPreviewDownload: url => invoke('baton:unregisterPdfPreviewDownload',url),
  listModels: () => invoke('baton:listModels'),
  listStrategies: () => invoke('baton:listStrategies'),
  getSettings: () => invoke('baton:getSettings'),
  saveSettings: (s) => invoke('baton:saveSettings', s),
  setWebSearchKey: (provider, key) => invoke('baton:setWebSearchKey', provider, key),
  getWebSearchKeyStatus: () => invoke('baton:getWebSearchKeyStatus'),
  listJobs: () => invoke('baton:listJobs'),
  syncJobs: (cursor, selected, hydrate) => invoke('baton:syncJobs', cursor, selected, hydrate),
  searchJobs: query => invoke('baton:searchJobs', query),
  onJobsChanged: cb => subscribe('baton:jobsChanged', cb),
  getEvents: (id) => invoke('baton:getEvents', id),
  getChatPreview: (id) => invoke('baton:getChatPreview', id),
  getStreamSummary: (id) => invoke('baton:getStreamSummary', id),
  getSubtaskFallbacks: (id, task) => invoke('baton:getSubtaskFallbacks', id, task),
  approveSubtask: (id, subtaskId, expectedRevision) => invoke('baton:approveSubtask', id, subtaskId, expectedRevision),
  run: async req => invoke('baton:run', 'attachments' in req && req.attachments !== undefined ?
    { ...req, attachments: checkedAttachmentInputs(req.attachments) } : req),
  followUp: async (id, prompt, attachments, mode, manualChat, setup, extras) => invoke('baton:followUp', id, prompt,
    attachments === undefined ? undefined : checkedAttachmentInputs(attachments), mode, manualChat, setup, extras),
  controlGoal: (id, action) => invoke('baton:controlGoal', id, action),
  updateQueuedJob: (id, prompt) => invoke('baton:updateQueuedJob', id, prompt),
  reorderQueuedJobs: (id, orderedJobIds) => invoke('baton:reorderQueuedJobs', id, orderedJobIds),
  sendQueuedNow: id => invoke('baton:sendQueuedNow', id),
  setQueueMode: (id, mode) => invoke('baton:setQueueMode', id, mode),
  getQueueMode: id => invoke('baton:getQueueMode', id),
  askSideQuestion: req => invoke('baton:askSideQuestion', req),
  cancelSideQuestion: requestId => invoke('baton:cancelSideQuestion', requestId),
  getConversationDigest: id => invoke('baton:getConversationDigest', id),
  getConversationMemory: id => invoke('baton:getConversationMemory', id),
  updateConversationMemory: (id, patch) => invoke('baton:updateConversationMemory', id, patch),
  refreshConversationMemory: (id, model) => invoke('baton:refreshConversationMemory', id, model),
  updateConversationPermissionMode: (id,mode) => invoke('baton:updateConversationPermissionMode',id,mode),
  applyPlan: (id,mode,head) => invoke('baton:applyPlan',id,mode,head),
  listApprovals: () => invoke('baton:listApprovals'),
  resolveApproval: (id,decision) => invoke('baton:resolveApproval',id,decision),
  onApprovals: cb => subscribe('baton:approvals',cb),
  retryDiscussion: (id, streamId) => invoke('baton:retryDiscussion', id, streamId),
  askDiscussionParticipant: (id, streamId, prompt) => invoke('baton:askDiscussionParticipant', id, streamId, prompt),
  resynthesizeDiscussion: (id, includedStreamIds) => invoke('baton:resynthesizeDiscussion', id, includedStreamIds),
  continueDiscussion: id => invoke('baton:continueDiscussion', id),
  cancel: (id) => invoke('baton:cancel', id),
  getDiff: (id) => invoke('baton:getDiff', id),
  openRunReport: id => invoke('baton:openRunReport', id),
  workbenchFiles: (scope, dir) => invoke('baton:workbenchFiles', scope, dir),
  workbenchRead: (scope, path) => invoke('baton:workbenchRead', scope, path),
  recheckWorkbench: (id, revision) => invoke('baton:recheckWorkbench', id, revision),
  approveWorkbench: (id, revision) => invoke('baton:approveWorkbench', id, revision),
  workbenchWrite: (scope, path, text) => invoke('baton:workbenchWrite', scope, path, text),
  workbenchMedia: (scope, path) => invoke('baton:workbenchMedia', scope, path),
  openConversationFile: ref => invoke('baton:openConversationFile', ref),
  saveConversationFile: ref => invoke('baton:saveConversationFile', ref),
  workbenchChanges: scope => invoke('baton:workbenchChanges', scope),
  workbenchPatch: (scope, path) => invoke('baton:workbenchPatch', scope, path),
  workbenchRevertFile: (scope, path) => invoke('baton:workbenchRevertFile', scope, path),
  getRepoContext: req => invoke('baton:getRepoContext', req),
  repoGitStatus: jobId => invoke('baton:repoGitStatus', jobId),
  repoGitDiff: (jobId, path, section) => invoke('baton:repoGitDiff', jobId, path, section),
  repoGitStage: (jobId, paths) => invoke('baton:repoGitStage', jobId, paths),
  repoGitUnstage: (jobId, paths) => invoke('baton:repoGitUnstage', jobId, paths),
  repoGitStash: (jobId, options) => invoke('baton:repoGitStash', jobId, options),
  repoGitStashPop: (jobId, stashRef) => invoke('baton:repoGitStashPop', jobId, stashRef),
  merge: (id, expected): Promise<MergeResult> => expected ? invoke('baton:merge', id, expected) : invoke('baton:merge', id),
  discard: (id) => invoke('baton:discard', id),
  onTaskEvent: cb => streams.subscribe(null, rows => rows.forEach(row => cb(row))),
  onStreamEvents: (id, cb) => streams.subscribe(id, cb),
  onJobUpdate(cb) {
    const off = subscribe<JobInfo>('baton:jobUpdate', cb)
    if (++legacyJobListeners === 1) ipcRenderer.send('baton:watchLegacyJobs', true)
    let active = true
    return () => {
      if (!active) return
      active = false
      off()
      if (--legacyJobListeners === 0) ipcRenderer.send('baton:watchLegacyJobs', false)
    }
  }
}

contextBridge.exposeInMainWorld('baton', api)
