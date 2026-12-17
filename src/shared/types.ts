import type { SoulTeamApply, SoulTeamPreview, SoulTeamRequest } from './soulTeamBuilder'
import type { AgentRunDiagnostic } from './agentRunDiagnostic'
// Contract shared by main process, preload and renderer.
// Changing anything here affects every layer — keep it small and stable.

import type { WorkbenchChanges, WorkbenchListing, WorkbenchRevertResult, WorkbenchScope, WorkbenchSnapshot, WorkbenchText, WorkbenchWriteResult } from './workbench'
import type { RepoGitDiffSection, RepoGitStashOptions, RepoGitStatus } from './repoGit'
import type { RepoContextMode, RepoContextRequest, RepoContextSnapshot } from './repoContext'
export type { RepoContextMode, RepoContextRequest, RepoContextSnapshot } from './repoContext'
import type { AttachmentInput, ChatAttachment } from './attachments'
import type { MediaBytes } from './media'
import type { ConversationFileRef, TurnOutput } from './conversationFiles'
import type { PermissionMode, ApprovalDecision, ApprovalRequest, ApplyPlanResult } from './permissionMode'
export * from './permissionMode'
export type { AttachmentInput, ChatAttachment } from './attachments'
export { CHAT_ATTACHMENT_LIMITS } from './attachments'

/** Stable connection ID. Stage 1–4 used the IDs "claude" and "codex". */
export type AgentId = string

/** Limits are opt-in per connection, including a literal zero to stop new calls. */
export interface ConnectionBudget {
  dailyUsd?: number
  dailyTokens?: number
  avoidOverage?: boolean
}

export interface DailyUsage {
  usd: number
  tokens: number
  unknownUsd?: true
  unknownTokens?: true
  estimated?: true
}

export type ConnectionProtocol = 'codex-cli' | 'claude-cli' | 'gemini-cli' | 'antigravity-cli' | 'jsonl-cli' | 'openai-api' | 'anthropic-api'
export type ConnectionLevel = 'single' | 'low' | 'lowerMid' | 'mid' | 'upperMid' | 'high'
export const CONNECTION_LEVELS: Record<1 | 3 | 5, ConnectionLevel[]> = {
  1: ['single'], 3: ['low', 'mid', 'high'], 5: ['low', 'lowerMid', 'mid', 'upperMid', 'high']
}
export interface ModelReasoning { model: string; effort: string; effortInId?: true }
export interface DiscoveredModel { id: string; label: string; reasoning?: ModelReasoning; benchmarkModel?: string; noReasoningEfforts?: true }
export interface ConnectionModel extends DiscoveredModel {
  note?: string
  /** Missing on older connections means available for automatic dispatch. */
  dispatchable?: boolean
  enabled: boolean
  level: ConnectionLevel
  source?: 'manual' | 'catalog' // Older connections did not record how an option was added.
  unlisted?: true // Absent from the latest authoritative listing for this model or effort.
  withdrawnId?: string // Original wire ID of an unavailable option whose ID has been reused by a different identity.
}
/** Family ID -> preferred exact option on this connection, even while the catalog has withdrawn it. */
export type ReasoningDefaults = Partial<Record<string, ModelRef['model']>>
export type BillingKind = 'api' | 'subscription' | 'local' | 'unknown'
export type TokenPrices = Partial<Record<'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'cacheWrite1h', number>>
export type ConnectionEdit =
  | { kind:'connection'; discovered?: DiscoveredModel[] }
  | { kind:'models'; previous: ModelConnection }
export interface ModelConnection {
  maxParallel?: number // Execution slots for this connection, still bounded by the global limit.
  billing?: BillingKind
  prices?: Record<string, TokenPrices> // USD per million tokens, keyed by model ID
  id: string
  name: string
  provider: string
  protocol: ConnectionProtocol
  executable?: string
  args?: string[]
  baseUrl?: string
  tierCount: 1 | 3 | 5
  canFallback?: boolean
  wholeModels?: string[] // Read on migration from per-effort enrollment.
  models: ConnectionModel[]
  defaultReasoning?: ReasoningDefaults
  catalogRevision?: string
  hasApiKey?: boolean
  hostChatSearch?: true // Advertised by a host that can prefetch chat search results for this CLI.
}
export type ConnectionSnapshot = Record<string, { name: string; provider: string; models: Record<string, string> }>

export type ModelTier = 'cheap' | 'mid' | 'strong'

export interface ModelOption extends DiscoveredModel {
  note?: string
  dispatchable?: boolean
  familyDefault?: true // Effective default among this family's currently dispatchable options.
  protocol?: ConnectionProtocol
  connectionName?: string
  provider?: string
  level?: ConnectionLevel
  tierCount?: ModelConnection['tierCount']
  tier: ModelTier
}

export interface ModelRef {
  agent: AgentId
  model: string // a ModelOption.id of that agent
}

export interface Usage {
  billing?: BillingKind
  incompleteCost?: true
  incompleteTokens?: true // Observed counts are a lower bound, e.g. only message_start arrived.
  cacheReadTokens?: number // included in inputTokens
  cacheWriteTokens?: number
  cacheWrite1hTokens?: number // included in cacheWriteTokens
  inputTokens?: number
  outputTokens?: number
  costUsd?: number
}

// ---------- routing ----------

export type TaskType = 'simple_edit' | 'docs' | 'feature' | 'test' | 'refactor' | 'debug' | 'design' | 'inspect'
export const INSPECT_TOOLS = ['workspace-read', 'external-read'] as const
export type InspectTool = typeof INSPECT_TOOLS[number]
export type Difficulty = 1 | 2 | 3 | 4 | 5
/** Routing bucket derived from (type, difficulty). */
export type Band = 'easy' | 'medium' | 'hard' | 'design'
export type ReviewMode = 'off' | 'single' | 'cross' | 'dual'

