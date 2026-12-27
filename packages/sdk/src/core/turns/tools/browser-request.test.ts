import { describe, expect, test } from 'bun:test';
import { toolCallBrowserRequest } from './browser-request';

const ID = 'hnd_01JZZZZZZZZZZZZZZZZZZZZZZZ';
const bash = (command: string, extra: Record<string, unknown> = {}) => ({ name: 'bash', input: { command }, status: 'running' as const, ...extra });
const done = (command: string, text: string, exit = 0) =>
  bash(command, { status: 'complete' as const, result: { content: [{ type: 'text' as const, text }], is_error: false, exit_code: exit } });

describe('toolCallBrowserRequest', () => {
  const command = `kortix connectors call kortix-browser request_human '{"reason":"Sign in to Example"}'`;

  test('a call that asked: the reason from the command and the request id from its answer', () => {
    expect(toolCallBrowserRequest(done(command, JSON.stringify({ status: 'waiting', request_id: ID }, null, 2)))).toEqual({ reason: 'Sign in to Example', requestId: ID });
  });

  test('still running: the card waits for the id', () => {
    expect(toolCallBrowserRequest(bash(command))).toEqual({ reason: 'Sign in to Example', requestId: null });
  });

  test('the installed slug, flags before the JSON, and a reason only the answer shows', () => {
    expect(toolCallBrowserRequest(bash(`cd /tmp && kortix connectors call kortix_browser request_human --account "Ex (a)" '{"reason":"Solve the captcha"}'`))).toEqual({
      reason: 'Solve the captcha',
      requestId: null,
    });
    const fromFile = 'kortix connectors call kortix-browser request_human "$(cat args.json)"';
    expect(toolCallBrowserRequest(done(fromFile, `{"request_id":"${ID}","reason":"Approve the payment"}`))).toEqual({ reason: 'Approve the payment', requestId: ID });
  });

  test('a call that failed asked nothing, and any other call is none', () => {
    expect(toolCallBrowserRequest(done(command, 'session_browser_none: This session has no browser open.', 1))).toBeNull();
    expect(toolCallBrowserRequest({ ...bash(command), status: 'error' as const })).toBeNull();
    expect(toolCallBrowserRequest(bash('kortix connectors call kortix-browser open --secrets-to /tmp/b.json'))).toBeNull();
    expect(toolCallBrowserRequest(bash('echo "kortix connectors call kortix-browser request_human"'))).toBeNull();
    expect(toolCallBrowserRequest(bash('kortix connectors call github request_human'))).toBeNull();
    expect(toolCallBrowserRequest({ name: 'read', input: { path: 'request_human' }, status: 'complete' as const })).toBeNull();
  });

  test('a long command of blank lines is read in linear time, and a call after it is still found', () => {
    // CodeQL js/polynomial-redos: a run of newlines made each start position rescan the rest (1.1 s at 20 000).
    const blank = '\n'.repeat(40_000);
    const started = performance.now();
    expect(toolCallBrowserRequest(bash(`${blank}echo request_human`))).toBeNull();
    expect(performance.now() - started).toBeLessThan(150);
    expect(toolCallBrowserRequest(bash(`${blank}${command}`))).toEqual({ reason: 'Sign in to Example', requestId: null });
  });
});
