/**
 * A connector sync's result as the person who asked for it may read it.
 *
 * The sync parses the whole config, so an error can name an entry of any
 * file and quote it. With `path_access` on, the errors of the files closed to
 * the caller become one line that says a file holds an error, and an error of
 * the config as a whole (an import that does not resolve) says no more than
 * that. An error of a connector itself (its tools did not load) stays: whoever
 * syncs reads the connector list, which shows the same connector with the same
 * error, and it is redacted as there. Flag off, or a caller nothing is closed
 * to: every error, as before.
 */
import type { Actor } from '../iam/actor';
import { unreadConfigOf } from '../projects/surface';
import { safeConnectorLastError } from './connector-list';
import type { ReadableSync } from './router-contract';
import type { SyncResult } from './sync';

/** One line for every error of the files closed to the caller, under the slug of no entry. */
const CLOSED_ERRORS = { slug: '(config)', error: 'A config file that is not shared with you holds an error. A workspace admin sees it in the config issues.' };

export async function readableSync(sync: SyncResult, projectId: string, caller: () => Promise<Actor | null | undefined>): Promise<ReadableSync> {
  if (sync.errors.length === 0) return { ...sync, errors: [] };
  const actor = await caller();
  const unread = actor ? await unreadConfigOf(actor, projectId) : null;
  if (!unread) return { ...sync, errors: sync.errors.map(({ slug, error }) => ({ slug, error })) };
  const shown = sync.errors.flatMap(({ slug, error, file }) => {
    if (file !== undefined) return unread.file(file) ? [] : [{ slug, error }];
    return slug === '(manifest)' ? [] : [{ slug, error: safeConnectorLastError(error) ?? '' }];
  });
  return { ...sync, errors: shown.length < sync.errors.length ? [...shown, CLOSED_ERRORS] : shown };
}
