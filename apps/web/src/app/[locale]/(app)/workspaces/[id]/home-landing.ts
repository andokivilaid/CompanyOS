/**
 * Where `/workspaces/<id>` lands. One answer for both of the page's navigations
 * (the landing redirect and the `?q=` strip), so they cannot race.
 *
 * - `wait`: draw nothing and navigate nowhere yet (the workspace row or a
 *   flag is loading).
 * - `space`: open the person's own space (`/chat`, their chat with My
 *   Kortix); a `?q=` prompt rides in the prefill store.
 * - `home`: project home. The bare workspace URL always opens it: Review has
 *   its own page (`/workspaces/<id>/review`, the sidebar's Review row) and
 *   the workspace URL never redirects there. While the workspace is still in
 *   its setup, the home runs the setup wizard, which ends on the signup
 *   trial's card.
 */
export type HomeLanding = { kind: 'wait' } | { kind: 'space' } | { kind: 'home' };

export function resolveHomeLanding(input: {
  flagLoading: boolean;
  channelsOn: boolean;
  /** `?new=1` (`isNewSessionRequested`): the new-session composer, never the space. */
  newSessionRequested?: boolean;
  /** `?q=<prompt>` (`/workspaces/start`): a prompt to send, so a composer. */
  promptPending?: boolean;
  /**
   * The workspace is not stamped onboarded (`metadata.onboarding_completed_at`),
   * so its setup is still to run. `null` while its row loads.
   */
  setupPending: boolean | null;
}): HomeLanding {
  // The workspace URL is the home, never Review.
  if (input.newSessionRequested || !input.promptPending) return { kind: 'home' };
  // A prompt to send must not leave a setup that has not run: it ends on the trial card.
  if (input.setupPending === null) return { kind: 'wait' };
  if (input.setupPending) return { kind: 'home' };
  if (input.flagLoading) return { kind: 'wait' };
  if (!input.channelsOn) return { kind: 'home' };
  // `/chat` creates the personal space on its first open: nothing to wait for.
  return { kind: 'space' };
}
