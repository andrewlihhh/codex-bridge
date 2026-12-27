export type BridgeTheme = 'dark' | 'light'
export type Backend = 'auto' | 'app-server' | 'exec-json'
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type ServiceTier = 'default' | 'priority' | 'flex'
type BackendHealth = { ok: boolean; version?: string; error?: string }

export interface Health {
  authRequired?: boolean
  ok: boolean
  defaultCwd: string
  appServer: BackendHealth
  execJson: BackendHealth
  activeJobs: number
}

export interface Worktree {
  path: string
  branch: string | null
  head: string | null
  isMain: boolean
  bare: boolean
  detached: boolean
  locked: boolean
  prunable: boolean
  managed: boolean
}

export interface WorktreeListResponse {
  repoRoot: string
  worktrees: Worktree[]
}

export interface CreateWorktreeInput {
  repoCwd: string
  name: string
  branch?: string
  baseRef?: string
  symlinkDeps?: boolean
  runSetupHook?: boolean
}

export interface CreateWorktreeResult {
  repoRoot: string
  worktree: Pick<Worktree, 'path' | 'isMain' | 'managed'> & { branch: string }
  symlinked: string[]
  setupHook: { ran: boolean; ok: boolean; exitCode?: number | null; output: string }
}

export interface QuotaWindow {
  id: string
  limitId: string
  label: string
  windowDurationMins: number | null
  usedPercent: number
  remainingPercent: number
  resetsAt?: string
}

export interface AccountQuota {
  ok: boolean
  error?: string
  planType?: string | null
  accountType?: string | null
  email?: string | null
  workspaceName?: string | null
  ordinaryUsageAllowed?: boolean
  spendControlReached?: boolean
  rateLimitReachedType?: string | null
  windows?: QuotaWindow[]
  credits?: { unlimited: boolean; hasCredits: boolean; balance: string | number | null } | null
  resetCredits?: { availableCount: number } | null
}

export interface EffortOption {
  effort: string
  description: string
}

export interface ModelOption {
  id: string
  displayName: string
  description: string
  isDefault: boolean
  defaultReasoningEffort: string | null
  supportedReasoningEfforts: EffortOption[]
  supportsFast: boolean
}

export interface ModelDefaults {
  model: string | null
  reasoningEffort: string | null
  serviceTier: string | null
  daybreak: boolean | null
}

export type SettingSource = 'thread' | 'job' | 'config' | null
export interface EffectiveModelSettings {
  model: string
  effort: string
  serviceTier: string
  fast: boolean | null
  daybreak: boolean | null
  labels: { model: string; effort: string; fast: string; daybreak: string }
  sources: { model: SettingSource; effort: SettingSource; serviceTier: SettingSource; daybreak: SettingSource }
}

export interface ModelSettingChange {
  key: 'model' | 'effort' | 'fast'
  label: string
  from: string
  to: string
}

export interface ResolvedModelSettings {
  current: EffectiveModelSettings
  next: EffectiveModelSettings
  changes: ModelSettingChange[]
  hasPendingChange: boolean
}

export interface ParameterNotice {
  id: string
  threadKey: string // threadId or '__new__'
  status: 'pending' | 'pending_running' | 'applied'
  changes: { label: string; from: string; to: string }[]
  summary: string
  createdAt: string
  appliedJobId?: string
}
export interface ModelInfo {
  model?: string | null
  reasoningEffort?: string | null
  serviceTier?: string | null
  fastMode?: boolean | null
  daybreakEnabled?: boolean | null
  modelSource?: SettingSource
  effortSource?: SettingSource
  serviceTierSource?: SettingSource
  daybreakSource?: SettingSource
}

export interface SessionSummary {
  threadId: string
  name?: string | null
  title?: string
  preview?: string
  summary?: string
  cwd: string
  source?: string
  model?: string | null
  reasoningEffort?: string | null
  serviceTier?: string | null
  daybreakEnabled?: boolean | null
  lastJobId?: string
  createdAt?: string
  updatedAt?: string
}

export interface SessionDetail extends SessionSummary {
  modelInfo?: ModelInfo
  turns: Turn[]
  jobs: Job[]
}

