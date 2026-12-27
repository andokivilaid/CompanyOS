/**
 * Browser settings: what a Kortix browser on Platinum is, set by a person and
 * applied at every create. A Browser account stores them (`browser_accounts`:
 * `country` + `settings`); every browser opened on the account (agent use,
 * sign-in, reconnect) gets them, and a change applies at the next open. One
 * model for every Kortix browser: workspace defaults reuse it. Pure: no
 * database, no network.
 *
 * Mapped onto Platinum's POST /v1/browsers as Platinum Prod accepts it
 * (Platinum docs: browsers.md "Create a browser", browsers-identity.md):
 *
  *   country          fingerprint.country (languages and timezone), and the
 *                    managed proxy's exit country
 *   proxy auto       a session's own browser only (no profile; the workspace default,
 *                    ./session.ts SESSION_BROWSER_DEFAULTS): Platinum's mode "auto"
 *                    picks the network per site: the browser's datacenter address first,
 *                    a checked residential exit in `country` once a site blocks it,
 *                    Google search kept direct, back to the datacenter address after
 *                    clean loads, and CAPTCHAs solved where Platinum grants it. A
 *                    Platinum that refuses it (not granted to the org, or older) gets
 *                    proxy managed, as before (./platinum.ts createBrowser). Never a
 *                    Browser account: an account is a profile, and a profile keeps one
 *                    address for life (a sign-in that changes IP reads as stolen)
 *   proxy managed    proxy {type: managed, country}: one residential exit per
 *                    profile and country (sticky across opens)
 *   proxy custom     proxy {type: custom, server, username, password, country}:
 *                    the credentials are sealed on the account row (./proxy-credentials.ts), read at open
 *   proxy none       no proxy: the browser's own datacenter exit
 *   display          headless (default) or headful (a real window) for an agent's
 *                    browser; the sign-in browser is always headful, so a person can
 *                    drive it through the live view
 *   os               fingerprint.platform; `auto` leaves Platinum's default (linux)
 *   locale/timezone  fingerprint.locale / .timezone; null follows the country
 *   region           region; null is Platinum's choice. Offered only when the
 *                    org has 2+ regions (GET /v1/regions)
 *   idle_minutes     idle_timeout_minutes on an agent's browser (Platinum
 *                    pauses it; a sign-in window has its own 20-minute lease)
 *   max_minutes      the longest an agent keeps one browser (its lease cap);
 *                    Platinum's hard stop is 10 minutes later
 *
 * Not settable here: the camouflage level. Platinum grants it per org (org
 * flags, not a create field), so every browser of the org gets the same.
 * TODO(platinum #4052): residential targeting by state, city or ASN.
 * TODO(platinum #4045): pin the OS to the profile, so a create cannot draw a
 * second machine; today the OS is sent at every create and the profile plus
 * OS seeds the machine.
 */
import { BROWSER_COUNTRIES, type BrowserCountry, EU_BOUNDARY_COUNTRIES, parseCountry } from './site';

export type BrowserProxyMode = 'auto' | 'managed' | 'none' | 'custom';
export type BrowserDisplay = 'headful' | 'headless';
export type BrowserOs = 'auto' | 'windows' | 'mac' | 'linux';

export const BROWSER_PROXY_MODES: readonly BrowserProxyMode[] = ['auto', 'managed', 'none', 'custom'];
export const BROWSER_DISPLAYS: readonly BrowserDisplay[] = ['headful', 'headless'];
export const BROWSER_OSES: readonly BrowserOs[] = ['auto', 'windows', 'mac', 'linux'];

export interface BrowserSettings {
  /** ISO 3166-1 alpha-2: the browser's place (languages, timezone) and the managed exit's country. */
  country: BrowserCountry;
  proxy: BrowserProxyMode;
  /** With `proxy: custom`: the server, for display. The credentials are sealed on the account row, never here. */
  custom_proxy: { server: string } | null;
  display: BrowserDisplay;
  os: BrowserOs;
  /** BCP 47, e.g. `de-DE`. Null: the country's first language. */
  locale: string | null;
  /** IANA, e.g. `Europe/Berlin`. Null: the country's (or the exit's) timezone. */
  timezone: string | null;
  /** A Platinum region key, e.g. `eu-west`. Null: Platinum's choice. */
  region: string | null;
  /** An agent's browser pauses after this many idle minutes. 0: never. */
  idle_minutes: number;
  /** The longest an agent keeps one browser open. */
  max_minutes: number;
}

export const IDLE_MINUTES_MAX = 240;
export const MAX_MINUTES_MIN = 5;
export const MAX_MINUTES_MAX = 240;

