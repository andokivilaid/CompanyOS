'use client';

import { useAccountHubAccess } from '@kortix/ui/internal/account-hub/use-account-hub-access';
import { SettingsRowGroup } from '@kortix/ui/settings-row';
import { SettingsSubsectionHeader } from '@kortix/ui/settings-subsection-header';
import type { WorkspaceAccountPane as WorkspaceAccountPaneComponent } from '@kortix/ui/workspace/admin/project-admin-dashboard';

import { AutomationsPauseCard } from '@/components/iam/automations-pause-card';
import { AccountHubContent } from '@/features/accounts/hub/account-hub-content';
import { WorkspaceSecuritySections } from '@/features/accounts/settings/workspace-security-sections';
import { useTranslations } from '@/i18n/use-translations';

/**
 * The account panes of Workspace settings (People, Billing, Branding, API
 * keys, and the account half of Git). The dashboard has already
 * named the account and the section (`EmbeddedAccountHubProvider`), so the
 * pane reads them the way it always read the hub URL.
 */
export const WorkspaceAccountPane: WorkspaceAccountPaneComponent = ({ projectId, companion, title, part, split }) => (
  <AccountHubContent companion={companion} title={title} workspaceId={projectId} part={part} split={split} />
);

/**
 * General, after the Workspace group (icon, name, id): for an account admin
 * (`account.write`, the rule the Security page had) the sign-in rules, key
 * rules, compliance and legal documents, then Pause all triggers.
 */
export function WorkspaceGeneralExtras({
  projectId,
  accountId,
  signIn = true,
}: {
  projectId: string;
  accountId: string;
  /** False: Security › Rules draws the sign-in rules instead. */
  signIn?: boolean;
}) {
  const t = useTranslations('automationsPause');
  const { canWriteAccount } = useAccountHubAccess(accountId);
  return (
    <>
      {signIn && canWriteAccount === true ? <WorkspaceSecuritySections accountId={accountId} workspaceId={projectId} /> : null}
      <section id="general-triggers" className="space-y-3">
        <SettingsSubsectionHeader title={t('groupTitle')} description={t('groupDescription')} />
        <SettingsRowGroup>
          <AutomationsPauseCard accountId={accountId} />
        </SettingsRowGroup>
      </section>
    </>
  );
}

/**
 * Security › Rules: General's sign-in rules, key rules,
 * compliance and legal documents on their own tab, for an account admin
 * (`account.write`, the rule General applies to them).
 */
export function WorkspaceSignInPane({ projectId, accountId }: { projectId: string; accountId: string }) {
  const { canWriteAccount } = useAccountHubAccess(accountId);
  return canWriteAccount === true ? <WorkspaceSecuritySections accountId={accountId} workspaceId={projectId} /> : null;
}