/** A routing snapshot. Cross-connection presets are built from the enabled catalog in dispatchPresets.ts. */
export interface Strategy {
  replacementPolicy?: 'current-pool' | 'fixed'
  allowedProvider?: string
  /** Frozen ID of the connection chosen before upgrading to SOUL. */
  allowedConnection?: AgentId
  reviewers?: ModelRef[]
  custom?: boolean
  familyEfforts?: true // Generated ladders use a concrete ID to represent a family.
  id: string
  name: string
  description: string
  planner: ModelRef // splits a command into subtasks (read-only)
  reviewer: ModelRef // judges each attempt's diff (read-only)
  altReviewers?: Record<AgentId, ModelRef> // keyed by the executor's provider
  ladders: Record<Band, ModelRef[]> // first entry tried first; on failed verification escalate to the next
}

export type FinalCheckMode = 'related' | 'full' | 'off'

export type SkillScope = 'project' | 'global' | 'builtin' | 'external-project' | 'external-global'
export interface SkillEntry {
  id: string
  trigger: string
  title: string
  description: string
  content: string
  scope: SkillScope
  /** Lower-priority scopes hidden by this override, ordered from immediate fallback downward (e.g. ['global', 'builtin']). */
  overrides?: SkillScope[]
  modes?: JobMode[]
  filePath?: string
  /** Size on disk when known; builtins and older IPC payloads can omit this. */
  sizeBytes?: number
  /** Safe paths relative to this skill's directory. Contents aren't loaded for discovery. */
  references?: string[]
  editable: boolean
}
export interface SkillDraft {
  trigger: string
  title: string
  description?: string
  content: string
  scope: 'project' | 'global'
  modes?: JobMode[]
}
export interface ProjectRulesSource {
  path: string
  label: string
  chars: number
  truncated: boolean
}
export interface ProjectRulesInfo {
  enabled: boolean
  sources: ProjectRulesSource[]
  preview: string
  totalChars: number
  truncated: boolean
}

export interface RepoSettings {
  defaultRepoContext?: RepoContextMode // Absent means off.
  injectProjectRules?: boolean // Enabled unless explicitly disabled for this project.
  finalCheckCommand?: string
  finalCheckMode?: FinalCheckMode
  checkCommand: string // e.g. "npm test"; '' = no command check
  linkNodeModules: boolean // junction repo/node_modules into each attempt worktree (only if ignored by git)
}

export interface PromptTemplate { id: string; trigger: string; title: string; content: string }
export interface RepoFileIndex { files: string[]; truncated: boolean }

export interface McpServerConfig {
  id: string
  name: string
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  url?: string
  envKeys?: string[]
  enabled: boolean
  readOnly?: boolean
}

export type WebSearchKeyProvider = 'tavily' | 'brave'
export interface WebSearchSettings {
  provider: 'auto' | WebSearchKeyProvider | 'searxng'
  baseUrl?: string
}

export interface Settings {
  /** Main-process generation of the saved settings behind an editable draft. Never persisted. */
  settingsRevision?: number
  dispatchSoul?: string
  captainRef?: ModelRef
  webSearch?: WebSearchSettings
  mcpServers?: McpServerConfig[]
  promptTemplates?: PromptTemplate[]
  customStrategies?: Strategy[]
  preferredProvider?: string
  providerOnly?: boolean
  optimizeFor?: 'claude' | 'time'
  avoidClaudeOverage?: boolean
  claudeDailyBudgetUsd?: number
  connectionBudgets?: Record<AgentId, ConnectionBudget>
  reviewMode?: ReviewMode
  finalReview?: boolean
  activeStrategyId: string
  /** Read-only scope for an explicit analyst when the saved connection preset has no automatic candidates. */
  manualAnalystConnection?: AgentId
  /** Read-only view of a temporarily unavailable connection preset. Never persisted independently. */
  lockedDispatchConnection?: AgentId
  maxParallel: number
  repos: Record<string, RepoSettings> // key = repo path
}

// ---------- planning ----------

export interface PlannedSubtask {
  foldedStepCount?: number
  assignedModel?: ModelRef
  fallbackModels?: ModelRef[]
  reviewers?: ModelRef[]
  skipReview?: boolean
  assignReason?: string
  writePaths?: string[] // Project-relative files or directory subtrees. "." covers the whole project.
  mustDo?: string[]
  mustNotDo?: string[]
  contextPaths?: string[] // Project-relative reading hints; never grant access.
  requiredTools?: InspectTool[] // For inspect only. An absent list means local workspace reading.
  capability?: import('./capabilities').Capability
  key: string // short id unique within the plan, e.g. "api"
  title: string
  prompt: string // self-contained instructions for the executor
  type: TaskType
  difficulty: Difficulty
  acceptance: string // what the reviewer must check
  outcomes?: import('./acceptance').OutcomeSpec[]
  dependsOn: string[] // keys of subtasks that must be merged first
}

export interface Plan {
  summary: string
  subtasks: PlannedSubtask[]
}

export interface Review {
  followUps?: string[]
  blockedByEnvironment?: boolean // older saved verdicts did not distinguish inability to verify
  pass: boolean
  feedback: string // why it failed / what to fix (empty when pass)
}

export interface ReviewRecord extends Review {
  outcomes?: import('./acceptance').OutcomeRecord[]
  startedAt?: number
  finishedAt?: number
  quota?: boolean
  ref: ModelRef
  usage?: Usage
  error?: string
}

export interface FinalReview {
  reused?: boolean // No new model call when the exact checked tree carries its prior verdict.
  tree?: string // Tree seen by the reviewer, independent of later workbench edits.
  stale?: boolean
  startedAt?: number
  finishedAt?: number
  quota?: boolean
  ref: ModelRef
  verdict: 'pass' | 'concerns' | 'error'
  summary: string
  issues: string[]
  usage?: Usage
}

export interface OpinionFollowUp {
  id: string
  prompt: string
  status: 'running' | 'done' | 'error'
  reply?: string
  startedAt?: number
  finishedAt?: number
  error?: string
  usage?: Usage
  quota?: boolean
}

export interface Opinion {
  startedAt?: number
  finishedAt?: number
  quota?: boolean
  ref: ModelRef
  streamId: string
  status: 'running' | 'done' | 'error'
  recommendation?: string
  reasoning?: string
  confidence?: number
  error?: string
  usage?: Usage
  followUps?: OpinionFollowUp[]
}

