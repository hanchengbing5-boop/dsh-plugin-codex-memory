import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Redact, ScopeId } from '../types.js'
import { emptyConsolidation, errorText, hash } from '../types.js'
import { parseQueue, writeQueue } from '../storage/raw-queue.js'
import { materialize, prepareBatch, selectBatch } from './incremental.js'
import { maxFileBytes, summaryBytes } from '../storage/fs-store.js'
import { GitBackup } from '../storage/git-backup.js'
import { estimateTokens, limitSummary, summarySections } from '../utils/tokens.js'
import { parseModelObject } from './llm-client.js'
import type { Phase1Deps } from './phase1-extract.js'
import { CONSOLIDATE_PROMPT } from './prompts.js'
import { makeRedactor } from './sanitizer.js'

const outputSchema = z.strictObject({
  memory: z.string().refine(value => Buffer.byteLength(value) <= maxFileBytes, 'Memory file exceeds byte limit.').refine(value => value.trim().length > 0, 'MEMORY.md is empty.'),
  summary: z.string().trim().min(1),
  retired: z.array(z.strictObject({
    id: z.string().regex(/^[a-f0-9]{20}$/), reason: z.string().trim().min(10).max(900), source: z.string(),
  })).max(800).default([]),
  shrinkReason: z.string().trim().min(20).max(1200).optional(),
})
const omit = /(?:其余|餘下|其餘|剩余|以下内容).{0,15}(?:省略|略去)|(?:remaining|rest of|other) (?:entries|sections|content|items) (?:omitted|unchanged)|^\s*(?:\.\.\.|…)\s*$/im
const rolloutPath = /^rollout_summaries\/[a-zA-Z0-9_-]+\.md$/
const provenance = /^[-*][ \t]+.+[ \t]+\[updated: \d{4}-\d{2}-\d{2}\][ \t]+\[source:[ \t]*([^\]]+)\][ \t]+\[confidence: (?:high|medium)\][ \t]*[.。]?$/
const redactDiagnostic = makeRedactor(true)

