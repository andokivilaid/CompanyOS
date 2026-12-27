/**
 * `kortix computer` — the person's own computer, connected to Kortix.
 *
 * The computer agent (`@kortix/agent-tunnel`) runs on the computer. The Kortix
 * desktop app bundles it; anywhere else it runs from npm. This command finds
 * that agent and delegates to it: `connect` pairs this machine, `access` and
 * `disconnect` change it. `status` reads what the agent wrote on this machine
 * (`<AGENT_TUNNEL_HOME or ~/.agent-tunnel>/state.json`, `access.json`) and the
 * person's computers on the active host (`GET /v1/tunnel/connections`).
 *
 * The agent's files are read, never written. The agent's `config.json` holds
 * its credential: only its non-secret fields are read.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { loadAuth, type Auth } from '../api/auth.ts';
import { clientFromAuth } from '../api/client.ts';
import { sandboxEnvValue } from '../api/sandbox-env.ts';
import { sdkBackendUrl } from '../api/sdk.ts';
import { splitHelp } from '../command-argv.ts';
import { emitJson, fail, takeFlagBool } from '../command-helpers.ts';
import { C, help, status } from '../style.ts';

const HELP = help`Usage: kortix computer <subcommand> [options]

Connect your own computer to Kortix. Your private sessions then open its files
at their own paths (\`/Users/you/…\`). The Kortix desktop app does the same in
one click.

Subcommands:
  status                     Show whether this computer is connected, and your
                             computers on the active host
  connect [--reauth]         Connect this computer to the active host
                             (--reauth: pair again when Kortix no longer
                             accepts it)
  access <ask|always|off>    Set when Kortix may use this computer. Also takes
                             --allow-for <minutes>, --revoke, --deny
  allow [minutes]            Allow it now, for 1–1440 minutes (default 1440):
                             answers a session waiting on "Ask each time"
  deny                       Refuse calls for 10 minutes
  revoke                     End an allow before its time
  pause                      Stop the connection, also after login
  resume                     Start it again
  keep-awake <on|off>        Keep this computer from sleeping while connected
  disconnect                 Remove this computer from Kortix

Options:
  --json              Machine-readable output.
  -h, --help          Show this help.

Examples:
  kortix computer connect
  kortix computer access ask
  kortix computer allow 60
  kortix computer status --json
`;

const ACCESS_MODES = ['ask', 'always', 'off'] as const;
const ACTION_DONE: Record<string, string> = {
  allow: 'Allowed.',
  deny: 'Refused for 10 minutes.',
  revoke: 'Allow ended.',
  pause: 'Paused. `kortix computer resume` starts it again.',
  resume: 'Resumed.',
  'keep-awake': 'Keep awake changed.',
};
type AccessMode = (typeof ACCESS_MODES)[number];
const NPX_PACKAGE = '@kortix/agent-tunnel@latest';
const STATUS_TIMEOUT_MS = 5_000;

// ── Dependencies (injected in tests) ────────────────────────────────────────

export interface RunResult {
  code: number;
  stdout: string;
}

export interface ComputerDeps {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  exists: (path: string) => boolean;
  readFile: (path: string) => string | null;
  /** On PATH, or null. */
  which: (name: string) => string | null;
  /** `inherit`: the agent talks to the person's terminal. Else stdout is captured. */
  run: (
    cmd: readonly string[],
    opts: { env: NodeJS.ProcessEnv; inherit: boolean; timeoutMs?: number },
  ) => Promise<RunResult>;
  auth: () => Auth | null;
  /** The caller's computers on the active host. Throws on an API error. */
  listComputers: (auth: Auth) => Promise<TunnelRow[]>;
  inSession: boolean;
}

function readFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function whichOnPath(name: string): string | null {
  const found = typeof Bun !== 'undefined' ? Bun.which(name) : null;
  return found ?? null;
}

function runProcess(
  cmd: readonly string[],
  opts: { env: NodeJS.ProcessEnv; inherit: boolean; timeoutMs?: number },
): Promise<RunResult> {
  return new Promise((done) => {
    const child = spawn(cmd[0]!, cmd.slice(1), {
      env: opts.env,
      stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'ignore'],
      timeout: opts.timeoutMs,
      windowsHide: true,
    });
    let stdout = '';
    child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.on('error', () => done({ code: 127, stdout }));
    child.on('close', (code, signal) => done({ code: code ?? (signal ? 1 : 0), stdout }));
  });
}

