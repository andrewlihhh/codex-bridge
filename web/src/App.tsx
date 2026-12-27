import { useEffect, useRef, useState } from 'react'
import { LockKeyhole, X } from 'lucide-react'
import { unlock } from './api'
import { isActive, playNotificationChime, useBridge } from './store'
import type { Job } from './types'
import { Sidebar } from './components/Sidebar'
import { TopBar } from './components/TopBar'
import { MessageView } from './components/MessageView'
import { Composer } from './components/Composer'
import { WorktreesView } from './components/WorktreesView'
import { AutomationsView } from './components/AutomationsView'
import { StudioView } from './components/StudioView'
import { CommandPalette } from './components/CommandPalette'

function notify(title: string, body: string, tag: string) {
  playNotificationChime()
  if (!document.hidden || typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  try { new Notification(title, { body, tag }) } catch { /* Desktop notifications are optional. */ }
}

function TokenPrompt() {
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  return <div className="token-overlay" role="dialog" aria-modal="true" aria-labelledby="token-title">
    <form className="wt-panel" onSubmit={async e => {
      e.preventDefault()
      const value = String(new FormData(e.currentTarget).get('token')).trim()
      if (pending || !value) return
      setPending(true)
      try {
        await unlock(value)
        useBridge.setState({ authRequired: false, errorBanner: '' })
      } catch (error) {
        setError(error instanceof Error ? error.message : '验证失败')
        setPending(false)
      }
    }}>
      <h2 id="token-title" className="flex items-center gap-2 font-semibold"><LockKeyhole size={17} />连接 Codex Bridge</h2>
      <p>输入本机的访问令牌。验证通过后将保存在此浏览器。</p>
      <input autoFocus required type="password" name="token" placeholder="CODEX_BRIDGE_TOKEN" aria-label="访问令牌" />
      {error && <span className="offline" role="alert">{error}</span>}
      <button className="new-chat" disabled={pending}>{pending ? '正在验证…' : '连接'}</button>
    </form>
  </div>
}

function Banners() {
  const error = useBridge(s => s.errorBanner)
  const notice = useBridge(s => s.noticeBanner)
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => useBridge.setState({ noticeBanner: '' }), 3600)
    return () => window.clearTimeout(timer)
  }, [notice])
  if (!error && !notice) return null
  return <div className="mx-4 mt-3">
    <div className={'banner mx-auto max-w-3xl ' + (error ? 'error' : '')} role={error ? 'alert' : 'status'}>
      {error || notice}
      <button className="ml-auto" title="关闭" onClick={() => useBridge.setState({ errorBanner: '', noticeBanner: '' })}>
        <X size={15} />
      </button>
    </div>
  </div>
}

