import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowUp, Check, CornerDownRight, Folder, ImagePlus, LoaderCircle, Shield, Square, X, Zap,
} from 'lucide-react'
import { currentModel, isActive, resolveModelSettings, useBridge } from '../store'
import { getStudio, searchFiles, uploadAttachment, withAuthQuery } from '../api'
import type { ApprovalPolicy, Attachment, Backend, FileSearchEntry, Job, SandboxMode, ServiceTier, StudioFile } from '../types'
import { folderLabel } from '../utils/format'
import { OptionMenu, useFloatingPopover } from './OptionMenu'
import { canExportCurrentConversation, exportCurrentConversation } from './TopBar'

function JobControls({ job }: { job: Job }) {
  const [instruction, setInstruction] = useState('')
  const [busy, setBusy] = useState(false)
  const controlJob = useBridge(s => s.controlJob)
  async function submit(cancel = false) {
    if (busy || (!cancel && !instruction.trim())) return
    setBusy(true)
    const ok = await controlJob(job, cancel ? undefined : instruction.trim())
    if (ok && !cancel) setInstruction('')
    setBusy(false)
  }

  return <form className="job-controls" onSubmit={e => { e.preventDefault(); void submit() }}>
    <input placeholder="中途补充当前轮次指令（不改变本轮模型参数）…" aria-label="中途补充指令" value={instruction}
      readOnly={busy} onChange={e => setInstruction(e.target.value)} />
    <button className="secondary" disabled={busy || !instruction.trim()}>发送纠偏</button>
    <button className="secondary cancel" disabled={busy} type="button" onClick={() => submit(true)}>
      <Square size={11} />取消任务
    </button>
  </form>
}

function Directory() {
  const cwd = useBridge(s => s.cwd)
  const open = useBridge(s => s.directoryOpen)
  const projects = useBridge(s => s.knownProjects)
  const [draft, setDraft] = useState(cwd)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLFormElement>(null)
  const floating = useFloatingPopover(open, trigger, panel, 'up', 420, projects.length)
  return <div data-directory>
    <button ref={trigger} className="control" title={cwd || '工作目录'} aria-expanded={open} onClick={() => {
      setDraft(cwd)
      useBridge.setState({ directoryOpen: !open, openOptionMenu: null })
    }}>
      <Folder size={14} /><span className="truncate">{folderLabel(cwd) || '工作目录'}</span>
    </button>
    {open && createPortal(<form ref={panel} className="popover directory" style={floating}
      data-directory role="dialog" aria-label="工作目录"
      onKeyDown={e => {
        if (e.key === 'Escape') {
          e.preventDefault(); e.stopPropagation()
          useBridge.setState({ directoryOpen: false })
          trigger.current?.focus()
        }
      }} onSubmit={e => {
      e.preventDefault()
      if (draft.trim()) useBridge.setState({ cwd: draft.trim(), directoryOpen: false })
    }}>
      <label htmlFor="directory">工作目录</label>
      <div className="directory-entry">
        <input autoFocus id="directory" value={draft} onChange={e => setDraft(e.target.value)}
          placeholder="输入目录的绝对路径" onFocus={e => e.target.select()} />
        <button className="secondary directory-confirm" disabled={!draft.trim()} title="确认目录" aria-label="确认目录"><Check size={16} /></button>
      </div>
      {projects.length > 0 && <div className="directory-projects" aria-label="快速选择项目">
        <span>最近的项目</span>
        <div>{projects.map(path => <button type="button" className="directory-chip" key={path}
          title={path} aria-pressed={cwd === path} onClick={() => useBridge.setState({ cwd: path, directoryOpen: false })}>
          <Folder size={12} /><span className="truncate">{folderLabel(path)}</span>
        </button>)}</div>
      </div>}
    </form>, document.body)}
  </div>
}

const modes = {
  'read-only': '只读', 'workspace-write': '可写', 'danger-full-access': '全权限',
}

