import { useEffect, useState } from 'react'
import { LockKeyhole, X } from 'lucide-react'
import { unlock } from './api'
import { useBridge } from './store'
import { Sidebar } from './components/Sidebar'
import { TopBar } from './components/TopBar'
import { MessageView } from './components/MessageView'
import { Composer } from './components/Composer'
import { WorktreesView } from './components/WorktreesView'
import { AutomationsView } from './components/AutomationsView'
import { StudioView } from './components/StudioView'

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
  useEffect(() => { if (!locked) return startPolling() }, [startPolling, locked])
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
  }, [])

  return <>
    {locked && <TokenPrompt />}
    <div className="workbench" inert={locked}>
      <Sidebar />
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
  </>
}
