/**
 * How many worktree web servers of this machine may compile, and how many may be awake, at once.
 *
 * `next dev` needs 4-6 GB while it boots and compiles its first page, for about a minute, and keeps ~1.7 GB after
 * (measured 2026-12-23). Five that woke in the same seconds reached 18.7 GB and critical memory pressure on a 24 GB
 * Mac, and the kernel still reported normal pressure when they started, so the limits are counts. A page takes a
 * compile turn until its server is quiet, and an awake slot until its server sleeps. When every awake slot is
 * taken, the server that has been quiet gives its slot to the page that waits.
 *
 * Compile turns go in order of arrival and have no time limit for the one that waits: with ten cold pages the last waits
 * several minutes, and a limit let every page still in line compile at once. The holder's turn has one (web-sleep.ts).
 */
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';

const GB_PER_AWAKE = 6;
const GB_PER_COMPILE = 16;
/** `beat` runs every few seconds; the age catches a slot whose pid was reused after a crash. */
const STALE_MS = 60_000;

export interface WebTurns {
  /**
   * Resolves with a compile turn and an awake slot held. When every awake server stays busy for `patienceMs` it resolves
   * without the slot; the compile turn is held, so only one page at a time does that.
   */
  take(cancelled: () => boolean): Promise<void>;
  /** Pages before this one, the compiling one included; 0 when it does not wait for a turn. */
  ahead(): number;
  beat(): void;
  /** The first page is compiled: the next worktree may start. */
  settled(): void;
  release(): void;
  /** Another worktree's page waits for an awake slot. */
  wanted(): boolean;
}

export interface WebLimits { awake: number; compiling: number }

/** `KORTIX_WORKTREE_WEB_MAX`: a whole number of awake servers. Default: one per 6 GB of memory; one compile per 16 GB. */
export function webLimits(raw: string | undefined, memoryBytes = totalmem()): WebLimits {
  const per = (gb: number) => Math.max(1, Math.floor(memoryBytes / 1024 ** 3 / gb));
  if (raw && !/^[1-9]\d*$/.test(raw)) throw new Error(`KORTIX_WORKTREE_WEB_MAX=${raw}: expected a whole number from 1`);
  return { awake: raw ? Number(raw) : per(GB_PER_AWAKE), compiling: per(GB_PER_COMPILE) };
}

function live(file: string): boolean {
  let fd: number;
  try { fd = openSync(file, 'r'); } catch { return false; }
  try {
    if (Date.now() - fstatSync(fd).mtimeMs > STALE_MS) return false;
    process.kill(Number(readFileSync(fd, 'utf8')), 0);
    return true;
  } catch { return false; } finally { closeSync(fd); }
}

export function webTurns(opts: { dir: string; port: number; limits: WebLimits; log: (line: string) => void; patienceMs?: number }): WebTurns {
  const { dir, port, limits, log, patienceMs = 10 * 60_000 } = opts;
  const waiter = join(dir, `wait-${port}`);
  const held: { awake: string | null; compile: string | null } = { awake: null, compile: null };
  mkdirSync(dir, { recursive: true });

  const claim = (kind: 'awake' | 'compile', max: number): boolean => {
    if (held[kind]) return true;
    for (let i = 0; i < max; i++) {
      const file = join(dir, `${kind}-${i}`);
      if (!live(file)) rmSync(file, { force: true });
      try { writeFileSync(file, String(process.pid), { flag: 'wx' }); held[kind] = file; return true; } catch { /* taken */ }
    }
    return false;
  };
  const drop = (kind: 'awake' | 'compile') => { if (held[kind]) rmSync(held[kind], { force: true }); held[kind] = null; };
  const touch = (file: string | null) => { if (file) try { utimesSync(file, new Date(), new Date()); } catch { /* removed under us */ } };
  const beat = () => { touch(held.awake); touch(held.compile); };
  let ticket: string | null = null;
  const before = () => (ticket ? readdirSync(dir).filter((f) => f.startsWith('queue-') && f < ticket! && live(join(dir, f))).length : 0);

  return {
    async take(cancelled) {
      const until = async (ready: () => boolean, why: string, tick: () => void, giveUp = Infinity) => {
        if (ready()) return;
        log(why);
        while (!cancelled() && !ready()) {
          if (Date.now() > giveUp) return log('web: waited long enough; starting anyway');
          tick();
          await Bun.sleep(250);
        }
      };
      // The compile turn first: a page that only queues must not hold an awake slot and push a warm server to sleep.
      ticket = `queue-${Date.now()}-${port}`;
      const queued = join(dir, ticket);
      writeFileSync(queued, String(process.pid));
      try {
        await until(() => before() === 0 && claim('compile', limits.compiling), 'web: another worktree compiles its first page; this one waits its turn', () => touch(queued));
      } finally { rmSync(queued, { force: true }); ticket = null; }
      try {
        await until(() => claim('awake', limits.awake), `web: ${limits.awake} other web servers are awake; this page waits until one is quiet (KORTIX_WORKTREE_WEB_MAX)`,
          () => { writeFileSync(waiter, String(process.pid)); beat(); }, Date.now() + patienceMs);
      } finally { rmSync(waiter, { force: true }); }
    },
    ahead: () => (ticket ? before() + 1 : 0),
    beat,
    settled: () => drop('compile'),
    release() { drop('compile'); drop('awake'); },
    wanted: () => readdirSync(dir).some((f) => f.startsWith('wait-') && f !== `wait-${port}` && live(join(dir, f))),
  };
}