export interface Synthesis {
  decision: string
  agreement: string
  dissent: string
  nextSteps: string[]
}

export interface ConsensusInfo {
  snapshotCommit?: string // the committed project version read by every participant
  continuation?: { sourceId: string; sourceRound: number; answeredStreams: string[] }
  /** Stream IDs of answered opinions explicitly included in the latest synthesis. Undefined means all answered opinions. */
  includedStreams?: string[]
  retryStartedAt?: number
  needsSynthesis?: boolean // at least one saved answer has not been included in a successful synthesis
  previousCalls?: {
    role: 'opinion' | 'synthesis'
    ref: ModelRef
    startedAt?: number
    finishedAt?: number
    usage?: Usage
    quota?: boolean
  }[]
  synthStartedAt?: number
  synthFinishedAt?: number
  synthRef?: ModelRef
  synthQuota?: boolean
  opinions: Opinion[]
  synthesis?: Synthesis
  synthUsage?: Usage
}

// ---------- jobs ----------

export type AttemptResult = 'skipped' | 'passed' | 'failed' | 'error' | 'cancelled'

export type JobFailureCode = 'subtasks-incomplete' | 'plan-rejected' | 'plan-call-failed' | 'missing-source' | 'no-changes' |
  'outside-scope' | 'execution-failed' | 'permission-denied' | 'state-save-failed' | 'check-timeout' | 'check-unavailable' | 'check-failed' | 'review-rejected' | 'review-evidence-pending' | 'review-call-failed' | 'merge-conflict' | 'integration-failed' | 'interrupted'

export type AttemptCause = 'quality' | 'quota' | 'environment' | 'merge-conflict' | 'unknown' | 'permission'
export type AttemptTransition = 'initial' | 'self-retry' | 'same-tier' | 'escalate' | 'downgrade'
export type AttemptTrigger = 'quality' | 'quota' | 'environment' | 'manual'
export interface AttemptSelection {
  transition: AttemptTransition
  trigger?: AttemptTrigger
  auto?: boolean
  from?: ModelRef
  fromTier?: string
  tier?: string
  fromRank?: number
  rank?: number
  floorRank?: number
  category?: import('./capabilities').Capability
  fromScore?: number
  score?: number
  localSamples: number
  draftFromAttempt?: number
  reason: string
}
export interface ManualApprovalItem {
  key?: string
  title: string
  status?: import('./acceptance').OutcomeStatus
  evidence?: string
}
export interface AttemptManualApproval {
  approvedAt: number
  revision: string
  pendingItems: ManualApprovalItem[]
}
interface ReviewEvidence {
  revision: string
  reviewers: ModelRef[]
  reviews: ReviewRecord[]
  usage?: Usage
  checkedRevision?: string
  checkNote?: string
  impactChecks?: import('./acceptance').OutcomeSpec[]
}

/** Revalidation is a new review wave on a workbench commit, never a new executor call. */
export type WorkbenchReviewWave = ReviewEvidence & Attempt & { workbenchEdit: true; invalidated?: true }

export interface Attempt {
  workbenchEdit?: true
  assumptions?: string
  scopeChecked?: boolean
  nativeSession?: { id: string; identity: import('./modelIdentity').SavedModelIdentity; permissionMode: PermissionMode; usageTotal?: Usage }
  expertDiagnosis?: { startedAt:number; finishedAt?:number; ref?:ModelRef; revision?:string; usage?:Usage; advice?:string; error?:string }
  lastResponse?: string // bounded executor handoff, not a replay of the event stream
  handoffPointer?: string // Bounded card from the verified Git change set.
  altarTag?: string // Program-issued status with revision/evidence pointers.
  retainedCheckout?: boolean // Snapshot not secured yet. Do not force-remove on recovery or retry.
  altarEvidenceRevision?: string // Pinned snapshot of a non-integrated dirty checkout.
  handoffChars?: number // Length of the injected handoff ledger, excluding other prompt context.
  chatGoalProgress?: import('./goal').ChatGoalProgress
  checkFailureSummary?: string
  acceptancePaths?: string[]
  impactChecks?: import('./acceptance').OutcomeSpec[]
  manualApproval?: AttemptManualApproval
  reviewerOrigins?: ModelRef[]
  reviewerOverrides?: Record<number,import('./roleAuthorization').RoleModel>
  reviewHistory?: (ReviewEvidence | WorkbenchReviewWave)[]
  permissionNote?: string
  outOfPlanFiles?: string[]
  /** Index tree inherited before this batch ran. A synthetic handoff tree needs its own temporary Git ref. */
  batchApproval?: { tree:string; paths:string[]; privateRef?:true }
  selection?: AttemptSelection
  fallbackDraftSha?: string // original draft authorized for this single lower-tier attempt
  unavailableUntil?: number
  cause?: AttemptCause
  phase?: 'executing' | 'checking' | 'reviewing' | 'rejected' | 'integrating' | 'integrated'
  rung?: number // zero-based ladder position; explicit retries keep their original rung
  baseRevision?: string
  candidateRevision?: string
  pinned?: boolean // refs/baton/drafts/<subtask id>/<attempt number>
  reviewers?: ModelRef[]
  checkCommand?: string
  checkedRevision?: string // host check passed on this exact, unchanged HEAD
  checkedTree?: string // Git tree SHA of checkedRevision when host check passed
  checkedRelated?: boolean // true when host check also verified related tests (or no runtime code changed)
  checkNote?: string
  failureCode?: JobFailureCode
  execFinishedAt?: number
  quota?: boolean
  n: number // 1-based
  ref: ModelRef
  startedAt: number
  finishedAt?: number
  result?: AttemptResult
  feedback?: string // reason it failed (shown to the next attempt)
  usage?: Usage // executor usage
  reviewUsage?: Usage
  reviews?: ReviewRecord[]
  inspectionOutcomes?: import('./acceptance').OutcomeRecord[] // evidence on the read-only baseRevision
  inspectionRetainsPlan?: {key:string; path:string} // advisory, on this passed inspection only
  worktreePath?: string // attempt worktree (removed when the attempt ends; kept here for crash cleanup)
  branch?: string
  workbench?: WorkbenchSnapshot
}

