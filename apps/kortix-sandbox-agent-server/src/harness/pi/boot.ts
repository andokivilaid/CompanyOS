/**
 * The pi session boot.
 *
 * The host steps — git identity, egress shim, agent env file, proxy up FIRST —
 * then the config, and the runtime on the config. "Start the runtime"
 * is building an in-process object (tens of milliseconds), not spawning and
 * probing a server. There is no early-spawn, no config-dir dance, no
 * bind-window and no readiness lottery. `pi-ready` follows the config release
 * (`config-release-proven`). The box never checks out the project repository.
 */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { agentEnvDirIsTmpfs, writeAgentEnvFile } from '../shared/agent-env-file'
import { relayBootTimelineToApi } from '../shared/boot-timeline-relay'
import { pinEgressFamilies } from '../shared/egress-pin-relay'
import { createRuntimeAuditRelay, type AuditRelay } from '../shared/audit-relay'
import { createSessionTreeWatch, scheduleRuntimeProjectionPush } from '../shared/projection-relay'
import {
  claimInitialTurn,
  relayPermission,
  relayQuestion,
  relayRuntimeSession,
  relaySteerRead,
  relaySteerDropped,
  relayTurnAccepted,
  relayTurnBegin,
  relayTurnEnd,
  turnEndAfterBegin,
} from '../shared/turn-relay'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { startEgressShim } from '@/services/egress-shim'
import {
  configureGitCredentialHelper,
  configureGlobalGitIdentity,
} from '@/lib/git/git'
import type { HarnessBootContext } from '../harness'
import { kortixEventBus } from '@/services/event-bus/kortix-event-bus'
import { startLlmProxy } from '@/services/llm-proxy/llm-proxy'
import { logger } from '@/lib/log/logger'
import { runSandboxOnBoot } from '../shared/on-boot'
import { parseWorkspaceSetup, runWorkspaceSetup } from '../shared/workspace-setup'
import { dropCopiedTree, sessionWorkspaceTree } from '@/services/workspace-tree'
import { createProjectEnvStore } from '@/services/sandbox-env/project-env'
import { configureRuntimeConvergence, scheduleRuntimeAssetsReconcile } from '@/services/runtime-assets/runtime-assets'
import { configureRuntimeTruth, startRuntimeTruthTicker } from '@/services/runtime-assets/runtime-truth'
import { ConvergeBusyError } from '@/services/config-provider/release'
import type { PiBootState } from './boot-state'
import type { PiConfig } from './config'
import type { PiRuntimeHooks } from './runtime'
import { createPiHarnessService, type PiHarnessService } from './service'
import { createPiSessionLogPort } from './session-log'
import { JOURNAL_MID_TURN_MS, startSessionLogJournal } from '../shared/session-log-journal'
import { reconcileSessionLog, type SessionLogBoot } from '../shared/session-log-boot'
import { readPiSnapshot } from './session-log-restore'
import { afterFirstTurn } from '../shared/after-first-turn'
import { preloadPiRuntimeModules } from './runtime'
import { parseRuntimePromptBody } from '../shared/prompt-body'
import { toPrompt } from './turns'
import type { PromptInput } from './runtime'
import type { InitialTurnClaim } from '@/types/control-plane'

/** The waits between boot's start attempts: a transient failure (a catalog or package fetch) gets two more tries. */
export const BOOT_START_RETRY_DELAYS_MS = [2_000, 10_000] as const

/**
 * Start the runtime at boot, retrying a failed start. After the last attempt the failure is
 * terminal: `bootState.runtimeStartError` holds it and readiness reports `runtime_start_failed`
 * with the message, not a `pi_not_ready` that looks like a start still in progress.
 */
export async function startRuntimeAtBoot(lifecycle: { start(): Promise<void> }, bootState: PiBootState): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await lifecycle.start()
      bootState.runtimeStartError = null
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const delay = BOOT_START_RETRY_DELAYS_MS[attempt]
      if (delay === undefined) {
        bootState.runtimeStartError = message
        logger.error('[boot] pi runtime failed to start; the box stays observable', { err: message, attempts: attempt + 1 })
        return false
      }
      logger.warn('[boot] pi runtime failed to start; retrying', { err: message, attempt: attempt + 1, retryInMs: delay })
      await Bun.sleep(delay)
    }
  }
}

