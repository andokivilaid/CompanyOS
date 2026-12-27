import { readMergeError } from './merge-failure';

/** The server read nothing and merged nothing: it asks for another try. */
const ASK_AGAIN = new Set(['git_mirror_unavailable', 'CR_GOVERNANCE_UNVERIFIED']);

/** The waits before the second and the third try. */
const BUSY_WAITS_MS = [2_000, 5_000] as const;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Ask again when the server could not read git (a 503 with a code in `ASK_AGAIN`).
 * Each merge moves the base branch, so a merge right after another one can find
 * the server's copy still refreshing. A repeat is safe: when the first try did
 * land, the server records that merge instead of making a second one.
 */
export async function retryWhileGitIsBusy<T>(run: () => Promise<T>, wait: (ms: number) => Promise<void> = sleep): Promise<T> {
  for (const ms of BUSY_WAITS_MS) {
    try {
      return await run();
    } catch (error) {
      const { code, status } = readMergeError(error);
      if (status !== 503 || !code || !ASK_AGAIN.has(code)) throw error;
      await wait(ms);
    }
  }
  return run();
}
