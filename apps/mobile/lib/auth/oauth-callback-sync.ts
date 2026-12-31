/**
 * Coordinates in-flight auth callback exchanges between `DeepLinkHandler`
 * (`app/_layout.tsx`), `app/auth/callback.tsx`, and the Android OAuth watcher
 * in `hooks/useAuth.ts`.
 *
 * Prevents slow-network `exchangeCodeForSession` / `setSession` calls from
 * racing fixed timers, falsely failing OAuth, or disarming `oauth-admission`.
 */

let activeExchanges = 0;
let waiters: Array<() => void> = [];

function notifyWaiters(): void {
  if (activeExchanges > 0 || waiters.length === 0) return;
  const current = waiters;
  waiters = [];
  for (const resolve of current) resolve();
}

export function beginAuthCallbackExchange(): () => void {
  activeExchanges += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    activeExchanges = Math.max(0, activeExchanges - 1);
    notifyWaiters();
  };
}

export function isAuthCallbackExchanging(): boolean {
  return activeExchanges > 0;
}

export function waitForAuthCallbackExchange(): Promise<void> {
  if (activeExchanges === 0) return Promise.resolve();
  return new Promise((resolve) => {
    waiters.push(resolve);
  });
}