function memoryRecords(markdown: string) {
  return markdown.split(/\r?\n/).flatMap((line, index) => {
    const text = line.trim()
    if (!text || /^#{1,6}\s/.test(text) || /^<!--.*-->$/.test(text)) return []
    return [{
      id: hash(text).slice(0, 20), text, index,
      indentedBullet: /^(?: {2,}|[ \t]*\t)[-*][ \t]+\S/.test(line),
    }]
  })
}

function authorizedSources(value: string, sourcePaths: ReadonlySet<string>): boolean {
  return value.split(',').every(entry => {
    const path = entry.trim()
    return rolloutPath.test(path) && sourcePaths.has(path)
  })
}

function lineExcerpt(text: string, redact: Redact): string {
  const safe = redactDiagnostic(redact(text)).replace(/[\u0000-\u001f\u007f]/g, ' ')
  return Array.from(safe).slice(0, 120).join('')
}

export function validateConsolidation(
  raw: unknown, previous: string, sourcePaths: ReadonlySet<string>, budget: number, redact: Redact = text => text,
): { memory: string; summary: string } {
  const result = outputSchema.parse(raw)
  if ((!previous && omit.test(result.memory)) || omit.test(result.summary)) throw new Error('Consolidation contains an omission placeholder.')
  if (!/^##\s+\S/m.test(result.memory)) throw new Error('MEMORY.md needs at least one topic heading.')
  if (!/^<!-- version: 1 -->\s*\r?\n/.test(result.summary)) throw new Error('Summary version header is missing.')
  for (const section of summarySections) {
    if (!result.summary.split(/\r?\n/).includes('## ' + section)) throw new Error('Summary is missing section ' + section + '.')
  }
  const headings = result.summary.split(/\r?\n/).filter(line => /^##\s/.test(line))
  const index = result.summary.split('## Memory Index')[1]?.split(/\n## /)[0]?.trim()
  if (headings.length !== summarySections.length || !index) throw new Error('Summary must have exactly the required sections and a nonempty Memory Index.')
  const old = memoryRecords(previous)
  const next = memoryRecords(result.memory)
  const kept = new Set(next.map(record => record.id))
  const oldIds = new Set(old.map(record => record.id))
  const retired = new Set<string>()
  for (const record of result.retired) {
    if (!oldIds.has(record.id) || kept.has(record.id) || !sourcePaths.has(record.source)) {
      throw new Error('Retirement lists an invalid record or lacks supporting evidence.')
    }
    retired.add(record.id)
  }
  const removed = old.find(record => !kept.has(record.id) && !retired.has(record.id))
  if (removed) {
    throw new Error('Consolidation would silently remove an existing memory record. Line ' +
      (removed.index + 1) + ': ' + lineExcerpt(removed.text, redact))
  }
  if (previous.trim().length > 200 && result.memory.trim().length < previous.trim().length * 0.4 && !result.shrinkReason) {
    throw new Error('MEMORY.md shrank by more than 60% without a specific explanation.')
  }
  let lastAuthorizedLine: number | undefined
  for (const record of next) {
    if (!oldIds.has(record.id) && omit.test(record.text)) throw new Error('Consolidation contains an omission placeholder.')
    const source = record.indentedBullet ? undefined : provenance.exec(record.text)?.[1]
    const validParent = source !== undefined && authorizedSources(source, sourcePaths)
    const inherits = record.indentedBullet && lastAuthorizedLine !== undefined && record.index === lastAuthorizedLine + 1 &&
      record.text.split(/\[source:/i).slice(1).every(part => {
        const end = part.indexOf(']')
        return end !== -1 && authorizedSources(part.slice(0, end), sourcePaths)
      })
    if (!oldIds.has(record.id) && !validParent && !inherits) {
      throw new Error('A new memory record lacks authorized provenance. Line ' +
        (record.index + 1) + ': ' + lineExcerpt(record.text, redact))
    }
    lastAuthorizedLine = validParent || inherits ? record.index : undefined
  }
  if (!next.length) throw new Error('Consolidation produced no memory records.')
  const summary = limitSummary(result.summary, budget)
  if (!summary || estimateTokens(summary) > budget) throw new Error('Summary could not be fitted to the budget.')
  const eol = result.memory.includes('\r\n') ? '\r\n' : '\n'
  const memory = result.memory.endsWith('\n') ? result.memory : result.memory + eol
  if (Buffer.byteLength(memory) > maxFileBytes || Buffer.byteLength(summary) > summaryBytes) {
    throw new Error('Consolidation exceeds the memory or summary byte limit.')
  }
  return { memory, summary }
}

export async function consolidate(deps: Phase1Deps, scope: ScopeId, force: boolean): Promise<void> {
  const { files, state, config, redact } = deps
  const lease = randomUUID()
  const memoryPath = scope + '/MEMORY.md'
  const summaryPath = scope + '/memory_summary.md'
  const queuePath = scope + '/raw_memories.md'
  const snapshot = await files.locked(async () => {
    const saved = state.read()
    const record = saved.consolidation[scope] ?? emptyConsolidation()
    const queue = parseQueue(files.read(queuePath))
    const now = Date.now()
    if (record.pendingRawCount !== queue.length || queue.length && !record.pendingSince) {
      record.pendingRawCount = queue.length
      record.pendingSince = queue.length ? record.pendingSince || now : 0
      saved.consolidation[scope] = record
      await state.commit(saved)
    }
    if (!queue.length || (record.leaseUntil ?? 0) > now) return
    const stale = now - (record.lastConsolidatedAt || record.pendingSince || now) >= config.maxConsolidateIntervalMs
    const cooled = now - record.lastConsolidatedAt >= config.cooldownMs
    if (!force && (now < record.retryAt || !cooled || (queue.length < config.consolidateThreshold && !stale))) return
    const batch = selectBatch(queue, record.batchLimit)
    const fingerprint = hash(JSON.stringify(batch))
    if (!force && record.paused && record.failedBatch === fingerprint) return
    const memory = files.read(memoryPath)
    const summary = files.read(summaryPath, summaryBytes)
    saved.consolidation[scope] = {
      ...record, inProgress: true, lease, leaseUntil: now + config.requestTimeoutMs + 30_000,
    }
    await state.commit(saved)
    return { batch, memory, summary, fingerprint, route: record.route }
  })
  if (!snapshot) return
  try {
    const sources = new Map<string, string>()
    const prepared = prepareBatch(snapshot.batch, snapshot.memory, snapshot.summary, config.summaryMaxTokens, redact, path => {
      if (!sources.has(path)) sources.set(path, files.read(scope + '/' + path))
      return Boolean(sources.get(path)?.trim())
    })
    const response = parseModelObject(await deps.model('consolidate', CONSOLIDATE_PROMPT, prepared.payload, snapshot.route))
    const { candidate, authorized, selected, receipts } = materialize(response, prepared, snapshot.memory, redact)
    const validated = validateConsolidation(candidate, snapshot.memory, authorized, config.summaryMaxTokens, redact)
    await files.locked(async () => {
      const saved = state.read()
      const record = saved.consolidation[scope]
      if (record?.lease !== lease) return
      if (files.read(memoryPath) !== snapshot.memory || files.read(summaryPath) !== snapshot.summary) {
        throw new Error('Memory was edited while consolidation ran. The pending notes will be retried.')
      }
      for (const source of authorized) {
        if (files.read(scope + '/' + source) !== sources.get(source)) throw new Error('Source rollout changed during consolidation.')
      }
      const queue = parseQueue(files.read(queuePath))
      const unchanged = queue.filter(block => selected.get(block.id)?.body === block.body)
      if (unchanged.length !== selected.size) throw new Error('The pending notes changed during consolidation.')
      const remaining = queue.filter(block => !selected.has(block.id))
      saved.consolidation[scope] = {
        ...emptyConsolidation(), lastConsolidatedAt: Date.now(), route: record.route,
        pendingRawCount: remaining.length, pendingSince: remaining.length ? record.pendingSince : 0,
        batchLimit: remaining.length ? record.batchLimit : undefined,
        gitPending: config.enableGitBackup ? (record.gitPending ?? 0) + selected.size : undefined,
      }
      await state.commit(saved, [
        { path: memoryPath, text: validated.memory },
        { path: summaryPath, text: validated.summary },
        { path: queuePath, text: writeQueue(remaining) },
        { path: scope + '/.archive/' + lease + '.md', text: redact(writeQueue(unchanged)) },
        { path: scope + '/.archive/' + lease + '.json', text: JSON.stringify(receipts, null, 2) + '\n' },
      ])
    })
  } catch (error) {
    await files.locked(async () => {
      const saved = state.read()
      const record = saved.consolidation[scope]
      if (record?.lease !== lease) return
      const failCount = record.failCount + 1
      const message = redact(errorText(error)).slice(0, 500)
      const overflow = /kind=max-tokens\b|response is too large/.test(message)
      const batchFailures = record.failedBatch === snapshot.fingerprint ? (record.batchFailures ?? 0) + 1 : 1
      const shrink = overflow && snapshot.batch.length > 1
      const transient = /timeout|timed out|fetch failed|ECONN|HTTP request failed with status (?:429|5\d\d)|changed during consolidation|edited while consolidation|kind=aborted/i.test(message)
      const paused = !shrink && (overflow || (!transient && batchFailures >= 3))
      saved.consolidation[scope] = {
        ...record, failedBatch: snapshot.fingerprint, batchFailures, paused,
        batchLimit: shrink ? Math.floor(snapshot.batch.length / 2) : record.batchLimit,
        lease: undefined, leaseUntil: undefined, inProgress: false, failCount,
        retryAt: paused ? 0 : Date.now() + retryDelay(shrink ? 1 : failCount), lastError: message,
      }
      await state.commit(saved)
    })
    throw error
  }
}

export function retryDelay(failCount: number): number {
  return Math.min(60 * 60_000, 5_000 * 2 ** Math.min(Math.max(failCount - 1, 0), 10))
}

export async function snapshotGit(deps: Phase1Deps, scope: ScopeId): Promise<void> {
  if (!deps.config.enableGitBackup) return
  await deps.files.locked(async () => {
    const saved = deps.state.read()
    const record = saved.consolidation[scope]
    if (!record?.gitPending) return
    if (record.paused || record.retryAt > Date.now()) return
    try {
      await new GitBackup(deps.files.root).commit(scope, record.gitPending)
      saved.consolidation[scope] = { ...record, gitPending: undefined, lastError: undefined, retryAt: 0, failCount: 0 }
    } catch (error) {
      const failCount = record.failCount + 1
      saved.consolidation[scope] = {
        ...record, failCount, retryAt: Date.now() + retryDelay(failCount),
        lastError: 'Git snapshot: ' + deps.redact(errorText(error)).slice(0, 400),
      }
    }
    await deps.state.commit(saved)
  })
}
