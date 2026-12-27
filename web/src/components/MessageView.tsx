import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, Check, CheckCircle2, ChevronDown, Copy, Folder, LoaderCircle, ShieldAlert, SlidersHorizontal, X } from 'lucide-react'
import { isActive, useBridge } from '../store'
import { withAuthQuery } from '../api'
import type { ActivityStep, Approval, ApprovalDecision, Job, LiveActivityPhase, ParameterNotice, Turn, TurnItem } from '../types'
import { folderLabel } from '../utils/format'
import { BrandMark } from './BrandMark'
import { Markdown } from './Markdown'

function Welcome() {
  const projects = useBridge(s => s.knownProjects)
  const cwd = useBridge(s => s.cwd)
  const newChat = useBridge(s => s.newChat)
  return <div className="welcome">
    <div className="emblem"><BrandMark size={60} /></div>
    <h1>今天想让 Codex 帮你做什么？</h1>
    <p>选择一个项目，或直接输入你的想法。</p>
    <div className="projects flex flex-wrap justify-center gap-2">
      {projects.slice(0, 5).map(path => (
        <button key={path} title={path} aria-pressed={cwd === path} onClick={() => newChat(path)}>
          <Folder size={14} /><span className="truncate">{folderLabel(path)}</span>
        </button>
      ))}
    </div>
  </div>
}

function Failure({ error }: { error: Turn['error'] }) {
  return <div role="alert" className="banner error">
    <AlertCircle size={16} />{(typeof error === 'string' ? error : error?.message || error?.code) || '任务失败'}
  </div>
}

function Answer({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const reset = useRef<number | null>(null)
  useEffect(() => () => { if (reset.current !== null) window.clearTimeout(reset.current) }, [])
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      if (reset.current !== null) window.clearTimeout(reset.current)
      reset.current = window.setTimeout(() => { setCopied(false); reset.current = null }, 1800)
    } catch { useBridge.setState({ noticeBanner: '复制失败，请检查剪贴板权限' }) }
  }
  return <article className="answer">
    <div className="flex items-center gap-2 mb-3 font-semibold"><BrandMark size={23} />Codex
      <button type="button" className="answer-copy ml-auto" title={copied ? '已复制' : '复制完整回答'}
        aria-label={copied ? '已复制' : '复制回答'} onClick={() => void copy()}>
        {copied ? <Check size={13} /> : <Copy size={13} />}{copied ? '已复制' : '复制'}
      </button>
    </div>
    <Markdown text={text} />
  </article>
}

function ParameterNoticeCard({ notice }: { notice: ParameterNotice }) {
  const dismiss = useBridge(s => s.dismissParameterNotice)
  const applied = notice.status === 'applied'
  const title = applied ? '已成功更换模型参数并生效' : notice.status === 'pending_running'
    ? '已调整模型参数（下条消息生效）' : '已更换模型参数（待发送生效）'
  const note = applied ? notice.summary : notice.status === 'pending_running'
    ? '当前运行中的轮次仍按原参数继续；新参数将在下一条消息生效（如需立刻生效，可先取消当前任务后重发）。'
    : '发送下一条消息时将使用新参数。'
  return <section className="parameter-notice-card" role="status" aria-label={title}>
    <div className="parameter-notice-head">
      {applied ? <CheckCircle2 size={16} /> : <SlidersHorizontal size={16} />}
      <strong>{title}</strong>
      <button type="button" title="关闭参数提示" aria-label="关闭参数提示" onClick={() => dismiss(notice.id)}><X size={15} /></button>
    </div>
    <div className="parameter-notice-changes">
      {notice.changes.map((change, index) => <span key={`${change.label}-${index}`}>
        {change.label} {change.from} → {change.to}
      </span>)}
    </div>
    <p>{note}</p>
  </section>
}

function messageImages(item: TurnItem) {
  if (item.images?.length) return item.images
  return (item.content || []).filter(part => typeof part !== 'string' && part.type === 'localImage' && typeof part.path === 'string')
    .map(part => typeof part === 'string' ? '' : part.path || '')
}

