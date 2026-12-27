/**
 * The one line the Browser panel shows above the live view: which fact wins, and when a
 * CAPTCHA stops being what the browser does now. The CAPTCHA input is the view of a
 * Platinum report (./captcha.ts captchaViewOf), built here by hand.
 */
import { describe, expect, test } from 'bun:test';
import { browserActivity } from './activity';
import type { CaptchaView } from './captcha';

const NOW = new Date('2026-12-05T12:00:00.000Z');
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1_000).toISOString();
const PAGE = { url: 'https://www.example.com/search?q=private', title: 'Example Domain', read_at: ago(0) };

function captcha(status: string, secondsAgo: number): CaptchaView {
  return { mode: 'auto', solved: 1, last: { type: 'turnstile', status, code: status === 'failed' ? 'solver_failed' : null, host: 'example.com', at: ago(secondsAgo) } };
}

const none = { handoff: null, request: null, captcha: null, page: null, now: NOW };

describe('the browser activity line', () => {
  test('a page the browser shows reads "On <host>", without www, path or query', () => {
    expect(browserActivity({ ...none, page: PAGE })).toEqual({ kind: 'page', text: 'On example.com', detail: 'example.com', at: PAGE.read_at });
  });

  test('a blank, internal or unparsable page is no line', () => {
    for (const url of ['about:blank', 'chrome://newtab/', 'data:text/html,hi', 'https://', '']) {
      expect(browserActivity({ ...none, page: { ...PAGE, url } })).toBeNull();
    }
    expect(browserActivity(none)).toBeNull();
  });

  test('a captcha in the last 60 s names its state: solving, solved (or passed), needs you', () => {
    expect(browserActivity({ ...none, page: PAGE, captcha: captcha('pending', 3) })).toEqual({
      kind: 'captcha_solving',
      text: 'Solving a captcha…',
      detail: null,
      at: ago(3),
    });
    expect(browserActivity({ ...none, page: PAGE, captcha: captcha('solved', 10) })).toMatchObject({ kind: 'captcha_solved', text: 'Captcha solved' });
    expect(browserActivity({ ...none, page: PAGE, captcha: captcha('passed', 10) })).toMatchObject({ kind: 'captcha_solved', text: 'Captcha solved' });
    expect(browserActivity({ ...none, page: PAGE, captcha: captcha('failed', 59) })).toMatchObject({ kind: 'captcha_failed', text: 'Captcha needs you' });
  });

  test('a captcha 60 s old or older, without a time, or of an unknown state gives the line back to the page', () => {
    expect(browserActivity({ ...none, page: PAGE, captcha: captcha('failed', 60) })).toMatchObject({ kind: 'page' });
    expect(browserActivity({ ...none, page: PAGE, captcha: captcha('pending', 600) })).toMatchObject({ kind: 'page' });
    const untimed = captcha('pending', 1);
    expect(browserActivity({ ...none, page: PAGE, captcha: { ...untimed, last: { ...untimed.last!, at: null } } })).toMatchObject({ kind: 'page' });
    expect(browserActivity({ ...none, page: PAGE, captcha: captcha('limit_reached', 1) })).toMatchObject({ kind: 'page' });
    expect(browserActivity({ ...none, page: PAGE, captcha: { mode: 'off', solved: 0, last: null } })).toMatchObject({ kind: 'page' });
  });

  test('the agent waiting for the person wins over a captcha and the page, and names its reason', () => {
    const handoff = { status: 'active' as const, started_at: ago(5) };
    const request = { reason: 'Solve the puzzle on the sign-in page', requested_at: ago(5) };
    expect(browserActivity({ ...none, page: PAGE, captcha: captcha('failed', 4), handoff, request })).toEqual({
      kind: 'waiting',
      text: 'Waiting for you: Solve the puzzle on the sign-in page',
      detail: 'Solve the puzzle on the sign-in page',
      at: ago(5),
    });
  });

  test('a person holding the browser without a request reads "You have control"; an ended handoff is no line', () => {
    expect(browserActivity({ ...none, page: PAGE, captcha: captcha('pending', 1), handoff: { status: 'active', started_at: ago(8) } })).toEqual({
      kind: 'control',
      text: 'You have control',
      detail: null,
      at: ago(8),
    });
    for (const status of ['done', 'failed', 'timeout'] as const) {
      expect(browserActivity({ ...none, page: PAGE, handoff: { status, started_at: ago(90) } })).toMatchObject({ kind: 'page' });
    }
  });
});
