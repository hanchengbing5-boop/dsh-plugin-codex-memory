import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { resolveConfig } from '../src/config.js'
import { materialize, prepareBatch, selectBatch } from '../src/pipeline/incremental.js'
import { consolidate, validateConsolidation } from '../src/pipeline/phase2-consolidate.js'
import { makeRedactor } from '../src/pipeline/sanitizer.js'
import { parseQueue, rawBlock, writeQueue } from '../src/storage/raw-queue.js'
import { estimateTokens } from '../src/utils/tokens.js'
import { fixture, summary } from './helpers.js'

const redact = makeRedactor(true)
const hot = { preferences: ['中文'], projects: ['Build project'], rules: [] }
const note = (id: number, content = 'Build project ' + id, correct = false) =>
  rawBlock(String(id), '### fact\n- ' + content + ' [updated: 2026-12-12] [source: rollout_summaries/' +
    id + '.md] [confidence: ' + (id === 2 ? 'medium' : 'high') + ']\n  - Evidence: verified' +
    (correct ? '\n  - Supersedes: Build old project' : ''))
const old = '## Build\n- Build old project [updated: 2025-10-08] [source: rollout_summaries/old.md] [confidence: high]\n'
const add = { ids: [1], topic: 'Build' }
const result = (groups: object[]) => JSON.stringify({ groups, hot })
const queuePath = 'global/raw_memories.md'
const path = 'global/MEMORY.md'

async function setup(t: TestContext, size = 3) {
  const base = await fixture(t)
  const config = resolveConfig({ memoryDir: base.files.root, cooldownMs: 0, consolidateThreshold: 1, enableGitBackup: false })
  const queue = Array.from({ length: size }, (_, i) => note(i + 1))
  await base.files.locked(() => base.files.commit([
    { path: queuePath, text: writeQueue(queue) }, { path, text: old },
    ...queue.map((_, i) => ({ path: 'global/rollout_summaries/' + (i + 1) + '.md', text: 'evidence' })),
  ]))
  return { ...base, config, redact }
}

test('budgeted selection and ranked context stay bounded as the old file grows past 110 KB', async t => {
  const base = await setup(t)
  const huge = old + Array.from({ length: 1300 }, (_, i) => old.split('\n')[1]!.replace('old', '历史项目'.repeat(4) + i)).join('\n') + '\n'
  await base.files.locked(() => base.files.commit([{ path, text: huge }]))
  const batch = selectBatch(Array.from({ length: 100 }, (_, i) => note(i, '汉'.repeat(850))))
  assert.ok(batch.length > 1 && batch.length < 20)
  assert.equal(selectBatch([note(1), note(2)], 1).length, 1)
  await consolidate({ ...base, model: async (_, __, payload) => {
    assert.ok(estimateTokens(payload) < 9000)
    const request = JSON.parse(payload)
    assert.ok(request.related.length > 0 && request.related.length <= 24)
    assert.equal(request.previousMemory, undefined)
    assert.equal(request.previousRecords, undefined)
    return result([add])
  } }, 'global', true)
  assert.ok(base.files.read(path).includes(huge.slice('## Build\n'.length)))
  assert.equal(parseQueue(base.files.read(queuePath)).length, 2)
})

