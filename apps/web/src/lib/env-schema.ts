/**
 * The public runtime config: its shape, defaults and checks. Plain TypeScript,
 * no schema library: the root layout ships this module to every page, the
 * signed-out landing included.
 */
export interface RuntimeEnv {
  /**
   * EITHER an absolute http(s) URL (e.g. "http://127.0.0.1:54321") — used
   * server-side where the runtime reaches Supabase directly, and in normal
   * deployments — OR a root-relative path (e.g. "/supabase") — used in the
   * sandbox preview so the BROWSER hits the SAME origin it's served from and the
   * preview proxy rewrites it to the in-sandbox Supabase (single-origin proxy,
   * no CORS, no exposed port). The browser client resolves the relative value
   * against `window.location.origin` before handing it to supabase-js (which
   * requires an absolute URL). Mirrors BACKEND_URL below.
   */
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  /**
   * EITHER an absolute http(s) URL (e.g. "http://localhost:8008/v1") — used
   * server-side where `new URL(...)` needs an absolute base, and in normal
   * deployments — OR a root-relative path (e.g. "/v1") — used in the sandbox
   * preview so the BROWSER hits the SAME origin it's served from and the preview
   * proxy rewrites it to the in-sandbox API (single-origin proxy, no CORS, no
   * exposed port). Server-side callers that build a URL must resolve the
   * absolute `process.env.BACKEND_URL` rather than this (possibly relative)
   * public value.
   */
  BACKEND_URL: string;
  /** Publicly-reachable API ORIGIN (scheme://host, no /v1) for webhooks that
   *  EXTERNAL services (e.g. Slack) must call. BACKEND_URL can't serve this: in
   *  local dev it's intentionally localhost so the BROWSER talks to the API
   *  directly. This carries the same public origin sandbox callbacks use — the
   *  dev Cloudflare tunnel locally, the real API origin in prod. Optional;
   *  callers fall back to BACKEND_URL when unset. */
  WEBHOOK_BASE_URL?: string;
  /** Whether billing/paywall UI is enabled. Mirrors the backend's
   *  KORTIX_BILLING_INTERNAL_ENABLED. Set via NEXT_PUBLIC_BILLING_ENABLED. */
  BILLING_ENABLED: boolean;
  /** CLOUD-ONLY. Whether Kortix's own managed model lineup ("Managed ·
   *  Included with your plan") can appear in the UI at all. Mirrors the
   *  backend's KORTIX_MANAGED_PROVIDER_ENABLED, which already empties the
   *  served model catalog when off — this lets a surface that reasons about
   *  connected providers independently of that catalog (e.g. the LLM
   *  Provider "Connected" list) hide the managed entry outright instead of
   *  showing it with zero models. Off by default (self-host); Kortix Cloud
   *  sets NEXT_PUBLIC_MANAGED_PROVIDER_ENABLED / KORTIX_PUBLIC_MANAGED_PROVIDER_ENABLED
   *  to 'true'. */
  MANAGED_PROVIDER_ENABLED: boolean;
  /** Whether Composio-backed "Connect your tools" / connector-catalogue UI is
   *  enabled. Cloud has Composio configured, so this defaults true; a
   *  self-host without Composio credentials turns it off. Set via
   *  KORTIX_PUBLIC_CONNECTORS_ENABLED / NEXT_PUBLIC_CONNECTORS_ENABLED. */
  CONNECTORS_ENABLED: boolean;
  /** Self-host: redirect unauthenticated visitors hitting "/" straight to
   *  /auth instead of the marketing landing page. Set via
   *  KORTIX_PUBLIC_DISABLE_LANDING_PAGE / NEXT_PUBLIC_DISABLE_LANDING_PAGE. */
  DISABLE_LANDING_PAGE: boolean;
  /** /services and /case-studies, and every link to them. Off unless
   *  KORTIX_PUBLIC_SERVICES_PAGES_ENABLED / NEXT_PUBLIC_SERVICES_PAGES_ENABLED
   *  is "true" (dev sets it) or the app runs under `next dev`. */
  SERVICES_PAGES_ENABLED: boolean;
  /** Standalone Goals discovery and creation. Existing goal links still work when
   *  off. Off unless KORTIX_PUBLIC_STANDALONE_GOALS_ENABLED /
   *  NEXT_PUBLIC_STANDALONE_GOALS_ENABLED is "true". */
  STANDALONE_GOALS_ENABLED: boolean;
  /** Loopmaxxing, the developer landing: the /loopmaxxing page and the
   *  loopmaxxing.sh host. Off unless KORTIX_PUBLIC_LOOPMAXXING_ENABLED /
   *  NEXT_PUBLIC_LOOPMAXXING_ENABLED is "true" or the app runs under
   *  `next dev`. */
  LOOPMAXXING_ENABLED: boolean;
  /** Loopmaxxing is announced: the announcement bar on the marketing site
   *  links to it and search engines may index the page. Needs
   *  LOOPMAXXING_ENABLED. Off unless KORTIX_PUBLIC_LOOPMAXXING_ANNOUNCED /
   *  NEXT_PUBLIC_LOOPMAXXING_ANNOUNCED is "true" (dev, staging and prod set
   *  it) or the app runs under `next dev`. */
  LOOPMAXXING_ANNOUNCED: boolean;
  /** Self-host account-creation restriction: hides "New account" affordances
   *  (accounts page header button + empty-state CTA, account-switcher
   *  dropdown item) for non-platform-admins. Mirrors the backend's
   *  KORTIX_RESTRICT_ACCOUNT_CREATION, which 403s POST /v1/accounts for
   *  everyone except a platform admin — this is UI-only convenience, the
   *  backend gate is authoritative either way. Signups/teams/SSO are
   *  unaffected; only creating an ADDITIONAL/org account is gated. Off by
   *  default (cloud); the self-host CLI defaults this to 'true'. Set via
   *  KORTIX_PUBLIC_RESTRICT_ACCOUNT_CREATION / NEXT_PUBLIC_RESTRICT_ACCOUNT_CREATION. */
  RESTRICT_ACCOUNT_CREATION: boolean;
  APP_URL: string;
  /** Self-host/local override for the sandbox id; empty in cloud (the active
   *  session runtime sandbox is the source of truth). No legacy 'kortix-sandbox'
   *  default — that masked the real sandbox and produced 403s on cloud sessions. */
  SANDBOX_ID: string;
  /** Comma-separated list of social auth providers to surface on the auth page (e.g. "google"). Empty = none. */
  AUTH_PROVIDERS: string;
  /** Comma-separated list of email auth methods to surface on the auth page (e.g. "magic,password"). */
  AUTH_METHODS: string;
  /** Unified platform version (root VERSION file) — surfaced for the UI footer / about. */
  VERSION: string;
  /** Error-tracking DSN for the browser (a public key). Unset = no telemetry.
   *  Set via NEXT_PUBLIC_SENTRY_DSN. */
  SENTRY_DSN?: string;
  /** Stripe's publishable key, for the card forms on our own pages. A deployed
   *  image is built without it, so the page reads it at runtime. Set via
   *  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY. */
  STRIPE_PUBLISHABLE_KEY?: string;
  /** Environment name on every browser error event; sentry.options.ts falls back
   *  to 'dev'. Set via NEXT_PUBLIC_KORTIX_ENV. */
  KORTIX_ENV?: string;
}

