import { create } from 'zustand'
import * as api from './api'
import type {
  AccountQuota, ActivityStep, Backend, BridgeTheme, Health, Job, JobEvent, LiveActivityPhase, ModelDefaults, ModelOption,
  ModelSettingChange, ParameterNotice, ResolvedModelSettings, SandboxMode, ServiceTier, SessionDetail, SessionSummary,
  Approval, ApprovalDecision, ApprovalPolicy, TurnItem,
} from './types'

export const isActive = (job: Job) => job.status === 'queued' || job.status === 'running'
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const eventTime = (value?: string) => value && Number.isFinite(Date.parse(value)) ? Date.parse(value) : Date.now()
const shortText = (value: string, limit = 180) => value.replace(/\s+/g, ' ').trim().slice(0, limit)
const notificationsKey = 'codex-bridge-notifications'
let chimeContext: AudioContext | null = null

function savedNotificationsEnabled() {
  try { return localStorage.getItem(notificationsKey) === 'true' }
  catch { return false }
}

export function prepareNotificationChime() {
  try {
    if (typeof window.AudioContext !== 'function') return false
    chimeContext ??= new window.AudioContext()
    void chimeContext.resume().catch(() => { /* Browser audio policy may block playback. */ })
    return true
  } catch { return false }
}

export function playNotificationChime() {
  try {
    if (!prepareNotificationChime() || !chimeContext) return
    const at = chimeContext.currentTime
    const tone = chimeContext.createOscillator()
    const volume = chimeContext.createGain()
    tone.type = 'sine'
    tone.frequency.setValueAtTime(660, at)
    volume.gain.setValueAtTime(0.0001, at)
    volume.gain.exponentialRampToValueAtTime(0.035, at + 0.025)
    volume.gain.exponentialRampToValueAtTime(0.0001, at + 0.2)
    tone.connect(volume).connect(chimeContext.destination)
    tone.onended = () => { tone.disconnect(); volume.disconnect() }
    tone.start(at)
    tone.stop(at + 0.21)
  } catch { /* No sound when Web Audio is unavailable or blocked. */ }
}

function userText(item: TurnItem) {
  if (item.text) return item.text
  return (item.content || []).filter(part => typeof part === 'string' || part.type === 'text')
    .map(part => typeof part === 'string' ? part : part.text || '').filter(Boolean).join('\n')
}

function userImages(item: TurnItem) {
  if (item.images?.length) return item.images
  return (item.content || []).filter(part => typeof part !== 'string' && part.type === 'localImage' && typeof part.path === 'string')
    .map(part => typeof part === 'string' ? '' : part.path || '')
}

