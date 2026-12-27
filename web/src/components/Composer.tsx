import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowUp, Check, CornerDownRight, Folder, LoaderCircle, Shield, Square, X, Zap,
} from 'lucide-react'
import { currentModel, isActive, resolveModelSettings, useBridge } from '../store'
import type { ApprovalPolicy, Backend, Job, SandboxMode, ServiceTier } from '../types'
import { folderLabel } from '../utils/format'
import { OptionMenu, useFloatingPopover } from './OptionMenu'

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

export function Composer() {
  const state = useBridge()
  const thread = useBridge(s => s.activeThreadId)
  const job = useBridge(s => s.activeJob || (thread ? s.jobs.find(j => j.threadId === thread && isActive(j)) : null))
  const newChat = useBridge(s => s.newChat)
  const send = useBridge(s => s.send)
  const [prompt, setPrompt] = useState('')
  const [sending, setSending] = useState(false)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const running = job && isActive(job)
  const { changes, hasPendingChange } = resolveModelSettings(state)
  const changeText = changes.map(change => `${change.label} ${change.from} → ${change.to}`).join(' · ')

  useLayoutEffect(() => {
    const field = textarea.current
    if (!field) return
    field.style.height = 'auto'
    field.style.height = field.scrollHeight + 'px'
  }, [prompt])

  async function submit() {
    if (!prompt.trim() || running || sending) return
    setSending(true)
    if (await send(prompt)) setPrompt(current => current === prompt ? '' : current)
    setSending(false)
  }

  return <div className="composer-area">
    <div className="max-w-3xl mx-auto">
      {running && <JobControls job={job} key={job.jobId} />}
      <div className="composer">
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
        <textarea id="prompt" ref={textarea} rows={2} value={prompt} aria-label="发送消息"
          placeholder={running ? '可先起草下一条消息…' : '给 Codex 发送消息…'}
          onChange={e => setPrompt(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void submit()
            }
          }} />
        <div className="flex items-end gap-2">
          <Options />
          <button className="send" title="发送 (Ctrl / ⌘ + Enter)" disabled={sending || !!running || !prompt.trim()}
            onClick={submit}>
            {sending ? <LoaderCircle size={17} className="spin" /> : <ArrowUp size={19} strokeWidth={2.4} />}
          </button>
        </div>
      </div>
    </div>
  </div>
}
