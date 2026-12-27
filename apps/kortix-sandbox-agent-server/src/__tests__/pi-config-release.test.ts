/**
 * Config releases on pi, at the decision level: `createPiConfigReleases` with a
 * fake runtime (`idle`, `reconfigure`) against a fake API — real Git
 * repositories, real archives, a real release store on disk.
 * The black-box path through the daemon's HTTP surface is in pi-harness.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import type { Config } from '@/lib/config/config'
import { createPiConfigReleases, type PiConfigReleases } from '@/harness/pi/config-release'
import { createPiControlService } from '@/harness/pi/control'
import { readBootConfigPointer, readQuarantine, readReleaseManifest, releaseDir, verifyRelease } from '@/services/config-provider/boot-config'
import { ConvergeBusyError } from '@/services/config-provider/release'
import { compiledAgentConfigFromEnv } from '@/services/config-provider/compiled-agent-config'
import { MAX_ENV_STRING_BYTES, envStringBytes } from '@kortix/api-contract/compiled-agent-config-env'
import { createProjectEnvStore } from '@/services/sandbox-env/project-env'
import { createEnvRouter } from '@/routes/kortix/env'
import { resetSessionTokenHealthForTests } from '@/lib/kortix-api/session-token-health'
import {
  FEATURE_DISABLED,
  buildRelease,
  buildVolumeRelease,
  commitAll,
  git,
  governanceEtag,
  initRepo,
  publishRelease,
  serveRelease,
  serveSnapshot,
  startFakeApi,
  write,
  type BuiltRelease,
  type FakeApi,
} from './helpers/config-release-fixtures'

const TOKEN = 'sandbox-token'
const PROVISIONED = '{"schema":3,"default_agent":"build","agent":{"build":{"prompt":"provisioned at boot"}}}'

let api: FakeApi
let tmp: string
let repo: string
let root: string
let noticePath: string

beforeEach(() => {
  api = startFakeApi(TOKEN)
  tmp = mkdtempSync(join(tmpdir(), 'pi-config-release-'))
  repo = join(tmp, 'repo')
  root = join(tmp, 'store')
  noticePath = join(tmp, 'notice', 'config-release.md')
  mkdirSync(join(tmp, 'managed'), { recursive: true })
  initRepo(repo)
  resetSessionTokenHealthForTests()
})

afterEach(() => {
  api.stop()
  resetSessionTokenHealthForTests()
  // Releases are sealed read-only.
  spawnSync('chmod', ['-R', 'u+w', tmp])
  rmSync(tmp, { recursive: true, force: true })
})

const governance = (prompt: string) => JSON.stringify({ schema: 3, default_agent: 'build', agent: { build: { prompt } } })

/** Commit kortix.yaml with one registered skill and serve its release with `prompt` as the agent. */
function release(skill: string, prompt: string): BuiltRelease {
  write(repo, 'kortix.yaml', `skills:\n  ${skill}: skills/${skill}\n`)
  write(repo, `skills/${skill}/SKILL.md`, `---\nname: ${skill}\ndescription: ${skill} skill\n---\nBody.\n`)
  const commit = commitAll(repo, skill)
  return buildRelease(repo, commit, { projectId: 'proj-1', governance: governance(prompt) })
}

function create(
  env: NodeJS.ProcessEnv = { KORTIX_COMPILED_AGENT_CONFIG: PROVISIONED },
  opts: { api?: null } = {},
  checkout: Partial<Config> = {},
) {
  const sessionEnv: NodeJS.ProcessEnv = { KORTIX_SESSION_ID: 'sess-1', ...env }
  const releases = createPiConfigReleases({
    cfg: { apiUrl: api.url, projectId: 'proj-1', sandboxToken: TOKEN, ...checkout } as Config,
    env: sessionEnv,
    root,
    noticePath,
    managedSkillsDir: join(tmp, 'managed'),
    ...opts,
  })
  return { releases, env: sessionEnv }
}

function fakeRuntime(opts: { refuse?: string } = {}) {
  const state = { idle: true, reconfigures: 0, restarts: 0, refuse: opts.refuse ?? null }
  return {
    state,
    idle: () => state.idle,
    async reconfigure() {
      state.reconfigures += 1
      if (state.refuse) throw new Error(state.refuse)
    },
    async restart() {
      state.restarts += 1
      if (state.refuse) throw new Error(state.refuse)
    },
  }
}

