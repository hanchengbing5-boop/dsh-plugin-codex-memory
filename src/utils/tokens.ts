const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const provenanceTag = /\s*\[(?:updated:\s*\d{4}-\d{2}-\d{2}|source:\s*[^\]]+|confidence:\s*(?:high|medium))\]/gi

/** Remove verbose per-line provenance tags that belong in MEMORY.md rather than the hot summary. */
export function stripProvenanceTags(text: string): string {
  return text.replace(provenanceTag, '').replace(/[ \t]+$/gm, '')
}

/** An intentionally conservative, deterministic budget, independent of the active provider. */
export function estimateTokens(text: string): number {
  let weight = 0
  for (const char of text) {
    if (cjk.test(char)) weight += 8
    else if (char === '\n') weight += 4
    else if (char.codePointAt(0)! <= 127) weight += /[A-Za-z0-9 ]/.test(char) ? 2 : 4
    else weight += 12
  }
  return Math.ceil(weight / 4)
}

export const summarySections = [
  'User Preferences', 'Active Projects & Environment', 'Key Rules & Landmines', 'Memory Index',
] as const

export function limitSummary(markdown: string, budget: number): string {
  const sections = new Map<string, string[]>()
  let current: string | undefined
  for (const line of stripProvenanceTags(markdown).replace(/\r\n/g, '\n').split('\n')) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) current = heading[1]
    else if (current && line.trim()) {
      const lines = sections.get(current) ?? []
      lines.push(line)
      sections.set(current, lines)
    }
  }
  const kept = new Map(summarySections.map(section => [section, [] as string[]]))
  const render = (trimmed: boolean) => '<!-- version: 1 -->\n' +
    summarySections.map(section => ['## ' + section, ...kept.get(section)!].join('\n')).join('\n\n') +
    (trimmed ? '\n\n[Summary truncated. Use memory_search for details.]' : '') + '\n'
  if (estimateTokens(render(true)) > budget) return ''
  let trimmed = false
  // Reserve one entry per section when it fits, then add lines in priority order.
  for (const first of [true, false]) {
    for (const section of summarySections) {
      const target = kept.get(section)!
      const lines = sections.get(section) ?? []
      for (const line of first ? lines.slice(0, 1) : lines.slice(1)) {
        target.push(line)
        if (estimateTokens(render(true)) <= budget) continue
        target.pop()
        trimmed = true
      }
    }
  }
  return render(trimmed)
}
