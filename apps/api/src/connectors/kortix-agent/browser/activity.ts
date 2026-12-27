/**
 * What the session's browser is doing now, in one line: the Browser panel shows it above the
 * live view, and the agent's `status` carries it. It is derived from what the view already
 * reads, in this order: a person holds the browser (the agent asked for them, or they took
 * it), a CAPTCHA met in the last 60 s, then the page the browser shows.
 */
import type { CaptchaView } from './captcha';
import type { BrowserPage, Handoff } from './platinum';

export type BrowserActivityKind = 'waiting' | 'control' | 'captcha_solving' | 'captcha_solved' | 'captcha_failed' | 'page';

export interface BrowserActivity {
  kind: BrowserActivityKind;
  /** The line in English, e.g. "On example.com". A client with its own catalog builds it from `kind` and `detail`. */
  text: string;
  /** The line's variable part: the agent's reason (`waiting`) or the page's host (`page`); null otherwise. */
  detail: string | null;
  /** When it began (ISO): the request or the handoff, the challenge, or the read of the page. */
  at: string;
}

/** A challenge older than this is no longer what the browser does now. */
export const CAPTCHA_RECENT_MS = 60_000;

const CAPTCHA_LINES: Record<string, { kind: BrowserActivityKind; text: string }> = {
  pending: { kind: 'captcha_solving', text: 'Solving a captcha…' },
  solved: { kind: 'captcha_solved', text: 'Captcha solved' },
  passed: { kind: 'captcha_solved', text: 'Captcha solved' },
  failed: { kind: 'captcha_failed', text: 'Captcha needs you' },
};

export function browserActivity(input: {
  handoff: Pick<Handoff, 'status' | 'started_at'> | null;
  /** The agent's open request for the person (`request_human`), only while its handoff is active. */
  request: { reason: string; requested_at: string } | null;
  captcha: CaptchaView | null;
  page: BrowserPage | null;
  now: Date;
}): BrowserActivity | null {
  if (input.request) {
    return { kind: 'waiting', text: `Waiting for you: ${input.request.reason}`, detail: input.request.reason, at: input.request.requested_at };
  }
  if (input.handoff?.status === 'active') return { kind: 'control', text: 'You have control', detail: null, at: input.handoff.started_at };
  const last = input.captcha?.last;
  const line = last ? CAPTCHA_LINES[last.status] : undefined;
  const at = last?.at ? Date.parse(last.at) : Number.NaN;
  if (line && input.now.getTime() - at < CAPTCHA_RECENT_MS) return { ...line, detail: null, at: new Date(at).toISOString() };
  const host = hostOf(input.page?.url);
  if (host && input.page) return { kind: 'page', text: `On ${host}`, detail: host, at: input.page.read_at };
  return null;
}

/** The host a person recognizes: http(s) only, without `www.`; null for a blank or internal page. */
function hostOf(url: string | undefined): string | null {
  if (!url || !/^https?:/i.test(url)) return null;
  try {
    return new URL(url).hostname.replace(/^www\./i, '') || null;
  } catch {
    return null;
  }
}
