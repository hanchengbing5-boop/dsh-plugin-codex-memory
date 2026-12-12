import { hash } from '../types.js'

const header = '# Pending memory\n\n'
const marker = /^<!-- raw:([a-f0-9]{24}) -->\s*$/gm
export const sourcePattern = /\[source: (rollout_summaries\/[a-zA-Z0-9_-]+\.md)\]/g
export type RawBlock = { id: string; body: string }

export function parseQueue(text: string): RawBlock[] {
  const markers = [...text.matchAll(marker)]
  if (text.trim() && !markers.length && text.trim() !== header.trim()) {
    throw new Error('raw_memories.md contains no valid record markers.')
  }
  const seen = new Set<string>()
  return markers.map((match, index) => {
    const id = match[1]!
    if (seen.has(id)) throw new Error('raw_memories.md contains duplicate record markers.')
    seen.add(id)
    const begin = match.index + match[0].length
    const body = text.slice(begin, markers[index + 1]?.index).trim()
    if (!body) throw new Error('A raw memory record is empty.')
    return { id, body }
  })
}

export function writeQueue(blocks: readonly RawBlock[]): string {
  return header + blocks.map(block => '<!-- raw:' + block.id + ' -->\n' + block.body + '\n').join('\n')
}

export function rawBlock(key: string, body: string): RawBlock {
  return { id: hash(key).slice(0, 24), body }
}

export function markdownLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/<!--/g, '&lt;!--').replace(/<\/?codex_memory_summary\b[^>]*>/gi, '').trim()
}
