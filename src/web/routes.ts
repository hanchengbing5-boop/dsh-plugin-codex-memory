import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { remember, type Phase1Deps } from '../pipeline/phase1-extract.js'
import type { Scheduler } from '../pipeline/scheduler.js'
import { searchMemory, type SearchScope } from '../read-path/search.js'
import { validateRelative } from '../storage/fs-store.js'
import { GitBackup } from '../storage/git-backup.js'
import { parseQueue } from '../storage/raw-queue.js'
import {
  emptyConsolidation, emptySession, errorText, hash, isScope, scopesFor,
  type ScopeId,
} from '../types.js'
import { estimateTokens, stripProvenanceTags } from '../utils/tokens.js'

export const API_PREFIX = '/dsh-codex-memory'
const MAX_BODY_BYTES = 64 * 1024
const READABLE_DOC = /^(?:MEMORY\.md|memory_summary\.md|raw_memories\.md|rollout_summaries\/[a-zA-Z0-9_-]+\.md|skills\/[a-z0-9-]+\/SKILL\.md)$/
const EDITABLE_DOC = /^(?:MEMORY\.md|memory_summary\.md)$/
const SEARCH_KINDS = new Set<SearchScope>(['all', 'memory', 'rollouts', 'skills'])

interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

interface ConnectionLike {
  requestRejection?: (req: IncomingMessage) => number | undefined
  trustedHosts?: readonly string[]
}

interface ProfileContextLike {
  name?: string
}

export interface FileEntry {
  path: string
  name: string
  lines: number
  bytes: number
  tokens: number
}

export interface SkillEntry extends FileEntry {
  skillName: string
}

let cachedVersion: string | undefined
function pluginVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion
  try {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string }
    cachedVersion = typeof manifest.version === 'string' ? manifest.version : '0.0.0'
  } catch {
    cachedVersion = '0.0.0'
  }
  return cachedVersion
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  })
  res.end(JSON.stringify(payload))
}

function isLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase()
  return lower === 'localhost' || lower.startsWith('localhost:') ||
    lower === '127.0.0.1' || lower.startsWith('127.0.0.1:') ||
    lower === '[::1]' || lower.startsWith('[::1]:')
}

function checkSameOrigin(req: IncomingMessage, trustedHosts: readonly string[]): boolean {
  const origin = req.headers.origin
  if (!origin) return true
  if (origin.startsWith('dsh-app://') || origin === 'null') return true
  let parsed: URL
  try { parsed = new URL(origin) } catch { return false }
  const host = (req.headers.host ?? '').toLowerCase()
  if (host && parsed.host.toLowerCase() === host) return true
  if (isLoopbackHost(parsed.host) && (!host || isLoopbackHost(host))) return true
  const trusted = new Set(trustedHosts.map(item => item.toLowerCase()))
  return trusted.has(parsed.host.toLowerCase()) || trusted.has(parsed.hostname.toLowerCase())
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array)
    size += buf.length
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body is too large.'), { status: 413 })
    chunks.push(buf)
  }
  if (!chunks.length) return {}
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch {
    throw Object.assign(new Error('Invalid JSON request body.'), { status: 400 })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('Expected a JSON object body.'), { status: 400 })
  }
  return parsed as Record<string, unknown>
}

function inspectFile(deps: Phase1Deps, path: string, name: string): FileEntry | null {
  const text = deps.files.read(path)
  if (!text) return null
  const lines = text.split(/\r?\n/).length
  return {
    path,
    name,
    lines,
    bytes: Buffer.byteLength(text, 'utf8'),
    tokens: estimateTokens(text),
  }
}

function listAllScopes(deps: Phase1Deps, liveSessions: readonly Session[]): {
  scopes: ScopeId[]
  cwdByScope: Map<string, string>
} {
  const cwdByScope = new Map<string, string>()
  const set = new Set<ScopeId>()
  if (deps.config.scope !== 'workspace') set.add('global')
  for (const dir of deps.files.list('workspaces', 'directory')) {
    const candidate = 'workspaces/' + dir
    if (isScope(candidate)) set.add(candidate)
  }
  const saved = deps.state.read()
  for (const key of Object.keys(saved.consolidation)) {
    if (isScope(key)) set.add(key)
  }
  for (const session of liveSessions) {
    const cwd = session.header.cwd
    if (!cwd) continue
    for (const candidate of scopesFor('both', cwd)) {
      if (candidate.startsWith('workspaces/')) {
        if (!cwdByScope.has(candidate)) cwdByScope.set(candidate, cwd)
        if (deps.config.scope !== 'global') set.add(candidate)
      }
    }
  }
  const ordered = [...set].sort((a, b) => {
    if (a === 'global') return -1
    if (b === 'global') return 1
    return a.localeCompare(b)
  })
  return { scopes: ordered, cwdByScope }
}