/** The first runtime-assets pass waits for the first turn to end, at most this long after ready. */
const FIRST_ASSETS_PASS_MAX_DELAY_MS = 15_000

/** The boot command and the agent's setup wait this long for the workspace's files. */
const TREE_SETTLE_WAIT_MS = 60_000

export async function runPi(context: HarnessBootContext & { cfg: PiConfig; bootState: PiBootState }): Promise<void> {
  const { cfg, bootState, bootMark, serve } = context
  const sessionId = (process.env.KORTIX_SESSION_ID ?? '').trim()
  const bootstrapSession = (process.env.KORTIX_BOOTSTRAP_RUNTIME_SESSION ?? '').trim() === '1'
  const home = homedir()

  // Git identity and the credential helper write ~/.gitconfig with a few git
  // spawns (~45 ms). Only the runtime (its tools run git, and `kortix workspaces
  // clone`) reads them, so they run beside the serve and config steps, not before them.
  const gitReady = (async () => {
    try {
      await configureGlobalGitIdentity(cfg, home)
    } catch (err) {
      logger.warn('[boot] default git identity setup failed', { err: (err as Error).message })
    }
    try {
      await configureGitCredentialHelper(cfg, home)
    } catch (err) {
      logger.warn('[boot] git credential helper setup failed', { err: (err as Error).message })
    }
    bootMark('git-identity')
  })()
  // The first runtime-assets pass can rebuild a ~100 MB binary from chunks and
  // hash it. It waits for the first turn (after-first-turn.ts); every tick still
  // reaches it (Rule 3), the ones in that window once the gate opens.
  const assetsGate = afterFirstTurn(() => scheduleRuntimeAssetsReconcile(), FIRST_ASSETS_PASS_MAX_DELAY_MS)

  const projectEnv = createProjectEnvStore()
  if (!agentEnvDirIsTmpfs()) {
    logger.error('[boot] /dev/shm is not tmpfs — agent secret file would persist to disk; check the sandbox runtime mount')
  }
  await startEgressShim()
  if (!writeAgentEnvFile(projectEnv)) {
    logger.error('[boot] failed to write agent secret env file; agent shells will lack project secrets')
  }

  // The tool audit trail (shared/audit-relay.ts): every frame the runtime
  // publishes, sanitized and spooled until apps/api accepts it. A spool that
  // cannot load marks the runtime unhealthy.
  let auditRelay: AuditRelay | null = null
  try {
    auditRelay = createRuntimeAuditRelay(
      'pi',
      process.env.KORTIX_AUDIT_SPOOL_PATH?.trim() || join(resolveKortixRuntimeStateDirectory(), 'runtime-audit-spool.json'),
    )
  } catch (err) {
    bootState.auditRelayError = err instanceof Error ? err.message : String(err)
    logger.error('[pi] audit relay failed to start; runtime is unhealthy', { err: bootState.auditRelayError })
  }
  const flushAuditRelay = () => {
    void auditRelay?.stop().catch((err) => logger.warn('[pi] audit relay shutdown flush failed', { err: (err as Error).message }))
  }
  process.once('SIGTERM', flushAuditRelay)
  process.once('SIGINT', flushAuditRelay)

  // ── Serve BEFORE doing any slow work ────────────────────────────────────
  const relayedTurnEnds = new Set<string>()
  const turnOrder = turnEndAfterBegin()
  const sessionTreeChanged = createSessionTreeWatch()
  const hooks: PiRuntimeHooks = {
    onTurnBegin: ({ rootId, messageId }) => {
      turnOrder.begin(messageId, relayTurnBegin(rootId, messageId))
    },
    onTurnEnd: ({ rootId, messageId, status, error, finalText, timing }) => {
      assetsGate.turnEnded()
      kortixEventBus().publishDaemon('kortix.turn', { runtime_session_id: rootId, verdict: status, error: error ?? null }, rootId)
      const begun = turnOrder.end(messageId)
      if (relayedTurnEnds.has(messageId)) return
      void begun.then(() => relayTurnEnd({ runtimeSessionId: rootId, messageId, status, error, finalText, timing })).then((settled) => {
        if (settled) relayedTurnEnds.add(messageId)
      })
    },
    onSteerRead: ({ rootId, messageId }) => {
      void relaySteerRead(rootId, messageId)
    },
    onSteerDropped: ({ rootId, messageId }) => {
      void relaySteerDropped(rootId, messageId)
    },
    // apps/api stores each ask and says how long it waits live before it parks (interactions.ts).
    onQuestionAsked: (request, ask) => relayQuestion(request, ask),
    onPermissionAsked: (request, call) => relayPermission(request, call),
    onFrame: (frame) => {
      // A child session or a new title: apps/api lists the tree from the pushed projection.
      if (sessionTreeChanged(frame)) scheduleRuntimeProjectionPush(frame.type)
      if (!auditRelay) return
      try {
        auditRelay.enqueue(frame)
      } catch (err) {
        bootState.auditRelayError = err instanceof Error ? err.message : String(err)
        logger.error('[pi] audit relay persistence failed; runtime is unhealthy', { err: bootState.auditRelayError })
      }
    },
  }
  // The workspace's files in the session's own folder (`config_one_tree`). They land beside the boot; only
  // the clean-up of a copied folder holds the runtime (`prepared`, a file open when there is nothing to clean).
  const folder = cfg.projectTarget || cfg.workspace
  const workspaceSetup = parseWorkspaceSetup(process.env.KORTIX_WORKSPACE_SETUP)
  // An agent that clones the repository into the folder itself works with Git there.
  const clonedThere = workspaceSetup?.repos.some((repo) => resolve(repo.path) === resolve(folder)) ?? false
  // A workspace that moves to one tree while this box runs starts it then (config-release.ts `onFlags`).
  const tree = sessionWorkspaceTree(
    { dir: folder, cloned: clonedThere, apiUrl: cfg.apiUrl, workspaceId: cfg.projectId, sessionId, token: cfg.sandboxToken },
    process.env,
    () => harness.treeChanged(),
  )
  // Read after the release: its answer can start the tree.
  const treePrepared = () => tree?.prepared ?? (cfg.projectId && sessionId ? dropCopiedTree(folder, cfg.projectId, sessionId) : Promise.resolve())
  const harness: PiHarnessService = createPiHarnessService(cfg, projectEnv, { onStartupMark: bootMark, hooks, sessionId, tree })
  const { shutdown } = serve(harness, projectEnv)
  configureRuntimeConvergence({
    assets: harness.assets,
    turnInFlight: async () => harness.runtime()?.busy() ?? null,
    exit: (code) => shutdown({ reason: 'agent-swap', exitCode: code }),
  })
  bootMark('proxy-up')

  // The session log's boot reconcile (P6.4, shared/session-log-boot.ts), beside
  // the checkout: a restore writes pi's dump, which needs no /workspace, and the
  // runtime loads it at start. A failed reconcile fails the boot below.
  const sessionLog: Promise<SessionLogBoot | null | Error> = sessionId
    ? reconcileSessionLog(
        createPiSessionLogPort(() => readPiSnapshot(cfg.piStateDir, sessionId), { stateDir: cfg.piStateDir, sessionId, cwd: cfg.projectTarget || cfg.workspace }),
      ).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
    : Promise.resolve(null)

  // The first turn's claim is a read; prefetch it while the runtime starts.
  const claimPromise = bootstrapSession && sessionId
    ? claimInitialTurn()
        .then((claim) => {
          if (!bootState.timeline.some((mark) => mark.label === 'initial-turn-claimed')) bootMark('initial-turn-claimed')
          return claim
        })
        .catch((err) => {
          logger.warn('[boot] initial-turn claim failed', { err: (err as Error).message })
          return null
        })
    : Promise.resolve(null)

  // Every gateway session routes model traffic through the localhost LLM proxy.
  const hasGateway = Boolean(process.env.KORTIX_LLM_BASE_URL && process.env.KORTIX_TOKEN)
  if (hasGateway && !process.env.KORTIX_LLM_PROXY_URL && process.env.KORTIX_LLM_PROXY_DISABLE !== '1') {
    const llmPort = Number(process.env.KORTIX_LLM_PROXY_PORT) || 4319
    const llmUrl = startLlmProxy(llmPort, process.env.KORTIX_LLM_BASE_URL, process.env.KORTIX_TOKEN)
    if (llmUrl) {
      process.env.KORTIX_LLM_PROXY_URL = llmUrl
      bootMark('llm-proxy-started')
    }
  }

  // pi boots from the config release (config-release.ts), which never reads
  // `/workspace`. The box never checks out the project repository: `/workspace`
  // starts empty, and an agent that needs the files runs `kortix workspaces clone`.
  const configReady = harness.releases.boot(bootMark)
  // pi's start loads the coding agent, its tools and extensions after the
  // release lands. Load them while that fetch is in flight instead.
  preloadPiRuntimeModules()
  await configReady

  const logBoot = await sessionLog
  if (logBoot instanceof Error) {
    bootState.initialRuntimeSessionError = `session log restore failed: ${logBoot.message}`
    logger.error('[boot] session log restore failed; the session does not start', { err: bootState.initialRuntimeSessionError })
    return
  }
  await Promise.all([gitReady, treePrepared()])
  if (!(await startRuntimeAtBoot(harness.lifecycle, bootState))) return
  const runtime = harness.runtime()!
  // A restore at boot means this box did not hold the conversation: on a volume session that is a new
  // computer, so the model hears that programs from before are not running (TEMPORARY_COMPUTER).
  if (cfg.workspaceVolume && logBoot && logBoot.cursors.length > 0) runtime.markNewComputer()
  logger.info('[boot] proxy up; pi runtime ready', { servicePort: cfg.servicePort, rootId: runtime.rootId })
  convergeAfterReady(harness)
  // The reconcile floor: every 60 s the box re-checks its release and its
  // runtime assets, so no failure is permanent. pi has no model catalog to converge.
  configureRuntimeTruth({
    reconcileAssets: assetsGate.request,
    readConfigRelease: () => harness.releases.report(),
    reconcileConfigRelease: async () => {
      await harness.releases.converge(harness.runtime()).catch((err) => {
        if (!(err instanceof ConvergeBusyError)) logger.warn('[runtime-truth] config-release tick failed', { err: String(err) })
      })
    },
  })
  startRuntimeTruthTicker()
  // The gate's clock runs from ready on every path below, the early returns included.
  assetsGate.start()

  // Everything below runs in the project: hooks, the first turn.
  const configRoot = harness.releases.projectRoot()
  const startCommands = () => {
    // With the workspace's files in the folder, its `kortix.yaml` can hold unsaved edits: the command comes from the release or not at all.
    if (configRoot || !tree?.active()) runSandboxOnBoot(cfg, undefined, configRoot)
    if (workspaceSetup) void runWorkspaceSetup(workspaceSetup, { workspace: folder, repoUrl: cfg.repoUrl, branch: cfg.branchName, baseRef: cfg.defaultBranch })
  }
  // The agent's `workspace: { repos, setup }` and the boot command: detached, so they never hold readiness or
  // the first turn. They work on the workspace's files, so they start once those landed, or after a while without.
  if (tree?.active()) void Promise.race([tree.settled, Bun.sleep(TREE_SETTLE_WAIT_MS)]).then(startCommands)
  else startCommands()

  if (!sessionId) {
    // A builder boot with no session (image warm-up): nothing to claim or pin.
    logger.info('[boot] no session bound to this box; pi idle', { timeline: bootState.timeline })
    return
  }

  // ── The session log (P2.5, P6.4) ────────────────────────────────────────
  // Before the first turn, so its turn end flushes it, at the generation and
  // with the cursors the boot reconcile returned. pi's export is safe mid-turn
  // (an open reply is `streaming`), so a box that dies mid-turn loses at most 5 s.
  if (logBoot && startSessionLogJournal(createPiSessionLogPort(() => harness.runtime()?.sessionLogSnapshot() ?? null, undefined, (thread, message) => harness.runtime()?.sessionLogLive(thread, message) ?? null), { ...logBoot, midTurnMs: JOURNAL_MID_TURN_MS })) {
    logger.info('[session-log] journal started', { harness: 'pi', generation: logBoot.generation, restored: logBoot.cursors.length > 0, dumpDir: process.env.KORTIX_SESSION_LOG_DUMP_DIR?.trim() || null })
  }

  // ── The session's root and its first turn ───────────────────────────────
  // One deterministic root per session: nothing to create, nothing to list.
  void relayRuntimeSession(runtime.rootId)
  const claim = await claimPromise
  if (claim?.prompt) {
    try {
      const admitted = runtime.admit(initialPromptInput(claim))
      bootMark('initial-prompt-delivered')
      // Published AFTER admission: the control plane must never promote a
      // `delivering` record for a turn the runtime has not accepted.
      bootState.initialRuntimeSessionId = runtime.rootId
      void relayTurnAccepted(runtime.rootId, admitted.messageId, claim.turnToken)
        .then(() => bootMark('initial-turn-accepted'))
        .catch((err) => logger.warn('[boot] initial turn acceptance relay failed', { err: (err as Error).message }))
    } catch (err) {
      bootState.initialRuntimeSessionError = err instanceof Error ? err.message : String(err)
      logger.error('[boot] initial prompt admission failed', { err: bootState.initialRuntimeSessionError })
      return
    }
  } else {
    bootState.initialRuntimeSessionId = runtime.rootId
  }
  bootMark('runtime-ready')
  logger.info('[boot] pi session ready', { rootId: runtime.rootId, timeline: bootState.timeline })
  // Before the boot relay: the API binds the session credential to this box's
  // address of each IP family (egress-pin-relay.ts).
  pinEgressFamilies()
  relayBootTimelineToApi(bootState.timeline)
  scheduleRuntimeProjectionPush('boot')
  assetsGate.request()
}

