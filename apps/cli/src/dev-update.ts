import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { configFilePath } from './api/config.ts';
import { isSupervised } from './supervised.ts';
import { downloadTuiBin, isValidTuiVersion, pruneTuiCache, tuiPlatformAsset, tuiReleaseBase } from './tui-bin.ts';

// ─────────────────────────────────────────────────────────────────────────────
// Auto-update for the dev channel.
//
// A dev build (`X.Y.Z-dev.<sha8>`, installed with
// `curl -fsSL https://kortix.com/install | KORTIX_CHANNEL=dev bash`) follows the
// mutable `dev-latest` release, which deploy-dev.yml republishes on every dev
// deploy that changes the CLI or the TUI. The release-notice path
// (update-check.ts) compares semver tags and stays off for dev builds.
//
// At most every CHECK_TTL_MS a command starts a detached `kortix __dev-update`
// and returns at once. That process compares the release's SHA256SUMS line for
// this platform with the installed binary, and on a difference it downloads
// and verifies the new `kortix`, pre-installs the matching `kortix-tui`, and
// renames the new binary over the old one. The next command runs the new
// build with nothing left to download, and says once that it updated.
// ─────────────────────────────────────────────────────────────────────────────

const CHECK_TTL_MS = 10 * 60 * 1000;
/** A lock older than this belongs to an updater that died. */
const LOCK_STALE_MS = 15 * 60 * 1000;
const DEV_TAG = 'dev-latest';

interface DevUpdateState {
  checkedAt?: number;
  /** The installed binary the recorded digest belongs to: path, size, mtime. */
  binPath?: string;
  binSize?: number;
  binMtimeMs?: number;
  /** sha256 of that binary, so a check never re-hashes ~100 MB. */
  binSha?: string;
  /** Shown once by the next command, then cleared. */
  notice?: { from: string; to: string };
}

function statePath(): string {
  return resolve(dirname(configFilePath()), 'dev-update.json');
}

function readState(): DevUpdateState {
  try {
    return JSON.parse(readFileSync(statePath(), 'utf8')) as DevUpdateState;
  } catch {
    return {};
  }
}

function writeState(state: DevUpdateState): void {
  try {
    writeFileSync(statePath(), `${JSON.stringify(state)}\n`);
  } catch {
    // A read-only config dir only costs another check next time.
  }
}

/** `0.17.1-dev.e7fd1460` → true; a release `0.17.1` or a source run `dev` → false. */
export function isDevChannelVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+-dev\.[0-9a-f]+$/.test(version);
}

/** Auto-update runs for a dev build on a person's machine, unless turned off. */
export function devAutoUpdateEnabled(version: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isDevChannelVersion(version)) return false;
  if (env.KORTIX_NO_AUTO_UPDATE || env.KORTIX_NO_UPDATE_CHECK || env.KORTIX_SKIP_UPDATE_CHECK) return false;
  if (env.CI) return false;
  // A managed sandbox converges its own CLI (see update-check.ts).
  if (isSupervised()) return false;
  return true;
}

/**
 * Start the background check when it is due. Returns at once: the check runs
 * in a detached process with no output, so no command ever waits on it.
 */
export function maybeStartDevUpdate(version: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!devAutoUpdateEnabled(version, env)) return;
  const state = readState();
  if (state.checkedAt && Date.now() - state.checkedAt < CHECK_TTL_MS) return;
  writeState({ ...state, checkedAt: Date.now() });
  try {
    const child = spawn(process.execPath, ['__dev-update'], {
      detached: true,
      stdio: 'ignore',
      env: { ...env, KORTIX_DEV_UPDATE_CHILD: '1' },
    });
    child.unref();
  } catch {
    // No update this time; the next due check tries again.
  }
}

/** The one-line notice a finished background update left behind, cleared once read. */
export function takeDevUpdateNotice(): string | null {
  const state = readState();
  if (!state.notice) return null;
  const { from, to } = state.notice;
  writeState({ ...state, notice: undefined });
  return `kortix updated to ${to} (was ${from}).`;
}

/** The `kortix-<os>-<arch>` asset this machine runs. */
export function cliPlatformAsset(platform: string = process.platform, arch: string = process.arch): string {
  return tuiPlatformAsset(platform, arch).replace(/^kortix-tui-/, 'kortix-');
}