const DEFAULTS = {
  BILLING_ENABLED: false,
  MANAGED_PROVIDER_ENABLED: false,
  CONNECTORS_ENABLED: true,
  DISABLE_LANDING_PAGE: false,
  SERVICES_PAGES_ENABLED: false,
  STANDALONE_GOALS_ENABLED: false,
  LOOPMAXXING_ENABLED: false,
  LOOPMAXXING_ANNOUNCED: false,
  RESTRICT_ACCOUNT_CREATION: false,
  APP_URL: 'http://localhost:3000',
  SANDBOX_ID: '',
  AUTH_PROVIDERS: '',
  AUTH_METHODS: 'magic,password',
  VERSION: 'dev',
};

/** The scheme of an absolute URL, or null. `URL.canParse` is missing on Safari 16. */
function scheme(value: string): string | null {
  try {
    return new URL(value).protocol;
  } catch {
    return null;
  }
}

/** An absolute http(s) URL, or a root-relative path (same-origin proxy). */
function isBaseUrl(value: string): boolean {
  return value.startsWith('/') || ['http:', 'https:'].includes(scheme(value) ?? '');
}

/** Applies the defaults. Throws when a required value is missing or malformed. */
export function parseRuntimeEnv(raw: Partial<RuntimeEnv>): RuntimeEnv {
  const env: RuntimeEnv = {
    SUPABASE_URL: '',
    SUPABASE_ANON_KEY: '',
    BACKEND_URL: '',
    ...DEFAULTS,
    ...Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined)),
  };
  if (!isBaseUrl(env.SUPABASE_URL)) {
    throw new Error('SUPABASE_URL must be an absolute http(s) URL or a root-relative path (e.g. "/supabase")');
  }
  if (!env.SUPABASE_ANON_KEY) throw new Error('SUPABASE_ANON_KEY is required');
  if (!isBaseUrl(env.BACKEND_URL)) {
    throw new Error('BACKEND_URL must be an absolute http(s) URL or a root-relative path (e.g. "/v1")');
  }
  env.APP_URL = env.APP_URL.trim();
  if (!scheme(env.APP_URL)) throw new Error('APP_URL must be a valid URL');
  return env;
}
