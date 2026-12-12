import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { collectSession, makeRedactor, stripInjected } from '../src/pipeline/sanitizer.js'

test('redacts common credentials, URL passwords, private keys and configurable patterns', () => {
  const redact = makeRedactor(true, ['employee-\\d+'])
  const literals = [
    'sk-0123456789abcdef', 'ghp_fakeFakeFakeFakeFake123', 'AKIAABCDEFGHIJKLMNOP',
    'hiddenbearer', 'mysyntheticpass', 'mock-private-contents', 'custom_secret', 'employee-456',
  ]
  const text = [
    ...literals.slice(0, 3), 'Authorization: Bearer ' + literals[3],
    'postgresql://me:' + literals[4] + '@local.invalid/db',
    '-----BEGIN OPENSSH PRIVATE KEY-----\n' + literals[5] + '\n-----END OPENSSH PRIVATE KEY-----',
    '"client_secret": "' + literals[6] + '"', literals[7],
  ].join('\n')
  const output = redact(text)
  for (const literal of literals) assert.ok(!output.includes(literal), literal)
  assert.match(output, /postgresql:\/\/me:\[REDACTED\]@local.invalid/)
  assert.equal(makeRedactor(false)(text), text)
})

test('selects only closed child-owned turns and strips injected, reasoning and memory-tool content', () => {
  const user = (text: string, kind = 'user') => ({ source: { kind }, content: [{ type: 'text', text }] })
  const events = [
    { type: 'user/message', data: user('parent prefix') },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'system/message', data: user('system secret context') },
    { type: 'user/message', data: user('Retain this. <codex_memory_summary>injected echo</codex_memory_summary>') },
    { type: 'user/message', data: user('embedded file', 'runtime-context') },
    { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'private reasoning' }, { type: 'text', text: 'Verified outcome' }] } } },
    { type: 'tool/call', data: { name: 'memory_search', callId: '123', arguments: 'memory args' } },
    { type: 'tool/result', data: { message: { toolCallId: '123', content: [{ type: 'text', text: 'memory output' }] } } },
    { type: 'tool/call', data: { name: 'read', callId: '456', arguments: '{}' } },
    { type: 'tool/result', data: { message: { toolCallId: '456', content: [{ type: 'text', text: 'HEAD' + 'x'.repeat(3000) + 'TAIL' }] } } },
    { type: 'turn/end', data: { turn: 1 } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: user('incomplete turn') },
  ].map((event, seq) => ({ ...event, seq })) as SessionEvent[]
  const session = { inheritedEventCount: 1, seq: events.length, eventAt: (seq: number) => events[seq] } as unknown as Session
  const extracted = collectSession(session, -1, makeRedactor(true))
  assert.equal(extracted.turns, 1)
  assert.equal(extracted.lastSeq, 10)
  assert.match(extracted.text, /Retain this/)
  assert.match(extracted.text, /HEAD.*truncated.*TAIL/)
  assert.doesNotMatch(extracted.text, /parent prefix|injected|system secret|embedded file|private reasoning|memory args|memory output|incomplete turn/)
  assert.equal(collectSession(session, 10, makeRedactor(true)).turns, 0)
  assert.equal(stripInjected('A <agents_md>hidden</agents_md> B'), 'A  B')
})

test('bounds extraction batches without skipping the next unprocessed turn', () => {
  const log = Array.from({ length: 18 }, (_, turn) => [
    { type: 'turn/start', data: { turn } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'turn ' + turn + ' ' + 'x'.repeat(3300) }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done ' + 'y'.repeat(3300) }] } } },
    { type: 'turn/end', data: { turn } },
  ]).flat().map((event, seq) => ({ ...event, seq })) as SessionEvent[]
  const session = { inheritedEventCount: 0, seq: log.length, eventAt: (seq: number) => log[seq] } as unknown as Session
  const first = collectSession(session, -1, makeRedactor(true))
  assert.ok(first.more)
  assert.match(first.text, /turn 0 /)
  const rest = collectSession(session, first.lastSeq, makeRedactor(true))
  assert.match(rest.text, new RegExp('turn ' + first.turns + ' '))
})
