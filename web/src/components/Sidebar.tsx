import { useMemo, useState } from 'react'
import {
  ChevronDown, ChevronRight, Clock3, Folder, GitBranch, ListChecks, MessagesSquare, Plus, Search, SlidersHorizontal, X,
} from 'lucide-react'
import { isActive, useBridge, worktreeRepo } from '../store'
import type { SessionSummary } from '../types'
import { folderLabel, formatRelativeTime, formatSessionTitle } from '../utils/format'
import { BrandMark } from './BrandMark'
import { JobStatus } from './MessageView'
import { OptionMenu } from './OptionMenu'
import { QuotaCard } from './QuotaPopover'
import { ThreadTitle } from './ThreadTitle'

function Filters() {
  const search = useBridge(s => s.sessionSearch)
  const filter = useBridge(s => s.projectFilter)
  const projects = useBridge(s => s.knownProjects)
  const setFilters = useBridge(s => s.setFilters)
  return <div className="filters">
    <label className="search-field">
      <Search size={14} />
      <input type="search" placeholder="搜索会话…" aria-label="搜索会话" value={search}
        onChange={e => setFilters(e.target.value, filter)} />
    </label>
    <OptionMenu label="筛选项目" className="project-filter" placement="down"
      value={filter} title={filter || '全部项目'}
      display={<><Folder size={14} /><span className="truncate">{filter ? folderLabel(filter) : '全部项目'}</span></>}
      onChange={value => setFilters(search, value)} options={[
        { value: '', label: '全部项目' },
        ...projects.map(path => ({ value: path, label: folderLabel(path), description: path })),
      ]} />
  </div>
}

