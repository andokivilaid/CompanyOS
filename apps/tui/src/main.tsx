/**
 * Boot.
 *
 *   register elements → CLI renderer → Kortix client → <Root/> on the saved
 *   workspace → token and workspace proved in parallel → (rare) remount
 *
 * The order matters.
 *
 *  1. `registerEmbeddedTerminal()` runs before the first render.
 *     `<embedded-terminal>` is not a built-in JSX tag; `extend()` has to have
 *     run before the element is ever created (`features/terminal/register.ts`).
 *  2. `createKortix` installs the process-global platform config that every
 *     `@kortix/sdk/react` hook reads, so it runs before the first hook renders.
 *     When no host is configured yet the login screen runs FIRST and calls
 *     `initKortix` itself once a host is picked.
 *  3. The renderer is created with `exitOnCtrlC: false`: the app owns Ctrl+C
 *     (press twice), and every exit path goes through `shutdown()` so the
 *     terminal is restored — an alternate-screen renderer that dies without
 *     `destroy()` leaves the user with a broken shell.
 *  4. The first frame is the app, before any network read (`bootPlan`): the
 *     saved workspace opens at once, and `checkBoot` proves the token and the
 *     workspace after it. A rejected token remounts on the login screen; a
 *     dead workspace remounts on the first live one. Only a first run (no
 *     saved workspace) and `--new --terminal` wait on the boot screen
 *     (`features/boot`), which narrates each read. While the alternate
 *     screen is up nothing writes to stderr — a stray line corrupts the frame —
 *     so every boot note becomes the first toast instead.
 *
 * This module is the app as a FUNCTION. `runTui()` resolves the exit code
 * instead of calling `process.exit`, because it has two callers and only one of
 * them owns the process:
 *
 *   - `src/index.tsx` — `pnpm --filter @kortix/tui dev`, which exits on it.
 *   - `kortix tui` (`apps/cli/src/commands/tui.ts`), which makes it the
 *     command's exit code.
 *
 * The CLI reaches this module through a DYNAMIC import, so the OpenTUI native
 * library and React load for `kortix tui` and for no other subcommand.
 */

import { applyTerminalThemeMode, themeFromEnvironment } from './theme.ts';

import { createCliRenderer } from '@opentui/core';
import { createRoot } from '@opentui/react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';

import { App } from './app.tsx';
import { QueryPolling } from './lib/query-polling.ts';
import { forgetHostIdentity } from './lib/host-identity.ts';
import {
  type ResolvedHost,
  hostOrigin,
  listHostEntries,
  tokenRejectionNotice,
} from './auth/hosts.ts';
import { type BootStep, BootScreen } from './features/boot/boot-screen.tsx';
import { LoginScreen } from './features/login/index.ts';
import { fullTerminalAtBoot } from './features/terminal/full-screen.ts';
import { registerEmbeddedTerminal } from './features/terminal/register.ts';
import { initKortix, kortix } from './kortix.ts';
import type { UiPrefs } from './layout/ui-prefs.ts';
import { initialUi, prefsPath, readPrefs } from './lib/prefs.ts';
import { NO_WORKSPACE_TEXT } from './lib/workspaces.ts';

registerEmbeddedTerminal();