export function defaultDeps(): ComputerDeps {
  return {
    env: process.env,
    home: homedir(),
    platform: process.platform,
    exists: existsSync,
    readFile: readFileOrNull,
    which: whichOnPath,
    run: runProcess,
    auth: loadAuth,
    listComputers: (auth) => clientFromAuth(auth).get<TunnelRow[]>('/tunnel/connections'),
    inSession: Boolean(sandboxEnvValue('KORTIX_TOKEN')),
  };
}

// ── Finding the agent ───────────────────────────────────────────────────────

/** How to run the computer agent's CLI on this machine. */
export interface AgentRunner {
  /**
   * `desktop`: the agent the Kortix desktop app bundles. `kortix`: the agent
   * inside the kortix binary (`kortix __computer-agent`). `path`:
   * `agent-tunnel` on PATH. `npx`: from npm.
   */
  kind: 'desktop' | 'kortix' | 'path' | 'npx';
  /** The argv before the agent's own arguments. */
  prefix: string[];
  env: NodeJS.ProcessEnv;
}

/** `AGENT_TUNNEL_HOME`, else `~/.agent-tunnel`: the agent's own rule. */
export function agentHome(deps: Pick<ComputerDeps, 'env' | 'home'>): string {
  const override = deps.env.AGENT_TUNNEL_HOME?.trim();
  return override ? resolve(override) : join(deps.home, '.agent-tunnel');
}

/**
 * The agent bundled in an installed Kortix desktop app: the app's own binary
 * runs it as Node (`ELECTRON_RUN_AS_NODE=1`), as the app does. macOS
 * (`/Applications`, `~/Applications`) and the Windows per-user install. The
 * Linux AppImage has no fixed place, so Linux uses npm.
 */
export function desktopAgent(deps: Pick<ComputerDeps, 'env' | 'home' | 'platform' | 'exists'>): AgentRunner | null {
  const candidates: Array<{ execPath: string; script: string }> = [];
  if (deps.platform === 'darwin') {
    for (const app of ['/Applications/Kortix.app', join(deps.home, 'Applications', 'Kortix.app')]) {
      candidates.push({
        execPath: join(app, 'Contents', 'MacOS', 'Kortix'),
        script: join(app, 'Contents', 'Resources', 'agent-tunnel', 'agent-cli.js'),
      });
    }
  } else if (deps.platform === 'win32') {
    const local = deps.env.LOCALAPPDATA || join(deps.home, 'AppData', 'Local');
    const dir = join(local, 'Programs', 'Kortix');
    candidates.push({ execPath: join(dir, 'Kortix.exe'), script: join(dir, 'resources', 'agent-tunnel', 'agent-cli.js') });
  }
  for (const { execPath, script } of candidates) {
    if (deps.exists(execPath) && deps.exists(script)) {
      return { kind: 'desktop', prefix: [execPath, script], env: { ...deps.env, ELECTRON_RUN_AS_NODE: '1' } };
    }
  }
  return null;
}

/**
 * The agent inside the kortix binary. A compiled `kortix` sets `KORTIX_BIN` to
 * itself (`index.ts`), and the TUI it starts inherits it. A source run has none.
 */
export function kortixAgent(deps: Pick<ComputerDeps, 'env'>): AgentRunner | null {
  const bin = deps.env.KORTIX_BIN?.trim();
  return bin ? { kind: 'kortix', prefix: [bin, '__computer-agent'], env: { ...deps.env } } : null;
}

/**
 * The agent to run for a change: the desktop app's (one runtime, which macOS
 * grants once), then the one inside kortix, then `agent-tunnel` on PATH, then npm.
 */
export function agentRunner(deps: Pick<ComputerDeps, 'env' | 'home' | 'platform' | 'exists' | 'which'>): AgentRunner {
  const desktop = desktopAgent(deps);
  if (desktop) return desktop;
  const embedded = kortixAgent(deps);
  if (embedded) return embedded;
  const onPath = deps.which('agent-tunnel');
  if (onPath) return { kind: 'path', prefix: [onPath], env: { ...deps.env } };
  const npx = deps.platform === 'win32' ? 'npx.cmd' : 'npx';
  return { kind: 'npx', prefix: [npx, '--yes', NPX_PACKAGE], env: { ...deps.env } };
}

