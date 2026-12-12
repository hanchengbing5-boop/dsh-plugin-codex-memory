import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { resolveConfig } from '../src/config.js'
import { modelClient } from '../src/pipeline/llm-client.js'
import { makeRedactor } from '../src/pipeline/sanitizer.js'

const success: StreamChunk[] = [
  { type: 'text-delta', index: 0, text: '{}' },
  { type: 'finish', reason: { kind: 'stop' } },
]

function fixture(getChunks: (request: GenerateOptions) => StreamChunk[], reasoning?: object) {
  const requests: GenerateOptions[] = []
  const llm = {
    async *stream(request: GenerateOptions) { requests.push(request); yield* getChunks(request) },
    async resolveModelInfo() { return { reasoning } },
  } as unknown as Context['llm']
  return { llm, requests }
}

const signal = () => new AbortController().signal

test('uses RC5 model fallback and stage-specific reasoning and output budgets', async () => {
  const { llm, requests } = fixture(() => success)
  const call = modelClient(llm, {}, 1000, makeRedactor(true), signal())
  await call('extract', 'test', 'content')
  await call('consolidate', 'test', 'content', { provider: 'actual-provider', model: 'chosen-model' })
  assert.deepEqual(requests.map(({ provider, model, maxTokens, reasoningEffort }) => [provider, model, maxTokens, reasoningEffort]), [
    ['deepseek-official', 'deepseek-flash', 8192, 'off'],
    ['actual-provider', 'chosen-model', 24_000, 'low'],
  ])
})

test('validates and forwards explicit reasoning levels', async () => {
  const { llm, requests } = fixture(() => success)
  const config = resolveConfig({ extractModel: { reasoningEffort: 'max' }, consolidateModel: { reasoningEffort: 'off' } })
  assert.throws(() => resolveConfig({ extractModel: { reasoningEffort: 'invalid' } }))
  const call = modelClient(llm, { extract: config.extractModel, consolidate: config.consolidateModel }, 1000, makeRedactor(true), signal())
  await call('extract', 'test', 'content')
  await call('consolidate', 'test', 'content')
  assert.deepEqual(requests.map(request => request.reasoningEffort), ['max', 'off'])
})

test('includes model, finish kind, usage and visible text length in max-tokens diagnostics', async () => {
  const { llm, requests } = fixture(() => [
    { type: 'text-delta', index: 0, text: 'partial' },
    { type: 'usage', usage: { inputTokens: 25, outputTokens: 8192, reasoningTokens: 8100 } },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ])
  await assert.rejects(
    modelClient(llm, {}, 1000, makeRedactor(true), signal())('extract', 'test', 'content'),
    /kind=max-tokens, model=deepseek-flash, outputTokens=8192, reasoningTokens=8100, text\.length=7/,
  )
  assert.equal(requests.length, 1)
})

test('falls back once on unsupported defaults and reports an unsupported explicit setting', async () => {
  const unsupported: StreamChunk[] = [{
    type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'Unsupported' } },
  }]
  const { llm, requests } = fixture(request => request.reasoningEffort === 'off' ? unsupported : success, { efforts: [{ id: 'low' }] })
  const call = modelClient(llm, {}, 1000, makeRedactor(true), signal())
  assert.equal(await call('extract', 'test', 'content'), '{}')
  assert.deepEqual(requests.map(request => request.reasoningEffort), ['off', 'low'])
  const explicit = modelClient(llm, { extract: { reasoningEffort: 'off' } }, 1000, makeRedactor(true), signal())
  await assert.rejects(explicit('extract', 'test', 'content'), /kind=error.*UNSUPPORTED_REASONING_EFFORT/)
  assert.equal(requests.length, 3)
})