export interface RunTuiOptions {
  /** The host to run against, or null to open the login screen. */
  host: ResolvedHost | null;
  /** The project whose sessions the sidebar lists. Falls back to the host's
   *  default project, then to the first project the host can see. */
  projectId?: string | null;
  /** Open this session at boot. */
  sessionId?: string | null;
  /**
   * `kortixt --new`: open on a new session with this agent. The first prompt
   * creates it; with `openTerminal` boot creates it first, for the shell.
   */
  newSession?: { agentName?: string } | null;
  /**
   * Open the session terminal full screen at boot (`--terminal`,
   * `KORTIX_TUI_TERMINAL=1`): the person's own terminal attached to the shell.
   * `Alt+J` returns to the TUI. Needs a session.
   */
  openTerminal?: boolean;
  /**
   * Draw the sidebar at boot. Undefined: the saved `/sidebar` choice
   * (`tui.json`), hidden the first time. `--sidebar` / `--no-sidebar` set it.
   */
  showSidebar?: boolean;
  /** Printed on the boot screen. The CLI passes its own; a source run is `dev`. */
  version?: string;
  /**
   * Take the mouse. On by default: clicks on tabs, the sidebar and the symbol, the
   * wheel in the transcript, and select-to-copy (`lib/copy-on-select.ts`).
   * `--no-mouse` (`KORTIX_TUI_MOUSE=0`) leaves it to the terminal instead.
   */
  mouse?: boolean;
}

export interface BootSessionDeps {
  createSession: (projectId: string, agentName?: string) => Promise<{ session_id: string }>;
}

const DEFAULT_BOOT_SESSION_DEPS: BootSessionDeps = {
  createSession: (projectId, agentName) =>
    kortix().projects.createSession(projectId, agentName ? { agent_name: agentName } : {}),
};

/**
 * `--new --terminal`: the session whose shell opens full screen, created on
 * the boot screen. A failure is a note, not a dead TUI: the sidebar still
 * works and Ctrl+N is one key away. `--new` alone creates nothing: the
 * draft's first prompt creates the session.
 */
export async function bootSession(
  projectId: string | null,
  request: RunTuiOptions['newSession'],
  note: (text: string) => void,
  deps: BootSessionDeps = DEFAULT_BOOT_SESSION_DEPS,
): Promise<string | null> {
  if (!request) return null;
  if (!projectId) {
    note(`--new needs a workspace. ${NO_WORKSPACE_TEXT}`);
    return null;
  }
  try {
    const created = await deps.createSession(projectId, request.agentName);
    return created.session_id;
  } catch (error) {
    const reason = error instanceof Error && error.message ? error.message : String(error);
    note(
      `Could not create a session${request.agentName ? ` for agent ${request.agentName}` : ''}: ${reason}`,
    );
    return null;
  }
}

export interface ResolveProjectDeps {
  /** Resolves when the project exists and this host may read it; rejects otherwise. */
  getProject: (projectId: string) => Promise<unknown>;
  /**
   * The host ACCOUNT's projects. A PAT can see every account its user belongs
   * to, and the unscoped list answers across all of them — on the first
   * machine this was measured the first row was a project in another account,
   * so the sidebar showed a raw id and the wrong sessions.
   */
  listProjects: (
    accountId: string | null,
  ) => Promise<Array<{ project_id: string }> | null | undefined>;
  /** Where a skipped candidate is reported. */
  note: (text: string) => void;
}

const DEFAULT_RESOLVE_PROJECT_DEPS: ResolveProjectDeps = {
  getProject: (projectId) => kortix().projects.get(projectId),
  listProjects: (accountId) =>
    accountId ? kortix().projects.listForAccount(accountId) : kortix().projects.list(),
  note: (text) => process.stderr.write(`${text}\n`),
};

/**
 * The project whose sessions the sidebar lists.
 *
 * Every candidate is PROVED before it is used. The CLI config's
 * `default_project` is written at login and never revalidated, so a project
 * that was deleted or moved since then boots the TUI onto a dead id: a raw
 * id where the name should be, an empty session list, and Files saying "Open
 * a session" with nothing to open. A candidate that does not answer is
 * skipped with one stderr line, and the first project the host can see wins.
 */
