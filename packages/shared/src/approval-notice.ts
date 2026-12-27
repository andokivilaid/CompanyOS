import { parseBotSender } from './bot-chat-markers';

/**
 * What a decided connector approval tells its session, as a prompt. The API
 * writes it (`approvalResumeText`, `heldRunResumeText`) for the agent, with the
 * call's arguments and the app's raw answer; a client reads it back
 * (`parseApprovalNotice`) to draw one status row, not a turn the person typed.
 * `apps/api/src/connectors/approval-notice-text.test.ts` holds the two together.
 */

/**
 * `approved`: a person said yes and the call has not run. `succeeded`, `failed`:
 * it ran. `unknown`: it may have run. `not_run`: approved, then refused before
 * it ran.
 */
export type ApprovalNoticeState = 'approved' | 'denied' | 'succeeded' | 'failed' | 'unknown' | 'not_run';

/** Why a call failed or did not run, when the text says so in a way a client can word itself. */
export type ApprovalNoticeReason =
  | 'permission'
  | 'sign_in'
  | 'rate_limited'
  | 'timeout'
  | 'unavailable'
  | 'app_error'
  | 'content_changed'
  | 'expired';

export interface ApprovalNotice {
  state: ApprovalNoticeState;
  /** The connector tool path, e.g. `gmail.create_filter`. */
  action: string;
  reason: ApprovalNoticeReason | null;
  /** The app's own error when it is a sentence a person can read; never a response body. */
  message: string | null;
  /** What the approver wrote with the decision. */
  note: string | null;
}

/**
 * The exact sentences the API writes, so a person's own words never match.
 * `approved — continue` and `denied. Message from` are the wordings of older transcripts.
 */
const HEAD =
  /^Your (?:pending approval to run ([^\s.]+\.\S+) was approved(?:\. It has not run yet: [^\n]{0,300}? minutes after the decision\.| — continue\.)|request to run ([^\s.]+\.\S+) was denied(?: — continue without it)?\.|approved call ([^\s.]+\.\S+) (ran once\. Do not repeat it\.|ran, but failed: |may have run: Kortix lost track of it\. Check its effect before you repeat it\.|did not run: ))/;
/** What ends an error, for the agent. */
const ERROR_END = ['. Check its effect before you repeat it.', '. Repeat the call to ask for approval again.', ' Do not repeat the call.'];
const NOTE = 'Message from the approver:\n';
/** Opens the line that tells an agent serving several chat threads where to answer (the Slack approval card writes it). */
export const APPROVAL_THREAD_LEAD = 'This session may serve several threads.';
/** All that may follow: one line on the call it is about, then its result, a note or the chat thread to answer in. Anything else is a person's text. */
const AFTER = new RegExp(`^\\s*(?:This session asked for it[^\n]*(?:\n\\s*|$))?(?:$|Result:\n|${NOTE}|${APPROVAL_THREAD_LEAD})`);

/**
 * The first match names the failure, the most specific first: a rate limit and
 * a rejected sign-in both can come as a 403 or say "access denied", and an
 * expired sign-in can say "timed out". A wrapped answer can carry an outer 502
 * around the app's own 403, so an `upstream_5xx` counts only without a body.
 */
const FAILURES: ReadonlyArray<[RegExp, ApprovalNoticeReason]> = [
  [/^upstream_timeout\b|^upstream_504$/i, 'timeout'],
  [/^composio_upstream_unavailable\b|^upstream_5\d\d$|\bservice unavailable\b/i, 'unavailable'],
  [/\bupstream_429\b|\btoo many requests\b|(?:\b|_)rate[_ ]limit|ratelimit/i, 'rate_limited'],
  [/^credential_rejected\b|\bupstream_401\b|\bunauthori[sz]ed\b|\bunauthenticated\b|\binvalid_grant\b/i, 'sign_in'],
  [/\bupstream_403\b|\bforbidden\b|\binsufficient[^.]{0,40}(?:scope|permission)|\b(?:permission|access)[_ ]denied\b|\bmissing_scope\b/i, 'permission'],
  [/\btimed out\b/i, 'timeout'],
];

/** The error as a sentence, without the code in front of it; null for a code, a URL or a piece of a response body. */
function readable(error: string): string | null {
  const text = error.replace(/^[a-z]+(?:_[a-z]+)+: /, '');
  return text.length <= 200 && /\s/.test(text) && !/[{}[\]<>\\]|:\/\/|\bupstream_|^unknown error$/.test(text) ? text : null;
}

/** The approval outcome a prompt carries, or undefined for any other text. Linear time. */
export function parseApprovalNotice(rawText: string | null | undefined): ApprovalNotice | undefined {
  // An agent chat stamps the approver's sender line in front.
  const text = parseBotSender(rawText?.trimStart() ?? '').body;
  const head = HEAD.exec(text);
  if (!head) return undefined;
  const [whole, approved, denied, ran, outcome] = head;
  const action = (approved ?? denied ?? ran)!;
  let rest = text.slice(whole.length);
  let error = '';
  const failed = outcome === 'ran, but failed: ';
  if (failed || outcome === 'did not run: ') {
    const end = ERROR_END.find((tail) => rest.includes(tail));
    if (!end) return undefined;
    const at = rest.indexOf(end);
    error = rest.slice(0, at).trim();
    rest = rest.slice(at + end.length);
  }
  if (!AFTER.test(rest)) return undefined;
  const notice: ApprovalNotice = { state: 'succeeded', action, reason: null, message: null, note: null };
  if (!outcome) {
    // Only a decision carries a note: in a run's result the same words would be the app's.
    const at = rest.indexOf(NOTE);
    return { ...notice, state: approved ? 'approved' : 'denied', note: (at >= 0 && rest.slice(at + NOTE.length).trim()) || null };
  }
  if (outcome.startsWith('ran once')) return notice;
  if (outcome.startsWith('may have run')) return { ...notice, state: 'unknown' };
  if (failed) {
    const reason = FAILURES.find(([pattern]) => pattern.test(error))?.[1] ?? null;
    const message = reason ? null : readable(error);
    return { ...notice, state: 'failed', reason: reason ?? (message ? null : 'app_error'), message };
  }
  const reason = error.startsWith('the content changed after approval') ? 'content_changed' : error === 'run_window_passed' ? 'expired' : null;
  return { ...notice, state: 'not_run', reason, message: reason ? null : readable(error) };
}
