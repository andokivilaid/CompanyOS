import { type EmailInboxAccount, emailOwnKeyForAccount } from '../install-store';
import { ResendEmailApiError, deleteResendInbox, resolveEmailApiKey } from '../resend-email-api';

/**
 * Remove on Resend what Kortix created for one inbox account: the inbox when
 * Kortix made it (managed, or with the account's own key). An inbox the
 * person attached by id is only unlinked, never deleted. Both own-key and
 * managed webhooks stay: they are shared across projects, and this database
 * cannot prove that another environment no longer uses them. Resend's
 * 404 counts as done; any other failure throws, so the caller keeps the
 * account instead of leaking a paid inbox silently.
 */
export async function deleteEmailInbox(account: EmailInboxAccount): Promise<void> {
  const ownKey = await emailOwnKeyForAccount(account);
  if (account.createdByKortix) {
    const apiKey = resolveEmailApiKey(ownKey);
    if (!apiKey) {
      throw new ResendEmailApiError({ message: 'No Resend key can delete this inbox', status: 503, body: null, path: '/inboxes' });
    }
    await deleteResendInbox(apiKey, account.inboxId);
  }
}
