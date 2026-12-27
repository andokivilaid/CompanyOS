'use client';

import type { SessionLogTurn } from '@kortix/sdk';
import { XIcon } from '@phosphor-icons/react';
import { useChromeConnections, useFeatureFlag } from '@kortix/sdk/react';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { MobileStoreQr } from '../../internal/components/mobile-store-qr';
import { useCapabilityAccess } from '../../internal/layout/project-settings-nav';
import { desktopDownloadUrl, isDesktop, startDownload } from '../../internal/lib/desktop';
import { PromoThumbnail } from '../../internal/promo/promo-thumbnail';
import { canOfferChrome } from '../../internal/promo/can-offer-chrome';
import { useOwnsPairedComputer } from '../../internal/tunnel/computer-connect';
import { tipAllowed, usePromoStore, type PromoId } from '../../internal/promo/promo-store';
import { quickEntryShortcut } from '../../internal/promo/quick-entry-shortcut';
import { capabilityTabHref } from '../../internal/lib/capability-tab-routes';
import { Button } from '../../primitives/button';
import { useUiRouter } from '../../providers/ui-provider';
import { sessionTurnSpan } from './session-turn-meta-rows';

/** A turn that runs this long is one to walk away from. */
export const LONG_TURN_MS = 3 * 60 * 1000;

/** What macOS, Windows and GNOME name a screen capture, in the languages Kortix speaks. */
const SCREENSHOT_NAME =
  /^(screen ?shot|screen capture|cleanshot|bildschirmfoto|captura de (pantalla|tela|ecrã)|capture d.écran|schermata|istantanea|snimak ekrana|снимак екрана|スクリーンショット|截屏|屏幕截图|屏幕快照)/i;

export function isScreenshot(file: { mime: string; name?: string }): boolean {
  return file.mime.startsWith('image/') && SCREENSHOT_NAME.test((file.name ?? '').normalize('NFC'));
}

type MomentId = Extract<PromoId, 'phone' | 'backup' | 'desktop'>;

/** What a finished turn offers when nothing in it calls for a tip, in this order. */
const NEXT_UP = ['chrome', 'phone', 'mcp', 'computer'] as const;
type NextId = (typeof NEXT_UP)[number];

/** The one tip this moment calls for, before what the browser already closed. Null most of the time. */
export function tipFor(moment: {
  working: boolean;
  /** How long the working turn has run. */
  runningMs: number;
  /** The newest answer came from a backup model. */
  backupAnswered: boolean;
  /** The last prompt carried a screenshot. */
  screenshot: boolean;
  /** Kortix already runs as the desktop app here. */
  inDesktopApp: boolean;
}): MomentId | null {
  if (moment.working) return moment.runningMs >= LONG_TURN_MS ? 'phone' : null;
  if (moment.backupAnswered) return 'backup';
  if (moment.screenshot && !moment.inDesktopApp) return 'desktop';
  return null;
}

/** The first thing this person can still set up. Null while that is unknown. */
export function nextUp(
  candidates: readonly NextId[],
  setUp: { chrome: boolean | undefined; computer: boolean | undefined },
): NextId | null {
  for (const id of candidates) {
    const done = id === 'chrome' || id === 'computer' ? setUp[id] : false;
    if (done === undefined) return null;
    if (!done) return id;
  }
  return null;
}

/** Epoch ms, read again once `at` has passed. */
function useNowAfter(at: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, at - Date.now()));
    return () => clearTimeout(timer);
  }, [at]);
  return now;
}

/**
 * One tip at the end of the transcript, at the moment it helps: the phone app
 * while a long turn runs, the backup model after one answered, the desktop app
 * after a screenshot was attached. Any other finished turn offers the next
 * thing the person has not set up: the Chrome extension (in a browser that can
 * run it, and in the desktop app), the phone app, Claude and ChatGPT, this
 * computer. Each shows once per browser, one a day at most, and never beside something the session waits on (the caller unmounts it).
 */
export function SessionTip({
  projectId,
  sessionId,
  turn,
  working,
  backupAnswered,
}: {
  projectId: string;
  sessionId: string;
  turn: SessionLogTurn | undefined;
  working: boolean;
  backupAnswered: boolean;
}) {
  const span = turn ? sessionTurnSpan(turn) : null;
  const startedAt = span?.startedAt ?? null;
  const now = useNowAfter(working && startedAt !== null ? startedAt + LONG_TURN_MS : null);
  const id = turn
    ? tipFor({
        working,
        runningMs: startedAt === null ? 0 : now - startedAt,
        backupAnswered,
        screenshot: turn.attachments.some(isScreenshot),
        inDesktopApp: isDesktop(),
      })
    : null;
  const allowed = usePromoStore((state) => id !== null && tipAllowed(state, id, sessionId, Date.now()));
  if (id === null || !allowed) {
    return !working && span?.endedAt ? <NextTip projectId={projectId} sessionId={sessionId} /> : null;
  }
  return id === 'backup' ? (
    <BackupTip projectId={projectId} sessionId={sessionId} />
  ) : (
    <TipRow id={id} projectId={projectId} sessionId={sessionId} />
  );
}

