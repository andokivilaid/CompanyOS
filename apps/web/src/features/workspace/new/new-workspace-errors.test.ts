import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ApiError } from '@kortix/sdk';
import { isRetryableError, messageFor } from '@kortix/ui/workspace/new/use-create-workspace';
import { uiSourcePath } from '@/test-utils/read-source';

// The form both create routes render (KRTX-5440).
const pageSource = readFileSync(join(import.meta.dir, 'workspace-create-form.tsx'), 'utf8');
const hookSource = readFileSync(uiSourcePath('workspace/new/use-create-workspace.ts'), 'utf8');

/**
 * Comments stripped, same convention as `new-workspace-page.test.ts` and
 * `advanced-fields.test.ts`. Both files' doc comments already discuss retry,
 * 502/503, and `messageFor` in prose — a raw `source.toContain(...)` /
 * `not.toContain(...)` check would risk matching (or missing) the comment
 * rather than the actual code.
 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const hook = stripComments(hookSource);

describe('/new failure states: pre-existing coverage (regression pin)', () => {
  // Raw source (comments intact) on purpose for this block, matching the
  // brief's own draft: these are simple positive pins on documented facts —
  // e.g. `PROVISION_IN_FLIGHT_CODE`'s own doc comment names the literal
  // `409 provision_in_flight` code it wraps — not JSX-structure checks, so a
  // match landing in a comment is still real evidence the fact is documented
  // where a future reader would find it. Comments are stripped further down,
  // where new assertions need positional precision this task's own new doc
  // comments would otherwise satisfy by accident.
  test('a 403 names the missing permission rather than saying "failed"', () => {
    expect(hookSource).toContain('owner or admin access');
  });

  test('a 409 in-flight is retried with backoff, not surfaced as an error', () => {
    expect(hookSource).toContain('provision_in_flight');
    expect(hookSource).toContain('RETRY_DELAY_MS');
  });

  test('the page renders the error region', () => {
    expect(pageSource).toContain('role="alert"');
  });

  test('the form is re-enabled after a failure so the user can edit and resubmit', () => {
    expect(pageSource).toContain("status === 'creating'");
  });
});

// The retry control itself (inside the create error alert, muted, enabled,
// resending the failed request with its idempotency key, absent for a 503) is
// checked on the rendered form in `workspace-create-form.test.tsx`.
test('Back to projects is the shared back pill in the account top bar', () => {
  const bar = readFileSync(join(import.meta.dir, '../account-top-bar.tsx'), 'utf8');
  expect(bar).toContain('backPillClass(');
});

describe('/new failure states: 503 gets its own message and no retry', () => {
  test('the hook reuses isManagedGitUnavailableError instead of writing a second detector', () => {
    expect(hook).toContain('isManagedGitUnavailableError');
    // Paired negative: the 503-detection string itself lives ONLY in
    // provision-errors.ts. If this file duplicated it, the two checks
    // could silently drift apart.
    expect(hook).not.toContain('is not configured on this server');
  });

  // KRTX-1754: a 502/503 that carries the API's real reason shows it — the
  // API's own middleware preserves the body across its 502→503 rewrite, and
  // the stream route carries the reason in-band. The generic retry line is
  // for the reason-less shapes only (see the two placeholder tests below).
  test('messageFor gives a 502 with a server reason the reason, not the generic', () => {
    expect(messageFor(new ApiError('Bad Gateway', { status: 502 }))).toBe('Bad Gateway');
  });

  test('messageFor keeps the generic retry hint when the 502 body was lost (a proxy replaced it)', () => {
    expect(messageFor(new ApiError('Provision failed: HTTP 503', { status: 503 }))).toBe(
      'Could not create the workspace. Try again.',
    );
  });

  test('messageFor gives 503 a distinct message that never tells the user to retry', () => {
    const msg = messageFor(
      new ApiError('Managed git is not configured on this server', { status: 503 }),
    );
    expect(msg).not.toBe('Could not create the workspace. Try again.');
    expect(msg).not.toContain('Try again');
    expect(msg).toContain("isn't set up on this server");
  });

  test('isRetryableError is false for the managed-git-unavailable 503, true for a 502', () => {
    expect(isRetryableError(new ApiError('Bad Gateway', { status: 502 }))).toBe(true);
    expect(
      isRetryableError(
        new ApiError('Managed git is not configured on this server', { status: 503 }),
      ),
    ).toBe(false);
  });

  test('isRetryableError is true for an ordinary network error — an unrecognized failure defaults to retryable', () => {
    expect(isRetryableError(new Error('network error'))).toBe(true);
  });
});

/**
 * Fix round 1 finding: `isRetryableError`'s first version was a negation of
 * ONE special case (`!isManagedGitUnavailableError(error)`), which meant a
 * 400 evaluated `true` — offering a retry that resends `lastState`
 * completely unedited into a deterministic validation failure. It would
 * fail identically on every click; only editing the name (through the
 * primary submit) can help. Nothing in the suite above exercised a 400
 * through `isRetryableError` at all — that gap is why it slipped.
 */
describe('isRetryableError: classification by what can actually change, not "everything except 503"', () => {
  test('a 400 is NOT retryable — retry() would resend the exact payload that just failed validation', () => {
    expect(isRetryableError(new ApiError('Name must be 1-64 characters', { status: 400 }))).toBe(
      false,
    );
  });

  test('a 403 IS retryable — role/account membership is external state that can change before a later click', () => {
    expect(isRetryableError(new ApiError('Owner or admin role required', { status: 403 }))).toBe(
      true,
    );
  });
});

describe('/new failure states: a legacy plan-cap error (dev, 2026-09-17)', () => {
  // An older API answers 403 `project_limit_reached`; the current one answers
  // 409 `workspace_has_project`. The page shows the server text and no retry.
  test('messageFor keeps the server text for the cap — it already says what to do', () => {
    expect(
      messageFor(
        new ApiError(
          'Free accounts are limited to 1 project. Upgrade to a paid plan to create more.',
          { status: 403, code: 'project_limit_reached' },
        ),
      ),
    ).toBe('Free accounts are limited to 1 project. Upgrade to a paid plan to create more.');
  });

  test('the cap is not retryable: Try again would resend the same refused create', () => {
    expect(
      isRetryableError(
        new ApiError('Free accounts are limited to 1 project.', {
          status: 403,
          code: 'project_limit_reached',
        }),
      ),
    ).toBe(false);
  });
});