function summarizeModel(model: Phase1Deps['config']['extractModel']): {
  provider?: string
  model?: string
  reasoningEffort?: string
  hasCustomEndpoint: boolean
} | null {
  if (!model) return null
  return {
    provider: model.provider,
    model: model.model,
    reasoningEffort: model.reasoningEffort,
    hasCustomEndpoint: Boolean(model.baseURL),
  }
}

export interface MemoryApiOptions {
  enforceHostGate?: boolean
  requestRejection?: (req: IncomingMessage) => number | undefined
  trustedHosts?: () => readonly string[]
  onManualEdit?: () => void
}

export function createMemoryApiHandler(
  ctx: Context,
  deps: Phase1Deps,
  scheduler: Scheduler,
  options: MemoryApiOptions = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    if (options.enforceHostGate && options.requestRejection) {
      let rejected: number | undefined
      try { rejected = options.requestRejection(req) } catch { rejected = 403 }
      if (rejected !== undefined) {
        sendJson(res, rejected, { error: rejected === 401 ? 'Authentication required.' : 'Untrusted request origin.' })
        return
      }
    }
    if (method === 'POST' && !checkSameOrigin(req, options.trustedHosts?.() ?? [])) {
      sendJson(res, 403, { error: 'Cross-origin POST requests are not permitted.' })
      return
    }

    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL.' })
      return
    }
    const rawPath = url.pathname
    if (rawPath !== API_PREFIX && !rawPath.startsWith(API_PREFIX + '/')) {
      sendJson(res, 404, { error: 'Not found.' })
      return
    }
    const subpath = rawPath.slice(API_PREFIX.length) || '/'

    try {
      if (method === 'GET' && (subpath === '/overview' || subpath === '/status')) {
        const liveSessions = ctx.sessions.list().filter(s => s.header.origin !== 'subagent')
        const payload = await deps.files.locked(async () => {
          await deps.state.refresh()
          const state = deps.state.read()
          const now = Date.now()
          const { scopes, cwdByScope } = listAllScopes(deps, liveSessions)
          const liveByKey = new Map(liveSessions.map(s => [hash(String(s.id)), s]))

          let manuals = 0
          let summaries = 0
          let rolloutsTotal = 0
          let skillsTotal = 0
          let pendingRaw = 0
          let running = 0
          let errors = 0
          let paused = 0

          const scopeRows = scopes.map(scope => {
            const record = state.consolidation[scope] ?? emptyConsolidation()
            const rawQueue = parseQueue(deps.files.read(scope + '/raw_memories.md'))
            const pendingCount = rawQueue.length
            const summaryFile = inspectFile(deps, scope + '/memory_summary.md', 'memory_summary.md')
            const memoryFile = inspectFile(deps, scope + '/MEMORY.md', 'MEMORY.md')
            const rawFile = inspectFile(deps, scope + '/raw_memories.md', 'raw_memories.md')
            const rolloutFolder = scope + '/rollout_summaries'
            const rollouts = deps.files.list(rolloutFolder, 'file')
              .filter(name => /^[a-zA-Z0-9_-]+\.md$/.test(name))
              .reverse()
              .map(name => inspectFile(deps, rolloutFolder + '/' + name, name))
              .filter((item): item is FileEntry => item !== null)
            const skillFolder = scope + '/skills'
            const skills = deps.files.list(skillFolder, 'directory')
              .filter(name => /^[a-z0-9-]+$/.test(name))
              .map(name => {
                const entry = inspectFile(deps, skillFolder + '/' + name + '/SKILL.md', name + '/SKILL.md')
                return entry ? { ...entry, skillName: name } : null
              })
              .filter((item): item is SkillEntry => item !== null)

            const isRunning = Boolean(record.inProgress && (record.leaseUntil ?? 0) > now)
            if (memoryFile) manuals++
            if (summaryFile) summaries++
            rolloutsTotal += rollouts.length
            skillsTotal += skills.length
            pendingRaw += pendingCount
            if (isRunning) running++
            if (record.paused) paused++
            if (record.lastError) errors++

            const cwd = cwdByScope.get(scope)
            const label = scope === 'global'
              ? 'Global'
              : cwd ? basename(cwd) || cwd : scope.slice('workspaces/'.length, 'workspaces/'.length + 8)

            const summaryRaw = deps.files.read(scope + '/memory_summary.md')
            const summaryTokens = summaryRaw ? estimateTokens(stripProvenanceTags(summaryRaw)) : 0
            return {
              id: scope,
              kind: scope === 'global' ? 'global' as const : 'workspace' as const,
              label,
              cwd,
              pendingRawCount: pendingCount,
              lastConsolidatedAt: record.lastConsolidatedAt,
              inProgress: isRunning,
              paused: Boolean(record.paused),
              failCount: record.failCount,
              lastError: record.lastError ? deps.redact(record.lastError) : undefined,
              batchLimit: record.batchLimit,
              route: record.route,
              summaryTokens,
              summaryMaxTokens: deps.config.summaryMaxTokens,
              files: {
                summary: summaryFile,
                memory: memoryFile,
                raw: rawFile,
                rollouts,
                skills,
              },
            }
          })

          const seenSessionKeys = new Set<string>()
          const sessionRows = []
          for (const session of liveSessions) {
            const key = hash(String(session.id))
            seenSessionKeys.add(key)
            const stored = state.sessions[key] ?? emptySession()
            if (stored.lastError) errors++
            const ws = session.header.cwd ? scopesFor('workspace', session.header.cwd)[0] : undefined
            sessionRows.push({
              id: String(session.id),
              key: key.slice(0, 12),
              cwd: session.header.cwd,
              workspaceScope: ws,
              currentSeq: session.seq,
              lastProcessedSeq: stored.lastProcessedSeq,
              lastExtractedAt: stored.lastExtractedAt,
              rolloutFile: stored.rolloutFile,
              failCount: stored.failCount,
              lastError: stored.lastError ? deps.redact(stored.lastError) : undefined,
              active: true,
            })
          }
          for (const [key, stored] of Object.entries(state.sessions)) {
            if (seenSessionKeys.has(key) || liveByKey.has(key)) continue
            if (stored.lastError) errors++
            sessionRows.push({
              id: key.slice(0, 12),
              key: key.slice(0, 12),
              currentSeq: stored.lastProcessedSeq,
              lastProcessedSeq: stored.lastProcessedSeq,
              lastExtractedAt: stored.lastExtractedAt,
              rolloutFile: stored.rolloutFile,
              failCount: stored.failCount,
              lastError: stored.lastError ? deps.redact(stored.lastError) : undefined,
              active: false,
            })
          }
          sessionRows.sort((a, b) => Number(b.active) - Number(a.active) || b.lastExtractedAt - a.lastExtractedAt)

          return {
            version: pluginVersion(),
            mode: {
              scope: deps.config.scope,
              memoryDir: deps.config.memoryDir,
              summaryMaxTokens: deps.config.summaryMaxTokens,
              dynamicRecallMaxTokens: deps.config.dynamicRecallMaxTokens,
              dynamicRecallLimit: deps.config.dynamicRecallLimit,
              pinSessionSummary: deps.config.pinSessionSummary,
              idleDelayMs: deps.config.idleDelayMs,
              minTurnsToExtract: deps.config.minTurnsToExtract,
              consolidateThreshold: deps.config.consolidateThreshold,
              cooldownMs: deps.config.cooldownMs,
              maxConsolidateIntervalMs: deps.config.maxConsolidateIntervalMs,
              enableGitBackup: deps.config.enableGitBackup,
              redactSecrets: deps.config.redactSecrets,
              extractModel: summarizeModel(deps.config.extractModel),
              consolidateModel: summarizeModel(deps.config.consolidateModel),
            },
            totals: {
              scopes: scopeRows.length,
              manuals,
              summaries,
              rollouts: rolloutsTotal,
              skills: skillsTotal,
              pendingRaw,
              running,
              errors,
              paused,
            },
            sessions: sessionRows,
            scopes: scopeRows,
            updatedAt: now,
          }
        })
        sendJson(res, 200, payload)
        return
      }

      if (method === 'GET' && subpath === '/file') {
        const relPath = (url.searchParams.get('path') ?? '').trim()
        validateRelative(relPath)
        const scope = relPath.startsWith('global/')
          ? 'global'
          : (/^(workspaces\/[a-f0-9]{24})\//.exec(relPath)?.[1] ?? '')
        const suffix = scope ? relPath.slice(scope.length + 1) : ''
        if (!scope || !isScope(scope) || !READABLE_DOC.test(suffix)) {
          sendJson(res, 400, { error: 'Requested file is outside readable memory documents.' })
          return
        }
        const data = await deps.files.locked(async () => {
          const raw = deps.files.read(relPath)
          if (!raw) return null
          const content = deps.redact(raw)
          return {
            path: relPath,
            scope,
            content,
            lines: content.split(/\r?\n/).length,
            bytes: Buffer.byteLength(content, 'utf8'),
            tokens: estimateTokens(content),
          }
        })
        if (!data) {
          sendJson(res, 404, { error: 'Memory file not found.' })
          return
        }
        sendJson(res, 200, data)
        return
      }

      if (method === 'GET' && subpath === '/search') {
        const q = (url.searchParams.get('q') ?? '').trim()
        if (!q) {
          sendJson(res, 200, { query: '', hits: [] })
          return
        }
        const rawScope = (url.searchParams.get('scope') ?? 'all').trim()
        const rawKind = (url.searchParams.get('kind') ?? 'all').trim() as SearchScope
        const kind: SearchScope = SEARCH_KINDS.has(rawKind) ? rawKind : 'all'
        const parsedLimit = Number(url.searchParams.get('limit') ?? '20')
        const limit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(20, Math.floor(parsedLimit))) : 20
        const liveSessions = ctx.sessions.list().filter(s => s.header.origin !== 'subagent')
        const hits = await deps.files.locked(async () => {
          const { scopes } = listAllScopes(deps, liveSessions)
          const targetScopes = rawScope === 'all' || !rawScope
            ? scopes
            : isScope(rawScope) ? [rawScope] : []
          if (!targetScopes.length) return []
          return searchMemory(deps.files, targetScopes, q, kind, limit).map(hit => ({
            ...hit,
            excerpt: deps.redact(hit.excerpt),
            heading: deps.redact(hit.heading),
          }))
        })
        sendJson(res, 200, { query: q, kind, scope: rawScope, hits })
        return
      }

      if (method === 'GET' && subpath === '/git') {
        const scope = (url.searchParams.get('scope') ?? 'global').trim()
        const diff = url.searchParams.get('diff') === '1' || url.searchParams.get('diff') === 'true'
        if (!isScope(scope)) {
          sendJson(res, 400, { error: 'Invalid memory scope.' })
          return
        }
        const git = new GitBackup(deps.files.root)
        const output = deps.redact(await git.history(scope, diff))
        sendJson(res, 200, { scope, diff, output })
        return
      }

      if (method === 'POST' && subpath === '/actions/extract') {
        const body = await readJsonBody(req)
        const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined
        const sessions = ctx.sessions.list().filter(s => s.header.origin !== 'subagent')
        const targets = sessionId ? sessions.filter(s => String(s.id) === sessionId) : sessions
        for (const session of targets) scheduler.idle(session, true, true)
        sendJson(res, 200, { ok: true, queued: targets.length })
        return
      }

      if (method === 'POST' && subpath === '/actions/consolidate') {
        const body = await readJsonBody(req)
        const requested = typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim() : undefined
        if (requested && !isScope(requested)) {
          sendJson(res, 400, { error: 'Invalid memory scope.' })
          return
        }
        const liveSessions = ctx.sessions.list().filter(s => s.header.origin !== 'subagent')
        const targets = requested
          ? [requested]
          : await deps.files.locked(async () => listAllScopes(deps, liveSessions).scopes)
        scheduler.scan(targets)
        sendJson(res, 200, { ok: true, scopes: targets })
        return
      }

      if (method === 'POST' && subpath === '/actions/remember') {
        const body = await readJsonBody(req)
        const text = typeof body.text === 'string' ? body.text.trim() : ''
        if (!text) {
          sendJson(res, 400, { error: 'Memory text is required.' })
          return
        }
        const requestedScope = typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim() : undefined
        const liveSessions = ctx.sessions.list().filter(s => s.header.origin !== 'subagent')
        const { scopes } = await deps.files.locked(async () => listAllScopes(deps, liveSessions))
        const target = requestedScope
          ? (isScope(requestedScope) ? requestedScope : undefined)
          : (scopes.includes('global') ? 'global' : scopes[0])
        if (!target) {
          sendJson(res, 400, { error: 'Requested memory scope is invalid or unavailable.' })
          return
        }
        const route = liveSessions.map(s => s.requestContext()).find(Boolean)
        const saved = await remember(deps, target, text, 'ui', route)
        scheduler.scan([target])
        sendJson(res, 200, { ok: true, saved, scope: target })
        return
      }

      if (method === 'POST' && subpath === '/entries/delete') {
        const body = await readJsonBody(req)
        const relPath = typeof body.path === 'string' ? body.path.trim() : ''
        const lineNumber = typeof body.line === 'number' ? Math.floor(body.line) : -1
        const expected = typeof body.expected === 'string' ? body.expected : undefined
        validateRelative(relPath)
        const scope = relPath.startsWith('global/')
          ? 'global'
          : (/^(workspaces\/[a-f0-9]{24})\//.exec(relPath)?.[1] ?? '')
        const suffix = scope ? relPath.slice(scope.length + 1) : ''
        if (!scope || !isScope(scope) || !EDITABLE_DOC.test(suffix)) {
          sendJson(res, 400, { error: 'Only MEMORY.md and memory_summary.md support inline entry editing.' })
          return
        }
        const updated = await deps.files.locked(async () => {
          const raw = deps.files.read(relPath)
          if (!raw) throw Object.assign(new Error('Memory file not found.'), { status: 404 })
          const eol = raw.includes('\r\n') ? '\r\n' : '\n'
          const lines = raw.split(/\r?\n/)
          const idx = lineNumber - 1
          if (idx < 0 || idx >= lines.length) {
            throw Object.assign(new Error('Line number is out of range.'), { status: 400 })
          }
          const targetLine = lines[idx] ?? ''
          if (!/^\s*[-*]\s+/.test(targetLine)) {
            throw Object.assign(new Error('Selected line is not a removable memory bullet.'), { status: 400 })
          }
          if (expected !== undefined && deps.redact(targetLine) !== expected && targetLine !== expected) {
            throw Object.assign(new Error('The file changed before deletion. Refresh and try again.'), { status: 409 })
          }
          // Remove the bullet line and any contiguous indented continuation/evidence lines under it.
          let removeCount = 1
          while (idx + removeCount < lines.length && /^\s{2,}\S/.test(lines[idx + removeCount] ?? '')) {
            removeCount++
          }
          lines.splice(idx, removeCount)
          const nextText = lines.join(eol).replace(/(?:\r?\n){3,}/g, eol + eol)
          await deps.files.commit([{ path: relPath, text: nextText }])
          const content = deps.redact(nextText)
          return {
            path: relPath,
            scope,
            removedLines: removeCount,
            content,
            lines: content.split(/\r?\n/).length,
            bytes: Buffer.byteLength(content, 'utf8'),
            tokens: estimateTokens(content),
          }
        })
        options.onManualEdit?.()
        sendJson(res, 200, { ok: true, ...updated })
        return
      }

      if (method === 'POST' && subpath === '/entries/add') {
        const body = await readJsonBody(req)
        const relPath = typeof body.path === 'string' ? body.path.trim() : ''
        const rawText = typeof body.text === 'string' ? body.text : ''
        const rawSection = typeof body.section === 'string' ? body.section.trim() : ''
        validateRelative(relPath)
        const scope = relPath.startsWith('global/')
          ? 'global'
          : (/^(workspaces\/[a-f0-9]{24})\//.exec(relPath)?.[1] ?? '')
        const suffix = scope ? relPath.slice(scope.length + 1) : ''
        if (!scope || !isScope(scope) || !EDITABLE_DOC.test(suffix)) {
          sendJson(res, 400, { error: 'Only MEMORY.md and memory_summary.md support inline entry editing.' })
          return
        }
        const cleanedText = deps.redact(rawText)
          .replace(/[\r\n]+/g, ' ')
          .replace(/^\s*[-*]\s+/, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 1200)
        if (!cleanedText) {
          sendJson(res, 400, { error: 'Memory entry text is required.' })
          return
        }
        const sectionTitle = deps.redact(rawSection)
          .replace(/[\r\n]+/g, ' ')
          .replace(/^#{1,6}\s*/, '')
          .trim()
          .slice(0, 100)
        const updated = await deps.files.locked(async () => {
          const existing = deps.files.read(relPath)
          const eol = existing.includes('\r\n') ? '\r\n' : '\n'
          const bullet = '- ' + cleanedText
          let nextText: string
          if (suffix === 'memory_summary.md') {
            const targetSection = sectionTitle || 'User Preferences'
            const base = existing.trim()
              ? existing
              : [
                  '<!-- version: 1 -->',
                  '## User Preferences',
                  '',
                  '## Active Projects & Environment',
                  '',
                  '## Key Rules & Landmines',
                  '',
                  '## Memory Index',
                  '',
                ].join(eol)
            const lines = base.split(/\r?\n/)
            const headingIdx = lines.findIndex(l => l.trim() === '## ' + targetSection)
            if (headingIdx >= 0) {
              let insertAt = headingIdx + 1
              while (insertAt < lines.length && !/^##\s/.test(lines[insertAt] ?? '') && !/^\[Summary truncated/.test(lines[insertAt] ?? '')) {
                if ((lines[insertAt] ?? '').trim() === '') break
                insertAt++
              }
              lines.splice(insertAt, 0, bullet)
              nextText = lines.join(eol)
            } else {
              nextText = base.trimEnd() + eol + eol + '## ' + targetSection + eol + bullet + eol
            }
          } else {
            const targetSection = sectionTitle || '手动补充'
            const base = existing.trim() ? existing : '# MEMORY.md' + eol
            const lines = base.split(/\r?\n/)
            const headingIdx = lines.findIndex(l => /^#{2,3}\s+/.test(l) && l.replace(/^#{2,3}\s+/, '').trim() === targetSection)
            if (headingIdx >= 0) {
              let insertAt = headingIdx + 1
              while (insertAt < lines.length && !/^#{1,3}\s+/.test(lines[insertAt] ?? '')) {
                if ((lines[insertAt] ?? '').trim() === '') break
                insertAt++
              }
              lines.splice(insertAt, 0, bullet)
              nextText = lines.join(eol)
            } else {
              nextText = base.trimEnd() + eol + eol + '## ' + targetSection + eol + bullet + eol
            }
          }
          if (!nextText.endsWith(eol)) nextText += eol
          await deps.files.commit([{ path: relPath, text: nextText }])
          const content = deps.redact(nextText)
          return {
            path: relPath,
            scope,
            content,
            lines: content.split(/\r?\n/).length,
            bytes: Buffer.byteLength(content, 'utf8'),
            tokens: estimateTokens(content),
          }
        })
        options.onManualEdit?.()
        sendJson(res, 200, { ok: true, ...updated })
        return
      }

      sendJson(res, 404, { error: 'Unknown codex-memory API route.' })
    } catch (error) {
      const status = typeof (error as { status?: number })?.status === 'number'
        ? (error as { status: number }).status
        : 400
      sendJson(res, status, { error: deps.redact(errorText(error)).slice(0, 500) })
    }
  }
}

export function registerWebRoutes(
  ctx: Context,
  deps: Phase1Deps,
  scheduler: Scheduler,
  onManualEdit?: () => void,
): void {
  ctx.inject(['webServer' as never], (hostCtx) => {
    const webServer = hostCtx.get('webServer' as never) as WebServerLike | undefined
    if (!webServer || typeof webServer.register !== 'function') return
    const profileContext = hostCtx.get('profileContext' as never) as ProfileContextLike | undefined
    const isDesktop = profileContext?.name?.toLowerCase() === 'desktop'
    const handler = createMemoryApiHandler(ctx, deps, scheduler, {
      enforceHostGate: !isDesktop,
      requestRejection: (req) => {
        const connection = hostCtx.get('connection' as never) as ConnectionLike | undefined
        return typeof connection?.requestRejection === 'function' ? connection.requestRejection(req) : undefined
      },
      trustedHosts: () => {
        const connection = hostCtx.get('connection' as never) as ConnectionLike | undefined
        return Array.isArray(connection?.trustedHosts) ? connection.trustedHosts : []
      },
      onManualEdit,
    })
    hostCtx.effect(() => webServer.register({ kind: 'prefix', path: API_PREFIX, handler }), 'codex-memory.web-routes')
  })
}
