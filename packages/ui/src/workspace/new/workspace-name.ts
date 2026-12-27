/**
 * Client-side mirror of the name rules in `POST /v1/projects/provision`
 * (`apps/api/src/projects/routes/projects.ts`). The server stays authoritative — this
 * exists so a bad name is an inline field error instead of a network round-trip
 * that ends in a 400.
 *
 * Keep these two in lockstep. The API comment explains the cost of drifting: an
 * over-long name passes the charset check, provisions the upstream repo, then
 * dies on the DB insert, leaving an orphaned managed repo per retry.
 */

import { firstNameOf } from '../home/first-chat-name';

// Mirrored from apps/api/src/projects/lib/serializers.ts:570
export const WORKSPACE_NAME_MAX_LENGTH = 120;
export const WORKSPACE_NAME_PATTERN = /^[a-zA-Z0-9._ -]+$/;

const CHARSET_ERROR = 'Use only letters, numbers, spaces, hyphens, underscores or dots';

export type WorkspaceNameResult = { ok: true; name: string } | { ok: false; error: string };

export function validateWorkspaceName(raw: string): WorkspaceNameResult {
  const name = raw.trim();
  if (!name) return { ok: false, error: 'Name is required' };
  if (!WORKSPACE_NAME_PATTERN.test(name)) return { ok: false, error: CHARSET_ERROR };
  if (name.length > WORKSPACE_NAME_MAX_LENGTH) {
    return { ok: false, error: `Name must be ${WORKSPACE_NAME_MAX_LENGTH} characters or fewer` };
  }
  return { ok: true, name };
}

/**
 * The message a workspace-name field renders for `result`, or null.
 *
 * Every error but `required` reports itself live: it can exist only after the
 * user typed a character, and the form model (`isSubmittable`) already
 * disables submit the moment it exists — a disabled button with no visible
 * reason strands the user (KRTX-4627). `required` is also true before the
 * first keystroke, the normal state while typing a name, so it waits for the
 * field to be left once.
 */
export function workspaceNameMessage(
  result: WorkspaceNameResult,
  touched: boolean,
  t: (
    key: 'validation.nameRequired' | 'validation.nameCharacters' | 'validation.nameTooLong',
    vars?: { max: number },
  ) => string,
): string | null {
  if (result.ok) return null;
  if (result.error === 'Name is required') return touched ? t('validation.nameRequired') : null;
  if (result.error.startsWith('Name must be')) {
    return t('validation.nameTooLong', { max: WORKSPACE_NAME_MAX_LENGTH });
  }
  return t('validation.nameCharacters');
}

/**
 * The name a new workspace opens with (KRTX-5734): the owner's first name, so
 * the switcher and settings say whose workspace it is ("Ada workspace").
 *
 * The same privacy rule as the API's account default (`suggestAccountName`,
 * KRTX-1812): the profile name only, never the email or a part of it. Without
 * a usable name it is the neutral "My workspace". The first name is reduced to
 * the characters the API accepts (accents dropped: "Zoë" → "Zoe"), which is
 * also why there is no possessive "'s": the API refuses an apostrophe.
 */
export function suggestWorkspaceName(metadata?: Record<string, unknown>): string {
  const first = firstNameOf(metadata)
    .normalize('NFD')
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .slice(0, WORKSPACE_NAME_MAX_LENGTH - ' workspace'.length);
  if (!/[a-zA-Z0-9]/.test(first)) return 'My workspace';
  return `${first.charAt(0).toUpperCase()}${first.slice(1)} workspace`;
}
