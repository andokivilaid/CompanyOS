'use client';

/**
 * Global client hosts mounted once by the root layout.
 *
 * Each host renders nothing on first paint: it either waits for a store, a
 * query, or a user event, or it only runs effects. So each one is a
 * `next/dynamic({ ssr: false })` chunk that loads after hydration instead of a
 * part of the root layout's entry JS. `React.lazy()` in the server layout did
 * not split these: every client reference still shipped in the layout entry.
 *
 * A `dynamic` host that renders always still downloads on every page, the
 * signed-out landing included. So a host only the signed-in app needs also
 * waits for its cause: a signed-in user, a page with workspace content, an
 * act-as grant.
 */

// Not dynamic itself: one flag that loads the heavy dialog body on the first
// open. Deep import so the root chunk does not pull the files barrel.
import { FilePreviewHost } from '@kortix/ui/files/file-preview-host';
// Not dynamic: it must see the requests the first route starts at hydration.
import { ScreenTimingHost } from '@/components/analytics/screen-timing-host';
import { useAuth } from '@/features/providers/auth-provider';
import { isPrivatePath } from '@/lib/analytics/posthog-config';
import { useImpersonation } from '@kortix/sdk/react';
import { isDesktop } from '@kortix/ui/internal/lib/desktop';
import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import { useState, useSyncExternalStore } from 'react';

const Analytics = dynamic(() => import('@vercel/analytics/react').then((mod) => mod.Analytics), {
  ssr: false,
});
const SpeedInsights = dynamic(
  () => import('@vercel/speed-insights/next').then((mod) => mod.SpeedInsights),
  { ssr: false },
);
const PostHogHost = dynamic(
  () => import('@/components/analytics/posthog-host').then((mod) => mod.PostHogHost),
  { ssr: false },
);
const RouteChangeTracker = dynamic(
  () => import('@/components/analytics/route-change-tracker').then((mod) => mod.RouteChangeTracker),
  { ssr: false },
);
const AuthEventTracker = dynamic(
  () => import('@/components/analytics/auth-event-tracker').then((mod) => mod.AuthEventTracker),
  { ssr: false },
);
const LocalhostLinkInterceptor = dynamic(
  () =>
    import('@/components/localhost-link-interceptor').then((mod) => mod.LocalhostLinkInterceptor),
  { ssr: false },
);
const TurnAttentionBadge = dynamic(
  () => import('@/components/turn-attention-badge').then((mod) => mod.TurnAttentionBadge),
  { ssr: false },
);
const PwaClient = dynamic(() => import('@/components/pwa/pwa-client').then((mod) => mod.PwaClient), {
  ssr: false,
});
const DesktopUrlPrompt = dynamic(
  () => import('@/components/desktop/desktop-url-prompt').then((mod) => mod.DesktopUrlPrompt),
  { ssr: false },
);
const MaintenanceBannerHost = dynamic(
  () =>
    import('@/components/announcements/maintenance-banner-host').then(
      (mod) => mod.MaintenanceBannerHost,
    ),
  { ssr: false },
);
const ImpersonationBanner = dynamic(
  () =>
    import('@/components/impersonation/impersonation-banner').then(
      (mod) => mod.ImpersonationBanner,
    ),
  { ssr: false },
);

const noopSubscribe = () => () => {};

/** True only in the desktop shell's webview. False on the server and on web. */
function useIsDesktop(): boolean {
  return useSyncExternalStore(noopSubscribe, isDesktop, () => false);
}

/** True from the first time `cause` holds. A host that has work to finish stays mounted. */
function useOnce(cause: boolean): boolean {
  const [seen, setSeen] = useState(cause);
  if (cause && !seen) setSeen(true);
  return seen;
}

/**
 * Hosts that need no provider beyond I18n/Auth. `vercel` comes from the server
 * (`process.env.VERCEL` is not inlined into client bundles).
 */
export function RootClientHosts({ vercel }: { vercel: boolean }) {
  const desktop = useIsDesktop();
  const { user } = useAuth();
  const pathname = usePathname();
  return (
    <>
      {desktop ? <DesktopUrlPrompt /> : null}
      {/* Finished turns belong to a signed-in user. The desktop shell also needs
          it signed out: mounting clears the Dock badge the last page left. */}
      {user || desktop ? <TurnAttentionBadge /> : null}
      {vercel ? <Analytics /> : null}
      {vercel ? <SpeedInsights /> : null}
      <PostHogHost />
      <RouteChangeTracker />
      <AuthEventTracker />
      {/* Sandbox, App and artifact links: only pages with workspace content hold them. */}
      {isPrivatePath(pathname) ? <LocalhostLinkInterceptor /> : null}
      {/* The desktop shell neither registers the worker nor installs the app. */}
      {desktop ? null : <PwaClient />}
    </>
  );
}

/** Hosts that read React Query — mount inside `ReactQueryProvider`. */
export function RootQueryHosts() {
  // Once, not while: the banner's exit clears the grant before its reload runs.
  const actingAs = useOnce(useImpersonation() !== null);
  return (
    <>
      {/* Global maintenance/incident banner (info/warning/critical). */}
      <MaintenanceBannerHost />
      {/* Fallback file-preview modal for surfaces with no session side panel
          (dashboard, project pages). */}
      <FilePreviewHost />
      {/* Act-as banner. Mounted at the ROOT, not under (app): a platform admin
          acting as a customer carries the grant on every request from this
          tab, including the admin console and account settings, so the
          banner has to be true everywhere too. Renders nothing when no grant
          is held. */}
      {actingAs ? <ImpersonationBanner /> : null}
      {/* `screen_ready`: how long each screen takes to show its data. */}
      <ScreenTimingHost />
    </>
  );
}
