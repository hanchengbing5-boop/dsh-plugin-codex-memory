import type { FileStore } from '../storage/fs-store.js'
import { validateRelative } from '../storage/fs-store.js'
import type { ScopeId } from '../types.js'

export type SearchScope = 'memory' | 'rollouts' | 'skills' | 'all'
type Chunk = { path: string; heading: string; startLine: number; endLine: number; text: string }
const headingPattern = /^(#{1,6})\s+(.+?)\s*#*\s*$/

export function tokenize(text: string): string[] {
  const terms: string[] = []
  for (const match of text.normalize('NFKC').toLowerCase().matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}_]+/gu)) {
    const word = match[0]
    if (!/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u.test(word)) {
      terms.push(word)
      continue
    }
    const chars = [...word]
    for (const [index, char] of chars.entries()) {
      terms.push(char)
      if (chars[index + 1]) terms.push(char + chars[index + 1])
    }
  }
  return terms
}

function chunks(path: string, markdown: string): Chunk[] {
  const result: Chunk[] = []
  let heading = '(document)'
  let start = 1
  let lines: string[] = []
  let length = 0
  const finish = (end: number) => {
    const text = lines.join('\n').trim()
    if (text) result.push({ path, heading, startLine: start, endLine: end, text })
    lines = []
    length = 0
  }
  for (const [index, line] of markdown.split(/\r?\n/).entries()) {
    const match = headingPattern.exec(line)
    if (match || length + line.length > 1600 && lines.length) {
      finish(index)
      start = index + 1
      if (match?.[2]) heading = match[2]
    }
    lines.push(line.slice(0, 2200))
    length += line.length
  }
  finish(start + lines.length - 1)
  return result
}

export function documents(files: FileStore, scopes: readonly ScopeId[], kind: SearchScope): string[] {
  return scopes.flatMap(scope => {
    const paths: string[] = []
    if (kind === 'all' || kind === 'memory') paths.push(scope + '/MEMORY.md')
    if (kind === 'all' || kind === 'rollouts') {
      const folder = scope + '/rollout_summaries'
      paths.push(...files.list(folder, 'file').filter(name => /^[a-zA-Z0-9_-]+\.md$/.test(name))
        .map(name => folder + '/' + name))
    }
    if (kind === 'all' || kind === 'skills') {
      const folder = scope + '/skills'
      paths.push(...files.list(folder, 'directory').filter(name => /^[a-z0-9-]+$/.test(name))
        .map(name => folder + '/' + name + '/SKILL.md'))
    }
    return paths
  })
}

