import { describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { retryAfterDiskFull } from './disk-pressure';
import { SecretGrantResolutionError } from '../lib/secret-grant';
import { SessionGrantRemintError } from '../lib/session-token-grant';
import {
  classifyGitError,
  cloneBareWithRetry,
  isTransientGitMirrorError,
  transientGitMirrorCause,
} from './mirror';

// Regression for incident `incident-20260923T100537Z-hbcr` (Better Stack: Kortix
// API prod, 2026-09-23T10:06:22Z). The KX-HOURLY heartbeat probe's
// `sessions new` cold-cloned the private mirror of project `an internal project` and the
// clone failed with:
//
//   fatal: repository 'https://github.com/acme/private-mirror.git/' not found
//
// `classifyGitError` typed that as `GitOperationError` kind `'failed'` — a
// PERMANENT class — so the clone was not retried and `app.onError` let it fall
// through to an unhandled HTTP 500. The same repository was served 200 by the
// git proxy seconds before and after, so the message was a transient
// credential/visibility blip, not a missing repository.

const INCIDENT_STDERR =
  "fatal: repository 'https://github.com/acme/private-mirror.git/' not found";

const CLONE_ARGS = [
  'clone',
  '--bare',
  'https://github.com/acme/private-mirror.git',
  '/tmp/kortix/git-cache/x.git',
] as const;

/** The exact shape Node hands `classifyGitError` for the incident. */
function incidentError() {
  return classifyGitError(
    { stderr: INCIDENT_STDERR, code: 128, message: 'Command failed: git clone --bare' },
    CLONE_ARGS,
    90_000,
  );
}

describe('isTransientGitMirrorError', () => {
  test('finds a retryable git error behind grant-resolution wrappers', () => {
    const git = incidentError();
    const wrapped = new SessionGrantRemintError(
      'synthetic-session',
      new SecretGrantResolutionError('synthetic-agent', git),
    );
    expect(transientGitMirrorCause(wrapped)).toBe(git);
    expect(
      transientGitMirrorCause(new SessionGrantRemintError('synthetic-session', new Error('database unavailable'))),
    ).toBeNull();
    expect(transientGitMirrorCause(new Error('repository not found'))).toBeNull();
  });
  test('classifies the exact incident clone failure as transient (retryable)', () => {
    const err = incidentError();
    // The raw classification is unchanged — it is still a real non-zero exit …
    expect(err.name).toBe('GitOperationError');
    expect(err.kind).toBe('failed');
    // … but the UPSTREAM cause is transient, so it must be retryable.
    expect(isTransientGitMirrorError(err)).toBe(true);
  });

  test('classifies a mid-clone timeout as transient (unchanged behaviour)', () => {
    const err = classifyGitError(
      { killed: true, signal: 'SIGTERM', stderr: "Cloning into bare repository '/tmp/x.git'...", message: 'Command failed' },
      CLONE_ARGS,
      90_000,
    );
    expect(err.kind).toBe('timeout');
    expect(isTransientGitMirrorError(err)).toBe(true);
  });

  test.each([
    ['DNS resolution failure', 'fatal: unable to access \'https://github.com/x/y.git/\': Could not resolve host: github.com'],
    ['socket reset', 'fatal: unable to access \'https://github.com/x/y.git/\': Recv failure: Connection reset by peer'],
    ['connection refused', "fatal: unable to access 'https://github.com/x/y.git/': Failed to connect to github.com port 443: Connection refused"],
    ['GitHub 5xx', "fatal: unable to access 'https://github.com/x/y.git/': The requested URL returned error: 503"],
    ['remote hung up', 'fatal: the remote end hung up unexpectedly'],
    ['RPC failure', 'error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502'],
  ])('classifies a transient network/upstream failure as transient: %s', (_name, stderr) => {
    const err = classifyGitError({ stderr, code: 128, message: 'Command failed' }, CLONE_ARGS, 90_000);
    expect(isTransientGitMirrorError(err)).toBe(true);
  });

  test.each([
    ['bad ref', "fatal: couldn't find remote ref refs/heads/nope"],
    ['auth denial', "fatal: Authentication failed for 'https://github.com/x/y.git/'"],
    ['permission denied', 'Permission denied (publickey).'],
    ['corrupt local repo', 'fatal: not a git repository (or any of the parent directories): .git'],
    ['bad revision', 'fatal: bad revision \'main..nope\''],
  ])('does NOT classify a permanent failure as transient: %s', (_name, stderr) => {
    const err = classifyGitError({ stderr, code: 128, message: 'Command failed' }, CLONE_ARGS, 90_000);
    expect(err.kind).toBe('failed');
    expect(isTransientGitMirrorError(err)).toBe(false);
  });

  // KRTX-4016 (2026-11-04): prod API bursts could not fork at all — git's HTTPS
  // helper failed its own fork (`error: cannot fork() for remote-https:
  // Resource temporarily unavailable`) and Node's execFile failed to spawn git
  // itself (code `EAGAIN`). Both are transient container resource pressure, the
  // same class as the network blips above: bounded retries and a retryable 503,
  // not a fail-closed refusal per prompt without any retry.
  test.each([
    ['git helper fork starved', 'error: cannot fork() for remote-https: Resource temporarily unavailable'],
    ['POSIX spawn starved (EMFILE)', 'fatal: cannot fork: EMFILE'],
  ])('classifies a process-limit failure as transient: %s', (_name, stderr) => {
    const err = classifyGitError({ stderr, code: 128, message: 'Command failed' }, CLONE_ARGS, 90_000);
    // The cause text survives the classification so the log/runtime refusal
    // still names what actually happened.
    expect(err.message).toContain('cannot fork');
    expect(isTransientGitMirrorError(err)).toBe(true);
  });

  test('classifies a Node spawn failure (no helper ran at all) as transient, and keeps its code in the message', () => {
    // Node's spawn failure shape: a string code, an empty stderr, and a
    // "spawn <cmd> <code>" message. Previously this classified to kind
    // 'failed' with the message "git clone failed" and, critically, was NOT
    // retryable — one burst refused every prompt.
    const err = classifyGitError({ code: 'EAGAIN', message: 'spawn git EAGAIN' }, CLONE_ARGS, 90_000);
    expect(err.kind).toBe('failed');
    expect(err.message).toBe('git clone failed (spawn EAGAIN)');
    expect(isTransientGitMirrorError(err)).toBe(true);
  });

  test('does NOT classify a permanent spawn-failure code as transient', () => {
    // Missing binary / wrong path: retrying can never help, and the message
    // must still name the spawn code rather than a bare "git clone failed".
    const err = classifyGitError({ code: 'ENOENT', message: 'spawn git ENOENT' }, CLONE_ARGS, 90_000);
    expect(err.message).toBe('git clone failed (spawn ENOENT)');
    expect(isTransientGitMirrorError(err)).toBe(false);
  });

  // RFC 2606 / RFC 6761 reserve .test, .invalid, .example and .localhost: such
  // a name never resolves, so "could not resolve host" for one is permanent.
  // Retried, every read of a project whose repository URL names one (each
  // test fixture) waited the whole budget, ~8 s (DRIVE-3, 2026-11-09).
  test.each([
    ['a .invalid host', 'ke2e.invalid'],
    ['a .test host', 'example.test'],
    ['an example. host', 'repo.example'],
  ])('does NOT classify an unresolvable reserved name as transient: %s', (_name, host) => {
    const stderr = `fatal: unable to access 'https://${host}/r.git/': Could not resolve host: ${host}`;
    const err = classifyGitError({ stderr, code: 128, message: 'Command failed' }, CLONE_ARGS, 90_000);
    expect(isTransientGitMirrorError(err)).toBe(false);
  });

  test('still classifies an unresolvable real host as transient (a DNS blip)', () => {
    const stderr = "fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com";
    const err = classifyGitError({ stderr, code: 128, message: 'Command failed' }, CLONE_ARGS, 90_000);
    expect(isTransientGitMirrorError(err)).toBe(true);
  });

  test('does NOT classify a non-GitOperationError as transient', () => {
    expect(isTransientGitMirrorError(new Error('repository not found'))).toBe(false);
    expect(isTransientGitMirrorError('repository not found')).toBe(false);
    expect(isTransientGitMirrorError(null)).toBe(false);
  });
});

describe('cloneBareWithRetry', () => {
  test('retries a transient failure, cleans the partial clone, then succeeds', async () => {
    let attempts = 0;
    let cleanups = 0;
    const slept: number[] = [];
    await cloneBareWithRetry({
      run: async () => {
        attempts += 1;
        if (attempts < 3) throw incidentError();
      },
      cleanup: async () => {
        cleanups += 1;
      },
      maxAttempts: 3,
      delayMs: 7,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect(attempts).toBe(3);
    // The partial bare repo a failed clone leaves behind is removed on EVERY
    // failed attempt, so the next caller re-clones cleanly.
    expect(cleanups).toBe(2);
    expect(slept).toEqual([7, 7]);
  });

  test('does NOT retry a permanent failure — one attempt, then rethrow', async () => {
    let attempts = 0;
    const slept: number[] = [];
    const permanent = classifyGitError(
      { stderr: "fatal: couldn't find remote ref refs/heads/nope", code: 128, message: 'Command failed' },
      CLONE_ARGS,
      90_000,
    );
    const rejection = cloneBareWithRetry({
      run: async () => {
        attempts += 1;
        throw permanent;
      },
      cleanup: async () => {},
      maxAttempts: 3,
      delayMs: 7,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    await expect(rejection).rejects.toBe(permanent);
    expect(attempts).toBe(1);
    expect(slept).toEqual([]);
  });

  test('exhausts attempts on a persistent transient failure and rethrows the last error', async () => {
    let attempts = 0;
    let cleanups = 0;
    const last = incidentError();
    const rejection = cloneBareWithRetry({
      run: async () => {
        attempts += 1;
        throw attempts === 3 ? last : incidentError();
      },
      cleanup: async () => {
        cleanups += 1;
      },
      maxAttempts: 3,
      delayMs: 1,
      sleep: async () => {},
    });
    await expect(rejection).rejects.toBe(last);
    expect(attempts).toBe(3);
    expect(cleanups).toBe(3);
  });

  test('pins the DEFAULT budget: 5 attempts with a ≥1 s wait, so a freshly provisioned repo wins its visibility window', async () => {
    // Release gate 42666114535 attempt 3 (staging, 2026-11-09): the pre-flow's
    // first session cloned a repo created ~2.4 s earlier and GitHub kept
    // answering `fatal: repository … not found`; the then-default budget
    // (3 × 500 ms) was exhausted inside the window and the session create
    // surfaced a retryable 503. The default budget has to out-wait that
    // window while still surfacing a genuinely dead upstream in ~10 s.
    let attempts = 0;
    const slept: number[] = [];
    await expect(
      cloneBareWithRetry({
        run: async () => {
          attempts += 1;
          if (attempts >= 5) return;
          throw incidentError();
        },
        cleanup: async () => {},
        sleep: async (ms) => {
          slept.push(ms);
        },
      }),
    ).resolves.toBeUndefined();
    expect(attempts).toBe(5);
    expect(slept.length).toBe(attempts - 1);
    for (const ms of slept) expect(ms).toBeGreaterThanOrEqual(1000);
  });
});


test('disk-full cold clone removes its partial destination before retrying', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clone-quota-'));
  const destination = join(root, 'mirror.git');
  let attempts = 0;
  let reclaimed = 0;
  try {
    await retryAfterDiskFull(() => cloneBareWithRetry({
      run: async () => {
        expect(existsSync(destination)).toBe(false);
        attempts++;
        await mkdir(destination);
        await writeFile(join(destination, 'partial'), 'pack');
        if (attempts === 1) throw new Error('fatal: No space left on device');
      },
      cleanup: () => rm(destination, { recursive: true, force: true }),
    }), async () => { reclaimed++; });
    expect(attempts).toBe(2);
    expect(reclaimed).toBe(1);
    expect(existsSync(destination)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
