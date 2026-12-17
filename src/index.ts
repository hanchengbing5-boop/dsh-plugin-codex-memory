import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-session'
import { resolveConfig } from './config.js'
import { errorText, scopesFor } from './types.js'
import { FileStore } from './storage/fs-store.js'
import { StateStore } from './storage/state-store.js'
import { modelClient } from './pipeline/llm-client.js'
import { makeRedactor } from './pipeline/sanitizer.js'
import { Scheduler } from './pipeline/scheduler.js'
import { latestUserQuery, renderDynamicRecall, renderHotMemory, requestWithMemory } from './read-path/prompt-section.js'
import { registerTools } from './read-path/tools.js'
import { registerWebRoutes } from './web/routes.js'

export { Config } from './config.js'
export const name = 'dsh-plugin-codex-memory'
export const inject = ['sessions', 'storageDomain', 'llm', 'tools']

export async function apply(ctx: Context, rawConfig: unknown): Promise<void> {
  const config = resolveConfig(rawConfig)
  const redact = makeRedactor(config.redactSecrets, config.extraRedactionPatterns)
  const report = (error: string) => { if (config.debug) console.warn('[codex-memory] ' + error) }
  const files = await FileStore.open(config.memoryDir)
  const state = await StateStore.open(files, ctx.storageDomain)
  const cancel = new AbortController()
  const model = modelClient(ctx.llm, {
    extract: config.extractModel, consolidate: config.consolidateModel,
  }, config.requestTimeoutMs, redact, cancel.signal)
  const deps = { files, state, config, model, redact }
  const scheduler = new Scheduler(deps, cancel, report)
  ctx.effect(() => async () => { await scheduler.close(); await state.close() }, 'codex-memory.lifecycle')
  await files.locked(() => state.refresh())

  ctx.on('session/created', session => { scheduler.idle(session); scheduler.scan() })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (message.source.kind === 'user') scheduler.busy(agent.session)
  })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') scheduler.busy(session)
    if (event.type === 'turn/end') scheduler.idle(session)
  })
  const pinnedSummaries = new Map<string, string>()
  ctx.on('session/disposed', session => {
    pinnedSummaries.delete(String(session.id))
    scheduler.idle(session, true)
  })
  const agents = ctx.get('agents')
  for (const session of ctx.sessions.list()) {
    if (agents?.get(session.id)?.status !== 'running') scheduler.idle(session)
  }
  const augmented = new WeakSet<object>()
  ctx.on('llm/stream', (request, next) => {
    if (!request.sessionId || request.purpose || augmented.has(request)) return next()
    const session = ctx.sessions.get(request.sessionId)
    if (!session) return next()
    try {
      const visibleScopes = scopesFor(config.scope, session.header.cwd)
      const sid = String(request.sessionId)
      let summary = config.pinSessionSummary ? pinnedSummaries.get(sid) : undefined
      if (!summary) {
        summary = renderHotMemory(files, visibleScopes, config.summaryMaxTokens, redact)
        if (config.pinSessionSummary && summary) pinnedSummaries.set(sid, summary)
      }
      const query = config.dynamicRecallMaxTokens > 0 && config.dynamicRecallLimit > 0
        ? latestUserQuery(request.messages)
        : ''
      const recall = query
        ? renderDynamicRecall(files, visibleScopes, query, config.dynamicRecallMaxTokens, config.dynamicRecallLimit, redact)
        : ''
      const combined = [summary, recall].filter(Boolean).join('\n\n')
      if (!combined) return next()
      // Loop requests are frozen and next() binds the original. Dispatch a detached
      // copy through the public LLM runtime, without dispatching the original request.
      const requestCopy = requestWithMemory(request, combined)
      augmented.add(requestCopy)
      return ctx.llm.stream(requestCopy)
    } catch (error) {
      report(redact(errorText(error)).slice(0, 500))
      return next()
    }
  })
  registerTools(ctx, deps, scheduler)
  registerWebRoutes(ctx, deps, scheduler, () => { pinnedSummaries.clear() })
  if (config.debug) console.info('[codex-memory] active')
}