/**
 * The runtime input of the claimed first turn. A composer's prompt comes as a
 * turn route body (`claim.body`): pi admits it exactly as the route would, with
 * the picks, the author and the turn's system text apps/api built for it. A CLI,
 * trigger or eval prompt is plain text.
 */
export function initialPromptInput(claim: InitialTurnClaim): PromptInput {
  if (claim.body !== undefined) {
    const parsed = parseRuntimePromptBody(claim.body)
    if (typeof parsed === 'string') throw new Error(`initial turn body refused: ${parsed}`)
    const prompt = toPrompt({ ...parsed, messageId: claim.messageId })
    if ('status' in prompt) throw new Error(`initial turn body refused: ${JSON.stringify(prompt.body)}`)
    return prompt
  }
  // ponytail: pi's admission takes plain text only, so the harness context
  // still rides inside the prompt here; the transcript shows the caller's
  // words plus the contract tail until pi grows a synthetic-part carrier.
  const text = claim.context ? `${claim.prompt}\n\n${claim.context}` : claim.prompt
  return { messageID: claim.messageId, text, files: [] }
}

/**
 * One convergence once pi is ready. A box that booted on a fallback (the API
 * or the archive store could not be reached) moves onto the desired release
 * here. Detached: it never delays readiness, and a turn in flight defers it to
 * the API's next trigger.
 */
function convergeAfterReady(harness: PiHarnessService): void {
  void harness.releases
    .converge(harness.runtime())
    .then((response) => {
      logger.info('[boot] config convergence after ready', {
        outcome: response.outcome,
        releaseId: response.config.release_id,
        source: response.config.source,
        reason: response.reason,
      })
    })
    .catch((err) => {
      if (err instanceof ConvergeBusyError) return
      logger.warn('[boot] config convergence after ready failed', { err: String(err) })
    })
}
