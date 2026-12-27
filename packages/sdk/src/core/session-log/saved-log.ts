/**
 * How the device keeps a session's saved copy: the newest session-log page of its root thread
 * (`createSavedCopyStore`, key `<namespace>.log:<user>:<project>/<session>`). Every read
 * validates the page (`isSessionLogPage`). Internal: hosts call `createSavedCopyStore` and
 * `setSavedCopyStore`.
 */
import type { CopyCodec, StoredCopy } from '../session-sync/copy-store-types';
import { isSessionLogPage } from './guard';
import type { SessionLogPage } from './source';

/** A page worth painting: valid and not empty. */
const paintable = (page: SessionLogPage | null | undefined): page is SessionLogPage =>
  isSessionLogPage(page) && page.messages.length > 0;

/** Size the newest suffix once, without repeatedly encoding the messages it keeps. */
function fit(stored: StoredCopy<SessionLogPage>, maxChars: number): string | null {
  const { messages } = stored.e;
  const trimmed = { ...stored.e, has_more: true };
  let remaining = maxChars - JSON.stringify({ ...stored, e: { ...trimmed, messages: [] } }).length;
  let from = messages.length;
  while (from > 0) {
    const comma = from === messages.length ? 0 : 1;
    // Keeping the whole page may restore `false`, one character longer than `true`.
    const flag = from === 1 && !stored.e.has_more ? 1 : 0;
    remaining -= JSON.stringify(messages[from - 1]).length + comma + flag;
    if (remaining < 0) break;
    from--;
  }
  if (from === messages.length) return null;
  const text = JSON.stringify(from === 0 ? stored : { ...stored, e: { ...trimmed, messages: messages.slice(from) } });
  return text.length <= maxChars ? text : null;
}

export const SESSION_LOG_COPY: CopyCodec<SessionLogPage> = { paintable, fit };
