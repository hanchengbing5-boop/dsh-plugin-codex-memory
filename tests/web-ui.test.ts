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
  assert.equal(overview.mode.summaryMaxTokens, 2500)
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
