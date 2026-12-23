/**
 * Copy the MCP server sources into the Capy plugin folder and keep its
 * package.json / plugin.json versions in step with the root package.
 */

import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const target = path.join(root, 'capy-plugin')
const files = [
  'bin/water-check-mcp.mjs',
  'src/core/audit.mjs',
  'src/core/fingerprint.mjs',
  'src/core/format.mjs',
  'src/core/jobs.mjs',
  'src/core/options.mjs',
  'src/core/payload.mjs',
  'src/core/probe-call.mjs',
  'src/core/report.mjs',
  'src/core/token-estimate.mjs',
  'src/core/ttl.mjs',
  'src/standalone/transport.mjs',
]

for (const file of files) {
  const destination = path.join(target, file)
  await mkdir(path.dirname(destination), { recursive: true })
  await cp(path.join(root, file), destination)
}

const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const pluginPkg = {
  name: 'relay-water-check-capy',
  version: pkg.version,
  private: true,
  type: 'module',
  description: 'Capy plugin: relay water check MCP server (TTL, billing audit, model fingerprint).',
  license: pkg.license,
}
await writeFile(path.join(target, 'package.json'), `${JSON.stringify(pluginPkg, null, 2)}\n`, 'utf8')

const pluginPath = path.join(target, 'plugin.json')
const plugin = JSON.parse(await readFile(pluginPath, 'utf8'))
plugin.version = pkg.version
await writeFile(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`, 'utf8')

console.log(`synced capy-plugin (${files.length} files, version ${pkg.version})`)
