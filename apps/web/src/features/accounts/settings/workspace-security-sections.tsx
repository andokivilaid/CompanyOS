'use client';

/**
 * The account half of Workspace settings › General, for an account admin
 * (`account.write`): Sign-in, Active sessions, API key rules, Compliance and
 * Legal documents. It was the Security page until 2026-12-04, when Security
 * folded into General (Marko: "all what we have there into 1").
 *
 * Each part carries a stable DOM id. An old Security link
 * (`/admin/security`) lands on General at `#general-sign-in`
 * (`workspaceSettingsAnchor` in `@kortix/shared/workspace-settings`), and the
 * old `/admin/legal` at `#general-compliance`.
 */

import { ArrowSquareOutIcon } from '@phosphor-icons/react';

import { DataBoundaryCard } from '@kortix/ui/access/iam/data-boundary-card';
import { SessionOversightCard } from '@kortix/ui/access/iam/session-oversight-card';
import { Button } from '@kortix/ui/button';
import { openExternalRoute } from '@kortix/ui/internal/lib/desktop';
import { SettingsRow, SettingsRowGroup } from '@kortix/ui/settings-row';
import { SettingsSubsectionHeader } from '@kortix/ui/settings-subsection-header';

import { KeyRulesCard } from '@/components/iam/key-rules-card';
import { MfaRequiredCard } from '@/components/iam/mfa-required-card';
import { AccountSessionsPanel, SessionControlsCard } from '@/components/iam/session-controls-card';
import { DpaCard } from '@/features/accounts/settings/dpa-card';
import { useTranslations } from '@/i18n/use-translations';
import { isBillingEnabled } from '@/lib/config';

/**
 * Kortix's public legal pages, in reading order. Paths on the app's own
 * origin, as the user menu's legal links (`user-menu-shared.tsx`); the tab
 * values are `LegalTab` in `app/[locale]/(public)/(seo)/legal/page.tsx`.
 */
export const LEGAL_DOCUMENTS = [
  { id: 'terms', href: '/legal?tab=terms' },
  { id: 'privacy', href: '/legal?tab=privacy' },
  { id: 'subprocessors', href: '/legal/subprocessors' },
  { id: 'security', href: '/security' },
  { id: 'compliance', href: '/compliance' },
  { id: 'imprint', href: '/legal?tab=imprint' },
] as const;

export function WorkspaceSecuritySections({ accountId, workspaceId }: { accountId: string; workspaceId: string }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  return (
    <>
      <section id="general-sign-in" className="space-y-3">
        <SettingsSubsectionHeader title={tI18nComplete.raw('text5bbbe53187ad')} />
        <SettingsRowGroup>
          <MfaRequiredCard accountId={accountId} canManage />
          <SessionControlsCard accountId={accountId} canManage />
          {/* Who may open whose work. Owner-only toggle; the row reads
              `can_change` from the API and explains itself to everyone else. */}
          <SessionOversightCard accountId={accountId} />
        </SettingsRowGroup>
      </section>
      {/* Renders nothing while no one is signed in elsewhere: `empty:hidden`
          keeps the empty wrapper out of the page's spacing. */}
      <div id="general-sessions" className="empty:hidden">
        <AccountSessionsPanel accountId={accountId} canManage />
      </div>
      <div id="general-key-rules">
        <KeyRulesCard accountId={accountId} canManage />
      </div>
      <section id="general-compliance" className="space-y-3">
        <SettingsSubsectionHeader title={tI18nComplete.raw('text4a109cc49467')} />
        {/* Where the workspace's data lives, and the switch that keeps it in
            the EU. The API decides every state and refusal
            (accounts/data-boundary.ts). */}
        <DataBoundaryCard accountId={accountId} workspaceId={workspaceId} />
        {/* The optional DPA, signed on Documenso. Kortix cloud only. */}
        <DpaCard />
      </section>
      <LegalDocuments />
    </>
  );
}

/**
 * Kortix's legal pages, one row each, opened in a new tab. Kortix cloud only,
 * like the DPA: they are the terms, policies and subprocessors of the Kortix
 * service. A self-hosted deployment runs under its operator's own terms.
 */
function LegalDocuments() {
  const t = useTranslations('workspaceLegalDocuments');
  if (!isBillingEnabled()) return null;
  return (
    <section id="general-legal" className="space-y-3">
      <SettingsSubsectionHeader title={t('title')} />
      <SettingsRowGroup>
        {LEGAL_DOCUMENTS.map(({ id, href }) => (
          <SettingsRow key={id} label={t(`${id}.label`)} description={t(`${id}.description`)}>
            <Button asChild variant="secondary">
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                data-testid={`legal-document-${id}`}
                // The desktop shell hands the page to the system browser.
                onClick={(event) => {
                  if (openExternalRoute(href)) event.preventDefault();
                }}
              >
                <ArrowSquareOutIcon />
                {t('open')}
              </a>
            </Button>
          </SettingsRow>
        ))}
      </SettingsRowGroup>
    </section>
  );
}