export async function resolveProjectId(
  candidates: (string | null | undefined)[],
  accountId: string | null = null,
  deps: ResolveProjectDeps = DEFAULT_RESOLVE_PROJECT_DEPS,
): Promise<string | null> {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (!trimmed) continue;
    try {
      await deps.getProject(trimmed);
      return trimmed;
    } catch (error) {
      const reason = error instanceof Error && error.message ? error.message : String(error);
      deps.note(
        `Workspace ${trimmed.slice(0, 8)} is not available on this host (${reason}); opening your first workspace.`,
      );
    }
  }
  // The host account first. An account with no project is not a workspace,
  // so when it has none, the first workspace in any account the person
  // belongs to opens instead.
  try {
    const projects = await deps.listProjects(accountId);
    const first = projects?.[0]?.project_id;
    if (first || !accountId) return first ?? null;
  } catch {
    if (!accountId) return null;
  }
  try {
    const projects = await deps.listProjects(null);
    return projects?.[0]?.project_id ?? null;
  } catch {
    return null;
  }
}

interface RootProps {
  /** The account the boot project belongs to (may differ from the host's active account). */
  initialAccountId: string | null;
  /** `--terminal`: open the session terminal full screen at boot. */
  initialTerminalFull: boolean;
  /** The layout at boot. */
  initialUi: UiPrefs;
  /** The first-run layout picker was answered before. */
  onboarded: boolean;
  /** What boot had to work around (a dead default project), shown once as a toast. */
  bootNotice: string | null;
  initialHost: ResolvedHost | null;
  /** Why boot fell through to the login screen, when it did. */
  initialNotice: string | null;
  initialProjectId: string | null;
  initialSessionId: string | null;
  /** `--new --agent`: the agent the draft's first prompt starts. */
  draftAgent: string | null;
  onQuit: () => void;
}

/**
 * Login or app.
 *
 * The host is state, so `Ctrl+H` is a state change and not a process restart:
 * the login screen comes back, the user picks another host, `initKortix`
 * rebuilds the one client, the query cache and SDK identity state are cleared
 * (`forgetHostIdentity`), and the app remounts with a fresh `key` so every
 * observer and every SSE stream is torn down with the old host.
 */
function Root({
  initialHost,
  initialNotice,
  bootNotice,
  initialProjectId,
  initialSessionId,
  initialAccountId,
  initialTerminalFull,
  initialUi: bootUi,
  draftAgent,
  onboarded,
  onQuit,
}: RootProps) {
  const [host, setHost] = useState<ResolvedHost | null>(initialHost);
  const [notice, setNotice] = useState<string | null>(initialNotice);
  /** The host `Alt+H` left behind, so Esc can put it back. Null at boot. */
  const [previousHost, setPreviousHost] = useState<ResolvedHost | null>(null);
  const [projectId, setProjectId] = useState<string | null>(initialProjectId);
  const [generation, setGeneration] = useState(0);
  const queryClient = useQueryClient();

  const onLoggedIn = useCallback((resolved: ResolvedHost) => {
    setNotice(null);
    // A sign-in is an identity change: the cache and SDK state of the host
    // before it must not render under the new one.
    forgetHostIdentity(queryClient);
    initKortix(resolved);
    setHost(resolved);
    setPreviousHost(null);
    setProjectId(resolved.defaultProjectId ?? null);
    setGeneration((value) => value + 1);
    // A fresh sign-in has no default workspace yet: open the first one, as a
    // boot does, instead of "no workspace".
    if (!resolved.defaultProjectId) {
      // `App` reads its workspace once, on mount: the new generation remounts it.
      void resolveProjectId([], resolved.accountId || null).then((first) => {
        if (!first) return;
        setProjectId(first);
        setGeneration((value) => value + 1);
      });
    }
  }, [queryClient]);

  // Esc on the host list. With a host behind it this is "never mind" and the
  // app comes back on the SAME host — `initKortix` again because the login
  // screen's own validation may have re-pointed the process-global config.
  // At boot there is nothing behind it, so it quits.
  const onCancel = useCallback(() => {
    if (!previousHost) return onQuit();
    initKortix(previousHost);
    setHost(previousHost);
    setPreviousHost(null);
  }, [previousHost, onQuit]);

  if (!host) {
    return (
      <LoginScreen
        hosts={listHostEntries()}
        width={process.stdout.columns ?? 80}
        height={process.stdout.rows ?? 24}
        onLoggedIn={onLoggedIn}
        onQuit={onCancel}
        cancelLabel={previousHost ? 'Esc back' : 'Esc quit'}
        notice={notice}
      />
    );
  }

  return (
    <App
      bootNotice={bootNotice}
      key={`${host.name}:${host.backendUrl}:${generation}`}
      host={host}
      projectId={projectId}
      accountId={initialAccountId ?? (host.accountId || null)}
      initialSessionId={initialSessionId}
      initialTerminalFull={initialTerminalFull}
      initialUi={bootUi}
      draftAgent={draftAgent}
      onboarded={onboarded}
      onQuit={onQuit}
      onSwitchHost={() => {
        setPreviousHost(host);
        setHost(null);
      }}
    />
  );
}