export type SubtaskStatus = 'waiting' | 'running' | 'verifying' | 'passed' | 'failed' | 'blocked' | 'cancelled'

export interface SubtaskInfo extends PlannedSubtask {
  foldedCheckCommand?: string // Host configuration captured when the chain was folded.
  reassessment?: { ref?:ModelRef; startedAt:number; finishedAt?:number; usage?:Usage; status:'started'|'applied'|'kept'; note?:string
    previous?: Pick<PlannedSubtask,'difficulty'|'writePaths'> & {ladder:ModelRef[]} }
  stopReason?: string
  routing?: { source: 'strategy' | 'benchmark' | 'local' | 'quota' | 'explore'; samples: number; samplesByModel?: Record<string,number>; version?: string; expectedUsdPerPass?: number; from?: ModelRef }
  capabilityPick?: import('./capabilities').CapabilityPick
  id: string // `${jobId}-${key}`
  status: SubtaskStatus
  ladder: ModelRef[]
  roleOverride?: import('./roleAuthorization').RoleModel
  resumedAt?: number
  attempts: Attempt[]
  findings?: string // compact read-only result, including any coverage limits
}

export type JobStatus = 'queued' | 'planning' | 'running' | 'review' | 'merged' | 'discarded' | 'failed' | 'cancelled' | 'answered'

export type JobMode = 'auto' | 'manual' | 'consensus'

export type QueueMode = 'auto' | 'manual'

export interface JobInfo extends TurnExtras {
  dispatchSoul?: string
  dispatchReport?: { task: string; executor: ModelRef; files: string[]; checked: boolean; reviews: number; pointer?: string }[]
  goal?: import('./goal').DispatchGoal
  roleAuthorization?: import('./roleAuthorization').RoleAuthorization
  deadlineAt?: number
  permissionMode?: PermissionMode
  conversationPermissionMode?: PermissionMode
  /** On the conversation root. When 'manual', queued follow-ups wait until started explicitly or switched back to 'auto'. */
  conversationQueueMode?: QueueMode
  /** On the conversation root. Durable cross-mode memory brief + user-pinned constraints. */
  conversationMemory?: ConversationMemory
  permissionSummary?: { allowed: number; denied: number }
  planProposal?: { summary: string; foldedStepCount?: number; markdown?: string; subtasks?: PlannedSubtask[]; baseCommit?: string; executionJobId?: string }
  appliedPlan?: { sourceId: string; baseCommit: string; baseBranch: string }
  capabilityRoutes?: import('./capabilities').CapabilityRoutes
  conversationId?: string // An older standalone job uses its own id.
  conversationModel?: ModelRef // On the conversation root. New sends snapshot this model/effort into manual or leader.
  conversationManualGrant?: import('./modelIdentity').ManualGrant // Explicit selection for future manual turns.
  conversationLeaderGrant?: import('./modelIdentity').ManualGrant // Explicitly selected leader for later automatic turns.
  conversationStrategyPlannerGrant?: import('./modelIdentity').ManualGrant // Planner at the time a strategy was chosen.
  leaderGrant?: import('./modelIdentity').ManualGrant // The identity approved for this automatic turn.
  manualGrant?: import('./modelIdentity').ManualGrant // This turn's creation-time choice and permitted alternatives.
  conversationParticipants?: ModelRef[] // On the root; each discussion turn snapshots its own participants.
  conversationStrategyId?: string // On the conversation root. New auto-mode sends plan and dispatch with this strategy.
  parentId?: string
  attachments?: ChatAttachment[]
  /** Files a model produced for this turn. Never sent back to a model as input. */
  outputs?: TurnOutput[]
  answer?: string
  chatThinking?: ChatThinking
  reportSynthesis?: { ref: ModelRef; startedAt: number; finishedAt?: number; usage?: Usage; quota?: boolean }
  connectionSnapshot?: ConnectionSnapshot
  planStartedAt?: number
  planFinishedAt?: number
  planRef?: ModelRef
  planQuota?: boolean
  strategy?: Strategy
  id: string
  title: string
  prompt: string
  repoPath: string
  mode: JobMode
  manual?: ModelRef // mode === 'manual'
  chatWorkspace?: { id: string; base: string; start: string; parked?: true; closed?: true; supersededBy?: string; turnFiles?: ChangedFile[]; outOfPlanFiles?: string[] }
  chatSession?: NonNullable<Attempt['nativeSession']> & { cwd: string; baseRevision: string; memoryUpdatedAt?: number; webSearch?: ChatWebSearchMode }
  manualChat?: boolean // Direct conversation. Older manual jobs can still own reviewable drafts.
  /**
   * Set on chat turns created after chat permissions took effect. A chat turn without it is read-only
   * whatever permissionMode it recorded, so an old record's 'auto' never grants writes.
   */
  chatPermissionApplied?: true
  strategyId?: string
  leader?: ModelRef
  reviewMode?: ReviewMode // preserve the policy used by this job's cards and attempts
  finalReview?: FinalReview
  previousFinalReviews?: FinalReview[]
  integratedRevision?: string
  workbenchCheck?: { revision: string; status: 'pending' | 'running' | 'awaiting-approval' | 'passed'; settingsHash?: string; detail?: string }
  /** Observable only while the terminal, read-only review runs. Never grants merge or edit. */
  finalReviewRunning?: true
  consensus?: ConsensusInfo
  status: JobStatus
  createdAt: number
  startedAt?: number // a queued follow-up starts after the previous turn; older records lack it
  finishedAt?: number
  archivedAt?: number // set only on the conversation root; all turns and their data are retained
  deletedAt?: number // hidden from the conversation list; the record stays so usage statistics remain complete
  discardPending?: boolean
  finalCheck?: {
    revision: string; targetHead: string; tree?: string; command: string; linkDeps: boolean
    mode?: FinalCheckMode; reused?: boolean; relatedSettingsHash?: string
    status: 'running' | 'passed' | 'failed' | 'timed-out' | 'interrupted'; detail?: string
    durationMs?: number; failedFiles?: string[]; firstError?: string; testCounts?: string; environment?: true
  }
  mergeIntent?: { revision: string; files: ChangedFile[]; preservedFiles?: LocalFileState[]; partialTaskKey?: string }
  partialMerges?: { revision: string; subtaskKey: string; files: ChangedFile[] }[]
  mergeOutcome?: MergeOutcome
  changedFiles?: ChangedFile[] // what the merge brought into the base branch, kept after the worktree is gone
  repoRoot?: string // actual Git workspace, even when the user picked a subdirectory
  error?: string
  failureCode?: JobFailureCode
  planSummary?: string
  planUsage?: Usage
  // integration worktree (branch baton/<jobId>) that passed subtasks merge into
  workbench?: WorkbenchSnapshot
  worktreePath: string
  branch: string
  baseBranch: string
  subtasks: SubtaskInfo[]
}

