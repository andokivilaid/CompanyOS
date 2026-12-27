/**
 * The session browser: `kortix` as an agent-browser browser provider
 * (`browser.provider`), and `kortix browser status`.
 *
 * With the workspace flag `platinum_browser` on, the API boots the box with
 * `AGENT_BROWSER_PROVIDER=kortix` (apps/api/src/projects/lib/feature-flag-env.ts).
 * Every agent-browser command then launches through this plugin instead of
 * starting the Chromium baked into the image:
 *
 *   browser.launch  asks the API for this session's cloud browser
 *                   (`POST /workspaces/:id/session-browser/launch`): the one the
 *                   Browser connector opened (a Browser account this session
 *                   holds, or the session's own fresh browser), else a new own
 *                   browser, with a fresh CDP URL. agent-browser connects to it.
 *   browser.close   `agent-browser close`: the API deletes the session's cloud
 *                   browser (an account's browser is saved and closed).
 *
 * When the API says the cloud browser cannot be used (the flag went off,
 * Platinum is not configured, out of capacity, a failed create), or the API
 * does not answer, the plugin launches the in-sandbox Chromium instead, through
 * agent-browser itself in a private namespace, so it starts with the image's
 * executable, args and display exactly as without the flag, and hands its CDP
 * URL back. A browser that is still starting is not a failure: the plugin
 * answers `success: false` and the next command picks the same browser up.
 *
 * agent-browser hides a provider's error text, so every refusal and every
 * fallback is kept in a file that `kortix browser status` shows.
 *
 * The cloud browser's URL carries its access token, so it never reaches
 * agent-browser either: each launch starts `kortix browser cdp-relay`, a
 * detached process that relays one loopback URL to it, and agent-browser gets
 * that loopback URL. `agent-browser get cdp-url` and agent-browser's session
 * files show a URL that reaches nothing from outside this sandbox.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configFilePath } from '../api/config.ts';
import { ApiError, createApiClient } from '../api/client.ts';
import { startCdpRelay } from '../api/sdk.ts';
import { selfCommand } from '../onboarding/self-cli.ts';
import { emitJson, fail, resolveProjectContext, surfaceApiError, takeFlagBool, type CtxOpts } from '../command-helpers.ts';
import { splitHelp } from '../command-argv.ts';
import { C, help, status } from '../style.ts';

/** agent-browser stops waiting for a launch after ~30 s; the API answers `starting` before that. */
const LAUNCH_DEADLINE_MS = 27_000;
/** A note older than this is about another attempt. */
const NOTE_FRESH_MS = 15 * 60_000;
/** The private agent-browser namespace of the in-sandbox fallback browser. */
export const LOCAL_NAMESPACE = 'kortix-local-browser';

export interface PluginReply {
  success: boolean;
  browser?: { cdpUrl: string; directPage: boolean; metadata: Record<string, string>; cleanup: Record<string, string> };
  error?: string;
}

/** What the API answers a launch. `cdp_url` is a credential: it goes only into the plugin reply. */
export type LaunchAnswer =
  | { kind: 'cloud'; cdp_url: string; run_id: string; browser: 'session' | 'account'; account?: string | null; headful: boolean }
  | { kind: 'local'; reason: string; message: string };

interface LaunchNote {
  at: string;
  outcome: 'cloud' | 'local' | 'starting' | 'refused';
  reason: string | null;
  message: string;
}

function notePath(): string {
  return join(dirname(configFilePath()), 'session-browser-last-launch.json');
}

/** Why the last launch went where it went. No URL, no token. */
function recordNote(note: Omit<LaunchNote, 'at'>): void {
  try {
    const path = notePath();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ ...note, at: new Date().toISOString() }), { mode: 0o600 });
    chmodSync(path, 0o600);
  } catch {
    // Diagnostics only: a read-only home must not change the plugin's answer.
  }
}

function readNote(now: number): LaunchNote | null {
  try {
    const note = JSON.parse(readFileSync(notePath(), 'utf8')) as LaunchNote;
    const at = Date.parse(note.at);
    return Number.isFinite(at) && now - at < NOTE_FRESH_MS ? note : null;
  } catch {
    return null;
  }
}

type Runner = (args: string[], env: NodeJS.ProcessEnv) => { code: number; stdout: string };

const runAgentBrowser: Runner = (args, env) => {
  const r = spawnSync('agent-browser', args, { env, encoding: 'utf8', timeout: 25_000 });
  return { code: r.status ?? 1, stdout: r.stdout ?? '' };
};

/** A relay's loopback URL: the only browser URL agent-browser is given. */
const RELAY_URL = /^ws:\/\/127\.0\.0\.1:\d{1,5}\/devtools\/browser\/[0-9a-f-]{36}$/;
/** How long the plugin waits for a relay to answer its URL. */
const RELAY_START_MS = 5_000;

