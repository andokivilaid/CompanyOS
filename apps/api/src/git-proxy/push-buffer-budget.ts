/**
 * The pack buffer budget: the bytes the git proxy holds for the pushes it
 * checks before they are forwarded (push-body.ts), counted for the whole
 * process and per account. A checked push takes bytes as it reads its pack;
 * past the budget it reads no more, and the gate answers it 503 with
 * `Retry-After` (a workspace served from its config volume) or forwards it
 * unchecked (the manifest check alone, as for a pack over
 * `MAX_CHECKED_PUSH_BYTES`). The bytes go back as the push hands them to the
 * upstream, and all of them when its request ends: answered, failed, or cut.
 */

/**
 * The bytes all checked pushes of one API process may hold at once: 128 MiB
 * (134,217,728 bytes). A push holds at most `MAX_CHECKED_PUSH_BYTES` (32 MiB)
 * of pack, plus the slack of its last block (push-body.ts), so three pushes at
 * the cap fit whole.
 */
export const PUSH_BUFFER_PROCESS_BYTES = 128 * 1024 * 1024;
/**
 * The bytes the checked pushes of one account may hold at once: 64 MiB
 * (67,108,864 bytes), half the process budget, so one account cannot take
 * all of it.
 */
export const PUSH_BUFFER_ACCOUNT_BYTES = 64 * 1024 * 1024;
/** What a push past the budget is told to wait before it tries again: 5 s (`Retry-After`). */
export const PUSH_BUFFER_RETRY_AFTER_SECONDS = 5;

const limits = { process: PUSH_BUFFER_PROCESS_BYTES, account: PUSH_BUFFER_ACCOUNT_BYTES };

// replica-local: the bytes this process holds; each API process has its own memory and its own budget.
const heldByAccount = new Map<string, number>();
let heldTotal = 0;

/** The bytes one push holds of the budget. */
export interface PushBufferLease {
  /**
   * Take `bytes` more. False, with nothing taken, when that would put the
   * process or the account past its budget.
   */
  take(bytes: number): boolean;
  /** Give back `bytes`, at most what the lease holds. */
  give(bytes: number): void;
  /** Give back all it holds. A second call gives back nothing. */
  release(): void;
  /** The bytes the lease holds. */
  readonly held: number;
}

/** A lease of the budget for one push of `accountId`'s project; it holds nothing yet. */
export function leasePushBuffer(accountId: string): PushBufferLease {
  let held = 0;
  const change = (delta: number) => {
    held += delta;
    heldTotal += delta;
    const account = (heldByAccount.get(accountId) ?? 0) + delta;
    if (account > 0) heldByAccount.set(accountId, account);
    else heldByAccount.delete(accountId);
  };
  return {
    take(bytes) {
      if (heldTotal + bytes > limits.process || (heldByAccount.get(accountId) ?? 0) + bytes > limits.account) return false;
      change(bytes);
      return true;
    },
    give(bytes) {
      const back = Math.min(bytes, held);
      if (back > 0) change(-back);
    },
    release() {
      if (held > 0) change(-held);
    },
    get held() {
      return held;
    },
  };
}

/** The bytes the process holds and the number of accounts holding any: for logs and tests. */
export function pushBufferHeld(): { total: number; accounts: number } {
  return { total: heldTotal, accounts: heldByAccount.size };
}

/** Test seam: lower the budget (bytes), or restore the defaults with null. */
export function setPushBufferLimitsForTests(next: { process?: number; account?: number } | null): void {
  limits.process = next?.process ?? PUSH_BUFFER_PROCESS_BYTES;
  limits.account = next?.account ?? PUSH_BUFFER_ACCOUNT_BYTES;
}