function Options() {
  const state = useBridge()
  const { models, selectedModel: selected, selectedEffort: effort, selectedServiceTier: tier,
    sandboxMode: mode, backend, approvalPolicy: policy, chooseModel, chooseEffort, chooseServiceTier } = state
  const model = currentModel(state)
  const { current, next } = resolveModelSettings(state)
  const currentFast = current.fast == null ? '未知' : current.fast ? '开启' : '关闭'
  const nextFast = next.fast == null ? '默认' : next.fast ? '开启' : '关闭'

  return <div className="options">
    <Directory />
    <OptionMenu label="模型" value={selected} title={model?.description || next.model || '模型'}
      display={<span className="truncate">{next.labels.model}</span>}
      onChange={chooseModel} options={[
        { value: '', label: `跟随默认（当前: ${current.labels.model}）` },
        ...models.map(m => ({ value: m.id, label: m.displayName || m.id, description: m.description })),
      ]} />
    <OptionMenu label="努力程度" value={effort} display={`努力: ${next.labels.effort}`}
      title={next.effort || '努力程度'}
      onChange={chooseEffort} options={[
        { value: '', label: `跟随默认（当前: ${current.labels.effort}）` },
        ...(model?.supportedReasoningEfforts.map(e => ({ value: e.effort, label: e.effort, description: e.description })) ?? []),
      ]} />
    <OptionMenu label="Fast" value={tier} title={model?.supportsFast === false ? '此模型不支持 Fast' : 'Fast'}
      display={<><Zap size={12} />Fast: {nextFast}</>}
      onChange={value => chooseServiceTier(value as ServiceTier | '')}
      options={[{ value: '', label: `跟随默认（当前: ${currentFast}）` },
        { value: 'priority', label: '开启', disabled: model?.supportsFast === false },
        { value: 'default', label: '关闭' }]} />
    <OptionMenu label="权限模式" value={mode} defaultValue="danger-full-access"
      display={<><Shield size={12} />{modes[mode]}</>}
      onChange={value => useBridge.setState({ sandboxMode: value as SandboxMode })}
      options={[
        { value: 'danger-full-access', label: '全权限', description: '完全读写与命令执行' },
        { value: 'workspace-write', label: '可写', description: '仅当前工作区可写' },
        { value: 'read-only', label: '只读', description: '仅读取不修改文件' },
      ]} />
    <OptionMenu label="审批" value={policy} defaultValue="never" display={policy === 'never' ? '自动放行' : '执行前审批'}
      title="执行前审批仅支持 app-server，Codex 请求额外权限时会暂停任务"
      onChange={value => useBridge.setState({ approvalPolicy: value as ApprovalPolicy })}
      options={[{ value: 'never', label: '自动放行' },
        { value: 'on-request', label: '执行前审批', disabled: backend === 'exec-json' }]} />
    <OptionMenu label="后端" value={backend} defaultValue="auto" display={backend}
      onChange={value => useBridge.setState({ backend: value as Backend })}
      options={['auto', 'app-server', 'exec-json'].map(value => ({
        value, label: value, disabled: policy === 'on-request' && value === 'exec-json',
      }))} />
  </div>
}

type SuggestionToken = { kind: 'file' | 'slash'; query: string; start: number; end: number }
type Suggestion = { id: string; label: string; detail: string; kind: 'file' | 'quick' | 'skill'; value: string }
const skillCache = new Map<string, Promise<StudioFile[]>>()
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const maxImageBytes = 10 * 1024 * 1024
const maxImages = 4

function tokenAtCaret(value: string, caret: number): SuggestionToken | null {
  const before = value.slice(0, caret)
  const slash = /(^|\n)\/([^\s]*)$/.exec(before)
  if (slash) return { kind: 'slash', query: slash[2], start: caret - slash[2].length - 1, end: caret }
  const file = /(^|\s)@([^\s]*)$/.exec(before)
  if (file) return { kind: 'file', query: file[2], start: caret - file[2].length - 1, end: caret }
  return null
}

function tokenKey(token: SuggestionToken) {
  return `${token.kind}:${token.start}:${token.end}:${token.query}`
}

