import { useEffect, useState, type FormEvent } from 'react'
import { Check, Clock3, Inbox, LoaderCircle, MessageSquare, Pencil, Play, Plus, Trash2, X } from 'lucide-react'
import * as api from '../api'
import { useBridge, worktreeRepo } from '../store'
import type { Automation, AutomationInput, InboxItem, SandboxMode, ServiceTier } from '../types'
import { formatRelativeTime } from '../utils/format'
import { Markdown } from './Markdown'

const labels = { unread: '未读', accepted: '已采纳', dismissed: '已忽略' }
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const dateLabel = (time: string) => new Date(time).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
const cronPresets = [
  { label: '每天 09:00', expr: '0 9 * * *' },
  { label: '工作日 09:30', expr: '30 9 * * 1-5' },
  { label: '每周一 10:00', expr: '0 10 * * 1' },
  { label: '每小时整点', expr: '0 * * * *' },
]

function ScheduleForm({ cancel, save, busy, automation }: {
  cancel: () => void
  save: (input: AutomationInput) => void
  busy: boolean
  automation?: Automation
}) {
  const cwd = useBridge(worktreeRepo)
  const models = useBridge(s => s.models)
  const defaults = useBridge(s => s.modelDefaults)
  const [model, setModel] = useState(automation?.model ?? '')
  const [scheduleMode, setScheduleMode] = useState<'interval' | 'cron'>(automation?.cronExpr ? 'cron' : 'interval')
  const [cronExpr, setCronExpr] = useState(automation?.cronExpr || cronPresets[0].expr)
  const selected = models.find(m => m.id === (model || defaults?.model)) ?? models.find(m => m.isDefault)
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    const value = (key: string) => String(data.get(key) || '').trim()
    const effort = value('effort')
    const serviceTier = value('serviceTier') as ServiceTier
    save({
      name: value('name'), cwd: value('cwd'), prompt: value('prompt'), mode: value('mode') as SandboxMode,
      ...(scheduleMode === 'cron' ? { cronExpr: cronExpr.trim() } : {
        intervalMins: Number(value('intervalMins')), ...(automation && { cronExpr: null }),
      }),
      model: model || null, effort: effort || null, serviceTier: serviceTier || null,
    })
  }
  return <form className="wt-panel wt-create" onSubmit={submit}>
    <fieldset disabled={busy}>
      <legend className="font-semibold">{automation ? '编辑定时任务' : '新建定时任务'}</legend>
      <div className="wt-fields">
        <label className="col-span-full">名称<input required autoFocus name="name" placeholder="例行检查" defaultValue={automation?.name} /></label>
        <div className="col-span-full schedule-options">
          <span>运行时间</span>
          <div className="schedule-mode" role="group" aria-label="运行时间类型">
            <button type="button" aria-pressed={scheduleMode === 'interval'} onClick={() => setScheduleMode('interval')}>固定间隔（分钟）</button>
            <button type="button" aria-pressed={scheduleMode === 'cron'} onClick={() => setScheduleMode('cron')}>Cron 定时</button>
          </div>
          {scheduleMode === 'interval' ?
            <label>间隔（分钟）<input required type="number" min={1} name="intervalMins" defaultValue={automation?.intervalMins ?? 60} /></label> :
            <>
              <div className="schedule-presets" aria-label="Cron 预设">
                {cronPresets.map(preset => <button type="button" key={preset.expr} aria-pressed={cronExpr === preset.expr}
                  onClick={() => setCronExpr(preset.expr)}>{preset.label}</button>)}
              </div>
              <label>Cron 表达式<input required value={cronExpr} onChange={e => setCronExpr(e.target.value)}
                placeholder="分 时 日 月 周" aria-describedby="cron-hint" spellCheck={false} /></label>
              <p className="wt-hint" id="cron-hint">5 项：分 时 日 月 周。支持 *、*/n、范围和逗号列表；按本地时间运行。</p>
            </>}
        </div>
        <label className="col-span-full">工作目录 · cwd<input required name="cwd" defaultValue={automation?.cwd ?? cwd} /></label>
        <label className="col-span-full">提示词 · prompt<textarea required rows={4} name="prompt" placeholder="每次运行时让 Codex 做什么？" defaultValue={automation?.prompt} /></label>
        <label>权限模式<select name="mode" defaultValue={automation?.mode ?? 'danger-full-access'}>
          <option value="read-only">只读</option>
          <option value="workspace-write">可写</option>
          <option value="danger-full-access">全权限</option>
        </select></label>
        <label>模型<select value={model} onChange={e => setModel(e.target.value)}>
          <option value="">跟随配置</option>
          {model && !models.some(m => m.id === model) && <option value={model}>{model}</option>}
          {models.map(m => <option key={m.id} value={m.id}>{m.displayName}</option>)}
        </select></label>
        <label>努力程度<select name="effort" key={model} defaultValue={automation?.effort ?? ''}>
          <option value="">跟随配置</option>
          {automation?.effort && !selected?.supportedReasoningEfforts.some(e => e.effort === automation.effort) &&
            <option value={automation.effort}>{automation.effort}</option>}
          {selected?.supportedReasoningEfforts.map(e => <option key={e.effort}>{e.effort}</option>)}
        </select></label>
        <label>服务层级<select name="serviceTier" defaultValue={automation?.serviceTier ?? ''}>
          <option value="">跟随配置</option>
          {['default', 'priority', 'flex'].map(tier => <option key={tier}>{tier}</option>)}
        </select></label>
      </div>
      <div className="wt-actions mt-4">
        <span className="wt-hint mr-auto">定时任务不请求审批，请谨慎选择权限。</span>
        <button type="button" className="secondary" onClick={cancel}>取消</button>
        <button className="secondary wt-primary">{automation ? '保存修改' : '创建并启用'}</button>
      </div>
    </fieldset>
  </form>
}

