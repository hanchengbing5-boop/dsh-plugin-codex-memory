import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ModelConfig } from '../config.js'
import type { Redact, Route } from '../types.js'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'codex-memory-extract': true
    'codex-memory-consolidate': true
  }
}

export type Stage = 'extract' | 'consolidate'
export type InvokeModel = (stage: Stage, system: string, payload: string, route?: Route) => Promise<string>
const maxResponseBytes = 320 * 1024

async function boundedBody(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      if (bytes > maxResponseBytes) throw new Error('Memory model response is too large.')
      text += decoder.decode(value, { stream: true })
    }
  } finally { await reader.cancel().catch(() => undefined) }
}

function finishDiagnostic(kind: string, model: string, text: string, output?: number, reasoning?: number): string {
  return 'Memory model ended with kind=' + kind + ', model=' + model +
    ', outputTokens=' + (output ?? 'unavailable') + ', reasoningTokens=' + (reasoning ?? 'unavailable') +
    ', text.length=' + text.length + '.'
}

async function openAI(config: ModelConfig, system: string, user: string, maxTokens: number, signal: AbortSignal, redact: Redact): Promise<string> {
  const key = config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined
  if (config.apiKeyEnv && !key) throw new Error('The configured memory model key environment variable is absent.')
  const base = config.baseURL!.replace(/\/+$/, '')
  const url = base.endsWith('/chat/completions') ? base : base + '/chat/completions'
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
    body: JSON.stringify({
      model: config.model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      max_tokens: maxTokens, temperature: 0.1, stream: false,
      ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
    }),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('Memory model HTTP request failed with status ' + response.status + '.')
  }
  const data = JSON.parse(await boundedBody(response))
  const choice = data.choices?.[0]
  if (choice?.finish_reason && choice.finish_reason !== 'stop') {
    throw new Error(redact(finishDiagnostic(
      choice.finish_reason === 'length' ? 'max-tokens' : choice.finish_reason, config.model!,
      typeof choice.message?.content === 'string' ? choice.message.content : '',
      data.usage?.completion_tokens, data.usage?.completion_tokens_details?.reasoning_tokens,
    )))
  }
  if (typeof choice?.message?.content !== 'string') throw new Error('Memory model response contains no text.')
  return choice.message.content
}

async function nativeModel(llm: Context['llm'], request: GenerateOptions, redact: Redact): Promise<string | undefined> {
  let text = ''
  let outputTokens: number | undefined
  let reasoningTokens: number | undefined
  let finished = false
  for await (const chunk of llm.stream(request)) {
    request.signal?.throwIfAborted()
    if (chunk.type === 'text-delta') text += chunk.text
    if (Buffer.byteLength(text) > maxResponseBytes) throw new Error('Memory model response is too large.')
    if (chunk.type === 'usage') {
      outputTokens = chunk.usage.outputTokens
      reasoningTokens = chunk.usage.reasoningTokens ?? reasoningTokens
    }
    if (chunk.type !== 'finish') continue
    const { reason } = chunk
    if (reason.kind === 'error' && reason.failure.code === 'UNSUPPORTED_REASONING_EFFORT' && !text && !outputTokens &&
      request.reasoningEffort !== undefined) return undefined
    if (reason.kind !== 'stop') {
      const diagnostics = finishDiagnostic(reason.kind, request.model, text, outputTokens, reasoningTokens)
      const detail = reason.kind === 'error' || reason.kind === 'aborted'
        ? ' ' + reason.failure.code + ': ' + reason.failure.message
        : ''
      throw new Error(redact(diagnostics + detail).slice(0, 500))
    }
    finished = true
  }
  if (!finished || !text.trim()) throw new Error(redact(finishDiagnostic(
    finished ? 'stop-empty' : 'missing-finish', request.model, text, outputTokens, reasoningTokens,
  )))
  return text
}

export function modelClient(
  llm: Context['llm'],
  models: { extract?: ModelConfig; consolidate?: ModelConfig },
  timeout: number,
  redact: Redact,
  lifecycle: AbortSignal,
): InvokeModel {
  return async (stage, system, payload, route) => {
    const config = models[stage]
    const signal = AbortSignal.any([lifecycle, AbortSignal.timeout(timeout)])
    const maxTokens = stage === 'extract' ? 8192 : 24_000
    if (config?.baseURL) return openAI(config, system, payload, maxTokens, signal, redact)
    const provider = config?.provider ?? route?.provider ?? 'deepseek-official'
    const model = config?.model ?? route?.model ?? 'deepseek-flash'
    const reasoningEffort = (config?.reasoningEffort ?? (stage === 'extract' ? 'off' : 'low')) as ReasoningEffortId
    const request: GenerateOptions = {
      provider, model, purpose: stage === 'extract' ? 'codex-memory-extract' : 'codex-memory-consolidate',
      system, messages: [{ role: 'user', content: [{ type: 'text', text: payload }] }],
      reasoningEffort, maxTokens, signal,
    }
    const text = await nativeModel(llm, request, redact)
    if (text !== undefined) return text
    if (!config?.reasoningEffort) {
      const { reasoning } = await llm.resolveModelInfo(provider, model, signal)
      const preferred = stage === 'extract' ? 'low' : 'off'
      const fallback = reasoning?.efforts.find(effort => effort.id === preferred)?.id
      const retried = await nativeModel(llm, { ...request, reasoningEffort: fallback }, redact)
      if (retried !== undefined) return retried
    }
    throw new Error(redact(finishDiagnostic('error', model, '') +
      ' UNSUPPORTED_REASONING_EFFORT: the requested reasoning effort is unavailable for this model.'))
  }
}

export function parseModelObject(value: string): unknown {
  const text = value.trim().replace(/^\uFEFF/, '')
  try { return JSON.parse(text) } catch { /* Accept fenced JSON and prose surrounding one object. */ }
  const start = text.indexOf('{')
  if (start < 0) throw new Error('Memory model did not return a JSON object.')
  let depth = 0
  let escaped = false
  let quoted = false
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (quoted) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
    } else if (char === '"') quoted = true
    else if (char === '{') depth++
    else if (char === '}' && --depth === 0) {
      try { return JSON.parse(text.slice(start, index + 1)) } catch { break }
    }
  }
  throw new Error('Memory model returned malformed JSON.')
}