/**
 * Boot preflight: prove the resolved token before the first hook renders.
 *
 * Without this a rejected token — most often a stale `KORTIX_TOKEN` a sandbox
 * session left exported in the shell, which outranks `kortix login` for the
 * CLI and the TUI alike — boots an app whose every list is empty and whose
 * account picker has nothing to pick. The login screen with the reason is the
 * honest state. `validateToken` never throws.
 */
export async function preflight(host: ResolvedHost): Promise<string | null> {
  const result = await kortix().validateToken();
  if (result.valid) return null;
  return tokenRejectionNotice(
    host,
    result.error?.status ?? 0,
    result.error?.message ?? 'token rejected',
  );
}

/** What the app mounts with. */
interface BootState {
  host: ResolvedHost | null;
  notice: string | null;
  notes: string[];
  projectId: string | null;
  accountId: string | null;
  sessionId: string | null;
}

export type BootPlan =
  | { kind: 'login' }
  | { kind: 'app'; projectId: string; accountId: string | null }
  | { kind: 'resolve' };

/**
 * What boot can open before any network read.
 *
 *   no host                    → the login screen
 *   `--workspace` or the saved default workspace → the app, proved after the first frame
 *   no workspace, or `--new --terminal`          → the boot screen resolves first
 */
export function bootPlan(
  host: ResolvedHost | null,
  options: Pick<RunTuiOptions, 'projectId' | 'newSession' | 'openTerminal'>,
): BootPlan {
  if (!host) return { kind: 'login' };
  if (options.newSession && options.openTerminal) return { kind: 'resolve' };
  const projectId = options.projectId?.trim() || host.defaultProjectId;
  if (!projectId) return { kind: 'resolve' };
  return {
    kind: 'app',
    projectId,
    accountId: projectId === host.defaultProjectId ? (host.defaultProjectAccountId ?? null) : null,
  };
}

export interface BootCheck {
  /** Why the token failed; null when it is good. */
  notice: string | null;
  projectOk: boolean;
  /** The workspace's account, when it answered. */
  accountId: string | null;
}

/** The token and the workspace, proved in parallel after the first frame. */
export async function checkBoot(
  host: ResolvedHost,
  plan: { projectId: string },
  deps: { getProject: (projectId: string) => Promise<unknown> } = DEFAULT_RESOLVE_PROJECT_DEPS,
): Promise<BootCheck> {
  const [notice, project] = await Promise.all([
    preflight(host),
    deps.getProject(plan.projectId).then(
      (row) => ({ ok: true, accountId: (row as { account_id?: string | null } | null)?.account_id ?? null }),
      () => ({ ok: false, accountId: null }),
    ),
  ]);
  return { notice, projectOk: project.ok, accountId: project.accountId };
}

/**
 * Run the whole app and resolve its exit code.
 *
 * Resolves only once the renderer has been destroyed, so the caller writing to
 * stdout afterwards writes to a restored terminal, not into the alternate
 * screen. Every process-level handler this installs is removed on the way out:
 * the CLI keeps running in this process after `kortix tui` returns.
 */
