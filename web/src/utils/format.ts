import type { Job, SessionSummary, Turn, TurnItem } from '../types'

export function formatSessionTitle(item: Partial<SessionSummary>) {
  if (item.name?.trim()) return item.name.trim()
  const text = (item.title || item.preview || item.summary || '').replace(/\s+/g, ' ').trim()
  const read = /^Read\s+`?\/(?:[^\s`]+\/)?([^\s/`]+)`?\s+and\s+(.+)$/i.exec(text)
  if (read) return `${read[1]} — ${read[2]}`
  return text.replace(/^Edit\s+(?:ONLY\s+)?`?\/(?:[^\s`]+\/)?([^\s/`]+)`?/i, 'Edit $1')
    .replace(/^[`\s]+/, '') || 'Untitled session'
}

export function folderLabel(cwd: string) {
  const clean = cwd.replace(/\/+$/, '')
  if (/^(\/home\/[^/]+|\/Users\/[^/]+)$/.test(clean)) return '~'
  return cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd
}

export function formatRelativeTime(iso?: string) {
  if (!iso) return ''
  const date = new Date(iso)
  const minutes = Math.floor((Date.now() - date.getTime()) / 60000)
  if (!Number.isFinite(minutes)) return ''
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes}分钟前`
  if (minutes < 360) return `${Math.floor(minutes / 60)}小时前`
  if (date.toDateString() === new Date().toDateString()) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  }
  return `${date.getMonth() + 1}/${date.getDate()}`
}

export interface ConversationExport {
  title: string
  cwd: string
  model: string
  effort: string
  fast: boolean | null
  turns?: Turn[]
  job?: Job | null
  prompt?: string
  answer?: string
  exportedAt?: Date
}

type ConversationSection = { role: '用户' | 'Codex'; text: string }

function itemText(item: TurnItem) {
  if (item.text) return item.text
  return (item.content || []).filter(part => typeof part === 'string' || part.type === 'text')
    .map(part => typeof part === 'string' ? part : part.text || '').join('\n')
}

function finalItems(turn: Turn) {
  const final = turn.items.filter(item => item.text && item.phase !== 'commentary' &&
    (item.type === 'exitedReviewMode' || (item.type === 'agentMessage' && item.phase === 'final_answer')))
  return final.length ? final : turn.items.filter(item => item.type === 'agentMessage' && !item.phase && item.text).slice(-1)
}

export function conversationSections(input: ConversationExport): ConversationSection[] {
  const turns = input.turns || []
  const currentTurn = input.job && turns.find(turn => turn.id === (input.job?.turnId || input.job?.jobId))
  const completeInHistory = !!input.job && !!currentTurn &&
    (input.job.status === 'completed' || input.job.status === 'failed' || input.job.status === 'cancelled') &&
    currentTurn.items.some(item => item.type === 'userMessage' && itemText(item).trim()) &&
    (finalItems(currentTurn).length > 0 || !!currentTurn.error || currentTurn.status === 'failed')
  const sections: ConversationSection[] = []
  const add = (role: ConversationSection['role'], text: string) => {
    if (text.trim()) sections.push({ role, text: text.trimEnd() })
  }
  for (const turn of turns) {
    if (turn === currentTurn && !completeInHistory) continue
    const finals = new Set(finalItems(turn))
    for (const item of turn.items) {
      if (item.type === 'userMessage') add('用户', itemText(item))
      else if (finals.has(item)) add('Codex', item.text || '')
    }
  }
  if (input.job && !completeInHistory) {
    const currentUser = currentTurn?.items.find(item => item.type === 'userMessage')
    const prompt = input.prompt || (currentUser ? itemText(currentUser) : '')
    const answer = input.answer || input.job.output || (currentTurn ? finalItems(currentTurn).map(item => item.text).join('\n\n') : '')
    if (prompt && sections.at(-1)?.text !== prompt) add('用户', prompt)
    if (answer && sections.at(-1)?.text !== answer) add('Codex', answer)
  }
  return sections
}

function inlineCode(value: string) {
  const clean = value.replace(/[\r\n]+/g, ' ')
  const longest = Math.max(0, ...[...clean.matchAll(/`+/g)].map(match => match[0].length))
  const fence = '`'.repeat(longest + 1)
  const body = clean.startsWith('`') || clean.endsWith('`') ? ` ${clean} ` : clean
  return `${fence}${body}${fence}`
}

export function formatConversationMarkdown(input: ConversationExport) {
  const title = input.title.replace(/[\r\n]+/g, ' ').trim() || '会话'
  const metadata = [
    `> 目录：${inlineCode(input.cwd || '未知')}`,
    `> 模型：${inlineCode(input.model || '未知')}`,
    `> 努力程度：${inlineCode(input.effort || '未知')}`,
    `> Fast：${input.fast == null ? '未知' : input.fast ? '已开启' : '未开启'}`,
    `> 导出时间：${(input.exportedAt || new Date()).toISOString()}`,
  ]
  const sections = conversationSections(input).map(section => `## ${section.role}\n\n${section.text}`)
  return [`# ${title}`, metadata.join('\n'), ...sections].join('\n\n') + '\n'
}

export function safeMarkdownFilename(title: string) {
  const clean = title.normalize('NFKC').replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^[._-]+|[._-]+$/g, '').slice(0, 80).replace(/[._-]+$/g, '') || 'codex-bridge-session'
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean) ? '_' + clean : clean
}

export function formatResetCountdown(iso?: string) {
  const minutes = Math.ceil((Date.parse(iso || '') - Date.now()) / 60000)
  if (!Number.isFinite(minutes)) return '重置时间未知'
  if (minutes < 1) return '即将重置'
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor(minutes / 60) % 24
  const parts = []
  if (days) parts.push(days + '天')
  if (hours) parts.push(hours + '小时')
  if (!days && minutes % 60) parts.push(minutes % 60 + '分钟')
  return parts.join('') + '后重置'
}

export function sourceLabel(source?: string | null) {
  switch (source) {
    case 'thread': return '会话记录'
    case 'job': return '任务记录'
    case 'config': return '全局配置'
    default: return '无记录'
  }
}

export function fileKind(path: string) {
  if (/\.(png|jpe?g|gif|svg|webp|avif|bmp|ico)$/i.test(path)) return 'image'
  if (/\.(pdf|docx?|pptx?|xlsx?|md|txt|csv|rtf|odt)$/i.test(path)) return 'doc'
  if (/\.(c?[jt]sx?|mjs|py|rs|go|c|cpp|cc|h|hpp|java|rb|sh|html?|css|vue|sql|xml|json|ya?ml|toml|php|swift|kt)$/i.test(path)) return 'code'
  return 'other'
}

export interface FileLink {
  href: string
  kind: 'local' | 'external'
  title: string
  ext: string
}

export function resolveFileLink(rawTarget: string): FileLink | null {
  let target = rawTarget.trim()
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim()
  if (/^(javascript|data|vbscript):/i.test(target) || /[\x00-\x1f]/.test(target)) return null
  const extension = (path: string) => /\.([\w]+)$/.exec(path)?.[1].toLowerCase() || ''
  try {
    if (/^https?:\/\//i.test(target)) {
      const url = new URL(target)
      return { href: url.href, kind: 'external', title: target, ext: extension(url.pathname) }
    }
    const line = /#L\d+(?:-L?\d+)?$|:(\d+)(?::\d+)?$/i.exec(target)
    const fragment = line?.[1] ? '#L' + line[1] : line?.[0] || ''
    let path = line ? target.slice(0, line.index) : target
    if (/^file:\/\//i.test(path)) {
      const file = new URL(path)
      if (file.hostname && file.hostname !== 'localhost') return null
      path = decodeURIComponent(file.pathname)
    }
    if ((!path.startsWith('/') && !path.startsWith('~/')) || path.startsWith('//') || path.includes('\0')) return null
    return {
      href: '/files?path=' + encodeURIComponent(path) + fragment,
      kind: 'local', title: path + (line?.[0] || ''), ext: extension(path),
    }
  } catch {
    return null
  }
}
