// The Browser connector: websites as connector accounts. Each account is one
// cloud browser profile (on Platinum) that a person signed in to one site: its
// sign-in, its machine, its network country. A person adds one and signs in
// through a live view; agents open it with the `kortix_browser` connector's
// tools. These calls are the person's side. Behind the workspace flag
// `platinum_browser`.

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

export type BrowserAccountState = 'connecting' | 'connected' | 'signed_out';

/**
 * A Browser account's browser settings. Every browser opened on the account
 * (agent use, sign-in, reconnect) gets them; a change applies at the next open.
 */
export interface BrowserSettings {
  /** ISO country: the browser's place (languages, timezone) and the managed exit's country. */
  country: string;
  /** `managed` (an account's default): a residential address in `country` that stays the same across opens. `none`: the browser's own datacenter address. `custom`: your proxy (an account only). `auto` (session-browser defaults only, their default): the network picked per site, the datacenter address first and a residential address in `country` once a site blocks it. */
  proxy: 'auto' | 'managed' | 'none' | 'custom';
  /** The custom proxy: the project secret holding its server and sign-in, and its server (`scheme://host:port`). Never the credentials. */
  custom_proxy: { server: string } | null;
  /** `headful`: a real browser window. `headless`: no window. */
  display: 'headful' | 'headless';
  /** The OS the browser presents. `auto`: the platform's default. */
  os: 'auto' | 'windows' | 'mac' | 'linux';
  /** BCP 47, e.g. `de-DE`. Null follows the country. */
  locale: string | null;
  /** IANA, e.g. `Europe/Berlin`. Null follows the country. */
  timezone: string | null;
  /** Where the browser runs. Null: the platform's choice. Offered only when two or more regions are listed. */
  region: string | null;
  /** An agent's browser pauses after this many idle minutes. 0: never. */
  idle_minutes: number;
  /** The longest an agent keeps one browser open, in minutes. */
  max_minutes: number;
}

/** Settings to set: unnamed fields keep their value. A custom proxy takes its server and sign-in once; they are stored as a project secret. */
export type BrowserSettingsInput = Partial<Omit<BrowserSettings, 'custom_proxy'>> & {
  custom_proxy?: { server: string; username?: string; password?: string } | null;
};

/** A region a browser can run in. */
export interface BrowserRegion {
  region: string;
  label: string;
}

export interface BrowserAccount {
  /** The connector account id (`connector_connections.connection_id`). */
  connection_id: string;
  /** The account name agents pick it by (`--account`), e.g. "LinkedIn (alice@acme)". */
  label: string;
  /** `member`: private to `owner_id`. `project`: a workspace account. */
  owner_type: string;
  owner_id: string | null;
  /** The site, and the page a sign-in starts on. */
  site: { origin: string; host: string; start_url: string };
  /** ISO country of the residential network exit and the browser's place. */
  country: string;
  /** The browser settings every open applies. */
  settings: BrowserSettings;
  /** `connecting`: never signed in. `signed_out`: an agent found the sign-in page; reconnect it. */
  state: BrowserAccountState;
  state_reason: string | null;
  /** A browser is open on it: a person signing in (`connect`) or an agent (`agent`). */
  in_use: { by: 'connect' | 'agent'; until: string; holder_is_you: boolean } | null;
  /** What its browsers used: run time (billed as sandbox compute) and residential proxy bytes (billed per GiB). */
  usage: { seconds: number; proxy_bytes: number };
  last_saved_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

/**
 * The sign-in browser for this person: `ready` with its live view (treat
 * `live_url` as a secret), or `starting` while the cloud browser starts (a cold
 * start can take a minute): call {@link signInBrowserAccount} again after
 * `retry_after_ms` to get the same browser.
 */
export type BrowserAccountSignIn =
  | { status: 'ready'; live_url: string; expires_at: string }
  /** `preparing_region`: the browser is being prepared in the workspace's region (its first use there, about a minute). */
  | { status: 'starting'; retry_after_ms: number; preparing_region?: true }
  /** A blank profile (no site): connected already. */
  | { status: 'not_needed' };

export interface AddBrowserAccountInput {
  /** The sign-in page, e.g. `https://www.example.com/login`. */
  siteUrl: string;
  label?: string;
  /** `me` (default): private. `workspace`: everyone the account is shared with; needs the manage permission. */
  owner?: 'me' | 'workspace';
  country?: string;
  /** The browser settings; unnamed fields take the defaults (`default_settings` of the list). */
  settings?: BrowserSettingsInput;
}

const base = (projectId: string) => `/workspaces/${projectId}/browser-accounts`;
const one = (projectId: string, connectionId: string) => `${base(projectId)}/${encodeURIComponent(connectionId)}`;

/** The Browser accounts the caller can use or manage, the countries and regions an account may use, and the default settings. */
export async function listBrowserAccounts(projectId: string) {
  return unwrap(
    await backendApi.get<{ accounts: BrowserAccount[]; countries: string[]; regions: BrowserRegion[]; default_settings: BrowserSettings }>(base(projectId)),
  );
}

/** Add a Browser account and open its sign-in browser: show the `ready` live view to the person (poll {@link signInBrowserAccount} while `starting`), then call {@link completeBrowserAccountSignIn}. */
export async function addBrowserAccount(projectId: string, input: AddBrowserAccountInput) {
  return unwrap(
    await backendApi.post<{ account: BrowserAccount; connect: BrowserAccountSignIn }>(base(projectId), {
      site_url: input.siteUrl,
      ...(input.label ? { label: input.label } : {}),
      ...(input.owner ? { owner: input.owner } : {}),
      ...(input.country ? { country: input.country } : {}),
      ...(input.settings ? { settings: input.settings } : {}),
    }),
  );
}

/**
 * Change a Browser account's settings. They apply when its next browser opens.
 * `identity_changed` names a changed country, OS or proxy on an account with a
 * saved sign-in: the site may ask to sign in again.
 */
export async function updateBrowserAccountSettings(projectId: string, connectionId: string, settings: BrowserSettingsInput) {
  return unwrap(
    await backendApi.patch<{ account: BrowserAccount; identity_changed: Array<'country' | 'os' | 'proxy'>; applies: 'next_open' }>(one(projectId, connectionId), {
      settings,
    }),
  );
}

/** Reconnect a Browser account: open its sign-in browser on the same profile. Also the call to repeat while it is `starting`. */
export async function signInBrowserAccount(projectId: string, connectionId: string) {
  return unwrap(await backendApi.post<BrowserAccountSignIn>(`${one(projectId, connectionId)}/connect`, {}));
}

/** The person signed in: save it into the profile and close the sign-in browser. */
export async function completeBrowserAccountSignIn(projectId: string, connectionId: string) {
  return unwrap(
    await backendApi.post<{ account: BrowserAccount; saved: { cookie_count: number; origins: string[] } }>(
      `${one(projectId, connectionId)}/connect/complete`,
      {},
    ),
  );
}

/** Close the sign-in browser without saving. A first sign-in that never finished removes the account (`account: null`). */
export async function cancelBrowserAccountSignIn(projectId: string, connectionId: string) {
  return unwrap(await backendApi.post<{ account: BrowserAccount | null }>(`${one(projectId, connectionId)}/connect/cancel`, {}));
}

/** Disconnect a Browser account: delete its browser profile and remove the account. */
export async function removeBrowserAccount(projectId: string, connectionId: string) {
  return unwrap(await backendApi.delete<{ deleted: true }>(one(projectId, connectionId)));
}
