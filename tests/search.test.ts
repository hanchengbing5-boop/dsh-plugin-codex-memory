import assert from 'node:assert/strict'
import { mkdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { readMemory, searchMemory } from '../src/read-path/search.js'
import { scopesFor } from '../src/types.js'
import { fixture } from './helpers.js'

test('ranks Chinese and English hits and returns an exact heading range within the workspace', async test => {
  const { files } = await fixture(test)
  const local = scopesFor('workspace', files.root)[0]!
  const other = scopesFor('workspace', join(files.root, 'other'))[0]!
  await files.locked(() => files.commit([
    { path: 'global/MEMORY.md', text: '# Memory\n## General\nA build is sometimes useful.\n' },
    { path: local + '/MEMORY.md', text: '# Manual\n## 编译部署\n运行 pnpm build 生成产物。\n### 产物\n使用 dist。\n## 其他\n一般设置。\n' },
    { path: other + '/MEMORY.md', text: '## 编译部署\n别的项目私有内容。\n' },
  ]))
  const hits = searchMemory(files, ['global', local], '编译部署 pnpm build', 'all', 5)
  assert.equal(hits[0]?.heading, '编译部署')
  assert.equal(hits[0]?.startLine, 2)
  assert.equal(hits[0]?.endLine, 3)
  assert.ok(hits.every(hit => !hit.path.startsWith(other + '/')))
  const read = readMemory(files, [local], { path: 'MEMORY.md', heading: '编译部署' })
  assert.match(read, /5 \| 使用 dist/)
  assert.doesNotMatch(read, /一般设置/)
  for (const path of ['../../README.md', 'C:/a.md', 'global/MEMORY.md', other + '/MEMORY.md', 'MEMORY.md:stream', 'raw_memories.md']) {
    assert.throws(() => readMemory(files, [local], { path }))
  }
})

test('excerpt centers on the matched term instead of the start of a long section', async test => {
  const { files } = await fixture(test)
  const local = scopesFor('workspace', files.root)[0]!
  const deep = '甲乙丙丁'.repeat(200) + ' UNIQUE_DEEP_TERM_XYZ ' + '戊己庚辛'.repeat(20)
  await files.locked(() => files.commit([
    { path: local + '/MEMORY.md', text: '# Manual\n## 长条目\n' + deep + '\n' },
  ]))
  const hits = searchMemory(files, [local], 'UNIQUE_DEEP_TERM_XYZ', 'memory', 3)
  assert.equal(hits.length, 1)
  assert.ok(hits[0]!.excerpt.includes('UNIQUE_DEEP_TERM_XYZ'), 'excerpt should contain the matched term')
  assert.ok(hits[0]!.excerpt.length <= 541)
})

test('does not read through a linked directory', async test => {
  const { files } = await fixture(test)
  await mkdir(join(files.root, 'outside'))
  await symlink(join(files.root, 'outside'), join(files.root, 'global'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => readMemory(files, ['global'], { path: 'MEMORY.md' }), /Links/)
})
