import { useEffect, useRef, useState } from 'react'
import { FileCode, FilePlus2, Folder, LoaderCircle, RefreshCw, Save, Server } from 'lucide-react'
import { getStudio, getStudioFile, getStudioMcp, saveStudioFile } from '../api'
import { useBridge, worktreeRepo } from '../store'
import type { McpServer, McpStatus, StudioFile } from '../types'

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
type DocumentState = { file: StudioFile; cwd: string; original: string; content: string }

function ServerList({ title, servers }: { title: string; servers: McpServer[] }) {
  return <section className="server-list">
    <h4>{title}</h4>
    {!servers.length && <p className="muted">暂无服务</p>}
    {servers.map(server => {
      const env = Object.entries(server.env || {})
      const count = Object.keys(server.tools || {}).length
      const state = server.disabled ? '已停用' : server.status || server.authStatus || (count ? count + ' 个工具' : '已配置')
      return <details key={server.name}>
        <summary><span>{server.name}</span><span className="wt-badge">{String(state)}</span></summary>
        {server.command && <code>{String(server.command)}</code>}
        {typeof server.url === 'string' && <code>{server.url}</code>}
        {env.map(([key, value]) => <code key={key}>{key}={String(value)}</code>)}
        {!server.command && server.url === undefined && !env.length && <span className="muted">{count} 个工具</span>}
      </details>
    })}
  </section>
}

export function StudioView() {
  const visible = useBridge(s => s.navTab === 'studio' && !s.authRequired)
  const cwd = useBridge(worktreeRepo)
  const refreshing = useBridge(s => s.refreshing)
  const [files, setFiles] = useState<StudioFile[]>([])
  const [mcp, setMcp] = useState<McpStatus | null>(null)
  const [doc, setDoc] = useState<DocumentState | null>(null)
  const [loading, setLoading] = useState(false)
  const [opening, setOpening] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const request = useRef(0)
  const saveButton = useRef<HTMLButtonElement>(null)
  const dirty = !!doc && doc.content !== doc.original

  useEffect(() => {
    if (!visible || refreshing) return
    let current = true
    setLoading(true)
    setError('')
    setFiles([])
    setDoc(previous => previous?.cwd !== cwd && previous?.original === previous?.content ? null : previous)
    getStudio(cwd).then(result => {
      if (!current) return
      setFiles(result.files)
      setMcp(result.mcp)
    }).catch(error => { if (current) setError(errorText(error)) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false; request.current++; setOpening(false) }
  }, [cwd, visible, refreshing])

  useEffect(() => {
    if (!visible) return
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && !event.isComposing) {
        event.preventDefault()
        saveButton.current?.click()
      }
    }
    document.addEventListener('keydown', shortcut)
    return () => document.removeEventListener('keydown', shortcut)
  }, [visible])

  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  async function open(file: StudioFile) {
    if (saving || (dirty && !window.confirm('放弃当前未保存的更改并打开文件？'))) return
    const current = ++request.current
    setError('')
    setOpening(true)
    try {
      const content = file.exists ? (await getStudioFile(file.path, cwd)).content : ''
      if (request.current === current) setDoc({ file, cwd, original: content, content })
    } catch (error) {
      if (request.current === current) setError(errorText(error))
    } finally {
      if (request.current === current) setOpening(false)
    }
  }

  async function save() {
    if (!doc || saving || opening || (!dirty && doc.file.exists)) return
    setSaving(true)
    setError('')
    try {
      await saveStudioFile(doc.file.path, doc.content, doc.cwd)
      const file = { ...doc.file, exists: true }
      setDoc({ ...doc, file, original: doc.content })
      setFiles(rows => rows.map(row => row.path === file.path ? file : row))
      useBridge.setState({ noticeBanner: '已保存 ' + file.label })
    } catch (error) { setError(errorText(error)) }
    finally { setSaving(false) }
  }

  // Retain the draft and its original project while visiting other tabs.
  if (!visible) return null
  return <div className="studio">
    <div className="studio-nav">
      <div className="flex items-center gap-2"><Folder size={15} />
        <span className="truncate font-medium" title={cwd}>{cwd || '全局配置'}</span>
      </div>
      {loading && <LoaderCircle className="spin mx-auto my-4" size={16} />}
      {!loading && !files.length && <p className="empty">暂无可编辑文件</p>}
      {files.map(file => {
        const Icon = file.exists ? FileCode : FilePlus2
        return <button key={file.path} className="job-row" title={file.path} disabled={saving}
          aria-current={file.path === doc?.file.path} onClick={() => open(file)}>
          <span className="flex items-center gap-2"><Icon size={15} /><span className="truncate">{file.label}</span>
            {!file.exists && <span className="online shrink-0">新建</span>}
          </span>
          <span className="row-meta">{file.path}</span>
        </button>
      })}
      <div className="studio-servers">
        <h3 className="flex items-center gap-2 font-semibold"><Server size={15} />MCP 服务状态
          <button className="icon-button ml-auto" title="刷新服务状态" disabled={loading}
            onClick={() => getStudioMcp().then(setMcp).catch(error => setError(errorText(error)))}>
            <RefreshCw size={14} />
          </button>
        </h3>
        {mcp && <>
          <ServerList title="Antigravity" servers={mcp.antigravityServers} />
          <ServerList title="Codex" servers={mcp.codexServers} />
        </>}
      </div>
    </div>
    <div className="studio-editor">
      {error && <div className="banner error" role="alert">{error}</div>}
      {opening ? <LoaderCircle size={20} className="spin m-auto" /> : !doc ?
        <div className="m-auto empty"><FileCode className="mx-auto mb-3" size={30} />选择配置、规则或技能文件开始编辑</div> : <>
          <div className="wt-actions">
            <h2 className="font-semibold">{doc.file.label}</h2>
            {dirty && <span className="wt-badge warning">● 未保存</span>}
            <button className="secondary ml-auto" ref={saveButton} onClick={save}
              disabled={saving || (!dirty && doc.file.exists)} title="保存 (Ctrl / ⌘ + S)">
              <Save size={14} />{saving ? '正在保存…' : '保存'}
            </button>
          </div>
          <code className="wt-path">{doc.file.path}</code>
          <textarea key={doc.file.path} aria-label={doc.file.label} spellCheck={false} autoCapitalize="off"
            autoCorrect="off" readOnly={saving} value={doc.content} wrap="off"
            placeholder="在此编写项目规则…" onChange={e => setDoc({ ...doc, content: e.target.value })} />
          <div className="flex items-center justify-between muted text-xs">
            <span>UTF-8 · 上限 512 KiB</span><span>Ctrl / ⌘ + S</span>
          </div>
        </>}
    </div>
  </div>
}
