import {
  isAccountGraduatedSection,
  isProjectGraduatedSection,
  legacySectionRedirect,
  resolveOverlayTab,
} from '@kortix/ui/customize/settings/settings-tabs';
import { settingsSectionForOverlayTab, settingsSectionHref } from '@kortix/ui/workspace/admin/simple-settings';

/** The person's own panes that open with no workspace at all. */
export type AccountOnlyTab = 'profile' | 'security';

export type SettingsDoorDecision =
  /** Go to this address. */
  | { kind: 'go'; href: string }
  /** No workspace to open settings in: the account itself, on its own page. */
  | { kind: 'account'; tab: AccountOnlyTab }
  /** Pairing a computer names the workspace it starts from: ask which. */
  | { kind: 'choose-computer' };

/**
 * Where `/settings[/<segment>]` goes. There is one settings page, and it is a
 * workspace's (`/workspaces/<id>/settings/<page>`), so the short address, which
 * emails, the CLI and the API print, picks a workspace and forwards.
 *
 * - The workspace this browser had open last, else the most recent one. The
 *   personal pages are the same in each.
 * - A segment that names a workspace's own page (`secrets`, `computers`) or a
 *   computer to pair never guesses between several workspaces.
 * - An account section (`billing`, `tokens`, `audit`) goes through the account
 *   router, which picks a workspace of that account.
 */
export function settingsDoor({
  segment,
  rememberedId,
  workspaceIds,
  accountId,
}: {
  segment: string | undefined;
  /** The workspace this browser had open last. */
  rememberedId: string | null;
  /** The workspaces that open now, most recently opened first. */
  workspaceIds: readonly string[];
  accountId: string | undefined;
}): SettingsDoorDecision {
  if (isAccountGraduatedSection(segment)) {
    const href = accountId ? legacySectionRedirect('', segment, accountId) : null;
    return { kind: 'go', href: href ?? '/workspaces' };
  }

  const remembered = rememberedId && workspaceIds.includes(rememberedId) ? rememberedId : null;
  const certain = remembered ?? (workspaceIds.length === 1 ? workspaceIds[0]! : null);
  const tab = resolveOverlayTab(segment);

  if (tab === 'computer' && !certain) return { kind: 'choose-computer' };
  if (!tab && isProjectGraduatedSection(segment)) {
    const href = certain ? legacySectionRedirect(certain, segment) : null;
    return { kind: 'go', href: href ?? '/workspaces' };
  }

  const workspaceId = certain ?? workspaceIds[0];
  if (workspaceId) return { kind: 'go', href: settingsSectionHref(workspaceId, settingsSectionForOverlayTab(tab)) };
  // Profile, two-factor and account deletion must stay reachable without a workspace.
  if (!tab || tab === 'profile' || tab === 'security') return { kind: 'account', tab: tab === 'security' ? tab : 'profile' };
  return { kind: 'go', href: '/workspaces' };
}

/** `href` carrying the query and the anchor the short address came with; keys already on `href` win. */
export function withIncoming(href: string, search: string, hash: string): string {
  const [rest, ownHash] = href.split('#');
  const [path, ownQuery] = rest!.split('?');
  const params = new URLSearchParams(ownQuery);
  for (const [key, value] of new URLSearchParams(search)) if (!params.has(key)) params.append(key, value);
  const query = params.toString();
  const anchor = ownHash ?? hash.replace(/^#/, '');
  return `${path}${query ? `?${query}` : ''}${anchor ? `#${anchor}` : ''}`;
}
