/** Who wrote a commit, as Kortix shows it: the member with that confirmed email or GitHub account, else "GitHub". */
import type { ConfigAuthor } from '@kortix/api-contract';
import { workspaceMembersAmong, accountMembersByCommitIdentity } from '../../iam/membership-read';
import { EXPORT_EMAIL } from '../config-git-export/writer';
import { resolveUserIdentities } from '../lib/user-identity';
import type { Landing } from './git';

export const GITHUB_AUTHOR: ConfigAuthor = { kind: 'system', id: 'github', label: 'GitHub' };
const KORTIX_AUTHOR: ConfigAuthor = { kind: 'system', id: null, label: 'Kortix' };

/** `<id>+<login>@users.noreply.github.com`: the address GitHub commits with when a person hides their own. */
const NOREPLY = /^(?:\d+\+)?([a-z0-9-]+)@users\.noreply\.github\.com$/;

/**
 * The author of each commit by its sha. Git checks no email, so whoever may
 * push may name anyone: the author is shown, and decides nothing.
 */
export async function landingAuthors(accountId: string, projectId: string, landings: Iterable<Landing>): Promise<Map<string, ConfigAuthor>> {
  const bySha = new Map([...landings].map((landing) => [landing.sha, landing.email.trim().toLowerCase()]));
  const emails = [...new Set(bySha.values())].filter((email) => email && email !== EXPORT_EMAIL);
  const logins = emails.flatMap((email) => NOREPLY.exec(email)?.[1] ?? []);
  const members = emails.length ? await accountMembersByCommitIdentity(accountId, emails, logins) : [];
  const here = new Set((await workspaceMembersAmong(accountId, projectId, [...new Set(members.map((m) => m.user_id))])).map((m) => m.user_id));
  const identities = await resolveUserIdentities([...here]);
  const userOf = new Map(members.filter((m) => here.has(m.user_id)).map((m) => [`${m.kind}:${m.value}`, m.user_id]));
  const authors = new Map<string, ConfigAuthor>();
  for (const [sha, email] of bySha) {
    const login = NOREPLY.exec(email)?.[1];
    const userId = userOf.get(`email:${email}`) ?? (login ? userOf.get(`login:${login}`) : undefined);
    const identity = userId ? identities.get(userId) : undefined;
    const label = identity?.displayName?.trim() || (identity?.email ?? '').split('@')[0];
    authors.set(sha, userId ? { kind: 'person', id: userId, label: label || userId } : email === EXPORT_EMAIL ? KORTIX_AUTHOR : GITHUB_AUTHOR);
  }
  return authors;
}
