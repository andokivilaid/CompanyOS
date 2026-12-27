/**
 * PostHog rules for the mobile app. Pure: no React Native, no posthog import.
 * `analytics.ts` applies them; `config.test.ts` pins them. The web app's rules
 * are in `apps/web/src/lib/analytics/posthog-config.ts`, and both report to
 * one project, so a person's phone, browser and API events meet on their
 * Supabase user id.
 *
 * 1. Where to send. Only a release build that talks to Kortix cloud
 *    (`api.kortix.com`) reports, as `environment: production`. A self-hosted
 *    instance, a dev build (`__DEV__`) and a build for dev or staging send
 *    nothing: no client is created. A local run opts in with
 *    EXPO_PUBLIC_POSTHOG_KEY (your own project) and reports as `local`.
 * 2. What an event may say. Event names are a closed list (`MOBILE_EVENTS`).
 *    Properties are kinds and our own route names: never an email, a name, a
 *    prompt, a file name or anything a person typed. A screen is the route
 *    file's template (`/projects/:id/sessions`), never its ids.
 * 3. No identifier stays on the phone. The client keeps its ids in memory
 *    (`persistence: 'memory'`): before sign-in every launch is a new
 *    anonymous visitor, as on the web without cookie consent. A signed-in
 *    person starts with their own user id.
 * 4. No session replay and no tap autocapture (decision 2026-11-30).
 */

/** EU Cloud project 334925 (Kortix). Public: a write-only client key, the web app's key. */
export const POSTHOG_PROJECT_KEY = 'phc_nPL2v9FLjKUyXvaabr4tdvCCRTCUw4nUt6GqsnAeTAHs';
/** EU Cloud ingestion. The phone sends there directly: ad blockers do not run in the app. */
export const POSTHOG_HOST = 'https://eu.i.posthog.com';

/** Kortix cloud's API, the only backend whose release builds report. */
const PRODUCTION_API_ORIGIN = 'https://api.kortix.com';

export type AnalyticsEnvironment = 'production' | 'local';

export interface PostHogProject {
  key: string;
  host: string;
  environment: AnalyticsEnvironment;
}

export interface ProjectInput {
  /** The API base the app talks to (`API_URL`): the build's, or the chosen self-hosted instance's. */
  backendUrl: string;
  /** `__DEV__`: a Metro development build. */
  dev: boolean;
  /** EXPO_PUBLIC_POSTHOG_KEY: enables a local run against your own project, nothing else. */
  localKey?: string;
  /** EXPO_PUBLIC_POSTHOG_HOST: a local capture sink for that run. */
  localHost?: string;
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Rule 1: a release build that talks to Kortix cloud. The error reporter (`lib/error-reporting`) follows it too. */
export function isCloudRelease({ backendUrl, dev }: Pick<ProjectInput, 'backendUrl' | 'dev'>): boolean {
  return !dev && originOf(backendUrl) === PRODUCTION_API_ORIGIN;
}

/** The project this build reports to, or null when it must not report at all. */
export function posthogProjectFor(input: ProjectInput): PostHogProject | null {
  if (input.localKey?.startsWith('phc_')) {
    // A key in the environment marks a local verification run: it never reports as production.
    if (!input.dev) return null;
    return { key: input.localKey, host: input.localHost || POSTHOG_HOST, environment: 'local' };
  }
  if (!isCloudRelease(input)) return null;
  return { key: POSTHOG_PROJECT_KEY, host: POSTHOG_HOST, environment: 'production' };
}

/** Events the app sends by name. PostHog's own `$screen` and `$identify` come from the SDK. */
export const MOBILE_EVENTS = [
  /** The app came to the foreground. `launch`: `cold` (process start) or `resume`. */
  'app_opened',
  /** A sign-in finished and the app let the person in. `kind`: `signup` or `login`. `method`. */
  'auth_completed',
  /**
   * A new person signed in with Apple or Google on the phone, and the app signed them out:
   * mobile is login-only (`lib/auth/mobile-admission.ts`). `method`, `reason`.
   */
  'auth_rejected',
  /**
   * A new person answered "How did you hear about Kortix?" (`HeardFromQuestion`), as on the
   * web. `question`: `heard_from`. `answer`: an id of `@kortix/shared/heard-from`, or `skipped`.
   */
  'signup_question_answered',
] as const;

export type MobileEvent = (typeof MOBILE_EVENTS)[number];

/** SDK events that pass the closed list: screen views and identity. Everything else is dropped. */
const SDK_EVENTS = ['$screen', '$identify', '$set'] as const;

const ALLOWED_EVENTS: ReadonlySet<string> = new Set<string>([...MOBILE_EVENTS, ...SDK_EVENTS]);

/** Whether an event may leave the phone (`before_send`). */
export function isAllowedEvent(event: string): boolean {
  return ALLOWED_EVENTS.has(event);
}

/**
 * The screen name for the route the app shows: the file path of the route,
 * from expo-router's `useSegments()`. Groups (`(settings)`) go, a dynamic
 * segment becomes `:id`, and a segment that is not a plain file name becomes
 * `:id` too. `['projects', '[id]', 'sessions']` → `/projects/:id/sessions`.
 */
export function screenNameOf(segments: readonly string[]): string {
  const parts: string[] = [];
  for (const segment of segments) {
    if (/^\(.*\)$/.test(segment)) continue;
    if (segment === 'index') continue;
    parts.push(/^[a-z0-9_+-]+$/i.test(segment) ? segment : ':id');
  }
  return `/${parts.join('/')}`;
}

export const AUTH_METHODS = ['apple', 'google', 'github', 'email', 'sso'] as const;
export type AuthMethod = (typeof AUTH_METHODS)[number] | 'other';

/** A sign-in method as one of our kinds. Supabase's provider names `sso:<id>` for SAML. */
export function authMethodOf(raw: unknown): AuthMethod {
  if (typeof raw !== 'string') return 'other';
  const value = raw.toLowerCase();
  if (value === 'sso' || value.startsWith('sso:')) return 'sso';
  return (AUTH_METHODS as readonly string[]).includes(value) ? (value as AuthMethod) : 'other';
}

/** An account this young at sign-in is a sign-up (a web registration handed back to the app). */
export const SIGNUP_WINDOW_MS = 10 * 60 * 1000;

export function authKindOf(createdAt: string | undefined, now: number): 'signup' | 'login' {
  const created = createdAt ? Date.parse(createdAt) : Number.NaN;
  return Number.isFinite(created) && now - created < SIGNUP_WINDOW_MS ? 'signup' : 'login';
}
