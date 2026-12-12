import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { ScopeId } from '../types.js'

const run = promisify(execFile)

function pathspecs(scope: ScopeId): string[] {
  return [
    scope + '/MEMORY.md', scope + '/memory_summary.md', scope + '/raw_memories.md',
    ':(glob)' + scope + '/rollout_summaries/*.md',
    ':(glob)' + scope + '/skills/*/SKILL.md',
    ':(glob)' + scope + '/.archive/*.md',
    ':(glob)' + scope + '/.archive/*.json',
  ]
}

export class GitBackup {
  constructor(readonly root: string) {}

  private async git(args: string[]): Promise<string> {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
    const { stdout } = await run('git', [
      '-c', 'core.hooksPath=.git/codex-memory-hooks-disabled',
      '-c', 'commit.gpgsign=false',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.quotePath=false',
      ...args,
    ], {
      cwd: this.root, env, timeout: 8000, maxBuffer: 1024 * 1024, windowsHide: true,
    })
    return stdout.trim()
  }

  private async check(create: boolean): Promise<boolean> {
    try {
      const gitDir = await lstat(join(this.root, '.git'))
      if (!gitDir.isDirectory() || gitDir.isSymbolicLink()) throw new Error('Memory Git metadata must be a local directory.')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (!create) return false
      await this.git(['init', '--quiet'])
    }
    const top = await realpath(await this.git(['rev-parse', '--show-toplevel']))
    if (top !== this.root) throw new Error('Memory snapshots require a repository rooted in the memory directory.')
    return true
  }

  async commit(scope: ScopeId, count: number): Promise<void> {
    await this.check(true)
    const candidates = pathspecs(scope)
    // Select existing and tracked files. Unmatched patterns make add fail on some Git releases.
    const selected = new Set((await this.git(['ls-files', '-co', '--exclude-standard', '--', ...candidates]))
      .split(/\r?\n/).filter(path => /^[\w./-]+$/.test(path)))
    if (!selected.size) return
    const paths = [...selected]
    await this.git(['add', '-A', '--', ...paths])
    if (!(await this.git(['diff', '--cached', '--name-only', '--', ...paths]))) return
    await this.git([
      '-c', 'user.name=DSH Memory', '-c', 'user.email=dsh-memory@localhost',
      'commit', '--quiet', '--only', '-m', 'chore(memory): consolidate ' + count + ' raw memories',
      '--', ...paths,
    ])
  }

  async history(scope: ScopeId, diff: boolean): Promise<string> {
    if (!await this.check(false)) return 'No Git snapshots yet.'
    try {
      const output = await this.git(diff
        ? ['log', '-p', '-3', '--no-ext-diff', '--no-textconv', '--', ...pathspecs(scope)]
        : ['log', '-5', '--format=%h %cs %s', '--', ...pathspecs(scope)])
      return output.slice(0, 12_000) || 'No Git snapshots for this scope.'
    } catch (error) {
      if (/does not have any commits yet/.test(String(error))) return 'No Git snapshots yet.'
      throw error
    }
  }
}