export const DEFAULT_BROWSER_SETTINGS: Readonly<BrowserSettings> = Object.freeze({
  country: 'US',
  proxy: 'managed',
  custom_proxy: null,
  display: 'headless',
  os: 'auto',
  locale: null,
  timezone: null,
  region: null,
  // TODO(platinum #4063): 10 once a resumed browser's managed-proxy bytes are billed again;
  // until then an idle pause would make the bytes after the resume free (to nobody's account).
  idle_minutes: 0,
  max_minutes: 60,
});

/** A custom proxy's server and credentials, as Platinum's create takes them. Only ever sent to Platinum. */
export interface CustomProxyCredentials {
  server: string;
  username?: string;
  password?: string;
}

/** A refusal names the field and says what to enter. */
export type SettingsParse =
  | { ok: true; settings: BrowserSettings; customProxy: CustomProxyCredentials | null }
  | { ok: false; field: string; error: string; /** The EU data boundary refused it. */ boundary?: true };

export interface SettingsContext {
  /** The settings now (an update changes only the fields it names). */
  current: Readonly<BrowserSettings>;
  /** The org's region keys from Platinum; null when they could not be read. */
  regions: readonly string[] | null;
  /** The Kortix account's EU data boundary is on. */
  euBoundary: boolean;
  /** The settings are the workspace's session-browser defaults, which may be `auto`; an account's never are. */
  sessionDefaults?: boolean;
}

const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined;
const refuse = (field: string, error: string): SettingsParse => ({ ok: false, field, error });

// Platinum's own checks (browsers/fingerprint.ts), so a refusal comes from Kortix with a field name.
export function validTimezone(z: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: z });
    return /^[A-Za-z0-9_+/-]{1,64}$/.test(z);
  } catch {
    return false;
  }
}
export function validLocale(l: string): boolean {
  try {
    return /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(l) && Intl.getCanonicalLocales(l).length === 1;
  } catch {
    return false;
  }
}

const CONTROL = /[\u0000-\u001f\u007f]/;
const credentialOk = (s: string) => Buffer.byteLength(s) <= 255 && !CONTROL.test(s);

/** A loopback, private, link-local or unspecified address: the browser's sandbox cannot use it as a proxy. */
function privateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || /\.(localhost|local|internal|lan|home)$/.test(h)) return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (h.includes(':')) return h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:');
  return !h.includes('.');
}

/**
 * A custom proxy as a person enters it: `socks5://proxy.example.com:1080`, with
 * the username and password apart or in the URL (not both). http, https or
 * socks5, a public host and a port, nothing else.
 */
export function parseCustomProxy(raw: unknown): { ok: true; credentials: CustomProxyCredentials; display: string } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Enter the proxy server, like socks5://proxy.example.com:1080' };
  const input = raw as Record<string, unknown>;
  const text = typeof input.server === 'string' ? input.server.trim() : '';
  if (!text) return { ok: false, error: 'Enter the proxy server, like socks5://proxy.example.com:1080' };
  if (text.length > 1024) return { ok: false, error: 'The proxy server is longer than 1024 characters' };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: 'That is not a proxy address. Use http://, https:// or socks5:// with a host and a port' };
  }
  const scheme = url.protocol.replace(/:$/, '');
  if (!['http', 'https', 'socks5'].includes(scheme)) return { ok: false, error: 'Use an http://, https:// or socks5:// proxy' };
  if (!url.hostname || !url.port) return { ok: false, error: 'Give the proxy’s host and port, like proxy.example.com:1080' };
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) return { ok: false, error: 'A proxy address has no path or query' };
  if (privateHost(url.hostname)) return { ok: false, error: 'Use a proxy on the public internet: the browser runs in the cloud' };
  const inUrl = { username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
  const apart = {
    username: typeof input.username === 'string' ? input.username : '',
    password: typeof input.password === 'string' ? input.password : '',
  };
  if ((inUrl.username || inUrl.password) && (apart.username || apart.password)) {
    return { ok: false, error: 'Give the username and password in the address or in their fields, not both' };
  }
  const username = inUrl.username || apart.username;
  const password = inUrl.password || apart.password;
  if (!credentialOk(username) || !credentialOk(password)) return { ok: false, error: 'The username and password are at most 255 bytes each, with no control characters' };
  const display = `${scheme}://${url.host}`;
  return { ok: true, display, credentials: { server: display, ...(username ? { username } : {}), ...(password ? { password } : {}) } };
}

/** A sealed custom proxy (JSON), or a legacy project secret's value (JSON or a pasted proxy URL). */
export function readCustomProxySecret(value: string): CustomProxyCredentials | null {
  const text = value.trim();
  let candidate: unknown = { server: text };
  if (text.startsWith('{')) {
    try {
      candidate = JSON.parse(text);
    } catch {
      return null;
    }
  }
  const parsed = parseCustomProxy(candidate);
  return parsed.ok ? parsed.credentials : null;
}