export function searchMemory(files: FileStore, scopes: readonly ScopeId[], query: string, kind: SearchScope, limit: number) {
  const normalized = query.trim().slice(0, 180).normalize('NFKC').toLowerCase()
  if (!normalized) throw new Error('Enter a memory search term.')
  const terms = [...new Set(tokenize(normalized))].slice(0, 90)
  // 至少两个字符的词才是有信息量的：单字（如「的」「什」）命中不代表相关，只用来算分不算召回依据。
  const informative = terms.filter(term => term.length >= 2)
  const escaped = normalized.replace(/[.*+?^$'()|[\]{}\\]/g, '\\$&')
  const phrase = new RegExp(escaped, 'iu')
  const corpus = documents(files, scopes, kind).flatMap(path => chunks(path, files.read(path)))
  if (!corpus.length) return []
  const frequency = new Map<string, number>()
  const indexed = corpus.map(chunk => {
    const tokens = tokenize(chunk.heading + '\n' + chunk.text)
    const counts = new Map<string, number>()
    for (const term of tokens) counts.set(term, (counts.get(term) ?? 0) + 1)
    for (const term of counts.keys()) frequency.set(term, (frequency.get(term) ?? 0) + 1)
    return { chunk, counts, length: tokens.length }
  })
  const average = Math.max(1, indexed.reduce((sum, item) => sum + item.length, 0) / indexed.length)
  return indexed.map(({ chunk, counts, length }) => {
    const flat = chunk.text.replace(/\s+/g, ' ').trim()
    let score = phrase.test((chunk.heading + '\n' + chunk.text).normalize('NFKC')) ? 4 : 0
    const normalizedLength = 1.2 * (0.25 + 0.75 * length / average)
    for (const term of terms) {
      const tf = counts.get(term) ?? 0
      if (!tf) continue
      const df = frequency.get(term) ?? 0
      const bm25 = Math.log1p((indexed.length - df + 0.5) / (df + 0.5)) * (tf * 2.2 / (tf + normalizedLength))
      const tfidf = (1 + Math.log(tf)) * Math.log1p(indexed.length / (df + 1))
      score += bm25 + 0.15 * tfidf
    }
    // 摘录从命中位置附近开始，而不是永远从段落开头截取；否则长条目里真正的命中行会被截掉。
    const lower = flat.normalize('NFKC').toLowerCase()
    let hitAt = -1
    for (const term of terms) {
      const index = lower.indexOf(term)
      if (index >= 0 && (hitAt < 0 || index < hitAt)) hitAt = index
    }
    const matchedTerms = informative.filter(term => (counts.get(term) ?? 0) > 0).length
    let excerpt = flat
    if (flat.length > 540) {
      const start = hitAt > 120 ? hitAt - 120 : 0
      excerpt = (start > 0 ? '…' : '') + flat.slice(start, start + 540)
    }
    return {
      path: chunk.path, heading: chunk.heading, startLine: chunk.startLine, endLine: chunk.endLine,
      excerpt, score, matchedTerms, informativeTerms: informative.length,
    }
  }).filter(hit => hit.score > 0)
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path) || left.startLine - right.startLine)
    .slice(0, Math.max(1, Math.min(20, limit)))
}

export function readMemory(
  files: FileStore, scopes: readonly ScopeId[], input: { path: string; startLine?: number; endLine?: number; heading?: string },
): string {
  validateRelative(input.path)
  const path = (input.path.startsWith('global/') || input.path.startsWith('workspaces/'))
    ? input.path : (scopes.at(-1) ?? 'unavailable') + '/' + input.path
  const scope = scopes.find(candidate => path.startsWith(candidate + '/'))
  if (!scope || !/^(?:MEMORY\.md|memory_summary\.md|rollout_summaries\/[a-zA-Z0-9_-]+\.md|skills\/[a-z0-9-]+\/SKILL\.md)$/.test(path.slice(scope.length + 1))) {
    throw new Error('This file is outside the current memory scope or is not a readable Markdown document.')
  }
  const markdown = files.read(path)
  if (!markdown) throw new Error('Memory file was not found.')
  const lines = markdown.split(/\r?\n/)
  let start = input.startLine ?? 1
  let end = input.endLine ?? lines.length
  if (input.heading !== undefined) {
    if (input.startLine !== undefined || input.endLine !== undefined) throw new Error('Select a heading or a line range.')
    const needle = input.heading.trim().replace(/^#{1,6}\s+/, '').normalize('NFKC').toLowerCase()
    const matches = lines.flatMap((line, index) => {
      const heading = headingPattern.exec(line)
      return heading?.[2]?.normalize('NFKC').toLowerCase() === needle ? [{ index, level: heading[1]!.length }] : []
    })
    if (matches.length !== 1) throw new Error('Heading was not unique. Use the exact line range from memory_search.')
    const { index, level } = matches[0]!
    start = index + 1
    const next = lines.findIndex((line, lineIndex) => lineIndex > index && (headingPattern.exec(line)?.[1]?.length ?? 7) <= level)
    end = next < 0 ? lines.length : next
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || start > lines.length) {
    throw new Error('Invalid memory line range.')
  }
  const last = Math.min(end, start + 199, lines.length)
  const numbered = lines.slice(start - 1, last).map((line, index) => (start + index) + ' | ' + line).join('\n')
  return path + ':' + start + '–' + last + '\n' + numbered.slice(0, 14_000) +
    (last < end || numbered.length > 14_000 ? '\n[Read truncated. Request a smaller or subsequent line range.]' : '')
}