/** The relay URL the agent pairs with: `<api>/v1/tunnel`. */
export function relayUrl(apiBase: string): string {
  return `${sdkBackendUrl(apiBase)}/tunnel`;
}

export function connectArgv(runner: AgentRunner, apiBase: string, json: boolean): string[] {
  // `--daemon`: the agent installs its background service, as the desktop app asks.
  return [...runner.prefix, 'connect', '--api-url', relayUrl(apiBase), '--daemon', ...(json ? ['--json'] : [])];
}

// ── Status ──────────────────────────────────────────────────────────────────

/** A row of `GET /v1/tunnel/connections`, the fields this command reads. */
export interface TunnelRow {
  tunnelId: string;
  name: string;
  status?: string;
  isLive: boolean;
  capabilities: string[];
  lastHeartbeatAt: string | null;
  machineInfo?: Record<string, unknown>;
  ownerUserId?: string | null;
  access?: { mode?: string } | null;
}

type AgentState = 'connecting' | 'online' | 'offline' | 'rejected' | 'standby';

export interface LocalComputer {
  /** Which agent CLI runs here, or null when only its files are left. */
  agent: AgentRunner['kind'] | null;
  /** Where the answer came from: the agent's `status --json`, or its files. */
  source: 'agent' | 'files';
  home: string;
  paired: boolean;
  tunnelId: string | null;
  /** The relay the agent pairs with (`<api>/v1/tunnel`). */
  apiUrl: string | null;
  /** True when that is the active host. Null when no host is signed in or nothing is paired. */
  matchesHost: boolean | null;
  state: AgentState | null;
  capabilities: string[];
  access: { mode: string; grantedUntil: string | null; deniedUntil: string | null } | null;
}

export interface ComputerStatus {
  computer: LocalComputer;
  host: { apiUrl: string } | null;
  /** The caller's computers on the active host. Null when they could not be read. */
  computers: Array<Pick<TunnelRow, 'tunnelId' | 'name' | 'isLive' | 'capabilities' | 'lastHeartbeatAt'> & {
    os: string | null;
    accessMode: string | null;
    thisComputer: boolean;
  }> | null;
  computersError?: string;
}

function parseJson(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const AGENT_STATES = new Set<AgentState>(['connecting', 'online', 'offline', 'rejected', 'standby']);
const agentState = (value: unknown): AgentState | null =>
  typeof value === 'string' && AGENT_STATES.has(value as AgentState) ? (value as AgentState) : null;

function accessOf(value: unknown): LocalComputer['access'] {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const mode = str(record.mode);
  if (!mode) return null;
  return { mode, grantedUntil: str(record.grantedUntil), deniedUntil: str(record.deniedUntil) };
}

function sameOrigin(a: string | null, b: string | null): boolean | null {
  if (!a || !b) return null;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return null;
  }
}

/** The agent's files: `state.json`, `access.json`, and the non-secret fields of `config.json`. */
export function readAgentFiles(deps: Pick<ComputerDeps, 'readFile'>, home: string) {
  const state = parseJson(deps.readFile(join(home, 'state.json')));
  const access = parseJson(deps.readFile(join(home, 'access.json')));
  const config = parseJson(deps.readFile(join(home, 'config.json')));
  const tunnelId = str(config?.tunnelId) ?? str(state?.tunnelId);
  return {
    paired: Boolean(str(config?.tunnelId) && str(config?.token)),
    tunnelId,
    apiUrl: str(config?.apiUrl) ?? str(state?.apiUrl),
    state: agentState(state?.status),
    capabilities: strings(config?.enabledCapabilities),
    access: accessOf(access),
    keepAwake: access?.keepAwake === true,
    any: Boolean(state || access || config),
  };
}

