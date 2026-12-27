import { Bell, BellOff, Download, Menu, Moon, RefreshCw, Sun } from 'lucide-react'
import { isActive, prepareNotificationChime, resolveModelSettings, useBridge } from '../store'
import { conversationSections, formatConversationMarkdown, formatSessionTitle, safeMarkdownFilename, sourceLabel } from '../utils/format'
import type { ConversationExport } from '../utils/format'
import { ThreadTitle } from './ThreadTitle'

function ModelStrip() {
  const state = useBridge()
  const { current, changes } = resolveModelSettings(state)
  const running = !!state.activeJob && isActive(state.activeJob)
  const fields = [
    { key: 'model', label: '模型', display: current.labels.model, source: current.sources.model },
    { key: 'effort', label: '努力程度', display: current.labels.effort, source: current.sources.effort },
    { key: 'fast', label: 'Fast', display: current.labels.fast, source: current.sources.serviceTier },
    { key: 'daybreak', label: 'Daybreak', display: current.labels.daybreak, source: current.sources.daybreak },
  ] as const
  return <div className="model-strip">
    {running && <i className="model-live-dot" title="本轮运行中" aria-label="本轮运行中" />}
    {fields.map(({ key, label, display, source }) => {
      const change = changes.find(item => item.key === key)
      const origin = sourceLabel(source)
      const hint = [label + ' · ' + display, key === 'fast' && current.serviceTier, origin,
        running && '本轮运行中', change && `下条消息：${change.to}`].filter(Boolean).join(' · ')
      return <span key={key} title={hint} className={change ? 'changed' : display === '已开启' ? 'enabled' : ''}>
        {label}<b>{change ? `${change.from} → ${change.to}` : display}</b>
      </span>
    })}
  </div>
}

function currentExportInput(state: ReturnType<typeof useBridge.getState>): ConversationExport | null {
  if ((state.navTab !== 'threads' && state.navTab !== 'jobs') || state.mode === 'welcome') return null
  const session = state.activeSession || state.sessions.find(row => row.threadId === state.activeThreadId)
  const job = state.activeJob
  const { current } = resolveModelSettings(state)
  const input: ConversationExport = {
    title: session ? formatSessionTitle(session) : job ? `任务 ${job.jobId.slice(0, 8)}` : '会话',
    cwd: job?.cwd || session?.cwd || state.cwd,
    model: current.labels.model,
    effort: current.labels.effort,
    fast: current.fast,
    turns: state.activeSession?.turns,
    job,
    prompt: state.activeJobPrompt,
    answer: state.activeJobOutput,
  }
  return conversationSections(input).length ? input : null
}

export function canExportCurrentConversation(state = useBridge.getState()) {
  if ((state.navTab !== 'threads' && state.navTab !== 'jobs') || state.mode === 'welcome') return false
  if (state.activeJobPrompt.trim() || state.activeJobOutput.trim() || state.activeJob?.output?.trim()) return true
  return !!state.activeSession?.turns.some(turn => turn.items.some(item => {
    if (item.type === 'userMessage') return !!(item.text?.trim() || item.content?.some(part =>
      typeof part === 'string' ? part.trim() : part.text?.trim()))
    return (item.type === 'exitedReviewMode' || item.type === 'agentMessage' &&
      (!item.phase || item.phase === 'final_answer')) && !!item.text?.trim()
  }))
}

export function exportCurrentConversation() {
  const input = currentExportInput(useBridge.getState())
  if (!input) return
  try {
    const blob = new Blob([formatConversationMarkdown(input)], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    try {
      const link = document.createElement('a')
      link.href = url
      link.download = safeMarkdownFilename(input.title) + '.md'
      document.body.append(link)
      try { link.click() } finally { link.remove() }
      useBridge.setState({ noticeBanner: '已导出 Markdown' })
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
  } catch {
    useBridge.setState({ noticeBanner: '导出失败，请重试' })
  }
}

export function TopBar() {
  const state = useBridge()
  const { theme, toggleTheme, refresh, refreshing, navTab: tab, mode, activeThreadId: id } = state
  const panel = tab === 'worktrees' ? 'Worktrees' : tab === 'automations' ? '自动化' : tab === 'studio' ? 'Studio' : ''
  const session = state.activeSession || state.sessions.find(row => row.threadId === id)
  const name = session ? formatSessionTitle(session) : mode === 'job' ? '任务详情' : '会话'
  const title = id ? <ThreadTitle key={id} id={id} title={name} /> : mode === 'welcome' ? '新建对话' : name
  const notificationsEnabled = state.notificationsEnabled
  async function toggleNotifications() {
    if (notificationsEnabled) {
      state.setNotificationsEnabled(false)
      useBridge.setState({ noticeBanner: '已关闭任务提醒' })
      return
    }
    const sound = prepareNotificationChime()
    let desktop = false
    if (typeof Notification !== 'undefined') {
      try {
        const permission = typeof Notification.requestPermission === 'function'
          ? await Notification.requestPermission() : Notification.permission
        desktop = permission === 'granted'
      } catch { /* The sound remains available where supported. */ }
    }
    state.setNotificationsEnabled(true)
    useBridge.setState({ noticeBanner: desktop ? '已开启任务提醒：系统通知与提示音' : sound
      ? '已开启任务提醒：提示音' : '已开启任务提醒；当前浏览器无法播放提示音' })
  }
  return <header className="topbar">
    <button title="展开侧栏" className="icon-button menu" onClick={() => useBridge.setState({ drawerOpen: true })}>
      <Menu size={18} />
    </button>
    <div className="title-slot">{panel || title}</div>
    {!panel && <ModelStrip />}
    <div className="flex gap-1 ml-auto">
      {canExportCurrentConversation(state) && <button className="icon-button" title="导出 Markdown" aria-label="导出 Markdown"
        onClick={exportCurrentConversation}><Download size={17} /></button>}
      <button className="icon-button" title={notificationsEnabled ? '关闭任务提醒' : '开启任务提醒'}
        aria-label={notificationsEnabled ? '关闭任务提醒' : '开启任务提醒'} aria-pressed={notificationsEnabled}
        onClick={() => void toggleNotifications()}>
        {notificationsEnabled ? <Bell size={17} /> : <BellOff size={17} />}
      </button>
      <button className="icon-button" title={theme === 'dark' ? '切换浅色模式' : '切换深色模式'} onClick={toggleTheme}>
        {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
      </button>
      <button className="icon-button" title="刷新" disabled={refreshing} onClick={refresh}>
        <RefreshCw size={16} className={refreshing ? 'spin' : ''} />
      </button>
    </div>
  </header>
}