export interface RetrySubtaskRequest {
  retrySubtask: { jobId: string; subtaskId: string; recheckRevision?: string; fallbackRef?: ModelRef; expectedDraftSha?: string; reselect?: import('./roleAuthorization').RoleReselection }
}
export interface SubtaskFallbacks {
  choices: ModelRef[]; expectedDraftSha?: string; until?: number
  reselect?: { reason:string; original:ModelRef; choices:import('./roleAuthorization').RoleReselection[]; optional?:boolean }
}

export type ChatWebSearchMode = 'off' | 'cached' | 'live'
export interface TurnExtras { webSearch?: ChatWebSearchMode; repoContext?: RepoContextMode }

export interface RunRequest extends TurnExtras {
  goal?: true
  allowEffortFallback?: boolean // Manual only. The host snapshots currently enabled sibling efforts.
  deadlineAt?: number
  permissionMode?: PermissionMode
  repoPath: string
  prompt: string
  attachments?: AttachmentInput[]
  mode: JobMode
  manual?: ModelRef
  manualChat?: boolean
  strategyId?: string
  leader?: ModelRef
  participants?: ModelRef[]
}

/**
 * Sent with a follow-up that changes the conversation's way of working, with the models that way needs:
 * 聊天 a model, 派单 a leader and dispatch rule (both optional), 讨论 2–3 participants and an optional leader.
 * They become the conversation's selection, so later messages in the same way of working continue with them.
 */
export interface FollowUpExtras extends TurnExtras { goal?: true }

export interface TurnSetup extends TurnExtras {
  mode: JobMode
  manual?: ModelRef
  allowEffortFallback?: boolean
  leader?: ModelRef
  strategyId?: string
  participants?: ModelRef[]
}

export interface StatsQuery { sinceDays?: number; repoPath?: string } // sinceDays 不设 = 全部；按 job.createdAt 筛选
export interface Rate { n: number; pass: number }
export type CallRole = 'execute' | 'review' | 'plan' | 'final' | 'opinion' | 'synthesis' | 'chat' | 'diagnosis' | 'reassessment'
export interface ModelStat {
  connectionName?: string; modelName?: string; provider?: string; reportedCostCalls?: number
  ref: ModelRef; role: CallRole; calls: number
  firstPass?: Rate; attemptPass?: Rate // 只对 execute 有
  reviewPass?: Rate                    // 只对 review 有：判为通过的比例
  avgMs?: number; inputTokens: number; outputTokens: number; costUsd: number; quotaHits: number
}
export interface BandModelStat { band: Band; ref: ModelRef; firstPass: Rate; attemptPass: Rate; retryPass?: Rate; avgMs?: number; avgCostUsd?: number; avgTokens?: number }
export interface TypeStat {
  type: TaskType; subtasks: number; firstPass: Rate; escalated: number; failed: number
  upgrades?: number; avgMs?: number; tokens?: number; costUsd?: number
}
export interface EscalationStat { band: Band; from: ModelRef; to: ModelRef; count: number; passedAfter: number }
export interface RoutingMetric {
  dimension: TaskType | import('./capabilities').Capability
  band: Band
  ref: ModelRef
  samples: number
  passed: number
  retried: number
  first: Rate
  p95Ms?: number
  billing?: BillingKind | 'mixed'
  cohortBilling?: BillingKind | 'mixed'
  meanAttemptUsd?: number
  usdPerPass?: number // all attempts and reviews of completed tasks started by this model / successful tasks
  excluded: Record<Exclude<AttemptCause, 'quality' | 'permission'>, number> & { permission?: number }
}
export interface StatsReport {
  routing?: RoutingMetric[]
  byProvider?: {provider: string; calls: number; inputTokens: number; outputTokens: number; costUsd?: number}[]
  query: StatsQuery; generatedAt: number
  totals: {
    jobs: number; subtasks: number; firstPass: Rate; avgAttempts?: number; failedSubtasks: number
    claudeCostUsd: number; claudeTokens: { input: number; output: number }; codexTokens: { input: number; output: number }; quotaHits: number
    reportedCostUsd?: number // every provider that reports a dollar cost
  }
  byModel: ModelStat[]; byBandModel: BandModelStat[]; byType: TypeStat[]; escalations: EscalationStat[]
  dualReview: { attempts: number; agree: number; claudePassCodexFail: number; codexPassClaudeFail: number }
  finalReview: { total: number; concerns: number; mergedWithConcerns: number }
  daily: { date: string; claudeCostUsd: number; costUsd?: number; jobs: number }[] // 本地日期 yyyy-MM-dd，最近 30 天；costUsd 含所有报价的厂商
}

// ---- 推荐 ----
export interface LadderEstimate { ladder: ModelRef[]; pFailAll: number; expMs?: number; expClaudeUsd: number; minSamples: number
  pFailAllRange?: [number, number]; confidenceLevel?: number
  minFirstSamples?: number; minRetrySamples?: number // observed first rung and least-observed directed handoff
}
export interface Recommendation { strategyId: string; band: Band; current: LadderEstimate; suggested?: LadderEstimate; reason: string } // suggested 为空 = 保持现状或样本不足

// ---- 可用性 ----
/** The used fraction is 0–1. A reset time, when reported, is Unix milliseconds. */
export interface QuotaWindow {
  name: string
  /** Provider's label for a shared pool of models, when several windows belong to that pool. */
  scope?: string
  utilization: number
  resetsAt?: number
  windowDurationMins?: number
}

