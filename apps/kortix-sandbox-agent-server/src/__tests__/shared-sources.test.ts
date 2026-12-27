/**
 * kortixd bundles a few files from outside this package (the API contract,
 * the SDK's message-id codec, the voice runtime) through tsconfig paths. `KORTIXD_SHARED_SOURCES`
 * names them: apps/api fingerprints them with this source, so a change to one
 * rebuilds sandbox images, and the Dockerfiles copy them into the build stage.
 * An import missing from that list ships a binary whose image never rebuilds,
 * or a Docker build that cannot resolve it.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { KORTIXD_SHARED_SOURCES } from '@kortix/api-contract/sandbox-layout'

const APP = resolve(import.meta.dir, '../..')
const REPO = resolve(APP, '../..')

/**
 * tsconfig.json `paths` for the two shared roots, as repo-relative files. A
 * contract module that is a directory (`session-log/`) bundles every file in it.
 */
function sharedFilesFor(specifier: string): string[] | null {
  const shared = /^@kortix\/shared\/(ssrf-guard|peer-message-prompt|workspace-tree(?:-client|-fs)?)$/.exec(specifier)
  if (shared) return [`packages/shared/src/${shared[1]}.ts`]
  if (specifier === '@kortix/sdk/wire-message-id') return ['packages/sdk/src/core/session/wire-message-id.ts']
  // The wire value sets: the contract file is a re-export stub over the
  // canonical `@kortix/sdk/wire-values` file, so the standalone bundle needs
  // both copied in and listed in KORTIXD_SHARED_SOURCES.
  if (specifier === '@kortix/api-contract/wire-values') return ['packages/api-contract/src/wire-values.ts', 'packages/sdk/src/core/wire-values.ts']
  // The voice package bundles whole: its entry imports the rest of its src/.
  if (specifier === '@kortix/voice/kortix') return ['packages/voice/src']
  const contract = /^@kortix\/api-contract\/([a-z-]+)$/.exec(specifier)
  if (!contract) return null
  const dir = `packages/api-contract/src/${contract[1]}`
  if (!existsSync(join(REPO, dir))) return [`${dir}.ts`]
  return readdirSync(join(REPO, dir))
    .filter((name) => name.endsWith('.ts'))
    .map((name) => `${dir}/${name}`)
}

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : productionFiles(path)
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : []
  })
}

const imported = new Map<string, string>()
for (const file of productionFiles(join(APP, 'src'))) {
  // Static `from '…'` and dynamic `import('…')`: bun bundles both, so the build needs both.
  for (const match of readFileSync(file, 'utf8').matchAll(/(?:from |import\()'(@kortix\/[^']+)'/g)) {
    const shared = sharedFilesFor(match[1]!)
    if (shared) for (const path of shared) imported.set(path, relative(APP, file))
    else throw new Error(`${relative(APP, file)} imports ${match[1]}, which kortixd cannot resolve standalone`)
  }
}

// A shared source also imports siblings by relative path (for example
// workspace-tree-client -> ./utils/string). bun bundles them into the daemon
// binary too, so the Dockerfiles must copy them and the fingerprint must hash them.
const pending = [...imported.keys()]
while (pending.length > 0) {
  const path = pending.pop()
  if (!path || !path.endsWith('.ts')) continue // a directory entry covers every file in it
  const source = readFileSync(join(REPO, path), 'utf8')
  for (const match of source.matchAll(/(?:from |import\()'(\.[^']+)'/g)) {
    const specifier = match[1]
    if (!specifier) continue
    const base = resolve(REPO, path, '..', specifier)
    const target = [`${base}.ts`, join(base, 'index.ts')].find((candidate) => existsSync(candidate))
    if (!target) throw new Error(`${path} imports ${match[1]}, which does not resolve to a file`)
    const dependency = relative(REPO, target)
    if (imported.has(dependency)) continue
    imported.set(dependency, path)
    pending.push(dependency)
  }
}

describe('the files kortixd bundles from outside its package', () => {
  test('the wire-value stub resolves the vendored SDK file it re-exports', async () => {
    const api = await import('@kortix/api-contract/wire-values')
    const sdk = await import('@kortix/sdk/wire-values')
    expect(api.THREAD_STATUSES).toBe(sdk.THREAD_STATUSES)
    expect(api.RUNTIME_CAPABILITIES).toBe(sdk.RUNTIME_CAPABILITIES)
    expect(api.THREAD_STATUSES).toEqual(['idle', 'busy', 'retry', 'compacting'])
  })

  test('KORTIXD_SHARED_SOURCES lists exactly the files the daemon imports', () => {
    expect([...imported.keys()].sort()).toEqual([...KORTIXD_SHARED_SOURCES].sort())
  })

  test.each(['apps/sandbox/Dockerfile', 'apps/api/Dockerfile'])('%s copies every one into the build stage', (dockerfile) => {
    const text = readFileSync(join(REPO, dockerfile), 'utf8')
    for (const file of KORTIXD_SHARED_SOURCES) {
      const copied = file.startsWith('packages/api-contract/')
        ? text.includes('COPY packages/api-contract /repo/packages/api-contract')
        : text.includes(`COPY ${file} /repo/${file}`)
      expect(copied, file).toBe(true)
    }
  })
})