export async function readLocalComputer(deps: ComputerDeps, hostApi: string | null): Promise<LocalComputer> {
  const home = agentHome(deps);
  const desktop = desktopAgent(deps) ?? kortixAgent(deps);
  const onPath = desktop ? null : deps.which('agent-tunnel');
  const runner: AgentRunner | null = desktop ?? (onPath ? { kind: 'path', prefix: [onPath], env: { ...deps.env } } : null);
  const files = readAgentFiles(deps, home);

  // The agent's own answer when it runs here; npm is never fetched for a status.
  if (runner) {
    const result = await deps.run([...runner.prefix, 'status', '--json'], {
      env: runner.env,
      inherit: false,
      timeoutMs: STATUS_TIMEOUT_MS,
    });
    const own = result.code === 0 ? parseJson(result.stdout) : null;
    if (own && typeof own.paired === 'boolean') {
      const state = own.state && typeof own.state === 'object' ? (own.state as Record<string, unknown>) : null;
      const apiUrl = str(own.apiUrl);
      return {
        agent: runner.kind,
        source: 'agent',
        home: str(own.home) ?? home,
        paired: own.paired,
        tunnelId: str(own.tunnelId),
        apiUrl,
        matchesHost: own.paired ? sameOrigin(apiUrl, hostApi) : null,
        state: agentState(state?.status),
        capabilities: strings(own.capabilities),
        access: accessOf(own.access),
      };
    }
  }

  return {
    agent: runner?.kind ?? null,
    source: 'files',
    home,
    paired: files.paired,
    tunnelId: files.tunnelId,
    apiUrl: files.apiUrl,
    matchesHost: files.paired ? sameOrigin(files.apiUrl, hostApi) : null,
    state: files.paired ? files.state : null,
    capabilities: files.capabilities,
    access: files.paired ? files.access : null,
  };
}

/**
 * Whether this computer serves the host's private sessions, from the agent's
 * files alone: no process is started, so a caller may ask at boot.
 * - `connected`: paired with this host.
 * - `other_host`: paired with another API origin.
 * - `needs_reconnect`: paired with this host, and Kortix no longer accepts it.
 * - `not_connected`: no credential here.
 */
export type ComputerHere =
  | {
      kind: 'connected';
      apiUrl: string | null;
      /** The pairing's tunnel: how a server row (`/tunnel/connections`) is known to be this computer. */
      tunnelId?: string | null;
      state: AgentState | null;
      /** `ask`, `always` or `off`. Null: the agent wrote no access file. */
      access: string | null;
      /** An allow in force until then (ISO), from "Allow" or an answered request. */
      grantedUntil: string | null;
      keepAwake: boolean;
      capabilities: string[];
    }
  | { kind: 'other_host'; apiUrl: string | null }
  | { kind: 'needs_reconnect'; apiUrl: string | null }
  | { kind: 'not_connected' };

export function readComputerHere(
  deps: Pick<ComputerDeps, 'env' | 'home' | 'readFile'>,
  hostApi: string,
): ComputerHere {
  const files = readAgentFiles(deps, agentHome(deps));
  if (!files.paired) return { kind: 'not_connected' };
  if (sameOrigin(files.apiUrl, sdkBackendUrl(hostApi)) !== true) {
    return { kind: 'other_host', apiUrl: files.apiUrl };
  }
  if (files.state === 'rejected') return { kind: 'needs_reconnect', apiUrl: files.apiUrl };
  return {
    kind: 'connected',
    apiUrl: files.apiUrl,
    tunnelId: files.tunnelId,
    state: files.state,
    access: files.access?.mode ?? null,
    grantedUntil: files.access?.grantedUntil ?? null,
    keepAwake: files.keepAwake,
    capabilities: files.capabilities,
  };
}

/** A machine's name for people: its friendly name, never a `.local` suffix. */
export function computerName(row: Pick<TunnelRow, 'name' | 'machineInfo'>): string {
  const own = row.name?.trim() ?? '';
  const host = typeof row.machineInfo?.hostname === 'string' ? row.machineInfo.hostname : '';
  const friendly = typeof row.machineInfo?.displayName === 'string' ? row.machineInfo.displayName.trim() : '';
  const chosen = friendly && (!own || own === host) ? friendly : own;
  return chosen.replace(/\.local$/i, '') || own;
}

const OS_NAMES: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

export async function computerStatus(deps: ComputerDeps): Promise<ComputerStatus> {
  const auth = deps.auth();
  const hostApi = auth?.api_base ? sdkBackendUrl(auth.api_base) : null;
  const computer = await readLocalComputer(deps, hostApi);
  if (!auth?.token) return { computer, host: null, computers: null, computersError: 'Not logged in.' };
  try {
    const rows = await deps.listComputers(auth);
    const mine = rows.filter((row) => !row.ownerUserId || !auth.user_id || row.ownerUserId === auth.user_id);
    return {
      computer,
      host: { apiUrl: hostApi! },
      computers: mine
        .sort((a, b) => Number(b.isLive) - Number(a.isLive))
        .map((row) => ({
          tunnelId: row.tunnelId,
          name: computerName(row),
          isLive: row.isLive,
          capabilities: row.capabilities ?? [],
          lastHeartbeatAt: row.lastHeartbeatAt ?? null,
          os: typeof row.machineInfo?.platform === 'string' ? (OS_NAMES[row.machineInfo.platform] ?? null) : null,
          accessMode: row.access?.mode ?? null,
          thisComputer: Boolean(computer.tunnelId && row.tunnelId === computer.tunnelId),
        })),
    };
  } catch (err) {
    return { computer, host: { apiUrl: hostApi! }, computers: null, computersError: (err as Error).message };
  }
}

