/**
 * The rows of the workspace menu (the sidebar's workspace name, Slack's
 * "Acme ▾"), in order, by group:
 *
 *  1. the workspace: Switch workspace (the list, with the pending-invitation
 *     count; Create workspace sits at the bottom of that list) · Workspace
 *     settings · Invite people · Leave (only for a person who cannot open
 *     Workspace settings);
 *  2. the person: Inbox (the person's notifications home, every workspace —
 *     KRTX-1742, KRTX-4799) · Preferences (Mod+,) · Apps and extensions
 *     (Chrome, the desktop app, your computer, MCP);
 *  3. Log out.
 *
 * With `agentsOnly`, a first group holds what the sidebar no longer lists:
 * Review (with its count), Sessions, and Search (Mod+K), which a phone reaches
 * only here. Drive, Apps, Artifacts and Goals open
 * from an Agent's detail panel and from search.
 *
 * Flat: one hover deep at most (Switch workspace), never two. Help (docs,
 * support, legal) is not here: it is the help button at the foot of the
 * sidebar (`apps/web/src/features/layout/help-menu`). No
 * header: the trigger directly above already shows the workspace. Rows that
 * have a better home are not here — Appearance is in Preferences, and
 * Download app is a dismissible row at the foot of the sidebar (and inside
 * Apps and extensions). Leave lives in Workspace settings › Danger zone, which
 * needs `project.settings.write`; a person without that gets Leave here, or
 * they could not leave at all. Each gated row
 * follows the gate its target applies, so a row never opens a page that
 * refuses the caller.
 */
export type WorkspaceMenuRow =
  | 'review'
  | 'sessions'
  | 'search'
  | 'switch'
  | 'settings'
  | 'invite'
  | 'leave'
  | 'inbox'
  | 'preferences'
  | 'apps'
  | 'logout';

export interface WorkspaceMenuGates {
  /** `project.members.manage`: the Members section's invite. */
  canInvite: boolean;
  /** Customize › Workspace settings' gate (`config`). */
  canOpenSettings: boolean;
  /** `kortix_v2_ux` without the icon rail: the sidebar lists only Agents, so its other rows are here. */
  agentsOnly?: boolean;
  /** Not the last owner (`useLeaveWorkspace`). */
  canLeave: boolean;
}

/** The menu's groups, top to bottom; a separator sits between two groups. */
export function workspaceMenuGroups(gates: WorkspaceMenuGates): WorkspaceMenuRow[][] {
  return [
    ...(gates.agentsOnly ? [['review', 'sessions', 'search'] satisfies WorkspaceMenuRow[]] : []),
    [
      'switch',
      ...(gates.canOpenSettings ? (['settings'] as const) : []),
      ...(gates.canInvite ? (['invite'] as const) : []),
      ...(gates.canLeave && !gates.canOpenSettings ? (['leave'] as const) : []),
    ],
    ['inbox', 'preferences', 'apps'],
    ['logout'],
  ];
}
