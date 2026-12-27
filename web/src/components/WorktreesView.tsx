import { useEffect, useState, type FormEvent } from 'react'
import {
  CircleCheck, FolderGit2, GitBranch, GitBranchPlus, GitCommitHorizontal, LoaderCircle,
  MessageSquarePlus, Trash2, TriangleAlert, X,
} from 'lucide-react'
import { createWorktree, getWorktrees, removeWorktree } from '../api'
import { useBridge, worktreeRepo } from '../store'
import type { CreateWorktreeResult, Worktree, WorktreeListResponse } from '../types'

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

function CreationResult({ result, dismiss }: { result: CreateWorktreeResult; dismiss: () => void }) {
  const { worktree, symlinked, setupHook } = result
  return <section className="wt-panel wt-result" role="status">
    <div className="flex items-center gap-2">
      <CircleCheck className="online" size={16} />
      <strong>已创建 {worktree.branch}</strong>
      <button className="icon-button ml-auto" title="关闭创建结果" onClick={dismiss}><X size={15} /></button>
    </div>
    <p>{symlinked.length ? '已软链接 ' + symlinked.join(' · ') : '未创建依赖软链接'}</p>
    <p className={setupHook.ok ? '' : 'offline'}>
      <code>.codex/setup.sh</code> {!setupHook.ran ? '未运行' : setupHook.ok ? '运行成功' :
        '运行失败' + (setupHook.exitCode != null ? `（退出码 ${setupHook.exitCode}）` : '')}
    </p>
    {setupHook.output && <pre>{setupHook.output}</pre>}
  </section>
}

function CreateForm({ repoRoot, pending, error, cancel, submit }: {
  repoRoot: string
  pending: boolean
  error: string
  cancel: () => void
  submit: (event: FormEvent<HTMLFormElement>) => void
}) {
  const [name, setName] = useState('')
  const valid = /^[\w.-]{1,64}$/.test(name.trim()) && !name.includes('..')
  return <form className="wt-panel wt-create" onSubmit={submit}>
    <fieldset disabled={pending}>
      <legend className="font-semibold">新建隔离 Worktree</legend>
      <div className="wt-fields">
        <label>名称
          <input autoFocus required value={name} maxLength={64} onChange={e => setName(e.target.value)}
            name="name" placeholder="feature-a" aria-invalid={!!name && !valid} />
        </label>
        <label>分支名 <span className="muted">可选</span>
          <input name="branch" placeholder={'codex/' + (name.trim() || '名称')} />
        </label>
        <label>基准引用 <span className="muted">可选</span>
          <input name="baseRef" placeholder="HEAD" />
        </label>
      </div>
      {name && !valid && <p className="offline text-xs" role="alert">名称只能包含英文字母、数字、下划线、短横线和点，不能含连续的点。</p>}
      <div className="wt-options">
        <label title="与主工作区共享 node_modules、.venv、venv 和 web/node_modules">
          <input type="checkbox" name="symlinkDeps" defaultChecked />自动软链接 node_modules / .venv
        </label>
        <label><input type="checkbox" name="runSetupHook" defaultChecked />运行 .codex/setup.sh</label>
      </div>
      <p className="wt-hint">脚本来自主工作区 <code>{repoRoot}</code>，将在新目录中运行。仅对可信仓库启用。</p>
      {error && <div className="banner error mt-3" role="alert">{error}</div>}
      <div className="wt-actions justify-end mt-4">
        <button type="button" className="secondary" onClick={cancel}>取消</button>
        <button className="secondary wt-primary" disabled={!valid}>
          {pending ? <LoaderCircle className="spin" size={15} /> : <GitBranchPlus size={15} />}
          {pending ? '正在创建…' : '创建 Worktree'}
        </button>
      </div>
    </fieldset>
  </form>
}

function WorktreeDetails({ tree }: { tree: Worktree }) {
  return <div className="wt-details">
    <div className="flex items-center flex-wrap gap-2">
      <GitBranch size={16} />
      <h3 className="font-semibold">{tree.branch || (tree.bare ? '裸仓库' : '分离的 HEAD')}</h3>
      {tree.isMain && <span className="wt-badge online">主工作区</span>}
      {tree.managed && <span className="wt-badge managed">托管</span>}
      {tree.locked && <span className="wt-badge warning">已锁定</span>}
      {tree.prunable && <span className="wt-badge warning">目录已失效</span>}
      {tree.head && <code className="flex items-center gap-1 muted text-xs" title={tree.head}>
        <GitCommitHorizontal size={15} />{tree.head.slice(0, 8)}
      </code>}
    </div>
    <code className="wt-path">{tree.path}</code>
  </div>
}

