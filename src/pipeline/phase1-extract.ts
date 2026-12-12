import type { Session } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import type { MemoryConfig } from '../config.js'
import type { FileStore } from '../storage/fs-store.js'
import { markdownLine, parseQueue, rawBlock, writeQueue } from '../storage/raw-queue.js'
import type { StateStore } from '../storage/state-store.js'
import { emptyConsolidation, emptySession, hash, scopesFor, type Redact, type Route, type ScopeId } from '../types.js'
import { parseModelObject, type InvokeModel } from './llm-client.js'
import { EXTRACT_PROMPT } from './prompts.js'
import { collectSession, stripInjected } from './sanitizer.js'

const slug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64)
const lessonSchema = z.strictObject({
  category: z.enum(['preference', 'project', 'landmine', 'workflow', 'fact']),
  content: z.string().trim().min(1).max(1000),
  evidence: z.string().trim().min(1).max(600),
  confidence: z.enum(['high', 'medium']),
  global: z.boolean().optional(),
  supersedes: z.string().max(600).optional(),
})
const extractionSchema = z.strictObject({
  skip: z.boolean(), slug,
  title: z.string().min(1).max(180), summary: z.string().max(2600),
  goal: z.string().max(600).optional(), result: z.string().max(600).optional(),
  issues: z.array(z.string().max(600)).max(8).optional(),
  corrections: z.array(z.string().max(600)).max(8).optional(),
  lessons: z.array(lessonSchema).max(20),
  reusableSkillCandidate: z.strictObject({
    name: slug, description: z.string().min(1).max(400),
    steps: z.array(z.string().min(1).max(600)).min(2).max(12),
  }).optional(),
})
type Extraction = z.infer<typeof extractionSchema>
type Lesson = z.infer<typeof lessonSchema>

export type Phase1Deps = { files: FileStore; state: StateStore; config: MemoryConfig; redact: Redact; model: InvokeModel }

function renderLesson(lesson: Lesson, path: string, date: string, explicit = false): string {
  const source = '[updated: ' + date + '] [source: ' + path + '] [confidence: ' + lesson.confidence + ']'
  return '### ' + lesson.category + (explicit ? ' (explicit user request, highest priority)' : '') + '\n' +
    '- ' + lesson.content + ' ' + source + '\n' +
    '  - Evidence: ' + lesson.evidence +
    (lesson.supersedes ? '\n  - Supersedes: ' + lesson.supersedes : '')
}

function cleanLesson(lesson: Lesson, clean: (text: string) => string): Lesson {
  return { ...lesson, content: clean(lesson.content), evidence: clean(lesson.evidence), supersedes: lesson.supersedes && clean(lesson.supersedes) }
}

