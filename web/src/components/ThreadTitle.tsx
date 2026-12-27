import { useState, type ReactNode } from 'react'
import { Check, Pencil, X } from 'lucide-react'
import { useBridge } from '../store'

interface Props {
  id: string
  title: string
  children?: ReactNode
  open?: () => void
  selected?: boolean
}

export function ThreadTitle({ id, title, children, open, selected }: Props) {
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const rename = useBridge(s => s.rename)
  const edit = () => setDraft(title)

  if (draft !== null) return (
    <form className="rename flex items-center gap-1" onSubmit={async e => {
      e.preventDefault()
      if (!draft.trim() || saving) return
      setSaving(true)
      if (await rename(id, draft.trim())) setDraft(null)
      setSaving(false)
    }} onKeyDown={e => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setDraft(null)
      }
    }} onBlur={e => {
      if (!saving && !e.currentTarget.contains(e.relatedTarget)) setDraft(null)
    }}>
      <input autoFocus aria-label="会话名称" value={draft} onFocus={e => e.target.select()}
        onChange={e => setDraft(e.target.value)} readOnly={saving} />
      <button className="icon-button" title="保存名称" disabled={!draft.trim() || saving}><Check size={15} /></button>
      <button className="icon-button" title="取消重命名" type="button" onClick={() => setDraft(null)}><X size={15} /></button>
    </form>
  )
  return <div className={open ? 'thread-row' : 'top-title'} data-selected={selected}>
    <button className="title-button" onClick={open || edit} title={title} aria-current={selected || undefined}>
      <span className={open ? 'line-clamp-2' : 'truncate'}>{title}</span>{children}
    </button>
    <button className="icon-button pencil" onClick={edit} title="重命名会话"><Pencil size={13} /></button>
  </div>
}
