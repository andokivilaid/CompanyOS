/**
 * The one PostHog client in the mobile app (rules: `config.ts`). Call sites
 * use `analytics.track`, `analytics.screen` and `analytics.setUser`; nothing
 * else imports posthog-react-native.
 *
 * The client starts on the first auth answer (`setUser`, from `useAuth`), so a
 * signed-in person starts with their own user id and no anonymous id is merged
 * on every launch. Events sent before that wait in a queue. On a build that
 * must not report (`posthogProjectFor` is null) every call does nothing and
 * no client is created.
 */
import PostHog from 'posthog-react-native';

import {
  authKindOf,
  authMethodOf,
  isAllowedEvent,
  type AuthMethod,
  type MobileEvent,
  type PostHogProject,
  screenNameOf,
} from './config';

export interface AnalyticsUser {
  id: string;
  /** Supabase `created_at`. */
  created_at?: string;
  app_metadata?: { provider?: unknown };
}

type Properties = Record<string, string | number | boolean>;

export interface AnalyticsOptions {
  /** `ios` or `android`: one breakdown with the web app's `web` and `desktop`. */
  platform: string;
  appVersion: string;
  now?: () => number;
  /** A client for a test: the real SDK, built with test options. */
  createClient?: (project: PostHogProject, options: ConstructorParameters<typeof PostHog>[1]) => PostHog;
}

export interface Analytics {
  /**
   * The signed-in person, or null. `signedIn`: Supabase emitted `SIGNED_IN`. It
   * also emits that when it restores a stored session at launch, so a sign-in
   * counts (`auth_completed`) only after `authStarted` in this launch.
   */
  setUser(user: AnalyticsUser | null, signedIn?: boolean): void;
  track(event: MobileEvent, properties?: Properties): void;
  /** A route change: expo-router's `useSegments()` of the new route. */
  screen(segments: readonly string[]): void;
  /**
   * A sign-in starts in this launch: a sign-in button, or an auth callback link
   * (`method` unknown: the method of the button that started it, else the
   * user's Supabase provider).
   */
  authStarted(method?: string): void;
  /** A new person signed in on the phone and the app signed them out (login-only). */
  authRejected(): void;
  /** The client, once started. Tests flush it. */
  client(): PostHog | null;
}

const NOOP: Analytics = {
  setUser: () => {},
  track: () => {},
  screen: () => {},
  authStarted: () => {},
  authRejected: () => {},
  client: () => null,
};

export function createAnalytics(project: PostHogProject | null, options: AnalyticsOptions): Analytics {
  if (!project) return NOOP;
  const now = options.now ?? Date.now;
  const superProperties = {
    environment: project.environment,
    platform: options.platform,
    app_version: options.appVersion,
  };
  let client: PostHog | null = null;
  let userId: string | null = null;
  /** A sign-in this launch started and that has not finished. `method` null: not known yet. */
  let pending: { method: AuthMethod | null } | null = null;
  const queue: Array<(posthog: PostHog) => void> = [];

  const run = (action: (posthog: PostHog) => void): void => {
    try {
      if (client) action(client);
      else queue.push(action);
    } catch {
      // Telemetry must never take a feature down with it.
    }
  };

  const start = (user: AnalyticsUser | null): void => {
    const clientOptions: ConstructorParameters<typeof PostHog>[1] = {
      host: project.host,
      // Rule 3: ids live in memory only.
      persistence: 'memory',
      personProfiles: 'identified_only',
      ...(user ? { bootstrap: { distinctId: user.id, isIdentifiedId: true } } : {}),
      // Memory persistence makes every launch look like an install: `app_opened` replaces them.
      captureAppLifecycleEvents: false,
      // PostHog push messaging is not ours: Expo notifications deliver push.
      capturePushNotificationSubscriptions: false,
      capturePushNotificationOpened: false,
      // No flags, surveys or remote config: replay is off (rule 4) and nothing reads a flag.
      preloadFeatureFlags: false,
      disableRemoteFeatureFlags: true,
      sendFeatureFlagEvent: false,
      disableRemoteConfig: true,
      disableSurveys: true,
      enableSessionReplay: false,
      // Every event, also after `reset()`, carries the same three properties.
      before_send: (event) => {
        if (!event || !isAllowedEvent(event.event)) return null;
        return { ...event, properties: { ...event.properties, ...superProperties } };
      },
    };
    client = options.createClient
      ? options.createClient(project, clientOptions)
      : new PostHog(project.key, clientOptions);
    const ready = client;
    for (const action of queue.splice(0)) {
      try {
        action(ready);
      } catch {
        // Telemetry must never take a feature down with it.
      }
    }
  };

  const takeMethod = (user: AnalyticsUser | null): AuthMethod => {
    const method = pending?.method ?? authMethodOf(user?.app_metadata?.provider);
    pending = null;
    return method;
  };

  return {
    setUser(user, signedIn = false) {
      try {
        const nextId = user?.id ?? null;
        const changed = nextId !== userId;
        if (!client) start(user);
        else if (user && changed) {
          // Another person on the same launch starts from a fresh anonymous id, never merges.
          if (userId) client.reset();
          client.identify(user.id, { signed_up_at: user.created_at ?? '' });
        } else if (!user && userId) client.reset();
        if (user && changed && signedIn && pending) {
          client?.capture('auth_completed', {
            kind: authKindOf(user.created_at, now()),
            method: takeMethod(user),
          });
        }
        userId = nextId;
      } catch {
        // Telemetry must never take a feature down with it.
      }
    },
    track(event, properties) {
      run((posthog) => posthog.capture(event, properties));
    },
    screen(segments) {
      const name = screenNameOf(segments);
      run((posthog) => void posthog.screen(name));
    },
    authStarted(method) {
      // Android Google returns through the callback link: keep the method its button set.
      pending = { method: method ? authMethodOf(method) : (pending?.method ?? null) };
    },
    authRejected() {
      const method = takeMethod(null);
      run((posthog) => posthog.capture('auth_rejected', { method, reason: 'no_account' }));
    },
    client: () => client,
  };
}
