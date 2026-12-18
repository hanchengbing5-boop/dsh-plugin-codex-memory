import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import type { Context } from '@deepseek-ai/cordis'
import { resolveConfig } from '../src/config.js'
import { makeRedactor } from '../src/pipeline/sanitizer.js'
import type { Scheduler } from '../src/pipeline/scheduler.js'
import { createMemoryApiHandler } from '../src/web/routes.js'
import { latestUserQuery, renderDynamicRecall, renderHotMemory, requestWithMemory } from '../src/read-path/prompt-section.js'
import { estimateTokens, stripProvenanceTags } from '../src/utils/tokens.js'
import { fixture, summary } from './helpers.js'

test('web routes expose overview, file read, search, actions, and enforce security boundaries', async t => {
  const { files, state } = await fixture(t)
  const config = resolveConfig({ memoryDir: files.root, scope: 'both', enableGitBackup: false })
  const redact = makeRedactor(true, [])
  const deps = { files, state, config, redact, model: async () => '{}' }

  await files.locked(async () => {
    await files.commit([
      { path: 'global/memory_summary.md', text: summary('默认使用中文交流。') },
      {
        path: 'global/MEMORY.md',
        text: '# MEMORY.md\n\n## Preferences\n- 默认使用中文交流，禁止泄露 sk-0123456789abcdefghij [updated: 2026-12-12] [source: rollout_summaries/2026-12-12_a.md] [confidence: high]\n',
      },
      { path: 'global/rollout_summaries/2026-12-12_a.md', text: '# Session A\n\n用户确认长期使用中文。\n' },
    ])
  })

  const extracted: string[] = []
  const scanned: string[][] = []
  const fakeSession = {
    id: 'sess-1',
    seq: 42,
    header: { cwd: files.root, origin: 'user' },
    requestContext: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
  }
  const fakeCtx = {
    sessions: { list: () => [fakeSession] },
  } as unknown as Context
  const fakeScheduler = {
    idle: (session: { id: string }) => { extracted.push(session.id) },
    scan: (scopes?: string[]) => { scanned.push(scopes ?? []) },
  } as unknown as Scheduler

  let rejectStatus: number | undefined
  const handler = createMemoryApiHandler(fakeCtx, deps, fakeScheduler, {
    enforceHostGate: true,
    requestRejection: () => rejectStatus,
    trustedHosts: () => [],
  })

  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port

  // 1. Overview
  const overviewRes = await fetch(base + '/dsh-codex-memory/overview')
  assert.equal(overviewRes.status, 200)
  const overview = await overviewRes.json() as {
    mode: { scope: string; summaryMaxTokens: number }
    totals: { manuals: number; summaries: number; rollouts: number }
    sessions: Array<{ id: string; active: boolean; currentSeq: number }>
    scopes: Array<{ id: string; files: { memory: { path: string } | null } }>
  }
  assert.equal(overview.mode.scope, 'both')
  assert.equal(overview.mode.summaryMaxTokens, 900)
  assert.equal(overview.totals.manuals, 1)
  assert.equal(overview.totals.summaries, 1)
  assert.equal(overview.totals.rollouts, 1)
  assert.equal(overview.sessions[0]?.id, 'sess-1')
  assert.equal(overview.sessions[0]?.active, true)
  assert.equal(overview.sessions[0]?.currentSeq, 42)
  assert.ok(overview.scopes.some(s => s.id === 'global' && s.files.memory?.path === 'global/MEMORY.md'))

  // 2. File read + secret redaction + path traversal rejection
  const fileRes = await fetch(base + '/dsh-codex-memory/file?path=' + encodeURIComponent('global/MEMORY.md'))
  assert.equal(fileRes.status, 200)
  const fileData = await fileRes.json() as { content: string; lines: number }
  assert.ok(fileData.content.includes('默认使用中文交流'))
  assert.ok(!fileData.content.includes('sk-0123456789abcdefghij'))

  const blockedInternal = await fetch(base + '/dsh-codex-memory/file?path=' + encodeURIComponent('.internal/state.json'))
  assert.equal(blockedInternal.status, 400)
  const blockedTraversal = await fetch(base + '/dsh-codex-memory/file?path=' + encodeURIComponent('../package.json'))
  assert.equal(blockedTraversal.status, 400)

  // 3. Search
  const searchRes = await fetch(base + '/dsh-codex-memory/search?q=' + encodeURIComponent('中文'))
  assert.equal(searchRes.status, 200)
  const searchData = await searchRes.json() as { hits: Array<{ path: string; startLine: number }> }
  assert.ok(searchData.hits.length >= 1)
  assert.ok(searchData.hits.some(h => h.path === 'global/MEMORY.md'))

  // 4. Actions: extract, consolidate, remember
  const extractRes = await fetch(base + '/dsh-codex-memory/actions/extract', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })
  assert.equal(extractRes.status, 200)
  assert.deepEqual(extracted, ['sess-1'])

  const rememberRes = await fetch(base + '/dsh-codex-memory/actions/remember', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scope: 'global', text: '使用紧凑输出格式' }),
  })
  assert.equal(rememberRes.status, 200)
  assert.ok(files.read('global/raw_memories.md').includes('使用紧凑输出格式'))
  assert.ok(scanned.some(s => s.includes('global')))

  // 5. Security: cross-origin POST & host requestRejection gate
  const csrfRes = await fetch(base + '/dsh-codex-memory/actions/consolidate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: '{}',
  })
  assert.equal(csrfRes.status, 403)

  rejectStatus = 401
  const gatedRes = await fetch(base + '/dsh-codex-memory/overview')
  assert.equal(gatedRes.status, 401)
})