function UserMessage({ text, images = [] }: { text?: string; images?: string[] }) {
  return <article className="user-message">
    {images.length > 0 && <div className="message-images">{images.map((imagePath, index) => {
      const src = withAuthQuery('/files?path=' + encodeURIComponent(imagePath))
      return <a href={src} target="_blank" rel="noopener noreferrer" key={`${imagePath}-${index}`}
        title="在新标签页查看图片" aria-label={`查看图片 ${index + 1}`}>
        <img src={src} alt={`图片 ${index + 1}`} loading="lazy" />
      </a>
    })}</div>}
    {text && <div>{text}</div>}
  </article>
}

const History = memo(function History({ turns }: { turns: Turn[] }) {
  return <>{turns.map((turn, index) => {
    const items = turn.items
    const final = items.filter(item => item.phase !== 'commentary' &&
      (item.type === 'exitedReviewMode' || (item.type === 'agentMessage' && item.phase === 'final_answer')))
    const fallback = final.length ? undefined :
      items.filter(item => item.type === 'agentMessage' && !item.phase).at(-1)
    return <Fragment key={turn.id || index}>
      {items.map((item, i) => {
        if (item.type === 'userMessage') {
          const images = messageImages(item)
          return item.text || images.length ? <UserMessage key={item.id || i} text={item.text} images={images} /> : null
        }
        if (!item.text || item.phase === 'commentary') return null
        if (item === fallback || final.includes(item)) return <Answer key={item.id || i} text={item.text} />
        return null
      })}
      {(turn.error || turn.status === 'failed') && <Failure error={turn.error} />}
    </Fragment>
  })}</>
})

export function JobStatus({ status }: { status: Job['status'] }) {
  return <span className={'job-status ' + status}><i className="dot" />{status}</span>
}

const choices: [ApprovalDecision, string][] = [
  ['accept', '批准一次'], ['acceptForSession', '本会话允许'], ['decline', '拒绝'], ['cancel', '中止任务'],
]

function ApprovalCard({ approval }: { approval: Approval }) {
  const [pending, setPending] = useState(false)
  const decide = useBridge(s => s.decide)
  const { params, method, approvalId } = approval
  const rawCommand = params.command || approval.command
  const command = Array.isArray(rawCommand) ? rawCommand.join(' ') : rawCommand
  const changes = params.fileChanges || params.file_changes || params.changes || {}
  const files = Array.isArray(changes) ? changes.map(change => change.path) : Object.keys(changes)
  const paths = [...new Set([...files, ...(approval.files || []), ...(params.paths || []),
    params.path, params.grantRoot, params.grant_root].filter(Boolean))]
  const isFile = method === 'applyPatchApproval' || method.includes('fileChange')
  return <section className="approval-card" aria-label="等待审批" aria-live="polite">
    <h3><ShieldAlert size={18} />{isFile ? '修改文件' : '执行命令'} · 等待审批</h3>
    {params.reason && <p>{params.reason}</p>}
    {params.cwd && <code className="wt-path">{params.cwd}</code>}
    <pre>{[command, ...paths].filter(Boolean).join('\n') || 'Codex 未提供具体命令或路径'}</pre>
    <div className="wt-actions">
      {choices.map(([decision, label]) => <button key={decision} disabled={pending}
        className={'secondary ' + decision} onClick={async () => {
          setPending(true)
          try { await decide(approvalId, decision) } finally { setPending(false) }
        }}>{label}</button>)}
    </div>
  </section>
}

const phaseLabels: Record<LiveActivityPhase, string> = {
  queued: '排队等待启动',
  starting: '已启动 · 等待响应',
  thinking: '正在思考',
  commentary: '阶段思考完成 · 正在汇报进展',
  running_command: '思考暂告一段落 · 正在执行命令',
  editing_files: '思考暂告一段落 · 正在修改文件',
  tool_running: '正在调用工具',
  waiting_approval: '已暂停 · 等待你的审批',
  working: '思考阶段结束 · 运行未结束（处理中）',
  answering: '思考结束 · 正在输出最终回复',
  completed: '思考与运行已全部结束',
  failed: '运行失败已中止',
  cancelled: '任务已取消',
}