export default function App() {
  const startPolling = useBridge(s => s.startPolling)
  const tab = useBridge(s => s.navTab)
  const locked = useBridge(s => s.authRequired)
  const approvalCount = useBridge(s => s.approvals.length)
  const activeJobCount = useBridge(s => s.activeJobCount)
  const [unseenFinish, setUnseenFinish] = useState<'completed' | 'failed' | null>(null)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const paletteReturnFocus = useRef<HTMLElement | null>(null)
  const openPalette = () => {
    paletteReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setPaletteOpen(true)
  }
  const closePalette = (restoreFocus = true) => {
    setPaletteOpen(false)
    if (restoreFocus) requestAnimationFrame(() => paletteReturnFocus.current?.focus())
  }
  useEffect(() => { if (!locked) return startPolling() }, [startPolling, locked])
  useEffect(() => { if (locked) setPaletteOpen(false) }, [locked])
  useEffect(() => {
    const clearFinish = () => setUnseenFinish(null)
    const visible = () => { if (!document.hidden) clearFinish() }
    window.addEventListener('focus', clearFinish)
    document.addEventListener('visibilitychange', visible)
    const unsubscribe = useBridge.subscribe((state, previous) => {
      if (state.approvals === previous.approvals && state.jobs === previous.jobs &&
        state.activeJob === previous.activeJob) return
      const knownApprovals = new Set(previous.approvals.map(item => item.approvalId))
      const newApprovals = state.approvals.filter(item => !knownApprovals.has(item.approvalId))
      const before = new Map<string, Job>()
      const after = new Map<string, Job>()
      if (previous.activeJob) before.set(previous.activeJob.jobId, previous.activeJob)
      if (state.activeJob) after.set(state.activeJob.jobId, state.activeJob)
      for (const job of previous.jobs) before.set(job.jobId, job)
      for (const job of state.jobs) after.set(job.jobId, job)
      const finished = [...after.values()].filter(job => {
        const prior = before.get(job.jobId)
        return prior && isActive(prior) && (job.status === 'completed' || job.status === 'failed')
      })
      if (finished.length && (document.hidden || !document.hasFocus())) {
        setUnseenFinish(current => current === 'failed' || finished.some(job => job.status === 'failed')
          ? 'failed' : 'completed')
      }
      if (!state.notificationsEnabled) return
      for (const approval of newApprovals) {
        notify('待审批', 'Codex Bridge 有新的审批请求。', `codex-bridge-approval-${approval.approvalId}`)
      }
      for (const job of finished) {
        notify(job.status === 'failed' ? '任务失败' : '任务已完成',
          job.status === 'failed' ? 'Codex Bridge 中的任务失败。' : 'Codex Bridge 中的任务已完成。',
          `codex-bridge-job-${job.jobId}`)
      }
    })
    return () => {
      unsubscribe()
      window.removeEventListener('focus', clearFinish)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [])
  useEffect(() => {
    document.title = approvalCount > 0 ? '[待审批] Codex Bridge' : unseenFinish === 'failed'
      ? '[失败] Codex Bridge' : unseenFinish === 'completed' ? '[已完成] Codex Bridge'
        : activeJobCount > 0 ? `[运行中 (${activeJobCount})] Codex Bridge` : 'Codex Bridge'
  }, [approvalCount, activeJobCount, unseenFinish])
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat || event.altKey || !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== 'k' || useBridge.getState().authRequired) return
      event.preventDefault()
      if (paletteOpen) closePalette()
      else openPalette()
    }
    document.addEventListener('keydown', shortcut)
    return () => document.removeEventListener('keydown', shortcut)
  }, [paletteOpen])
  useEffect(() => {
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Element)) return
      const state = useBridge.getState()
      if (state.quotaOpen && !event.target.closest('[data-quota]')) useBridge.setState({ quotaOpen: false })
      if (state.directoryOpen && !event.target.closest('[data-directory]')) useBridge.setState({ directoryOpen: false })
      if (state.openOptionMenu && !event.target.closest('[data-option-menu]')) useBridge.setState({ openOptionMenu: null })
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return
      if (paletteOpen) return
      const { quotaOpen, directoryOpen, openOptionMenu } = useBridge.getState()
      if (openOptionMenu) {
        const trigger = document.querySelector<HTMLButtonElement>('[data-option-menu-trigger][aria-expanded="true"]')
        useBridge.setState({ openOptionMenu: null })
        trigger?.focus()
      } else if (directoryOpen) useBridge.setState({ directoryOpen: false })
      else if (quotaOpen) useBridge.setState({ quotaOpen: false })
      else useBridge.setState({ drawerOpen: false })
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [paletteOpen])

  return <>
    {locked && <TokenPrompt />}
    <div className="workbench" inert={locked}>
      <Sidebar onOpenPalette={openPalette} />
      <main>
        <TopBar />
        <Banners />
        <div className={tab === 'threads' || tab === 'jobs' ? 'contents' : 'hidden'}>
          <MessageView key={String(locked)} />
          <Composer />
        </div>
        {tab === 'worktrees' && <WorktreesView />}
        {tab === 'automations' && <AutomationsView />}
        <StudioView />
      </main>
    </div>
    {paletteOpen && !locked && <CommandPalette onClose={closePalette} />}
  </>
}