test('built client bundle conforms to DSH __ModuleLoader__ contract and registers sidebar & main slots', async () => {
  const bundlePath = resolve(import.meta.dirname, '..', 'dist', 'client.js')
  const code = await readFile(bundlePath, 'utf8')
  let loaded: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | undefined

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(reg: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
          loaded = reg
        },
      },
    },
    globalThis: {},
  }
  vm.runInNewContext(code, sandbox)
  assert.ok(loaded, 'client bundle must call window.__ModuleLoader__.load')
  assert.equal(loaded.id, 'dsh-plugin-codex-memory')

  const requested: string[] = []
  const fakeReact = {
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useState: (v: unknown) => [typeof v === 'function' ? (v as () => unknown)() : v, () => undefined],
    useEffect: () => undefined,
    useCallback: (fn: unknown) => fn,
    useMemo: (fn: () => unknown) => fn(),
    useRef: (v: unknown) => ({ current: v }),
  }
  const mod = loaded.factory((specifier: string) => {
    requested.push(specifier)
    if (specifier === 'react') return fakeReact
    throw new Error('Unexpected require: ' + specifier)
  })
  assert.deepEqual(requested, ['react'])
  assert.deepEqual(Array.from(mod.inject as string[]), ['slots', 'locale'])
  assert.equal(typeof mod.apply, 'function')

  const registeredSlots: Array<{ options: Record<string, unknown>; component: (props: Record<string, unknown>) => unknown }> = []
  const dicts: Record<string, Record<string, Record<string, string>>> = {}
  const mockCtx = {
    effect: (cb: () => void | (() => void)) => { cb() },
    get: () => undefined,
    locale: {
      register: (ns: string, d: Record<string, Record<string, string>>) => { dicts[ns] = d; return () => undefined },
      bind: (ns: string) => (key: string) => dicts[ns]?.zh?.[key] ?? key,
    },
    slots: {
      inject: (_slot: string, cb: () => void) => { cb() },
      register: (options: Record<string, unknown>, component: (props: Record<string, unknown>) => unknown) => {
        registeredSlots.push({ options, component })
        return () => undefined
      },
    },
  }
  ;(mod.apply as (ctx: unknown) => void)(mockCtx)

  const mainEntry = registeredSlots.find(s => s.options.name === 'main' && s.options.key === 'codex-memory')
  const sidebarEntry = registeredSlots.find(s => s.options.name === 'sidebar.panellist' && s.options.id === 'codex-memory')
  const footerEntry = registeredSlots.find(s => s.options.name === 'sidebar.footer.action' && s.options.id === 'codex-memory-status')

  assert.ok(mainEntry, 'registers main panel slot')
  assert.ok(sidebarEntry, 'registers sidebar.panellist slot')
  assert.ok(footerEntry, 'registers sidebar.footer.action slot')
  assert.equal((sidebarEntry.options.label as () => string)(), '记忆')

  const iconEl = sidebarEntry.component({ size: 16, active: false }) as { type: string; props: { width: number; height: number } }
  assert.equal(iconEl.type, 'svg')
  assert.equal(iconEl.props.width, 16)
  assert.equal(iconEl.props.height, 16)
})