export interface AgentAvailability {
  agent: AgentId
  state: 'ok' | 'overage' | 'blocked' | 'rate-limited' | 'budget' | 'auth-required' | 'authenticating'
  until?: number; reason?: string
  windows?: QuotaWindow[]
  quotaRead?: 'loading' | 'empty' | 'failed'
  todayCostUsd?: number; budgetUsd?: number
  dailyUsage?: DailyUsage
  dailyLimit?: ConnectionBudget
  allowOverage?: boolean
  avoidingExhaustion?: boolean
}

// ---------- events ----------

export interface ChatThinking { text: string; elapsedMs: number }
export interface ChatPreview { body: string; thinking?: ChatThinking; thinkingSince?: number }
export type ChatDelta = { type: 'append' | 'replace' | 'thinking'; text: string }

// Normalized event emitted by every agent adapter (+ 'phase' markers emitted by Baton itself).
export type AgentEvent =
  | { kind: 'chat_preview'; preview: ChatPreview } // transient notification, outside the durable event sequence
  // The one shape an adapter reports plan quota in: from its run stream (Claude) or from an on-request read (Codex).
  // status/overage are the CLI's own verdict. A report without them only refreshes `windows`; no windows means unknown.
  | { kind: 'limit'; agent: AgentId; status?: 'allowed' | 'rejected'; overage?: boolean; resetsAt?: number; windows: QuotaWindow[] }
  | { kind: 'phase'; text: string } // Baton-level marker, e.g. "第 2 次尝试 · Codex astra@max"
  | { kind: 'text'; text: string } // assistant prose
  | { kind: 'tool'; name: string; detail: string } // tool call / shell command started
  | { kind: 'tool_result'; detail: string; ok?: boolean }
  | ({ kind: 'usage' } & Usage)
  | { kind: 'error'; message: string }
  | { kind: 'raw'; line: string } // stderr or unrecognized output
  | { kind: 'timing'; timing: import('./turnLatency').TurnLatency }
  | { kind: 'done'; ok: boolean; summary?: string; diagnostic?: AgentRunDiagnostic }

/** taskId = jobId (planner stream) or subtask id. */
export interface TaskEvent {
  sequence?: number // zero-based position in this stream, including any historical rows
  taskId: string
  ts: number
  event: AgentEvent
}

export interface DiffFile {
  path: string
  status: 'A' | 'M' | 'D' | 'R'
  additions: number
  deletions: number
  patch: string // unified diff for this file
}

export type ChangedFile = Omit<DiffFile, 'patch'>

export interface LocalFileState {
  path: string
  status: 'modified' | 'deleted' | 'type-changed' | 'renamed' | 'copied' | 'added' | 'untracked' | 'ignored' | 'unmerged' | 'tracked'
  staged?: boolean
  originalPath?: string
}

export type MergeBlockReason = 'wrong-branch' | 'git-in-progress' | 'staged-changes' | 'path-overlap' | 'merge-conflict' | 'git-unsupported' | 'check-failed' | 'merge-error'

export interface MergeBlockerItem {
  path: string
  local?: LocalFileState
  action?: 'A' | 'M' | 'D' | 'R' | 'T'
  relatedPath?: string
}

export interface MergeBlockerGroup {
  reason: MergeBlockReason
  guidance: string
  detail?: string
  items: MergeBlockerItem[]
}

export interface MergeOutcome {
  preservedFiles: LocalFileState[]
  cleanupWarning?: string
}

export type MergeResult =
  | ({ ok: true; job: JobInfo; mergedFiles: ChangedFile[]; alreadyMerged?: boolean } & MergeOutcome)
  | { ok: false; untouched: boolean; baseBranch: string; currentBranch?: string; summary: string
      blockers: MergeBlockerGroup[]; preservedFiles: LocalFileState[]; rawDetail?: string }

export interface MergeRequestOptions {
  revision?: string
  targetHead?: string
  forceFullCheck?: boolean
}

export type MergeFailure = Extract<MergeResult, { ok: false }>

/** A folder the user picked as a project; `root` is the repository it belongs to, which may be a parent folder. */
export interface FolderCheck { exists: boolean; git: boolean; root?: string }

export type ThemeSource = 'system' | 'light' | 'dark'

export interface SideQuestionTurn {
  question: string
  answer: string
}

export interface SideQuestionRequest {
  requestId: string
  conversationId: string
  question: string
  model?: ModelRef
  history?: SideQuestionTurn[]
}

export interface SideQuestionResult {
  requestId: string
  answer: string
  model: ModelRef
  usage?: Usage
}

export interface ConversationDigest {
  conversationId: string
  title: string
  repoPath: string
  mode: JobMode
  turnCount: number
  updatedAt: number
  summary: string
  changedFiles?: string[]
}

export interface ConversationMemory {
  /** High-level goal & core requirements of this conversation. */
  goal: string
  /** Confirmed architecture, product, or implementation decisions. */
  decisions: string[]
  /** Explicit constraints, guardrails, and must-not-do rules. */
  constraints: string[]
  /** Open questions, unresolved trade-offs, or pending next steps. */
  openQuestions: string[]
  /** Key project files modified or referenced across turns. */
  keyFiles: string[]
  /** User-pinned durable rules/facts that are never overwritten by auto or AI refresh. */
  pinnedNotes: string[]
  /** How the structured brief (excluding pinnedNotes) was produced. */
  source: 'auto' | 'ai' | 'user'
  /** Substantive turn count covered when the brief was generated or edited. */
  coveredTurns: number
  /** Total substantive turns currently in the conversation (populated when read). */
  totalTurns?: number
  /** Unix ms timestamp of the last brief or pinned-note update. */
  updatedAt: number
  /** Compact rollover summary of turns older than the verbatim history window. */
  archivedSummary?: string
  /** Lead model used for the latest AI distillation. */
  refreshedBy?: ModelRef
  /** Usage of the latest AI distillation call. */
  refreshUsage?: Usage
}

