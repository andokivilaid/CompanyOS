import { dispatchCli, isManagementSubcommand } from '@/app/cli'
import type { HarnessBootContext } from '@/harness/harness'

/**
 * The daemon's modules (~2,600: pi, the harness, every service), loaded only
 * when a verb needs them. `kortixd local` (the clipboard and `open` shims in a
 * person's terminal) runs on every paste: it loads the CLI alone, ~10 times
 * faster than the whole graph.
 */
async function loadDaemon() {
  const [git, harness, eventBus, log, staticWeb, server, shutdown, runtimeAssets, computerLink, computerLinkService, workspaceView, bootConfig] = await Promise.all([
    import('@/lib/git/git'),
    import('@/harness/harness'),
    import('@/services/event-bus/kortix-event-bus'),
    import('@/lib/log/logger'),
    import('@/services/static-web/static-web'),
    import('@/app/server'),
    import('@/app/shutdown'),
    import('@/services/runtime-assets/runtime-assets'),
    import('@/services/computer-link'),
    import('@/services/computer-link/service'),
    import('@/services/workspace-view'),
    import('@/services/config-provider/boot-config'),
  ])
  return {
    ...git,
    ...harness,
    ...eventBus,
    ...log,
    ...staticWeb,
    ...server,
    ...shutdown,
    ...runtimeAssets,
    ...computerLink,
    ...computerLinkService,
    ...workspaceView,
    readBootConfigPointer: bootConfig.readBootConfigPointer,
  }
}

async function main() {
  const bootTime = Date.now()
  const {
    registerHarnessAssets,
    resolveHarness,
    loadConfig,
    kortixEventBus,
    enableDaemonLogFile,
    logger,
    startStaticWebServer,
    harnessProtectedPathSegments,
    createComputerLinkService,
    startComputerLink,
    startProxy,
    daemonPorts,
    installShutdownHandlers,
    startWorkspaceView,
    readBootConfigPointer,
  } = await loadDaemon()
  registerHarnessAssets((cfg) => resolveHarness(cfg).assets)
  const cfg = loadConfig()
  const selected = resolveHarness(cfg)
  const bootState = selected.createBootState()
  // Publish boot phases through the same sequenced stream as runtime frames.
  const bootMark = (label: string) => {
    const atMs = Date.now() - bootTime
    bootState.timeline.push({ label, atMs })
    kortixEventBus().publishDaemon('kortix.boot', { label, at_ms: atMs })
  }
  const daemonLog = enableDaemonLogFile()
  logger.info('[boot] kortix-sandbox-agent-server starting', {
    servicePort: cfg.servicePort,
    ...selected.bootDetails(cfg),
    staticPort: cfg.staticPort,
    pid: process.pid,
    bun: typeof Bun !== 'undefined' ? Bun.version : null,
    daemonLogFile: daemonLog.path,
  })

  // Static previews stay available while the repository and runtime boot.
  const staticWeb = startStaticWebServer(harnessProtectedPathSegments(), cfg.staticPort)
  bootMark('static-web')
  // The person's computer: `/computer` and its paths mount now, before any
  // link, so that the first access asks for one. Shims and `kortixd local` too.
  const computer = createComputerLinkService(cfg, { excludedPorts: () => daemonPorts(cfg) })
  const computerLink = startComputerLink(computer)
  // The workspace's files the session may read, in one tree laid out like the repository
  // (`/opt/kortix/workspace`): the running release and the session's Files folders.
  startWorkspaceView({ releaseDir: async () => (await readBootConfigPointer())?.dir ?? null })
  const serve: HarnessBootContext['serve'] = (harness, projectEnv) => {
    const proxy = startProxy(cfg, harness, bootTime, bootState, projectEnv, staticWeb.port, computer)
    // The proxy's stop is the shutdown's first step: the mount goes with it.
    const server: typeof proxy = {
      port: proxy.port,
      reload: (next) => proxy.reload(next),
      async stop() {
        await computerLink.stop()
        await proxy.stop()
      },
    }
    return { server, shutdown: installShutdownHandlers(harness.lifecycle, server, staticWeb) }
  }
  const context: HarnessBootContext = { cfg, bootTime, bootState, bootMark, serve }

  await selected.run(context)
}

// Subcommand dispatch. The compiled binary is reused as a git credential
// helper (`kortix-agent git-credential get`) — git execs it when it needs a
// push/clone credential for the managed remote. Detect that mode before the
// daemon boot path so we don't start a runtime/proxy just to print a token.
const subcommand = process.argv[2]

async function fatal(err: unknown): Promise<never> {
  const { logger } = await import('@/lib/log/logger')
  logger.error('[boot] fatal', err)
  process.exit(1)
}

if (import.meta.main) {
  if (subcommand === 'git-credential') {
    loadDaemon()
      .then(({ runGitCredentialHelper, loadConfig }) => runGitCredentialHelper(loadConfig(), process.argv[3]))
      .then((code) => process.exit(code))
      .catch(() => process.exit(0))
  } else if (subcommand === 'warm-pi-packages') {
    // Image build only: load the pi system packages once so their jiti cache
    // ships in the image. A package that fails to install or load fails the build.
    loadDaemon()
      .then(({ warmPiSystemPackages }) => warmPiSystemPackages(process.env.KORTIX_PI_AGENT_DIR))
      .then((status) => {
        process.stdout.write(`${JSON.stringify(status)}\n`)
        process.exit(status.failed.length > 0 ? 1 : 0)
      })
      .catch((error) => {
        process.stderr.write(`[warm-pi-packages] ${error instanceof Error ? error.message : String(error)}\n`)
        process.exit(1)
      })
  } else if (subcommand === 'bake-runtime-assets-state') {
    // Image build only: record which CLI, daemon, skill overlay and harness
    // this image carries, so a box booted from it states that on its FIRST
    // health read instead of after its first reconcile. A missing artifact
    // fails the build rather than shipping a box that reports a lie. Every
    // box runs pi, so pi reports its release.
    loadDaemon()
      .then(({ registerHarnessAssets, resolveHarness, bakeRuntimeAssetsState }) => {
        registerHarnessAssets(() => resolveHarness(undefined, 'pi').assets)
        return bakeRuntimeAssetsState()
      })
      .then((state) => {
        process.stdout.write(`${JSON.stringify(state)}\n`)
        process.exit(0)
      })
      .catch((error) => {
        process.stderr.write(
          `[bake-runtime-assets-state] ${error instanceof Error ? error.message : String(error)}\n`,
        )
        process.exit(1)
      })
  } else if (isManagementSubcommand(subcommand)) {
    // kortixd management CLI: version / install / update / rollback /
    // --health-check / local / --help. `serve` and any unrecognized verb fall
    // through to the daemon below. See src/app/cli.ts.
    dispatchCli(process.argv.slice(2))
      .then((outcome) => {
        if (outcome.action === 'exit') process.exit(outcome.code)
        // action === 'serve' cannot happen here (management verbs never serve),
        // but boot the daemon defensively rather than exit silently.
        main().catch(fatal)
      })
      .catch((err) => {
        process.stderr.write(`[kortixd] ${err instanceof Error ? err.message : String(err)}\n`)
        process.exit(1)
      })
  } else {
    main().catch(fatal)
  }
}
