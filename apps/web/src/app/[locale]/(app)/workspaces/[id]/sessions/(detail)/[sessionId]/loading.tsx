/**
 * Navigation Suspense boundary for /workspaces/[id]/sessions/[sessionId].
 *
 * The session layout is dynamic (it resolves the tab title on the server), so
 * a navigation into a session not yet in the router cache suspends this segment
 * for that round-trip (~60–100 ms). It draws nothing: the view itself is not in
 * this segment. `../layout.tsx` mounts it from the URL in the navigation's first
 * commit, with the instant session shell for a new session and the
 * saved-session skeleton for an existing one, so anything drawn here would sit
 * beside it.
 */
export default function SessionLoading() {
  return null;
}
