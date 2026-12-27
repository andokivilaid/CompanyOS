/**
 * A config change the API holds for a person (Config Volume Plan P4.4).
 *
 * On a workspace served from its config volume, the change of an agent
 * session that may not save it alone is not saved: the API answers 202 with
 * `held: true`, the change request a person merges, why it waits (`reason`)
 * and a sentence. A 202 is a 2xx, so a command would print its success line.
 * The API client (`api/client.ts`, any write) and the App commands' SDK client
 * (`commands/apps-deploy.ts`, App create, update and remove) throw
 * {@link HeldChangeError} for such an answer, and the shared error path
 * (`surfaceApiError`) prints it with {@link reportHeldChange}: "Nothing was
 * saved yet", why it waits, the change request, exit 3. Exit 3 is the CLI's
 * "an answer, not a failure" code (a version conflict, a taken task).
 */
import { C, status } from './style.ts';
import { terminalName, terminalText } from './terminal-text.ts';

/** The API's held answer (`HeldChangeAnswer`, apps/api/src/projects/held-changes.ts). */
export interface HeldChangeAnswer {
  held: true;
  change_request: { cr_id: string; number: number; url: string };
  /** Why it waits; absent from an API before 2026-12-07. `code`: `automerge` or the code of the check a person decides. */
  reason?: { code: string; text: string };
  message: string;
}

/** Why a change held because its agent may not save it alone waits: the sentence the web and mobile cards show. */
export const HELD_FOR_AUTOMERGE_TEXT = 'The agent may not apply config changes on its own.';

/**
 * Why a held config change request waits, from its `metadata.held_change`
 * record: the sentence of the check that held it (`detail`), else the
 * automerge sentence. Null for a request that holds no config change.
 */
export function heldConfigReason(metadata: Record<string, unknown> | null | undefined): string | null {
  const record = metadata?.held_change;
  if (!record || typeof record !== 'object') return null;
  const { reason, detail } = record as { reason?: unknown; detail?: unknown };
  if (typeof detail === 'string' && detail.trim()) return detail.trim();
  if (reason === undefined || reason === 'automerge') return HELD_FOR_AUTOMERGE_TEXT;
  return `A check of this change needs a person (${String(reason)}).`;
}

/** The exit code of a held change: nothing changed, a person decides. */
export const HELD_CHANGE_EXIT = 3;

/** The held answer in a write's response body, or null. Only the full shape counts: another `held` field is not one. */
export function heldChangeOf(data: unknown): HeldChangeAnswer | null {
  if (!data || typeof data !== 'object') return null;
  const body = data as { held?: unknown; change_request?: unknown; message?: unknown };
  if (body.held !== true || typeof body.message !== 'string') return null;
  const cr = body.change_request as { cr_id?: unknown; number?: unknown; url?: unknown } | null | undefined;
  if (!cr || typeof cr !== 'object' || typeof cr.cr_id !== 'string' || typeof cr.number !== 'number' || typeof cr.url !== 'string') return null;
  return data as HeldChangeAnswer;
}

/** A write the API held for a person. Thrown by the API client; nothing was saved. */
export class HeldChangeError extends Error {
  readonly answer: HeldChangeAnswer;
  constructor(answer: HeldChangeAnswer) {
    super(answer.message);
    this.name = 'HeldChangeError';
    this.answer = answer;
  }
}

/** Throw {@link HeldChangeError} when a write's response body is a held answer. */
export function throwIfHeld(data: unknown): void {
  const held = heldChangeOf(data);
  if (held) throw new HeldChangeError(held);
}

/**
 * Print a held change and answer its exit code (3). With `--json`: the held
 * answer, as JSON, on stdout. Otherwise, on stdout: that nothing was saved,
 * the change request a person merges, and its page.
 */
export function reportHeldChange(answer: HeldChangeAnswer, argv: readonly string[] = process.argv): number {
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
    return HELD_CHANGE_EXIT;
  }
  // The API's answer: a number, a URL and why it waits, printed terminal-safe as any other API text.
  const number = terminalName(String(answer.change_request.number));
  const why = typeof answer.reason?.text === 'string' && answer.reason.text.trim() ? answer.reason.text.trim() : null;
  process.stdout.write(
    `${status.warn(`Nothing was saved yet. A person must merge change request #${number} to apply this change.`)}\n` +
      (why ? `  ${C.dim}Why:${C.reset} ${terminalText(why)}\n` : '') +
      `  ${C.dim}Review:${C.reset} ${terminalName(String(answer.change_request.url))}\n` +
      `  ${C.dim}Status:${C.reset} ${C.cyan}kortix cr show ${number}${C.reset}\n`,
  );
  return HELD_CHANGE_EXIT;
}