export const CAPABILITY_NAMES: Record<string, string> = {
  filesystem: 'Files',
  shell: 'Terminal',
  desktop: 'Screen & keyboard',
};
export const ACCESS_NAMES: Record<string, string> = { ask: 'Ask each time', always: 'Always', off: 'Off' };
const STATE_NAMES: Record<AgentState, string> = {
  online: 'Online',
  connecting: 'Connecting',
  standby: 'Connecting',
  offline: 'Offline',
  rejected: 'Needs reconnect',
};

export function formatStatus(s: ComputerStatus): string {
  const lines: string[] = [];
  const c = s.computer;
  lines.push(`  ${C.bold}This computer${C.reset}`);
  if (!c.paired) {
    lines.push(status.info('Not connected. Run: kortix computer connect'));
  } else {
    const live = c.state === 'online';
    lines.push(
      `  ${live ? C.green + '●' : C.dim + '○'}${C.reset}  ${STATE_NAMES[c.state ?? 'offline']}  ${C.dim}${c.apiUrl ?? ''}${C.reset}`,
    );
    const what = c.capabilities.map((key) => CAPABILITY_NAMES[key] ?? key).join(', ') || 'nothing';
    lines.push(`     ${C.dim}Access:${C.reset} ${c.access ? (ACCESS_NAMES[c.access.mode] ?? c.access.mode) : 'Always'} · ${what}`);
    if (c.matchesHost === false && s.host) {
      lines.push(
        status.warn(`Connected to ${c.apiUrl}, not to the active host ${s.host.apiUrl}.`),
        `     Run kortix computer connect to connect it to the active host.`,
      );
    }
    if (c.state === 'rejected') lines.push(status.warn('Kortix no longer accepts this computer. Run: kortix computer connect'));
  }

  if (s.host) {
    lines.push('', `  ${C.bold}Your computers${C.reset}  ${C.dim}${s.host.apiUrl}${C.reset}`);
    if (s.computers === null) {
      lines.push(status.warn(`Could not list your computers. ${s.computersError ?? ''}`.trim()));
    } else if (s.computers.length === 0) {
      lines.push(`  ${C.dim}None yet.${C.reset}`);
    } else {
      for (const row of s.computers) {
        const facts = [row.isLive ? 'online' : 'offline', row.os, row.thisComputer ? 'this computer' : null]
          .filter(Boolean)
          .join(' · ');
        lines.push(`  ${row.isLive ? C.green + '●' : C.dim + '○'}${C.reset}  ${row.name}  ${C.dim}${facts}${C.reset}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

// ── Command ─────────────────────────────────────────────────────────────────

const IN_SESSION =
  'This runs in a Kortix session. Run kortix computer on your own computer; in a session, kortixd local status shows the link.';

const CONNECT_INTRO =
  `${status.info('A code shows here and a page opens in your browser. Approve this computer there.')}\n` +
  `     ${C.dim}Then it runs in the background, and your private sessions open its files at their own paths.${C.reset}\n\n`;

function agentFailure(runner: AgentRunner): string {
  return runner.kind === 'npx'
    ? 'Could not run npx. Install Node.js, or the Kortix desktop app, and try again.'
    : `Could not run the computer agent at ${runner.prefix[0]}.`;
}

// ── Control ─────────────────────────────────────────────────────────────────
// The same agent commands the desktop app's tray runs, so the TUI, this CLI
// and the app change one agent and one set of files (`agentHome`).

export type ComputerAction =
  | { kind: 'access'; mode: AccessMode }
  /** Allow this computer for `minutes` (at most 1440): answers a waiting request. */
  | { kind: 'allow'; minutes: number }
  /** Refuse calls for 10 minutes: answers a waiting request. */
  | { kind: 'deny' }
  /** End a grant before its time. */
  | { kind: 'revoke' }
  | { kind: 'keep-awake'; on: boolean }
  /** Stop the background service, and keep it stopped after login. */
  | { kind: 'pause' }
  | { kind: 'resume' }
  /** Unpair: the credential, the access file and the service go. */
  | { kind: 'disconnect' };

export function computerActionArgv(action: ComputerAction): string[] {
  switch (action.kind) {
    case 'access':
      return ['access', action.mode, '--json'];
    case 'allow':
      return ['access', '--allow-for', String(action.minutes), '--json'];
    case 'deny':
      return ['access', '--deny', '--json'];
    case 'revoke':
      return ['access', '--revoke', '--json'];
    case 'keep-awake':
      return ['keep-awake', action.on ? 'on' : 'off', '--json'];
    case 'pause':
      return ['stop'];
    case 'resume':
      return ['start'];
    case 'disconnect':
      return ['logout', '--json'];
  }
}

/** The agent's own reason: a JSON `error` or `message`, else its last line. */
function agentReason(stdout: string, code: number): string {
  const lines = stdout.trim().split('\n').filter(Boolean);
  for (const line of lines.reverse()) {
    const parsed = parseJson(line);
    const reason = str(parsed?.error) ?? str(parsed?.message);
    if (reason) return reason;
  }
  return lines[0]?.trim() || `The computer agent exited with code ${code}.`;
}

/** Run one action. Never throws. */
export async function runComputerAction(
  deps: ComputerDeps,
  action: ComputerAction,
): Promise<{ ok: boolean; error: string | null }> {
  if (deps.inSession) {
    return { ok: false, error: 'This runs inside a Kortix session: change your computer from your own terminal.' };
  }
  const runner = agentRunner(deps);
  const result = await deps.run([...runner.prefix, ...computerActionArgv(action)], {
    env: runner.env,
    inherit: false,
    timeoutMs: runner.kind === 'npx' ? 120_000 : 30_000,
  });
  if (result.code === 0) return { ok: true, error: null };
  return { ok: false, error: result.code === 127 ? agentFailure(runner) : agentReason(result.stdout, result.code) };
}

/** A session waiting for "Ask each time" to be answered (`access-request.json`). */
export interface ComputerAccessRequest {
  id: string;
  requestedAt: string;
  /** `filesystem`, `shell` or `desktop`. */
  capability: string | null;
  method: string | null;
  /** Kortix asks to widen access, not a call to use it. */
  change: boolean;
}

/** The agent shows a request this long (`REQUEST_FRESH_MS` in the agent). */
const REQUEST_FRESH_MS = 60_000;

export function readAccessRequest(
  deps: Pick<ComputerDeps, 'env' | 'home' | 'readFile'>,
  nowMs: number = Date.now(),
): ComputerAccessRequest | null {
  const raw = parseJson(deps.readFile(join(agentHome(deps), 'access-request.json')));
  const id = str(raw?.id);
  const requestedAt = str(raw?.requestedAt);
  if (!id || !requestedAt) return null;
  const at = Date.parse(requestedAt);
  if (Number.isNaN(at) || nowMs - at > REQUEST_FRESH_MS) return null;
  return { id, requestedAt, capability: str(raw?.capability), method: str(raw?.method), change: Boolean(raw?.change) };
}

/**
 * Pairs this computer with the host at `apiBase`: the desktop app's agent,
 * else `agent-tunnel` on PATH, else npm. The agent talks to the person's
 * terminal (device code, browser approval), so the caller hands it the tty.
 * `say` prints the one intro line first; `--json` callers pass none.
 */
export async function connectThisComputer(
  deps: ComputerDeps,
  apiBase: string,
  /** `reauth`: pair again although a credential is saved (Kortix stopped accepting it). */
  opts: { json?: boolean; reauth?: boolean; say?: (text: string) => void } = {},
): Promise<{ code: number; error: string | null }> {
  if (deps.inSession) return { code: 2, error: IN_SESSION };
  const runner = agentRunner(deps);
  opts.say?.(CONNECT_INTRO);
  const argv = [...connectArgv(runner, apiBase, opts.json === true), ...(opts.reauth ? ['--reauth'] : [])];
  const result = await deps.run(argv, {
    env: runner.env,
    inherit: true,
  });
  return { code: result.code, error: result.code === 127 ? agentFailure(runner) : null };
}

export async function runComputer(argv: string[], deps: ComputerDeps = defaultDeps()): Promise<number> {
  const h = splitHelp(argv, HELP);
  if (h !== null) return h;
  const rest = [...argv];
  let json: boolean;
  try {
    json = takeFlagBool(rest, ['--json']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const sub = rest.shift();

  if (sub === 'status') {
    if (rest.length > 0) return fail(`Unexpected argument "${rest[0]}". Run \`kortix computer --help\`.`);
    const result = await computerStatus(deps);
    if (json) emitJson({ ...result, inSession: deps.inSession });
    else {
      if (deps.inSession) process.stdout.write(`${status.info(IN_SESSION)}\n`);
      process.stdout.write(formatStatus(result));
    }
    return 0;
  }

  const simple: Record<string, ComputerAction> = {
    deny: { kind: 'deny' },
    revoke: { kind: 'revoke' },
    pause: { kind: 'pause' },
    resume: { kind: 'resume' },
  };
  if (sub && (sub in simple || sub === 'allow' || sub === 'keep-awake')) {
    let action: ComputerAction;
    if (sub === 'allow') {
      const minutes = rest.length > 0 ? Number(rest.shift()) : 1440;
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
        return fail('Pass minutes from 1 to 1440. Example: kortix computer allow 60');
      }
      action = { kind: 'allow', minutes };
    } else if (sub === 'keep-awake') {
      const value = rest.shift();
      if (value !== 'on' && value !== 'off') return fail('Pass on or off. Example: kortix computer keep-awake on');
      action = { kind: 'keep-awake', on: value === 'on' };
    } else {
      action = simple[sub]!;
    }
    if (rest.length > 0) return fail(`Unexpected argument "${rest[0]}". Run \`kortix computer --help\`.`);
    const result = await runComputerAction(deps, action);
    if (json) emitJson(result);
    else if (result.ok) process.stdout.write(`${status.ok(ACTION_DONE[action.kind])}\n`);
    return result.ok ? 0 : fail(result.error ?? 'The computer agent refused the change.');
  }

  if (sub !== 'connect' && sub !== 'access' && sub !== 'disconnect') {
    return fail(sub ? `Unknown subcommand "${sub}". Run \`kortix computer --help\`.` : 'Pass a subcommand. Run `kortix computer --help`.');
  }

  // `access` takes the agent's own words, so every hint the agent prints runs
  // as printed: a mode, `--allow-for <minutes>`, `--revoke`, `--deny`.
  let accessArgs: string[] = [];
  if (sub === 'access') {
    accessArgs = rest.splice(0);
    const valid = accessArgs.every((arg, index) =>
      (ACCESS_MODES as readonly string[]).includes(arg) && index === 0
        ? true
        : arg === '--revoke' || arg === '--deny' || arg === '--allow-for'
          ? true
          : accessArgs[index - 1] === '--allow-for' && /^\d+$/.test(arg),
    );
    if (accessArgs.length === 0 || !valid) {
      return fail('Pass ask, always or off. Or pass --allow-for <minutes>, --revoke or --deny. Example: kortix computer access ask');
    }
  }
  let reauth = false;
  if (sub === 'connect') reauth = takeFlagBool(rest, ['--reauth']);
  if (rest.length > 0) return fail(`Unexpected argument "${rest[0]}". Run \`kortix computer --help\`.`);
  if (deps.inSession) return fail(IN_SESSION);

  if (sub === 'connect') {
    const auth = deps.auth();
    if (!auth?.api_base) return fail('Not logged in. Run `kortix login`, then `kortix computer connect`.');
    const result = await connectThisComputer(deps, auth.api_base, {
      json,
      reauth,
      ...(json ? {} : { say: (text: string) => void process.stdout.write(text) }),
    });
    return result.error ? fail(result.error) : result.code;
  }

  const runner = agentRunner(deps);
  let cmd: string[];
  if (sub === 'access') {
    cmd = [...runner.prefix, 'access', ...accessArgs, ...(json ? ['--json'] : [])];
  } else {
    cmd = [...runner.prefix, 'logout', ...(json ? ['--json'] : [])];
  }
  const result = await deps.run(cmd, { env: runner.env, inherit: true });
  if (result.code === 127) return fail(agentFailure(runner));
  return result.code;
}
