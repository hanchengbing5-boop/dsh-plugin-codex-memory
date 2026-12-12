import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { resolveConfig } from '../src/config.js'
import { modelClient, type InvokeModel } from '../src/pipeline/llm-client.js'
import { extractSession, remember } from '../src/pipeline/phase1-extract.js'
import { consolidate, snapshotGit } from '../src/pipeline/phase2-consolidate.js'
import { makeRedactor } from '../src/pipeline/sanitizer.js'
import { renderHotMemory, requestWithMemory } from '../src/read-path/prompt-section.js'
import { GitBackup } from '../src/storage/git-backup.js'
import { parseQueue } from '../src/storage/raw-queue.js'
import { hash, scopesFor } from '../src/types.js'
import { fixture, summary } from './helpers.js'

const learned = '默认使用简洁的中文回答'
const project = 'Build with pnpm after selecting the correct workspace.'
const openTurn = { type: 'turn/start', data: {} }
const endTurn = { type: 'turn/end', data: {} }
const userText = (text: string) => ({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
const reply = (text: string) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })

function session(cwd: string): Session {
  const events = [openTurn, userText(learned + ' sk-fakeSecretForRedaction1234'), reply('Confirmed.'), endTurn,
    openTurn, userText(project), reply('Build completed.'), endTurn].map((event, seq) => ({ ...event, seq })) as SessionEvent[]
  return {
    id: 'session-pipeline', header: { cwd }, inheritedEventCount: 0, seq: events.length,
    eventAt: (seq: number) => events[seq],
    requestContext: () => ({ provider: 'configured-provider', model: 'configured-model' }),
  } as unknown as Session
}

function phase1Response() {
  return JSON.stringify({
    skip: false, slug: 'verified-setup', title: 'Verified setup', summary: 'A workflow was validated.',
    lessons: [
      { category: 'preference', content: learned, evidence: 'User explicitly requested Chinese.', confidence: 'high', global: true },
      { category: 'project', content: project, evidence: 'Build completed successfully.', confidence: 'high' },
    ],
    reusableSkillCandidate: { name: 'verified-build', description: 'Build the workspace', steps: ['Select fixture.', 'Run pnpm build.'] },
  })
}

function phase2Response(input: string) {
  assert.equal(JSON.parse(input).pending[0].id, 1)
  return JSON.stringify({ groups: [{ ids: [1], topic: 'Preferences' }], hot: { preferences: [learned], projects: [], rules: [] } })
}

test('phase 1 → phase 2 → request-only memory persists idempotently and snapshots in its Git repository', async test => {
  const base = await fixture(test)
  const config = resolveConfig({ memoryDir: base.files.root, consolidateThreshold: 1 })
  const redact = makeRedactor(true)
  let extractions = 0
  const model: InvokeModel = async (stage, _system, input, route) => {
    assert.equal(route?.provider, 'configured-provider')
    assert.doesNotMatch(input, /fakeSecretForRedaction1234/)
    if (stage === 'extract') { extractions++; return phase1Response() }
    return phase2Response(input)
  }
  const deps = { ...base, config, model, redact }
  const active = session(base.files.root)
  await extractSession(deps, active, false, () => true)
  await extractSession(deps, active, false, () => true)
  assert.equal(extractions, 1)
  const scope = scopesFor('workspace', active.header.cwd)[0]!
  assert.equal(parseQueue(base.files.read(scope + '/raw_memories.md')).length, 2)
  assert.equal(parseQueue(base.files.read('global/raw_memories.md')).length, 1)
  assert.doesNotMatch(base.files.read('global/raw_memories.md'), /pnpm/)
  assert.match(base.files.read(scope + '/skills/verified-build/SKILL.md'), /Run pnpm build/)
  await consolidate(deps, 'global', false)
  assert.equal(parseQueue(base.files.read('global/raw_memories.md')).length, 0)
  assert.equal(base.files.list('global/.archive', 'file').length, 2)
  const memory = renderHotMemory(base.files, ['global', scope], 2500, redact)
  assert.match(memory, /<codex_memory_summary>/)
  assert.match(memory, /默认使用简洁的中文回答/)
  const request: { system?: string } = Object.freeze({ system: 'existing' })
  const augmented = requestWithMemory(request, memory)
  assert.match(augmented.system!, /existing\n\n<codex_memory_summary>/)
  assert.equal(request.system, 'existing')
  await snapshotGit(deps, 'global')
  assert.match(await new GitBackup(base.files.root).history('global', false), /consolidate 1 raw memories/)
  assert.equal(base.state.read().consolidation.global?.gitPending, undefined)
})

test('a late explicit write survives an in-flight phase 2 and a rejected result leaves the queue intact', async test => {
  const base = await fixture(test)
  const config = resolveConfig({ memoryDir: base.files.root, consolidateThreshold: 1, enableGitBackup: false })
  const redact = makeRedactor(true)
  let waitForModel!: () => void
  let releaseModel!: () => void
  const started = new Promise<void>(resolve => { waitForModel = resolve })
  const released = new Promise<void>(resolve => { releaseModel = resolve })
  const model: InvokeModel = async (_stage, _system, input) => { waitForModel(); await released; return phase2Response(input) }
  const deps = { ...base, config, redact, model }
  await remember(deps, 'global', learned, 'one')
  const inFlight = consolidate(deps, 'global', true)
  await started
  await remember(deps, 'global', 'Preserve my later entry.', 'two')
  releaseModel()
  await inFlight
  assert.match(base.files.read('global/raw_memories.md'), /later entry/)
  await assert.rejects(consolidate({ ...deps, model: async () => '{"memory":"...","summary":"..."}' }, 'global', true))
  assert.match(base.files.read('global/raw_memories.md'), /later entry/)
  assert.match(base.files.read('global/MEMORY.md'), /默认使用简洁的中文回答/)
  assert.ok(base.state.read().consolidation.global?.retryAt)
})

test('recovers a partially published journal and rejects intervening human edits', async test => {
  const { files } = await fixture(test)
  await mkdir(join(files.root, '.internal'))
  await files.locked(() => files.commit([{ path: 'global/MEMORY.md', text: 'before' }]))
  const journal = join(files.root, '.internal', 'pending.json')
  const entries = [
    { path: 'global/MEMORY.md', before: hash('before'), text: 'after' },
    { path: 'global/memory_summary.md', before: hash(''), text: summary(learned) },
  ]
  await writeFile(journal, JSON.stringify(entries))
  await writeFile(join(files.root, 'global', 'MEMORY.md'), 'after')
  assert.equal(files.summary('global/memory_summary.md'), '')
  await files.locked(async () => assert.match(files.read('global/memory_summary.md'), /默认使用简洁的中文回答/))
  await writeFile(journal, JSON.stringify(entries))
  await writeFile(join(files.root, 'global', 'MEMORY.md'), 'manual edit')
  await assert.rejects(files.locked(async () => undefined), /edited during an interrupted/)
  assert.equal(files.read('global/MEMORY.md'), 'manual edit')
})

test('uses the explicitly configured OpenAI-compatible HTTP route on localhost', async test => {
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    assert.equal(request.url, '/v1/chat/completions')
    const payload = JSON.parse(body)
    assert.equal(payload.model, 'local-fixture')
    assert.equal(payload.messages[0].role, 'system')
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"skip":true}' } }] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  test.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const call = modelClient({} as Context['llm'], {
    extract: { baseURL: 'http://127.0.0.1:' + address.port + '/v1', model: 'local-fixture' },
  }, 1500, makeRedactor(true), new AbortController().signal)
  assert.equal(await call('extract', 'extract', 'synthetic user data'), '{"skip":true}')
})