/**
 * Start `kortix browser cdp-relay` for the browser's URL: detached, so it outlives this plugin
 * call; the URL goes on its stdin, never in an argument. Answers the relay's loopback URL.
 */
async function spawnRelay(upstream: string): Promise<string> {
  const [command, ...prefix] = selfCommand();
  const child = spawn(command!, [...prefix, 'browser', 'cdp-relay'], { detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.end(`${upstream}\n`);
  try {
    const line = await new Promise<string>((resolve, reject) => {
      let text = '';
      const timer = setTimeout(() => reject(new Error('the browser relay did not start')), RELAY_START_MS);
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('the browser relay exited'));
      });
      child.stdout.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
        const end = text.indexOf('\n');
        if (end >= 0) {
          clearTimeout(timer);
          resolve(text.slice(0, end));
        }
      });
    });
    const url = String((JSON.parse(line) as { url?: unknown }).url ?? '');
    if (!RELAY_URL.test(url)) throw new Error('the browser relay answered no loopback URL');
    return url;
  } catch (err) {
    child.kill();
    throw err;
  } finally {
    child.stdout.destroy();
    child.unref();
  }
}

/** Tests replace the agent-browser runner, the clock-free API call and the relay. */
export const deps: {
  runAgentBrowser: Runner;
  launch: (opts: CtxOpts, body: Record<string, unknown>) => Promise<LaunchAnswer>;
  close: (opts: CtxOpts, body: Record<string, unknown>) => Promise<void>;
  relay: (upstream: string) => Promise<string>;
} = {
  runAgentBrowser,
  launch: apiLaunch,
  close: apiClose,
  relay: spawnRelay,
};

/** The fallback's agent-browser: no provider, its own namespace, the image's own launch settings. */
function localEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.AGENT_BROWSER_PROVIDER;
  delete env.AGENT_BROWSER_CDP;
  delete env.AGENT_BROWSER_AUTO_CONNECT;
  // The daemon that runs this plugin sets these for itself: a nested CLI that inherits
  // AGENT_BROWSER_DAEMON starts as a second daemon instead of a client and never answers
  // (the fallback hung 30 s on every command, found in the live E2E).
  delete env.AGENT_BROWSER_DAEMON;
  delete env.AGENT_BROWSER_SESSION;
  env.AGENT_BROWSER_NAMESPACE = LOCAL_NAMESPACE;
  return env;
}

function agentBrowserSession(request: Record<string, unknown>): string {
  const name = typeof request.session === 'string' ? request.session : '';
  return /^[\p{L}\p{N}_-]{1,64}$/u.test(name) ? name : 'default';
}

/**
 * The fallback's own agent-browser session. It must differ from the session this
 * plugin runs for: agent-browser names a session's socket and daemon by session name
 * alone, so a nested `--session work` finds the outer daemon of `work` (the one
 * running this plugin), asks it to restart with other settings and kills it
 * (live E2E: the outer command died with "Invalid response: EOF").
 */
export function localSession(session: string): string {
  return `kb-${session}`.slice(0, 40);
}

/** Start (or reuse) the in-sandbox Chromium and answer its CDP URL. */
export function launchLocal(session: string): PluginReply {
  const env = localEnv();
  const nested = localSession(session);
  const opened = deps.runAgentBrowser(['--session', nested, 'open', 'about:blank'], env);
  if (opened.code !== 0) return { success: false, error: 'the in-sandbox browser did not start' };
  const got = deps.runAgentBrowser(['--session', nested, '--json', 'get', 'cdp-url'], env);
  let cdpUrl = '';
  try {
    cdpUrl = String((JSON.parse(got.stdout) as { data?: { cdpUrl?: unknown } }).data?.cdpUrl ?? '');
  } catch {
    cdpUrl = '';
  }
  if (!cdpUrl.startsWith('ws://127.0.0.1:') && !cdpUrl.startsWith('ws://localhost:')) {
    return { success: false, error: 'the in-sandbox browser has no CDP URL' };
  }
  return {
    success: true,
    browser: { cdpUrl, directPage: false, metadata: { kortix_browser: 'local' }, cleanup: { kind: 'local', session } },
  };
}

async function apiLaunch(opts: CtxOpts, body: Record<string, unknown>): Promise<LaunchAnswer> {
  const ctx = await resolveProjectContext(opts);
  if (!ctx) throw new Error('The kortix CLI has no session credential in this sandbox.');
  const client = createApiClient({ apiBase: ctx.client.apiBase, token: ctx.auth.token, signal: AbortSignal.timeout(LAUNCH_DEADLINE_MS) });
  return client.post<LaunchAnswer>(`/workspaces/${ctx.projectId}/session-browser/launch`, body);
}

