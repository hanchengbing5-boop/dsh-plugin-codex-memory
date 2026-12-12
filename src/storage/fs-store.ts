import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import lockfile from 'proper-lockfile'
import { z } from 'zod'
import { hash } from '../types.js'

const journalPath = '.internal/pending.json'
const managedPath = /^(?:global|workspaces\/[a-f0-9]{24})\/(?:MEMORY\.md|memory_summary\.md|raw_memories\.md|rollout_summaries\/[A-Za-z0-9_-]+\.md|skills\/[a-z0-9-]+\/SKILL\.md|\.archive\/[a-f0-9-]+\.(?:md|json))$/
export const summaryBytes = 48 * 1024
export const maxFileBytes = 4 * 1024 * 1024
const journal = z.array(z.object({
  path: z.string().refine(path => managedPath.test(path) || path === '.internal/state.json'),
  before: z.string().regex(/^[a-f0-9]{64}$/),
  text: z.string(),
})).min(1).max(64)
type Journal = z.infer<typeof journal>
type Write = Pick<Journal[number], 'path' | 'text'>

export function validateRelative(path: string): string[] {
  const parts = path.split('/')
  if (!path || path.length > 360 || parts.some(part => !/^[a-zA-Z0-9_.-]+$/.test(part) ||
    part === '.' || part === '..' || part.endsWith('.') ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('Expected a safe, slash-separated relative memory path.')
  }
  return parts
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

export class FileStore {
  private lockFailure: Error | undefined
  private held = false

  private constructor(readonly root: string) {}

  static async open(root: string): Promise<FileStore> {
    await mkdir(resolve(root), { mode: 0o700, recursive: true })
    return new FileStore(await realpath(root))
  }

  private path(relative: string): string {
    let path = this.root
    for (const part of validateRelative(relative)) {
      path = join(path, part)
      let info
      try { info = lstatSync(path) } catch (error) {
        if (missing(error)) continue
        throw error
      }
      if (info.isSymbolicLink()) throw new Error('Links are not permitted inside memory storage.')
    }
    return path
  }

  read(path: string, limit = maxFileBytes): string {
    let fd: number
    try { fd = openSync(this.path(path), 'r') } catch (error) {
      if (missing(error)) return ''
      throw error
    }
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.nlink !== 1 || info.size > limit) {
        throw new Error('Memory file exceeds its size limit or is not a regular file.')
      }
      const bytes = Buffer.alloc(info.size)
      let offset = 0
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
        if (!count) break
        offset += count
      }
      return bytes.subarray(0, offset).toString('utf8')
    } finally { closeSync(fd) }
  }

  list(path: string, kind: 'file' | 'directory'): string[] {
    try {
      return readdirSync(this.path(path), { withFileTypes: true })
        .filter(entry => kind === 'file' ? entry.isFile() : entry.isDirectory())
        .map(entry => entry.name)
        .sort()
    } catch (error) {
      if (missing(error)) return []
      throw error
    }
  }

  summary(path: string): string {
    // A reader never sees the journal's partial multi-file publication.
    if (this.recoveryPending()) return ''
    const text = this.read(path, summaryBytes)
    return this.recoveryPending() ? '' : text
  }

  private recoveryPending(): boolean {
    try { lstatSync(this.path(journalPath)); return true } catch (error) {
      if (missing(error)) return false
      throw error
    }
  }

  async locked<T>(action: () => Promise<T>): Promise<T> {
    let compromised: Error | undefined
    const release = await lockfile.lock(this.root, {
      lockfilePath: join(this.root, '.lock'),
      stale: 60_000, update: 10_000,
      retries: { retries: 9, minTimeout: 30, maxTimeout: 900 },
      onCompromised: error => { compromised = error; this.lockFailure = error },
    })
    this.held = true
    this.lockFailure = undefined
    try {
      if (this.recoveryPending()) await this.publish(journal.parse(JSON.parse(this.read(journalPath, 12 * maxFileBytes))))
      return await action()
    } finally {
      this.held = false
      if (!compromised) await release()
    }
  }

  async commit(writes: readonly Write[]): Promise<void> {
    this.assertLocked()
    const unique = new Map(writes.map(file => [file.path, file.text]))
    const entries = journal.parse([...unique].map(([path, text]) => ({ path, before: hash(this.read(path)), text })))
      .filter(file => file.before !== hash(file.text))
    if (!entries.length) return
    if (entries.some(file => Buffer.byteLength(file.text) > maxFileBytes)) throw new Error('Memory file size limit exceeded.')
    const raw = JSON.stringify(entries)
    if (Buffer.byteLength(raw) > 12 * maxFileBytes) throw new Error('Memory transaction size limit exceeded.')
    await this.atomicWrite(journalPath, raw)
    await this.publish(entries)
  }

  private async publish(entries: Journal): Promise<void> {
    // Check all preconditions before touching any target, including after a restart.
    for (const file of entries) {
      const current = hash(this.read(file.path))
      if (current !== file.before && current !== hash(file.text)) {
        throw new Error('A file was edited during an interrupted memory transaction: ' + file.path)
      }
    }
    for (const file of entries) {
      if (hash(this.read(file.path)) !== hash(file.text)) await this.atomicWrite(file.path, file.text)
    }
    this.assertLocked()
    await unlink(this.path(journalPath))
  }

  private assertLocked(): void {
    if (this.lockFailure) throw this.lockFailure
    if (!this.held) throw new Error('Memory write requires the storage lock.')
  }

  private async atomicWrite(relative: string, text: string): Promise<void> {
    this.assertLocked()
    const path = this.path(relative)
    await mkdir(dirname(path), { mode: 0o700, recursive: true })
    this.path(relative)
    const temp = join(dirname(path), '.' + randomUUID() + '.tmp')
    try {
      const file = await open(temp, 'wx', 0o600)
      try { await file.writeFile(text, 'utf8'); await file.sync() } finally { await file.close() }
      this.assertLocked()
      await rename(temp, this.path(relative))
    } finally {
      try { await unlink(temp) } catch (error) { if (!missing(error)) throw error }
    }
  }
}
