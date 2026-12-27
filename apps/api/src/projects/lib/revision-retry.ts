import { GitFileRevisionConflictError } from '../git/commit-writer';

const MAX_ATTEMPTS = 4;

/** The wait between attempts. Tests replace `sleep`, so no test waits on the clock. */
export const revisionRetry = {
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Run `attempt` (read kortix.yaml, apply one edit, save it) again when the
 * file changed between its read and its save: up to 4 attempts, waiting
 * 50–100 ms × the attempt number between them, as `mutateManifestWithRetry`
 * does. `attempt` must read the file itself, so a retry edits the new version
 * and never writes an old one back. The last conflict is thrown.
 */
export async function retryRevisionConflict<T>(attempt: () => Promise<T>): Promise<T> {
  for (let n = 1; ; n += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof GitFileRevisionConflictError) || n === MAX_ATTEMPTS) throw error;
      await revisionRetry.sleep(Math.floor(50 * n * (1 + Math.random())));
    }
  }
}