function Repository({ cwd }: { cwd: string }) {
  const newChat = useBridge(s => s.newChat)
  const refreshing = useBridge(s => s.refreshing)
  const [draft, setDraft] = useState(cwd)
  const [data, setData] = useState<WorktreeListResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [revision, setRevision] = useState(0)
  const [panel, setPanel] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<CreateWorktreeResult | null>(null)

  useEffect(() => {
    if (!cwd || refreshing) return
    let current = true
    setLoading(true)
    setLoadError('')
    getWorktrees(cwd).then(response => {
      if (current) setData(response)
    }).catch(error => {
      if (!current) return
      setData(null)
      setLoadError(errorText(error))
    }).finally(() => {
      if (current) setLoading(false)
    })
    return () => { current = false }
  }, [cwd, revision, refreshing])

  function showPanel(next: string | null) {
    setPanel(next)
    setError('')
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!data || !panel || pending) return
    const form = new FormData(event.currentTarget)
    const repoCwd = data.repoRoot
    setPending(true)
    setError('')
    try {
      if (panel === 'create') {
        setResult(await createWorktree({
          repoCwd, name: String(form.get('name')).trim(),
          branch: String(form.get('branch')).trim(), baseRef: String(form.get('baseRef')).trim(),
          symlinkDeps: form.has('symlinkDeps'), runSetupHook: form.has('runSetupHook'),
        }))
      } else {
        await removeWorktree({ repoCwd, worktreePath: panel, force: form.has('force') })
        if (result?.worktree.path === panel) setResult(null)
        if (cwd === panel || cwd.startsWith(panel + '/')) useBridge.setState({ worktreeCwd: repoCwd })
      }
      showPanel(null)
      setRevision(value => value + 1)
    } catch (error) {
      setError(errorText(error))
    } finally {
      setPending(false)
    }
  }

  const busy = loading || refreshing || pending
  const changed = draft.trim() !== cwd
  return <div className="wt-content">
    <form onSubmit={event => {
      event.preventDefault()
      if (!draft.trim() || busy) return
      if (changed) useBridge.setState({ worktreeCwd: draft.trim() })
      else setRevision(value => value + 1)
    }}>
      <label className="font-medium" htmlFor="repo-path">仓库目录</label>
      <div className="flex gap-2 mt-2">
        <div className="search-field flex-1">
          <FolderGit2 size={16} />
          <input id="repo-path" value={draft} onChange={e => setDraft(e.target.value)}
            placeholder="输入 Git 仓库的绝对路径" spellCheck={false} readOnly={pending} />
        </div>
        <button className="secondary" disabled={!draft.trim() || busy}>
          {loading && <LoaderCircle className="spin" size={14} />}{changed ? '打开' : '刷新列表'}
        </button>
      </div>
    </form>
    {changed || !cwd ? <p className="empty">输入仓库路径后按回车，或从侧栏选择项目。</p> : <>
      {loadError && <div className="banner error" role="alert">{loadError}</div>}
      {result && <CreationResult result={result} dismiss={() => setResult(null)} />}
      {data && <>
        <div className="wt-heading">
          <h2>工作区 <span className="count">{data.worktrees.length}</span></h2>
          <button className="secondary wt-primary" disabled={busy} aria-expanded={panel === 'create'}
            onClick={() => showPanel(panel === 'create' ? null : 'create')}>
            {panel === 'create' ? <><X size={15} />收起表单</> : <><GitBranchPlus size={15} />新建隔离 Worktree</>}
          </button>
        </div>
        {panel === 'create' && <CreateForm repoRoot={data.repoRoot} pending={pending} error={error}
          cancel={() => showPanel(null)} submit={submit} />}
        {data.worktrees.map(tree => <article className="wt-panel" key={tree.path}>
          <div className="wt-row">
            <WorktreeDetails tree={tree} />
            <div className="wt-actions">
              <button className="secondary" disabled={busy || tree.bare || tree.prunable}
                onClick={() => newChat(tree.path, 'danger-full-access')}>
                <MessageSquarePlus size={14} />在此目录并行对话
              </button>
              {!tree.isMain && <button className="secondary cancel" disabled={busy} aria-expanded={panel === tree.path}
                onClick={() => showPanel(panel === tree.path ? null : tree.path)}>
                <Trash2 size={14} />移除
              </button>}
            </div>
          </div>
          {panel === tree.path && !tree.isMain && <form className="wt-remove" onSubmit={submit}>
            <p className="flex items-center gap-2"><TriangleAlert size={15} />将移除该工作目录，保留 Git 分支。</p>
            {error && <div className="banner error mt-3" role="alert">{error}</div>}
            <div className="wt-actions mt-3">
              <label className="mr-auto"><input type="checkbox" name="force" disabled={busy} />强制移除，丢弃未提交的更改</label>
              <button className="secondary" type="button" disabled={busy} onClick={() => showPanel(null)}>取消</button>
              <button className="secondary cancel" disabled={busy}>{pending ? '正在移除…' : '确认移除'}</button>
            </div>
          </form>}
        </article>)}
      </>}
    </>}
  </div>
}

export function WorktreesView() {
  const cwd = useBridge(worktreeRepo)
  return <div className="reader" key={cwd}><Repository cwd={cwd} /></div>
}