function elapsedTime(startedAt: number | null, endedAt: number) {
  const seconds = Math.max(0, Math.floor((endedAt - (startedAt || endedAt)) / 1000))
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

function LiveActivityCard({ job }: { job: Job }) {
  const phase = useBridge(s => s.liveActivityPhase)
  const steps = useBridge(s => s.activitySteps)
  const startedAt = useBridge(s => s.activityStartedAt)
  const finishedAt = useBridge(s => s.activityFinishedAt)
  const active = isActive(job)
  const [expanded, setExpanded] = useState(active)
  const [now, setNow] = useState(Date.now)

  useLayoutEffect(() => {
    if (!active) { setExpanded(false); return }
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])

  const elapsed = elapsedTime(startedAt, finishedAt || now)
  const completed = steps.filter(step => step.status !== 'running').length
  const commentary = [...steps].reverse().find(step => step.kind === 'commentary' && step.text?.trim())

  return <section className="activity-card" aria-label="任务进度">
    <div className="activity-head">
      <span className={'activity-indicator' + (active ? ' active' : '')} aria-hidden="true">
        {!active && (phase === 'completed' ? <Check size={13} /> : <X size={13} />)}
      </span>
      <div className="activity-heading">
        <strong role="status">{phaseLabels[phase]}</strong>
        <span className="activity-meta">{active ? `已运行 ${elapsed} · 已完成 ${completed} 步` : `耗时 ${elapsed} · 共 ${steps.length} 步`}</span>
      </div>
      <button className="activity-toggle" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        {expanded ? '收起过程' : '展开过程'}<ChevronDown size={14} className={expanded ? 'up' : ''} />
      </button>
    </div>
    {expanded && <div className="activity-body">
      {commentary?.text && <p className="activity-highlight">{commentary.text}</p>}
      {steps.length > 0 ? <ol className="activity-steps">
        {steps.map((step: ActivityStep) => <li key={step.id} className="activity-step">
          <span className={'activity-step-icon ' + step.status} aria-hidden="true" />
          <div className="activity-step-content">
            <div className="activity-step-title"><span>{step.title}</span>
              {step.kind === 'command' && step.status !== 'running' && step.exitCode != null &&
                <small>退出码 {step.exitCode}</small>}
            </div>
            {step.kind === 'commentary' && step.id !== commentary?.id && step.text && <p>{step.text}</p>}
            {step.kind === 'command' && step.outputPreview && <pre>{step.outputPreview}</pre>}
          </div>
        </li>)}
      </ol> : <p className="activity-empty">等待中间进展…</p>}
    </div>}
  </section>
}

export function MessageView() {
  const mode = useBridge(s => s.mode)
  const threadId = useBridge(s => s.activeThreadId)
  const session = useBridge(s => s.activeSession)
  const sessionLoading = useBridge(s => s.sessionLoading)
  const job = useBridge(s => s.activeJob)
  const approvals = useBridge(s => s.approvals)
  const pending = approvals.filter(a => job ? isActive(job) && a.jobId === job.jobId : a.threadId === threadId)
  const output = useBridge(s => s.activeJobOutput)
  const prompt = useBridge(s => s.activeJobPrompt)
  const activeImages = useBridge(s => s.activeJobImages)
  const loading = useBridge(s => s.activeJobLoading)
  const steps = useBridge(s => s.activitySteps)
  const parameterNotices = useBridge(s => s.parameterNotices)
  const notices = useMemo(() => parameterNotices.filter(notice =>
    notice.threadKey === (threadId || '__new__')), [parameterNotices, threadId])
  const reader = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const turns = session?.turns
  const currentTurn = useMemo(() => job && turns?.find(turn => turn.id === (job.turnId || job.jobId)),
    [job?.turnId, job?.jobId, turns])
  const priorTurns = useMemo(() => job && currentTurn ? turns?.filter(turn => turn !== currentTurn) || [] : turns || [],
    [job?.jobId, currentTurn, turns])
  const hasCurrentAnswer = !!currentTurn?.items.some(item => item.text &&
    (item.type === 'exitedReviewMode' || (item.type === 'agentMessage' && item.phase !== 'commentary')))
  const completeInHistory = !!job && !isActive(job) && !!currentTurn &&
    currentTurn.items.some(item => item.type === 'userMessage' && (item.text || messageImages(item).length)) &&
    (hasCurrentAnswer || !!currentTurn.error || currentTurn.status === 'failed')
  const currentPrompt = prompt || currentTurn?.items.find(item => item.type === 'userMessage')?.text || ''
  const turnImages = currentTurn?.items.flatMap(item => item.type === 'userMessage' ? messageImages(item) : []) || []
  const currentImages = activeImages.length ? activeImages : turnImages.length ? turnImages : job?.images || []
  const currentAnswer = output || currentTurn?.items.filter(item => item.type === 'agentMessage' && item.phase !== 'commentary').at(-1)?.text || ''

  useLayoutEffect(() => {
    const el = reader.current
    if (!el) return
    follow.current = true
    el.scrollTop = el.scrollHeight
  }, [mode, threadId])

  useLayoutEffect(() => {
    const el = reader.current
    if (el && follow.current) el.scrollTop = el.scrollHeight
  }, [output, session, job?.status, pending.length, steps, notices])

  useEffect(() => {
    const el = reader.current
    const content = el?.firstElementChild
    if (!el || !content) return
    const observer = new ResizeObserver(() => { if (follow.current) el.scrollTop = el.scrollHeight })
    observer.observe(content)
    return () => observer.disconnect()
  }, [mode])

  return <div ref={reader} className="reader" onScroll={event => {
    const el = event.currentTarget
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
  }}>
    {mode === 'welcome' ? <div className="welcome-layout">
      <Welcome />
      {notices.length > 0 && <div className="conversation parameter-welcome-notices max-w-3xl mx-auto">
        {notices.map(notice => <ParameterNoticeCard key={notice.id} notice={notice} />)}
      </div>}
    </div> :
      <div className="conversation max-w-3xl mx-auto">
        {!!session?.turns.length && (completeInHistory ? <History turns={session.turns} /> :
          priorTurns.length > 0 && <History turns={priorTurns} />)}
        {notices.filter(notice => notice.status === 'applied').map(notice =>
          <ParameterNoticeCard key={notice.id} notice={notice} />)}
        {!job && !session?.turns.length && <p className="empty">
          {sessionLoading ? <LoaderCircle className="spin mx-auto" size={18} /> : '暂无消息'}
        </p>}
        {job && !completeInHistory && <>
          {(currentPrompt || currentImages.length > 0) && <UserMessage text={currentPrompt} images={currentImages} />}
          {(isActive(job) || steps.length > 0) && <LiveActivityCard key={job.jobId} job={job} />}
          {!isActive(job) && steps.length === 0 && <div className="job-meta"><JobStatus status={job.status} /></div>}
          {job.status === 'failed' && <Failure error={job.error} />}
          {pending.map(approval => <ApprovalCard key={approval.approvalId} approval={approval} />)}
          {currentAnswer ? <Answer text={currentAnswer} /> : !isActive(job) && !pending.length &&
            <p className="empty">{loading ? '加载结果…' : job.status === 'cancelled' ? '任务已取消' : '暂无输出'}</p>}
        </>}
        {job && completeInHistory && steps.length > 0 && <LiveActivityCard key={job.jobId} job={job} />}
        {!job && pending.map(approval => <ApprovalCard key={approval.approvalId} approval={approval} />)}
        {notices.filter(notice => notice.status !== 'applied').map(notice =>
          <ParameterNoticeCard key={notice.id} notice={notice} />)}
      </div>}
  </div>
}