export async function runTui(options: RunTuiOptions): Promise<number> {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        // There is no window to focus in a terminal, and a TUI that refetches
        // on every keystroke burns the API. The SDK's own query contracts set
        // per-query staleness; these are only the process-wide floors.
        refetchOnWindowFocus: false,
        retry: 2,
      },
    },
  });

  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    useMouse: options.mouse !== false,
    // A click never moves the keyboard: the app decides who owns it (`focused` props), and
    // the chat input is the owner whenever nothing else is open. OpenTUI's default focuses
    // whatever was clicked, which took the keyboard from the input with no way back.
    autoFocus: false,
  });
  // The theme follows the terminal when the environment does not decide it.
  // Ghostty answers in a few ms; a terminal that never answers costs the cap.
  if (!themeFromEnvironment()) {
    const THEME_QUERY_MS = 120;
    applyTerminalThemeMode(await renderer.waitForThemeMode(THEME_QUERY_MS).catch(() => null));
  }
  const root = createRoot(renderer);
  const version = options.version?.trim() || 'dev';

  return await new Promise<number>((resolve) => {
    let stopped = false;
    const shutdown = (code = 0, error?: unknown): void => {
      if (stopped) return;
      stopped = true;
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onRejection);
      process.off('SIGTERM', onSigterm);
      process.off('SIGHUP', onSighup);
      try {
        root.unmount();
      } catch {
        // A reconciler already torn down by the error we are handling.
      }
      renderer.destroy();
      if (error) {
        process.stderr.write(
          `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
        );
      }
      resolve(code);
    };

    const onUncaught = (error: unknown) => shutdown(1, error);
    const onRejection = (error: unknown) => shutdown(1, error);
    const onSigterm = () => shutdown(0);
    const onSighup = () => shutdown(0);

    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onRejection);
    process.on('SIGTERM', onSigterm);
    process.on('SIGHUP', onSighup);

    const sidebarUi = (): UiPrefs =>
      options.showSidebar === undefined
        ? initialUi()
        : { ...initialUi(), sidebar: { ...initialUi().sidebar, on: options.showSidebar } };
    // Each mount gets a new key: a correction after the first frame (a
    // rejected token, a dead workspace) starts the app over on the right state.
    // The tree renders ONCE; a later mount sets the host's state, so the key
    // change unmounts the old app inside React. A second `root.render` of a
    // new tree left the first app mounted, and both handled every key.
    let mounts = 0;
    let setBoot: ((next: { state: BootState; key: number }) => void) | null = null;
    const BootHost = ({ first }: { first: { state: BootState; key: number } }) => {
      const [boot, setBootState] = useState(first);
      setBoot = setBootState;
      const state = boot.state;
      return (
        <QueryClientProvider client={queryClient}>
          <QueryPolling client={queryClient} />
          <Root
            key={boot.key}
            initialHost={state.host}
            initialNotice={state.notice}
            bootNotice={state.notes.length ? state.notes.join(' ') : null}
            initialProjectId={state.projectId}
            initialSessionId={state.sessionId}
            initialAccountId={state.accountId}
            initialTerminalFull={fullTerminalAtBoot(options.openTerminal, state.sessionId)}
            initialUi={sidebarUi()}
            draftAgent={options.newSession?.agentName ?? null}
            onboarded={readPrefs(prefsPath()).onboarded}
            onQuit={() => shutdown(0)}
          />
        </QueryClientProvider>
      );
    };
    const mount = (state: BootState) => {
      mounts += 1;
      const next = { state, key: mounts };
      if (setBoot) setBoot(next);
      else root.render(<BootHost first={next} />);
    };

    let host = options.host;
    if (host) initKortix(host);
    const plan = bootPlan(host, options);
    const sessionId = options.sessionId?.trim() || null;

    // The usual start: the saved workspace opens in the first frame, and the
    // token and the workspace are proved after it, in parallel.
    if (plan.kind !== 'resolve') {
      mount({
        host,
        notice: null,
        notes: [],
        projectId: plan.kind === 'app' ? plan.projectId : null,
        accountId: plan.kind === 'app' ? plan.accountId : null,
        sessionId,
      });
      if (plan.kind === 'app' && host) {
        const proved = host;
        void checkBoot(proved, plan)
          .then(async (check) => {
            if (check.notice) {
              mount({ host: null, notice: check.notice, notes: [], projectId: null, accountId: null, sessionId: null });
              return;
            }
            if (check.projectOk) {
              // `--workspace` in another account: the sidebar follows the workspace's account.
              if (check.accountId && check.accountId !== plan.accountId) {
                mount({ host: proved, notice: null, notes: [], projectId: plan.projectId, accountId: check.accountId, sessionId });
              }
              return;
            }
            const notes: string[] = [];
            const projectId = await resolveProjectId(
              [options.projectId, proved.defaultProjectId],
              proved.accountId || null,
              { ...DEFAULT_RESOLVE_PROJECT_DEPS, note: (text) => notes.push(text) },
            );
            mount({ host: proved, notice: null, notes, projectId, accountId: null, sessionId: null });
          })
          .catch((error: unknown) => shutdown(1, error));
      }
      return;
    }

    // No saved workspace (a first run), or `--new --terminal`, whose shell
    // needs the session before the first frame: the boot screen narrates.
    const steps: BootStep[] = [
      { id: 'host', label: 'Signing in', state: 'waiting', detail: hostOrigin(host!.backendUrl) },
      { id: 'project', label: 'Opening the workspace', state: 'waiting' },
      ...(options.newSession ? [{ id: 'session', label: 'Starting a session', state: 'waiting' as const }] : []),
    ];
    const paint = () => root.render(<BootScreen steps={[...steps]} version={version} />);
    const mark = (id: string, state: BootStep['state'], detail?: string) => {
      const step = steps.find((entry) => entry.id === id);
      if (!step) return;
      step.state = state;
      if (detail !== undefined) step.detail = detail;
      paint();
    };
    paint();

    const boot = async () => {
      let notice: string | null = null;
      if (host) {
        mark('host', 'running');
        notice = await preflight(host);
        if (notice) {
          mark('host', 'failed', 'token rejected');
          host = null;
        } else {
          mark('host', 'done', host.userEmail || hostOrigin(host.backendUrl));
        }
      }
      const bootNotes: string[] = [];
      const note = (text: string) => bootNotes.push(text);

      let projectId: string | null = null;
      let bootAccountId: string | null = null;
      if (host) {
        mark('project', 'running');
        projectId = await resolveProjectId(
          [options.projectId, host.defaultProjectId],
          host.accountId || null,
          { ...DEFAULT_RESOLVE_PROJECT_DEPS, note },
        );
        // `--project` may name a project outside the host's active account; the
        // sidebar and every account-scoped read follow the PROJECT's account.
        let projectName: string | null = null;
        if (projectId) {
          try {
            const project = (await kortix().projects.get(projectId)) as {
              account_id?: string | null;
              name?: string | null;
            };
            bootAccountId = project.account_id ?? null;
            projectName = project.name ?? null;
          } catch {
            bootAccountId = null;
          }
        }
        mark(
          'project',
          'done',
          projectName ?? (projectId ? projectId.slice(0, 8) : 'No workspace yet'),
        );
      }

      let createdSessionId: string | null = null;
      if (host && options.newSession) {
        mark('session', 'running');
        createdSessionId = await bootSession(projectId, options.newSession, note);
        mark(
          'session',
          createdSessionId ? 'done' : 'failed',
          createdSessionId ? undefined : 'see the note',
        );
      }
      mount({
        host,
        notice,
        notes: bootNotes,
        projectId,
        accountId: bootAccountId,
        sessionId: createdSessionId ?? sessionId,
      });
    };
    boot().catch((error: unknown) => shutdown(1, error));
  });
}