test('hot summary strips provenance tags, dynamic recall stays bounded, and memory appends after static system prompt', async t => {
  const { files } = await fixture(t)
  const redact = makeRedactor(true, [])
  const bloated = summary('默认使用中文交流。 [updated: 2026-12-12] [source: rollout_summaries/2026-12-12_long-file-name-abc123.md] [confidence: high]')
  await files.locked(async () => {
    await files.commit([
      { path: 'global/memory_summary.md', text: bloated },
      {
        path: 'global/MEMORY.md',
        text: '# MEMORY.md\n\n## PowerShell Rules\n- Windows .cmd scripts must use GBK(936) and CRLF line endings. [updated: 2026-12-12] [source: rollout_summaries/2026-12-12_a.md] [confidence: high]\n\n## Unrelated\n- Completely unrelated gardening note. [updated: 2026-12-12] [source: rollout_summaries/2026-12-12_b.md] [confidence: high]\n',
      },
    ])
  })

  // 1. Provenance stripped in hot memory
  const hot = renderHotMemory(files, ['global'], 900, redact)
  assert.ok(hot.includes('默认使用中文交流'))
  assert.ok(!hot.includes('[source:'))
  assert.ok(!hot.includes('[updated:'))
  assert.ok(estimateTokens(hot) <= 900)
  assert.equal(stripProvenanceTags('- rule [updated: 2026-12-12] [source: rollout_summaries/a.md] [confidence: high]'), '- rule')

  // 2. Dynamic recall picks relevant MEMORY.md slice within budget
  const q = latestUserQuery([
    { role: 'system', content: [{ type: 'text', text: 'Static base prompt.' }] },
    { role: 'user', content: [{ type: 'text', text: 'How should I encode Windows .cmd scripts with CRLF?' }] },
  ])
  assert.match(q, /Windows \.cmd/)
  const recall = renderDynamicRecall(files, ['global'], q, 350, 3, redact)
  assert.match(recall, /<codex_memory_recall>/)
  assert.ok(recall.includes('GBK(936)'))
  assert.ok(!recall.includes('[source:'))
  assert.ok(estimateTokens(recall) <= 350)

  // 3. Cache-friendly injection appends AFTER existing system message rather than prepending via request.system
  const origMessages = [
    { role: 'system' as const, content: [{ type: 'text' as const, text: 'STATIC_PREFIX' }] },
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }] },
  ]
  const req = requestWithMemory({ system: undefined, messages: origMessages as never }, hot)
  assert.equal(req.system, undefined)
  const sysBlocks = (req.messages as unknown as Array<{ role: string; content: Array<{ text: string }> }>)[0]!.content
  assert.equal(sysBlocks[0]!.text, 'STATIC_PREFIX')
  assert.ok(sysBlocks[1]!.text.includes('<codex_memory_summary>'))
  // Original array must stay unmutated
  assert.equal(origMessages[0]!.content.length, 1)
})

test('dynamic recall skips or trims an oversized top hit instead of dropping all recall', async t => {
  const { files } = await fixture(t)
  const redact = makeRedactor(true, [])
  const big = 'dsh-plugin-codex-memory ' + '记忆插件说明文字 '.repeat(80)
  await files.locked(async () => {
    await files.commit([
      { path: 'global/memory_summary.md', text: summary('默认中文。') },
      {
        path: 'global/MEMORY.md',
        text: '# MEMORY.md\n\n## 巨条目\n' + big + '\n\n## 条目\n- 用户提到 dsh-plugin-codex-memory 需要常驻。\n',
      },
    ])
  })
  const recall = renderDynamicRecall(files, ['global'], 'dsh-plugin-codex-memory', 350, 3, redact)
  assert.ok(recall.includes('dsh-plugin-codex-memory'), 'recall should not be empty when the first hit exceeds the budget')
  assert.ok(estimateTokens(recall) <= 350, 'recall must stay within budget')
})

