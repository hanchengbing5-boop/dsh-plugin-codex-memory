import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { Redact } from '../types.js'

const secretPatterns: readonly [RegExp, string][] = [
  [/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/gi, '[REDACTED PRIVATE KEY]'],
  [/\b(?:sk-[a-z\d_-]{10,}|gh[pousr]_[a-z\d_]{12,}|github_pat_[a-z\d_]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[a-z\d-]{10,}|AIza[a-z\d_-]{30,})\b/gi, '[REDACTED KEY]'],
  [/(\bBearer\s+)[a-z\d_.~+\/=-]{6,}/gi, '$1[REDACTED]'],
  [/\beyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+\b/gi, '[REDACTED JWT]'],
  [/\b([a-z][a-z\d+.-]*:\/\/[^/\s:@]+:)[^@\s]+(@)/gi, '$1[REDACTED]$2'],
  [/(\s--(?:api[-_]key|access[-_]token|token|password|secret)(?:=|\s+))(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"',;&]+)/gi, '$1[REDACTED]'],
  [/((?:["']?\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|aws_secret_access_key|password|passwd|client_secret|authorization)\b["']?)\s*[:=]\s*)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"',;&}\\]+)/gi, '$1"[REDACTED]"'],
]

export function makeRedactor(enabled: boolean, extra: readonly string[] = []): Redact {
  const patterns = extra.map(pattern => [new RegExp(pattern, 'giu'), '[REDACTED]'] as const)
  return enabled
    ? text => [...secretPatterns, ...patterns].reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), text)
    : text => text
}

export function stripInjected(text: string): string {
  return text
    .replace(/<codex_memory_summary\b[^>]*>[\s\S]*?(?:<\/codex_memory_summary\s*>|$)/gi, '')
    .replace(/<codex_memory_recall\b[^>]*>[\s\S]*?(?:<\/codex_memory_recall\s*>|$)/gi, '')
    .replace(/<(?:agents_md|agents\.md|agent_instructions|project_instructions|system-reminder)\b[^>]*>[\s\S]*?(?:<\/(?:agents_md|agents\.md|agent_instructions|project_instructions|system-reminder)\s*>|$)/gi, '')
    .replace(/(?:^|\n)# AGENTS\.md instructions\b[\s\S]*?(?:<\/INSTRUCTIONS\s*>|$)/gi, '')
}

export function clipBoth(text: string, cap: number): string {
  if (text.length <= cap) return text
  const separator = '\n[content truncated]\n'
  const head = Math.floor((cap - separator.length) * 0.65)
  return text.slice(0, head) + separator + text.slice(-(cap - separator.length - head))
}

export function visibleText(content: readonly { type: string; text?: string }[]): string {
  return content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
}

/** Read only committed, child-owned events up to the last fully closed turn. */
export function collectSession(session: Session, cursor: number, redact: Redact, minTurns = 2): {
  text: string; turns: number; lastSeq: number; more: boolean
} {
  let pending: SessionEvent[] = []
  const result: string[] = []
  let totalChars = 0
  let lastSeq = cursor
  let more = false
  const perTurn = Math.min(22_000, Math.floor(48_000 / minTurns))
  const appendTurn = (events: readonly SessionEvent[]) => {
    const calls = new Map<string, string>()
    let hasUser = false
    let hasResponse = false
    const lines: string[] = []
    const add = (event: SessionEvent, role: string, text: string, cap = 3000) => {
      const sanitized = clipBoth(redact(stripInjected(text)).trim(), cap)
      if (sanitized) lines.push(JSON.stringify({ seq: event.seq, role, text: sanitized }))
      return Boolean(sanitized)
    }
    for (const event of events) {
      switch (event.type) {
        case 'user/message':
          if (event.data.source.kind === 'user') hasUser = add(event, 'user', visibleText(event.data.content)) || hasUser
          break
        case 'assistant/message':
          hasResponse = add(event, 'assistant', visibleText(event.data.message.content)) || hasResponse
          break
        case 'tool/call':
          calls.set(event.data.callId, event.data.name)
          if (!event.data.name.startsWith('memory_')) add(event, 'tool call ' + event.data.name, event.data.arguments, 800)
          break
        case 'tool/result': {
          const name = calls.get(event.data.message.toolCallId) ?? ''
          if (!name || name.startsWith('memory_')) break
          add(event, (event.data.message.isError ? 'failed tool ' : 'tool result ') + name, visibleText(event.data.message.content), 1500)
          hasResponse ||= Boolean(event.data.message.isError)
          break
        }
      }
    }
    if (!hasUser || !hasResponse) return true
    const turnText = clipBoth(lines.join('\n'), perTurn)
    if (totalChars + turnText.length > 48_000) return false
    result.push(turnText)
    totalChars += turnText.length
    return true
  }
  for (let seq = Math.max(cursor + 1, session.inheritedEventCount); seq < session.seq; seq++) {
    const event = session.eventAt(seq as SessionEvent['seq'])
    if (!event) continue
    if (event.type === 'turn/start') pending = [event]
    else if (pending.length) pending.push(event)
    if (event.type !== 'turn/end') continue
    if (!appendTurn(pending)) { more = true; break }
    pending = []
    lastSeq = event.seq
  }
  return { text: result.join('\n'), turns: result.length, lastSeq, more }
}