/** The digest SHA256SUMS lists for `asset`, or null. */
export function sumsDigest(sums: string, asset: string): string | null {
  for (const line of sums.split('\n')) {
    const [digest, name] = line.trim().split(/\s+/);
    if (digest && name && name.replace(/^\*?\.?\//, '') === asset && /^[0-9a-f]{64}$/.test(digest)) return digest;
  }
  return null;
}

/** `kortix --version` prints `Kortix CLI  v0.17.1-dev.e7fd1460`: the dev version in it, or null. */
export function parseDevVersion(text: string): string | null {
  const match = /(?:^|[^\w.])v?(\d+\.\d+\.\d+-dev\.[0-9a-f]+)\b/.exec(text);
  return match && isValidTuiVersion(match[1]!) ? match[1]! : null;
}

export interface RunDevUpdateOpts {
  version: string;
  /** The binary to replace. Default: the running one, symlinks resolved. */
  binPath?: string;
  fetchImpl?: typeof fetch;
  log?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Leave the one-line notice for the next command. Default true; `kortix update` reports itself. */
  notice?: boolean;
}

export type DevUpdateResult =
  | { kind: 'current'; version: string }
  | { kind: 'updated'; from: string; to: string }
  | { kind: 'busy' };

function fileSha(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function lock(dir: string): (() => void) | null {
  const path = join(dir, '.kortix-dev-update.lock');
  try {
    if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) rmSync(path, { force: true });
  } catch {
    // No lock yet.
  }
  try {
    closeSync(openSync(path, 'wx'));
  } catch {
    return null;
  }
  return () => rmSync(path, { force: true });
}

/**
 * Bring this dev build to the newest `dev-latest`. Every step is verified
 * before the running binary is touched, and the swap is one atomic rename in
 * the binary's own directory, so a failure at any point leaves the installed
 * build as it was.
 */
export async function runDevUpdate(opts: RunDevUpdateOpts): Promise<DevUpdateResult> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? (() => {});
  const doFetch = opts.fetchImpl ?? fetch;
  const binPath = realpathSync(opts.binPath ?? process.execPath);
  const release = `${tuiReleaseBase(env)}/${DEV_TAG}`;
  const asset = cliPlatformAsset();

  const unlock = lock(dirname(binPath));
  if (!unlock) return { kind: 'busy' };
  try {
    const sumsResponse = await doFetch(`${release}/SHA256SUMS`);
    if (!sumsResponse.ok) throw new Error(`${release}/SHA256SUMS → HTTP ${sumsResponse.status}`);
    const expected = sumsDigest(await sumsResponse.text(), asset);
    if (!expected) throw new Error(`SHA256SUMS lists no ${asset}`);

    const state = readState();
    const stat = statSync(binPath);
    const known =
      state.binPath === binPath && state.binSize === stat.size && state.binMtimeMs === stat.mtimeMs && state.binSha
        ? state.binSha
        : fileSha(binPath);
    writeState({ ...state, checkedAt: Date.now(), binPath, binSize: stat.size, binMtimeMs: stat.mtimeMs, binSha: known });
    if (known === expected) return { kind: 'current', version: opts.version };

    log(`Downloading ${asset} from ${DEV_TAG}…\n`);
    const binaryResponse = await doFetch(`${release}/${asset}`);
    if (!binaryResponse.ok) throw new Error(`${release}/${asset} → HTTP ${binaryResponse.status}`);
    // Buffered, as in downloadTuiBin: a streamed body can hang Bun.write.
    const bytes = new Uint8Array(await binaryResponse.arrayBuffer());
    const actual = createHash('sha256').update(bytes).digest('hex');
    // A mismatch is usually a deploy still uploading: the next check retries.
    if (actual !== expected) throw new Error(`checksum mismatch for ${asset}: expected ${expected}, got ${actual}`);

    const staging = `${binPath}.${process.pid}.update`;
    try {
      writeFileSync(staging, bytes);
      chmodSync(staging, 0o755);
      if (process.platform === 'darwin' && spawnSync('codesign', ['-v', staging]).status !== 0) {
        spawnSync('codesign', ['--sign', '-', '--force', staging]);
      }
      const probe = spawnSync(staging, ['--version'], {
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...env, KORTIX_NO_AUTO_UPDATE: '1' },
      });
      const next = parseDevVersion(`${probe.stdout ?? ''}`);
      if (probe.status !== 0 || !next) throw new Error(`the downloaded ${asset} did not run (exit ${probe.status})`);

      // The TUI for the new version first: the next `kortixt` then starts
      // with nothing to download. An unchanged TUI is reused, not fetched.
      await downloadTuiBin({ version: next, env, fetchImpl: doFetch, log, prune: false });

      renameSync(staging, binPath);
      const after = statSync(binPath);
      writeState({
        checkedAt: Date.now(),
        binPath,
        binSize: after.size,
        binMtimeMs: after.mtimeMs,
        binSha: expected,
        ...(opts.notice === false ? {} : { notice: { from: opts.version, to: next } }),
      });
      pruneTuiCache(next, env);
      return { kind: 'updated', from: opts.version, to: next };
    } finally {
      rmSync(staging, { force: true });
    }
  } finally {
    unlock();
  }
}
