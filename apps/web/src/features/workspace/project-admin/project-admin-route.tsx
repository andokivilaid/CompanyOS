'use client';

import { lazy, Suspense, type ReactNode } from 'react';

import { ConnectorsAppReturnBar } from '@kortix/ui/customize/connectors/connectors-app-return-bar';
import { SettingsFrame } from '@kortix/ui/customize/shared/customize-tab-bar';
import {
  ProjectAdminDashboard,
  type ProjectAdminHostSections,
} from '@kortix/ui/workspace/admin/project-admin-dashboard';

/* The account panes (People, Billing, Branding, API keys, and the account
   halves of General and Git repo) live in this app: one lazy chunk, loaded
   when a section that shows one opens. Apps is not a host section: its page
   is the sidebar's Apps (`/workspaces/:id/apps`), and `/admin/apps` redirects. */
const WorkspaceAccountPane = lazy(() =>
  import('@/features/workspace/settings/workspace-account-pane').then((mod) => ({
    default: mod.WorkspaceAccountPane,
  })),
);
const WorkspaceGeneralExtras = lazy(() =>
  import('@/features/workspace/settings/workspace-account-pane').then((mod) => ({
    default: mod.WorkspaceGeneralExtras,
  })),
);
const WorkspaceSignInPane = lazy(() =>
  import('@/features/workspace/settings/workspace-account-pane').then((mod) => ({
    default: mod.WorkspaceSignInPane,
  })),
);
/* The Preferences panes, for the Personal rows of `/settings/<section>`: one lazy chunk with the overlay's panes. */
const WorkspacePersonalPane = lazy(() =>
  import('@/features/workspace/settings/workspace-personal-pane').then((mod) => ({
    default: mod.WorkspacePersonalPane,
  })),
);
// Keep in step with `WORKSPACE_SETTINGS_RAIL_HOST` (workspace-settings-host.ts): the sidebar lists the same rows.
const HOST_SECTIONS: ProjectAdminHostSections = {
  account: WorkspaceAccountPane,
  generalExtras: WorkspaceGeneralExtras,
  personal: WorkspacePersonalPane,
  signIn: WorkspaceSignInPane,
};

/**
 * Every `/workspaces/[id]/settings/**` route: Workspace settings on one section, and
 * optionally a page below it (a connector) in that section's pane.
 *
 * `h-svh` bounds the page so each section scrolls inside its own pane; see
 * the `(capabilities)` layout for why nothing above gives it a height.
 */
export function ProjectAdminRoute({
  projectId,
  section,
  content,
  agentPage = false,
  simple = false,
}: {
  projectId: string;
  section?: string;
  content?: ReactNode;
  /** One agent's page (`/admin/agents/<name>`): no frame under the agent rail. */
  agentPage?: boolean;
  /** The one settings page, `/settings/<section>`. */
  simple?: boolean;
}) {
  return (
    <div className="flex h-svh flex-col overflow-hidden">
      {/* One rail, no tab bar above it: the panel's title bar holds the
          sidebar opener and the panel's name only. */}
      <SettingsFrame projectId={projectId} agentPage={agentPage}>
        <ProjectAdminDashboard
          projectId={projectId}
          section={section}
          content={content}
          hostSections={HOST_SECTIONS}
          simple={simple}
        />
      </SettingsFrame>
      {section === 'connectors' ? (
        <Suspense fallback={null}>
          <ConnectorsAppReturnBar />
        </Suspense>
      ) : null}
    </div>
  );
}

/** A URL segment as typed; a malformed escape stays raw so the page can say it does not exist. */
export function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
