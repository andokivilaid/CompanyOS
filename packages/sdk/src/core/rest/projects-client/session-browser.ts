// The session browser: a session's agent browses in a cloud browser (on
// Platinum) instead of the Chromium inside its computer. A person watches it
// live and takes control from the session's Browser panel. Workspace defaults
// set what each session's browser is (network, display, fingerprint, timeouts);
// a session that uses a Browser account browses as that account instead.
// Behind the workspace flag `platinum_browser`.

import { backendApi } from '../../http/api-client';
import type { BrowserRegion, BrowserSettings, BrowserSettingsInput } from './browser-accounts';
import { unwrap } from './shared';

export interface SessionBrowser {
  /** `account`: the session is using a Browser account, and this is that account's browser. */
  kind: 'session' | 'account';
  /** `starting` while the browser is created; then `running`, `paused`, `deleted`, … */
  state: string;
  /** The Browser account's name when `kind` is `account`. */
  account: string | null;
  headful: boolean;
  /** ISO country the residential network leaves from. */
  country: string | null;
  /** `auto` (the network picked per site), `managed` (residential), `custom` or `none`. */
  proxy: string;
  /** A person holds control: the agent's input waits until `expires_at` or a release. */
  takeover: { active: boolean; instructions: string | null; expires_at: string | null } | null;
  /** While `state` is `starting`: when the start began (ISO) and how many seconds one typically takes. Absent from an older API. */
  starting?: { since: string; typical_seconds: number } | null;
  /**
   * The agent asked for the person (`request_human`) and waits until they press Done: what for,
   * and until when. The person takes over to do it. Absent on an older server.
   */
  request?: SessionBrowserRequest | null;
  /** CAPTCHA solving in this browser and its latest challenge, read from Platinum. Null until it runs; absent on an older server. */
  captcha?: SessionBrowserCaptcha | null;
  /** What the browser does now, in one line. Null when nothing is known; absent on an older server. */
  activity?: SessionBrowserActivity | null;
}

/** The agent's open request for the person (`request_human`). */
export interface SessionBrowserRequest {
  /** The handoff id the agent's `request_human` answered with (`hnd_…`). */
  id: string;
  /** What the person should do, as the agent wrote it, e.g. "Sign in to Example". */
  reason: string;
  requested_at: string;
  expires_at: string;
}

/**
 * CAPTCHA solving in the session's browser. `auto`: the browser solves CAPTCHAs itself.
 * `off`: it does not; the agent asks the person (`request_human`).
 */
export interface SessionBrowserCaptcha {
  mode: 'auto' | 'off';
  /** What this browser solved. */
  solved: number;
  /** The latest challenge the browser met: its type and `solved`, `passed`, `pending` or `failed`. */
  last: { type: string; status: string; code: string | null; host: string | null; at: string | null } | null;
}

/**
 * What the session's browser does now. The first that holds: `waiting` (the agent asked for the
 * person), `control` (a person holds it), `captcha_solving` / `captcha_solved` / `captcha_failed`
 * (a challenge in the last 60 s), `page` (the page it shows; read for a person's view only).
 */
export interface SessionBrowserActivity {
  kind: 'waiting' | 'control' | 'captcha_solving' | 'captcha_solved' | 'captcha_failed' | 'page';
  /** The line in English, e.g. "On example.com". A client with its own catalog builds it from `kind` and `detail`. */
  text: string;
  /** The agent's reason (`waiting`) or the page's host (`page`); null otherwise. */
  detail: string | null;
  /** When it began (ISO). */
  at: string;
}

/** `browser` is null until the agent first opens a page. */
export interface SessionBrowserStatus {
  enabled: boolean;
  browser: SessionBrowser | null;
}

/** A live view for one viewer. Treat `url` as a secret: whoever holds it holds the link. */
export interface SessionBrowserLiveLink {
  url: string;
  expires_at: string;
}

export type SessionBrowserLiveMode = 'view' | 'control' | 'drive';

export interface BrowserDefaults {
  settings: BrowserSettings;
  countries: string[];
  /** Offered only when the deployment has two or more regions. */
  regions: BrowserRegion[];
}

const sessionBase = (projectId: string, sessionId: string) =>
  `/workspaces/${projectId}/sessions/${encodeURIComponent(sessionId)}/browser`;

/** What the session's cloud browser is now. */
export async function getSessionBrowser(projectId: string, sessionId: string) {
  return unwrap(await backendApi.get<SessionBrowserStatus>(sessionBase(projectId, sessionId)));
}

/** A live link to embed in an iframe: `view` to watch; `control` and `drive` need the session owner or a workspace manager. */
export async function sessionBrowserLiveLink(projectId: string, sessionId: string, mode: SessionBrowserLiveMode = 'view') {
  return unwrap(await backendApi.post<SessionBrowserLiveLink>(`${sessionBase(projectId, sessionId)}/live-url`, { mode }));
}

/**
 * Take control: the agent's input waits, and `live_url` drives the browser (tabs, address bar, mouse, keyboard).
 * `handoffId`: only within that request of the agent (`SessionBrowserRequest.id`); 409 once it no longer waits.
 */
export async function takeOverSessionBrowser(projectId: string, sessionId: string, handoffId?: string | null) {
  return unwrap(
    await backendApi.post<{ live_url: string; expires_at: string; handoff_id: string | null }>(
      `${sessionBase(projectId, sessionId)}/takeover`,
      handoffId ? { handoff_id: handoffId } : {},
    ),
  );
}

/** Give control back to the agent (Done). An agent waiting on it (`request_human`) resumes on the same tab. */
export async function releaseSessionBrowser(projectId: string, sessionId: string, handoffId?: string | null) {
  return unwrap(
    await backendApi.post<{ released: boolean }>(`${sessionBase(projectId, sessionId)}/release`, handoffId ? { handoff_id: handoffId } : {}),
  );
}

/** The workspace's cloud browser defaults. */
export async function getBrowserDefaults(projectId: string) {
  return unwrap(await backendApi.get<BrowserDefaults>(`/workspaces/${projectId}/browser-defaults`));
}

/**
 * Change the fields named in `settings`; the others keep their value. The
 * network is `auto` (the default: picked per site), `managed` or `none` (a custom
 * proxy belongs on a Browser account).
 * Applies to session browsers started after the change.
 */
export async function updateBrowserDefaults(projectId: string, settings: BrowserSettingsInput) {
  return unwrap(await backendApi.put<BrowserDefaults>(`/workspaces/${projectId}/browser-defaults`, { settings }));
}
