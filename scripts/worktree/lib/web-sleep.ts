/**
 * The web port of a worktree stack without a `next dev` behind it most of the time.
 *
 * `next dev` on apps/web peaks at ~6 GB and keeps 2-5 GB, and most of its uptime nobody loads a page, so two idle
 * stacks were enough to push a 24 GB Mac into swap. The `worktree start` process therefore answers the web port
 * itself. The first page request frees the port, boots `next dev` on it and answers with a redirect to the same
 * URL; after `idleMs` without CPU use the server is stopped and the port held again. Nothing is proxied: an awake
 * server owns its port, so streaming, HMR and cookies behave exactly as before. The price: the port refuses NEW
 * connections for the 2-3 s in which `next dev` binds it, as it always did after `worktree start`. The request that
 * woke it is already accepted and waits.
 */
import { readFileSync, watch, type FSWatcher } from 'node:fs';
import http from 'node:http';
import { sh } from './exec';
import { expandTree, killTree, psTable, type KillResult } from './procs';
import type { WebTurns } from './web-turns';

export type WebState = 'asleep' | 'waking' | 'awake';

export interface SleepyWeb {
  state(): WebState;
  /** pid of the running `next dev` launcher, or null while asleep. */
  pid(): number | null;
  wake(reason?: string): Promise<void>;
  sleep(): Promise<void>;
  /** Stops the server and releases the port for good. */
  stop(): Promise<KillResult>;
}

type Child = ReturnType<typeof Bun.spawn>;

export const DEFAULT_WEB_IDLE_MS = 10 * 60_000;
const PRESSURE_IDLE_MS = 2 * 60_000;
const SAMPLE_MS = 30_000;
const TICK_MS = 5_000;
/** Quiet for this long is enough to hand the turn to a page that waits in another worktree. */
const YIELD_IDLE_MS = 15_000;
/** A page compile uses tens of CPU seconds; a server that answered no page uses almost none after it is ready. */
const COMPILED_CPU_SECONDS = 5;
/** A server that never gets quiet (a page that polls hard) must not block every page in line. */
const TURN_MAX_MS = 180_000;
/** A browser tab in line for longer than this gets a page that says so. */
const TAB_WAIT_MS = 20_000;
const BOOT_TIMEOUT_MS = 180_000;
/** Below this share of one core the server is idle. An open tab's 60 s maintenance poll stays under it. */
const IDLE_CPU_SHARE = 0.03;

/** Not the files `next dev` or its scripts write into a source folder. */
const SOURCE_FILE = /^(?!.*(?:content-timestamps\.json|\.test\.)).*\.(?:tsx?|jsx?|mjs|css|mdx?|json)$/;

/** What an open page calls on this server by itself: the 60 s maintenance poll (hooks/edge-flags) and the telemetry proxies. */
const BACKGROUND_PATHS = /^\/(api\/maintenance$|monitoring|_betterstack|ingest\/)/;

/**
 * Whether a request on the port of a sleeping server is worth a `next dev`. A tab somebody forgot keeps polling,
 * prefetching and reconnecting its HMR socket; only that stays unanswered. Everything else is a person or an agent.
 */
export function shouldWake(req: Request): boolean {
  const { pathname } = new URL(req.url);
  if (pathname.startsWith('/_next/')) return /^\/_next\/(static|image)\b/.test(pathname);
  if (req.headers.has('next-router-prefetch') || req.headers.get('sec-purpose')?.startsWith('prefetch')) return false;
  // `sec-fetch-mode`: only a browser sends it, so a person's curl of these still wakes.
  return !(BACKGROUND_PATHS.test(pathname) && req.headers.has('sec-fetch-mode'));
}

/** `KORTIX_WORKTREE_WEB_IDLE`: `<n>s|m|h`, or `off` for a web server that boots with the stack and never sleeps. */
export function parseIdleMs(raw: string | undefined): number | null {
  if (!raw) return DEFAULT_WEB_IDLE_MS;
  if (raw === 'off') return null;
  const m = raw.match(/^(\d+)(s|m|h)$/);
  if (!m || Number(m[1]) === 0) throw new Error(`KORTIX_WORKTREE_WEB_IDLE=${raw}: expected <n>s, <n>m, <n>h or off`);
  return Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[m[2] as 's' | 'm' | 'h'];
}

export function idleWindowMs(idleMs: number, pressure: boolean, wanted = false): number {
  if (wanted) return Math.min(idleMs, YIELD_IDLE_MS);
  return pressure ? Math.min(idleMs, PRESSURE_IDLE_MS) : idleMs;
}

