import { inviteIdFromUrl, rememberInviteLink } from '@/lib/invites/invite-landing';
import { resolveShareLinkUrl } from '@/lib/share-link';
import { isBrowserReturnPath } from '@/lib/session/connect-model';
import { isAppOpenUrl } from '@/lib/utils/browser-return';
import { isWorkspaceWebUrl, sessionLinkFromUrl } from '@/lib/session-link';
import { isShareExtensionUrl } from '@/lib/share-intent';
import { usePushStore } from '@/stores/push-store';

/**
 * Share links (`kortix.com/share/*`) have no in-app route. The root layout's
 * link handler opens them in the in-app browser, so the router must not
 * navigate: a warm link keeps the current screen, a cold start begins at the
 * splash screen.
 *
 * In-app browser return URLs (`kortix://providers/…`, `kortix://connectors/…`)
 * only close the browser session. On Android they also arrive as a deep link;
 * the same rule keeps the user on the screen that opened the browser.
 *
 * The bare app URL (`kortix://`, the iOS Smart App Banner's OPEN) only brings
 * the app forward: a warm open keeps the current screen, and the root
 * layout closes the in-app browser it came from (`closeBrowserOnAppOpen`).
 *
 * Invite links (`kortix://invites/<id>`) route to `app/invites/[id].tsx`. The
 * id is also remembered (KRTX-1731): signed out, `AuthProtection` sends the
 * user to /auth, and the start screen opens the invite after sign-in.
 *
 * Session links (`kortix.com/workspaces/<projectId>/sessions/<sessionId>`)
 * open like a tapped push notification: the push store's pending open moves
 * to the project (`PushNotificationsBridge`), and ProjectScreen opens the
 * session. A warm link keeps the router still, a cold start begins at the
 * splash screen. Signed out, the bridge drops the request.
 *
 * The iOS share extension opens the app with `kortix://dataUrl=…`. It is not a
 * route: `ShareIntentBridge` reads the share and puts it in a project home's
 * composer, so the router stays still like a share link.
 */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }) {
  try {
    if (resolveShareLinkUrl(path) || isBrowserReturnPath(path) || isAppOpenUrl(path) || isShareExtensionUrl(path)) {
      return initial ? '/' : null;
    }
    const sessionLink = sessionLinkFromUrl(path);
    if (sessionLink) {
      usePushStore.getState().requestOpen(sessionLink.projectId, sessionLink.sessionId);
      return initial ? '/' : null;
    }
    // Another claimed workspace path (no session id, a deeper page) has no
    // in-app route: keep the current screen rather than show "not found".
    if (isWorkspaceWebUrl(path)) return initial ? '/' : null;
    const inviteId = inviteIdFromUrl(path);
    if (inviteId) rememberInviteLink(inviteId);
  } catch {
    // Never throw here: an error in this hook can crash the app.
  }
  return path;
}
