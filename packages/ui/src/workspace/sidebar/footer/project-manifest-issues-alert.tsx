'use client';

/**
 * `kortix.yaml` has issues: one of the sidebar footer's alerts
 * (`WorkspaceAlerts`), for a person who may write the project, with one fix.
 *
 * The server validates the manifest (`manifest_health` on the project detail).
 * A running project never stops on it: it applies the valid rest, and an agent
 * or trigger with an error is off. The alert is orange with warnings only and
 * red with an error.
 *
 * The card lists each issue (message, key, line) and
 * offers "Fix with My Kortix": a new session, seeded with `manifestFixPrompt`,
 * that fixes the file, runs `kortix validate` and opens a change request it
 * does not merge. In a project that does not run My Kortix (no `builtin_agents.my_kortix: true`)
 * the session runs the project's default agent.
 *
 * Renders only for `state === 'issues'` and `project.write`. `ok`, `missing`
 * (built-in agents only) and the unread states show nothing here.
 */

import { type ProjectManifestHealth } from '@kortix/sdk';
import { useProjectConfig } from '@kortix/sdk/react';
import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import type { ReactNode } from 'react';

import { useTranslations } from '../../../i18n';
import { useConfigureThread } from '../../../customize/use-configure-thread';
import { attentionHealth, useProjectManifestHealth } from '../../../internal/lib/manifest-health';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { useProjectPageCans } from '../../../internal/lib/use-project-can';
import { Button } from '../../../primitives/button';
import { KortixLogo } from '../../../primitives/kortix-logo';
import Loading from '../../../primitives/loading';
import { briefIssueMessage, ManifestIssueList, manifestFixPrompt } from '../../../customize/sections/view/manifest-issue-list';
import { FooterAlertCard, FooterAlertText, type FooterAlert } from './footer-alert-button';

// The fix prompt and the issue list are shared with the Git tab
// (`customize/sections/view/manifest-issues-row.tsx`).
export { attentionHealth, ManifestIssueList, manifestFixPrompt };

/** The issues as a footer alert, or nothing. No data fetching: the reads and the permission gate live in `useManifestIssuesAlert`. */
export function useManifestIssuesView({
  health: read,
  myKortix,
  pending,
  primary = true,
  onFix,
}: {
  health: ProjectManifestHealth | undefined;
  /** False when the project turned My Kortix off: the action names no agent. */
  myKortix: boolean;
  pending: boolean;
  /** The fix is the card's filled button. */
  primary?: boolean;
  onFix: () => void;
}): FooterAlert | null {
  const t = useTranslations('sidebar.manifestIssues');
  const health = attentionHealth(read);
  if (health?.state !== 'issues') return null;
  const { errors, warnings } = health;
  const syntaxError = health.issues.some((issue) => issue.path === '<yaml>');
  const label = t(warnings === 0 ? 'titleErrors' : errors === 0 ? 'titleWarnings' : 'title', {
    file: health.path ?? 'kortix.yaml',
    errors,
    warnings,
  });
  // One issue in the file itself reads as the card's own text; more are a list.
  const only = health.issues.length === 1 && (!health.issues[0]?.file || health.issues[0].file === health.path) ? health.issues[0] : undefined;
  const tone = errors > 0 ? 'critical' : 'warning';
  return {
    key: 'manifest',
    tone,
    label,
    card: (
      <FooterAlertCard
        tone={tone}
        icon={<KortixLogo variant="icon" size={14} />}
        label={label}
        aside={only?.line ? t('line', { line: only.line }) : undefined}
        actions={
          <Button variant={primary ? 'default' : 'outline'} disabled={pending} onClick={onFix}>
            {pending ? <Loading className="size-3.5 shrink-0" /> : null}
            {myKortix ? t('fix') : t('fixInSession')}
          </Button>
        }
      >
        {/* A syntax error's own message says what runs until it is fixed (the last version that parses, or only My Kortix). */}
        {errors > 0 && !syntaxError ? <FooterAlertText>{t('errorsOff')}</FooterAlertText> : null}
        {only ? <FooterAlertText>{briefIssueMessage(only.message).join(' ')}</FooterAlertText> : <ManifestIssueList health={health} />}
      </FooterAlertCard>
    ),
  };
}

/** The alert, and the dialog its fix may open (`composer`), which must outlive the card. */
export function useManifestIssuesAlert(projectId: string, close: () => void, primary: boolean): { alert: FooterAlert | null; composer: ReactNode } {
  const health = useProjectManifestHealth(projectId);
  const myKortix = useProjectConfig(projectId)?.builtin_agents?.my_kortix === true;
  const canWrite = useProjectPageCans(projectId)[PROJECT_ACTIONS.PROJECT_WRITE]?.allowed === true;
  const configure = useConfigureThread(projectId, { resetOnNavigate: true });
  const alert = useManifestIssuesView({
    health: canWrite ? health : undefined,
    myKortix,
    pending: configure.pending,
    primary,
    onFix: () => {
      close();
      if (!health) return;
      configure.compose({
        text: manifestFixPrompt(health),
        agent: myKortix ? MY_KORTIX_AGENT_NAME : null,
        model: null,
        variant: null,
      });
    },
  });
  return { alert, composer: configure.composer };
}
