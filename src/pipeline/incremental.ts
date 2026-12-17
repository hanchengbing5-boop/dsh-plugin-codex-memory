import { z } from 'zod'
import { tokenize } from '../read-path/search.js'
import { markdownLine, type RawBlock } from '../storage/raw-queue.js'
import { hash, type Redact } from '../types.js'
import { estimateTokens, limitSummary, stripProvenanceTags, summarySections } from '../utils/tokens.js'
import { stripInjected } from './sanitizer.js'

export const maxBatch = 48
const pendingBudget = 19_000
const contextBudget = 5_000
type Receipt = {
  rawIds: string[]
  resultId?: string
  duplicateOf?: string
  preserved?: boolean
  retirement?: { id: string; reason: string; source: string }
}
const source = /^- (.+) \[updated: (\d{4}-\d\d-\d\d)\] \[source: (rollout_summaries\/[\w-]+\.md)\] \[confidence: (high|medium)\]\s*$/
const oldBullet = /^- (.+) \[updated: \d{4}-\d\d-\d\d\] \[source: (?:rollout_summaries\/[\w-]+\.md)(?:,\s*rollout_summaries\/[\w-]+\.md)*\] \[confidence: (?:high|medium)\][ \t]*[.。]?[ \t]*$/
const ref = z.number().int().positive()
const ids = z.array(ref).min(1).max(maxBatch)
const line = z.string().trim().min(1).max(1600)
const decision = z.union([
  z.strictObject({ ids, topic: line.max(100), text: line.optional() }),
  z.strictObject({ ids, duplicateOf: ref }),
  z.strictObject({ ids, replace: ref, topic: line.max(100).optional(), text: line, reason: line.min(10).max(900) }),
])
const hot = z.array(line.max(500)).max(20)
const response = z.strictObject({
  groups: z.array(decision).min(1).max(maxBatch),
  hot: z.strictObject({ preferences: hot, projects: hot, rules: hot }),
})

export function selectBatch(queue: readonly RawBlock[], cap = maxBatch): RawBlock[] {
  let cost = 0
  const batch: RawBlock[] = []
  for (const block of queue) {
    cost += estimateTokens(block.body) + 80
    if (cost > pendingBudget || batch.length >= cap) break
    batch.push(block)
  }
  if (!batch.length) throw new Error('The first pending memory block exceeds the consolidation token budget.')
  return batch
}