export async function extractSession(deps: Phase1Deps, session: Session, force: boolean, eligible: () => boolean): Promise<number> {
  const { files, state, config, redact, model } = deps
  const key = hash(String(session.id))
  const prev = await files.locked(async () => state.read().sessions[key] ?? emptySession())
  if (!force && prev.retryAt > Date.now()) return prev.retryAt
  const minTurns = force ? 1 : config.minTurnsToExtract
  const trajectory = collectSession(session, prev.lastProcessedSeq, redact, minTurns)
  const scopes = scopesFor(config.scope, session.header.cwd)
  if (!scopes.length || !trajectory.text || trajectory.turns < minTurns) return 0
  const contentHash = hash(trajectory.text)
  const route = session.requestContext()
  const result = extractionSchema.parse(parseModelObject(await model('extract', EXTRACT_PROMPT, trajectory.text, route)))
  const now = Date.now()
  const date = new Date(now).toISOString().slice(0, 10)
  const clean = (text: string) => markdownLine(redact(stripInjected(text)))
  const rolloutSlug = redact(result.slug) === result.slug ? result.slug : 'session'
  const file = prev.rolloutFile || 'rollout_summaries/' + date + '_' + rolloutSlug + '-' + key.slice(0, 12) + '.md'
  await files.locked(async () => {
    const current = state.read()
    if (!eligible() || (current.sessions[key]?.lastProcessedSeq ?? -1) !== prev.lastProcessedSeq) return
    const writes: Array<{ path: string; text: string }> = []
    let saved = false
    if (!result.skip && prev.contentHash !== contentHash) {
      const all = result.lessons.map(lesson => cleanLesson(lesson, clean)).filter(lesson => lesson.content && lesson.evidence)
      for (const scope of scopes) {
        const globalFromWorkspace = scope === 'global' && scopes.length > 1
        const lessons = globalFromWorkspace
          ? all.filter(lesson => lesson.category === 'preference' && lesson.confidence === 'high' && lesson.global === true)
          : all
        if (!lessons.length) continue
        saved = true
        const subset = globalFromWorkspace
          ? { title: 'Cross-workspace preferences', summary: 'Explicit user preferences supported by the excerpts below.' }
          : result
        const section = rollout(subset, lessons, file, date, trajectory.lastSeq, clean)
        const path = scope + '/' + file
        const prior = redact(files.read(path))
        writes.push({ path, text: prior ? prior.trimEnd() + '\n\n' + section : '# ' + clean(subset.title) + '\n\n' + section })
        const queuePath = scope + '/raw_memories.md'
        const queue = parseQueue(files.read(queuePath))
        const incoming = lessons.map(lesson => rawBlock(key + ':' + trajectory.lastSeq + ':' + lesson.content, renderLesson(lesson, file, date)))
        for (const entry of incoming) if (!queue.some(existing => existing.id === entry.id)) queue.push(entry)
        writes.push({ path: queuePath, text: redact(writeQueue(queue)) })
        const consolidation = current.consolidation[scope] ?? emptyConsolidation()
        current.consolidation[scope] = {
          ...consolidation, route: route ? { provider: route.provider, model: route.model } : consolidation.route,
          pendingRawCount: queue.length, pendingSince: consolidation.pendingSince || now,
        }
        const skill = globalFromWorkspace ? undefined : result.reusableSkillCandidate
        if (skill && redact(skill.name) === skill.name) {
          const skillPath = scope + '/skills/' + skill.name + '/SKILL.md'
          if (!files.read(skillPath)) writes.push({ path: skillPath, text:
            '---\nname: ' + skill.name + '\ndescription: ' + JSON.stringify(clean(skill.description)) + '\n---\n\n' +
            '# ' + skill.name + '\n\nDraft from [' + file + '](../../' + file + '). Verify before relying on it.\n\n' +
            skill.steps.map((step, index) => (index + 1) + '. ' + clean(step)).join('\n') + '\n',
          })
        }
      }
    }
    current.sessions[key] = {
      ...emptySession(), lastProcessedSeq: trajectory.lastSeq, lastExtractedAt: now,
      rolloutFile: saved ? file : prev.rolloutFile, contentHash,
    }
    await state.commit(current, writes)
  })
  return trajectory.more && eligible() ? Date.now() : 0
}

function rollout(
  result: Pick<Extraction, 'title' | 'summary' | 'goal' | 'result' | 'issues' | 'corrections'>,
  lessons: Lesson[], file: string, date: string, end: number, clean: (text: string) => string,
): string {
  const list = (values?: string[]) => values?.map(value => '- ' + clean(value)).join('\n') || '- None established.'
  return [
    '## ' + date + ' · through event ' + end,
    '### Objective', clean(result.goal ?? result.title),
    '### Outcome', clean(result.result ?? result.summary),
    '### Retrospective', clean(result.summary),
    '### Errors and root causes', list(result.issues),
    '### User corrections', list(result.corrections),
    '### Durable lessons', lessons.map(lesson => renderLesson(lesson, file, date)).join('\n\n'),
  ].join('\n\n') + '\n'
}

export async function remember(
  deps: Phase1Deps, scope: ScopeId, text: string, identity: string, route?: Route,
): Promise<boolean> {
  const note = markdownLine(deps.redact(stripInjected(text))).slice(0, 1600)
  if (!note) throw new Error('No durable text remained after sanitization.')
  const now = Date.now()
  const date = new Date(now).toISOString().slice(0, 10)
  const fingerprint = hash(scope + '\n' + identity + '\n' + note).slice(0, 16)
  const file = 'rollout_summaries/' + date + '_explicit-' + fingerprint + '.md'
  const { files, state } = deps
  return files.locked(async () => {
    const source = scope + '/' + file
    if (files.read(source)) return false
    const lesson: Lesson = { category: 'preference', content: note, confidence: 'high', evidence: 'Explicitly requested by the user.' }
    const body = renderLesson(lesson, file, date, true)
    const queuePath = scope + '/raw_memories.md'
    const queue = parseQueue(files.read(queuePath))
    queue.push(rawBlock(fingerprint, body))
    const stateData = state.read()
    const current = stateData.consolidation[scope] ?? emptyConsolidation()
    stateData.consolidation[scope] = {
      ...current, pendingRawCount: queue.length, pendingSince: current.pendingSince || now,
      route: route ? { provider: route.provider, model: route.model } : current.route,
    }
    await state.commit(stateData, [
      { path: source, text: '# Explicit user memory\n\n' + body + '\n' },
      { path: queuePath, text: deps.redact(writeQueue(queue)) },
    ])
    return true
  })
}
