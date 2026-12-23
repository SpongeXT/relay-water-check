/**
 * Structural verification: package manifest, bundle format, and required files.
 */

import { access, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const check = async (relative) => {
  try {
    await access(path.join(root, relative))
  } catch {
    failures.push(`missing file: ${relative}`)
  }
}

for (const file of [
  'package.json',
  'cordis.patch.yml',
  'lib/index.js',
  'lib/client.js',
  'bin/water-check.mjs',
  'locale/zh.json',
  'locale/en.json',
  'icon.svg',
  'README.md',
]) await check(file)

const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
if (pkg.name !== 'dsh-water-check') failures.push(`unexpected package name: ${pkg.name}`)
if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') failures.push('package.json dsh.bundle.patch is wrong')
if (pkg.exports?.['./client']?.default !== './lib/client.js') failures.push('package.json ./client export is wrong')

const patch = await readFile(path.join(root, 'cordis.patch.yml'), 'utf8')
if (!patch.includes('name: dsh-water-check')) failures.push('cordis.patch.yml does not name dsh-water-check')

const client = await readFile(path.join(root, 'lib/client.js'), 'utf8')
if (!client.includes('window.__ModuleLoader__.load')) failures.push('lib/client.js is not a ModuleLoader bundle')
if (!client.includes(`id: ${JSON.stringify(pkg.name)}`)) failures.push('lib/client.js id does not match package name')

const host = await readFile(path.join(root, 'lib/index.js'), 'utf8')
if (!host.includes("export const name = 'dsh-water-check'")) failures.push('lib/index.js name mismatch')
if (!host.includes("export const inject = ['webServer', 'llm']")) failures.push('lib/index.js inject mismatch')

if (failures.length > 0) {
  console.error('verify failed:')
  for (const failure of failures) console.error(` - ${failure}`)
  process.exit(1)
}
console.log('verify ok: manifest, host entry, client bundle, and CLI files are present')
