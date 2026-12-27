/**
 * Where a new person came from: the site that sent them and the campaign tags
 * of the first page they opened. The sign-in page hands it to the server with
 * the sign-up, because the browser forgets it on the way through Google
 * (`apps/web/src/lib/analytics/signup-source.ts`). It is stored once as
 * `user_metadata.signup_source` and reported with `user_signed_up`
 * (`apps/api/src/accounts/core/signup-event.ts`).
 *
 * `user_metadata` is writable by its owner, and the value crosses a URL, so
 * every reader passes it through `cleanSignupSource`. Telemetry only: it never
 * decides access, price or plan.
 */

export const SIGNUP_UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const;
export type SignupUtmKey = (typeof SIGNUP_UTM_KEYS)[number];

export type SignupSource = {
  /** Host of the site that sent them (`www.google.com`), or `direct`. Absent: not known. */
  referrer?: string;
  /** The first page of ours they opened, as a path (`/stories/go-home`). */
  landing_path?: string;
} & Partial<Record<SignupUtmKey, string>>;

/** The key in `user_metadata`, the query parameter of `/auth/callback` and the form field of an email sign-up. */
export const SIGNUP_SOURCE_KEY = 'signup_source';
/** Longer is not ours: five tags of 100 characters, a host and a path stay under it. */
const MAX_ENCODED = 1500;

const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,98}[a-z0-9])?$/;
const PATH = /^\/[\w\-./:%~]{0,119}$/;

/** A campaign tag as we may keep it: short, one line, and never an email address. */
function cleanTag(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const tag = value.replace(/\s+/g, ' ').trim().slice(0, 100);
  return tag && !tag.includes('@') && !/%40/i.test(tag) ? tag : undefined;
}

/** The known fields with a valid value, or null when nothing says where they came from. */
export function cleanSignupSource(value: unknown): SignupSource | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const source: SignupSource = {};
  if (typeof raw.referrer === 'string' && HOST.test(raw.referrer)) source.referrer = raw.referrer;
  for (const key of SIGNUP_UTM_KEYS) {
    const tag = cleanTag(raw[key]);
    if (tag) source[key] = tag;
  }
  if (!source.referrer && !source.utm_source) return null;
  if (typeof raw.landing_path === 'string' && PATH.test(raw.landing_path)) source.landing_path = raw.landing_path;
  return source;
}

/** Base64url: no character a redirect allow list could read as a separator. */
export function encodeSignupSource(source: SignupSource): string {
  const bytes = new TextEncoder().encode(JSON.stringify(source));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The source a sign-in request carried. Anything malformed is null. */
export function decodeSignupSource(encoded: unknown): SignupSource | null {
  if (typeof encoded !== 'string' || !encoded || encoded.length > MAX_ENCODED) return null;
  try {
    const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
    return cleanSignupSource(JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)))));
  } catch {
    return null;
  }
}

/**
 * The source as analytics properties. `signup_source` is the one to break a
 * chart down by: the campaign's source, else the site that sent them, else
 * `direct`.
 */
export function signupSourceProperties(source: SignupSource): Record<string, string> {
  const properties: Record<string, string> = { signup_source: (source.utm_source ?? source.referrer)! };
  for (const [key, value] of Object.entries(source)) if (value) properties[`signup_${key}`] = value;
  return properties;
}
