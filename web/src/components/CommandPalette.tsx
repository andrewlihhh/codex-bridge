import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Clock3, Download, Folder, GitBranch, MessagesSquare, Moon, Plus, Search, SlidersHorizontal, Sun, X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { useBridge } from '../store'
import { folderLabel, formatRelativeTime, formatSessionTitle } from '../utils/format'
import { canExportCurrentConversation, exportCurrentConversation } from './TopBar'

type Entry = { id: string; label: string; detail?: string; icon: LucideIcon; run: () => void }

export function CommandPalette({ onClose }: { onClose: (restoreFocus?: boolean) => void }) {
  const state = useBridge()
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const dialog = useRef<HTMLDivElement>(null)

  useEffect(() => { input.current?.focus() }, [])

  const needle = query.trim().toLocaleLowerCase()
  const matches = (...parts: string[]) => !needle || parts.some(part => part.toLocaleLowerCase().includes(needle))
  const sessions: Entry[] = state.sessions.filter(session => matches(
    formatSessionTitle(session), folderLabel(session.cwd), session.cwd,
  )).map(session => ({
    id: `session-${session.threadId}`, label: formatSessionTitle(session),
    detail: [folderLabel(session.cwd), formatRelativeTime(session.updatedAt || session.createdAt)].filter(Boolean).join(' · '),
    icon: MessagesSquare, run: () => state.openSession(session),
  }))
  const projects: Entry[] = state.knownProjects.filter(path => matches(folderLabel(path), path)).map(path => ({
    id: `project-${path}`, label: folderLabel(path), detail: path,
    icon: Folder, run: () => state.newChat(path),
  }))
  const actions: Entry[] = [
    { id: 'new', label: '新建对话', icon: Plus, run: () => state.newChat() },
    { id: 'theme', label: state.theme === 'dark' ? '切换浅色模式' : '切换深色模式',
      icon: state.theme === 'dark' ? Sun : Moon, run: state.toggleTheme },
    { id: 'worktrees', label: '打开 Worktrees', icon: GitBranch,
      run: () => useBridge.setState({ navTab: 'worktrees', drawerOpen: false }) },
    { id: 'automations', label: '打开自动化', icon: Clock3,
      run: () => useBridge.setState({ navTab: 'automations', drawerOpen: false }) },
    { id: 'studio', label: '打开 Studio', icon: SlidersHorizontal,
      run: () => useBridge.setState({ navTab: 'studio', drawerOpen: false }) },
    ...(canExportCurrentConversation(state) ? [{ id: 'export', label: '导出当前会话', icon: Download,
      run: exportCurrentConversation }] : []),
  ].filter(action => matches(action.label))
  let offset = 0
  const groups = [
    { title: '会话', items: sessions },
    { title: '项目目录', items: projects },
    { title: '快捷操作', items: actions },
  ].map(group => {
    const start = offset
    offset += group.items.length
    return { ...group, start }
  })
  const entries = groups.flatMap(group => group.items)
  const selected = Math.min(active, Math.max(entries.length - 1, 0))

  useEffect(() => {
    dialog.current?.querySelector(`#command-palette-item-${selected}`)?.scrollIntoView({ block: 'nearest' })
  }, [selected, query])

  const run = (entry: Entry) => {
    onClose(false)
    entry.run()
  }
  return createPortal(<div className="command-palette-backdrop" role="presentation"
    onPointerDown={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="command-palette" role="dialog" aria-modal="true" aria-label="快速切换" ref={dialog}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          if (entries.length) setActive(index => (index + (event.key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length)
          return
        }
        if (event.key === 'Enter' && entries[selected] && (event.target === input.current ||
          (event.target instanceof HTMLElement && event.target.closest('.command-palette-item')))) {
          event.preventDefault()
          run(entries[selected])
          return
        }
        if (event.key === 'Tab') {
          const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>('input, button:not([disabled])')]
          const first = focusable[0]
          const last = focusable.at(-1)
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
        }
      }}>
      <div className="command-palette-search">
        <Search size={18} />
        <input ref={input} autoFocus type="search" value={query} placeholder="搜索会话、项目或操作…"
          aria-label="快速切换搜索" aria-controls="command-palette-results"
          aria-activedescendant={entries.length ? `command-palette-item-${selected}` : undefined}
          onChange={event => { setQuery(event.target.value); setActive(0) }} />
        <button type="button" className="icon-button" title="关闭快速切换" aria-label="关闭快速切换"
          onClick={() => onClose()}><X size={16} /></button>
      </div>
      <div className="command-palette-results" id="command-palette-results" role="listbox">
        {groups.map(group => group.items.length > 0 && <section key={group.title} role="group" aria-label={group.title}>
          <h2>{group.title}</h2>
          {group.items.map((entry, index) => {
            const position = group.start + index
            const Icon = entry.icon
            return <button type="button" role="option" id={`command-palette-item-${position}`}
              aria-selected={selected === position} key={entry.id} className="command-palette-item"
              onMouseEnter={() => setActive(position)} onClick={() => run(entry)}>
              <Icon size={16} />
              <span className="command-palette-copy"><strong>{entry.label}</strong>
                {entry.detail && <small title={entry.detail}>{entry.detail}</small>}</span>
            </button>
          })}
        </section>)}
        {!entries.length && <p className="empty">没有匹配项</p>}
      </div>
      <div className="command-palette-help">↑↓ 选择 <span>↵ 打开</span><span>Esc 关闭</span></div>
    </div>
  </div>, document.body)
}