async function apiClose(opts: CtxOpts, body: Record<string, unknown>): Promise<void> {
  const ctx = await resolveProjectContext(opts);
  if (!ctx) throw new Error('The kortix CLI has no session credential in this sandbox.');
  await ctx.client.post(`/workspaces/${ctx.projectId}/session-browser/close`, body);
}

/** `browser.launch`: this session's cloud browser, or the in-sandbox one when the cloud browser cannot be used. */
export async function browserProviderLaunch(request: Record<string, unknown>, opts: CtxOpts): Promise<PluginReply> {
  const session = agentBrowserSession(request);
  const launchOptions = (request.launchOptions ?? {}) as { headed?: unknown };
  let answer: LaunchAnswer;
  try {
    answer = await deps.launch(opts, { agent_browser_session: session, headed: launchOptions.headed === true });
  } catch (err) {
    const body = (err instanceof ApiError ? err.body : null) as { code?: unknown; error?: unknown; retry_after_seconds?: unknown } | null;
    const code = typeof body?.code === 'string' ? body.code : null;
    const message = typeof body?.error === 'string' ? body.error : err instanceof Error ? err.message : String(err);
    if (code === 'session_browser_starting') {
      recordNote({ outcome: 'starting', reason: code, message });
      process.stderr.write(`kortix: ${message}\n`);
      return { success: false, error: message };
    }
    if (err instanceof ApiError && err.status < 500 && err.status !== 429 && err.status !== 408) {
      // A refusal (a person holds the account, the session is gone): no silent switch to another browser.
      recordNote({ outcome: 'refused', reason: code ?? `http_${err.status}`, message });
      process.stderr.write(`kortix: ${message}\n`);
      return { success: false, error: message };
    }
    // The API did not answer: the agent keeps a browser, the one in the sandbox.
    recordNote({ outcome: 'local', reason: code ?? 'api_unreachable', message: `The Agent browser could not be reached (${message}). Using the browser inside the sandbox.` });
    return launchLocal(session);
  }
  if (answer.kind === 'local') {
    recordNote({ outcome: 'local', reason: answer.reason, message: answer.message });
    return launchLocal(session);
  }
  let cdpUrl: string;
  try {
    cdpUrl = await deps.relay(answer.cdp_url);
  } catch (err) {
    // Never the browser's own URL instead: it would reach agent-browser's output and files.
    const message = `The Agent browser connection could not be set up in this sandbox (${err instanceof Error ? err.message : String(err)}). The next command tries again.`;
    recordNote({ outcome: 'refused', reason: 'relay_failed', message });
    process.stderr.write(`kortix: ${message}\n`);
    return { success: false, error: message };
  }
  recordNote({
    outcome: 'cloud',
    reason: null,
    message: answer.browser === 'account' ? `The Agent browser of the Browser account ${answer.account ?? ''}`.trim() : 'This session’s Agent browser',
  });
  return {
    success: true,
    browser: {
      cdpUrl,
      directPage: false,
      metadata: { kortix_browser: answer.browser },
      cleanup: { kind: 'cloud', run_id: answer.run_id },
    },
  };
}

