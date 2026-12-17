import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'codex-memory-runtime-probe'
export const inject = ['agents', 'sessions', 'agentDefaultModel', 'tools', 'storageDomain']

export function apply(ctx) {
  const exit = ctx.get('appExit')
  void probe(ctx).then(() => exit(0), error => {
    console.error(error)
    exit(1)
  })
}

async function probe(ctx) {
  const directory = process.env.DSH_MEMORY_PROBE_DIR
  const marker = process.env.DSH_MEMORY_PROBE_MARKER
  const live = process.env.DSH_MEMORY_LIVE === '1'
  const waitFor = async (label, call) => {
    for (let attempt = 0; attempt < (live ? 2200 : 160); attempt++) {
      const value = await call()
      if (value) return value
      await setTimeout(35)
    }
    throw new Error(label + ' was not observed.')
  }
  await waitFor('Memory tool registration', () => {
    try {
      return Boolean(ctx.tools.get?.('memory_remember')) || Boolean(ctx.tools.schemas?.().some(tool => tool.name === 'memory_remember'))
    } catch { return false }
  })
  assert.ok(ctx.storageDomain.get('codex_memory_state'))
  const start = async suffix => (await ctx.agents.create({
    sessionId: 'session-memory-probe-' + suffix, meta: { cwd: process.cwd() },
    agentOptions: live
      ? { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' }
      : ctx.agentDefaultModel.currentSelection(),
  })).agent
  const turn = async (agent, text) => {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    const terminal = [...agent.session.snapshotEvents()].reverse().find(event => event.type === 'turn/end')
    assert.equal(terminal?.data.reason.kind, 'completed', JSON.stringify(terminal))
  }
  const first = await start('first')
  assert.ok(ctx.get('commands')?.list(first).some(command => command.name === 'codex-memory'))
  await turn(first, 'Long-term preference across all workspaces: use the synthetic run label ' + marker + ' when I request my run label. Please respond only with Acknowledged.')
  await turn(first, 'This is an explicit long-term preference across conversations. Please respond only with Acknowledged.')
  if (live) {
    await waitFor('Real-model extraction to Markdown', async () => {
      try {
        const scoped = join(directory, 'global')
        const raw = await readFile(join(scoped, 'raw_memories.md'), 'utf8')
        const rollouts = await readdir(join(scoped, 'rollout_summaries'))
        return raw.includes(marker) && rollouts.some(name => name.endsWith('.md'))
      } catch (error) { if (error.code !== 'ENOENT') throw error }
    })
    console.log('Live DeepSeek flash extraction produced a rollout and pending Markdown.')
    return
  }
  await waitFor('Consolidated summary', async () => {
    try { return (await readFile(join(directory, 'global', 'memory_summary.md'), 'utf8')).includes(marker) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  })
  const second = await start('second')
  await turn(second, 'What preference did I ask you to retain across chats?')
  for (const agent of [first, second]) {
    await ctx.sessions.flush(agent.session)
    assert.doesNotMatch(JSON.stringify(agent.session.snapshotEvents()), /codex_memory_summary/)
  }
  const active = ctx.storageDomain.get('codex_memory_state').table('roots')
  const [root] = [...active.entries()]
  assert.equal(root[1].consolidation.global.pendingRawCount, 0)
  console.log('DSH session events are clean, with both phases and private state verified.')
}