function Project({ cwd, rows, running }: { cwd: string; rows: SessionSummary[]; running: Set<string | undefined> }) {
  const [collapsed, setCollapsed] = useState(false)
  const open = useBridge(s => s.openSession)
  const selected = useBridge(s => s.activeThreadId)
  return <section className="project">
    <button className="project-name" onClick={() => setCollapsed(!collapsed)} aria-expanded={!collapsed} title={cwd}>
      {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
      <Folder size={14} /><span className="truncate">{folderLabel(cwd) || '其他会话'}</span>
      <span className="count">{rows.length}</span>
    </button>
    {!collapsed && rows.map(row => {
      const source = row.lastJobId || row.source === 'codex-bridge' ? 'bridge' : row.source || 'cli'
      return <ThreadTitle key={row.threadId} id={row.threadId} selected={selected === row.threadId}
        title={formatSessionTitle(row)} open={() => open(row)}>
        <span className="row-meta">
          {running.has(row.threadId) && <i className="dot live" title="任务运行中" />}
          <span className="source">{source}</span>
          <time title={row.updatedAt}>{formatRelativeTime(row.updatedAt || row.createdAt)}</time>
        </span>
      </ThreadTitle>
    })}
  </section>
}

function Threads() {
  const sessions = useBridge(s => s.sessions)
  const jobs = useBridge(s => s.jobs)
  const more = useBridge(s => s.sessionsNextCursor)
  const loadMore = useBridge(s => s.loadMore)
  const loading = useBridge(s => s.sessionsLoading)
  const running = useMemo(() => new Set(jobs.filter(isActive).map(job => job.threadId)), [jobs])
  const groups = useMemo(() => {
    const map = new Map<string, SessionSummary[]>()
    for (const row of sessions) {
      const cwd = row.cwd || ''
      if (!map.has(cwd)) map.set(cwd, [])
      map.get(cwd)!.push(row)
    }
    return [...map]
  }, [sessions])

  return <>
    <Filters />
    <div className="sidebar-list">
      {groups.map(([cwd, rows]) => <Project key={cwd} cwd={cwd} rows={rows} running={running} />)}
      {!groups.length && <p className="empty">{loading ? '正在加载…' : '暂无会话'}</p>}
      {more && <button className="secondary w-full my-2" disabled={loading} onClick={loadMore}>加载更多</button>}
    </div>
  </>
}

function Jobs() {
  const jobs = useBridge(s => s.jobs)
  const approvals = useBridge(s => s.approvals)
  const selected = useBridge(s => s.activeJob?.jobId)
  const open = useBridge(s => s.openJob)
  return <div className="sidebar-list">
    {!jobs.length && <p className="empty">暂无任务</p>}
    {jobs.map(job => <button className="job-row" key={job.jobId} onClick={() => open(job)}
      aria-current={job.jobId === selected} title={job.cwd + '\n' + job.jobId}>
      <span className="flex items-center gap-2">
        <JobStatus status={job.status} />
        {approvals.some(a => a.jobId === job.jobId) && <span className="wt-badge warning">待审批</span>}
        <time className="ml-auto">{formatRelativeTime(job.updatedAt || job.createdAt)}</time>
      </span>
      <span className="cwd-chip"><Folder size={13} /><span className="truncate">{folderLabel(job.cwd)}</span></span>
      <span className="row-meta"><span>{job.backend}</span>·<span className="truncate">{job.model || '默认模型'}</span></span>
    </button>)}
  </div>
}

function ProjectDirectories() {
  const selected = useBridge(worktreeRepo)
  const projects = useBridge(s => s.knownProjects)
  const cwd = useBridge(s => s.cwd)
  const paths = [...new Set([cwd, ...projects, selected].filter(Boolean))]
  return <div className="sidebar-list">
    <h2 className="muted text-xs px-2 py-2">项目目录</h2>
    {paths.map(path => <button key={path} className="job-row" aria-current={selected === path}
      title={path} onClick={() => useBridge.setState({ worktreeCwd: path, drawerOpen: false })}>
      <span className="flex items-center gap-2"><Folder size={14} /><span className="truncate">{folderLabel(path)}</span></span>
      <span className="row-meta"><span className="truncate">{path}</span></span>
    </button>)}
  </div>
}

function BackendStatus() {
  const health = useBridge(s => s.health)
  const version = health?.appServer?.version || health?.execJson?.version
  return <div className="backend-status">
    {(['appServer', 'execJson'] as const).map(key => {
      const backend = health?.[key]
      return <span key={key} title={backend?.error || (backend?.ok ? '可用' : '未连接')}>
        <i className={'dot ' + (!backend ? '' : backend.ok ? 'online' : 'offline')} />
        {key === 'appServer' ? 'app-server' : 'exec-json'}
      </span>
    })}
    <span className="truncate ml-auto" title={version}>{version?.replace(/^codex(-cli)?\s+/i, '')}</span>
  </div>
}

export function Sidebar({ onOpenPalette }: { onOpenPalette: () => void }) {
  const open = useBridge(s => s.drawerOpen)
  const tab = useBridge(s => s.navTab)
  const count = useBridge(s => s.activeJobCount)
  const unread = useBridge(s => s.unreadCount)
  const newChat = useBridge(s => s.newChat)
  const close = () => useBridge.setState({ drawerOpen: false, quotaOpen: false })
  return <>
    {open && <button className="scrim" onClick={close} aria-label="关闭侧栏" tabIndex={-1} />}
    <aside className={'sidebar' + (open ? ' open' : '')}>
      <div className="sidebar-head">
        <div className="brand flex items-center gap-2.5">
          <BrandMark />Codex Bridge
          <button className="icon-button menu ml-auto" title="收起侧栏" onClick={close}><X size={17} /></button>
        </div>
        <button className="new-chat" onClick={() => newChat()}><Plus size={16} />新建对话</button>
        <button className="palette-trigger" title="快速切换 (Ctrl / ⌘ + K)" aria-keyshortcuts="Control+K Meta+K"
          onClick={onOpenPalette}><Search size={14} /><span>快速切换</span><kbd>⌘K</kbd></button>
        <nav className="tabs nav-tabs" aria-label="工作台">
          <button aria-pressed={tab === 'threads'} onClick={() => useBridge.setState({ navTab: 'threads' })}>
            <MessagesSquare size={14} />会话
          </button>
          <button aria-pressed={tab === 'jobs'} onClick={() => useBridge.setState({ navTab: 'jobs' })}>
            <ListChecks size={15} />任务{count > 0 && <span className="active-count">{count}</span>}
          </button>
          <button aria-pressed={tab === 'worktrees'} onClick={() => useBridge.setState({ navTab: 'worktrees', drawerOpen: false })}>
            <GitBranch size={14} />Worktrees
          </button>
          <button aria-pressed={tab === 'automations'} onClick={() => useBridge.setState({ navTab: 'automations', drawerOpen: false })}>
            <Clock3 size={14} />自动化{unread > 0 && <span className="inbox-count" title={unread + ' 条未读'}>{unread}</span>}
          </button>
          <button aria-pressed={tab === 'studio'} onClick={() => useBridge.setState({ navTab: 'studio', drawerOpen: false })}>
            <SlidersHorizontal size={14} />Studio
          </button>
        </nav>
      </div>
      {tab === 'threads' ? <Threads /> : tab === 'jobs' ? <Jobs /> : <ProjectDirectories />}
      <footer><QuotaCard /><BackendStatus /></footer>
    </aside>
  </>
}