/** `browser.close`: `agent-browser close` ends the browser it launched. */
export async function browserProviderClose(request: Record<string, unknown>, opts: CtxOpts): Promise<PluginReply> {
  if (request.kind === 'local') {
    const session = typeof request.session === 'string' ? request.session : 'default';
    deps.runAgentBrowser(['--session', localSession(session), 'close'], localEnv());
    return { success: true };
  }
  if (request.kind === 'cloud' && typeof request.run_id === 'string') {
    try {
      await deps.close(opts, { run_id: request.run_id });
    } catch (err) {
      // The API's sweep deletes the browser when the session idles; a failed close costs minutes, not the browser.
      process.stderr.write(`kortix: the Agent browser was not closed now: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  return { success: true };
}

const HELP = help`Usage: kortix browser status [--json]

This session's browser. With the workspace's Agent browser on, every
agent-browser command drives an Agent browser that the person can watch and
take over in the session's Agent browser panel.

Subcommands:
  status    Where the browser runs (cloud or in this sandbox), and why the
            last launch went there.

Options:
  --json    Machine-readable output.
  -h, --help
`;

interface StatusAnswer {
  enabled: boolean;
  browser: null | {
    kind: 'session' | 'account';
    state: string;
    account?: string | null;
    headful: boolean;
    country: string | null;
    proxy: string;
    takeover: null | { active: boolean; instructions?: string | null };
    /** While starting: when the start began and how long one typically takes (an older API omits it). */
    starting?: null | { since: string; typical_seconds: number };
    /** The agent asked for the person and waits (an older API omits it). */
    request?: null | { reason: string; expires_at: string };
    /** CAPTCHA solving in the browser, and Platinum's latest challenge (an older API omits it). */
    captcha?: null | { mode: string; solved: number; last: { type: string; status: string; code: string | null } | null };
  };
}

/** "starting (~N s)" while a start is younger than a typical one; the state as it is otherwise. */
export function browserStateLine(state: string, starting: { since: string; typical_seconds: number } | null | undefined, now: number): string {
  if (state !== 'starting' || !starting) return state;
  const left = Math.ceil((Date.parse(starting.since) + starting.typical_seconds * 1_000 - now) / 1_000);
  return Number.isFinite(left) && left > 0 ? `starting (~${left} s)` : state;
}

/** A relay with no connection for this long ends; a new launch starts another. */
const RELAY_IDLE_MS = 5 * 60_000;
/** A relay that agent-browser never connects to ends sooner. */
const RELAY_FIRST_MS = 60_000;

/**
 * `kortix browser cdp-relay` (hidden, started by the provider plugin): read the browser's URL from
 * stdin, answer `{"url": "ws://127.0.0.1:…"}` on stdout, relay until idle.
 */
async function runCdpRelay(): Promise<number> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const upstream = Buffer.concat(chunks).toString('utf8').trim();
  if (!/^wss?:\/\/\S+$/.test(upstream)) return fail('cdp-relay reads one ws:// or wss:// URL on stdin.');
  const relay = startCdpRelay(upstream);
  process.stdout.write(`${JSON.stringify({ url: relay.url })}\n`);
  const started = Date.now();
  let lastBusy = 0;
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      const now = Date.now();
      if (relay.connections() > 0) lastBusy = now;
      const idle = lastBusy ? now - lastBusy > RELAY_IDLE_MS : now - started > RELAY_FIRST_MS;
      if (idle) {
        clearInterval(timer);
        resolve();
      }
    }, 5_000);
  });
  relay.close();
  return 0;
}

export async function runBrowser(argv: string[]): Promise<number> {
  const h = splitHelp(argv, HELP);
  if (h !== null) return h;
  const rest = [...argv];
  let json: boolean;
  try {
    json = takeFlagBool(rest, ['--json']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const sub = rest.shift() ?? 'status';
  if (sub === 'cdp-relay') return runCdpRelay();
  if (sub !== 'status') return fail(`Unknown subcommand "${sub}". Run \`kortix browser --help\`.`);
  const ctx = await resolveProjectContext({});
  if (!ctx) return 1;
  let answer: StatusAnswer;
  try {
    answer = await ctx.client.get<StatusAnswer>(`/workspaces/${ctx.projectId}/session-browser`);
  } catch (err) {
    return surfaceApiError(err);
  }
  const note = readNote(Date.now());
  if (json) {
    emitJson({ ...answer, ...(note ? { last_launch: note } : {}) });
    return 0;
  }
  if (!answer.enabled) {
    process.stdout.write(`${status.info('The Agent browser is off for this workspace: agent-browser uses the browser inside this sandbox.')}\n`);
  } else if (!answer.browser) {
    process.stdout.write(`${status.info('No Agent browser yet. The first agent-browser command starts one.')}\n`);
  } else {
    const b = answer.browser;
    const what = b.kind === 'account' ? `Browser account ${b.account ?? ''}`.trim() : 'Session Agent browser';
    process.stdout.write(`${status.ok(`${what}: ${browserStateLine(b.state, b.starting, Date.now())}`)}\n`);
    process.stdout.write(`     ${C.dim}Network:${C.reset} ${b.proxy}${b.country ? ` (${b.country})` : ''} · ${b.headful ? 'headful' : 'headless'}\n`);
    if (b.captcha) {
      const last = b.captcha.last ? ` · last: ${b.captcha.last.type} ${b.captcha.last.status}${b.captcha.last.code ? ` (${b.captcha.last.code})` : ''}` : '';
      process.stdout.write(`     ${C.dim}Captcha:${C.reset} ${b.captcha.mode} · ${b.captcha.solved} solved${last}\n`);
    }
    if (b.request) {
      process.stdout.write(`     ${C.yellow}Waiting for the person: ${b.request.reason}. Your input is held until they press Done.${C.reset}\n`);
    } else if (b.takeover?.active) {
      process.stdout.write(`     ${C.yellow}A person has control. Your input is held until they release it.${C.reset}\n`);
    }
  }
  if (note) {
    const line = `Last launch (${note.at}): ${note.outcome}${note.reason ? ` · ${note.reason}` : ''}`;
    process.stdout.write(`\n${note.outcome === 'cloud' ? status.info(line) : status.warn(line)}\n  ${C.dim}${note.message}${C.reset}\n`);
  }
  return 0;
}
