import Schema from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'

const reasoningEfforts = ['off', 'low', 'high', 'max'] as const
const modelConfig = z.strictObject({
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  reasoningEffort: z.enum(reasoningEfforts).optional(),
  baseURL: z.url({ protocol: /^https?$/ }).optional(),
  apiKeyEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
}).superRefine((value, ctx) => {
  if (value.baseURL && !value.model) ctx.addIssue({ code: 'custom', message: 'An HTTP model requires model.' })
  if (value.baseURL) {
    const url = new URL(value.baseURL)
    if (url.username || url.password || url.search || url.hash) {
      ctx.addIssue({ code: 'custom', message: 'The model URL cannot contain credentials, query, or fragment.' })
    }
  }
})

const configSchema = z.strictObject({
  memoryDir: z.string().min(1).default('~/.deepseek-harness/memories'),
  scope: z.enum(['global', 'workspace', 'both']).default('both'),
  summaryMaxTokens: z.number().int().min(200).max(2500).default(900),
  dynamicRecallMaxTokens: z.number().int().min(0).max(1200).default(350),
  dynamicRecallLimit: z.number().int().min(0).max(8).default(3),
  pinSessionSummary: z.boolean().default(true),
  idleDelayMs: z.number().int().min(25).max(3_600_000).default(60_000),
  minTurnsToExtract: z.number().int().min(1).max(20).default(2),
  consolidateThreshold: z.number().int().min(1).max(100).default(3),
  cooldownMs: z.number().int().min(0).max(86_400_000).default(600_000),
  maxConsolidateIntervalMs: z.number().int().min(100).max(604_800_000).default(86_400_000),
  requestTimeoutMs: z.number().int().min(100).max(600_000).default(120_000),
  extractModel: modelConfig.optional(),
  consolidateModel: modelConfig.optional(),
  enableGitBackup: z.boolean().default(true),
  redactSecrets: z.boolean().default(true),
  extraRedactionPatterns: z.array(z.string().min(1).max(250)).max(20).default([]),
  debug: z.boolean().default(false),
})
export type MemoryConfig = z.infer<typeof configSchema>
export type ModelConfig = z.infer<typeof modelConfig>

const model = Schema.object({
  provider: Schema.string(), model: Schema.string(), baseURL: Schema.string(), apiKeyEnv: Schema.string(),
  reasoningEffort: Schema.union([...reasoningEfforts]),
})
export const Config = Schema.object({
  memoryDir: Schema.string().default('~/.deepseek-harness/memories'),
  scope: Schema.union(['global', 'workspace', 'both']).default('both'),
  summaryMaxTokens: Schema.natural().default(900),
  dynamicRecallMaxTokens: Schema.natural().default(350),
  dynamicRecallLimit: Schema.natural().default(3),
  pinSessionSummary: Schema.boolean().default(true),
  idleDelayMs: Schema.natural().default(60_000),
  minTurnsToExtract: Schema.natural().default(2),
  consolidateThreshold: Schema.natural().default(3),
  cooldownMs: Schema.natural().default(600_000),
  maxConsolidateIntervalMs: Schema.natural().default(86_400_000),
  requestTimeoutMs: Schema.natural().default(120_000),
  extractModel: model,
  consolidateModel: model,
  enableGitBackup: Schema.boolean().default(true),
  redactSecrets: Schema.boolean().default(true),
  extraRedactionPatterns: Schema.array(Schema.string()).default([]),
  debug: Schema.boolean().default(false),
})

export function resolveConfig(input: unknown): MemoryConfig {
  const config = configSchema.parse(input ?? {})
  const path = config.memoryDir.replace(/^~(?=[/\\]|$)/, homedir())
  config.memoryDir = resolve(path)
  for (const pattern of config.extraRedactionPatterns) new RegExp(pattern, 'giu')
  return config
}