function safeLine(text: string, redact: Redact): string {
  const safe = markdownLine(redact(stripInjected(text))).replace(/\[(source|updated|confidence)\s*:/gi, '［$1:')
  if (!safe) throw new Error('Empty memory field after sanitization.')
  return safe
}

function terms(value: string) {
  return new Set(tokenize(value).filter(term => term.length > 1))
}

// Keep identifiers, paths, operators and word order intact. A shared topic alone
// never proves that two instructions have the same meaning.
function wording(text: string): string {
  const value = text.trim().replace(/。$/, '')
  if (!/^[\p{Script=Han}，、 ]+$/u.test(value)) return value
  return value.replace(/^请(?=默认|使用|用|采用)/, '')
    .replace(/(?:使用|采用)(?=中文|英文|简体中文|繁体中文)/g, '用')
    .replace(/(?:回复|作答)$/u, '回答')
    .replace(/时请/g, '时')
    .replace(/(?:的时候|之时)/g, '时')
}

function sameRule(left: string, right: string): boolean {
  if (left === right) return true
  const normalized = wording(left)
  return normalized !== '' && normalized === wording(right)
}

function relevant(memory: string, query: string, redact: Redact) {
  const wanted = terms(query)
  const lines = memory.split(/\r?\n/)
  const topics = new Set<string>()
  const seen = new Set<string>()
  let topic = ''
  const matches = []
  for (const [index, raw] of lines.entries()) {
    const title = /^#{2,3} (.+)/.exec(raw)
    if (title) {
      topic = markdownLine(redact(stripInjected(title[1]!))).slice(0, 100)
      if (topic && topics.size < 40) topics.add(topic)
    }
    // Leave legacy notes with subordinate evidence outside the editable set.
    const body = oldBullet.exec(raw)?.[1]
    if (!body || /^\s+\S/.test(lines[index + 1] ?? '') || body.length > 2000) continue
    const id = hash(raw.trim()).slice(0, 20)
    if (seen.has(id)) continue
    seen.add(id)
    const text = markdownLine(redact(stripInjected(body)))
    const tokens = terms(text)
    let hits = 0
    for (const word of tokens) if (wanted.has(word)) hits++
    if (hits > 0) matches.push({ id, index, topic, text, score: hits / Math.sqrt(tokens.size) })
  }
  let cost = 0
  const candidates = []
  for (const item of matches.sort((a, b) => b.score - a.score)) {
    const weight = estimateTokens(item.text + item.topic) + 48
    if (cost + weight > contextBudget) continue
    candidates.push(item)
    cost += weight
    if (candidates.length >= 24) break
  }
  return { candidates, topics: [...topics] }
}

export function prepareBatch(batch: readonly RawBlock[], memory: string, summary: string, budget: number,
  redact: Redact, readable: (path: string) => boolean) {
  const notes = batch.flatMap(block => {
    const [category, primary, ...details] = block.body.split(/\r?\n/)
    const match = source.exec(primary ?? '')
    if (!match || !readable(match[3]!)) return []
    const correction = details.find(value => /^  - Supersedes: \S/.test(value))
    return [{
      block, path: match[3]!, date: match[2]!, confidence: match[4]!,
      category: safeLine(category!.replace(/^### /, ''), redact),
      text: safeLine(match[1]!, redact), evidence: markdownLine(redact(stripInjected(details.join('\n')))),
      correction: Boolean(correction), supersedes: correction?.slice('  - Supersedes: '.length).trim(),
    }]
  })
  if (!notes.length) throw new Error('Pending notes lack readable source rollouts or valid metadata.')
  const { candidates, topics } = relevant(memory, notes.map(note => [note.text, note.supersedes].join(' ')).join('\n'), redact)
  const payload = JSON.stringify({
    topics, summaryMaxTokens: budget,
    previousSummary: limitSummary(redact(stripInjected(summary)), budget),
    related: candidates.map(({ topic, text }, index) => ({ ref: index + 1, topic, text })),
    pending: notes.map(({ category, date, confidence, text, evidence, correction }, index) =>
      ({ id: index + 1, category, date, confidence, text, evidence, correction })),
  })
  return { notes, candidates, payload }
}

export function materialize(raw: unknown, prepared: ReturnType<typeof prepareBatch>, memory: string, redact: Redact) {
  const parsed = response.safeParse(raw)
  if (!parsed.success) throw new Error('Invalid incremental response at ' + parsed.error.issues[0]?.path.join('.') + '.')
  const { groups, hot } = parsed.data
  const { notes, candidates } = prepared
  const lines = memory ? memory.split(/\r?\n/) : []
  const eol = memory.includes('\r\n') ? '\r\n' : '\n'
  const selected = new Map<string, RawBlock>()
  const authorized = new Set<string>()
  const retired = []
  const receipts: Receipt[] = []
  const additions = new Map<string, string[]>()
  const append = (topic: string, bullet: string) => {
    const list = additions.get(topic) ?? []
    if (!list.includes(bullet)) list.push(bullet)
    additions.set(topic, list)
  }
  const preserve = (inputs: typeof notes) => {
    for (const note of inputs) {
      const bullet = '- ' + note.text + ' [updated: ' + note.date + '] [source: ' + note.path +
        '] [confidence: ' + note.confidence + ']'
      append(note.category, bullet)
      receipts.push({ rawIds: [note.block.id], resultId: hash(bullet).slice(0, 20), preserved: true })
    }
  }
  const replaced = new Set(groups.flatMap(group => 'replace' in group ? [group.replace] : []))
  const edited = new Set<number>()
  for (const group of groups) {
    const inputs = group.ids.map(id => {
      const note = notes[id - 1]
      if (!note || selected.has(note.block.id)) throw new Error('Unknown or repeated pending id ' + id + '.')
      selected.set(note.block.id, note.block)
      authorized.add(note.path)
      return note
    })
    const rawIds = inputs.map(note => note.block.id)
    if ('duplicateOf' in group) {
      const target = candidates[group.duplicateOf - 1]
      // Model refs may confuse two numeric namespaces. Never lose evidence on that account.
      const same = target && !replaced.has(group.duplicateOf) && inputs.every(note => !note.correction && sameRule(note.text, target.text))
      if (same) {
        receipts.push({ rawIds, duplicateOf: target.id })
      } else {
        preserve(inputs)
      }
      continue
    }
    if (!group.text && inputs.length > 1) throw new Error('A merged group needs a complete text.')
    const text = group.text ? safeLine(group.text, redact) : inputs[0]!.text
    const paths = [...new Set(inputs.map(note => note.path))]
    const date = inputs.map(note => note.date).sort().at(-1)
    const confidence = inputs.every(note => note.confidence === 'high') ? 'high' : 'medium'
    const bullet = '- ' + text + ' [updated: ' + date + '] [source: ' + paths.join(', ') + '] [confidence: ' + confidence + ']'
    const resultId = hash(bullet).slice(0, 20)
    if ('replace' in group) {
      const target = candidates[group.replace - 1]
      const correction = inputs.find(note => {
        if (!target || !note.supersedes) return false
        const reference = redact(stripInjected(note.supersedes)).trim()
        return reference === target.id || sameRule(reference, target.text)
      })
      // An unresolved correction must not overwrite an unrelated earlier note.
      if (!target || !correction || edited.has(group.replace)) {
        preserve(inputs)
        continue
      }
      edited.add(group.replace)
      const retirement = { id: target.id, reason: safeLine(group.reason, redact), source: correction.path }
      retired.push(retirement)
      lines[target.index] = bullet
      receipts.push({ rawIds, resultId, retirement })
    } else {
      append(safeLine(group.topic, redact), bullet)
      receipts.push({ rawIds, resultId })
    }
  }
  // Insert at the start of a matching section. Never reserialize the surrounding manual text.
  const rendered: string[] = []
  const titles = new Set<string>()
  for (const original of lines) {
    rendered.push(original)
    const name = /^#{2,3} (.+)/.exec(original)?.[1]?.trim()
    if (!name) continue
    titles.add(name)
    const list = additions.get(name)
    if (list) { rendered.push(...list); additions.delete(name) }
  }
  for (const [name, list] of additions) {
    if (rendered.length && rendered.at(-1) !== '') rendered.push('')
    rendered.push('## ' + name, ...list)
    titles.add(name)
  }
  if (!titles.size && selected.size) throw new Error('No topics in incremental result.')
  const index = [...titles].slice(0, 25).map(name => 'MEMORY.md § ' + name.slice(0, 80))
  const hotClean = (items: readonly string[], cap: number) => items
    .map(entry => stripProvenanceTags(safeLine(entry, redact)).slice(0, 200).trim())
    .filter(Boolean)
    .slice(0, cap)
  const sections = [hotClean(hot.preferences, 6), hotClean(hot.projects, 5), hotClean(hot.rules, 6), index]
  const summary = '<!-- version: 1 -->\n' + summarySections.map((heading, i) =>
    ['## ' + heading, ...sections[i]!.map(entry => '- ' + entry)].join('\n')).join('\n\n')
  return { selected, authorized, receipts, candidate: { memory: rendered.join(eol), summary, retired } }
}