type Failure = string | { message?: string; code?: string }
export interface Turn {
  id: string
  status: string
  items: TurnItem[]
  error?: Failure | null
}

export interface TurnItem {
  id?: string
  type: string
  phase?: string | null
  text?: string
  content?: (string | { type?: string; text?: string; path?: string })[]
  images?: string[]
  command?: string | string[]
  changes?: { path?: string; filePath?: string; filename?: string }[]
  files?: string[]
  status?: string
  exitCode?: number | null
  name?: string
  server?: string
  tool?: string
}

export interface Job {
  jobId: string
  threadId?: string
  turnId?: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  backend: Backend
  cwd: string
  model?: string
  effort?: string
  reasoningEffort?: string
  serviceTier?: string
  createdAt: string
  startedAt?: string
  finishedAt?: string
  updatedAt?: string
  error?: Failure | null
  output?: string
  images?: string[]
  events?: JobEvent[]
}

export interface Attachment {
  id: string
  path: string
  name: string
  mimeType: string
  size: number
  previewUrl: string
}

export interface JobEvent {
  seq: number
  ts: string
  type: string
  data: {
    item?: TurnItem
    itemId?: string
    delta?: string | { text?: string }
    threadId?: string
    turnId?: string
    turn?: { id?: string; status?: string }
    model?: string
    reasoningEffort?: string
    serviceTier?: string
    error?: Failure | null
  }
}

export type LiveActivityPhase =
  | 'queued' | 'starting' | 'thinking' | 'commentary' | 'running_command'
  | 'editing_files' | 'tool_running' | 'waiting_approval' | 'working'
  | 'answering' | 'completed' | 'failed' | 'cancelled'

export interface ActivityStep {
  id: string
  kind: 'commentary' | 'reasoning' | 'command' | 'fileChange' | 'tool'
  title: string
  status: 'running' | 'completed' | 'failed'
  startedAt: number
  finishedAt?: number
  text?: string
  outputPreview?: string
  exitCode?: number | null
}

export interface CreateJobInput {
  approvalPolicy?: ApprovalPolicy
  prompt: string
  cwd?: string
  mode: SandboxMode
  backend: Backend
  threadId?: string
  model?: string
  effort?: string
  serviceTier?: ServiceTier
  images?: string[]
}

export type JobInput = CreateJobInput

export type ApprovalPolicy = 'never' | 'on-request'
export type ApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel'
export interface Approval {
  approvalId: string
  jobId: string
  threadId: string
  turnId: string
  method: string
  createdAt: string
  files?: string[]
  command?: string | string[]
  params: {
    command?: string | string[]
    reason?: string
    cwd?: string
    grantRoot?: string
    grant_root?: string
    fileChanges?: Record<string, unknown>
    file_changes?: Record<string, unknown>
    changes?: { path?: string }[] | Record<string, unknown>
    paths?: string[]
    path?: string
  }
}

export interface AutomationInput {
  name: string
  prompt: string
  cwd: string
  intervalMins?: number
  cronExpr?: string | null
  mode: SandboxMode
  enabled?: boolean
  model?: string | null
  effort?: string | null
  serviceTier?: ServiceTier | null
}

export interface Automation extends AutomationInput {
  id: string
  cronExpr?: string | null
  enabled: boolean
  nextRunAt: string | null
  lastRunAt: string | null
}

export interface InboxItem {
  id: string
  automationName: string
  automationId: string
  jobId: string | null
  threadId: string | null
  summary: string
  output: string
  error: string | null
  status: 'unread' | 'accepted' | 'dismissed'
  createdAt: string
}

export interface StudioFile {
  path: string
  category: 'config' | 'rules' | 'skill'
  label: string
  exists: boolean
}

export interface FileSearchEntry {
  path: string
  relativePath: string
  name: string
  ext: string
}

export interface FileSearchResult {
  cwd: string
  files: FileSearchEntry[]
}

export interface McpServer {
  name: string
  command?: string
  url?: string
  disabled?: boolean
  authStatus?: string
  status?: string
  tools?: Record<string, unknown>
  env?: Record<string, unknown>
}

export interface McpStatus {
  antigravityServers: McpServer[]
  codexServers: McpServer[]
}

export interface StudioDocument {
  path: string
  size: number
  updatedAt: string
  content: string
}
