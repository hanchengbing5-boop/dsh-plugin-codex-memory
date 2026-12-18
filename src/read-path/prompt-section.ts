import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { FileStore } from '../storage/fs-store.js'
import type { Redact, ScopeId } from '../types.js'
import { estimateTokens, limitSummary, stripProvenanceTags } from '../utils/tokens.js'
import { stripInjected } from '../pipeline/sanitizer.js'
import { searchMemory } from './search.js'

const instructions = [
  'Historical memory below; verify if facts changed. Current user request takes precedence.',
  'Use memory_search/memory_read for details; use memory_remember only on explicit user request.',
].join(' ')
const start = '<codex_memory_summary>\n' + instructions + '\n'
const end = '\n</codex_memory_summary>'
const recallStart = '<codex_memory_recall>\nRelevant MEMORY.md excerpts for the current message:\n'
const recallEnd = '\n</codex_memory_recall>'
const MIN_RECALL_SCORE = 1.5
// 动态摘录里至少要有 35% 的「两个字符以上的词」命中，否则只是回了「的」「什么」这类高频字，不该注入。
const MIN_INFORMATIVE_COVERAGE = 0.35

export function renderHotMemory(files: FileStore, scopes: readonly ScopeId[], budget: number, redact: Redact): string {
  const summaries = scopes.flatMap(scope => {
    const text = stripProvenanceTags(redact(stripInjected(files.summary(scope + '/memory_summary.md'))))
      .replace(/<\/?codex_memory_(?:summary|recall)\b[^>]*>/gi, '').trim()
    return text ? [{ text, label: scope === 'global' ? 'Global' : 'Workspace' }] : []
  })
  if (!summaries.length) return ''
  const available = budget - estimateTokens(start + end + '\n' + summaries.map(item => item.label + '\n').join('\n'))
  if (available <= 0) return ''
  const perScope = Math.floor(available / summaries.length)
  const body = summaries.flatMap(({ label, text }) => {
    const trimmed = limitSummary(text, perScope).trim()
    return trimmed ? [label + '\n' + trimmed] : []
  }).join('\n\n')
  const result = start + body + end
  return body && estimateTokens(result) <= budget ? result : ''
}

export function latestUserQuery(messages: readonly unknown[] | undefined): string {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: string; content?: unknown } | undefined
    if (msg?.role !== 'user') continue
    let raw = ''
    if (typeof msg.content === 'string') {
      raw = msg.content
    } else if (Array.isArray(msg.content)) {
      raw = msg.content
        .filter((b): b is { type: string; text?: string } => Boolean(b && typeof b === 'object' && (b as { type?: string }).type === 'text'))
        .map(b => b.text ?? '')
        .join(' ')
    }
    const cleaned = stripInjected(raw).replace(/\s+/g, ' ').trim()
    if (cleaned.length >= 2) return cleaned.slice(0, 240)
  }
  return ''
}

export function renderDynamicRecall(
  files: FileStore,
  scopes: readonly ScopeId[],
  query: string,
  budget: number,
  limit: number,
  redact: Redact,
): string {
  if (!query || budget <= 0 || limit <= 0 || !scopes.length) return ''
  let hits
  try {
    hits = searchMemory(files, scopes, query, 'memory', limit)
  } catch {
    return ''
  }
  const relevant = hits.filter(hit =>
    hit.score >= MIN_RECALL_SCORE &&
    (hit.informativeTerms === 0 || hit.matchedTerms / hit.informativeTerms >= MIN_INFORMATIVE_COVERAGE))
  if (!relevant.length) return ''
  const lines: string[] = []
  const overhead = estimateTokens(recallStart + recallEnd)
  let used = overhead
  for (const hit of relevant) {
    const excerpt = stripProvenanceTags(redact(stripInjected(hit.excerpt)))
      .replace(/<\/?codex_memory_(?:summary|recall)\b[^>]*>/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 260)
    if (!excerpt) continue
    const heading = redact(stripInjected(hit.heading))
      .replace(/<\/?codex_memory_(?:summary|recall)\b[^>]*>/gi, '')
      .replace(/\s+/g, ' ')
      .trim() || '(section)'
    const prefix = '- [' + heading + ' · ' + hit.path + ':' + hit.startLine + '] '
    const full = prefix + excerpt
    const fullCost = estimateTokens(full + '\n')
    if (used + fullCost <= budget) {
      lines.push(full)
      used += fullCost
      continue
    }
    // 这条装不下：先试着把摘要截短到剩余预算能容纳，实在没空间再跳过——不再因此放弃后面的候选。
    const prefixCost = estimateTokens(prefix + '…\n')
    const room = budget - used - prefixCost
    if (room < 16) continue
    let lo = 0
    let hi = excerpt.length
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (estimateTokens(excerpt.slice(0, mid)) <= room) lo = mid
      else hi = mid - 1
    }
    if (lo < 16) continue
    const line = prefix + excerpt.slice(0, lo).trimEnd() + '…'
    lines.push(line)
    used += estimateTokens(line + '\n')
  }
  return lines.length ? recallStart + lines.join('\n') + recallEnd : ''
}

/**
 * Affect the adapter request only (never the session log).
 * Appends memory AFTER the existing system message when present so the static
 * system prompt prefix stays byte-identical for DeepSeek KV Prefix Cache hits.
 */
export function requestWithMemory<T extends Pick<GenerateOptions, 'system'> & { messages?: GenerateOptions['messages'] }>(
  request: T,
  memory: string,
): T {
  if (!memory) return request
  if (Array.isArray(request.messages)) {
    const sysIndex = request.messages.findIndex(m => (m as { role?: string })?.role === 'system')
    if (sysIndex >= 0) {
      const sysMsg = request.messages[sysIndex] as { role: 'system'; content: unknown }
      let nextContent: unknown
      if (typeof sysMsg.content === 'string') {
        nextContent = sysMsg.content ? sysMsg.content + '\n\n' + memory : memory
      } else if (Array.isArray(sysMsg.content)) {
        nextContent = [...sysMsg.content, { type: 'text', text: '\n\n' + memory }]
      }
      if (nextContent !== undefined) {
        const nextMessages = request.messages.slice()
        nextMessages[sysIndex] = { ...sysMsg, content: nextContent } as (typeof nextMessages)[number]
        return { ...request, messages: nextMessages }
      }
    }
  }
  const system = request.system ? request.system + '\n\n' + memory : memory
  return { ...request, system }
}