describe('pi config releases: boot', () => {
  test('the desired release decides the governance and the skills, and it is proven on disk', async () => {
    const one = release('deploy', 'from release one')
    serveRelease(api, one)
    const { releases, env } = create()

    await releases.boot()

    const id = one.descriptor.release_id!
    expect(releases.report()).toEqual({
      release_id: id,
      desired_release_id: id,
      source: 'release',
      mode: 'follow-base',
      proven: true,
      fallback_reason: null,
      failed_release_id: null,
    })
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(governance('from release one'))
    expect(env.KORTIX_COMPILED_AGENT_CONFIG_ETAG).toBe(one.descriptor.compiled_governance_etag!)
    expect(releases.projectRoot()).toBe(releaseDir(root, id))
    expect(existsSync(join(releaseDir(root, id), 'skills', 'deploy', 'SKILL.md'))).toBe(true)
    // Sealed: an agent's write fails where it happens.
    expect(statSync(join(releaseDir(root, id), 'skills', 'deploy', 'SKILL.md')).mode & 0o222).toBe(0)
    expect((await readBootConfigPointer(root))?.release_id).toBe(id)
    expect(releases.sourceCommit()).toBe(one.descriptor.source_commit)
    expect(releases.governanceOwned()).toBe(true)
    const notice = releases.notice()!
    expect(notice).toContain(one.descriptor.source_commit!.slice(0, 12))
    expect(notice).toContain('`kortix.yaml`')
    expect(notice).not.toContain('/workspace/kortix.yaml')
    expect(notice).not.toContain('kortix.yaml has issues')
    // A second call joins the first; nothing is fetched again.
    const requests = api.descriptorRequests.length
    await releases.boot()
    expect(api.descriptorRequests.length).toBe(requests)
  })

  test('the config never comes from the checkout: a box at the release commit still downloads it', async () => {
    const one = release('deploy', 'from the archive')
    serveRelease(api, one)
    // `repo` is the release commit, checked out: exactly what /workspace holds on a fresh box.
    const { releases } = create(undefined, {}, { projectTarget: repo, baseSha: one.descriptor.source_commit! })
    const marks: string[] = []

    await releases.boot((label) => marks.push(label))

    const id = one.descriptor.release_id!
    expect(releases.report()).toMatchObject({ release_id: id, source: 'release', proven: true, fallback_reason: null })
    expect(api.archiveRequests).toHaveLength(1)
    expect(marks).toEqual(['config-release-fetched', 'config-release-archive', 'config-release-proven'])
    // The boot names the tip it was created on, so the API can skip a redundant mirror fetch.
    expect((api.descriptorRequests[0]!.body as { base_sha?: string }).base_sha).toBe(one.descriptor.source_commit!)
    // A convergence never does: it is how a box learns of a push the API has not fetched.
    await releases.converge(fakeRuntime())
    expect((api.descriptorRequests.at(-1)!.body as { base_sha?: string }).base_sha).toBeUndefined()
  })

  test('a published release boots from the store alone: no API request', async () => {
    const one = release('deploy', 'published')
    const { releases, env } = create(undefined, {}, { configRelease: publishRelease(api, one) })
    const marks: string[] = []

    await releases.boot((label) => marks.push(label))

    const id = one.descriptor.release_id!
    expect(releases.report()).toMatchObject({ release_id: id, desired_release_id: id, source: 'release', proven: true, fallback_reason: null })
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(governance('published'))
    expect(existsSync(join(releaseDir(root, id), 'skills', 'deploy', 'SKILL.md'))).toBe(true)
    expect(marks).toEqual(['config-release-published', 'config-release-archive', 'config-release-proven'])
    expect(api.descriptorRequests).toHaveLength(0)
    expect(api.archiveRequests).toHaveLength(0)
    // The descriptor and the archive, from signed URLs: the sandbox token never reaches storage.
    expect(api.storageRequests.map((r) => r.path).sort()).toEqual([`/releases/${id}.json`, `/signed/${one.descriptor.config_tree_id}`])
    expect(api.storageRequests.every((r) => r.authorization === null)).toBe(true)
  })

  test('an expired or unreadable published release: the box asks the route, as before', async () => {
    const one = release('deploy', 'from the route')
    serveRelease(api, one)
    const expired = create(undefined, {}, { configRelease: publishRelease(api, one, { expiresInMs: 10_000 }) })
    const marks: string[] = []
    await expired.releases.boot((label) => marks.push(label))
    expect(marks[0]).toBe('config-release-fetched')
    expect(api.descriptorRequests).toHaveLength(1)
    expect(expired.releases.report()).toMatchObject({ release_id: one.descriptor.release_id, proven: true })

    // The store lost the descriptor.
    const lost = publishRelease(api, one)
    api.storageObjects.clear()
    root = join(tmp, 'store-2') // A new box: nothing on disk.
    const unreadable = create(undefined, {}, { configRelease: lost })
    await unreadable.releases.boot()
    expect(api.descriptorRequests).toHaveLength(2)
    expect(unreadable.releases.report()).toMatchObject({ release_id: one.descriptor.release_id, proven: true })
  })

  test('retained bytes do not authorize an unproven, unrelated, tampered or missing fallback', async () => {
    const one = release('deploy', 'old')
    serveRelease(api, one)
    await create().releases.boot()
    const pointer = await readBootConfigPointer(root)
    expect(pointer).not.toBeNull()
    if (!pointer) throw new Error('fixture did not prove its release')
    const two = release('review', 'unavailable')
    api.respond({ status: 200, json: two.descriptor })
    api.archiveOverride = { status: 500, json: { error: 'store down' } }
    for (const candidate of [
      { ...pointer, proven: false },
      { ...pointer, dir: repo },
      { ...pointer, dir: join(root, 'f'.repeat(64)) },
    ]) {
      writeFileSync(join(root, 'current.json'), JSON.stringify(candidate))
      const { releases } = create()
      await releases.boot()
      expect(releases.projectRoot()).toBeNull()
      expect(releases.report().source).toBe('image-default')
    }
    writeFileSync(join(root, 'current.json'), JSON.stringify(pointer))
    const skill = join(pointer.dir, 'skills/deploy/SKILL.md')
    chmodSync(skill, 0o644)
    writeFileSync(skill, 'tampered')
    const tampered = create().releases
    await tampered.boot()
    expect(tampered.projectRoot()).toBeNull()
    chmodSync(join(pointer.dir, 'skills/deploy'), 0o755)
    rmSync(skill)
    const missing = create().releases
    await missing.boot()
    expect(missing.projectRoot()).toBeNull()
  })

  test('a published archive the store cannot deliver is downloaded through the API', async () => {
    const one = release('deploy', 'archive through the API')
    const configRelease = publishRelease(api, one)
    // The signed archive URL answers the wrong bytes; the API archive route has the right ones.
    api.storageObjects.set(`/signed/${one.descriptor.config_tree_id}`, Buffer.from('not the archive'))
    const { releases } = create(undefined, {}, { configRelease })
    const marks: string[] = []

    await releases.boot((label) => marks.push(label))

    expect(releases.report()).toMatchObject({ release_id: one.descriptor.release_id, source: 'release', proven: true })
    expect(marks).toEqual(['config-release-published', 'config-release-archive', 'config-release-proven'])
    expect(api.descriptorRequests).toHaveLength(0)
    expect(api.archiveRequests).toHaveLength(1)
  })

  test('a release with no archive and no snapshot yet is fetched from the project remote, into its own directory', async () => {
    const one = release('deploy', 'from git')
    api.respond({ status: 200, json: { ...one.descriptor, format: 'config-release-v3', archive: null, snapshot: null } })
    const { releases } = create(undefined, {}, { repoUrl: repo })
    const marks: string[] = []

    await releases.boot((label) => marks.push(label))

    const id = one.descriptor.release_id!
    expect(releases.report()).toMatchObject({ release_id: id, source: 'release', proven: true, fallback_reason: null })
    expect(marks).toContain('config-release-git')
    expect(existsSync(join(releaseDir(root, id), 'skills', 'deploy', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(releaseDir(root, id), '.git'))).toBe(false)
    expect(readdirSync(root).filter((name) => name.endsWith('.git'))).toEqual([])
  })

  test('a release no source holds runs the image default and says why', async () => {
    const one = release('deploy', 'no source')
    api.respond({ status: 200, json: { ...one.descriptor, format: 'config-release-v3', archive: null, snapshot: null } })
    const { releases } = create(undefined, {}, { projectTarget: repo })

    await releases.boot()

    expect(releases.report()).toMatchObject({ release_id: null, desired_release_id: one.descriptor.release_id, source: 'image-default', proven: true })
    expect(releases.report().fallback_reason).toContain('the API has no project snapshot of this commit yet')
    expect(releases.report().fallback_reason).toContain('this box has no project remote')
    expect(api.archiveRequests).toEqual([])
  })

  test('a release over the archive cap (v3, no archive) boots from the project snapshot', async () => {
    const one = release('deploy', 'from the snapshot')
    api.respond({
      status: 200,
      json: { ...one.descriptor, format: 'config-release-v3', archive: null, snapshot: serveSnapshot(api, repo, one.descriptor.source_commit!) },
    })
    const { releases } = create()

    await releases.boot()

    const id = one.descriptor.release_id!
    expect(releases.report()).toMatchObject({ release_id: id, source: 'release', proven: true, fallback_reason: null })
    expect(existsSync(join(releaseDir(root, id), 'skills', 'deploy', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(releaseDir(root, id), '.git'))).toBe(false)
    expect(api.archiveRequests).toEqual([])
    expect(api.storageRequests).toHaveLength(1)
  })

  test('config releases off: pi reads the working tree, and a stale notice is removed', async () => {
    write(join(tmp, 'notice'), 'config-release.md', 'left over from an earlier boot')
    api.respond(FEATURE_DISABLED)
    const { releases, env } = create()

    await releases.boot()

    expect(releases.report()).toMatchObject({ source: 'workspace', release_id: null, desired_release_id: null, proven: true })
    expect(releases.projectRoot()).toBeUndefined()
    expect(existsSync(noticePath)).toBe(false)
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(PROVISIONED)
    expect(releases.governanceOwned()).toBe(false)
  })

  test('no API to ask: the working tree, as before config releases', async () => {
    const { releases } = create(undefined, { api: null })
    await releases.boot()
    expect(releases.report().source).toBe('workspace')
    expect(api.descriptorRequests.length).toBe(0)
  })

  test('the archive cannot be fetched: the last release this box proved, then the image default', async () => {
    const one = release('deploy', 'from release one')
    serveRelease(api, one)
    await create().releases.boot()

    // The next boot of the same box: a new release whose archive the store cannot serve.
    const two = release('review', 'from release two')
    api.respond({ status: 200, json: two.descriptor })
    api.archiveOverride = { status: 500, json: { error: 'store down' } }
    const { releases, env } = create()
    await releases.boot()

    const report = releases.report()
    expect(report).toMatchObject({
      release_id: one.descriptor.release_id,
      desired_release_id: two.descriptor.release_id,
      source: 'release',
      proven: true,
      failed_release_id: null,
    })
    expect(report.fallback_reason).toContain(`release ${two.descriptor.release_id!.slice(0, 12)} could not be built`)
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(governance('from release one'))
    // Not the release's fault: nothing is quarantined, and the next trigger retries it.
    expect(await readQuarantine(root)).toEqual({})

    // A box that never proved anything: the image default, with the provisioned governance.
    spawnSync('chmod', ['-R', 'u+w', root])
    rmSync(root, { recursive: true, force: true })
    const empty = create()
    await empty.releases.boot()
    expect(empty.releases.report()).toMatchObject({ source: 'image-default', release_id: null, proven: true })
    expect(empty.releases.report().fallback_reason).toContain('could not be built')
    expect(empty.releases.projectRoot()).toBeNull()
    expect(empty.releases.notice()).toBeNull()
    expect(empty.env.KORTIX_COMPILED_AGENT_CONFIG).toBe(PROVISIONED)
  })

  test('a governance-only release: the image default with the release governance and no project skills', async () => {
    const gov = governance('governance only')
    api.respond({
      status: 200,
      json: {
        format: 'config-release-v2',
        release_id: null,
        mode: 'follow-base',
        source_commit: null,
        config_tree_id: null,
        archive: null,
        files: null,
        compiled_governance: gov,
        compiled_governance_etag: '0123456789abcdef',
        reason: null,
      },
    })
    const { releases, env } = create()
    await releases.boot()
    expect(releases.report()).toMatchObject({ source: 'image-default', proven: true, fallback_reason: null })
    expect(releases.report().release_id).toMatch(/^[0-9a-f]{64}$/)
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(gov)
    expect(releases.projectRoot()).toBeNull()
  })
})

describe('pi config releases: convergence', () => {
  test('bootstrap paths survive three releases and a daemon boot without rerunning business commands', async () => {
    write(repo, 'scripts/bounded-job', '#!/bin/sh\nprintf "bootstrap:%s\\n" "$1"\n')
    chmodSync(join(repo, 'scripts/bounded-job'), 0o755)
    const one = release('deploy', 'first')
    serveRelease(api, one)
    const { releases } = create()
    await releases.boot()
    const firstRoot = releases.projectRoot() ?? ''
    const helper = join(firstRoot, 'scripts/bounded-job')
    const scriptsLink = join(tmp, 'scripts')
    symlinkSync(join(firstRoot, 'scripts'), scriptsLink)
    const runtime = fakeRuntime()
    for (const name of ['second', 'third']) {
      serveRelease(api, release(name, name))
      expect((await releases.converge(runtime)).outcome).toBe('applied')
    }
    const rebooted = create().releases
    await rebooted.boot()
    for (const loop of ['triage-startup', 'infra-startup']) {
      for (const path of [helper, join(scriptsLink, 'bounded-job')]) {
        const result = spawnSync(path, [loop], { encoding: 'utf8' })
        expect(result.status).toBe(0)
        expect(result.stdout).toBe(`bootstrap:${loop}\n`)
      }
    }
  })

  test('a base move applies in place: the runtime reconfigures once, nothing restarts, a repeat is unchanged', async () => {
    const one = release('deploy', 'from release one')
    serveRelease(api, one)
    const { releases, env } = create()
    await releases.boot()
    const runtime = fakeRuntime()

    const two = release('review', 'from release two')
    serveRelease(api, two)
    const applied = await releases.converge(runtime)

    expect(applied).toMatchObject({ ok: true, outcome: 'applied', reload: null, reason: null })
    expect(applied.config).toMatchObject({ release_id: two.descriptor.release_id, desired_release_id: two.descriptor.release_id, source: 'release', proven: true })
    expect(runtime.state.reconfigures).toBe(1)
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(governance('from release two'))
    expect(releases.projectRoot()).toBe(releaseDir(root, two.descriptor.release_id!))
    expect(releases.notice()).toContain(two.descriptor.source_commit!.slice(0, 12))
    expect((await readBootConfigPointer(root))?.release_id).toBe(two.descriptor.release_id!)

    const again = await releases.converge(runtime)
    expect(again).toMatchObject({ ok: true, outcome: 'unchanged' })
    expect(runtime.state.reconfigures).toBe(1)
  })

  test('a turn in flight defers the apply; the running config is untouched', async () => {
    const one = release('deploy', 'from release one')
    serveRelease(api, one)
    const { releases, env } = create()
    await releases.boot()
    serveRelease(api, release('review', 'from release two'))
    const runtime = fakeRuntime()
    runtime.state.idle = false

    const deferred = await releases.converge(runtime)

    expect(deferred).toMatchObject({ ok: false, outcome: 'failed' })
    expect(deferred.reason).toContain('a turn is running')
    expect(deferred.config.release_id).toBe(one.descriptor.release_id)
    expect(runtime.state.reconfigures).toBe(0)
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(governance('from release one'))

    runtime.state.idle = true
    expect((await releases.converge(runtime)).outcome).toBe('applied')
  })

  test('a prompt that lands while the release downloads defers the swap (the parked window)', async () => {
    serveRelease(api, release('deploy', 'from release one'))
    const { releases } = create()
    await releases.boot()
    serveRelease(api, release('review', 'from release two'))
    const runtime = fakeRuntime()

    const parked = releases.converge(runtime, { delayBeforeSwapMs: 150 })
    expect(releases.inFlight()).toBe(true)
    await Bun.sleep(30)
    runtime.state.idle = false // the prompt arrived

    const result = await parked
    expect(result.outcome).toBe('failed')
    expect(runtime.state.reconfigures).toBe(0)
    expect(releases.inFlight()).toBe(false)
    expect(await readQuarantine(root)).toEqual({})
  })

  test('no await sits between the idle check and the swap: a prompt that lands after the check runs on the new config', async () => {
    serveRelease(api, release('deploy', 'from release one'))
    const { releases } = create()
    await releases.boot()
    serveRelease(api, release('review', 'from release two'))
    const state = { idle: true, idleCalls: 0, idleAtSwap: [] as boolean[] }
    const runtime = {
      // A prompt is admitted right after the last idle check answers (a microtask later).
      idle: () => {
        state.idleCalls += 1
        if (state.idleCalls === 2) queueMicrotask(() => (state.idle = false))
        return state.idle
      },
      async reconfigure() {
        state.idleAtSwap.push(state.idle)
      },
      async restart() {
        state.idleAtSwap.push(state.idle)
      },
    }

    const result = await releases.converge(runtime)

    expect(result.outcome).toBe('applied')
    // The swap started while the runtime was still idle: the prompt queues behind it.
    expect(state.idleAtSwap).toEqual([true])
  })

  test('a runtime that refuses the config keeps the running one; the release is quarantined', async () => {
    const one = release('deploy', 'from release one')
    serveRelease(api, one)
    const { releases, env } = create()
    await releases.boot()
    const two = release('review', 'from release two')
    serveRelease(api, two)
    const runtime = fakeRuntime({ refuse: 'no model for this agent' })

    const declined = await releases.converge(runtime)

    expect(declined).toMatchObject({ ok: false, outcome: 'declined', reason: 'no model for this agent' })
    expect(declined.config).toMatchObject({
      release_id: one.descriptor.release_id,
      desired_release_id: two.descriptor.release_id,
      failed_release_id: two.descriptor.release_id,
      fallback_reason: 'no model for this agent',
    })
    // The refused config was tried, then the previous one was put back.
    expect(runtime.state.reconfigures).toBe(2)
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(governance('from release one'))
    expect(releases.projectRoot()).toBe(releaseDir(root, one.descriptor.release_id!))
    expect(releases.notice()).toContain(one.descriptor.source_commit!.slice(0, 12))
    expect(Object.keys(await readQuarantine(root))).toEqual([two.descriptor.release_id!])

    // The same release is not tried again on this box.
    runtime.state.refuse = null
    expect((await releases.converge(runtime)).outcome).toBe('quarantined')
    expect(runtime.state.reconfigures).toBe(2)
  })

  test('governance that is not a JSON object never reaches the runtime', async () => {
    const one = release('deploy', 'from release one')
    serveRelease(api, one)
    const { releases } = create()
    await releases.boot()
    write(repo, 'skills/broken/SKILL.md', '---\nname: broken\ndescription: b\n---\n')
    const broken = buildRelease(repo, commitAll(repo, 'broken'), { projectId: 'proj-1', governance: '["not", "an", "object"]' })
    serveRelease(api, broken)
    const runtime = fakeRuntime()

    const declined = await releases.converge(runtime)

    expect(declined.outcome).toBe('declined')
    expect(declined.reason).toBe('the compiled governance is not a JSON object')
    expect(runtime.state.reconfigures).toBe(0)
    expect(declined.config.release_id).toBe(one.descriptor.release_id)
    expect(Object.keys(await readQuarantine(root))).toEqual([broken.descriptor.release_id!])
  })

  test('config releases turned off: the convergence returns pi to the working tree', async () => {
    serveRelease(api, release('deploy', 'from release one'))
    const { releases } = create()
    await releases.boot()
    api.respond(FEATURE_DISABLED)
    const runtime = fakeRuntime()

    const reverted = await releases.converge(runtime)

    expect(reverted.outcome).toBe('applied')
    expect(reverted.config).toMatchObject({ source: 'workspace', release_id: null, proven: true })
    expect(releases.projectRoot()).toBeUndefined()
    expect(existsSync(noticePath)).toBe(false)
    expect(await readBootConfigPointer(root)).toBeNull()
    // The working tree's tools and `./` packages load only at a start.
    expect(runtime.state.restarts).toBe(1)
    // Already there: nothing to do.
    expect((await releases.converge(runtime)).outcome).toBe('unchanged')
    expect(runtime.state.restarts).toBe(1)
  })

  test('single flight: a second convergence while one runs is refused', async () => {
    serveRelease(api, release('deploy', 'from release one'))
    const { releases } = create()
    await releases.boot()
    serveRelease(api, release('review', 'from release two'))
    const runtime = fakeRuntime()
    const first = releases.converge(runtime, { delayBeforeSwapMs: 50 })
    await expect(releases.converge(runtime)).rejects.toBeInstanceOf(ConvergeBusyError)
    expect((await first).outcome).toBe('applied')
  })

  test('project tools load from the release root; a change to one restarts, an unrelated change reconfigures', async () => {
    const withTools = (prompt: string) => JSON.stringify({ ...JSON.parse(governance(prompt)), project_tools: { lookup_order: 'tools/lookup.ts' } })
    write(repo, 'tools/lookup.ts', 'export default {}\n')
    write(repo, 'tools/lib/client.ts', 'export const v = 1\n')
    const one = buildRelease(repo, commitAll(repo, 'tools'), { projectId: 'proj-1', governance: withTools('one') })
    serveRelease(api, one)
    const { releases } = create()
    await releases.boot()
    expect(releases.projectRoot()).toBe(releaseDir(root, one.descriptor.release_id!))
    const runtime = fakeRuntime()

    write(repo, 'README.md', 'unrelated\n')
    const two = buildRelease(repo, commitAll(repo, 'readme'), { projectId: 'proj-1', governance: withTools('one') })
    serveRelease(api, two)
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    expect(runtime.state).toMatchObject({ reconfigures: 1, restarts: 0 })

    // A helper beside the module is part of the tool.
    write(repo, 'tools/lib/client.ts', 'export const v = 2\n')
    const three = buildRelease(repo, commitAll(repo, 'tool helper'), { projectId: 'proj-1', governance: withTools('one') })
    serveRelease(api, three)
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    expect(runtime.state).toMatchObject({ reconfigures: 1, restarts: 1 })

    // So is the declaration itself.
    write(repo, 'README.md', 'still unrelated\n')
    const four = buildRelease(repo, commitAll(repo, 'no tools'), { projectId: 'proj-1', governance: governance('one') })
    serveRelease(api, four)
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    expect(runtime.state).toMatchObject({ reconfigures: 1, restarts: 2 })
  })

  test('a ./ pi package restarts the runtime when its folder changes', async () => {
    write(repo, 'extensions/hello.ts', 'export default function () {}\n')
    write(repo, 'extensions/lib.ts', 'export const v = 1\n')
    serveRelease(api, buildRelease(repo, commitAll(repo, 'extension'), { projectId: 'proj-1', governance: governance('one') }))
    const { releases } = create({ KORTIX_COMPILED_AGENT_CONFIG: PROVISIONED, KORTIX_PI_PACKAGES: JSON.stringify(['./extensions/hello.ts', 'npm:pi-web-access@0.30.0']) })
    await releases.boot()
    const runtime = fakeRuntime()

    write(repo, 'README.md', 'unrelated\n')
    serveRelease(api, buildRelease(repo, commitAll(repo, 'readme'), { projectId: 'proj-1', governance: governance('one') }))
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    expect(runtime.state).toMatchObject({ reconfigures: 1, restarts: 0 })

    // A helper beside the extension file is part of it, as a tool's folder is.
    write(repo, 'extensions/lib.ts', 'export const v = 2\n')
    serveRelease(api, buildRelease(repo, commitAll(repo, 'extension helper'), { projectId: 'proj-1', governance: governance('one') }))
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    expect(runtime.state).toMatchObject({ reconfigures: 1, restarts: 1 })
  })

  test('a change to the Kortix tool list restarts the runtime; the same list reconfigures', async () => {
    const withKortix = (prompt: string, kortixTools?: string[]) =>
      JSON.stringify({ ...JSON.parse(governance(prompt)), ...(kortixTools ? { kortix_tools: kortixTools } : {}) })
    const all = ['web_search', 'image_search', 'scrape_webpage', 'memory', 'show']
    write(repo, 'README.md', 'all five\n')
    const one = buildRelease(repo, commitAll(repo, 'all five'), { projectId: 'proj-1', governance: withKortix('one', all) })
    serveRelease(api, one)
    const { releases } = create()
    await releases.boot()
    const runtime = fakeRuntime()

    write(repo, 'README.md', 'prompt only\n')
    const two = buildRelease(repo, commitAll(repo, 'prompt only'), { projectId: 'proj-1', governance: withKortix('two', all) })
    serveRelease(api, two)
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    expect(runtime.state).toMatchObject({ reconfigures: 1, restarts: 0 })

    write(repo, 'README.md', 'show removed\n')
    const three = buildRelease(repo, commitAll(repo, 'no show'), { projectId: 'proj-1', governance: withKortix('two', all.slice(0, 4)) })
    serveRelease(api, three)
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    expect(runtime.state).toMatchObject({ reconfigures: 1, restarts: 1 })

    // No list (a config compiled without a `tools` key) is a change too: every Kortix tool loads again.
    write(repo, 'README.md', 'tools key removed\n')
    const four = buildRelease(repo, commitAll(repo, 'no tools key'), { projectId: 'proj-1', governance: withKortix('two') })
    serveRelease(api, four)
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    expect(runtime.state).toMatchObject({ reconfigures: 1, restarts: 2 })
  })

  test("the governance's manifest_issues reach the notice, and leave it once kortix.yaml is fixed", async () => {
    const issue = { path: 'agents.build.model', message: 'Unknown model "x".', severity: 'error', line: 3, column: 5 }
    write(repo, 'kortix.yaml', 'agents:\n  build:\n    model: x\n')
    const broken = JSON.stringify({ ...JSON.parse(governance('one')), manifest_issues: [issue] })
    serveRelease(api, buildRelease(repo, commitAll(repo, 'bad model'), { projectId: 'proj-1', governance: broken }))
    const { releases } = create()
    await releases.boot()
    expect(releases.notice()).toContain('- kortix.yaml:3:5 error agents.build.model Unknown model "x".')

    serveRelease(api, release('deploy', 'fixed'))
    expect((await releases.converge(fakeRuntime())).outcome).toBe('applied')
    expect(releases.notice()).not.toContain('kortix.yaml has issues')
  })

  test('no runtime yet: nothing to apply, and it says so', async () => {
    serveRelease(api, release('deploy', 'from release one'))
    const { releases } = create()
    const result = await releases.converge(null)
    expect(result).toMatchObject({ ok: false, outcome: 'failed', reason: 'the pi runtime is not running; nothing to apply' })
  })
})

describe('pi config releases: the session view (A5.2)', () => {
  const VIEW_A = 'a'.repeat(64)
  const VIEW_B = 'b'.repeat(64)
  const HIDDEN = 'skills/secret'

  const inView = (built: BuiltRelease, key: string): BuiltRelease => ({ ...built, descriptor: { ...built.descriptor, view: { key } } })

  /** The release directories in the store, each with its manifest. */
  async function keptReleases() {
    const ids = readdirSync(root).filter((name) => /^[0-9a-f]{64}$/.test(name))
    return Promise.all(ids.map(async (id) => ({ id, dir: releaseDir(root, id), manifest: await readReleaseManifest(root, id) })))
  }

  /** The hidden folder in the tree; `release` registers one skill and keeps every earlier file. */
  function withHiddenSkill(): void {
    write(repo, `${HIDDEN}/SKILL.md`, '---\nname: secret\ndescription: secret skill\n---\nSECRET BODY\n')
  }

  /** The same tree minus the hidden folder, under the same governance: a pure narrowing. */
  function narrowedRelease(prompt: string): BuiltRelease {
    git(repo, 'rm', '-rq', HIDDEN)
    return buildRelease(repo, commitAll(repo, 'narrowed'), { projectId: 'proj-1', governance: governance(prompt) })
  }

  test('a view change cuts every kept release; visible paths survive three releases and a reboot', async () => {
    write(repo, 'scripts/bounded-job', '#!/bin/sh\nprintf "bootstrap:%s\\n" "$1"\n')
    chmodSync(join(repo, 'scripts/bounded-job'), 0o755)
    withHiddenSkill()
    serveRelease(api, inView(release('deploy', 'first'), VIEW_A))
    const { releases } = create()
    await releases.boot()
    const firstRoot = releases.projectRoot() ?? ''
    const helper = join(firstRoot, 'scripts/bounded-job')
    const scriptsLink = join(tmp, 'scripts')
    symlinkSync(join(firstRoot, 'scripts'), scriptsLink)
    const runtime = fakeRuntime()
    serveRelease(api, inView(release('second', 'second'), VIEW_A))
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    // Within one view nothing changes: both releases still hold the folder.
    expect((await keptReleases()).filter(({ dir }) => existsSync(join(dir, HIDDEN)))).toHaveLength(2)

    git(repo, 'rm', '-rq', HIDDEN)
    const third = inView(release('third', 'third'), VIEW_B)
    serveRelease(api, third)
    expect((await releases.converge(runtime)).outcome).toBe('applied')

    const rebooted = create().releases
    await rebooted.boot()
    expect(rebooted.report()).toMatchObject({ release_id: third.descriptor.release_id, source: 'release', proven: true })
    const kept = await keptReleases()
    expect(kept).toHaveLength(3)
    for (const { dir, manifest } of kept) {
      expect(existsSync(join(dir, HIDDEN))).toBe(false)
      expect(manifest?.view_key).toBe(VIEW_B)
      expect(await verifyRelease({ dir, files: manifest!.files, configDir: null, managedSkillsDir: join(tmp, 'managed') })).toBe(true)
    }
    expect(existsSync(join(firstRoot, 'skills/deploy/SKILL.md'))).toBe(true)
    for (const loop of ['triage-startup', 'infra-startup']) {
      for (const path of [helper, join(scriptsLink, 'bounded-job')]) {
        const result = spawnSync(path, [loop], { encoding: 'utf8' })
        expect(result.status).toBe(0)
        expect(result.stdout).toBe(`bootstrap:${loop}\n`)
      }
    }
  })

  test('no view field: a release that drops a file leaves it in every kept release, and no manifest names a view', async () => {
    withHiddenSkill()
    serveRelease(api, release('deploy', 'same'))
    const { releases } = create()
    await releases.boot()
    const firstRoot = releases.projectRoot() ?? ''
    serveRelease(api, narrowedRelease('same'))
    expect((await releases.converge(fakeRuntime())).outcome).toBe('applied')

    expect(readFileSync(join(firstRoot, HIDDEN, 'SKILL.md'), 'utf8')).toContain('SECRET BODY')
    for (const { id } of await keptReleases()) expect(readFileSync(`${releaseDir(root, id)}.json`, 'utf8')).not.toContain('view_key')
    expect(api.descriptorRequests.at(-1)!.body).toMatchObject({ capabilities: ['agent-config.env-gz.v1', 'config.view.v1'] })
  })

  test('no view field: a narrowing during a turn still waits for idle', async () => {
    withHiddenSkill()
    const one = release('deploy', 'same')
    serveRelease(api, one)
    const { releases } = create()
    await releases.boot()
    serveRelease(api, narrowedRelease('same'))
    const runtime = fakeRuntime()
    runtime.state.idle = false

    const deferred = await releases.converge(runtime)
    expect(deferred).toMatchObject({ ok: false, outcome: 'failed' })
    expect(deferred.reason).toContain('a turn is running')
    expect(releases.projectRoot()).toBe(releaseDir(root, one.descriptor.release_id!))
  })

  /** Every byte of a kept release on disk: its manifest's text, then each entry's path, mode and content hash or link target. */
  function releaseBytes(id: string): string[] {
    const dir = releaseDir(root, id)
    const found = [`manifest ${readFileSync(`${dir}.json`, 'utf8')}`]
    const walk = (rel: string) => {
      for (const name of readdirSync(join(dir, rel)).sort()) {
        const path = rel ? `${rel}/${name}` : name
        const stat = lstatSync(join(dir, path))
        const mode = (stat.mode & 0o7777).toString(8)
        if (stat.isDirectory()) {
          found.push(`dir ${path} ${mode}`)
          walk(path)
        } else if (stat.isSymbolicLink()) found.push(`link ${path} -> ${readlinkSync(join(dir, path))}`)
        else found.push(`file ${path} ${mode} ${createHash('sha256').update(readFileSync(join(dir, path))).digest('hex')}`)
      }
    }
    walk('')
    return found
  }

  /** The keys of a release manifest before path access: a manifest without a view holds exactly these. */
  const MANIFEST_KEYS = [
    'agent_repoint_reason',
    'archive_bytes',
    'archive_url',
    'compiled_governance',
    'compiled_governance_etag',
    'config_dir',
    'config_tree_id',
    'files',
    'release_id',
    'source_commit',
  ]

  // PR7b may merge before the API sends a view (PR7a, PR7c): the descriptor of every API today has no `view` key.
  // Only exports that predate PR7b are used, so this test runs unchanged against the daemon before it.
  test("today's payload (no view key): a wider release, a subset release mid-turn, a new governance and a reboot leave every kept release byte for byte as it landed", async () => {
    write(repo, 'scripts/bounded-job', '#!/bin/sh\nprintf "bootstrap:%s\\n" "$1"\n')
    chmodSync(join(repo, 'scripts/bounded-job'), 0o755)
    withHiddenSkill()
    // The v3 form the API answers the daemon's request with, as JSON on the wire.
    const today = (built: BuiltRelease): BuiltRelease => ({ ...built, descriptor: { ...built.descriptor, format: 'config-release-v3' } })
    const landed = new Map<string, string[]>()
    const land = (built: BuiltRelease) => landed.set(built.descriptor.release_id!, releaseBytes(built.descriptor.release_id!))

    const one = today(release('deploy', 'same'))
    expect(Object.keys(one.descriptor)).not.toContain('view')
    serveRelease(api, one)
    const { releases, env } = create()
    await releases.boot()
    expect(releases.report()).toMatchObject({ release_id: one.descriptor.release_id, source: 'release', proven: true })
    land(one)
    const firstRoot = releases.projectRoot()!
    const scriptsLink = join(tmp, 'scripts')
    symlinkSync(join(firstRoot, 'scripts'), scriptsLink)
    const runtime = fakeRuntime()

    // Wider: a new skill. Applies at idle.
    const two = today(release('review', 'same'))
    serveRelease(api, two)
    expect(await releases.converge(runtime)).toMatchObject({ ok: true, outcome: 'applied', reason: null })
    land(two)

    // A subset of the running release under the same governance: still waits for idle without a view.
    const three = today(narrowedRelease('same'))
    expect(three.descriptor.compiled_governance_etag).toBe(two.descriptor.compiled_governance_etag)
    serveRelease(api, three)
    runtime.state.idle = false
    const waited = await releases.converge(runtime)
    expect(waited).toMatchObject({ ok: false, outcome: 'failed' })
    expect(waited.reason).toContain('a turn is running')
    expect(releases.projectRoot()).toBe(releaseDir(root, two.descriptor.release_id!))
    expect(runtime.state).toMatchObject({ reconfigures: 1, restarts: 0 })
    runtime.state.idle = true
    expect(await releases.converge(runtime)).toMatchObject({ ok: true, outcome: 'applied', reason: null })
    land(three)

    // A new governance: waits for a turn, then applies.
    const four = today(release('fourth', 'changed'))
    serveRelease(api, four)
    runtime.state.idle = false
    expect((await releases.converge(runtime)).reason).toContain('a turn is running')
    runtime.state.idle = true
    expect(await releases.converge(runtime)).toMatchObject({ ok: true, outcome: 'applied', reason: null })
    expect(runtime.state).toMatchObject({ reconfigures: 3, restarts: 0 })
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(governance('changed'))
    land(four)

    const rebooted = create()
    await rebooted.releases.boot()
    expect(rebooted.releases.report()).toMatchObject({ release_id: four.descriptor.release_id, source: 'release', proven: true, fallback_reason: null })
    expect(rebooted.env.KORTIX_COMPILED_AGENT_CONFIG).toBe(governance('changed'))

    // Nothing was cut, rewritten or removed: every kept release is the bytes it landed as.
    const kept = await keptReleases()
    expect(kept.map(({ id }) => id).sort()).toEqual([...landed.keys()].sort())
    for (const { id, dir, manifest } of kept) {
      expect(releaseBytes(id)).toEqual(landed.get(id)!)
      expect(Object.keys(JSON.parse(readFileSync(`${dir}.json`, 'utf8'))).sort()).toEqual(MANIFEST_KEYS)
      expect(await verifyRelease({ dir, files: manifest!.files, configDir: null, managedSkillsDir: join(tmp, 'managed') })).toBe(true)
    }
    for (const built of [one, two]) {
      expect(readFileSync(join(releaseDir(root, built.descriptor.release_id!), HIDDEN, 'SKILL.md'), 'utf8')).toContain('SECRET BODY')
    }
    for (const path of [join(firstRoot, 'scripts/bounded-job'), join(scriptsLink, 'bounded-job')]) {
      expect(spawnSync(path, ['after-reboot'], { encoding: 'utf8' })).toMatchObject({ status: 0, stdout: 'bootstrap:after-reboot\n' })
    }
    for (const { body } of api.descriptorRequests) {
      expect(body).toMatchObject({ accept: ['config-release-v3'] })
      expect((body as { capabilities: string[] }).capabilities).toContain('agent-config.env-gz.v1')
    }
  })

  test('narrowing during a turn applies: the root moves, nothing restarts, and the hidden file is gone from every release', async () => {
    withHiddenSkill()
    serveRelease(api, inView(release('deploy', 'same'), VIEW_A))
    const { releases, env } = create()
    await releases.boot()
    const narrowed = inView(narrowedRelease('same'), VIEW_B)
    serveRelease(api, narrowed)
    const runtime = fakeRuntime()
    runtime.state.idle = false

    const applied = await releases.converge(runtime)

    expect(applied).toMatchObject({ ok: true, outcome: 'applied', reason: null })
    expect(applied.config).toMatchObject({ release_id: narrowed.descriptor.release_id, source: 'release', proven: true })
    expect(runtime.state).toMatchObject({ reconfigures: 1, restarts: 0 })
    expect(releases.projectRoot()).toBe(releaseDir(root, narrowed.descriptor.release_id!))
    expect((await readBootConfigPointer(root))?.release_id).toBe(narrowed.descriptor.release_id!)
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(governance('same'))
    for (const { dir } of await keptReleases()) expect(existsSync(join(dir, HIDDEN))).toBe(false)
  })

  test('a narrowing that changes the governance waits for idle, but the hidden file leaves every release now', async () => {
    withHiddenSkill()
    const one = inView(release('deploy', 'same'), VIEW_A)
    serveRelease(api, one)
    const { releases } = create()
    await releases.boot()
    const runtime = fakeRuntime()
    runtime.state.idle = false

    serveRelease(api, inView(narrowedRelease('another prompt'), VIEW_B))
    const waited = await releases.converge(runtime)

    expect(waited).toMatchObject({ ok: false, outcome: 'failed' })
    expect(waited.reason).toContain('a turn is running')
    expect(releases.projectRoot()).toBe(releaseDir(root, one.descriptor.release_id!))
    expect(runtime.state).toMatchObject({ reconfigures: 0, restarts: 0 })
    // The running release lost the file and still verifies: the apply waits, the purge does not.
    const [running] = await keptReleases()
    expect(existsSync(join(running!.dir, HIDDEN))).toBe(false)
    expect(await verifyRelease({ dir: running!.dir, files: running!.manifest!.files, configDir: null, managedSkillsDir: join(tmp, 'managed') })).toBe(true)
  })

  test('a view that widens back to an earlier release rebuilds its cut copy from the archive', async () => {
    withHiddenSkill()
    const one = inView(release('deploy', 'same'), VIEW_A)
    serveRelease(api, one)
    const { releases } = create()
    await releases.boot()
    const firstRoot = releaseDir(root, one.descriptor.release_id!)
    const runtime = fakeRuntime()
    serveRelease(api, inView(narrowedRelease('same'), VIEW_B))
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    expect(existsSync(join(firstRoot, HIDDEN))).toBe(false)

    serveRelease(api, one)
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    expect(releases.projectRoot()).toBe(firstRoot)
    expect(readFileSync(join(firstRoot, HIDDEN, 'SKILL.md'), 'utf8')).toContain('SECRET BODY')
    expect(await verifyRelease({ dir: firstRoot, files: one.descriptor.files!, configDir: null, managedSkillsDir: join(tmp, 'managed') })).toBe(true)
    expect((await readReleaseManifest(root, one.descriptor.release_id!))?.view_key).toBe(VIEW_A)
  })

  test('a view change leaves no byte of a hidden agent\'s prompt in the release store, even while the apply waits for a turn', async () => {
    const SECRET = 'AGENT-B-SECRET-PROMPT'
    const both = JSON.stringify({ schema: 3, default_agent: 'a', agent: { a: { prompt: 'agent a' }, b: { prompt: SECRET } } })
    const aOnly = JSON.stringify({ schema: 3, default_agent: 'a', agent: { a: { prompt: 'agent a' } } })
    write(repo, 'agents/a.md', 'agent a\n')
    write(repo, 'agents/b.md', `${SECRET}\n`)
    serveRelease(api, buildRelease(repo, commitAll(repo, 'both'), { projectId: 'proj-1', governance: both }))
    const { releases, env } = create()
    await releases.boot()
    const runtime = fakeRuntime()
    write(repo, 'README.md', 'second version\n')
    const second = buildRelease(repo, commitAll(repo, 'both again'), { projectId: 'proj-1', governance: both })
    serveRelease(api, second)
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    const grepStore = () => spawnSync('grep', ['-r', '-l', SECRET, root], { encoding: 'utf8' })
    expect(grepStore().stdout).not.toBe('')

    git(repo, 'rm', '-q', 'agents/b.md')
    const narrowed = inView(buildRelease(repo, commitAll(repo, 'a only'), { projectId: 'proj-1', governance: aOnly }), VIEW_A)
    serveRelease(api, narrowed)
    runtime.state.idle = false
    expect((await releases.converge(runtime)).reason).toContain('a turn is running')
    expect(releases.projectRoot()).toBe(releaseDir(root, second.descriptor.release_id!))
    expect(grepStore()).toMatchObject({ status: 1, stdout: '' })

    runtime.state.idle = true
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(aOnly)
    expect(grepStore()).toMatchObject({ status: 1, stdout: '' })
  })

  test('a kept release whose governance a view cut removed is not reapplied at boot; the next convergence applies a fresh descriptor', async () => {
    const both = JSON.stringify({ schema: 3, default_agent: 'a', agent: { a: { prompt: 'agent a' }, b: { prompt: 'agent b' } } })
    const aOnly = JSON.stringify({ schema: 3, default_agent: 'a', agent: { a: { prompt: 'agent a' } } })
    write(repo, 'agents/a.md', 'agent a\n')
    write(repo, 'agents/b.md', 'agent b\n')
    const first = buildRelease(repo, commitAll(repo, 'both'), { projectId: 'proj-1', governance: both })
    serveRelease(api, first)
    await create().releases.boot()
    git(repo, 'rm', '-q', 'agents/b.md')
    const narrowed = inView(buildRelease(repo, commitAll(repo, 'a only'), { projectId: 'proj-1', governance: aOnly }), VIEW_A)
    serveRelease(api, narrowed)
    api.archiveOverride = { status: 503, json: { error: 'storage unavailable' } }

    // The cut runs, the build does not: the pointer still names the first release, without its governance.
    const { releases, env } = create()
    await releases.boot()
    expect((await readReleaseManifest(root, first.descriptor.release_id!))?.governance_removed).toBe(true)
    expect(releases.report()).toMatchObject({ source: 'image-default', release_id: null, desired_release_id: narrowed.descriptor.release_id })
    expect(releases.report().fallback_reason).toContain('was cut to a new session view and is not reapplied')
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(PROVISIONED)

    api.archiveOverride = null
    expect((await releases.converge(fakeRuntime())).outcome).toBe('applied')
    expect(releases.report()).toMatchObject({ source: 'release', release_id: narrowed.descriptor.release_id })
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(aOnly)
  })

  /** A governance-only descriptor (`files: null`) under view `key`. */
  const governanceOnly = (key: string, prompt: string) => ({
    format: 'config-release-v2',
    release_id: null,
    mode: 'follow-base',
    source_commit: null,
    config_tree_id: null,
    archive: null,
    files: null,
    compiled_governance: governance(prompt),
    compiled_governance_etag: governanceEtag(governance(prompt)),
    reason: null,
    view: { key },
  })

  test('no file list under the view the kept releases hold: nothing is cut, and the governance applies', async () => {
    withHiddenSkill()
    const one = inView(release('deploy', 'one'), VIEW_A)
    serveRelease(api, one)
    await create().releases.boot()

    // A reboot: no memo, so the kept releases' stamps decide.
    api.respond({ status: 200, json: governanceOnly(VIEW_A, 'governance only') })
    const { releases, env } = create()
    await releases.boot()

    expect(releases.report()).toMatchObject({ source: 'image-default', proven: true, fallback_reason: null })
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(governance('governance only'))
    const dir = releaseDir(root, one.descriptor.release_id!)
    expect(readFileSync(join(dir, HIDDEN, 'SKILL.md'), 'utf8')).toContain('SECRET BODY')
    expect((await readReleaseManifest(root, one.descriptor.release_id!))?.files).toEqual(one.descriptor.files!)
  })

  test('no file list under a changed view is a protocol error: nothing is cut, the running release stays, at a convergence and at boot', async () => {
    withHiddenSkill()
    const one = inView(release('deploy', 'one'), VIEW_A)
    serveRelease(api, one)
    const { releases, env } = create()
    await releases.boot()
    const dir = releaseDir(root, one.descriptor.release_id!)
    api.respond({ status: 200, json: governanceOnly(VIEW_B, 'governance only') })

    for (const idle of [false, true]) {
      const runtime = fakeRuntime()
      runtime.state.idle = idle
      const refused = await releases.converge(runtime)
      expect(refused).toMatchObject({ ok: false, outcome: 'failed' })
      expect(refused.reason).toContain('the API sent no file list')
      expect(refused.config).toMatchObject({ release_id: one.descriptor.release_id, source: 'release' })
      expect(runtime.state).toMatchObject({ reconfigures: 0, restarts: 0 })
    }
    expect(releases.projectRoot()).toBe(dir)
    expect(env.KORTIX_COMPILED_AGENT_CONFIG).toBe(governance('one'))
    expect(readFileSync(join(dir, HIDDEN, 'SKILL.md'), 'utf8')).toContain('SECRET BODY')
    expect((await readBootConfigPointer(root))?.release_id).toBe(one.descriptor.release_id!)

    // At boot the last proven release runs, and the reason says why.
    const rebooted = create()
    await rebooted.releases.boot()
    expect(rebooted.releases.report()).toMatchObject({ release_id: one.descriptor.release_id, source: 'release' })
    expect(rebooted.releases.report().fallback_reason).toContain('the API sent no file list')
    expect(readFileSync(join(dir, HIDDEN, 'SKILL.md'), 'utf8')).toContain('SECRET BODY')

    // A descriptor with files under the new view cuts and applies.
    serveRelease(api, inView(narrowedRelease('one'), VIEW_B))
    expect((await rebooted.releases.converge(fakeRuntime())).outcome).toBe('applied')
    expect(existsSync(join(dir, HIDDEN))).toBe(false)
  })

  test('widening during a turn waits for idle, then applies', async () => {
    const one = inView(release('deploy', 'same'), VIEW_A)
    serveRelease(api, one)
    const { releases } = create()
    await releases.boot()
    const runtime = fakeRuntime()
    runtime.state.idle = false

    withHiddenSkill()
    const wider = inView(buildRelease(repo, commitAll(repo, 'wider'), { projectId: 'proj-1', governance: governance('same') }), VIEW_B)
    serveRelease(api, wider)
    const waited = await releases.converge(runtime)
    expect(waited).toMatchObject({ ok: false, outcome: 'failed' })
    expect(waited.reason).toContain('a turn is running')
    expect(releases.projectRoot()).toBe(releaseDir(root, one.descriptor.release_id!))
    expect(runtime.state).toMatchObject({ reconfigures: 0, restarts: 0 })

    runtime.state.idle = true
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    expect(releases.projectRoot()).toBe(releaseDir(root, wider.descriptor.release_id!))
    expect(readFileSync(join(releases.projectRoot()!, HIDDEN, 'SKILL.md'), 'utf8')).toContain('SECRET BODY')
  })
})

describe('the converge answer waits for a tree that started on it', () => {
  // The API takes `/drives/project` away after this answer.
  const answered = async (settled: () => Promise<void> | undefined, waitMs: number) => {
    const releases = { converge: async () => ({ ok: true, outcome: 'unchanged' }) } as unknown as PiConfigReleases
    const cfg = { sandboxToken: 't', workspace: tmp, projectTarget: tmp, defaultBranch: 'main' } as unknown as Config
    const control = createPiControlService(() => null, releases, () => undefined, settled, waitMs).bind({
      cfg,
      projectEnv: createProjectEnvStore({} as NodeJS.ProcessEnv),
      agentEnvFile: join(tmp, 'agent-env.sh'),
    })
    return control.convergeConfig!({})
  }

  test('it comes after the tree landed', async () => {
    let landed = false
    const tree = new Promise<void>((resolve) => setTimeout(() => ((landed = true), resolve()), 10))
    expect(await answered(() => tree, 5_000)).toMatchObject({ ok: true })
    expect(landed).toBe(true)
  })

  test('a tree that never lands holds it only up to the bound, and no tree does not hold it', async () => {
    expect(await answered(() => new Promise<void>(() => {}), 10)).toMatchObject({ ok: true })
    expect(await answered(() => undefined, 60_000)).toMatchObject({ ok: true })
  })
})

describe('pi config releases: the compiled governance belongs to the release', () => {
  const GOV_TOKEN = 'pi-governance-authority-token-32ch'
  const PUSHED = '{"agent":{"build":{"prompt":"from an env push"}}}'

  function envApp(releases: Pick<PiConfigReleases, 'governanceOwned' | 'inFlight' | 'converge'>) {
    const cfg = { sandboxToken: GOV_TOKEN, workspace: tmp, projectTarget: tmp, defaultBranch: 'main' } as unknown as Config
    const store = createProjectEnvStore({ KORTIX_PROJECT_SECRETS_REVISION: 'rev-1', KORTIX_PROJECT_SECRET_NAMES: '' } as NodeJS.ProcessEnv)
    const control = createPiControlService(() => null, releases as PiConfigReleases, () => undefined).bind({
      cfg,
      projectEnv: store,
      agentEnvFile: join(tmp, 'agent-env.sh'),
    })
    return new Hono().route('/kortix/env', createEnvRouter(cfg, control))
  }

  const push = (target: Hono) =>
    target.request('/kortix/env', {
      method: 'POST',
      headers: { Authorization: `Bearer ${GOV_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        revision: 'rev-1',
        env: {},
        names: [],
        runtimeEnv: { KORTIX_COMPILED_AGENT_CONFIG: PUSHED, KORTIX_COMPILED_AGENT_CONFIG_ETAG: 'ffffffffffffffff' },
        refreshModels: true,
      }),
    })

  const saved = { config: process.env.KORTIX_COMPILED_AGENT_CONFIG, etag: process.env.KORTIX_COMPILED_AGENT_CONFIG_ETAG }
  afterEach(() => {
    for (const [name, value] of [
      ['KORTIX_COMPILED_AGENT_CONFIG', saved.config],
      ['KORTIX_COMPILED_AGENT_CONFIG_ETAG', saved.etag],
    ] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    for (const name of Object.keys(process.env)) if (name.startsWith('KORTIX_COMPILED_AGENT_CONFIG_GZ')) delete process.env[name]
  })

  test('an oversized governance push is kept gzip-encoded, never raw in the env every child inherits', async () => {
    const oversized = governance('x'.repeat(140_000))
    const res = await envApp({ governanceOwned: () => false, inFlight: () => false, converge: async () => { throw new Error('unused') } }).request('/kortix/env', {
      method: 'POST',
      headers: { Authorization: `Bearer ${GOV_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: 'rev-1', env: {}, names: [], runtimeEnv: { KORTIX_COMPILED_AGENT_CONFIG: oversized }, refreshModels: true }),
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { runtime_env_names: string[] }).runtime_env_names).toEqual(['KORTIX_COMPILED_AGENT_CONFIG'])
    expect(process.env.KORTIX_COMPILED_AGENT_CONFIG).toBeUndefined()
    const gzNames = Object.keys(process.env).filter((name) => name.startsWith('KORTIX_COMPILED_AGENT_CONFIG_GZ'))
    expect(gzNames.sort()).toEqual(['KORTIX_COMPILED_AGENT_CONFIG_GZ_0', 'KORTIX_COMPILED_AGENT_CONFIG_GZ_PARTS'])
    for (const name of gzNames) expect(envStringBytes(name, process.env[name]!), name).toBeLessThanOrEqual(MAX_ENV_STRING_BYTES)
    expect(compiledAgentConfigFromEnv(process.env)).toBe(oversized)
  })

  test('a /kortix/env push of the governance is dropped while a release owns it', async () => {
    process.env.KORTIX_COMPILED_AGENT_CONFIG = governance('from the release')
    const res = await push(envApp({ governanceOwned: () => true, inFlight: () => false, converge: async () => { throw new Error('unused') } }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { runtime_env_changed: boolean; runtime_env_names: string[] }
    expect(body.runtime_env_changed).toBe(false)
    expect(body.runtime_env_names).toEqual([])
    expect(process.env.KORTIX_COMPILED_AGENT_CONFIG).toBe(governance('from the release'))
  })

  test('without a release the push applies, as it always did', async () => {
    const res = await push(envApp({ governanceOwned: () => false, inFlight: () => false, converge: async () => { throw new Error('unused') } }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { runtime_env_names: string[] }
    expect(body.runtime_env_names).toEqual(['KORTIX_COMPILED_AGENT_CONFIG', 'KORTIX_COMPILED_AGENT_CONFIG_ETAG'])
    expect(process.env.KORTIX_COMPILED_AGENT_CONFIG).toBe(PUSHED)
  })
})

/** The API's answer names how the workspace keeps its files; the box follows it with no restart. */
describe("the box follows its workspace's config switches", () => {
  const V1 = `vc_${'1'.padStart(26, '0')}`
  const VIEW = 'b'.repeat(64)
  function volume(extra: Record<string, unknown> = {}) {
    write(repo, 'kortix.yaml', 'agents: {}\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'v', '--allow-empty')
    const built = buildVolumeRelease(repo, git(repo, 'rev-parse', 'HEAD'), V1, { projectId: 'proj-1', governance: governance('volume') })
    return { ...built, descriptor: { ...built.descriptor, ...extra } } as BuiltRelease
  }
  function follower(flags: string | undefined) {
    const calls: string[] = []
    let laidOut = false
    const env: NodeJS.ProcessEnv = { KORTIX_SESSION_ID: 'sess-1', KORTIX_COMPILED_AGENT_CONFIG: PROVISIONED, ...(flags === undefined ? {} : { KORTIX_FEATURE_FLAGS: flags }) }
    const releases = createPiConfigReleases({
      cfg: { apiUrl: api.url, projectId: 'proj-1', sandboxToken: TOKEN } as Config,
      env, root, noticePath, managedSkillsDir: join(tmp, 'managed'),
      oneTree: () => laidOut,
      onFlags: () => {
        calls.push(env.KORTIX_FEATURE_FLAGS ?? '')
        laidOut = env.KORTIX_FEATURE_FLAGS?.includes('config_one_tree') ?? false
      },
    })
    return { releases, env, calls }
  }

  test('git to the config volume to one tree while a turn runs: each answer moves the flags at once, and the notice follows the tree', async () => {
    serveRelease(api, release('deploy', 'git'))
    const { releases, env, calls } = follower('goals')
    await releases.boot()
    expect([env.KORTIX_FEATURE_FLAGS, calls]).toEqual(['goals', []])

    const runtime = fakeRuntime()
    serveRelease(api, volume())
    expect((await releases.converge(runtime)).outcome).toBe('applied')
    expect(calls).toEqual(['goals,config_volume'])
    expect(releases.notice()).toContain('It holds no copy of the project')

    runtime.state.idle = false
    serveRelease(api, volume({ view: { key: VIEW }, one_tree: true }))
    await releases.converge(runtime)
    expect(calls).toEqual(['goals,config_volume', 'goals,config_volume,path_access,config_one_tree'])
    // The same release: only the box's own layout changed.
    releases.refreshNotice()
    expect(releases.notice()).toContain('Your editable copy of the config is in `/workspace`')
    await releases.converge(runtime)
    expect(calls).toHaveLength(2)
  })

  test('a daemon that starts in an old box without the flags has them before its runtime starts', async () => {
    serveRelease(api, volume({ view: { key: VIEW }, one_tree: true }))
    const { releases, calls } = follower(undefined)
    await releases.boot()
    expect(calls).toEqual(['config_volume,path_access,config_one_tree'])
    expect(releases.notice()).toContain('Your editable copy of the config is in `/workspace`')
  })

  test('an API that does not say it takes no flag away; a git release takes all three', async () => {
    const all = 'config_volume,path_access,config_one_tree,goals'
    serveRelease(api, volume({ view: { key: VIEW } }))
    const { releases, env, calls } = follower(all)
    await releases.boot()
    expect([env.KORTIX_FEATURE_FLAGS, calls]).toEqual([all, []])
    serveRelease(api, release('deploy', 'git'))
    await releases.converge(fakeRuntime())
    expect(calls).toEqual(['goals'])
  })

  test('a failed ask and an answer with no source change nothing', async () => {
    api.respond({ status: 500, json: { error: 'down' } })
    const { releases, calls } = follower('goals,config_volume')
    await releases.boot()
    api.respond({ status: 200, json: { ...volume().descriptor, release_id: null, source_commit: null, source_version: null, config_tree_id: null, archive: null, files: null, compiled_governance: null, compiled_governance_etag: null, reason: 'no build' } })
    await releases.converge(fakeRuntime())
    expect(calls).toEqual([])
  })
})
