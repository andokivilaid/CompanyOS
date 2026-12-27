import { describe, expect, test } from 'bun:test'

import { createProjectEnvStore, reconcileProjectEnv, type ProjectEnvStore } from '@/services/sandbox-env/project-env'

const mergeProjectEnv = (baseEnv: NodeJS.ProcessEnv, store: ProjectEnvStore) => reconcileProjectEnv({ ...baseEnv }, store)

/**
 * A revoked secret must not survive in the daemon's process env, which every
 * child it spawns inherits (`reconcileProjectEnv` after each `/kortix/env` push).
 *
 * The shell path already handles this — agent-env.sh emits an explicit
 * `unset NAME`, covered by agent-env-file.test.ts. A direct child spawn never
 * passes through BASH_ENV. If the reconcile only deleted the names still
 * granted, a revoked value would survive from the daemon's process.env.
 */
describe('reconcileProjectEnv — revocation', () => {
  test('a revoked BOOT secret is cleared, not carried over from process.env', () => {
    const bootEnv = {
      KORTIX_PROJECT_SECRETS_REVISION: 'r1',
      KORTIX_PROJECT_SECRET_NAMES: 'STRIPE_KEY,GITHUB_TOKEN',
      STRIPE_KEY: 'sk_live_boot',
      GITHUB_TOKEN: 'ghp_boot',
    }
    const store = createProjectEnvStore(bootEnv)

    // Owner deletes STRIPE_KEY. The server re-derives and pushes only what is
    // still granted — a revoked name is never in `names` (sandbox-env-names.ts:35).
    store.apply({ revision: 'r2', env: { GITHUB_TOKEN: 'ghp_boot' }, names: ['GITHUB_TOKEN'] })

    const merged = mergeProjectEnv(bootEnv, store)
    expect(merged.STRIPE_KEY).toBeUndefined()
    expect(merged.GITHUB_TOKEN).toBe('ghp_boot')
  })

  test('a secret ADDED mid-session and then revoked is also cleared', () => {
    // Not covered by the boot-name list: this name never existed at boot, so an
    // unset derived from KORTIX_PROJECT_SECRET_NAMES would miss it entirely.
    const bootEnv = {
      KORTIX_PROJECT_SECRETS_REVISION: 'r1',
      KORTIX_PROJECT_SECRET_NAMES: 'GITHUB_TOKEN',
      GITHUB_TOKEN: 'ghp_boot',
    }
    const store = createProjectEnvStore(bootEnv)

    store.apply({
      revision: 'r2',
      env: { GITHUB_TOKEN: 'ghp_boot', ADDED_KEY: 'added_value' },
      names: ['ADDED_KEY', 'GITHUB_TOKEN'],
    })
    // …then removed again.
    store.apply({ revision: 'r3', env: { GITHUB_TOKEN: 'ghp_boot' }, names: ['GITHUB_TOKEN'] })

    // Simulate the value having reached the live process env while it was granted.
    const liveEnv = { ...bootEnv, ADDED_KEY: 'added_value' }
    const merged = mergeProjectEnv(liveEnv, store)
    expect(merged.ADDED_KEY).toBeUndefined()
    expect(merged.GITHUB_TOKEN).toBe('ghp_boot')
  })

  test('a rotated secret takes the new value, not the boot one', () => {
    const bootEnv = {
      KORTIX_PROJECT_SECRETS_REVISION: 'r1',
      KORTIX_PROJECT_SECRET_NAMES: 'API_KEY',
      API_KEY: 'old',
    }
    const store = createProjectEnvStore(bootEnv)
    store.apply({ revision: 'r2', env: { API_KEY: 'new' }, names: ['API_KEY'] })
    expect(mergeProjectEnv(bootEnv, store).API_KEY).toBe('new')
  })

  test('unrelated environment is left alone', () => {
    const bootEnv = {
      KORTIX_PROJECT_SECRETS_REVISION: 'r1',
      KORTIX_PROJECT_SECRET_NAMES: 'API_KEY',
      API_KEY: 'v',
      PATH: '/usr/bin',
      HOME: '/root',
    }
    const store = createProjectEnvStore(bootEnv)
    store.apply({ revision: 'r2', env: {}, names: [] })
    const merged = mergeProjectEnv(bootEnv, store)
    expect(merged.API_KEY).toBeUndefined()
    expect(merged.PATH).toBe('/usr/bin')
    expect(merged.HOME).toBe('/root')
  })
})

