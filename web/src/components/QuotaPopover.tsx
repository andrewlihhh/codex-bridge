import { ChevronUp, CircleGauge, RefreshCw } from 'lucide-react'
import { useBridge } from '../store'
import { formatResetCountdown } from '../utils/format'

function Meter({ percent }: { percent: number }) {
  const color = percent < 15 ? 'var(--red)' : percent < 40 ? 'var(--amber)' : 'var(--accent)'
  return <span className="meter" role="meter" aria-label="剩余额度" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
    <span style={{ width: percent + '%', background: color }} />
  </span>
}

export function QuotaPopover() {
  const quota = useBridge(s => s.quota)
  const loading = useBridge(s => s.quotaLoading)
  const refresh = useBridge(s => s.refreshQuota)
  const credits = quota?.credits
  return <section id="quota-panel" className="popover quota-popover" aria-label="账户额度">
    {quota?.ok ? <>
      <div className="flex items-center gap-2">
        <span className="plan">{(quota.planType || 'Codex').toUpperCase()}</span>
        {quota.accountType}
      </div>
      <p className="mt-2">{[quota.email, quota.workspaceName].filter(Boolean).join(' · ')}</p>
      {(quota.spendControlReached || quota.ordinaryUsageAllowed === false) &&
        <div className="banner error" title={quota.rateLimitReachedType || undefined}>
          {quota.spendControlReached ? '已达支出上限' : '常规用量受限'}
        </div>}
      {quota.windows?.map(win => <div key={win.id} className="quota-window">
        <div className="flex flex-wrap gap-2 items-center">
          <strong>{win.limitId && win.limitId !== 'codex' && win.limitId + ' · '}{win.label}</strong>
          <span>剩余 {win.remainingPercent}%</span>
          <span className="muted ml-auto">已用 {win.usedPercent}%</span>
        </div>
        <Meter percent={win.remainingPercent} />
        <div className="reset-time">
          {win.resetsAt && new Date(win.resetsAt).toLocaleString('zh-CN', {
            month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
          }) + ' · '}
          {formatResetCountdown(win.resetsAt)}
        </div>
      </div>)}
      {credits && <p className="mt-3">余额 {credits.unlimited ? '不限' :
        credits.balance != null ? '$' + credits.balance : credits.hasCredits ? '可用' : '无'}</p>}
      {quota.resetCredits && <p className="mt-2">可用重置券: {quota.resetCredits.availableCount}</p>}
    </> : <p>{quota?.error || (loading ? '正在读取额度…' : '额度不可用')}</p>}
    <button className="secondary w-full mt-4" disabled={loading} onClick={() => refresh(true)}>
      <RefreshCw size={14} className={loading ? 'spin' : ''} />刷新额度
    </button>
  </section>
}

export function QuotaCard() {
  const quota = useBridge(s => s.quota)
  const open = useBridge(s => s.quotaOpen)
  const windows = quota?.windows ?? []
  const main = windows.find(win => win.label === '7d') || windows[0]
  const plan = quota?.planType
  const label = plan ? plan[0].toUpperCase() + plan.slice(1) : '账户额度'
  return <div className="relative" data-quota>
    {open && <QuotaPopover />}
    <button className="quota-card" aria-expanded={open} aria-controls="quota-panel"
      onClick={() => useBridge.setState({ quotaOpen: !open })}>
      <span className="flex items-center gap-2">
        <CircleGauge size={15} />
        <span className="truncate">{!quota ? '账户额度' : !quota.ok ? '额度不可用' :
          main ? label + ' · ' + main.label + ' 剩余 ' + main.remainingPercent + '%' :
            label + (quota.credits?.unlimited ? ' · 不限' : '')}</span>
        <ChevronUp size={14} className={'ml-auto ' + (open ? 'rotate-180' : '')} />
      </span>
      {main && <Meter percent={main.remainingPercent} />}
    </button>
  </div>
}
