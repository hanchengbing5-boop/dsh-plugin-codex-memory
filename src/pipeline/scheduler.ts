import type { Session } from '@deepseek-ai/dsh-session'
import { emptySession, errorText, hash, isScope } from '../types.js'
import { extractSession, type Phase1Deps } from './phase1-extract.js'
import { consolidate, retryDelay, snapshotGit } from './phase2-consolidate.js'

type Entry = { session: Session; timer?: NodeJS.Timeout; force: boolean }

export class Scheduler {
  private readonly waiting = new Map<string, Entry>()
  private readonly forcedScopes = new Set<string>()
  private tail = Promise.resolve()
  private scanQueued = false
  private closed = false
  private readonly tick: NodeJS.Timeout

  constructor(
    private readonly deps: Phase1Deps,
    private readonly cancel: AbortController,
    private readonly report: (message: string) => void,
  ) {
    const interval = Math.max(100, Math.min(30_000, deps.config.maxConsolidateIntervalMs / 4, deps.config.cooldownMs || 30_000))
    this.tick = setInterval(() => this.scan(), interval)
    this.tick.unref()
    this.scan()
  }

  private enqueue(task: () => Promise<void>): void {
    if (this.closed) return
    this.tail = this.tail.then(async () => {
      if (!this.closed) await task()
    }).catch(error => this.report(this.deps.redact(errorText(error)).slice(0, 500)))
  }

  busy(session: Session): void {
    const entry = this.waiting.get(session.id)
    if (!entry) return
    clearTimeout(entry.timer)
    this.waiting.delete(session.id)
  }

  idle(session: Session, immediate = false, force = false): void {
    if (this.closed || session.header.origin === 'subagent') return
    const pending = this.waiting.get(session.id)
    this.busy(session)
    const entry = { session, force: force || Boolean(pending?.force) }
    this.waiting.set(session.id, entry)
    this.schedule(entry, immediate ? 0 : this.deps.config.idleDelayMs)
  }

  private schedule(entry: Entry, delay: number): void {
    entry.timer = setTimeout(() => this.enqueue(() => this.extract(entry)), Math.max(0, delay))
    entry.timer.unref()
  }

  private async extract(entry: Entry): Promise<void> {
    const eligible = () => !this.closed && this.waiting.get(entry.session.id) === entry
    if (!eligible()) return
    let retryAt = 0
    try {
      retryAt = await extractSession(this.deps, entry.session, entry.force, eligible)
    } catch (error) {
      if (!eligible()) return
      const key = hash(String(entry.session.id))
      const message = this.deps.redact(errorText(error)).slice(0, 500)
      this.report(message)
      await this.deps.files.locked(async () => {
        const state = this.deps.state.read()
        const previous = state.sessions[key] ?? emptySession()
        const failCount = previous.failCount + 1
        retryAt = Date.now() + retryDelay(failCount)
        state.sessions[key] = { ...previous, retryAt, failCount, lastError: message }
        await this.deps.state.commit(state)
      })
      entry.force = false
    } finally { this.scan() }
    if (!eligible()) return
    if (retryAt) this.schedule(entry, retryAt - Date.now())
    else this.waiting.delete(entry.session.id)
  }

  scan(force: readonly string[] = []): void {
    for (const scope of force) if (isScope(scope)) this.forcedScopes.add(scope)
    if (this.scanQueued || this.closed) return
    this.scanQueued = true
    this.enqueue(async () => {
      try {
        const forced = new Set(this.forcedScopes)
        this.forcedScopes.clear()
        const scopes = await this.deps.files.locked(async () =>
          new Set([
            'global',
            ...this.deps.files.list('workspaces', 'directory').map(name => 'workspaces/' + name),
            ...Object.keys(this.deps.state.read().consolidation),
            ...forced,
          ]))
        for (const scope of scopes) {
          if (this.closed || !isScope(scope)) continue
          if (this.deps.config.scope === 'global' && scope !== 'global') continue
          if (this.deps.config.scope === 'workspace' && scope === 'global') continue
          try {
            await consolidate(this.deps, scope, forced.has(scope))
            if (!this.closed) await snapshotGit(this.deps, scope)
          } catch (error) { this.report(this.deps.redact(errorText(error)).slice(0, 500)) }
        }
      } finally {
        this.scanQueued = false
        if (this.forcedScopes.size) this.scan()
      }
    })
  }

  async close(): Promise<void> {
    this.closed = true
    this.cancel.abort(new Error('Memory plugin is closing.'))
    clearInterval(this.tick)
    for (const entry of this.waiting.values()) clearTimeout(entry.timer)
    this.waiting.clear()
    await this.tail
  }
}
