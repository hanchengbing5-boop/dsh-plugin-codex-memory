import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { hash, stateSchema, type State } from '../types.js'
import type { FileStore } from './fs-store.js'

const statePath = '.internal/state.json'
const stateDomain = defineDomain({
  name: 'codex_memory_state', version: 1, layout: 'per-record',
  tables: { roots: { valueSchema: stateSchema } },
})

export class StateStore {
  private constructor(
    private readonly files: FileStore,
    private readonly publish: (state: State) => Promise<void>,
    readonly close: () => Promise<void>,
  ) {}

  static async open(files: FileStore, facility?: DomainFacility): Promise<StateStore> {
    const domain = await facility?.open(stateDomain)
    const key = hash(files.root)
    const table = domain?.table('roots')
    return new StateStore(
      files,
      async state => { await table?.put(key, state) },
      async () => { await domain?.close() },
    )
  }

  read(): State {
    const state = this.files.read(statePath)
    return state ? stateSchema.parse(JSON.parse(state)) : { sessions: {}, consolidation: {} }
  }

  async commit(state: State, documents: readonly { path: string; text: string }[] = []): Promise<void> {
    // The file journal couples cursor advancement with Markdown. The domain is a private status projection.
    await this.files.commit([...documents, { path: statePath, text: JSON.stringify(state, null, 2) + '\n' }])
    await this.publish(state)
  }

  async refresh(): Promise<void> { await this.publish(this.read()) }
}