describe('project env store — what a push may carry', () => {
  test('a reserved KORTIX_* name is never stored or exported, and never overwrites the daemon credential', () => {
    // KORTIX_* is the platform's namespace: a project secret named KORTIX_TOKEN
    // would otherwise replace the sandbox credential in every child env.
    const store = createProjectEnvStore({} as NodeJS.ProcessEnv)
    const update = store.apply({
      revision: 'r1',
      env: { OLD_SECRET: 'new', KORTIX_TOKEN: 'blocked' },
      names: ['OLD_SECRET', 'KORTIX_API_URL'],
    })

    expect(update.names).toEqual(['OLD_SECRET'])
    expect(store.snapshot().env).toEqual({ OLD_SECRET: 'new' })
    expect(mergeProjectEnv({ KORTIX_TOKEN: 'sandbox-token' } as NodeJS.ProcessEnv, store)).toEqual({
      KORTIX_TOKEN: 'sandbox-token',
      OLD_SECRET: 'new',
    })
  })

  test('names are upper-cased and non-string values are dropped', () => {
    const store = createProjectEnvStore({} as NodeJS.ProcessEnv)
    store.apply({ revision: 'r1', env: { api_key: 'v', COUNT: 3, FLAG: true, NOTE: 'ok' } as Record<string, unknown> })

    expect(store.snapshot().env).toEqual({ API_KEY: 'v', NOTE: 'ok' })
  })
})

/**
 * A value no env var can carry must never reach the daemon's process.env:
 * every child inherits it, so one NUL byte (Bun refuses the spawn and prints
 * the value) or one 1 MiB value (E2BIG) made every shell, tool call and
 * subagent in the sandbox fail. Reproduced on dev 2026-12-02.
 */
describe('reconcileProjectEnv — values an env var cannot carry', () => {
  const NUL = String.fromCharCode(0)

  test('a NUL value and a 1 MiB value are withheld, the good ones arrive, and a child still spawns', () => {
    const store = createProjectEnvStore({})
    const env: Record<string, string> = {}
    for (let i = 0; i < 8; i++) env[`GOOD_${i}`] = `value-${i}`
    env.KV_T_NUL = `before${NUL}after`
    env.KV_T_1M = 'C'.repeat(1024 * 1024)
    store.apply({ revision: 'r1', env, names: Object.keys(env) })

    const merged = mergeProjectEnv({ PATH: process.env.PATH }, store)
    expect(merged.KV_T_NUL).toBeUndefined()
    expect(merged.KV_T_1M).toBeUndefined()
    for (let i = 0; i < 8; i++) expect(merged[`GOOD_${i}`]).toBe(`value-${i}`)

    const child = Bun.spawnSync(['/bin/sh', '-c', 'printf %s "$GOOD_3"'], { env: merged as Record<string, string> })
    expect(child.exitCode).toBe(0)
    expect(child.stdout.toString()).toBe('value-3')
  })

  test('a value that was delivered and is replaced by a NUL value is cleared from process.env', () => {
    const store = createProjectEnvStore({})
    store.apply({ revision: 'r1', env: { TOKEN: 'ok' }, names: ['TOKEN'] })
    const target: NodeJS.ProcessEnv = { PATH: process.env.PATH }
    reconcileProjectEnv(target, store)
    expect(target.TOKEN).toBe('ok')

    store.apply({ revision: 'r2', env: { TOKEN: `x${NUL}` }, names: ['TOKEN'] })
    reconcileProjectEnv(target, store)
    expect(target.TOKEN).toBeUndefined()
    expect(Bun.spawnSync(['/bin/true'], { env: target as Record<string, string> }).exitCode).toBe(0)
  })
})
