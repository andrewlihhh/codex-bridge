import type { SessionSummary } from '../types'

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
