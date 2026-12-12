import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { FileStore } from '../src/storage/fs-store.js'
import { StateStore } from '../src/storage/state-store.js'

export async function fixture(test: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-memory-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const files = await FileStore.open(root)
  return { files, state: await StateStore.open(files) }
}

export function summary(entry: string) {
  return [
    '<!-- version: 1 -->', '## User Preferences', '- ' + entry,
    '## Active Projects & Environment', '## Key Rules & Landmines',
    '## Memory Index', '- See MEMORY.md § Preferences',
  ].join('\n')
}
