/**
 * CAPTCHA solving in every Kortix browser: Platinum solves inside the browser
 * when it is created with `captcha: {solve: "auto"}` (granted per Platinum org;
 * ./platinum.ts createBrowser drops the field when Platinum refuses it, and
 * remembers a not-granted refusal for at most a minute, forgotten as soon as a
 * create answer shows captcha auto). Platinum caps the solves per browser
 * and per org; Kortix keeps no count of its own. The agent never touches a
 * captcha: it reads the state here, as text, waits for the solve before it
 * submits what the captcha guards (`wait_captcha`, {@link waitForCaptcha}),
 * and asks its person (`request_human`) when the browser does not solve it.
 */
import * as platinum from './platinum';

type CaptchaReport = platinum.CaptchaReport;

/** What the agent tells its person when captcha solving is off: the workspace, not the browser, has it off. */
const CAPTCHA_OFF_LINE = "Captcha solving isn't on for this workspace yet, so it's over to you: tick the box on the card and press Done.";

/** Solves one browser may use: Platinum's per-browser cap, asked for at create. */
const BROWSER_CAPTCHA_SOLVES = 25;

/** The create field every Kortix browser sends. */
export const CAPTCHA_CREATE_FIELD: Readonly<Record<string, unknown>> = Object.freeze({
  captcha: Object.freeze({ solve: 'auto', max_solves: BROWSER_CAPTCHA_SOLVES }),
});

/**
 * The latest challenge as the agent acts on it: `solving` (Platinum is solving it: a submit now is
 * refused by the site and costs a second solve), `solved` (solved, or passed by waiting: submit),
 * `failed` (ask the person), `none` (no challenge met yet).
 */
export type CaptchaState = 'solving' | 'solved' | 'failed' | 'none';

export function captchaStateOf(last: CaptchaView['last']): CaptchaState {
  if (!last) return 'none';
  if (last.status === 'pending') return 'solving';
  if (last.status === 'failed') return 'failed';
  return 'solved';
}

export interface CaptchaView {
  /** `auto`: the browser solves CAPTCHAs itself. `off`: it does not (Platinum refused, or has no solving); the person is asked. */
  mode: 'auto' | 'off';
  /** What this browser solved (Platinum's report). */
  solved: number;
  /** The latest challenge the browser met: its type and `solved`, `passed`, `pending` or `failed` (with its code). */
  last: platinum.CaptchaReport['last'];
}

/**
 * The browser's CAPTCHA state, read from Platinum. `reportCall`: the browser's captcha report, already asked
 * for while the browser itself was read (a status reads both at once); it is used only when the browser
 * has captcha auto.
 */
export async function captchaViewOf(
  browser: Pick<platinum.PlatinumBrowser, 'id' | 'captcha'>,
  reportCall?: Promise<platinum.CaptchaReport | null>,
): Promise<CaptchaView> {
  if (browser.captcha?.solve !== 'auto') return { mode: 'off', solved: 0, last: null };
  const report = await (reportCall ?? platinum.captchaReport(browser.id));
  return { mode: 'auto', solved: report?.solved ?? 0, last: report?.last ?? null };
}

/**
 * The CAPTCHA fields of the connector's `open` and `status` answers: what the agent reads, as text
 * (it cannot see the page's images). Nothing while the session has no running browser.
 */
/**
 * What the agent does with captcha auto. A solve puts its answer into the page and leaves the widget
 * as it looks (the box unticked, a picture grid open if the agent clicked it): an agent that waits
 * for the captcha to disappear waits forever, and one that clicks the box opens the grid. Dev,
 * 2026-12-07: both runs of the reCAPTCHA demo were solved and still handed to the person; without
 * the click, Submit answered "Verification Success". A submit made while the solve runs (10 to 30 s)
 * goes out without its answer: the site refuses it and shows a new captcha, a second billed solve and
 * 20 to 40 s (2 of 3 runs, dev 2026-12-07). So the agent submits only once `wait_captcha` answers solved.
 */
