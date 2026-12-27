import type {
  AccountQuota, Attachment, CreateJobInput, CreateWorktreeInput, CreateWorktreeResult, Health, Job,
  ModelDefaults, ModelOption, SessionDetail, SessionSummary, WorktreeListResponse,
  Approval, ApprovalDecision, Automation, AutomationInput, InboxItem, FileSearchResult, McpStatus, StudioFile, StudioDocument,
} from './types'

const tokenKey = 'codex-bridge-token'

function rememberToken(value: string) {
  try { localStorage.setItem(tokenKey, value) } catch { /* In-memory access still works. */ }
}

function readToken() {
  const { hash, pathname, search } = window.location
  const token = new URLSearchParams(hash.slice(1)).get('t')
  if (token !== null) {
    history.replaceState(history.state, '', pathname + search)
    rememberToken(token)
    return token
  }
  try { return localStorage.getItem(tokenKey) } catch { return null }
}

let token = readToken()

export async function unlock(value: string) {
  const response = await fetch('/approvals', { headers: { 'X-Bridge-Token': value } })
  if (!response.ok) throw new Error(response.status === 401 ? '令牌无效，请重试' : '无法连接到 Codex Bridge')
  token = value
  rememberToken(value)
}

export function withAuthQuery(url: string) {
  if (!token || !url.startsWith('/') || url.startsWith('//')) return url
  const local = new URL(url, window.location.origin)
  if (local.origin !== window.location.origin) return url
  local.searchParams.set('token', token)
  return local.pathname + local.search + local.hash
}

export async function apiRequest<T>(
  url: string, body?: unknown, method = body === undefined ? 'GET' : 'POST',
): Promise<{ data: T; headers: Headers }> {
  const headers = new Headers({ Accept: 'application/json' })
  const sentToken = token
  if (sentToken) headers.set('X-Bridge-Token', sentToken)
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  const response = await fetch(url, {
    method,
    body: JSON.stringify(body),
    headers,
  })
  if (!response.ok) {
    if (response.status === 401 && sentToken === token) window.dispatchEvent(new Event('bridge-unauthorized'))
    const detail = await response.json().catch(() => null)
    throw new Error(detail?.error?.message || response.statusText || `HTTP ${response.status}`)
  }
  return { data: method === 'HEAD' ? undefined : await response.json(), headers: response.headers }
}

export async function apiFetch<T>(url: string, body?: unknown) {
  return (await apiRequest<T>(url, body)).data
}

export const getHealth = () => apiFetch<Health>('/health')
export const getWorktrees = (cwd: string) =>
  apiFetch<WorktreeListResponse>('/worktrees?' + new URLSearchParams({ cwd }))
export const createWorktree = (input: CreateWorktreeInput) =>
  apiFetch<CreateWorktreeResult>('/worktrees', input)
export async function removeWorktree(input: { repoCwd: string; worktreePath: string; force?: boolean }) {
  return (await apiRequest<{ ok: boolean; removed: string }>('/worktrees', input, 'DELETE')).data
}

export const getQuota = (refresh = false) =>
  apiFetch<AccountQuota>('/account/quota' + (refresh ? '?refresh=1' : ''))
export const getModels = (refresh = false) =>
  apiFetch<{ ok: boolean; models: ModelOption[]; defaults: ModelDefaults | null; error?: string }>(
    '/models' + (refresh ? '?refresh=1' : ''),
  )

export async function getSessionsPage(search: string, cwd: string, cursor?: string | null) {
  const query = new URLSearchParams({ limit: '50' })
  if (search.trim()) query.set('search', search.trim())
  if (cwd) query.set('cwd', cwd)
  if (cursor) query.set('cursor', cursor)
  const { data, headers } = await apiRequest<SessionSummary[]>('/sessions?' + query)
  return { sessions: data, nextCursor: headers.get('x-next-cursor') }
}