export function Composer() {
  const state = useBridge()
  const thread = useBridge(s => s.activeThreadId)
  const job = useBridge(s => s.activeJob || (thread ? s.jobs.find(j => j.threadId === thread && isActive(j)) : null))
  const newChat = useBridge(s => s.newChat)
  const send = useBridge(s => s.send)
  const [prompt, setPrompt] = useState('')
  const [sending, setSending] = useState(false)
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [uploading, setUploading] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [token, setToken] = useState<SuggestionToken | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [fileState, setFileState] = useState<{ key: string; files: FileSearchEntry[]; loading: boolean; error: boolean }>({
    key: '', files: [], loading: false, error: false,
  })
  const [skillState, setSkillState] = useState<{ cwd: string; files: StudioFile[]; loading: boolean; error: boolean }>({
    cwd: '', files: [], loading: false, error: false,
  })
  const textarea = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const attachmentsRef = useRef<Attachment[]>([])
  const pendingUploads = useRef(0)
  const composer = useRef<HTMLDivElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const composing = useRef(false)
  const dismissed = useRef<string | null>(null)
  const cwd = state.cwd || state.health?.defaultCwd || ''
  const running = job && isActive(job)
  const { changes, hasPendingChange } = resolveModelSettings(state)
  const changeText = changes.map(change => `${change.label} ${change.from} → ${change.to}`).join(' · ')

  useLayoutEffect(() => {
    const field = textarea.current
    if (!field) return
    field.style.height = 'auto'
    field.style.height = field.scrollHeight + 'px'
  }, [prompt])

  useEffect(() => {
    if (token?.kind !== 'file') return
    const key = `${cwd}:${tokenKey(token)}`
    if (!cwd) {
      setFileState({ key, files: [], loading: false, error: true })
      return
    }
    let live = true
    setFileState({ key, files: [], loading: true, error: false })
    const timer = window.setTimeout(() => {
      void searchFiles(cwd, token.query, 20).then(result => {
        if (live) setFileState({ key, files: result.files, loading: false, error: false })
      }).catch(() => {
        if (live) setFileState({ key, files: [], loading: false, error: true })
      })
    }, 120)
    return () => { live = false; window.clearTimeout(timer) }
  }, [cwd, token])

  useEffect(() => {
    if (token?.kind !== 'slash') return
    let live = true
    setSkillState({ cwd, files: [], loading: true, error: false })
    let request = skillCache.get(cwd)
    if (!request) {
      request = getStudio(cwd).then(result => result.files.filter(file => file.category === 'skill' &&
        /[\\/]SKILL\.md$/.test(file.path))).catch(error => {
        skillCache.delete(cwd)
        throw error
      })
      skillCache.set(cwd, request)
    }
    void request.then(files => {
      if (live) setSkillState({ cwd, files, loading: false, error: false })
    }).catch(() => {
      if (live) setSkillState({ cwd, files: [], loading: false, error: true })
    })
    return () => { live = false }
  }, [cwd, token?.kind])

  useEffect(() => {
    if (!token) return
    function outside(event: PointerEvent) {
      if (event.target instanceof Element && (event.target.closest('[data-composer-suggestions]') ||
        event.target === textarea.current)) return
      dismissed.current = tokenKey(token!)
      setToken(null)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [token])

  function updateToken(field: HTMLTextAreaElement) {
    if (composing.current || field.selectionStart !== field.selectionEnd) return
    const next = tokenAtCaret(field.value, field.selectionStart)
    if (!next) dismissed.current = null
    const visible = next && tokenKey(next) !== dismissed.current ? next : null
    if (token?.kind !== visible?.kind || token?.start !== visible?.start ||
      token?.end !== visible?.end || token?.query !== visible?.query) {
      setActiveIndex(0)
      setToken(visible)
    }
  }

  const currentKey = token ? `${cwd}:${tokenKey(token)}` : ''
  const fileMatches = fileState.key === currentKey ? fileState.files : []
  const skillMatches = skillState.cwd === cwd ? skillState.files : []
  const needle = token?.query.toLocaleLowerCase() || ''
  const suggestions: Suggestion[] = token?.kind === 'file'
    ? fileMatches.map(file => ({ id: file.path, label: file.name, detail: file.relativePath,
      kind: 'file', value: file.relativePath }))
    : token?.kind === 'slash' ? [
      { id: 'new', label: '新建对话', detail: '/new', kind: 'quick' as const, value: 'new' },
      { id: 'worktrees', label: '打开 Worktrees', detail: '/worktrees', kind: 'quick' as const, value: 'worktrees' },
      { id: 'automations', label: '打开自动化', detail: '/automations', kind: 'quick' as const, value: 'automations' },
      { id: 'studio', label: '打开 Studio', detail: '/studio', kind: 'quick' as const, value: 'studio' },
      ...(canExportCurrentConversation(state) ? [{ id: 'export', label: '导出 Markdown', detail: '/export',
        kind: 'quick' as const, value: 'export' }] : []),
      ...skillMatches.map(file => ({ id: file.path, label: file.label, detail: file.path,
        kind: 'skill' as const, value: file.path })),
    ].filter(item => !needle || [item.id, item.label, item.detail].some(part => part.toLocaleLowerCase().includes(needle)))
      .slice(0, 50) : []
  const selected = Math.min(activeIndex, Math.max(0, suggestions.length - 1))
  const floating = useFloatingPopover(!!token, composer, popup, 'up', 440, suggestions.length)

  useEffect(() => {
    if (token && suggestions.length) {
      popup.current?.querySelector(`#composer-suggestion-${selected}`)?.scrollIntoView({ block: 'nearest' })
    }
  }, [token, selected, suggestions.length])

  function replaceToken(replacement: string) {
    const field = textarea.current
    if (!field || !token || field.value.slice(token.start, token.end) !==
      (token.kind === 'file' ? '@' : '/') + token.query) return
    const next = field.value.slice(0, token.start) + replacement + field.value.slice(token.end)
    const caret = token.start + replacement.length
    setPrompt(next)
    setToken(null)
    dismissed.current = null
    requestAnimationFrame(() => {
      if (!field.isConnected) return
      field.focus()
      field.setSelectionRange(caret, caret)
    })
  }

  function choose(item: Suggestion) {
    if (!token) return
    if (item.kind === 'file') replaceToken(item.value + ' ')
    else if (item.kind === 'skill') replaceToken(`请先阅读并遵循技能文件 ${item.value} 的指令：`)
    else {
      replaceToken('')
      if (item.value === 'new') newChat()
      else if (item.value === 'export') exportCurrentConversation()
      else useBridge.setState({ navTab: item.value as 'worktrees' | 'automations' | 'studio', drawerOpen: false })
    }
  }

  async function addImages(files: File[]) {
    if (!files.length) return
    if (files.some(file => !imageTypes.has(file.type))) {
      useBridge.setState({ errorBanner: '仅支持 PNG、JPEG、WebP 和 GIF 图片' })
      return
    }
    if (files.some(file => file.size > maxImageBytes)) {
      useBridge.setState({ errorBanner: '每张图片不能超过 10 MiB' })
      return
    }
    if (attachmentsRef.current.length + pendingUploads.current + files.length > maxImages) {
      useBridge.setState({ errorBanner: '每条消息最多添加 4 张图片' })
      return
    }
    pendingUploads.current += files.length
    setUploading(pendingUploads.current)
    useBridge.setState({ errorBanner: '' })
    for (const file of files) {
      try {
        const attachment = await uploadAttachment(file)
        attachmentsRef.current = [...attachmentsRef.current, attachment]
        setAttachments(attachmentsRef.current)
      } catch (error) {
        useBridge.setState({ errorBanner: error instanceof Error ? error.message : '图片上传失败' })
      } finally {
        pendingUploads.current--
        setUploading(pendingUploads.current)
      }
    }
  }

  function removeImage(id: string) {
    attachmentsRef.current = attachmentsRef.current.filter(attachment => attachment.id !== id)
    setAttachments(attachmentsRef.current)
  }

  async function submit() {
    if ((!prompt.trim() && !attachments.length) || running || sending || uploading) return
    const imagePaths = attachments.map(attachment => attachment.path)
    setSending(true)
    if (await send(prompt, imagePaths)) {
      setPrompt(current => current === prompt ? '' : current)
      attachmentsRef.current = attachmentsRef.current.filter(attachment => !imagePaths.includes(attachment.path))
      setAttachments(attachmentsRef.current)
    }
    setSending(false)
  }

  return <div className="composer-area">
    <div className="max-w-3xl mx-auto">
      {running && <JobControls job={job} key={job.jobId} />}
      <div className={'composer' + (dragging ? ' composer-dragging' : '')} ref={composer}
        onPaste={event => {
          const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'))
          if (files.length) { event.preventDefault(); void addImages(files) }
        }}
        onDragOver={event => {
          if (!Array.from(event.dataTransfer.types).includes('Files')) return
          event.preventDefault()
          event.dataTransfer.dropEffect = 'copy'
          setDragging(true)
        }}
        onDragLeave={event => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false)
        }}
        onDrop={event => {
          setDragging(false)
          const files = Array.from(event.dataTransfer.files)
          if (files.length) { event.preventDefault(); void addImages(files) }
        }}>
        {(thread || hasPendingChange) && <div className="composer-top-row">
          {thread && <div className="resume" title={thread}>
            <CornerDownRight size={13} />继续当前会话
            <button onClick={() => newChat()}><X size={12} />新开对话</button>
          </div>}
          {hasPendingChange && <div className="param-pending-chip" title={changeText} role="status">
            <span>{running ? '下条消息将切换：' : '已切换参数：'}{changeText}</span>
            <button type="button" onClick={state.resetModelOverrides}>重置</button>
          </div>}
        </div>}
        {(attachments.length > 0 || uploading > 0) && <div className="composer-attachments" aria-label="已添加图片">
          {attachments.map(attachment => <div className="composer-attachment" key={attachment.id}>
            <img src={withAuthQuery(attachment.previewUrl)} alt={attachment.name} />
            <button type="button" aria-label={`移除 ${attachment.name}`} title={`移除 ${attachment.name}`}
              onClick={() => removeImage(attachment.id)}><X size={12} /></button>
          </div>)}
          {uploading > 0 && <div className="composer-uploading" role="status"><LoaderCircle size={16} className="spin" />上传中…</div>}
        </div>}
        <textarea id="prompt" ref={textarea} rows={2} value={prompt} aria-label="发送消息"
          aria-controls={token ? 'composer-suggestions' : undefined}
          aria-activedescendant={token && suggestions.length ? `composer-suggestion-${selected}` : undefined}
          placeholder={running ? '可先起草下一条消息…' : '给 Codex 发送消息…'}
          onChange={e => { setPrompt(e.target.value); updateToken(e.currentTarget) }}
          onSelect={e => updateToken(e.currentTarget)}
          onClick={e => updateToken(e.currentTarget)}
          onCompositionStart={() => { composing.current = true; setToken(null) }}
          onCompositionEnd={e => {
            composing.current = false
            updateToken(e.currentTarget)
          }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || composing.current) return
            if (token && !e.ctrlKey && !e.metaKey && !e.altKey) {
              if (e.key === 'Escape') {
                e.preventDefault(); e.stopPropagation()
                dismissed.current = tokenKey(token)
                setToken(null)
                return
              }
              if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && suggestions.length) {
                e.preventDefault()
                setActiveIndex(index => (index + (e.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length)
                return
              }
              if ((e.key === 'Enter' || e.key === 'Tab') && suggestions[selected]) {
                e.preventDefault()
                choose(suggestions[selected])
                return
              }
            }
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              void submit()
            }
          }} />
        <div className="flex items-end gap-2">
          <Options />
          <input ref={fileInput} className="composer-file-input" type="file"
            accept="image/png,image/jpeg,image/webp,image/gif" multiple aria-label="选择图片"
            onChange={event => { void addImages(Array.from(event.currentTarget.files || [])); event.currentTarget.value = '' }} />
          <button className="composer-image-button" type="button" title="添加图片" aria-label="添加图片"
            onClick={() => fileInput.current?.click()}><ImagePlus size={18} /></button>
          <button className="send" title="发送 (Ctrl / ⌘ + Enter)" disabled={sending || !!running || !!uploading || (!prompt.trim() && !attachments.length)}
            onClick={submit}>
            {sending ? <LoaderCircle size={17} className="spin" /> : <ArrowUp size={19} strokeWidth={2.4} />}
          </button>
        </div>
      </div>
      {token && createPortal(<div ref={popup} id="composer-suggestions" data-composer-suggestions
        className="composer-suggestions" style={floating} role="listbox"
        aria-label={token.kind === 'file' ? '项目文件' : '快捷命令和技能'}>
        <div className="composer-suggestions-heading">{token.kind === 'file' ? '项目文件' : '快捷命令与技能'}</div>
        {suggestions.map((item, index) => <button key={item.id} id={`composer-suggestion-${index}`}
          type="button" role="option" aria-selected={index === selected} tabIndex={-1}
          className="composer-suggestion" onMouseDown={e => e.preventDefault()}
          onMouseEnter={() => setActiveIndex(index)} onClick={() => choose(item)}>
          <span className="composer-suggestion-name">{item.label}</span>
          <span className="composer-suggestion-path" title={item.detail}>{item.detail}</span>
        </button>)}
        {!suggestions.length && <div className="composer-suggestions-empty">{
          token.kind === 'file' ? fileState.key !== currentKey || fileState.loading ? '正在搜索文件…' :
            fileState.error ? '无法搜索当前目录' : '没有匹配文件' :
            skillState.loading && skillState.cwd === cwd ? '正在读取技能…' :
              skillState.error && skillState.cwd === cwd ? '技能列表暂不可用' : '没有匹配项'
        }</div>}
        <div className="composer-suggestions-help">↑↓ 选择 · Enter / Tab 插入 · Esc 关闭</div>
      </div>, document.body)}
    </div>
  </div>
}
