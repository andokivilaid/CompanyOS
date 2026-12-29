'use client';

/**
 * `SessionCloudBrowser` — the session's cloud browser, live (flag `platinum_browser`).
 *
 * With the flag on, the agent's agent-browser drives a Platinum browser instead
 * of the Chromium in its computer. This panel frames Platinum's live view of
 * it: a `view` link while the agent works, and a `drive` link (tabs, address
 * bar, mouse, keyboard) while the person has control. "Take control" starts a
 * Platinum handoff, so the agent's clicks and typing wait until "Return
 * control" (or 30 minutes). Every link is minted for this viewer by the API,
 * lives 15 minutes, and stays in this component's state only: it is a secret.
 *
 * The live page posts `{ type: 'platinum.live', event }` to this window; a
 * `handoff_ended` event (Done on the handoff's own page, or its timeout)
 * returns the panel to watching, and releases a handoff this viewer drove so
 * a waiting agent is told at once.
 *
 * When the agent asked for the person (`request_human`), its handoff already
 * holds the agent: the panel names the reason, Take control drives within it,
 * and the button reads Done, which tells the agent to continue. The take-over
 * card in the transcript opens the panel and takes control in one click
 * (`requestCloudBrowserTakeover`), only while the handoff it names is open. The subtitle shows CAPTCHA solving: `auto`
 * with the session's solves, or that the person is asked.
 *
 * One line above the live view says what the browser does now (the view's
 * `activity`): waiting for the person, who has control, a CAPTCHA being solved,
 * solved or needing the person, or the site it shows. This viewer's own
 * control shows at once; the rest follows the view's 5-second poll. It is drawn
 * like a desktop browser's infobar: a slim neutral grey bar with an info icon,
 * or a warning icon when the person is needed. The tabs, toolbar and address
 * bar under it are Platinum's live page in the frame, not this component.
 * The control action sits at the end of that line, beside what it says, at
 * every width: Take control, then Return control (Done for the agent's
 * request). It follows the confirmed result: a failed release keeps Return
 * control. While the agent waits for the person, the drive link Take control
 * opens is the handoff's own, so the frame says the person has control and
 * offers Done.
 */

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Hint } from '../../primitives/hint';
import { ButtonGroup } from '../../primitives/button-group';
import Loading from '../../primitives/loading';
import { useIsMobile } from '../../internal/hooks';
import { focusWithoutScroll, keepFrameFocus } from '../../internal/lib/utils/focus-without-scroll';
import { useSessionBrowserStore } from '../../internal/stores/session-browser-store';
import { PanelWidthButton } from '../../files/viewer/viewer-actions';
import { CloseButton, DetailSidebarToggle } from '../../files/viewer/viewer-chrome';
import { cn } from '../../lib/utils';
import {
  useReleaseSessionBrowser,
  useSessionBrowser,
  useSessionBrowserLiveLink,
  useTakeOverSessionBrowser,
} from '@kortix/sdk/react';
import { ArrowSquareOutIcon, BrowserIcon, GlobeHemisphereWestIcon, InfoIcon, WarningCircleIcon } from '@phosphor-icons/react';
import { type ReactNode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { SESSION_BAR_CLASS } from '../../internal/layout/panel-chrome';

/** A link lives 15 minutes; a new one is minted before that, so the frame never goes dark. */
const LINK_REFRESH_MS = 12 * 60_000;
const LIVE_STATES = new Set(['running', 'unresponsive', 'resuming']);

const subscribeVisibility = (onChange: () => void) => {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
};
const tabVisible = () => document.visibilityState === 'visible';

interface Frame {
  url: string;
  mode: 'view' | 'drive';
  handoffId: string | null;
  at: number;
}

export function SessionCloudBrowser({
  projectId,
  projectSessionId,
  onClose,
}: {
  projectId: string;
  projectSessionId: string;
  /** Absent: a tab of a panel that names it, widens it and closes it itself. */
  onClose?: () => void;
}) {
  const t = useTranslations('sessionCloudBrowser');
  const tWhy = useTranslations('fileActions.why');
  const isMobile = useIsMobile();
  const visible = useSyncExternalStore(subscribeVisibility, tabVisible, () => true);
  const status = useSessionBrowser(projectId, projectSessionId, { enabled: visible });
  const mintLink = useSessionBrowserLiveLink(projectId, projectSessionId);
  const takeOver = useTakeOverSessionBrowser(projectId, projectSessionId);
  const release = useReleaseSessionBrowser(projectId, projectSessionId);
  const [frame, setFrame] = useState<Frame | null>(null);
  const [error, setError] = useState<string | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);

  const browser = status.data?.browser ?? null;
  const live = !!browser && LIVE_STATES.has(browser.state);
  const control = frame?.mode === 'drive';
  // The agent asked for the person (request_human): its handoff holds the agent until Done.
  const request = browser?.request ?? null;
  // Someone else (another viewer, or this person in another tab) holds the browser.
  const heldElsewhere = !!browser?.takeover?.active && !control && !request;
  // A new browser (the agent closed it, or it idled and started again) needs a new link.
  const identity = browser ? `${browser.kind}:${browser.account ?? ''}` : null;

  const watch = useCallback(async () => {
    try {
      const link = await mintLink.mutateAsync('view');
      // A takeover that landed while this link minted keeps its drive frame: a view link never takes control away.
      setFrame((current) => (current?.mode === 'drive' ? current : { url: link.url, mode: 'view', handoffId: null, at: Date.now() }));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, projectSessionId]);

  // Watch whenever a browser runs and no link is shown, and refresh a link before it ends.
  useEffect(() => {
    if (!live || !visible) {
      if (!live) setFrame(null);
      return;
    }
    if (!frame) {
      void watch();
      return;
    }
    if (frame.mode === 'drive') return;
    const timer = setTimeout(() => void watch(), Math.max(1_000, frame.at + LINK_REFRESH_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [live, visible, frame, watch]);

  useEffect(() => {
    setFrame(null);
  }, [identity]);

  // The live page's own events: a handoff that ended (Done on the handoff's own page, or its timeout) returns
  // control to the agent; one this viewer drove is released here too, so a waiting agent is told at once.
  const handoffEndedRef = useRef<() => void>(() => {});
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const data = event.data as { type?: unknown; event?: unknown } | null;
      if (data?.type === 'platinum.live' && data.event === 'handoff_ended') handoffEndedRef.current();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const onTakeOver = async (handoffId?: string) => {
    try {
      const held = await takeOver.mutateAsync(handoffId);
      setFrame({ url: held.live_url, mode: 'drive', handoffId: held.handoff_id, at: Date.now() });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // Taking control mounts a new frame (keyed by its link): focus it once React has put it in the page, so typing and
  // native shortcuts reach the browser. A view link never takes focus.
  useEffect(() => {
    if (frame?.mode === 'drive') focusWithoutScroll(frameRef.current);
  }, [frame]);

  // Take over from the transcript's card: once per click, as soon as the browser runs and reports that handoff open.
  // The API refuses one that ended since that read. A click for the handoff this viewer already drives asks for nothing.
  const takeoverAsked = useSessionBrowserStore((s) => !!request && s.takeoverRequestBySession[projectSessionId] === request.id);
  useEffect(() => {
    if (!takeoverAsked || !live || takeOver.isPending) return;
    if (useSessionBrowserStore.getState().consumeCloudBrowserTakeover(projectSessionId) && frame?.handoffId !== request?.id) void onTakeOver(request?.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onTakeOver reads the latest mutations
  }, [takeoverAsked, live, control, takeOver.isPending, projectSessionId]);

  // Released: the frame goes, and the effect above mints a view link. A failed release still holds the browser, so
  // Return control stays, unless the live page itself said the handoff ended.
  const onRelease = async (ended = false) => {
    try {
      await release.mutateAsync(frame?.handoffId ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      if (!ended) return;
    }
    // A handoff taken while this release was on its way keeps its frame.
    setFrame((current) => (current?.handoffId === frame?.handoffId ? null : current));
  };
  useEffect(() => {
    handoffEndedRef.current = () => void (control && frame?.handoffId ? onRelease(true) : setFrame(null));
  });

  const activity = browser?.activity ?? null;
  const activityLine = (() => {
    if (activity?.kind === 'waiting') return t('requested', { reason: activity.detail ?? '' });
    // This viewer's own control shows at once; the view's line follows on its next poll.
    if (control) return t('userControl');
    switch (activity?.kind) {
      case 'control':
        return t('heldElsewhere');
      case 'captcha_solving':
        return t('captchaSolving');
      case 'captcha_solved':
        return t('captchaSolved');
      case 'captcha_failed':
        return t('captchaFailed');
      case 'page':
        return t('onPage', { host: activity.detail ?? '' });
      default:
        return t('agentControl');
    }
  })();

  // The person is needed: the agent waits for them, or a captcha the browser could not pass.
  const needsYou = activity?.kind === 'waiting' || (!control && activity?.kind === 'captcha_failed');
  const ActivityIcon = needsYou ? WarningCircleIcon : InfoIcon;

  const subtitle = browser
    ? [
        browser.kind === 'account' && browser.account ? t('account', { name: browser.account }) : null,
        browser.proxy === 'managed' && browser.country ? t('residential', { country: browser.country }) : browser.proxy === 'custom' ? t('customProxy') : null,
        browser.captcha ? (browser.captcha.mode === 'auto' ? t('captchaAuto', { solved: browser.captcha.solved }) : t('captchaAsk')) : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  return (
    <div className="bg-background @container/cloudbrowser flex h-full min-h-0 min-w-0 flex-col">
      <div className={cn(SESSION_BAR_CLASS, 'gap-1 px-2')}>
        {onClose ? (
          <>
            <DetailSidebarToggle className="ml-1.5" />
            <BrowserIcon className="text-muted-foreground ml-1 size-3.5 shrink-0" />
            <span className="truncate text-sm font-medium">{t('title')}</span>
          </>
        ) : null}
        {subtitle && <span className={cn('text-muted-foreground truncate text-xs', onClose ? 'hidden @md/cloudbrowser:inline' : 'px-1')}>{subtitle}</span>}
        <div className="flex-1" />
        <ButtonGroup className="shrink-0">
          <Hint side="bottom" label={t('openTab')} disabledReason={frame ? null : tWhy('nothingToOpen')}>
          <Button
            variant="secondary"
            size="icon"
           
            disabled={!frame}
            aria-label={t('openTab')}
            onClick={() => frame && window.open(frame.url, '_blank', 'noopener,noreferrer')}
          >
            <ArrowSquareOutIcon className="size-3.5" />
          </Button>
          </Hint>
          {onClose ? (
            <>
              <PanelWidthButton isMobile={isMobile} />
              <CloseButton onClose={onClose} />
            </>
          ) : null}
        </ButtonGroup>
      </div>

      {live && (
        <div
          data-slot="cloud-browser-activity"
          role="status"
          className={cn(
            'bg-muted border-border flex h-10 shrink-0 items-center gap-2 border-b px-3 text-xs',
            needsYou ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          <ActivityIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{activityLine}</span>
          <Button
            aria-pressed={control}
            disabled={takeOver.isPending || release.isPending || heldElsewhere}
            onClick={() => void (control ? onRelease() : onTakeOver())}
          >
            {control ? (request ? t('done') : t('returnControl')) : t('takeOver')}
          </Button>
        </div>
      )}

      <div
        data-slot="cloud-browser-screen"
        data-control={control ? 'user' : 'agent'}
        className={cn('bg-muted relative min-h-0 flex-1 overflow-hidden', control && 'ring-primary ring-2 ring-inset')}
      >
        {status.isLoading ? (
          <Centered>
            <Loading className="size-4" />
          </Centered>
        ) : !browser ? (
          <Notice title={t('none')} hint={t('noneHint')} />
        ) : browser.state === 'starting' ? (
          <StartingNotice starting={browser.starting ?? null} />
        ) : !live ? (
          <Notice title={t('stopped')} hint={t('stoppedHint')} />
        ) : frame ? (
          <iframe
            key={frame.url}
            ref={frameRef}
            onLoad={keepFrameFocus}
            src={frame.url}
            title={t('title')}
            className="h-full w-full border-0"
            allow="clipboard-read; clipboard-write; fullscreen"
            referrerPolicy="no-referrer"
          />
        ) : (
          <Centered>
            <Loading className="size-4" />
          </Centered>
        )}
        {error && (
          <div role="alert" className="bg-background/95 text-destructive absolute inset-x-3 bottom-3 rounded-lg border px-3 py-2 text-xs">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}

/** The panel with no browser to show: the same bar, then why and what to do. */
export function CloudBrowserEmpty({ title, hint, onClose, children }: { title: string; hint: ReactNode; /** Absent: as in `SessionCloudBrowser`. */ onClose?: () => void; children?: ReactNode }) {
  const t = useTranslations('sessionCloudBrowser');
  const isMobile = useIsMobile();
  return (
    <div className="bg-background flex h-full min-h-0 min-w-0 flex-col">
      {onClose ? (
        <div className={cn(SESSION_BAR_CLASS, 'gap-1 px-2')}>
          <DetailSidebarToggle className="ml-1.5" />
          <BrowserIcon className="text-muted-foreground ml-1 size-3.5 shrink-0" />
          <span className="truncate text-sm font-medium">{t('title')}</span>
          <div className="flex-1" />
          <ButtonGroup className="shrink-0">
            <PanelWidthButton isMobile={isMobile} />
            <CloseButton onClose={onClose} />
          </ButtonGroup>
        </div>
      ) : null}
      <div className="bg-muted min-h-0 flex-1">
        <Notice title={title} hint={hint}>
          {children}
        </Notice>
      </div>
    </div>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return <div className="flex h-full items-center justify-center">{children}</div>;
}

/** "Starting the cloud browser… (~N s)": counts down from a typical start, from when this start began; past it, the plain line. */
function StartingNotice({ starting }: { starting: { since: string; typical_seconds: number } | null }) {
  const t = useTranslations('sessionCloudBrowser');
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const since = starting ? Date.parse(starting.since) : Number.NaN;
  const left = starting && Number.isFinite(since) ? Math.ceil((since + starting.typical_seconds * 1_000 - now) / 1_000) : 0;
  return (
    <Notice title={left > 0 ? t('startingIn', { seconds: left }) : t('starting')} hint={t('startingHint')}>
      <Loading className="size-4" />
    </Notice>
  );
}

function Notice({ title, hint, children }: { title: string; hint: ReactNode; children?: ReactNode }) {
  return (
    <div className="text-muted-foreground flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm">
      <GlobeHemisphereWestIcon className="size-10 opacity-20" />
      <p>{title}</p>
      <p className="max-w-sm text-xs">{hint}</p>
      {children}
    </div>
  );
}
