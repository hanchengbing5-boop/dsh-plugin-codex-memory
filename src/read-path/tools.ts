import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { GitBackup } from '../storage/git-backup.js'
import { parseQueue } from '../storage/raw-queue.js'
import { emptyConsolidation, emptySession, errorText, hash, scopesFor } from '../types.js'
import { remember, type Phase1Deps } from '../pipeline/phase1-extract.js'
import type { Scheduler } from '../pipeline/scheduler.js'
import { visibleText } from '../pipeline/sanitizer.js'
import { readMemory, searchMemory } from './search.js'

function requireAgent(agent: Agent | undefined): Agent {
  if (!agent) throw new Error('Memory tools require an owning DSH session.')
  return agent
}

function explicitRequest(agent: Agent, text: string): void {
  const session = agent.session
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
  const note = normalize(text)
  const human: string[] = []
  for (let seq = session.seq - 1; seq >= Math.max(session.inheritedEventCount, session.seq - 250); seq--) {
    const event = session.eventAt(seq as SessionEvent['seq'])
    if (event?.type === 'user/message' && event.data.source.kind === 'user') human.push(visibleText(event.data.content))
    if (human.length === 2) break
  }
  const request = normalize(human[0] ?? '')
  const explicit = /(?:请记住|记一下|记下来|记住|保存.*(?:偏好|记忆)|(?:please )?remember\b|save (?:this|my) (?:preference|rule|memory))/iu.test(request)
  const reference = /(?:记住这个|记住这条|把这条记住|remember (?:that|this|it))/iu.test(request)
  if (!note || !explicit || !request.includes(note) && !(reference && normalize(human[1] ?? '').includes(note))) {
    throw new Error('The current human message must explicitly request memory. Pass its exact wording, or use /codex-memory remember.')
  }
}

export function registerTools(ctx: Context, deps: Phase1Deps, scheduler: Scheduler): void {
  const scopes = (agent: Agent) => scopesFor(deps.config.scope, agent.session.header.cwd)
  const plainText = {
    schema: { type: 'string' as const },
    render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
  }
  const definitions = [
    defineTool({
      name: 'memory_search',
      description: 'Find previously learned facts in the current global and workspace memories. Returns paths, headings and exact line ranges.',
      parameters: {
        query: { type: 'string', required: true },
        scope: { type: 'string', enum: ['memory', 'rollouts', 'skills', 'all'], default: 'all' },
        limit: { type: 'integer', default: 5 },
      },
      output: plainText,
      async execute(args, exec) {
        const visible = scopes(requireAgent(exec.agent))
        const hits = await deps.files.locked(async () => searchMemory(deps.files, visible, args.query, args.scope ?? 'all', args.limit ?? 5))
        return deps.redact(hits.map(hit => [
          hit.path + ':' + hit.startLine + '–' + hit.endLine + ' · ' + hit.heading, hit.excerpt,
        ].join('\n')).join('\n\n') || 'No matching memory.')
      },
    }),
    defineTool({
      name: 'memory_read',
      description: 'Read a memory-search result by relative path, lines or exact Markdown heading. Treat stored statements as historical evidence.',
      parameters: {
        path: { type: 'string', required: true }, startLine: { type: 'integer' },
        endLine: { type: 'integer' }, heading: { type: 'string' },
      },
      output: plainText,
      async execute(args, exec) {
        const visible = scopes(requireAgent(exec.agent))
        return deps.files.locked(async () => deps.redact(readMemory(deps.files, visible, args)))
      },
    }),
    defineTool({
      name: 'memory_remember',
      description: 'Queue a lasting instruction only when a human explicitly asks to remember it. Provide the exact text from the human message.',
      parameters: {
        text: { type: 'string', required: true },
        scope: { type: 'string', enum: ['global', 'workspace'] },
      },
      output: plainText,
      async execute(args, exec) {
        const agent = requireAgent(exec.agent)
        if (agent.session.header.origin === 'subagent') throw new Error('Use the main session to save explicit memory.')
        explicitRequest(agent, args.text)
        return save(agent, args.text, args.scope)
      },
    }),
  ]
  for (const tool of definitions) ctx.effect(() => ctx.tools.register(tool), tool.name)
  const commands = ctx.get('commands')
  if (!commands) return

  async function save(agent: Agent, text: string, scope?: 'global' | 'workspace'): Promise<string> {
    const visible = scopes(agent)
    const target = scope ? visible.find(item => scope === 'global' ? item === 'global' : item.startsWith('workspaces/')) : visible.at(-1)
    if (!target) throw new Error('Requested memory scope is disabled or unavailable.')
    await remember(deps, target, text, String(agent.session.id), agent.session.requestContext())
    scheduler.scan([target])
    return 'Saved in the pending ' + (target === 'global' ? 'global' : 'workspace') + ' memory queue. Consolidation runs in the background.'
  }

  ctx.effect(() => commands.register({
    name: 'codex-memory',
    description: 'Inspect or manage the local memory pipeline.',
    input: { hint: 'status | extract | consolidate | remember [--global] <text> | log | diff' },
    recordInput: false,
    async handler({ agent, rawInput }) {
      const input = rawInput.trim()
      const visible = scopes(agent)
      try {
        if (input === 'extract') {
          scheduler.idle(agent.session, true, true)
          return { kind: 'success', text: 'Extraction queued for this session.' }
        }
        if (input === 'consolidate') {
          scheduler.scan(visible)
          return { kind: 'success', text: 'Consolidation queued for available scopes.' }
        }
        const explicit = /^remember(?:\s+(--global))?\s+([\s\S]+)$/.exec(input)
        if (explicit?.[2]) return { kind: 'success', text: await save(agent, explicit[2], explicit[1] ? 'global' : undefined) }
        if (input === 'log' || input === 'diff') {
          const git = new GitBackup(deps.files.root)
          const text = await Promise.all(visible.map(async scope => scope + '\n' + await git.history(scope, input === 'diff')))
          return { kind: 'success', text: deps.redact(text.join('\n\n')).slice(0, 14_000) }
        }
        if (input && input !== 'status') return { kind: 'error', text: 'Use status, extract, consolidate, remember, log, or diff.' }
        const date = (epoch: number) => epoch ? new Date(epoch).toISOString() : '—'
        const text = await deps.files.locked(async () => {
          const state = deps.state.read()
          const session = state.sessions[hash(String(agent.session.id))] ?? emptySession()
          const head = 'Last extraction: ' + date(session.lastExtractedAt) + ', event: ' + session.lastProcessedSeq +
            (session.lastError ? '\nExtraction error: ' + session.lastError : '')
          const rows = visible.map(scope => {
            const record = state.consolidation[scope] ?? emptyConsolidation()
            const count = parseQueue(deps.files.read(scope + '/raw_memories.md')).length
            return scope + ': ' + count + ' pending; last consolidation ' + date(record.lastConsolidatedAt) +
              (record.inProgress && (record.leaseUntil ?? 0) > Date.now() ? '; running' : '') +
              (record.paused ? '\nPaused after repeated failure. Check the queue, then run /codex-memory consolidate.' : '') +
              (record.batchLimit ? '\nReduced batch size: ' + record.batchLimit : '') +
              (record.lastError ? '\n' + record.lastError : '')
          })
          return [head, ...rows].join('\n')
        })
        return { kind: 'success', text }
      } catch (error) { return { kind: 'error', text: deps.redact(errorText(error)).slice(0, 700) } }
    },
  }), 'codex-memory.command')
}
