import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import type { MemoryConfig } from './config.js'

export const routeSchema = z.object({ provider: z.string(), model: z.string() })
export type Route = z.infer<typeof routeSchema>
export type ScopeId = string
export type Redact = (value: string) => string

export const sessionStateSchema = z.object({
  lastProcessedSeq: z.number().int().min(-1),
  lastExtractedAt: z.number(),
  rolloutFile: z.string(),
  contentHash: z.string(),
  failCount: z.number().int().nonnegative(),
  retryAt: z.number(),
  lastError: z.string().optional(),
})
export type SessionState = z.infer<typeof sessionStateSchema>
export const consolidationStateSchema = z.object({
  lastConsolidatedAt: z.number(),
  pendingRawCount: z.number().int().nonnegative(),
  pendingSince: z.number(),
  inProgress: z.boolean(),
  route: routeSchema.optional(),
  failCount: z.number().int().nonnegative(),
  retryAt: z.number(),
  lastError: z.string().optional(),
  batchLimit: z.number().int().positive().optional(),
  failedBatch: z.string().optional(),
  batchFailures: z.number().int().nonnegative().optional(),
  paused: z.boolean().optional(),
  gitPending: z.number().int().nonnegative().optional(),
  lease: z.string().optional(),
  leaseUntil: z.number().optional(),
})
export type ConsolidationState = z.infer<typeof consolidationStateSchema>
export const stateSchema = z.object({
  sessions: z.record(z.string(), sessionStateSchema),
  consolidation: z.record(z.string(), consolidationStateSchema),
})
export type State = z.infer<typeof stateSchema>
export const emptySession = (): SessionState => ({
  lastProcessedSeq: -1, lastExtractedAt: 0, rolloutFile: '', contentHash: '', failCount: 0, retryAt: 0,
})
export const emptyConsolidation = (): ConsolidationState => ({
  lastConsolidatedAt: 0, pendingRawCount: 0, pendingSince: 0, inProgress: false, failCount: 0, retryAt: 0,
})
export const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

export function scopesFor(mode: MemoryConfig['scope'], cwd?: string): ScopeId[] {
  const scopes: ScopeId[] = []
  if (mode !== 'workspace') scopes.push('global')
  if (mode !== 'global' && cwd) {
    let path = resolve(cwd)
    try { path = realpathSync.native(path) } catch { /* The directory may have been moved. */ }
    if (process.platform === 'win32') path = path.toLowerCase()
    scopes.push('workspaces/' + hash(path).slice(0, 24))
  }
  return scopes
}

export function isScope(value: string): boolean {
  return value === 'global' || /^workspaces\/[0-9a-f]{24}$/.test(value)
}