const sessionPath = (id: string) => '/sessions/' + encodeURIComponent(id)
export const getSession = (id: string) => apiFetch<SessionDetail>(sessionPath(id))
export const renameSession = (id: string, name: string) =>
  apiFetch<{ threadId: string; name: string; title: string }>(sessionPath(id) + '/name', { name })

const jobPath = (id: string) => '/jobs/' + encodeURIComponent(id)
export const getJobs = () => apiFetch<Job[]>('/jobs')
export const getJob = (id: string) => apiFetch<Job>(jobPath(id))
export const getJobResult = (id: string) => apiFetch<Job>(jobPath(id) + '/result')
export const createJob = (input: CreateJobInput) => apiFetch<Job>('/jobs', input)
export async function uploadAttachment(file: File): Promise<Attachment> {
  const dataBase64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('无法读取图片'))
    reader.onerror = () => reject(reader.error || new Error('无法读取图片'))
    reader.readAsDataURL(file)
  })
  return apiFetch<Attachment>('/attachments', { name: file.name, mimeType: file.type, dataBase64 })
}
export const steerJob = (id: string, instruction: string) =>
  apiFetch<Job>(jobPath(id) + '/steer', { instruction })
export const cancelJob = (id: string) => apiFetch<Job>(jobPath(id) + '/cancel', {})
export const jobEventsUrl = (id: string) => withAuthQuery(jobPath(id) + '/events')

export const getApprovals = (jobId?: string) =>
  apiFetch<Approval[]>('/approvals' + (jobId ? '?' + new URLSearchParams({ jobId }) : ''))
export const resolveApproval = (id: string, decision: ApprovalDecision) =>
  apiFetch<{ ok: true }>('/approvals/' + encodeURIComponent(id), { decision })

const automationPath = (id: string) => '/automations/' + encodeURIComponent(id)
export const getAutomations = () => apiFetch<Automation[]>('/automations')
export const createAutomation = (input: AutomationInput) => apiFetch<Automation>('/automations', input)
export const updateAutomation = (id: string, input: Partial<AutomationInput>) =>
  apiRequest<Automation>(automationPath(id), input, 'PATCH')
export const deleteAutomation = (id: string) => apiRequest(automationPath(id), undefined, 'DELETE')
export const runAutomation = (id: string) =>
  apiFetch<{ automation: Automation | null; inboxItem: InboxItem }>(automationPath(id) + '/run', {})
export const getInbox = (status?: InboxItem['status'], limit = 50) =>
  apiFetch<InboxItem[]>('/inbox?' + new URLSearchParams({ limit: String(limit), ...(status && { status }) }))
export const getUnreadCount = async () =>
  Number((await apiRequest<void>('/inbox', undefined, 'HEAD')).headers.get('x-unread-count'))
export const updateInboxItem = (id: string, status: InboxItem['status']) =>
  apiRequest<InboxItem>('/inbox/' + encodeURIComponent(id), { status }, 'PATCH')
export const deleteInboxItem = (id: string) => apiRequest('/inbox/' + encodeURIComponent(id), undefined, 'DELETE')

export const getStudio = (cwd: string) =>
  apiFetch<{ files: StudioFile[]; mcp: McpStatus }>('/studio/overview?' + new URLSearchParams({ cwd }))
export const searchFiles = (cwd: string, query: string, limit = 20) =>
  apiFetch<FileSearchResult>('/files/search?' + new URLSearchParams({ cwd, q: query, limit: String(limit) }))
export const getStudioFile = (path: string, cwd: string) =>
  apiFetch<StudioDocument>('/studio/file?' + new URLSearchParams({ path, cwd }))
export const saveStudioFile = (path: string, content: string, cwd: string) =>
  apiRequest<Omit<StudioDocument, 'content'> & { ok: true }>('/studio/file', { path, content, cwd }, 'PUT')
export const getStudioMcp = () => apiFetch<McpStatus>('/studio/mcp')
