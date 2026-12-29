'use client';

/**
 * The top of Preview: what is live in this session, as pictures, in one row.
 *
 * Order is the order a person checks them in while the agent works:
 * 1. the artifacts this session published (`created_by_session_id`), plus any
 *    the agent `show`ed from elsewhere;
 * 2. the pages it showed (`show` with a URL: a port in its computer, a site);
 * 3. the Agent browser (flag `platinum_browser`), live through a view link;
 * 4. the Agent desktop, as a screenshot from voxl every 5 s.
 *
 * The desktop card is a still image on purpose: voxl sizes the desktop to the
 * first viewer, so a small live frame here would shrink the real screen.
 *
 * A card opens its own panel (artifact, Agent browser, desktop) or navigates
 * this browser to the page. Nothing renders while the session has nothing live.
 */

import { parseArtifactUrl, parseLocalhostUrl, probePreviewPort, type Artifact, type PreviewPortProbe } from '@kortix/sdk';
import {
  useArtifact,
  useArtifacts,
  useFeatureFlag,
  useHasSessionDesktop,
  useSessionBrowser,
  useSessionBrowserLiveLink,
} from '@kortix/sdk/react';
import { GlobeIcon, MonitorIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

import { ArtifactFrame, artifactFrameKey } from '../artifacts';
import { framePolicy } from '../files/viewer/preview-policy';
import { useTranslations } from '../i18n';
import { usePreviewFrameUrl } from '../internal/hooks/use-preview-frame-url';
import { useSandboxProxy } from '../internal/hooks/use-sandbox-proxy';
import { cn } from '../lib/utils';
import { useSessionIds } from '../providers/session-ids';
import { openInChatSidePanel } from '../internal/stores/chat-side-panel-store';
import { openSessionQuickView } from '../internal/stores/open-session-quick-view';
import { useOptionalSessionPanel } from '../internal/stores/session-panel-context';

const DESKTOP_SCREENSHOT = 'http://localhost:6901/screenshot';
const DESKTOP_REFRESH_MS = 5_000;
const BROWSER_LIVE_STATES = new Set(['running', 'unresponsive', 'resuming']);
/** A view link lives 15 minutes; the card takes a new one before that. */
const BROWSER_LINK_REFRESH_MS = 12 * 60_000;
const MAX_ARTIFACTS = 12;
/** The last view link per session, so going back to Preview's home shows the browser at once. */
const viewLinks = new Map<string, { url: string; at: number }>();
/** How often a page card asks whether its port still answers. */
const PORT_PROBE_MS = 10_000;

// Frames scale a 4× page into the card, the way the artifact gallery draws its cards.
const SCALED_FRAME = 'pointer-events-none absolute top-0 left-0 h-[400%] w-[400%] origin-top-left scale-25 border-0';

function subscribeVisibility(onChange: () => void) {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
}
const tabVisible = () => document.visibilityState === 'visible';

export function BrowserLiveRow({ onOpenUrl }: { onOpenUrl: (url: string) => void }) {
  const t = useTranslations('browserLive');
  const { projectId, sessionId } = useSessionIds();
  const panel = useOptionalSessionPanel();
  const visible = useSyncExternalStore(subscribeVisibility, tabVisible, () => true);

  const published = useArtifacts(sessionId ? projectId : null, { session_id: sessionId, limit: MAX_ARTIFACTS });
  const sessionArtifacts = sessionId ? (published.data ?? []) : [];
  const listed = new Set(sessionArtifacts.map((artifact) => artifact.artifact_id));
  const outputs = [...(panel?.files ?? []), ...(panel?.apps ?? [])];
  // Shown artifacts this session did not publish (an older one the agent handed over).
  const shownArtifacts = outputs
    .flatMap((output) => (output.kind === 'artifact' ? [parseArtifactUrl(output.url)?.artifactId] : []))
    .filter((id): id is string => !!id && !listed.has(id));
  const pages = (panel?.apps ?? []).flatMap((output) => (output.kind === 'app' && !output.sandboxId ? [output] : []));

  const cloudBrowser = useFeatureFlag(projectId ?? null, 'platinum_browser').enabled;
  const hasDesktop = useHasSessionDesktop() === true;

  const openArtifact = (url: string, name: string) => {
    if (panel) panel.handleOpenOutput({ kind: 'artifact', url, callID: `live:${url}`, name, shown: true });
    // Beside an Agent's chat it takes a tab of its own.
    else if (!openInChatSidePanel({ kind: 'artifact', url })) openSessionQuickView('browser', 'preview', { url });
  };

  if (!sessionArtifacts.length && !shownArtifacts.length && !pages.length && !cloudBrowser && !hasDesktop) return null;

  return (
    <section className="flex flex-col gap-0.5 px-8 pt-6">
      <h3 className="text-muted-foreground px-2 pb-1.5 text-xs font-medium">{t('title')}</h3>
      <div className="flex gap-3 overflow-x-auto px-2 pb-2">
        {sessionArtifacts.map((artifact) => (
          <ArtifactCard key={artifact.artifact_id} artifact={artifact} onOpen={openArtifact} />
        ))}
        {[...new Set(shownArtifacts)].map((artifactId) => (
          <ShownArtifactCard key={artifactId} projectId={projectId} artifactId={artifactId} onOpen={openArtifact} />
        ))}
        {pages.map((page) => (
          <PageCard key={page.url} url={page.url} title={page.title ?? page.name} onOpen={onOpenUrl} visible={visible} />
        ))}
        {cloudBrowser && projectId && sessionId ? (
          <AgentBrowserCard projectId={projectId} sessionId={sessionId} visible={visible} />
        ) : null}
        {hasDesktop ? <AgentDesktopCard visible={visible} /> : null}
      </div>
    </section>
  );
}

/** One card: the picture, then the name and one line of state under it. */
function LiveCard({
  label,
  meta,
  live = false,
  onOpen,
  children,
}: {
  label: string;
  meta: ReactNode;
  live?: boolean;
  onOpen: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      data-slot="browser-live-card"
      className="group flex max-w-60 min-w-40 flex-1 basis-0 cursor-pointer flex-col gap-1.5 text-left focus-visible:outline-none"
    >
      <span className="bg-background group-hover:border-foreground/20 group-focus-visible:border-foreground/20 relative aspect-[16/10] w-full overflow-hidden rounded-lg border transition-colors">
        {children}
      </span>
      <span className="flex min-w-0 flex-col px-0.5">
        <span className="text-foreground truncate text-sm font-medium">{label}</span>
        <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
          {live ? <span aria-hidden className="bg-kortix-green size-1.5 shrink-0 rounded-full" /> : null}
          <span className="truncate">{meta}</span>
        </span>
      </span>
    </button>
  );
}

function Placeholder({ children }: { children: ReactNode }) {
  return <span className="bg-muted text-muted-foreground absolute inset-0 flex items-center justify-center">{children}</span>;
}

function ArtifactCard({ artifact, onOpen }: { artifact: Artifact; onOpen: (url: string, name: string) => void }) {
  const t = useTranslations('browserLive');
  return (
    <LiveCard label={artifact.title} meta={t('artifact')} onOpen={() => onOpen(artifact.web_url, artifact.title)}>
      {artifact.view_url ? (
        <ArtifactFrame frameKey={artifactFrameKey(artifact)} preview src={artifact.view_url} title={artifact.title} className={SCALED_FRAME} />
      ) : null}
    </LiveCard>
  );
}

function ShownArtifactCard({
  projectId,
  artifactId,
  onOpen,
}: {
  projectId?: string;
  artifactId: string;
  onOpen: (url: string, name: string) => void;
}) {
  const detail = useArtifact(projectId, artifactId).data;
  if (!detail) return null;
  return <ArtifactCard artifact={detail} onOpen={onOpen} />;
}

/** A page the agent showed: a port in its computer renders live; a site shows its host. */
function PageCard({ url, title, onOpen, visible }: { url: string; title: string; onOpen: (url: string) => void; visible: boolean }) {
  const t = useTranslations('browserLive');
  const local = parseLocalhostUrl(url);
  const { proxyUrl, isReady } = useSandboxProxy();
  const frame = usePreviewFrameUrl(local ? url : '', local ? (proxyUrl(url) ?? '') : '').url;
  const probe = usePortProbe(local && isReady ? frame : null, visible);
  const up = probe === 'reachable';
  // The frame shows until the port is known down, so a remount does not flash the placeholder.
  const down = probe === 'unreachable';
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    // Not a URL the card can shorten: show it as given.
  }
  return (
    <LiveCard
      label={title}
      meta={!local ? host : down ? `${t('port', { port: local.port })} · ${t('notRunning')}` : t('port', { port: local.port })}
      live={up}
      onOpen={() => onOpen(url)}
    >
      {!down && isReady && frame ? (
        <iframe
          src={frame}
          title={title}
          tabIndex={-1}
          aria-hidden
          sandbox={framePolicy('app', frame).sandbox}
          className={SCALED_FRAME}
        />
      ) : (
        <Placeholder>
          <GlobeIcon className="size-5" />
        </Placeholder>
      )}
    </LiveCard>
  );
}

