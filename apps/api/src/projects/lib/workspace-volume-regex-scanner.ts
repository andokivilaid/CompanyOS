/**
 * RE2 scans run in a worker with a hard wall-clock bound. A regular expression
 * can run for seconds or minutes even when it uses linear time: both input
 * length and the compiled program's size multiply its work. Terminating the
 * worker therefore bounds CPU without blocking the API event loop.
 */
const ENTRY = new URL('./workspace-volume-regex-worker.ts', import.meta.url);

export interface ScannedLineMatch {
  lines: string;
  line_number: number;
  absolute_offset: number;
  submatches: Array<{ start: number; end: number }>;
}

interface Reply {
  id: number;
  matches?: ScannedLineMatch[];
  submatchesUsed?: number;
  invalidPattern?: boolean;
  error?: string;
}

/** One worker answers one file at a time and is terminated when the budget ends. */
export function openWorkspaceRegexScanner(pattern: string, budgetMs: number) {
  const deadline = Date.now() + budgetMs;
  const worker = new Worker(ENTRY) as Worker & { unref(): void };
  worker.unref();
  let id = 0;
  let exhausted = false;
  let pending: {
    id: number;
    resolve: (value: { matches: ScannedLineMatch[]; submatchesUsed: number } | null) => void;
    reject: (error: Error) => void;
    cleanup: () => void;
  } | null = null;

  const settle = () => {
    if (!pending) return;
    const current = pending;
    pending = null;
    current.cleanup();
    return current;
  };
  const stop = () => {
    exhausted = true;
    void worker.terminate();
  };
  const fail = (error: Error) => {
    const current = settle();
    if (current) current.reject(error);
  };
  worker.addEventListener('message', (event: MessageEvent<Reply>) => {
    const reply = event.data;
    if (!pending || pending.id !== reply.id) return;
    const current = settle()!;
    if (reply.invalidPattern) {
      current.resolve(null);
      stop();
    } else if (reply.error !== undefined) {
      current.reject(new Error(reply.error));
    } else {
      current.resolve({ matches: reply.matches ?? [], submatchesUsed: reply.submatchesUsed ?? 0 });
    }
  });
  worker.addEventListener('error', (event) => {
    event.preventDefault();
    fail(new Error(`workspace text search failed: ${(event as ErrorEvent).message}`));
  });
  worker.addEventListener('close', () => {
    if (!exhausted) fail(new Error('workspace text search worker exited'));
  });

  return {
    /** Null means the wall-clock budget or the request ended: keep matches found so far. */
    scan(text: string, maxLines: number, maxSubmatches: number, signal: AbortSignal): Promise<{ matches: ScannedLineMatch[]; submatchesUsed: number } | null> {
      const remaining = deadline - Date.now();
      if (exhausted || remaining <= 0 || signal.aborted || maxLines <= 0 || maxSubmatches <= 0) {
        if (remaining <= 0) stop();
        return Promise.resolve(null);
      }
      if (pending) throw new Error('workspace text search is already running');
      const requestId = (id += 1);
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          const current = settle();
          if (current) current.resolve(null);
          stop();
        };
        const timer = setTimeout(onAbort, remaining);
        signal.addEventListener('abort', onAbort, { once: true });
        pending = {
          id: requestId,
          resolve,
          reject,
          cleanup: () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
          },
        };
        worker.postMessage({ id: requestId, pattern, text, maxLines, maxSubmatches });
      });
    },
    close() {
      exhausted = true;
      void worker.terminate();
    },
  };
}