/** Reads what is set up only when a tip may show, so most sessions ask the API nothing. */
function NextTip({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const tips = usePromoStore((state) => state.tips);
  const lastTip = usePromoStore((state) => state.lastTip);
  const canSetUp = usePromoStore((state) => state.openSetup !== null);
  const chromeFlag = useFeatureFlag(projectId, 'chrome').enabled;
  const candidates = NEXT_UP.filter(
    (id) =>
      tipAllowed({ tips, lastTip }, id, sessionId, Date.now()) &&
      (id === 'phone' || canSetUp) &&
      (id !== 'chrome' || (chromeFlag && canOfferChrome())),
  );
  return candidates.length > 0 ? (
    <FirstNotSetUp candidates={candidates} projectId={projectId} sessionId={sessionId} />
  ) : null;
}

function FirstNotSetUp({
  candidates,
  projectId,
  sessionId,
}: {
  candidates: readonly NextId[];
  projectId: string;
  sessionId: string;
}) {
  const chrome = useChromeConnections({ refetchInterval: 60_000 });
  const computer = useOwnsPairedComputer();
  const id = nextUp(candidates, {
    // A list that cannot load (computers off on this deployment) offers nothing.
    chrome: chrome.isPending ? undefined : chrome.isError || chrome.data.length > 0,
    computer: computer.isPending ? undefined : !computer.isSuccess || computer.owns,
  });
  return id ? <TipRow id={id} projectId={projectId} sessionId={sessionId} /> : null;
}

/** Only for a person who can open Models, where the backups are. */
function BackupTip({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const access = useCapabilityAccess(projectId);
  return access.tabs.includes('models') ? <TipRow id="backup" projectId={projectId} sessionId={sessionId} /> : null;
}

/** A tip the moment calls for has its own words. The others say what their card says. */
const COPY = {
  desktop: 'tip.desktop',
  phone: 'tip.phone',
  backup: 'tip.backup',
  chrome: 'chrome',
  mcp: 'mcp',
  computer: 'computer',
} as const satisfies Record<PromoId, string>;

function TipRow({ id, projectId, sessionId }: { id: PromoId; projectId: string; sessionId: string }) {
  const t = useTranslations('promo');
  const router = useUiRouter();
  const copy = COPY[id];
  const closeTip = usePromoStore((state) => state.closeTip);
  const follow = usePromoStore((state) => state.follow);
  const tipShown = usePromoStore((state) => state.tipShown);
  const tipLeft = usePromoStore((state) => state.tipLeft);
  const openSetup = usePromoStore((state) => state.openSetup);
  useEffect(() => {
    tipShown(id, sessionId);
    return tipLeft;
  }, [tipShown, tipLeft, id, sessionId]);

  return (
    <aside data-testid="session-tip" data-tip={id} className="@container mt-6 w-full transition-opacity duration-normal ease-out starting:opacity-0">
      <div className="flex items-center gap-4 rounded-2xl border p-2.5 pr-3">
        {id === 'phone' ? (
          <MobileStoreQr />
        ) : (
          <div className="hidden @lg:block">
            <PromoThumbnail id={id} />
          </div>
        )}
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-balance">{t(`${copy}.title`)}</p>
          <p className="text-muted-foreground mt-0.5 text-sm text-pretty">
            {t(`${copy}.description`, { shortcut: quickEntryShortcut() })}
          </p>
        </div>
        {id === 'phone' ? null : (
          <Button
            variant="secondary"
            onClick={() => {
              if (id === 'desktop') startDownload(desktopDownloadUrl());
              else if (id === 'backup') router.push(capabilityTabHref(projectId, 'models'));
              else openSetup?.(id);
              // Chrome and the computer are done once connected, so their cards stay until then.
              if (id === 'chrome' || id === 'computer') closeTip(id);
              else follow(id);
            }}
          >
            {t(id === 'backup' ? 'tip.backup.cta' : `${id}.cta`)}
          </Button>
        )}
        <Button variant="ghost" size="icon-xs" aria-label={t('close')} onClick={() => closeTip(id)} className="text-muted-foreground">
          <XIcon />
        </Button>
      </div>
    </aside>
  );
}