function AgentBrowserCard({ projectId, sessionId, visible }: { projectId: string; sessionId: string; visible: boolean }) {
  const t = useTranslations('browserLive');
  const tBrowser = useTranslations('sessionCloudBrowser');
  const status = useSessionBrowser(projectId, sessionId, { enabled: visible });
  const mint = useSessionBrowserLiveLink(projectId, sessionId);
  const key = `${projectId}:${sessionId}`;
  const [link, setLinkState] = useState<{ url: string; at: number } | null>(() => {
    const kept = viewLinks.get(key);
    return kept && Date.now() - kept.at < BROWSER_LINK_REFRESH_MS ? kept : null;
  });
  const setLink = (next: { url: string; at: number } | null) => {
    if (next) viewLinks.set(key, next);
    else viewLinks.delete(key);
    setLinkState(next);
  };
  const browser = status.data?.browser ?? null;
  const live = !!browser && BROWSER_LIVE_STATES.has(browser.state);
  const identity = browser ? `${browser.kind}:${browser.account ?? ''}` : null;

  // A new browser (the agent closed it, or it started again) needs a new link.
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (!identity) return;
    if (seen.current && seen.current !== identity) setLink(null);
    seen.current = identity;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity]);
  useEffect(() => {
    // The frame shows only while the browser runs; a link that aged out is taken again below.
    if (!live || !visible) return;
    const take = () =>
      mint.mutateAsync('view').then(
        (next) => setLink({ url: next.url, at: Date.now() }),
        () => setLink(null),
      );
    if (!link) {
      void take();
      return;
    }
    const timer = setTimeout(() => void take(), Math.max(1_000, link.at + BROWSER_LINK_REFRESH_MS - Date.now()));
    return () => clearTimeout(timer);
    // `mint` changes identity every render; the link and the state drive this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, visible, link]);

  const activity = browser?.activity ?? null;
  const meta = !browser
    ? t('browserIdle')
    : browser.state === 'starting'
      ? tBrowser('starting')
      : !live
        ? t('browserStopped')
        : activity?.kind === 'waiting'
          ? tBrowser('requested', { reason: activity.detail ?? '' })
          : activity?.kind === 'page' && activity.detail
            ? tBrowser('onPage', { host: activity.detail })
            : t('watching');

  return (
    <LiveCard label={tBrowser('title')} meta={meta} live={live} onOpen={() => openSessionQuickView('cloud-browser', 'preview')}>
      {live && link ? (
        <iframe
          key={link.url}
          src={link.url}
          title={tBrowser('title')}
          tabIndex={-1}
          aria-hidden
          referrerPolicy="no-referrer"
          className={SCALED_FRAME}
        />
      ) : (
        <Placeholder>
          <GlobeIcon className="size-5" />
        </Placeholder>
      )}
    </LiveCard>
  );
}

function AgentDesktopCard({ visible }: { visible: boolean }) {
  const t = useTranslations('browserLive');
  const { proxyUrl, isReady } = useSandboxProxy();
  const shot = usePreviewFrameUrl(DESKTOP_SCREENSHOT, proxyUrl(DESKTOP_SCREENSHOT) ?? '').url;
  const [tick, setTick] = useState(() => Date.now());
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!visible) return;
    const timer = setInterval(() => setTick(Date.now()), DESKTOP_REFRESH_MS);
    return () => clearInterval(timer);
  }, [visible]);

  const src = isReady && shot ? withParam(shot, 't', String(tick)) : null;

  return (
    <LiveCard
      label={t('desktop')}
      meta={failed ? t('notRunning') : t('watching')}
      live={!failed && !!src}
      onOpen={() => openSessionQuickView('desktop', 'preview')}
    >
      {src && !failed ? (
        // eslint-disable-next-line @next/next/no-img-element -- a sandbox screenshot, not a static asset
        <img
          src={src}
          alt=""
          className="absolute inset-0 size-full object-cover object-top"
          onLoad={() => setFailed(false)}
          onError={() => setFailed(true)}
        />
      ) : (
        <Placeholder>
          <MonitorIcon className="size-5" />
        </Placeholder>
      )}
    </LiveCard>
  );
}

/** Whether a sandbox page answers, asked again every 10 s while the tab shows. */
function usePortProbe(src: string | null, visible: boolean): PreviewPortProbe {
  const [probe, setProbe] = useState<PreviewPortProbe>('unknown');
  useEffect(() => {
    if (!src || !visible) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      const result = await probePreviewPort(src, { signal: abort.signal });
      if (abort.signal.aborted) return;
      setProbe(result);
      timer = setTimeout(ask, PORT_PROBE_MS);
    };
    void ask();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [src, visible]);
  return probe;
}

function withParam(url: string, key: string, value: string): string {
  try {
    const next = new URL(url);
    next.searchParams.set(key, value);
    return next.toString();
  } catch {
    return url;
  }
}
