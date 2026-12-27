import { Menu, Moon, RefreshCw, Sun } from 'lucide-react'
import { isActive, resolveModelSettings, useBridge } from '../store'
import { formatSessionTitle, sourceLabel } from '../utils/format'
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

export function TopBar() {
  const theme = useBridge(s => s.theme)
  const toggleTheme = useBridge(s => s.toggleTheme)
  const refresh = useBridge(s => s.refresh)
  const refreshing = useBridge(s => s.refreshing)
  const tab = useBridge(s => s.navTab)
  const panel = tab === 'worktrees' ? 'Worktrees' : tab === 'automations' ? '自动化' : tab === 'studio' ? 'Studio' : ''
  const mode = useBridge(s => s.mode)
  const id = useBridge(s => s.activeThreadId)
  const session = useBridge(s => s.activeSession || s.sessions.find(row => row.threadId === id))
  const name = session ? formatSessionTitle(session) : mode === 'job' ? '任务详情' : '会话'
  const title = id ? <ThreadTitle key={id} id={id} title={name} /> : mode === 'welcome' ? '新建对话' : name
  return <header className="topbar">
    <button title="展开侧栏" className="icon-button menu" onClick={() => useBridge.setState({ drawerOpen: true })}>
      <Menu size={18} />
    </button>
    <div className="title-slot">{panel || title}</div>
    {!panel && <ModelStrip />}
    <div className="flex gap-1 ml-auto">
      <button className="icon-button" title={theme === 'dark' ? '切换浅色模式' : '切换深色模式'} onClick={toggleTheme}>
        {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
      </button>
      <button className="icon-button" title="刷新" disabled={refreshing} onClick={refresh}>
        <RefreshCw size={16} className={refreshing ? 'spin' : ''} />
      </button>
    </div>
  </header>
}
