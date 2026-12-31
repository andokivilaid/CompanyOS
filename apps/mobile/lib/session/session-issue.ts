/**
 * What stops a session, in the reader's terms. The connect loop and the thread
 * name an issue; `SessionIssueCard` says it in plain words (`sessionIssue.*` in
 * the locales). The technical cause (`detail`) goes to the log, never on screen.
 */
export type SessionIssue =
  /** The request never reached Kortix. */
  | 'offline'
  /** The session could not open. */
  | 'start'
  /** It did not open in time. */
  | 'slow'
  /** It stopped, and can go on. */
  | 'stopped'
  /** Its computer is gone: it goes on from the last saved point. */
  | 'lost'
  /** The project's repository could not be opened. */
  | 'repository'
  /** Deleted, or no longer shared with the reader. */
  | 'missing'
  /** The sign-in expired. */
  | 'signedOut'
  /** An open session stopped answering. */
  | 'dropped';

export interface SessionConnectError {
  issue: SessionIssue;
  /** The raw cause, for the log only. */
  detail?: string;
}

/** The start failed because of the repository: the one cause the reader can fix. */
export function startIssue(failure: { category?: string | null } | null | undefined): SessionIssue {
  return /^(git|repo)/.test(failure?.category ?? '') ? 'repository' : 'start';
}

/** An HTTP refusal of `/start`. */
export function requestIssue(status: number): SessionIssue {
  return status === 403 || status === 404 || status === 410 ? 'missing' : 'start';
}

// ─── A reply that failed ─────────────────────────────────────────────────────

/** Why the model did not answer, in the reader's terms (`turnProblem.*` in the locales). */
export type TurnProblem = 'busy' | 'account' | 'tooLong' | 'cutOff' | 'blocked' | 'connection' | 'model' | 'other';

const PROBLEMS: readonly (readonly [TurnProblem, RegExp])[] = [
  ['cutOff', /output.?(length|limit)/i],
  ['blocked', /content.?filter/i],
  ['tooLong', /context.{0,12}(length|window|limit)|prompt is too long|maximum.{0,20}tokens|too many tokens/i],
  ['account', /\b401\b|invalid.{0,8}(api.?key|token|x-api-key)|unauthori[sz]ed|authentication|api key|token.{0,12}expired|sign-?in.{0,12}expired|reconnect.{0,20}(account|chatgpt|claude)/i],
  ['model', /model.{0,40}(not found|not exist|not available|unavailable|unsupported|not supported)|unknown model|no such model/i],
  ['busy', /\b(429|529|503)\b|rate.?limit|overloaded|too many requests|over capacity|usage limit|quota/i],
  ['connection', /timed? ?out|timeout|econn|enotfound|socket|network|fetch failed|connection|\b(502|504)\b|stream (ended|closed)/i],
];

export function turnProblem(text: string): TurnProblem {
  return PROBLEMS.find(([, pattern]) => pattern.test(text))?.[0] ?? 'other';
}

/** The problem's own words always stand: the cause's text is a provider's term ("content_filter"), or repeats the advice. */
export function saysItself(problem: TurnProblem): boolean {
  return problem === 'cutOff' || problem === 'blocked';
}

/** A sentence written for people, that can be shown as it is. */
export function readsAsProse(text: string): boolean {
  const line = text.trim();
  return (
    line.length > 0 &&
    line.length <= 180 &&
    /^[A-Z]/.test(line) &&
    /\s/.test(line) &&
    !/[{}<>[\]`=\\]|https?:|::|\bat \w+[.(]|\w*(Error|Exception)\b|\b[A-Z0-9]+_[A-Z0-9_]+\b|\b[45]\d\d\b|_/.test(line)
  );
}

/** The text when it reads as a sentence for people, else null: the caller's own words stand in. */
export function plainMessage(text: string | null | undefined): string | null {
  return text && readsAsProse(text) ? text : null;
}