/** macOS: the kernel's own pressure level (2 = warning). Linux: under 15% of memory available. */
function underMemoryPressure(): boolean {
  if (process.platform === 'darwin') return Number(sh(['sysctl', '-n', 'kern.memorystatus_vm_pressure_level']).stdout) >= 2;
  const info = readFileSync('/proc/meminfo', 'utf8');
  const kb = (key: string) => Number(info.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'))?.[1] ?? 0);
  return kb('MemTotal') > 0 && kb('MemAvailable') / kb('MemTotal') < 0.15;
}

/** `ps` CPU time in seconds: `M:SS.cc` on macOS, `[D-]HH:MM:SS` on Linux. */
export function parsePsTime(text: string): number {
  const [days, clock] = text.includes('-') ? text.split('-') : ['0', text];
  return Number(days) * 86_400 + clock!.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
}

export function cpuSecondsByPid(stdout: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const line of stdout.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\S+)$/);
    if (m) out.set(Number(m[1]), parsePsTime(m[2]!));
  }
  return out;
}

export function treeCpuDelta(pids: number[], before: Map<number, number>, after: Map<number, number>): number {
  return pids.reduce((sum, pid) => sum + (after.has(pid) ? Math.max(0, after.get(pid)! - (before.get(pid) ?? 0)) : 0), 0);
}

const sampleCpu = () => cpuSecondsByPid(sh(['ps', '-Ao', 'pid=,time=']).stdout);

