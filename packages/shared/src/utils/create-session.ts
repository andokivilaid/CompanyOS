/**
 * Create a session under a client-minted `session_id`. Shared by the web
 * (`packages/ui`) and apps/mobile, so both reconcile a lost answer the same way.
 *
 * The client owns the id, so a create that got no answer is resolved by
 * reading that id back: a row means the create committed and holds the first
 * prompt. A timeout, a server deadline or a taken id is read back at once.
 * After any other lost answer (a dropped connection) the send fails, and the
 * same create sent again reuses the id: it opens the session the lost answer
 * created instead of creating a second one (KRTX-5754, KRTX-6003). A refusal
 * (a 402, a validation error) rethrows at once, without a read.
 */
import { confirmCommitted, errorCode, errorStatus, isAmbiguousCreateFailure } from "./ambiguous-write";

export interface CreateSessionDeps<Input> {
  create: (input: Input) => Promise<unknown>;
  /**
   * Reads the session row; resolves falsy (or throws) when it does not exist.
   * `showErrors` is false while a miss only means "not yet", and true for the
   * read that settles a taken id: its failure ends the create.
   */
  read: (id: string, options: { showErrors: boolean }) => Promise<unknown>;
  /** Runs with the id of each try, before its first request. */
  onId?: (id: string) => void;
  /**
   * Another id for a first create the server calls taken while no session holds
   * its id (it was deleted, or the create rolled back). Absent: that 404 is thrown.
   */
  mintId?: () => string;
  /**
   * The caller has more to do before the session is usable. The id stays known,
   * so the same create sent again after a failure there finds this session,
   * until the caller runs `forgetSessionCreate`.
   */
  keepId?: boolean;
  /** Test hook for `confirmCommitted`'s wait between reads. */
  sleep?: (ms: number) => Promise<void>;
}

/** How long the same create sent again is a retry. After it, the same words are a new session. */
const CREATE_RETRY_WINDOW_MS = 10 * 60_000;

/** Each project's last create that got no answer: the server may hold its session and first prompt. */
// replica-local: one browser tab's or one phone's memory, never shared.
const unansweredCreates = new Map<string, { create: string; id: string; at: number }>();

/** The project's last create is finished: the same words sent again are a new session. */
export function forgetSessionCreate(projectId: string): void {
  unansweredCreates.delete(projectId);
}

/**
 * Resolves the created session id, or rethrows the create's error. The id is
 * `input.session_id`, or the earlier one when this create repeats one that got
 * no answer.
 */
export async function createSessionCommitted<Input extends { session_id: string }>(
  projectId: string,
  deps: CreateSessionDeps<Input>,
  input: Input,
): Promise<string> {
  const create = JSON.stringify({ ...input, session_id: undefined });
  const unanswered = unansweredCreates.get(projectId);
  const isRetry = unanswered?.create === create && Date.now() - unanswered.at < CREATE_RETRY_WINDOW_MS;
  const id = isRetry ? unanswered.id : input.session_id;
  const isCommitted = (attempts?: number) =>
    confirmCommitted(async () => Boolean(await deps.read(id, { showErrors: false })), {
      attempts,
      sleep: deps.sleep,
    });

  deps.onId?.(id);
  if (!isRetry || !(await isCommitted(1))) {
    unansweredCreates.set(projectId, { create, id, at: Date.now() });
    try {
      await deps.create({ ...input, session_id: id });
    } catch (error) {
      const code = errorCode(error);
      if (code === "session_already_exists") {
        // The id is this create's own, so an earlier request of it committed:
        // the HTTP client replayed the POST after a cut connection, or the
        // first send landed after the read above. Only a 404 says that no
        // session holds the id: the prompt then needs a new one.
        try {
          await deps.read(id, { showErrors: true });
        } catch (readError) {
          const nextId = isRetry ? input.session_id : deps.mintId?.();
          if (errorStatus(readError) !== 404 || nextId === undefined) throw readError;
          forgetSessionCreate(projectId);
          return createSessionCommitted(projectId, deps, { ...input, session_id: nextId });
        }
      } else if (!isAmbiguousCreateFailure(code) || !(await isCommitted())) {
        // A 4xx is the server's no: it holds no session for this create. A
        // refused retry says nothing about the create before it.
        const status = errorStatus(error);
        const isRefused = status !== undefined && status >= 400 && status < 500;
        if (isRefused && !isRetry) forgetSessionCreate(projectId);
        throw error;
      }
    }
  }
  if (!deps.keepId) forgetSessionCreate(projectId);
  return id;
}
