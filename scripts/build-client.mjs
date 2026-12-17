import { readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
const id = manifest.name
const rawPath = resolve(root, 'dist', '.client-tmp', 'index.js')
const outPath = resolve(root, 'dist', 'client.js')

const body = await readFile(rawPath, 'utf8')
const allowed = new Set(['react'])
for (const match of body.matchAll(/\brequire\((['"])([^'"]+)\1\)/g)) {
  const specifier = match[2]
  if (!allowed.has(specifier)) {
    throw new Error(`client bundle purity: unexpected require(${JSON.stringify(specifier)}) in dist/client.js`)
  }
}

const wrapped = [
  `window.__ModuleLoader__.load({ id: ${JSON.stringify(id)}, factory: (require) => {`,
  'var module = { exports: {} };',
  'var exports = module.exports;',
  body.trimEnd(),
  'return module.exports;',
  '} });',
  '',
].join('\n')

await writeFile(outPath, wrapped, 'utf8')
await rm(resolve(root, 'dist', '.client-tmp'), { recursive: true, force: true })
console.log(`Built ${outPath} (${Buffer.byteLength(wrapped, 'utf8')} bytes) for ${id}`)