export interface ConversationMemoryPatch {
  goal?: string
  decisions?: string[]
  constraints?: string[]
  openQuestions?: string[]
  keyFiles?: string[]
  pinnedNotes?: string[]
  /** Reverts structured fields back to automatic derivation while keeping pinnedNotes unless passed. */
  resetToAuto?: boolean
}

export type UpdateCheckStatus =
  'idle' | 'checking' | 'up-to-date' | 'update-available' | 'dismissed' | 'disabled' | 'error'

export interface UpdateReleaseInfo {
  version: string
  tag: string
  releaseUrl: string
  publishedAt?: string
}

export interface UpdateCheckState {
  currentVersion: string
  repoSlug: string
  enabled: boolean
  envDisabled: boolean
  status: UpdateCheckStatus
  checkedAt?: number
  nextRetryAt?: number
  dismissedVersion?: string
  latest?: UpdateReleaseInfo
  updateAvailable: boolean
  error?: string
}

// API exposed to the renderer via preload (window.baton).
export interface BatonApi {
  whenReady?(): Promise<void>
  getUpdateState(): Promise<UpdateCheckState>
  checkForUpdates(): Promise<UpdateCheckState>
  setUpdateCheckEnabled(enabled: boolean): Promise<UpdateCheckState>
  dismissUpdateVersion(version: string | null): Promise<UpdateCheckState>
  openUpdateRelease(releaseUrl?: string): Promise<void>
  onUpdateState(cb: (state: UpdateCheckState) => void): () => void
  setTheme(theme: ThemeSource): Promise<void>
  interpretCapabilityScores(target: ModelRef, analyst: ModelRef): Promise<{ text: string; usage?: Usage }>
  getOctathlon(refresh?: boolean, connectionIds?: string[]): Promise<import('./octathlon').OctathlonSnapshot>
  getArcAgi2(refresh?: boolean, connectionIds?: string[]): Promise<import('./arcAgi2Data').ArcAgi2Snapshot>
  openArcAgi2(): Promise<void>
  openOctathlon(): Promise<void>
  designSoulTeam(request: SoulTeamRequest): Promise<SoulTeamPreview>
  cancelSoulTeamDesign(): Promise<void>
  applySoulTeam(changes: SoulTeamApply): Promise<{ connections: ModelConnection[]; models: Record<string, ModelOption[]> }>
  listConnections(): Promise<ModelConnection[]>
  /** Reports only whether each requested MCP environment variable is non-empty in Baton's process environment. Never returns values. */
  checkMcpEnvKeys(keys: string[]): Promise<Record<string, boolean>>
  getClaudeApprovalSupport(connectionId: string): Promise<boolean>
  saveConnection(connection: ModelConnection, apiKey?: string, edit?: ConnectionEdit): Promise<ModelConnection[]>
  deleteConnection(id: string): Promise<ModelConnection[]>
  discoverModels(connection: ModelConnection, apiKey?: string): Promise<DiscoveredModel[]>
  getStats(q: StatsQuery): Promise<StatsReport>
  saveStrategy(s: Strategy): Promise<Strategy[]>
  deleteStrategy(id: string): Promise<Strategy[]>
  getAvailability(refreshQuota?: boolean): Promise<AgentAvailability[]>
  loginConnection(agent: AgentId): Promise<AgentAvailability[]>
  clearBlock(agent: AgentId): Promise<AgentAvailability[]>
  exportCsv(q: StatsQuery): Promise<string | null>
  onAvailability(cb: (a: AgentAvailability[]) => void): () => void
  pickRepo(): Promise<string | null>
  createProject(name: string): Promise<string>
  listSkills(repoPath?: string): Promise<SkillEntry[]>
  saveSkill(draft: SkillDraft, repoPath?: string): Promise<SkillEntry[]>
  deleteSkill(trigger: string, scope: 'project' | 'global', repoPath?: string): Promise<SkillEntry[]>
  inspectProjectRules(repoPath: string): Promise<ProjectRulesInfo>
  initProjectRules(repoPath: string): Promise<ProjectRulesInfo>
  listRepoFiles(repoPath: string): Promise<RepoFileIndex>
  checkFolder(path: string): Promise<FolderCheck>
  initRepo(path: string): Promise<string>
  renameConversation(jobId: string, title: string): Promise<JobInfo>
  setConversationArchived(jobId: string, archived: boolean): Promise<void>
  updateConversationModel(jobId: string, model: ModelRef, participants?: ModelRef[], allowEffortFallback?: boolean): Promise<JobInfo>
  deleteConversation(jobId: string): Promise<void>
  fetchUrlSnapshots(urls: string[], count: number, usedBytes: number): Promise<import('./urlDetect').SnapshotResult[]>
  pickAttachments(): Promise<AttachmentInput[]>
  readAttachment(jobId: string, attachmentId: string): Promise<Uint8Array>
  /** A model output's bytes and type for previews, up to MEDIA_PREVIEW_BYTES. */
  readOutput(jobId: string, outputId: string): Promise<MediaBytes>
  readConversationPdf(ref: ConversationFileRef): Promise<MediaBytes>
  registerPdfPreviewDownload(url: string, name: string): Promise<void>
  unregisterPdfPreviewDownload(url: string): Promise<void>
  listModels(): Promise<Record<AgentId, ModelOption[]>>
  listStrategies(): Promise<Strategy[]>
  getSettings(): Promise<Settings>
  saveSettings(s: Settings): Promise<Settings>
  setWebSearchKey(provider: WebSearchKeyProvider, key: string | null): Promise<void>
  getWebSearchKeyStatus(): Promise<Record<WebSearchKeyProvider, boolean>>
  listJobs(): Promise<JobInfo[]>
  syncJobs?(cursor?: import('./jobSync').JobCursor, selected?: string, hydrate?: boolean): Promise<import('./jobSync').JobDelta>
  searchJobs?(query: string): Promise<string[]>
  onJobsChanged?(cb: () => void): () => void
  getEvents(taskId: string): Promise<TaskEvent[]>
  getChatPreview?(taskId: string): Promise<ChatPreview | undefined>
  getStreamSummary(taskId: string): Promise<import('./streamSummary').StreamSummary>
  openRunReport(jobId: string): Promise<void>
  run(req: RunRequest | RetrySubtaskRequest): Promise<JobInfo>
  approveSubtask(jobId: string, subtaskId: string, expectedRevision: string): Promise<JobInfo>
  getSubtaskFallbacks(jobId: string, subtaskId: string): Promise<SubtaskFallbacks>
  followUp(jobId: string, prompt: string, attachments?: AttachmentInput[], permissionMode?: PermissionMode, manualChat?: boolean,
    setup?: TurnSetup, extras?: FollowUpExtras): Promise<JobInfo>
  controlGoal(jobId: string, action: import('./goal').GoalAction): Promise<JobInfo>
  updateQueuedJob(jobId: string, prompt: string): Promise<JobInfo>
  reorderQueuedJobs(conversationId: string, orderedJobIds: string[]): Promise<JobInfo[]>
  sendQueuedNow(jobId: string): Promise<void>
  setQueueMode(conversationId: string, mode: QueueMode): Promise<JobInfo>
  getQueueMode(conversationId: string): Promise<QueueMode>
  /** Asks a lightweight read-only side question (/btw) with conversation context without interrupting or mutating the conversation. */
  askSideQuestion(req: SideQuestionRequest): Promise<SideQuestionResult>
  /** Cancels an in-flight side question by requestId. */
  cancelSideQuestion(requestId: string): Promise<void>
  /** Returns a compact, prompt-ready digest of a conversation for @conversation references. */
  getConversationDigest(conversationId: string): Promise<ConversationDigest>
  /** Returns the effective cross-mode memory brief (persisted brief + derived files/rollover). */
  getConversationMemory(conversationId: string): Promise<ConversationMemory>
  /** Edits structured memory fields and/or pinned notes on the conversation root. */
  updateConversationMemory(conversationId: string, patch: ConversationMemoryPatch): Promise<ConversationMemory>
  /** Runs a read-only lead-model distillation pass to refresh the memory brief while preserving pinned notes. */
  refreshConversationMemory(conversationId: string, model?: ModelRef): Promise<ConversationMemory>
  updateConversationPermissionMode(jobId: string, permissionMode: PermissionMode): Promise<JobInfo>
  applyPlan(jobId: string, permissionMode: PermissionMode, confirmedHead?: string): Promise<ApplyPlanResult>
  listApprovals(): Promise<ApprovalRequest[]>
  resolveApproval(id: string, decision: ApprovalDecision): Promise<void>
  onApprovals(cb: (requests: ApprovalRequest[]) => void): () => void
  retryDiscussion(jobId: string, streamId?: string): Promise<JobInfo>
  /** Sends a targeted read-only follow-up question to a single answered participant in a discussion round. */
  askDiscussionParticipant(jobId: string, streamId: string, prompt: string): Promise<JobInfo>
  /** Re-runs only the leader synthesis over the selected answered participant streamIds (defaults to all answered). */
  resynthesizeDiscussion(jobId: string, includedStreamIds?: string[]): Promise<JobInfo>
  continueDiscussion(jobId: string): Promise<JobInfo>
  cancel(jobId: string): Promise<void>
  getDiff(jobId: string): Promise<DiffFile[]>
  workbenchFiles(scope: WorkbenchScope, dir?: string): Promise<WorkbenchListing>
  workbenchRead(scope: WorkbenchScope, path: string): Promise<WorkbenchText>
  /** Revalidate the exact saved edit without rerunning an executor. */
  recheckWorkbench(jobId: string, revision: string): Promise<JobInfo>
  approveWorkbench(jobId: string, revision: string): Promise<JobInfo>
  /** Writes UTF-8 text to an existing regular file in the project directory or an isolated review candidate worktree. */
  workbenchWrite(scope: WorkbenchScope, path: string, text: string): Promise<WorkbenchWriteResult>
  /** PNG, JPEG, GIF, WebP or SVG bytes, checked against the file header and capped at MEDIA_PREVIEW_BYTES. */
  workbenchMedia(scope: WorkbenchScope, path: string): Promise<MediaBytes>
  /** The main process opens a whitelisted file type with the system's default application. */
  openConversationFile(ref: ConversationFileRef): Promise<void>
  /** Asks where to save a copy. Resolves false when the user cancels. */
  saveConversationFile(ref: ConversationFileRef): Promise<boolean>
  workbenchChanges(scope: WorkbenchScope): Promise<WorkbenchChanges>
  workbenchPatch(scope: WorkbenchScope, path: string): Promise<WorkbenchText>
  /** Reverts a single changed file inside an isolated review candidate worktree back to its turn baseline. */
  workbenchRevertFile(scope: WorkbenchScope, path: string): Promise<WorkbenchRevertResult>
  /** Reads the main repository's working tree, staging area, and stash list for the job's project. */
  getRepoContext(req: RepoContextRequest): Promise<RepoContextSnapshot>
  repoGitStatus(jobId: string): Promise<RepoGitStatus>
  /** Reads a staged, unstaged, or untracked file diff in the main repository (UTF-8, capped at 256 KiB). */
  repoGitDiff(jobId: string, path: string, section: RepoGitDiffSection): Promise<WorkbenchText>
  /** Stages selected relative paths (or all changes when paths is omitted) in the main repository. */
  repoGitStage(jobId: string, paths?: string[]): Promise<RepoGitStatus>
  /** Unstages selected relative paths (or all staged files when paths is omitted) in the main repository. */
  repoGitUnstage(jobId: string, paths?: string[]): Promise<RepoGitStatus>
  /** Stashes local working tree / selected path changes (including untracked by default) in the main repository. */
  repoGitStash(jobId: string, options?: RepoGitStashOptions): Promise<RepoGitStatus>
  /** Pops a stash entry (defaults to stash@{0}) back into the main repository. */
  repoGitStashPop(jobId: string, stashRef?: string): Promise<RepoGitStatus>
  merge(jobId: string, expected?: MergeRequestOptions): Promise<MergeResult>
  discard(jobId: string): Promise<JobInfo>
  onTaskEvent(cb: (e: TaskEvent) => void): () => void
  onStreamEvents?(taskId: string, cb: (rows: TaskEvent[]) => void): () => void
  onJobUpdate(cb: (j: JobInfo) => void): () => void
}
