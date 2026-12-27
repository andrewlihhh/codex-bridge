import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Copy, ExternalLink, FileCode, FileImage, FileText } from 'lucide-react'
import { withAuthQuery } from '../api'
import { fileKind, resolveFileLink } from '../utils/format'

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [feedback, setFeedback] = useState('')
  const timer = useRef<number>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  async function copy() {
    try {
      await navigator.clipboard.writeText(code)
      setFeedback('已复制')
    } catch {
      setFeedback('复制失败')
    }
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setFeedback(''), 1800)
  }

  return <div className="code-block">
    <div className="flex items-center justify-between gap-2">
      <span className="truncate">{language || 'text'}</span>
      <button onClick={copy} className="flex items-center gap-1">
        {feedback === '已复制' ? <Check size={14} /> : <Copy size={14} />}{feedback || '复制'}
      </button>
    </div>
    <pre><code>{code}</code></pre>
  </div>
}

function Link({ label, target }: { label: string; target: string }) {
  const link = resolveFileLink(target)
  if (!link) return <>{label}</>
  const attrs = { title: link.title, target: '_blank', rel: 'noopener noreferrer' }
  if (link.kind === 'external') {
    return <a {...attrs} href={link.href} className="external-link">{label}<ExternalLink size={12} /></a>
  }
  const kind = fileKind('.' + link.ext)
  const Icon = kind === 'image' ? FileImage : kind === 'code' ? FileCode : FileText
  return <a {...attrs} href={withAuthQuery(link.href)} className="file-link"><Icon size={14} />{label}</a>
}

function destination(text: string, start: number) {
  if (text[start] === '<') {
    const end = text.indexOf('>)', start + 1)
    if (end < 0) return null
    return { target: text.slice(start + 1, end), end: end + 2 }
  }
  let depth = 1
  for (let i = start; i < text.length; i++) {
    if (text[i] === '(') depth++
    if (text[i] === ')' && --depth === 0) return { target: text.slice(start, i), end: i + 1 }
  }
  return null
}

function bareUrl(value: string) {
  let depth = 0
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '(') depth++
    if (value[i] === ')' && --depth < 0) return value.slice(0, i)
  }
  return value.replace(/[.,;:!?，。；：！？、）\]]+$/, '')
}

function inline(text: string): ReactNode[] {
  const result: ReactNode[] = []
  const tokens = /`([^`]+)`|\[([^\]]+)\]\(|https?:\/\/[^\s<>`]+|\*\*(\S(?:.*?\S)?)\*\*|(?<![\w/*.])\*([^*\s](?:[^*]*?[^*\s])?)\*(?![\w/*.])/gi
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = tokens.exec(text))) {
    const index = match.index
    if (index > cursor) result.push(text.slice(cursor, index))
    const [raw, code, label, bold, italic] = match
    if (code) result.push(<code key={index}>{code}</code>)
    else if (label) {
      const link = destination(text, tokens.lastIndex)
      if (link) {
        result.push(<Link key={index} label={label} target={link.target} />)
        tokens.lastIndex = link.end
      } else result.push(raw)
    } else if (bold) result.push(<strong key={index}>{inline(bold)}</strong>)
    else if (italic) result.push(<em key={index}>{italic}</em>)
    else {
      const url = bareUrl(raw)
      result.push(<Link key={index} label={url} target={url} />)
      tokens.lastIndex = index + url.length
    }
    cursor = tokens.lastIndex
  }
  if (cursor < text.length) result.push(text.slice(cursor))
  return result
}

const fence = /^\s*```\s*(.*)$/
const heading = /^(#{1,4})\s+(.+)$/
const listItem = /^\s*([-+*]|\d+[.)])\s+(.+)$/
const quote = /^\s*>\s?/
const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map(s => s.trim())

function linesWithBreaks(lines: string[]) {
  return lines.map((line, i) => <span key={i}>{i > 0 && <br />}{inline(line)}</span>)
}

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: ReactNode[] = []
  const tableAt = (i: number) => lines[i].includes('|') && !!lines[i + 1]?.includes('|') &&
    cells(lines[i + 1]).every(cell => /^:?-{3,}:?$/.test(cell))

  let i = 0
  while (i < lines.length) {
    const start = i
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    const code = fence.exec(line)
    const title = heading.exec(line)
    const list = listItem.exec(line)
    if (code) {
      i++
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) i++
      blocks.push(<CodeBlock key={start} language={code[1].trim()} code={lines.slice(start + 1, i).join('\n')} />)
      i++
    } else if (title) {
      const Tag = (['h1', 'h2', 'h3', 'h4'] as const)[title[1].length - 1]
      blocks.push(<Tag key={i++}>{inline(title[2])}</Tag>)
    } else if (list) {
      const ordered = /^\d/.test(list[1])
      const items: ReactNode[] = []
      while (i < lines.length) {
        const entry = listItem.exec(lines[i])
        if (!entry || /^\d/.test(entry[1]) !== ordered) break
        items.push(<li key={i++}>{inline(entry[2])}</li>)
      }
      blocks.push(ordered
        ? <ol key={start} start={parseInt(list[1], 10)}>{items}</ol>
        : <ul key={start}>{items}</ul>)
    } else if (quote.test(line)) {
      const content = []
      while (i < lines.length && quote.test(lines[i])) content.push(lines[i++].replace(quote, ''))
      blocks.push(<blockquote key={start}>{linesWithBreaks(content)}</blockquote>)
    } else if (tableAt(i)) {
      i += 2
      const rows = []
      while (i < lines.length && lines[i].includes('|')) rows.push(cells(lines[i++]))
      blocks.push(<div key={start} className="table-scroll">
        <table>
          <thead><tr>{cells(line).map((cell, k) => <th key={k}>{inline(cell)}</th>)}</tr></thead>
          <tbody>{rows.map((row, j) => <tr key={j}>
            {row.map((cell, k) => <td key={k}>{inline(cell)}</td>)}
          </tr>)}</tbody>
        </table>
      </div>)
    } else {
      i++
      while (i < lines.length && lines[i].trim() && !fence.test(lines[i]) && !heading.test(lines[i]) &&
             !listItem.test(lines[i]) && !quote.test(lines[i]) && !tableAt(i)) i++
      blocks.push(<p key={start}>{linesWithBreaks(lines.slice(start, i))}</p>)
    }
  }
  return <div className="markdown">{blocks}</div>
}