const WAIT_LINE = '`kortix connectors call kortix-browser wait_captcha`';
function autoNote(last: CaptchaView['last']): string {
  const base = `The browser solves captchas itself, billed per solve. Never click a captcha, its box or its pictures. Before you submit the form or press the button a captcha guards, run ${WAIT_LINE} and submit only once it answers captcha_state solved (a solved captcha can still look unticked); a submit before that is refused and costs a second solve.`;
  const state = captchaStateOf(last);
  if (state === 'solving') return `${base} It is solving one now (10 to 30 s): run wait_captcha, then submit.`;
  if (state === 'failed') return `${base} The latest one failed${last?.code ? ` (${last.code})` : ''}: call request_human.`;
  if (state === 'solved') return `${base} The latest one is solved: submit now.`;
  return base;
}

export function captchaForAgent(view: CaptchaView | null): Record<string, unknown> {
  if (!view) return {};
  return {
    captcha: view.mode,
    captcha_note:
      view.mode === 'auto'
        ? autoNote(view.last)
        : `Captcha solving is not on for this workspace, and a captcha is never yours to solve: call request_human at once and tell the person, in one line: "${CAPTCHA_OFF_LINE}"`,
    ...(view.mode === 'auto' ? { captcha_state: captchaStateOf(view.last) } : {}),
    ...(view.last ? { captcha_last: { type: view.last.type, status: view.last.status, ...(view.last.code ? { code: view.last.code } : {}) } } : {}),
  };
}

/** How long `wait_captcha` waits at most: below the connector gateway's 60 s call deadline. */
export const CAPTCHA_WAIT_MAX_MS = 45_000;
/** A challenge the browser has not met yet when the wait starts (the page just loaded): how long it may take to show up. */
export const CAPTCHA_APPEAR_MS = 4_000;
/** A challenge that ended this recently is the one on the page: no wait for a new one. */
const CAPTCHA_RECENT_MS = 15_000;
const CAPTCHA_POLL_MS = 1_000;

export interface CaptchaWait {
  view: CaptchaView;
  state: CaptchaState;
  waitedMs: number;
  /** The wait ended at its deadline with the solve still running. */
  timedOut: boolean;
}

/**
 * Wait until the browser's latest challenge is no longer being solved (`wait_captcha`). The page may
 * show a captcha the browser has not met yet (it meets one about 1.5 s after the page loads), so a
 * wait that starts with no challenge, or with one that ended well before the wait, gives a new one
 * {@link CAPTCHA_APPEAR_MS} to show up. `read`: the browser's report (null: none, keep the last view).
 */
export async function waitForCaptcha(
  read: () => Promise<CaptchaReport | null>,
  opts: { timeoutMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<CaptchaWait> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = Math.max(0, Math.min(CAPTCHA_WAIT_MAX_MS, opts.timeoutMs ?? CAPTCHA_WAIT_MAX_MS));
  const started = now();
  let view: CaptchaView = { mode: 'auto', solved: 0, last: null };
  for (;;) {
    const report = await read();
    if (report) view = { mode: 'auto', solved: report.solved, last: report.last };
    const state = captchaStateOf(view.last);
    const waitedMs = now() - started;
    const endedAt = view.last?.at ? Date.parse(view.last.at) : Number.NaN;
    const current = state !== 'none' && Number.isFinite(endedAt) && endedAt >= started - CAPTCHA_RECENT_MS;
    const settled = state === 'solved' || state === 'failed';
    if (settled && (current || waitedMs >= CAPTCHA_APPEAR_MS)) return { view, state, waitedMs, timedOut: false };
    if (state === 'none' && waitedMs >= CAPTCHA_APPEAR_MS) return { view, state, waitedMs, timedOut: false };
    if (waitedMs + CAPTCHA_POLL_MS > timeoutMs) return { view, state, waitedMs, timedOut: state === 'solving' };
    await sleep(CAPTCHA_POLL_MS);
  }
}