function intIn(raw: unknown, min: number, max: number): number | null {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/**
 * Settings from a person's input: a whole set when adding an account, or the
 * fields to change. Unnamed fields keep `ctx.current`. A custom proxy needs its
 * server the first time; after that a change to another field keeps the stored
 * proxy. The caller seals `customProxy` onto the account row.
 */
export function parseBrowserSettings(raw: unknown, ctx: SettingsContext): SettingsParse {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) return refuse('settings', 'Settings are an object');
  const input = (raw ?? {}) as Record<string, unknown>;
  const next: BrowserSettings = { ...ctx.current };

  if (has(input, 'country')) {
    const country = parseCountry(input.country);
    if (!country) return refuse('country', `Pick one of ${BROWSER_COUNTRIES.join(', ')}.`);
    next.country = country;
  }
  if (ctx.euBoundary && !EU_BOUNDARY_COUNTRIES.has(next.country)) {
    return { ok: false, field: 'country', boundary: true, error: 'This workspace keeps its data in the EU: pick an EU country for the browser.' };
  }

  if (has(input, 'proxy')) {
    if (!BROWSER_PROXY_MODES.includes(input.proxy as BrowserProxyMode)) return refuse('proxy', ctx.sessionDefaults ? 'Pick auto, managed or none.' : 'Pick managed, none or custom.');
    if (input.proxy === 'auto' && !ctx.sessionDefaults) {
      return refuse('proxy', 'A Browser account keeps one address for its sign-in: pick managed (a residential address that stays the same), none or custom.');
    }
    next.proxy = input.proxy as BrowserProxyMode;
  }
  let customProxy: CustomProxyCredentials | null = null;
  if (next.proxy === 'custom') {
    if (has(input, 'custom_proxy') && input.custom_proxy !== null) {
      const parsed = parseCustomProxy(input.custom_proxy);
      if (!parsed.ok) return refuse('custom_proxy', parsed.error);
      customProxy = parsed.credentials;
      next.custom_proxy = { server: parsed.display };
    } else if (!ctx.current.custom_proxy) {
      return refuse('custom_proxy', 'Enter the proxy server, like socks5://proxy.example.com:1080');
    }
  } else {
    next.custom_proxy = null;
  }

  if (has(input, 'display')) {
    if (!BROWSER_DISPLAYS.includes(input.display as BrowserDisplay)) return refuse('display', 'Pick headful or headless.');
    next.display = input.display as BrowserDisplay;
  }
  if (has(input, 'os')) {
    if (!BROWSER_OSES.includes(input.os as BrowserOs)) return refuse('os', 'Pick auto, windows, mac or linux.');
    next.os = input.os as BrowserOs;
  }
  if (has(input, 'locale')) {
    const locale = typeof input.locale === 'string' ? input.locale.trim() : input.locale;
    if (locale === null || locale === '') next.locale = null;
    else if (typeof locale !== 'string' || !validLocale(locale)) return refuse('locale', 'Use a BCP 47 locale such as de-DE, or leave it empty to follow the country.');
    else next.locale = locale;
  }
  if (has(input, 'timezone')) {
    const zone = typeof input.timezone === 'string' ? input.timezone.trim() : input.timezone;
    if (zone === null || zone === '') next.timezone = null;
    else if (typeof zone !== 'string' || !validTimezone(zone)) return refuse('timezone', 'Use an IANA timezone such as Europe/Berlin, or leave it empty to follow the country.');
    else next.timezone = zone;
  }
  if (has(input, 'region')) {
    const region = typeof input.region === 'string' ? input.region.trim() : input.region;
    if (region === null || region === '') next.region = null;
    else if (typeof region !== 'string') return refuse('region', 'Pick one of the listed regions.');
    else if (region !== ctx.current.region) {
      if (!ctx.regions) return refuse('region', 'The regions could not be listed. Try again in a minute.');
      if (!ctx.regions.includes(region)) return refuse('region', `Pick one of the listed regions: ${ctx.regions.join(', ') || 'none'}.`);
      next.region = region;
    }
  }
  if (ctx.euBoundary && next.region && !next.region.startsWith('eu-')) {
    return { ok: false, field: 'region', boundary: true, error: 'This workspace keeps its data in the EU: pick an EU region.' };
  }
  if (has(input, 'idle_minutes')) {
    const idle = intIn(input.idle_minutes, 0, IDLE_MINUTES_MAX);
    if (idle === null) return refuse('idle_minutes', `Enter whole minutes from 0 (never) to ${IDLE_MINUTES_MAX}.`);
    next.idle_minutes = idle;
  }
  if (has(input, 'max_minutes')) {
    const max = intIn(input.max_minutes, MAX_MINUTES_MIN, MAX_MINUTES_MAX);
    if (max === null) return refuse('max_minutes', `Enter whole minutes from ${MAX_MINUTES_MIN} to ${MAX_MINUTES_MAX}.`);
    next.max_minutes = max;
  }
  return { ok: true, settings: next, customProxy };
}