/** Shown in a tab while other worktrees compile. Its request is held until the server is up; then the tab opens the real page. */
function waitingPage(ahead: number): Response {
  const line = ahead > 0 ? `${ahead} ${ahead === 1 ? 'page' : 'pages'} of other worktrees ${ahead === 1 ? 'compiles' : 'compile'} first.` : 'Its web server is starting.';
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Waiting to start</title>
<body style="font:16px/1.5 system-ui;margin:20vh auto;max-width:32rem;padding:0 1rem"><p><strong>This worktree is waiting its turn.</strong><br>${line} This tab opens your page by itself.</p>
<script>(async()=>{for(;;){try{const r=await fetch(location.href,{cache:'no-store'});if(r.status!==502&&r.status!==503)return location.reload()}catch{}await new Promise(d=>setTimeout(d,1000))}})()</script>`,
  { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' } });
}

async function portAnswers(port: number): Promise<boolean> {
  try {
    const socket = await Bun.connect({ hostname: 'localhost', port, socket: { data() {}, open(s) { s.end(); } } });
    socket.end();
    return true;
  } catch { return false; }
}

export async function startSleepyWeb(opts: { port: number; spawn: () => Child; idleMs: number; log: (line: string) => void; turns?: WebTurns; sources?: string[]; tabWaitMs?: number }): Promise<SleepyWeb> {
  const { port, spawn, idleMs, log, turns, sources = [], tabWaitMs = TAB_WAIT_MS } = opts;
  // Bun answers 431 above 16 KB of headers. Cookies are shared by every localhost port, so they pass that.
  (http as { maxHeaderSize: number }).maxHeaderSize = 65_536; // typed read-only; Bun honours the write

  let holder: ReturnType<typeof Bun.serve> | null = null;
  let child: Child | null = null;
  let state: WebState = 'asleep';
  let waking: Promise<void> | null = null;
  let stopped = false;
  let sampler: ReturnType<typeof setInterval> | null = null;

  const answer = async (req: Request): Promise<Response> => {
    if (!shouldWake(req)) return new Response('the web server of this worktree sleeps; open a page to wake it\n', { status: 503, headers: { 'cache-control': 'no-store' } });
    try {
      const up = wake(`${req.method} ${new URL(req.url).pathname} (${(req.headers.get('user-agent') ?? 'no user agent').slice(0, 40)})`).then(() => true);
      if (req.headers.get('sec-fetch-dest') === 'document' && !(await Promise.race([up, Bun.sleep(tabWaitMs).then(() => false)]))) {
        up.catch(() => {}); // the tab asks again and gets the error then
        return waitingPage(turns?.ahead() ?? 0);
      }
      await up;
    } catch (error) {
      return new Response(`${(error as Error).message}\nThe worktree start log has the reason. Reload to try again.\n`, { status: 502, headers: { 'cache-control': 'no-store', connection: 'close' } });
    }
    const { pathname, search } = new URL(req.url);
    return new Response(null, { status: 307, headers: { location: pathname + search, 'cache-control': 'no-store', connection: 'close' } });
  };

  // An open tab keeps hot reload while its server sleeps: a source edit wakes the server, the held HMR socket closes,
  // and Next's client reloads the page because the server's session id changed.
  let tabs = 0;
  let watchers: FSWatcher[] = [];
  const unwatch = () => { for (const w of watchers.splice(0)) w.close(); };
  const watchSources = () => {
    if (watchers.length || state !== 'asleep') return;
    watchers = sources.map((dir) => watch(dir, { recursive: true }, (_event, file) => {
      if (state !== 'asleep' || tabs === 0 || !file || !SOURCE_FILE.test(String(file))) return;
      wake(`an edit of ${file}, a tab is open`).catch((error) => log(`web: ${(error as Error).message}`));
    }));
  };

  const hold = async (): Promise<void> => {
    for (let attempt = 0; !stopped; attempt++) {
      try {
        holder = Bun.serve({
          port, idleTimeout: 0,
          fetch(req, server) {
            // A silent open socket keeps a forgotten tab quiet: without it Next's client reloads the page, and wakes us, after 25 tries.
            if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') return server.upgrade(req, { data: undefined }) ? undefined : new Response(null, { status: 400 });
            return answer(req);
          },
          websocket: { message() {}, open() { tabs++; watchSources(); }, close() { tabs--; } },
        });
        return;
      } catch (error) {
        if (attempt >= 20) throw error;
        await Bun.sleep(100); // the old listener is still closing
      }
    }
  };

  const reap = async (): Promise<KillResult> => {
    if (sampler) clearInterval(sampler);
    sampler = null;
    const pid = child?.pid;
    child = null; // first: its exit is ours, not a crash
    const res = pid ? await killTree([pid], { rows: psTable() }) : { targeted: [], survived: [] };
    turns?.release(); // after the kill: the next server starts into freed memory
    return res;
  };

  const watchIdle = () => {
    const startedAt = Date.now();
    let last = sampleCpu(), lastAt = startedAt, busyAt = startedAt, compiled = false, spent = 0;
    sampler = setInterval(() => {
      if (!child) return;
      turns?.beat();
      const now = Date.now(), wanted = turns?.wanted() ?? false;
      if (!wanted && compiled && now - lastAt < SAMPLE_MS) return;
      const cpu = sampleCpu();
      const used = treeCpuDelta(expandTree([child.pid], psTable()), last, cpu);
      const quiet = used / ((now - lastAt) / 1000) <= IDLE_CPU_SHARE;
      spent += used;
      if (!quiet) busyAt = now;
      if (!compiled && spent > COMPILED_CPU_SECONDS && (quiet || now - startedAt > TURN_MAX_MS)) { compiled = true; turns?.settled(); }
      last = cpu; lastAt = now;
      // Woken, but nobody loaded a page (`curl` without -L): awake without a compile turn, its first page would later
      // compile beside another one. Three did: 16.4 GB.
      const window = compiled ? idleWindowMs(idleMs, underMemoryPressure(), wanted) : Math.min(idleMs, YIELD_IDLE_MS);
      if (now - busyAt >= window) void sleep();
    }, TICK_MS);
    sampler.unref();
  };

  const boot = async (reason: string): Promise<void> => {
    state = 'waking';
    unwatch();
    log(`web: waking for ${reason}`);
    await turns?.take(() => stopped); // the port stays held, so the requests that woke us wait here
    if (stopped) { turns?.release(); return; }
    const held = holder;
    holder = null;
    held?.stop(false); // frees the port; requests already accepted stay open until answered
    const mine = spawn();
    child = mine;
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    let failure = '';
    while (!(await portAnswers(port))) {
      turns?.beat();
      if (mine.exitCode !== null) failure = `next dev exited with code ${mine.exitCode} before it answered on :${port}`;
      else if (Date.now() > deadline) failure = `next dev did not answer on :${port} in ${BOOT_TIMEOUT_MS / 1000} s`;
      if (failure || stopped) break;
      await Bun.sleep(100);
    }
    // Drops the held HMR sockets once the waiting requests have their answer, so those tabs reconnect to the real server.
    const releaseHeld = () => { setTimeout(() => { void held?.stop(true); }, 500); };
    if (stopped) return releaseHeld();
    if (failure) {
      await reap(); // up to several seconds; the requests that woke us still wait for their 502
      state = 'asleep';
      await hold();
      releaseHeld();
      throw new Error(failure);
    }
    releaseHeld();
    state = 'awake';
    watchIdle();
    void mine.exited.then(async (code) => {
      if (stopped || child !== mine) return;
      log(`web: next dev exited with code ${code}; the next page request starts it again`);
      await reap();
      state = 'asleep';
      await hold();
    });
  };

  const wake = async (reason = 'a page'): Promise<void> => {
    if (state === 'awake') return;
    waking ??= boot(reason).finally(() => { waking = null; });
    await waking;
  };

  const sleep = async (): Promise<void> => {
    if (state !== 'awake') return;
    state = 'asleep';
    log('web: idle, stopped to free its memory; the next page request starts it again');
    await reap();
    await hold();
  };

  const stop = async (): Promise<KillResult> => {
    stopped = true;
    unwatch();
    const res = await reap();
    await holder?.stop(true);
    holder = null;
    return res;
  };

  await hold();
  return { state: () => state, pid: () => child?.pid ?? null, wake, sleep, stop };
}