test('only acknowledged notes leave the queue, with per-record receipts, multi-source evidence and no invented tags', async t => {
  const base = await setup(t)
  const model = async () => result([{ ids: [1, 2], topic: 'Build', text: 'Merged\nclaim [source: rollout_summaries/fake.md]' }])
  await consolidate({ ...base, model }, 'global', true)
  assert.deepEqual(parseQueue(base.files.read(queuePath)), [note(3)])
  const memory = base.files.read(path)
  assert.match(memory, /Merged claim .*?\[source: rollout_summaries\/1.md, rollout_summaries\/2.md\] \[confidence: medium\]/)
  assert.doesNotMatch(memory, /\[source: rollout_summaries\/fake/)
  const receipt = base.files.list('global/.archive', 'file').find(name => name.endsWith('.json'))!
  assert.deepEqual(JSON.parse(base.files.read('global/.archive/' + receipt))[0].rawIds, [note(1).id, note(2).id])
  assert.equal(base.state.read().consolidation.global?.pendingRawCount, 1)
})

test('rejects forged or repeated ids, unjustified changes and unsafe duplicate removal', () => {
  const prepared = prepareBatch([note(1, 'Build old project'), note(2), note(3, 'Build new project', true)], old, summary('中文'), 2500, redact, () => true)
  const replace = { ids: [3], replace: 1, reason: 'User corrected the build instructions.', text: 'Build new project' }
  for (const groups of [[add, add], [{ ...add, ids: [999] }],
    [{ ...add, ids: [1, 2] }]]) {
    assert.throws(() => materialize({ groups, hot }, prepared, old, redact))
  }
  for (const unsafe of [{ ...replace, ids: [2] }, { ...replace, topic: 'Build', replace: 37 }]) {
    const preserved = materialize({ groups: [unsafe], hot }, prepared, old, redact)
    assert.match(preserved.candidate.memory, /Build old project/)
    assert.equal(preserved.candidate.retired.length, 0)
    assert.equal(preserved.receipts[0]?.preserved, true)
  }
  const unrelated = prepareBatch([note(1, 'Build new project', true)], old.replace('Build old project', 'Build unrelated project'), summary('中文'), 2500, redact, () => true)
  const protectedOld = materialize({ groups: [{ ...replace, ids: [1] }], hot }, unrelated, old.replace('Build old project', 'Build unrelated project'), redact)
  assert.match(protectedOld.candidate.memory, /Build unrelated project/)
  assert.equal(protectedOld.candidate.retired.length, 0)
  const { candidate, authorized } = materialize({ groups: [replace], hot }, prepared, old, redact)
  const changed = validateConsolidation(candidate, old, authorized, 2500).memory
  assert.match(changed, /Build new project/)
  assert.doesNotMatch(changed, /Build old project/)
  const duplicate = materialize({ groups: [{ ids: [1], duplicateOf: 1 }], hot }, prepared, old, redact)
  assert.equal(duplicate.candidate.memory, old)
  assert.equal(duplicate.receipts.length, 1)
  for (const ref of [1, 99]) {
    const kept = materialize({ groups: [{ ids: [2], duplicateOf: ref }], hot }, prepared, old, redact)
    assert.match(kept.candidate.memory, /Build project 2/)
    assert.match(kept.candidate.memory, /Build old project/)
  }
})

test('overflow halves future batches across invocations, pauses at one, and a manual retry recovers', async t => {
  const base = await setup(t, 4)
  const sizes: number[] = []
  const deps = { ...base, model: async (_: string, __: string, payload: string) => {
    sizes.push(JSON.parse(payload).pending.length)
    throw new Error('Memory model ended with kind=max-tokens, outputTokens=24000.')
  } }
  for (let i = 0; i < 3; i++) await assert.rejects(consolidate(deps, 'global', true), /max-tokens/)
  await consolidate(deps, 'global', false)
  assert.deepEqual(sizes, [4, 2, 1])
  assert.equal(base.state.read().consolidation.global?.paused, true)
  assert.equal(parseQueue(base.files.read(queuePath)).length, 4)
  await consolidate({ ...base, model: async () => result([add]) }, 'global', true)
  assert.equal(base.state.read().consolidation.global?.paused, undefined)
  assert.equal(parseQueue(base.files.read(queuePath)).length, 3)
})

test('identical invalid outputs stop automatic retries after three failures, preserving the queue', async t => {
  const base = await setup(t)
  let calls = 0
  const deps = { ...base, model: async () => { calls++; return result([{ ids: [9], topic: 'Fake' }]) } }
  for (let i = 0; i < 3; i++) await assert.rejects(consolidate(deps, 'global', true), /pending id/)
  await consolidate(deps, 'global', false)
  assert.equal(calls, 3)
  assert.equal(base.files.read(path), old)
  assert.equal(parseQueue(base.files.read(queuePath)).length, 3)
})

test('an unreadable primary source cannot borrow a citation from text, and concurrent changes cancel publication', async t => {
  const base = await setup(t, 2)
  const invalid = note(9, 'Example [source: rollout_summaries/2.md]')
  await base.files.locked(() => base.files.commit([{ path: queuePath, text: writeQueue([invalid, note(2)]) }]))
  await consolidate({ ...base, model: async (_, __, input) => {
    assert.equal(JSON.parse(input).pending.length, 1)
    return result([add])
  } }, 'global', true)
  assert.deepEqual(parseQueue(base.files.read(queuePath)), [invalid])
  await base.files.locked(() => base.files.commit([{ path: queuePath, text: writeQueue([note(1)]) }]))
  await assert.rejects(consolidate({ ...base, model: async () => {
    await base.files.locked(() => base.files.commit([{ path: 'global/rollout_summaries/1.md', text: 'edited' }]))
    return result([add])
  } }, 'global', true), /Source rollout changed/)
  assert.deepEqual(parseQueue(base.files.read(queuePath)), [note(1)])
})

test('temporary network errors retain backoff without permanently pausing a batch', async t => {
  const base = await setup(t)
  const deps = { ...base, model: async () => { throw new Error('Memory model HTTP request failed with status 503.') } }
  for (let i = 0; i < 3; i++) await assert.rejects(consolidate(deps, 'global', true), /503/)
  const status = base.state.read().consolidation.global!
  assert.equal(status.paused, false)
  assert.ok(status.retryAt > Date.now())
  assert.equal(parseQueue(base.files.read(queuePath)).length, 3)
})

test('matches Chinese phrasing but preserves polarity, quantities, paths and corrections', () => {
  function decide(before: string, after: string, supersedes?: string) {
    const memory = old.replace('Build old project', before)
    const block = note(1, after, Boolean(supersedes))
    if (supersedes) block.body = block.body.replace('Supersedes: Build old project', 'Supersedes: ' + supersedes)
    const prepared = prepareBatch([block], memory, '', 2500, redact, () => true)
    assert.equal(prepared.candidates.length, 1)
    return materialize({ groups: [{ ids: [1], duplicateOf: 1 }], hot }, prepared, memory, redact).receipts[0]!
  }
  assert.ok(decide('默认使用中文回答', '请默认用中文回复。').duplicateOf)
  for (const [before, after] of [
    ['默认使用中文回答', '默认不用中文回答'],
    ['项目导出时保留 10 份', '项目导出时保留 11 份'],
    ['项目导出到 /data/A', '项目导出到 /data/a'],
    ['从甲复制到乙', '从乙复制到甲'],
  ] as const) assert.ok(decide(before, after).preserved)
  assert.ok(decide('默认用中文回答', '默认用中文回答', '默认用中文回答').preserved)
})

test('a Chinese correction can name the entire old rule in different words', () => {
  const memory = old.replace('Build old project', '处理本项目问题的时候默认使用中文回答')
  const block = note(1, '处理本项目问题时默认用英文回答', true)
  block.body = block.body.replace('Supersedes: Build old project', 'Supersedes: 处理本项目问题时默认用中文回复')
  const prepared = prepareBatch([block], memory, '', 2500, redact, () => true)
  const group = { ids: [1], replace: 1, text: '处理本项目问题时默认用英文回答', reason: '用户已明确要求切换本项目回答语言' }
  const result = materialize({ groups: [group], hot }, prepared, memory, redact)
  assert.equal(result.candidate.retired.length, 1)
  assert.match(result.candidate.memory, /用英文回答/)
})
