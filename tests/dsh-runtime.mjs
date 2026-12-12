import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const here = dirname(fileURLToPath(import.meta.url))
const executable = process.env.DSH_DESKTOP_EXE ??
  join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
const cli = join(dirname(executable), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
const temp = await mkdtemp(join(tmpdir(), 'codex-memory-host-'))
const modelTrace = []
const marker = 'synthetic-' + randomUUID()
const packageArchive = process.env.DSH_MEMORY_TEST_TARBALL
const live = process.env.DSH_MEMORY_LIVE === '1'
const directory = join(temp, 'memory')
const scope = 'global'

function complete(system, messages) {
  if (system.includes('Create a concise title for an AI coding-assistant session')) {
    return { stage: 'title', result: 'Memory test' }
  }
  if (system.includes('You extract durable, evidence-backed memory')) {
    assert.match(JSON.stringify(messages), new RegExp(marker))
    const extraction = {
      skip: false, slug: 'test-preference', title: 'Verified preference',
      summary: 'The user requested this synthetic preference and confirmed that it is durable.',
      lessons: [{ category: 'preference', content: 'Retain ' + marker, evidence: 'Explicit request in the first turn.', confidence: 'high' }],
    }
    return { stage: 'phase1', result: JSON.stringify(extraction) }
  }
  if (system.includes('You maintain a user-editable Markdown memory store')) {
    const content = messages.find(message => message.role === 'user')?.content[0].text
    const payload = JSON.parse(content)
    assert.equal(payload.pending[0].id, 1)
    assert.equal(payload.previousMemory, undefined)
    const groups = [{ ids: [1], topic: 'Preferences' }]
    const hot = { preferences: ['Retain ' + marker], projects: [], rules: [] }
    return { stage: 'phase2', result: JSON.stringify({ groups, hot }) }
  }
  if (JSON.stringify(messages).includes('What preference did I ask you')) {
    assert.match(system, /<codex_memory_summary>/)
    assert.ok(system.includes(marker))
    assert.ok(!JSON.stringify(messages).includes('codex_memory_summary'))
    return { stage: 'recall', result: 'Recalled a synthetic preference.' }
  }
  return { stage: 'ordinary', result: 'Acknowledged.' }
}

const server = createServer(async (request, response) => {
  try {
    if (request.method !== 'POST' || !request.url.endsWith('/messages')) {
      response.writeHead(404).end('{}')
      return
    }
    let raw = ''
    for await (const chunk of request) raw += chunk
    const payload = JSON.parse(raw)
    const system = typeof payload.system === 'string' ? payload.system : JSON.stringify(payload.system ?? '')
    const { result, stage } = complete(system, payload.messages)
    if (stage === 'phase1') {
      assert.equal(payload.thinking?.type, 'disabled')
      assert.equal(payload.max_tokens, 8192)
    }
    if (stage === 'phase2') {
      assert.equal(payload.thinking?.type, 'enabled')
      assert.equal(payload.output_config?.effort, 'low')
      assert.equal(payload.max_tokens, 24_000)
    }
    modelTrace.push(stage)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = (type, data = {}) => response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
    event('message_start', { message: {
      id: 'msg_probe_' + modelTrace.length, type: 'message', role: 'assistant', content: [], model: payload.model,
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 0 },
    } })
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: result } })
    event('content_block_stop', { index: 0 })
    event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 25 } })
    event('message_stop')
    response.end()
  } catch (error) {
    console.error('Mock provider:', error.message)
    response.writeHead(400).end('{}')
  }
})

if (!live) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const config = {
  memoryDir: directory, scope, debug: true, idleDelayMs: 50, minTurnsToExtract: 2,
  consolidateThreshold: live ? 100 : 1, cooldownMs: 0,
  maxConsolidateIntervalMs: live ? 86_400_000 : 300, requestTimeoutMs: live ? 60_000 : 4000,
  enableGitBackup: false,
}
const env = {
  ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: join(temp, 'dsh-home'),
  DSH_MEMORY_PROBE_DIR: directory, DSH_MEMORY_PROBE_MARKER: marker,
  DSH_TELEMETRY_MODE: 'DISABLED',
  ...(live ? { DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic' } : {
    DEEPSEEK_API_KEY: 'synthetic-token', DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + server.address().port,
  }),
  npm_config_registry: 'https://registry.npmjs.org/',
}
const runDsh = (...args) => run(executable, ['--expose-internals', cli, ...args], {
  env, cwd: temp, timeout: live ? 130_000 : 50_000, maxBuffer: 1024 * 1024, windowsHide: true,
})

try {
  const patch = join(temp, 'probe.yml')
  const memory = packageArchive ? { id: 'codex-memory', config } : {
    insert: [{ id: 'codex-memory', name: join(here, '..', 'dist', 'index.js').replaceAll('\\', '/'), config }],
  }
  await writeFile(patch, JSON.stringify([
    memory,
    { id: 'headless-runner', disabled: true },
    { insert: [{ id: 'memory-test-runner', name: join(here, 'dsh-probe.mjs').replaceAll('\\', '/'), config: {} }] },
  ]))
  let profile = 'headless'
  if (packageArchive) {
    profile = 'memory-package-test'
    await runDsh(profile, '--from-default-profile', 'headless', '--dump-config')
    await runDsh('plugin', '--profile', profile, 'add', resolve(packageArchive))
    const { stdout: packages } = await runDsh('plugin', '--profile', profile, 'list', '--depth', '0')
    assert.match(packages, /dsh-plugin-codex-memory/)
    console.log('The built tarball appears in dsh plugin list.')
  }
  const { stdout, stderr } = await runDsh(profile, '--patch', patch, 'Runtime test')
  if (live) {
    assert.ok(stdout.includes('Live DeepSeek flash extraction produced'), stdout + '\n' + stderr)
    assert.ok((await readFile(join(directory, scope, 'raw_memories.md'), 'utf8')).includes(marker))
  } else {
    assert.ok(stdout.includes('DSH session events are clean'), stdout + '\n' + stderr)
    assert.equal(modelTrace.filter(stage => stage === 'ordinary').length, 2)
    assert.equal(modelTrace.filter(stage => stage === 'phase1').length, 1)
    assert.equal(modelTrace.filter(stage => stage === 'phase2').length, 1)
    assert.equal(modelTrace.filter(stage => stage === 'recall').length, 1)
    const memory = await readFile(join(directory, scope, 'MEMORY.md'), 'utf8')
    assert.ok(memory.includes(marker))
    assert.match(memory, /\[source: rollout_summaries\/[\w-]+\.md\] \[confidence: high\]\n/)
  }
  console.log(stdout.trim())
  console.log(live ? 'Verified on the live DeepSeek Messages API with synthetic inputs.' :
    'Verified with bundled DSH runtime using a local synthetic model endpoint.')
} catch (error) {
  console.error(error.stdout ?? '', error.stderr ?? '', error.message)
  console.error('Synthetic model calls observed:', modelTrace)
  process.exitCode = 1
} finally {
  server.close()
  await rm(temp, { recursive: true, force: true })
}