export function AutomationsView() {
  const unread = useBridge(s => s.unreadCount)
  const refreshUnread = useBridge(s => s.refreshUnread)
  const refreshing = useBridge(s => s.refreshing)
  const openSession = useBridge(s => s.openSession)
  const locked = useBridge(s => s.authRequired)
  const [inbox, setInbox] = useState(false)
  const [creating, setCreating] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [tasks, setTasks] = useState<Automation[]>([])
  const [items, setItems] = useState<InboxItem[]>([])
  const [filter, setFilter] = useState<InboxItem['status'] | ''>('')
  const [limit, setLimit] = useState(50)
  const [busy, setBusy] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [version, setVersion] = useState(0)

  useEffect(() => {
    if (refreshing || locked) return
    let current = true
    setLoading(true)
    const load = inbox
      ? api.getInbox(filter || undefined, limit).then(data => { if (current) setItems(data) })
      : api.getAutomations().then(data => { if (current) setTasks(data) })
    load.catch(error => { if (current) setError(errorText(error)) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [inbox, filter, limit, version, refreshing, unread, locked])

  async function change(id: string, action: () => Promise<unknown>, notice?: string, onSuccess?: () => void) {
    if (busy.includes(id)) return
    setBusy(previous => [...previous, id])
    setError('')
    try {
      await action()
      if (id === 'create') setCreating(false)
      onSuccess?.()
      if (notice && useBridge.getState().navTab === 'automations') useBridge.setState({ noticeBanner: notice })
      setVersion(v => v + 1)
      void refreshUnread()
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(previous => previous.filter(key => key !== id)) }
  }

  return <div className="reader">
    <div className="wt-content automations">
      <div className="wt-actions">
        <nav className="tabs" aria-label="自动化视图">
          <button aria-pressed={!inbox} onClick={() => setInbox(false)}><Clock3 size={14} />定时任务</button>
          <button aria-pressed={inbox} onClick={() => setInbox(true)}><Inbox size={14} />收件箱 Inbox
            {unread > 0 && <span className="inbox-count">{unread}</span>}
          </button>
        </nav>
        {inbox ? <select className="secondary ml-auto" aria-label="筛选收件箱" value={filter}
          onChange={e => { setLimit(50); setFilter(e.target.value as typeof filter) }}>
          <option value="">全部结果</option>
          {Object.entries(labels).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select> : !creating && <button className="secondary wt-primary ml-auto" onClick={() => { setEditingId(null); setCreating(true) }}>
          <Plus size={14} />新建任务
        </button>}
      </div>
      {error && <div className="banner error" role="alert">{error}
        <button className="ml-auto" title="关闭" onClick={() => setError('')}><X size={14} /></button>
      </div>}
      {!inbox && creating && <ScheduleForm busy={busy.includes('create')} cancel={() => setCreating(false)}
        save={input => void change('create', () => api.createAutomation(input), '已启用定时任务')} />}
      {loading && <LoaderCircle aria-label="正在加载" className="spin mx-auto muted" size={16} />}
      {!inbox && <>
        {!loading && !tasks.length && !creating && <p className="empty">暂无定时任务。创建任务后，运行结果会送到收件箱。</p>}
        {tasks.map(task => editingId === task.id ? <ScheduleForm key={task.id} automation={task}
          busy={busy.includes(task.id)} cancel={() => setEditingId(null)}
          save={input => void change(task.id, () => api.updateAutomation(task.id, input), '已保存定时任务', () => setEditingId(null))} />
          : <article className="wt-panel" key={task.id}>
          <div className="wt-actions">
            <h3 className="font-semibold">{task.name}</h3>
            <span className={'wt-badge ' + (task.enabled ? 'online' : 'muted')}>{task.enabled ? '已启用' : '已暂停'}</span>
            <span className="wt-hint">{task.cronExpr ? `Cron: ${task.cronExpr}` : `每 ${task.intervalMins} 分钟`} · {task.mode}</span>
          </div>
          <code className="wt-path">{task.cwd}</code>
          <p className="my-3 whitespace-pre-wrap">{task.prompt}</p>
          <div className="wt-actions">
            <div className="wt-hint mr-auto">
              {task.nextRunAt && <p>下次运行 {dateLabel(task.nextRunAt)}</p>}
              {task.lastRunAt && <p>上次运行 {dateLabel(task.lastRunAt)}</p>}
            </div>
            <fieldset className="wt-actions" disabled={busy.includes(task.id)}>
              <button className="secondary" onClick={() => { setCreating(false); setEditingId(task.id) }}><Pencil size={13} />编辑</button>
              <button className="secondary" onClick={() => change(task.id, () => api.updateAutomation(task.id, { enabled: !task.enabled }))}>
                {task.enabled ? '暂停' : '启用'}
              </button>
              <button className="secondary wt-primary" onClick={() => change(task.id, () => api.runAutomation(task.id), '运行记录已送达收件箱')}>
                {busy.includes(task.id) ? <LoaderCircle className="spin" size={13} /> : <Play size={13} />}立即运行
              </button>
              <button className="secondary cancel" onClick={() => {
                if (window.confirm('删除定时任务“' + task.name + '”？已有结果会保留。')) void change(task.id, () => api.deleteAutomation(task.id))
              }}><Trash2 size={13} />删除</button>
            </fieldset>
          </div>
        </article>)}
      </>}
      {inbox && <>
        {!loading && !items.length && <p className="empty">暂无符合条件的运行结果</p>}
        {items.map(item => <article className="wt-panel wt-result" key={item.id}>
          <div className="wt-actions">
            <strong>{item.automationName}</strong>
            <span className={'wt-badge ' + (item.status === 'unread' ? 'online' : 'muted')}>{labels[item.status]}</span>
            <time className="ml-auto" title={dateLabel(item.createdAt)}>{formatRelativeTime(item.createdAt)}</time>
          </div>
          {item.error && item.output && <p className="offline">{item.error}</p>}
          <div className="inbox-markdown"><Markdown text={item.output || item.summary} /></div>
          <fieldset className="wt-actions mt-4" disabled={busy.includes(item.id)}>
            <button className="secondary wt-primary" disabled={item.status === 'accepted'}
              onClick={() => change(item.id, () => api.updateInboxItem(item.id, 'accepted'))}><Check size={14} />采纳</button>
            <button className="secondary" disabled={!item.threadId} onClick={() => {
              const cwd = useBridge.getState().jobs.find(job => job.jobId === item.jobId)?.cwd || ''
              if (item.threadId) openSession({ threadId: item.threadId, cwd })
            }}><MessageSquare size={14} />进入对话继续</button>
            <button className="secondary" disabled={item.status === 'dismissed'}
              onClick={() => change(item.id, () => api.updateInboxItem(item.id, 'dismissed'))}>忽略</button>
            <button className="secondary cancel" onClick={() => {
              if (window.confirm('删除此条收件箱记录？')) void change(item.id, () => api.deleteInboxItem(item.id))
            }}><Trash2 size={13} />删除</button>
          </fieldset>
        </article>)}
        {items.length >= limit && <button className="secondary" onClick={() => setLimit(value => value + 50)}>加载更多</button>}
      </>}
    </div>
  </div>
}
