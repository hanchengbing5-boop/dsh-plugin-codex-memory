import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { FileStore } from '../storage/fs-store.js'
import type { Redact, ScopeId } from '../types.js'
import { estimateTokens, limitSummary } from '../utils/tokens.js'
import { stripInjected } from '../pipeline/sanitizer.js'

const instructions = [
  'The following is historical memory. Verify it when facts might have changed. The current user request and trusted instructions take precedence.',
  'For details, previous decisions or error fixes, use memory_search and memory_read. Use memory_remember only for an explicit human request to save durable information.',
].join('\n')
const start = '<codex_memory_summary>\n' + instructions + '\n'
const end = '\n</codex_memory_summary>'

export function renderHotMemory(files: FileStore, scopes: readonly ScopeId[], budget: number, redact: Redact): string {
  const summaries = scopes.flatMap(scope => {
    const text = redact(stripInjected(files.summary(scope + '/memory_summary.md')))
      .replace(/<\/?codex_memory_summary\b[^>]*>/gi, '').trim()
    return text ? [{ text, label: scope === 'global' ? 'Global' : 'Workspace' }] : []
  })
  if (!summaries.length) return ''
  const available = budget - estimateTokens(start + end + '\n' + summaries.map(item => item.label + '\n').join('\n'))
  const perScope = Math.floor(available / summaries.length)
  const body = summaries.flatMap(({ label, text }) => {
    const trimmed = limitSummary(text, perScope).trim()
    return trimmed ? [label + '\n' + trimmed] : []
  }).join('\n\n')
  const result = start + body + end
  return body && estimateTokens(result) <= budget ? result : ''
}

/** Affect the adapter request only. RC5 persists systemPrompt.section text before this boundary. */
export function requestWithMemory<T extends Pick<GenerateOptions, 'system'>>(request: T, memory: string): T {
  if (!memory) return request
  const system = request.system ? request.system + '\n\n' + memory : memory
  return { ...request, system }
}
