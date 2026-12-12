import assert from 'node:assert/strict'
import { test } from 'node:test'
import { estimateTokens, limitSummary, summarySections } from '../src/utils/tokens.js'
import { validateConsolidation } from '../src/pipeline/phase2-consolidate.js'
import { makeRedactor } from '../src/pipeline/sanitizer.js'
import { hash } from '../src/types.js'
import { summary } from './helpers.js'

const path = 'rollout_summaries/2026-12-12_fixture.md'
const note = '- Use the verified build script. [updated: 2026-12-12] [source: ' + path + '] [confidence: high]'

test('retains the fixed header and sections while meeting the deterministic CJK budget', () => {
  const value = summary('保持标题') + '\n' + Array.from({ length: 40 }, (_, index) => '- ' + index + ' ' + '汉字'.repeat(30)).join('\n')
  const capped = limitSummary(value, 300)
  assert.ok(estimateTokens(capped) <= 300)
  assert.match(capped, /^<!-- version: 1 -->/)
  assert.match(capped, /保持标题/)
  assert.match(capped, /Summary truncated/)
  for (const heading of summarySections) assert.ok(capped.includes('## ' + heading))
})

test('requires provenance and protects old entries and abnormal shrinkage', () => {
  const response = { memory: '## Preferences\n' + note, summary: summary('Use the verified build script'), retired: [] }
  const valid = validateConsolidation(response, '', new Set([path]), 500)
  assert.match(valid.memory, /confidence: high/)
  assert.throws(() => validateConsolidation(response, '', new Set(), 500), /provenance/)
  assert.throws(() => validateConsolidation(response, '## Older\n- This stable rule must be kept.', new Set([path]), 500), /silently remove/)
  assert.throws(() => validateConsolidation({ ...response, memory: response.memory + '\n其余省略' }, '', new Set([path]), 500), /placeholder/)
  const old = '- ' + 'A known old claim. '.repeat(35).trim()
  const retired = [{ id: hash(old).slice(0, 20), reason: 'A new user correction supersedes this obsolete rule.', source: path }]
  assert.throws(() => validateConsolidation({ ...response, retired }, old, new Set([path]), 500), /60%/)
  assert.doesNotThrow(() => validateConsolidation({
    ...response, retired, shrinkReason: 'The long repeated obsolete claim is replaced by the short rule confirmed by the user.',
  }, old, new Set([path]), 500))
})

test('accepts sentence-ending periods and contiguous indented evidence under a validated bullet', () => {
  const memory = '## Preferences\n' + note + '。  \n  - Evidence: the build completed.\n\t* The same command ran in CI.'
  const raw = { memory, summary: summary('Use the verified build script') }
  const result = validateConsolidation(raw, '', new Set([path]), 500)
  assert.match(result.memory, /\[confidence: high\]。/)
  assert.match(result.memory, /\n  - Evidence: the build completed\./)
  assert.match(result.memory, /\n\t\* The same command ran in CI\./)
  const invalid = [
    '  - Orphan evidence\n## Preferences\n' + note,
    '## Preferences\n' + note + '\n\n  - Orphan evidence',
    '## Preferences\n' + note + '\n### Next\n  - Orphan evidence',
    '## Preferences\n' + note + '\nAn unsupported transition.',
    '## Preferences\n' + note + '\n  - Evidence [source: rollout_summaries/unapproved.md]',
  ]
  for (const invalidMemory of invalid) {
    assert.throws(() => validateConsolidation({ ...raw, memory: invalidMemory }, '', new Set([path]), 500), /authorized provenance/)
  }
  assert.throws(() => validateConsolidation({
    ...raw, memory: '## Preferences\n' + note + '\n  - Added evidence under an uncited old source.',
  }, '## Preferences\n' + note, new Set(), 500), /authorized provenance/)
  assert.throws(() => validateConsolidation(raw, '## Preferences\n' + note + '。  \n  - Existing evidence.', new Set([path]), 500),
    /silently remove.*Existing evidence/)
})

test('accepts merged records only when every named source is authorized', () => {
  const second = 'rollout_summaries/second.md'
  const merged = note.replace(path, path + ', ' + second) + '.   '
  const raw = { memory: '## Preferences\n' + merged, summary: summary('Use the verified build script') }
  assert.match(validateConsolidation(raw, '', new Set([path, second]), 500).memory, /second\.md/)
  assert.throws(() => validateConsolidation(raw, '', new Set([path]), 500), /authorized provenance/)
  const malformed = raw.memory.replace(second, '../private.md')
  assert.throws(() => validateConsolidation({ ...raw, memory: malformed }, '', new Set([path, '../private.md']), 500),
    /authorized provenance/)
})

test('reports a redacted, bounded offending line for invalid citations and silently removed records', () => {
  const key = 'sk-syntheticTestKey12345'
  const custom = 'EMP-00401'
  const line = '- Offending text with ' + key + ' and ' + custom + ' ' + '界'.repeat(120) + ' HIDDEN TAIL'
  const redact = makeRedactor(true, ['EMP-\\d+'])
  const response = { memory: '## Preferences\n' + note, summary: summary('Use the verified build script') }
  for (const run of [
    () => validateConsolidation({ ...response, memory: response.memory + '\n' + line }, '', new Set([path]), 500, redact),
    () => validateConsolidation(response, '## Preferences\n' + line, new Set([path]), 500, redact),
  ]) {
    assert.throws(run, (error: unknown) => {
      assert.ok(error instanceof Error)
      const excerpt = /Line [23]: (.*)$/.exec(error.message)?.[1]
      assert.ok(excerpt?.startsWith('- Offending text with [REDACTED KEY] and [REDACTED]'))
      assert.equal(Array.from(excerpt!).length, 120)
      assert.doesNotMatch(error.message, /syntheticTestKey|EMP-00401|HIDDEN TAIL/)
      return true
    })
  }
})