test('dynamic recall ignores chunks that only match single-character words', async t => {
  const { files } = await fixture(t)
  const redact = makeRedactor(true, [])
  await files.locked(async () => {
    await files.commit([
      { path: 'global/memory_summary.md', text: summary('默认中文。') },
      { path: 'global/MEMORY.md', text: '# MEMORY.md\n\n## 杂项\n- 天 气 如 何 都 记 在 这 里 。\n' },
    ])
  })
  const recall = renderDynamicRecall(files, ['global'], '天气如何', 350, 3, redact)
  assert.equal(recall, '')
})

test('inline entry add and delete endpoints update MEMORY.md & memory_summary.md safely and trigger cache invalidation', async t => {
  const { files, state } = await fixture(t)
  const config = resolveConfig({ memoryDir: files.root, scope: 'both', enableGitBackup: false })
  const redact = makeRedactor(true, [])
  const deps = { files, state, config, redact, model: async () => '{}' }

  await files.locked(async () => {
    await files.commit([
      { path: 'global/memory_summary.md', text: summary('旧热层条目') },
      {
        path: 'global/MEMORY.md',
        text: '# MEMORY.md\n\n## Preferences\n- 不合适的旧记忆 [updated: 2026-12-12] [source: rollout_summaries/2026-12-12_a.md] [confidence: high]\n  - Evidence: seq 12\n- 保留的正确记忆 [updated: 2026-12-12] [source: rollout_summaries/2026-12-12_a.md] [confidence: high]\n',
      },
    ])
  })

  let invalidated = 0
  const fakeCtx = { sessions: { list: () => [] } } as unknown as Context
  const fakeScheduler = { idle: () => undefined, scan: () => undefined } as unknown as Scheduler
  const handler = createMemoryApiHandler(fakeCtx, deps, fakeScheduler, {
    onManualEdit: () => { invalidated++ },
  })
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port

  // 1. Delete bullet line 4 (+ its indented Evidence child line 5)
  const badLine = '- 不合适的旧记忆 [updated: 2026-12-12] [source: rollout_summaries/2026-12-12_a.md] [confidence: high]'
  const delRes = await fetch(base + '/dsh-codex-memory/entries/delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'global/MEMORY.md', line: 4, expected: badLine }),
  })
  assert.equal(delRes.status, 200)
  const delData = await delRes.json() as { removedLines: number; content: string }
  assert.equal(delData.removedLines, 2)
  assert.ok(!delData.content.includes('不合适的旧记忆'))
  assert.ok(!delData.content.includes('Evidence: seq 12'))
  assert.ok(delData.content.includes('保留的正确记忆'))
  assert.equal(invalidated, 1)

  // 2. Stale expected text triggers 409 conflict
  const conflictRes = await fetch(base + '/dsh-codex-memory/entries/delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'global/MEMORY.md', line: 4, expected: badLine }),
  })
  assert.equal(conflictRes.status, 409)

  // 3. Inline add to existing section in MEMORY.md + to memory_summary.md
  const addMemRes = await fetch(base + '/dsh-codex-memory/entries/add', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'global/MEMORY.md', section: 'Preferences', text: '手动新增的遗漏规则' }),
  })
  assert.equal(addMemRes.status, 200)
  const addMem = await addMemRes.json() as { content: string }
  assert.ok(addMem.content.includes('- 手动新增的遗漏规则'))

  const addSumRes = await fetch(base + '/dsh-codex-memory/entries/add', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'global/memory_summary.md', section: 'Key Rules & Landmines', text: '热层手动红线' }),
  })
  assert.equal(addSumRes.status, 200)
  const addSum = await addSumRes.json() as { content: string }
  assert.ok(addSum.content.includes('## Key Rules & Landmines\n- 热层手动红线'))
  assert.equal(invalidated, 3)

  // 4. Reject editing rollout_summaries or .internal files
  const badPathRes = await fetch(base + '/dsh-codex-memory/entries/add', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'global/raw_memories.md', text: 'nope' }),
  })
  assert.equal(badPathRes.status, 400)
})