/** What a stored row holds besides `country` (`browser_accounts.settings`). */
export type StoredBrowserSettings = Partial<Omit<BrowserSettings, 'country'>>;

/** Settings from storage: anything missing or unreadable takes its default, so an older row reads whole. */
export function settingsFromStored(country: string, stored: unknown): BrowserSettings {
  const s = (stored && typeof stored === 'object' ? stored : {}) as Record<string, unknown>;
  const pick = <T>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);
  const proxy = pick(s.proxy, BROWSER_PROXY_MODES, DEFAULT_BROWSER_SETTINGS.proxy);
  // An older row also names a `secret` (the project secret that once held the credentials): ignored here, moved by ./proxy-credentials.ts.
  const custom = s.custom_proxy as { server?: unknown } | null | undefined;
  const customProxy = proxy === 'custom' && custom && typeof custom.server === 'string' ? { server: custom.server } : null;
  return {
    country: parseCountry(country) ?? DEFAULT_BROWSER_SETTINGS.country,
    // A custom proxy with no server falls back to none, never to someone else's exit.
    proxy: proxy === 'custom' && !customProxy ? 'none' : proxy,
    custom_proxy: customProxy,
    display: pick(s.display, BROWSER_DISPLAYS, DEFAULT_BROWSER_SETTINGS.display),
    os: pick(s.os, BROWSER_OSES, DEFAULT_BROWSER_SETTINGS.os),
    locale: typeof s.locale === 'string' && validLocale(s.locale) ? s.locale : null,
    timezone: typeof s.timezone === 'string' && validTimezone(s.timezone) ? s.timezone : null,
    region: typeof s.region === 'string' && s.region ? s.region : null,
    idle_minutes: intIn(s.idle_minutes, 0, IDLE_MINUTES_MAX) ?? DEFAULT_BROWSER_SETTINGS.idle_minutes,
    max_minutes: intIn(s.max_minutes, MAX_MINUTES_MIN, MAX_MINUTES_MAX) ?? DEFAULT_BROWSER_SETTINGS.max_minutes,
  };
}

export function settingsToStored(settings: BrowserSettings): { country: BrowserCountry; settings: StoredBrowserSettings } {
  const { country, ...rest } = settings;
  return { country, settings: rest };
}

/** The settings whose change gives the site another machine or another network address: it may ask to sign in again. */
export function identityChanges(before: BrowserSettings, after: BrowserSettings): Array<'country' | 'os' | 'proxy'> {
  const changed: Array<'country' | 'os' | 'proxy'> = [];
  if (before.country !== after.country) changed.push('country');
  if (before.os !== after.os) changed.push('os');
  if (before.proxy !== after.proxy || before.custom_proxy?.server !== after.custom_proxy?.server) changed.push('proxy');
  return changed;
}

/**
 * The fields of POST /v1/browsers these settings set. `customProxy`: the account's sealed credentials,
 * read at open. `profile` false: a session's own browser, the only one network `auto` reaches Platinum
 * as mode "auto" for; with a profile (an account) `auto` is the managed exit, never a moving one.
 */
export function browserCreateFields(
  settings: BrowserSettings,
  opts: { purpose: 'connect' | 'agent'; customProxy: CustomProxyCredentials | null; profile?: boolean },
): Record<string, unknown> {
  const fingerprint: Record<string, string> = { country: settings.country };
  if (settings.os !== 'auto') fingerprint.platform = settings.os;
  if (settings.locale) fingerprint.locale = settings.locale;
  if (settings.timezone) fingerprint.timezone = settings.timezone;
  // A person signs in through the live view: that browser is headful whatever the account's display says.
  const fields: Record<string, unknown> = { headful: opts.purpose === 'connect' || settings.display === 'headful', fingerprint };
  if (settings.proxy === 'auto' && opts.profile === false) fields.mode = 'auto';
  else if (settings.proxy === 'managed' || settings.proxy === 'auto') fields.proxy = { type: 'managed', country: settings.country };
  else if (settings.proxy === 'custom') {
    if (!opts.customProxy) throw new Error('a custom proxy needs its server');
    fields.proxy = { type: 'custom', ...opts.customProxy, country: settings.country };
  }
  if (settings.region) fields.region = settings.region;
  if (opts.purpose === 'agent' && settings.idle_minutes > 0) fields.idle_timeout_minutes = settings.idle_minutes;
  return fields;
}

/** Settings as a client reads them: the custom proxy's server, never its credentials. */
export type BrowserSettingsView = BrowserSettings;