function commandTitle(command?: string | string[]) {
  const raw = Array.isArray(command)
    ? (/^(?:\/bin\/)?(?:bash|sh)$/.test(command[0] || '') && command[1] === '-lc' ? command.slice(2).join(' ') : command.join(' '))
    : command || ''
  const unwrapped = raw.replace(/^(?:\/bin\/)?(?:bash|sh)\s+-lc\s+/, '').trim()
  const clean = /^(['"]).*\1$/.test(unwrapped) ? unwrapped.slice(1, -1) : unwrapped
  return shortText(clean) || '执行命令'
}

function fileTitle(item: TurnItem) {
  const files = item.files || (item.changes || []).map(change => change.path || change.filePath || change.filename).filter((path): path is string => !!path)
  const names = [...new Set(files.map(path => path.split(/[\\/]/).at(-1) || path))]
  return names.length ? `修改 ${names.length} 个文件：${names.slice(0, 3).join('、')}${names.length > 3 ? '…' : ''}` : '修改文件'
}

function stepForItem(item: TurnItem, id: string, at: number, reasoningRound: number): ActivityStep | null {
  if (item.type === 'reasoning') return { id, kind: 'reasoning', title: `第 ${reasoningRound} 轮思考中…`, status: 'running', startedAt: at }
  if (item.type === 'agentMessage' && item.phase === 'commentary') return {
    id, kind: 'commentary', title: '进展汇报', text: '', status: 'running', startedAt: at,
  }
  if (item.type === 'commandExecution') return {
    id, kind: 'command', title: commandTitle(item.command), status: 'running', startedAt: at,
  }
  if (item.type === 'fileChange') return {
    id, kind: 'fileChange', title: fileTitle(item), status: 'running', startedAt: at,
  }
  if (item.type !== 'userMessage' && item.type !== 'agentMessage') return {
    id, kind: 'tool', title: shortText([item.server, item.tool || item.name].filter(Boolean).join(' · ') || item.type),
    status: 'running', startedAt: at,
  }
  return null
}

function upsertStep(steps: ActivityStep[], step: ActivityStep) {
  const index = steps.findIndex(current => current.id === step.id)
  const next = index < 0 ? [...steps, step] : steps.map((current, i) => i === index ? { ...current, ...step } : current)
  return next.slice(-30)
}

function finishedSteps(steps: ActivityStep[], at: number) {
  return steps.map(step => step.status === 'running' ? { ...step, status: 'completed' as const, finishedAt: at } : step)
}

function activityPhase(status: Job['status']): LiveActivityPhase {
  return status === 'running' ? 'starting' : status
}

interface BridgeState {
  theme: BridgeTheme
  navTab: 'threads' | 'jobs' | 'worktrees' | 'automations' | 'studio'
  authRequired: boolean
  unreadCount: number
  approvals: Approval[]
  approvalPolicy: ApprovalPolicy
  decide: (id: string, decision: ApprovalDecision) => Promise<void>
  refreshUnread: () => Promise<void>
  worktreeCwd: string
  drawerOpen: boolean
  directoryOpen: boolean
  openOptionMenu: string | null
  health: Health | null
  quota: AccountQuota | null
  quotaOpen: boolean
  quotaLoading: boolean
  models: ModelOption[]
  modelDefaults: ModelDefaults | null
  sessions: SessionSummary[]
  sessionsNextCursor: string | null
  sessionsExpanded: boolean
  sessionsLoading: boolean
  sessionSearch: string
  projectFilter: string
  knownProjects: string[]
  jobs: Job[]
  activeJobCount: number
  mode: 'welcome' | 'session' | 'job'
  activeThreadId: string | null
  activeSession: SessionDetail | null
  sessionLoading: boolean
  activeJob: Job | null
  activeJobPrompt: string
  activeJobImages: string[]
  activeJobOutput: string
  activeJobLoading: boolean
  liveActivityPhase: LiveActivityPhase
  activitySteps: ActivityStep[]
  activityStartedAt: number | null
  activityFinishedAt: number | null
  cwd: string
  sandboxMode: SandboxMode
  backend: Backend
  selectedModel: string
  selectedEffort: string
  selectedServiceTier: ServiceTier | ''
  parameterNotices: ParameterNotice[]
  errorBanner: string
  noticeBanner: string
  notificationsEnabled: boolean
  refreshing: boolean
  setNotificationsEnabled: (enabled: boolean) => void
  toggleTheme: () => void
  setFilters: (search: string, cwd: string) => void
  loadMore: () => void
  refreshQuota: (force?: boolean) => Promise<void>
  refresh: () => Promise<void>
  startPolling: () => () => void
  newChat: (cwd?: string, sandboxMode?: SandboxMode) => void
  openSession: (session: SessionSummary) => void
  openJob: (job: Job) => void
  rename: (id: string, name: string) => Promise<boolean>
  send: (prompt: string, images?: string[]) => Promise<boolean>
  controlJob: (job: Job, instruction?: string) => Promise<boolean>
  chooseModel: (id: string) => void
  chooseEffort: (effort: string) => void
  chooseServiceTier: (tier: ServiceTier | '') => void
  resetModelOverrides: () => void
  dismissParameterNotice: (id: string) => void
}

const fastTier = (tier: string) => ['priority', 'fast'].includes(tier)
const enabledLabel = (value: boolean | null) => value == null ? '未知' : value ? '已开启' : '未开启'
const modelLabel = (models: ModelOption[], id: string) => models.find(model => model.id === id)?.displayName || id || '未知'

export function resolveModelSettings(state: BridgeState): ResolvedModelSettings {
  const { activeJob: job, modelDefaults: defaults, models } = state
  const session = state.activeSession || state.sessions.find(row => row.threadId === state.activeThreadId)
  const info = (session as SessionDetail | undefined)?.modelInfo
  const model = job?.model || info?.model || session?.model || defaults?.model || ''
  const effort = job?.reasoningEffort || job?.effort || info?.reasoningEffort || session?.reasoningEffort || defaults?.reasoningEffort || ''
  const serviceTier = job?.serviceTier || info?.serviceTier || session?.serviceTier || defaults?.serviceTier || ''
  const fast = job?.serviceTier ? fastTier(job.serviceTier) :
    info?.fastMode != null ? info.fastMode : serviceTier ? fastTier(serviceTier) : null
  const daybreak = info?.daybreakEnabled ?? session?.daybreakEnabled ?? defaults?.daybreak ?? null
  const current: ResolvedModelSettings['current'] = {
    model, effort, serviceTier, fast, daybreak,
    labels: { model: modelLabel(models, model), effort: effort || '未知', fast: enabledLabel(fast), daybreak: enabledLabel(daybreak) },
    sources: {
      model: job?.model ? 'job' : info?.model ? info.modelSource || 'thread' : session?.model ? 'thread' : defaults?.model ? 'config' : null,
      effort: job?.reasoningEffort || job?.effort ? 'job' : info?.reasoningEffort ? info.effortSource || 'thread' : session?.reasoningEffort ? 'thread' : defaults?.reasoningEffort ? 'config' : null,
      serviceTier: job?.serviceTier ? 'job' : info?.fastMode != null || info?.serviceTier ? info.serviceTierSource || 'thread' : session?.serviceTier ? 'thread' : defaults?.serviceTier ? 'config' : null,
      daybreak: info?.daybreakEnabled != null ? info.daybreakSource || 'thread' : session?.daybreakEnabled != null ? 'thread' : defaults?.daybreak != null ? 'config' : null,
    },
  }
  const nextModel = state.selectedModel || current.model
  const matchedModel = models.find(option => option.id === nextModel)
  const nextEffort = state.selectedEffort || current.effort || matchedModel?.defaultReasoningEffort || defaults?.reasoningEffort || ''
  const nextTier = state.selectedServiceTier || current.serviceTier
  const nextFast = nextTier ? fastTier(nextTier) : current.fast
  const next: ResolvedModelSettings['next'] = {
    model: nextModel, effort: nextEffort, serviceTier: nextTier, fast: nextFast, daybreak,
    labels: { model: modelLabel(models, nextModel), effort: nextEffort || '未知', fast: enabledLabel(nextFast), daybreak: enabledLabel(daybreak) },
    sources: {
      ...current.sources,
      model: state.selectedModel ? null : current.sources.model,
      effort: state.selectedEffort ? null : current.sources.effort,
      serviceTier: state.selectedServiceTier ? null : current.sources.serviceTier,
    },
  }
  const changes: ModelSettingChange[] = []
  if (current.model !== next.model) changes.push({ key: 'model', label: '模型', from: current.labels.model, to: next.labels.model })
  if (current.effort !== next.effort) changes.push({ key: 'effort', label: '努力程度', from: current.labels.effort, to: next.labels.effort })
  if (current.fast !== next.fast) changes.push({ key: 'fast', label: 'Fast', from: current.labels.fast, to: next.labels.fast })
  return { current, next, changes, hasPendingChange: changes.length > 0 }
}

export function currentModel(state: BridgeState) {
  const { selectedModel, models } = state
  return models.find(m => m.id === (selectedModel || resolveModelSettings(state).current.model)) ??
    models.find(m => m.isDefault)
}

export function worktreeRepo({ worktreeCwd, cwd, knownProjects, health, mode, projectFilter }: BridgeState) {
  const active = mode === 'welcome' && cwd === health?.defaultCwd ? '' : cwd
  return worktreeCwd || active || projectFilter || knownProjects[0] || cwd
}

const emptyView = {
  activeThreadId: null, activeSession: null, sessionLoading: false,
  activeJob: null, activeJobPrompt: '', activeJobImages: [], activeJobOutput: '', activeJobLoading: false,
  liveActivityPhase: 'queued' as LiveActivityPhase, activitySteps: [] as ActivityStep[],
  activityStartedAt: null, activityFinishedAt: null,
  drawerOpen: false, quotaOpen: false, directoryOpen: false, openOptionMenu: null,
  errorBanner: '', noticeBanner: '', worktreeCwd: '',
}

export const useBridge = create<BridgeState>((set, get) => {
  let selection = 0
  let sessionDetailRequest = 0
  let jobDetailRequest = 0
  let listRequest = 0
  let jobsRequest = 0
  let approvalsRequest = 0
  let inboxRequest = 0
  let healthRequest = 0
  let quotaRequest = 0
  let modelsRequest = 0
  let filterTimer: number | undefined
  let stream: EventSource | null = null
  const submittingNotices = new Set<string>()

  function closeStream() {
    stream?.close()
    stream = null
  }

  function changeView() {
    selection++
    sessionDetailRequest++
    jobDetailRequest++
    closeStream()
  }

  const threadKey = (id: string | null) => id || '__new__'
  const pendingNotice = (notice: ParameterNotice) => notice.status !== 'applied'
  const noticesAfterLeaving = (notices: ParameterNotice[], key: string) =>
    notices.filter(notice => notice.threadKey !== key || (key !== '__new__' && !pendingNotice(notice)))
  const pendingFor = (notices: ParameterNotice[], key: string) =>
    [...notices].reverse().find(notice => notice.threadKey === key && pendingNotice(notice))

  function updateOverrides(overrides: Partial<Pick<BridgeState, 'selectedModel' | 'selectedEffort' | 'selectedServiceTier'>>) {
    set(state => {
      const nextState = { ...state, ...overrides }
      const { changes } = resolveModelSettings(nextState)
      const key = threadKey(state.activeThreadId)
      const existing = [...state.parameterNotices].reverse().find(notice =>
        notice.threadKey === key && pendingNotice(notice) && !submittingNotices.has(notice.id))
      if (!changes.length) return {
        ...overrides,
        parameterNotices: state.parameterNotices.filter(notice =>
          notice.threadKey !== key || !pendingNotice(notice) || submittingNotices.has(notice.id)),
      }
      const running = (state.activeJob && isActive(state.activeJob) &&
        (!state.activeThreadId || state.activeJob.threadId === state.activeThreadId)) ||
        state.jobs.some(job => job.threadId === state.activeThreadId && isActive(job))
      const status = running ? 'pending_running' : 'pending'
      const summary = changes.map(change => `${change.label} ${change.from} → ${change.to}`).join(' · ')
      const notice: ParameterNotice = existing ? {
        ...existing, status, changes, summary,
      } : {
        id: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        threadKey: key, status, changes, summary, createdAt: new Date().toISOString(),
      }
      return {
        ...overrides,
        parameterNotices: existing
          ? state.parameterNotices.map(item => item.id === existing.id ? notice : item)
          : [...state.parameterNotices, notice],
      }
    })
  }

  function jobSummary(job: Job, fallback: ResolvedModelSettings['next'], models: ModelOption[]) {
    const model = job.model || fallback.model
    const effort = job.reasoningEffort || job.effort || fallback.effort
    const fast = job.serviceTier ? fastTier(job.serviceTier) : fallback.fast
    return `当前参数：模型 ${modelLabel(models, model)} · 努力程度 ${effort || '未知'} · Fast ${enabledLabel(fast)}`
  }

  function confirmedChanges(notice: ParameterNotice, job: Job, models: ModelOption[]) {
    return notice.changes.map(change => ({
      ...change,
      to: change.label === '模型' && job.model ? modelLabel(models, job.model) :
        change.label === '努力程度' && (job.reasoningEffort || job.effort) ? job.reasoningEffort || job.effort || change.to :
          change.label === 'Fast' && job.serviceTier ? enabledLabel(fastTier(job.serviceTier)) : change.to,
    }))
  }

  function applySentNotice(id: string | undefined, job: Job, key: string, planned: ResolvedModelSettings['next']) {
    if (!id) return
    set(state => ({ parameterNotices: state.parameterNotices.map(notice => notice.id === id && pendingNotice(notice) ? {
      ...notice, threadKey: job.threadId || key, status: 'applied' as const, appliedJobId: job.jobId,
      changes: confirmedChanges(notice, job, state.models),
      summary: jobSummary(job, planned, state.models),
    } : notice) }))
  }

  function confirmStartedNotice(job: Job) {
    set(state => {
      const current = resolveModelSettings({ ...state, activeJob: job }).current
      const notices = state.parameterNotices.map(notice => {
        const threadKey = notice.threadKey === '__new__' && job.threadId ? job.threadId : notice.threadKey
        if (notice.appliedJobId === job.jobId) {
          const changes = confirmedChanges(notice, job, state.models)
          const summary = jobSummary(job, current, state.models)
          if (threadKey === notice.threadKey && summary === notice.summary &&
            changes.every((change, index) => change.to === notice.changes[index].to)) return notice
          return { ...notice, threadKey, changes, summary }
        }
        return threadKey === notice.threadKey ? notice : { ...notice, threadKey }
      })
      return notices.some((notice, index) => notice !== state.parameterNotices[index])
        ? { parameterNotices: notices } : state
    })
  }

  function jobActivity(job: Job, prompt = '', images = job.images || []) {
    return {
      activeJobPrompt: prompt, activeJobImages: images, activeJobOutput: job.output || '', activeJobLoading: false,
      liveActivityPhase: activityPhase(job.status), activitySteps: [] as ActivityStep[],
      activityStartedAt: eventTime(job.createdAt),
      activityFinishedAt: isActive(job) ? null : eventTime(job.finishedAt || job.updatedAt),
    }
  }

  function discover(paths: string[]) {
    return [...new Set([...get().knownProjects, ...paths.filter(Boolean)])]
  }

  async function loadHealth() {
    const request = ++healthRequest
    try {
      const health = await api.getHealth()
      if (request !== healthRequest) return
      if (health.authRequired) { set({ authRequired: true }); return }
      set({ health, cwd: get().cwd || health.defaultCwd })
    } catch (error) {
      if (request === healthRequest) set({ health: null, errorBanner: errorText(error) })
    }
  }

  async function loadModels(force = false) {
    const request = ++modelsRequest
    try {
      const data = await api.getModels(force)
      if (request !== modelsRequest) return
      set({ modelDefaults: data.defaults })
      if (!data.ok) {
        if (force) set({ errorBanner: data.error || '无法加载模型' })
        return
      }
      set({ models: data.models })
      const id = get().selectedModel
      get().chooseModel(data.models.some(model => model.id === id) ? id : '')
    } catch (error) {
      if (request === modelsRequest) set({ errorBanner: errorText(error) })
    }
  }

  async function refreshQuota(force = false) {
    if (!force && get().quotaLoading) return
    const request = ++quotaRequest
    set({ quotaLoading: true })
    try {
      const quota = await api.getQuota(force)
      if (request === quotaRequest) set({ quota })
    } catch (error) {
      if (request === quotaRequest) set({ quota: { ok: false, error: errorText(error) } })
    } finally {
      if (request === quotaRequest) set({ quotaLoading: false })
    }
  }

  async function loadSessions(more = false) {
    const { sessionSearch, projectFilter, sessionsNextCursor, sessionsLoading } = get()
    if (sessionsLoading || filterTimer !== undefined || (more && !sessionsNextCursor)) return
    const request = ++listRequest
    set({ sessionsLoading: true })
    try {
      const page = await api.getSessionsPage(sessionSearch, projectFilter, more ? sessionsNextCursor : null)
      if (request !== listRequest) return
      // Keep already loaded pages and their continuation cursor during a first-page poll.
      const expanded = more || get().sessionsExpanded
      const previous = expanded ? get().sessions : []
      const rows = more ? [...previous, ...page.sessions] : [...page.sessions, ...previous]
      const sessions = new Map<string, SessionSummary>()
      for (const row of rows) if (!sessions.has(row.threadId)) sessions.set(row.threadId, row)
      set({
        sessions: [...sessions.values()],
        sessionsNextCursor: expanded && !more ? sessionsNextCursor : page.nextCursor,
        sessionsExpanded: expanded,
        knownProjects: discover(page.sessions.map(s => s.cwd)),
      })
    } catch (error) {
      if (request === listRequest) set({ errorBanner: errorText(error) })
    } finally {
      if (request === listRequest) set({ sessionsLoading: false })
    }
  }

  function setFilters(search: string, cwd: string) {
    window.clearTimeout(filterTimer)
    listRequest++
    set({
      sessionSearch: search, projectFilter: cwd, sessionsNextCursor: null,
      sessionsExpanded: false, sessionsLoading: false, sessions: [],
    })
    filterTimer = window.setTimeout(() => {
      filterTimer = undefined
      void loadSessions()
    }, search ? 240 : 0)
  }

  async function readSession(id: string, useCwd = false) {
    const request = ++sessionDetailRequest
    const initialCwd = get().cwd
    set({ sessionLoading: true })
    try {
      const session = await api.getSession(id)
      if (request !== sessionDetailRequest || get().activeThreadId !== id) return
      set({
        activeSession: session,
        ...(useCwd && initialCwd === get().cwd && session.cwd ? { cwd: session.cwd } : {}),
      })
    } catch (error) {
      if (request === sessionDetailRequest) set({ errorBanner: errorText(error) })
    } finally {
      if (request === sessionDetailRequest) set({ sessionLoading: false })
    }
  }

  async function rename(id: string, name: string) {
    const view = selection
    try {
      const update = await api.renameSession(id, name)
      listRequest++
      const { sessions, activeSession, activeThreadId, mode, sessionLoading } = get()
      set({
        sessionsLoading: false,
        sessions: sessions.map(row => row.threadId === id ? { ...row, ...update } : row),
        activeSession: activeSession?.threadId === id ? { ...activeSession, ...update } : activeSession,
      })
      if (mode === 'session' && activeThreadId === id && sessionLoading) void readSession(id)
      return true
    } catch (error) {
      if (selection === view) set({ errorBanner: errorText(error) })
      return false
    }
  }

  async function loadApprovals() {
    const request = ++approvalsRequest
    try {
      const approvals = await api.getApprovals()
      if (request === approvalsRequest) set({ approvals })
    } catch (error) {
      if (request === approvalsRequest) set({ errorBanner: errorText(error) })
    }
  }

  async function decide(id: string, decision: ApprovalDecision) {
    try {
      await api.resolveApproval(id, decision)
      set(s => ({ approvals: s.approvals.filter(item => item.approvalId !== id) }))
    } catch (error) {
      set({ errorBanner: errorText(error) })
    } finally {
      await loadApprovals()
    }
  }

  async function refreshUnread() {
    const request = ++inboxRequest
    try {
      const unreadCount = await api.getUnreadCount()
      if (request === inboxRequest) set({ unreadCount })
    } catch { /* Keep the previous badge while offline. */ }
  }

  async function loadJobs() {
    const request = ++jobsRequest
    try {
      const jobs = await api.getJobs()
      if (request !== jobsRequest) return
      const { jobs: previous, activeJob, activeThreadId, mode } = get()
      const running = new Set(previous.filter(isActive).map(job => job.jobId))
      const finished = jobs.filter(job => running.has(job.jobId) && !isActive(job))
      const updatedNotices = get().parameterNotices.map(notice => {
        if (!pendingNotice(notice)) return notice
        const runningHere = jobs.some(job => (job.threadId || '__new__') === notice.threadKey && isActive(job)) ||
          (activeJob && isActive(activeJob) && (activeJob.threadId || '__new__') === notice.threadKey)
        const status: ParameterNotice['status'] = runningHere ? 'pending_running' : 'pending'
        return notice.status === status ? notice : { ...notice, status }
      })
      set({
        jobs, activeJobCount: jobs.filter(isActive).length,
        knownProjects: discover(jobs.map(job => job.cwd)),
        parameterNotices: updatedNotices.some((notice, index) => notice !== get().parameterNotices[index])
          ? updatedNotices : get().parameterNotices,
      })
      const current = activeJob && jobs.find(job => job.jobId === activeJob.jobId)
      if (current && activeJob && isActive(activeJob)) {
        confirmStartedNotice(current)
        if (!isActive(current)) {
          finishJob(current)
          return
        }
        set({ activeJob: current, activeThreadId: current.threadId || activeThreadId })
      }
      if (finished.length) {
        void refreshQuota(true)
        if (mode === 'session' && activeThreadId && finished.some(job => job.threadId === activeThreadId)) {
          void readSession(activeThreadId)
        }
      }
    } catch (error) {
      if (request === jobsRequest) set({ errorBanner: errorText(error) })
    }
  }

  async function readResult(id: string) {
    const request = ++jobDetailRequest
    set({ activeJobLoading: true })
    try {
      const job = await api.getJobResult(id)
      if (request !== jobDetailRequest || get().activeJob?.jobId !== id) return
      set({ activeJob: job, activeThreadId: job.threadId || get().activeThreadId,
        activeJobImages: job.images || get().activeJobImages, activeJobOutput: job.output || '' })
      confirmStartedNotice(job)
    } catch (error) {
      if (request === jobDetailRequest) set({ errorBanner: errorText(error) })
    } finally {
      if (request === jobDetailRequest) set({ activeJobLoading: false })
    }
  }

  function finishJob(job: Job) {
    closeStream()
    const threadId = job.threadId || get().activeThreadId
    const finishedAt = eventTime(job.finishedAt || job.updatedAt)
    const jobs = get().jobs.map(row => row.jobId === job.jobId ? job : row)
    set({
      activeJob: job, activeThreadId: threadId,
      approvals: get().approvals.filter(a => a.jobId !== job.jobId),
      liveActivityPhase: activityPhase(job.status), activityFinishedAt: finishedAt,
      activitySteps: finishedSteps(get().activitySteps, finishedAt),
      jobs, activeJobCount: jobs.filter(isActive).length,
      parameterNotices: get().parameterNotices.map(notice =>
        notice.threadKey === threadId && notice.status === 'pending_running'
          ? { ...notice, status: 'pending' as const } : notice),
    })
    confirmStartedNotice(job)
    void readResult(job.jobId)
    if (threadId) void readSession(threadId)
    void refreshQuota(true)
    void loadSessions()
  }

  function streamJob(job: Job) {
    closeStream()
    const source = stream = new EventSource(api.jobEventsUrl(job.jobId))
    let lastSeq = 0
    let reasoningRound = 0
    let currentAgentId: string | null = null
    let fallbackStepId: string | null = null
    const agentPhases = new Map<string, string | null>()
    const answerBases = new Map<string, string>()
    const completedAnswers: string[] = []
    source.addEventListener('bridge-event', message => {
      if (stream !== source) return
      let event: JobEvent
      try { event = JSON.parse(message.data) as JobEvent } catch { return }
      if (event.seq <= lastSeq) return
      lastSeq = event.seq
      const { type, data = {} } = event
      const current = get().activeJob
      if (current?.jobId !== job.jobId) return
      const at = eventTime(event.ts)
      const item = data.item
      const itemId = data.itemId || item?.id || (item?.type === 'agentMessage' ? currentAgentId : fallbackStepId) || `event-${event.seq}`
      if (type === 'job/queued') {
        set({ liveActivityPhase: 'queued' })
      } else if (type === 'job/started') {
        const threadId = data.threadId || current.threadId || null
        const started: Job = { ...current, ...data, status: 'running' }
        set({ activeJob: started, activeThreadId: threadId, liveActivityPhase: 'starting' })
        confirmStartedNotice(started)
        if (threadId && get().activeSession?.threadId !== threadId) void readSession(threadId)
      } else if (type === 'turn/started') {
        set({ activeJob: { ...current, turnId: data.turn?.id || data.turnId || current.turnId }, liveActivityPhase: 'starting' })
      } else if (type === 'item/started' && item) {
        const id = item.id || data.itemId || `item-${event.seq}`
        if (item.type === 'userMessage') {
          const prompt = userText(item)
          const images = userImages(item)
          if (prompt && !get().activeJobPrompt) set({ activeJobPrompt: prompt })
          if (images.length) set({ activeJobImages: images })
          return
        }
        if (item.type === 'agentMessage') {
          const phase = item.phase ?? null
          agentPhases.set(id, phase)
          currentAgentId = id
          if (phase === 'final_answer' || !phase) {
            const base = completedAnswers.length ? completedAnswers.join('\n\n') + '\n\n' : ''
            answerBases.set(id, base)
            set({ activeJobOutput: base, liveActivityPhase: 'answering' })
          } else if (phase === 'commentary') {
            const step = stepForItem(item, id, at, reasoningRound)
            if (step) set(state => ({
              liveActivityPhase: 'commentary', activitySteps: upsertStep(state.activitySteps, step),
            }))
          }
          return
        }
        if (item.type === 'reasoning') reasoningRound++
        fallbackStepId = id
        const step = stepForItem(item, id, at, reasoningRound)
        if (step) set(state => ({
          liveActivityPhase: item.type === 'reasoning' ? 'thinking' :
            item.type === 'commandExecution' ? 'running_command' :
              item.type === 'fileChange' ? 'editing_files' : 'tool_running',
          activitySteps: upsertStep(state.activitySteps, step),
        }))
      } else if (type === 'item/agentMessage/delta') {
        const id = data.itemId || currentAgentId || ''
        const phase = agentPhases.get(id) ?? null
        const delta = typeof data.delta === 'string' ? data.delta : data.delta?.text
        if (!delta) return
        if (phase === 'commentary') {
          set(state => ({
            liveActivityPhase: 'commentary',
            activitySteps: state.activitySteps.map(step => step.id === id
              ? { ...step, text: (step.text || '').concat(delta).slice(-700) } : step),
          }))
        } else {
          set(state => ({ activeJobOutput: state.activeJobOutput + delta, liveActivityPhase: 'answering' }))
        }
      } else if (type === 'item/commandExecution/outputDelta') {
        const delta = typeof data.delta === 'string' ? data.delta : data.delta?.text
        if (delta) set(state => ({ activitySteps: state.activitySteps.map(step => step.id === itemId
          ? { ...step, outputPreview: (step.outputPreview || '').concat(delta).slice(-500) } : step) }))
      } else if (type === 'item/completed' && item) {
        if (item.type === 'userMessage') {
          const prompt = userText(item)
          const images = userImages(item)
          if (prompt && !get().activeJobPrompt) set({ activeJobPrompt: prompt })
          if (images.length) set({ activeJobImages: images })
          return
        }
        if (item.type === 'agentMessage') {
          const phase = item.phase ?? agentPhases.get(itemId) ?? null
          if (phase === 'commentary') {
            const existing = get().activitySteps.find(step => step.id === itemId)
            const step = existing || stepForItem({ ...item, phase }, itemId, at, reasoningRound)
            if (step) set(state => ({
              activitySteps: upsertStep(state.activitySteps, {
                ...step, text: (item.text || step.text || '').slice(-700), status: 'completed', finishedAt: at,
              }), liveActivityPhase: state.liveActivityPhase === 'waiting_approval' ? 'waiting_approval' : 'working',
            }))
          } else if ((phase === 'final_answer' || !phase) && item.text) {
            const base = answerBases.get(itemId) ?? (completedAnswers.length ? completedAnswers.join('\n\n') + '\n\n' : '')
            completedAnswers.push(item.text)
            set({ activeJobOutput: base + item.text, liveActivityPhase: 'working' })
          }
          if (currentAgentId === itemId) currentAgentId = null
          return
        }
        const existing = get().activitySteps.find(step => step.id === itemId)
        if (item.type === 'reasoning' && !existing) reasoningRound++
        const step = existing || stepForItem(item, itemId, at, reasoningRound)
        if (step) {
          const duration = Math.max(0, (at - step.startedAt) / 1000).toFixed(1)
          const title = item.type === 'reasoning' ? `第 ${reasoningRound} 轮思考完成 (${duration}s)` :
            item.type === 'fileChange' && (item.files?.length || item.changes?.length) ? fileTitle(item) : step.title
          set(state => ({
            activitySteps: upsertStep(state.activitySteps, {
              ...step, title, status: item.status === 'failed' ? 'failed' : 'completed',
              finishedAt: at, exitCode: item.exitCode ?? step.exitCode,
            }), liveActivityPhase: state.liveActivityPhase === 'waiting_approval' ? 'waiting_approval' : 'working',
          }))
        }
        if (fallbackStepId === itemId) fallbackStepId = null
      } else if (type === 'approval/requested' || type === 'approval/resolved') {
        set({ liveActivityPhase: type === 'approval/requested' ? 'waiting_approval' : 'working' })
        // Replay can include already-resolved requests. Only show the live queue.
        void loadApprovals()
      } else if (type === 'turn/completed') {
        set({ liveActivityPhase: 'working' })
      } else if (type === 'job/completed' || type === 'job/failed' || type === 'job/cancelled') {
        const status = type.slice(4) as Job['status']
        finishJob({ ...current, status, error: data.error || current.error, finishedAt: event.ts })
        void loadJobs()
      }
    })
    // EventSource retries from Last-Event-ID. A poll also catches a lost terminal event.
    source.onerror = () => { if (stream === source) void loadJobs() }
  }

  async function inspectJob(job: Job) {
    if (!isActive(job)) return readResult(job.jobId)
    const request = ++jobDetailRequest
    try {
      const latest = await api.getJob(job.jobId)
      if (request !== jobDetailRequest || get().activeJob?.jobId !== job.jobId) return
      if (!isActive(latest)) finishJob(latest)
      else {
        set({ activeJob: latest, activeThreadId: latest.threadId || get().activeThreadId })
        confirmStartedNotice(latest)
        if (latest.threadId && get().activeSession?.threadId !== latest.threadId) {
          void readSession(latest.threadId)
        }
      }
    } catch (error) {
      if (request === jobDetailRequest) set({ errorBanner: errorText(error) })
    }
  }

  function openJob(job: Job, prompt = '', fromSend = false) {
    changeView()
    const switching = !fromSend && (get().mode === 'welcome' || get().activeThreadId !== (job.threadId || null))
    const reset = switching ? { selectedModel: '', selectedEffort: '', selectedServiceTier: '' as const,
      parameterNotices: noticesAfterLeaving(get().parameterNotices, threadKey(get().activeThreadId)) } : {}
    const activeSession = job.threadId && get().activeSession?.threadId === job.threadId ? get().activeSession : null
    set({
      ...emptyView, ...jobActivity(job, prompt), mode: 'job', activeJob: job, activeThreadId: job.threadId || null,
      activeSession,
      cwd: job.cwd || get().cwd,
      ...reset,
    })
    if (isActive(job)) streamJob(job)
    void inspectJob(job)
    if (job.threadId) void readSession(job.threadId)
  }

  async function send(prompt: string, images: string[] = []) {
    const view = selection
    const sendingState = get()
    const { cwd, activeThreadId, selectedModel, selectedEffort, selectedServiceTier, sandboxMode, backend, approvalPolicy } = sendingState
    const key = threadKey(activeThreadId)
    const noticeId = pendingFor(sendingState.parameterNotices, key)?.id
    const planned = resolveModelSettings(sendingState).next
    if (noticeId) submittingNotices.add(noticeId)
    set({ activeJobPrompt: prompt, activeJobImages: images, errorBanner: '', noticeBanner: '' })
    try {
      const job = await api.createJob({
        prompt, images, mode: sandboxMode, backend, approvalPolicy,
        ...(cwd.trim() && { cwd: cwd.trim() }),
        ...(activeThreadId && { threadId: activeThreadId }),
        ...(selectedModel && { model: selectedModel }),
        ...(selectedEffort && { effort: selectedEffort }),
        ...(selectedServiceTier && { serviceTier: selectedServiceTier }),
      })
      applySentNotice(noticeId, job, key, planned)
      if (noticeId) submittingNotices.delete(noticeId)
      if (view === selection) {
        if (activeThreadId) {
          changeView()
          const threadId = job.threadId || activeThreadId
          const activeSession = get().activeSession?.threadId === threadId ? get().activeSession : null
          set({
            ...jobActivity(job, prompt, images), mode: 'session', navTab: 'threads',
            activeThreadId: threadId, activeSession, sessionLoading: false, activeJob: job,
            approvals: get().approvals.filter(approval => approval.jobId !== job.jobId),
          })
          streamJob(job)
          void inspectJob(job)
          if (!activeSession) void readSession(threadId)
        } else openJob({ ...job, images: job.images || images }, prompt, true)
        confirmStartedNotice(job)
        const latest = get()
        const latestKey = threadKey(latest.activeThreadId)
        const selectionChanged = latest.selectedModel !== selectedModel || latest.selectedEffort !== selectedEffort ||
          latest.selectedServiceTier !== selectedServiceTier
        if (selectionChanged) updateOverrides({})
        else if (latest.parameterNotices.some(notice => notice.threadKey === latestKey && pendingNotice(notice))) {
          set(state => ({ parameterNotices: state.parameterNotices.filter(notice =>
            notice.threadKey !== latestKey || !pendingNotice(notice)) }))
        }
      }
      return true
    } catch (error) {
      if (noticeId) {
        submittingNotices.delete(noticeId)
        set(state => ({ parameterNotices: state.parameterNotices.filter(notice =>
          notice.id !== noticeId || !pendingNotice(notice) ||
          !state.parameterNotices.some(other => other.id !== noticeId && other.threadKey === key && pendingNotice(other))) }))
        if (view === selection) updateOverrides({})
      }
      if (view === selection) set({ errorBanner: errorText(error) })
      return false
    } finally {
      void loadJobs()
      void loadSessions()
    }
  }

  async function controlJob(job: Job, instruction?: string) {
    const view = selection
    try {
      if (instruction) await api.steerJob(job.jobId, instruction)
      else await api.cancelJob(job.jobId)
      if (view === selection) set({ noticeBanner: instruction ? '已发送补充指令' : '已请求取消任务' })
      void loadJobs()
      return true
    } catch (error) {
      if (view === selection) set({ errorBanner: errorText(error) })
      return false
    }
  }

  async function refresh() {
    const { activeThreadId, activeJob, refreshing } = get()
    if (refreshing) return
    set({ refreshing: true, errorBanner: '', noticeBanner: '' })
    await Promise.all([
      loadHealth(), loadSessions(), loadJobs(), refreshQuota(true), loadModels(true), loadApprovals(), refreshUnread(),
      activeJob ? inspectJob(activeJob) : null,
      activeThreadId ? readSession(activeThreadId) : null,
    ])
    set({ refreshing: false })
  }

  function startPolling() {
    const unauthorized = () => set({ authRequired: true })
    window.addEventListener('bridge-unauthorized', unauthorized)
    const poll = () => {
      void loadHealth()
      void loadSessions()
      void loadJobs()
      void loadApprovals()
      void refreshUnread()
    }
    poll()
    const active = get().activeJob
    if (active && isActive(active)) {
      set({ activeJobOutput: '', liveActivityPhase: activityPhase(active.status), activitySteps: [] })
      streamJob(active)
    }
    void loadModels()
    void refreshQuota()
    const timer = window.setInterval(poll, 5000)
    const quotaTimer = window.setInterval(() => void refreshQuota(), 60000)
    return () => {
      window.removeEventListener('bridge-unauthorized', unauthorized)
      window.clearInterval(timer)
      window.clearInterval(quotaTimer)
      window.clearTimeout(filterTimer)
      filterTimer = undefined
      changeView()
      healthRequest++
      listRequest++
      jobsRequest++
      approvalsRequest++
      inboxRequest++
      modelsRequest++
      quotaRequest++
      set({ sessionsLoading: false, quotaLoading: false })
    }
  }

  return {
    ...emptyView, mode: 'welcome', navTab: 'threads',
    authRequired: false, unreadCount: 0, refreshUnread, approvalPolicy: 'never', approvals: [], decide,
    theme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
    health: null, quota: null, models: [], modelDefaults: null, quotaLoading: false,
    sessions: [], sessionsNextCursor: null, sessionsExpanded: false, sessionsLoading: false,
    sessionSearch: '', projectFilter: '', knownProjects: [], jobs: [], activeJobCount: 0,
    cwd: '', sandboxMode: 'danger-full-access', backend: 'auto',
    selectedModel: '', selectedEffort: '', selectedServiceTier: '', parameterNotices: [], refreshing: false,
    notificationsEnabled: savedNotificationsEnabled(),
    setFilters, refreshQuota, refresh, startPolling, rename, openJob, send, controlJob,
    setNotificationsEnabled(enabled) {
      try { localStorage.setItem(notificationsKey, String(enabled)) } catch { /* Session only. */ }
      set({ notificationsEnabled: enabled })
    },
    toggleTheme() {
      const theme = get().theme === 'dark' ? 'light' : 'dark'
      document.documentElement.dataset.theme = theme
      try { localStorage.setItem('codex-bridge-theme', theme) } catch { /* Session only. */ }
      set({ theme })
    },
    newChat(cwd, sandboxMode = get().sandboxMode) {
      changeView()
      const previousKey = threadKey(get().activeThreadId)
      set({
        ...emptyView, mode: 'welcome', cwd: cwd || get().cwd, sandboxMode, navTab: 'threads',
        selectedModel: '', selectedEffort: '', selectedServiceTier: '',
        parameterNotices: noticesAfterLeaving(get().parameterNotices, previousKey),
      })
      requestAnimationFrame(() => document.getElementById('prompt')?.focus())
    },
    openSession(session) {
      changeView()
      const previousKey = threadKey(get().activeThreadId)
      const switching = session.threadId !== get().activeThreadId
      const runningJob = get().jobs.find(job => job.threadId === session.threadId && isActive(job))
      const activeSession = get().activeSession?.threadId === session.threadId ? get().activeSession : null
      const sameJob = runningJob?.jobId === get().activeJob?.jobId
      set({
        ...emptyView, mode: 'session', navTab: 'threads', activeThreadId: session.threadId,
        activeSession, activeJob: runningJob || null,
        ...(runningJob && { ...jobActivity(runningJob, sameJob ? get().activeJobPrompt : '') }),
        cwd: session.cwd || get().cwd,
        ...(switching && {
          selectedModel: '', selectedEffort: '', selectedServiceTier: '',
          parameterNotices: noticesAfterLeaving(get().parameterNotices, previousKey),
        }),
      })
      void readSession(session.threadId, true)
      if (runningJob) {
        streamJob(runningJob)
        void inspectJob(runningJob)
      }
    },
    loadMore: () => void loadSessions(true),
    chooseModel(id) {
      const state = get()
      const model = currentModel({ ...state, selectedModel: id })
      const supported = model?.supportedReasoningEfforts.some(e => e.effort === state.selectedEffort)
      updateOverrides({
        selectedModel: id,
        selectedEffort: supported ? state.selectedEffort : '',
        selectedServiceTier: model?.supportsFast === false && state.selectedServiceTier === 'priority'
          ? '' : state.selectedServiceTier,
      })
    },
    chooseEffort(effort) { updateOverrides({ selectedEffort: effort }) },
    chooseServiceTier(tier) { updateOverrides({ selectedServiceTier: tier }) },
    resetModelOverrides() {
      updateOverrides({ selectedModel: '', selectedEffort: '', selectedServiceTier: '' })
    },
    dismissParameterNotice(id) {
      set(state => ({ parameterNotices: state.parameterNotices.filter(notice => notice.id !== id) }))
    },
  }
})
