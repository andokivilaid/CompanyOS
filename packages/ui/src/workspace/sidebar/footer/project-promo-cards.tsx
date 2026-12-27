'use client';

import { useChromeConnections } from '@kortix/sdk/react';
import { useSyncExternalStore, type ReactNode } from 'react';

import { useTranslations } from '../../../i18n';
import { useIsMobile } from '../../../internal/hooks';
import { isDesktop } from '../../../internal/lib/desktop';
import { canOfferChrome } from '../../../internal/promo/can-offer-chrome';
import { quickEntryShortcut } from '../../../internal/promo/quick-entry-shortcut';
import { usePromoStore } from '../../../internal/promo/promo-store';
import {
  useConnectDesktopComputer,
  useOwnsPairedComputer,
  useThisComputerState,
} from '../../../internal/tunnel/computer-connect';
import { useSidebar } from '../../../primitives/sidebar';
import { PromoStack, type PromoCard } from './promo-stack';

const subscribeNoop = () => () => {};

interface ProjectPromoCardsProps {
  projectId: string;
  onOpenMcp: () => void;
  onOpenComputer: () => void;
  /** Absent when Kortix in Chrome is off for this workspace. */
  onOpenChrome?: () => void;
  /** Absent where the host has no download surface. */
  onOpenDownloadApp?: () => void;
}

/**
 * The workspace's promo cards, stacked in the sidebar: the desktop app, the
 * phone app, the chat apps people already use (MCP), Chrome, their own
 * computer. Chrome shows in a browser that can run the extension, and in the
 * desktop app, whose person has a browser too. A card leaves once it is followed or once it is done (a paired
 * computer, a connected browser, inside the desktop app). With no card left,
 * nothing renders.
 *
 * The browser's record is in localStorage, which the server cannot read, so
 * the stack mounts after hydration.
 */
export function ProjectPromoCards(props: ProjectPromoCardsProps) {
  const mounted = useSyncExternalStore(
    subscribeNoop,
    () => true,
    () => false,
  );
  return mounted ? <Cards {...props} /> : null;
}

function Cards({ projectId, onOpenMcp, onOpenComputer, onOpenChrome, onOpenDownloadApp }: ProjectPromoCardsProps) {
  const t = useTranslations('promo');
  const isMobile = useIsMobile();
  const { setOpenMobile } = useSidebar();
  const closed = usePromoStore((state) => state.cards);
  const tipOnScreen = usePromoStore((state) => state.tipOnScreen);
  const closeCards = usePromoStore((state) => state.closeCards);
  const followed = usePromoStore((state) => state.follow);

  // On a phone the stack lives in the sidebar sheet, which covers what the card opens.
  const leaveSheet = () => {
    if (isMobile) setOpenMobile(false);
  };
  const follow = (id: PromoCard['id'], open: () => void) => () => {
    open();
    followed(id);
    leaveSheet();
  };
  const show = (computer: PromoCard | null, chrome: PromoCard | null) => {
    const cards: (PromoCard | null)[] = [
      onOpenDownloadApp && !isDesktop()
        ? {
            id: 'desktop',
            title: t('desktop.title'),
            description: t('desktop.description', { shortcut: quickEntryShortcut() }),
            cta: t('desktop.cta'),
            onClick: follow('desktop', onOpenDownloadApp),
          }
        : null,
      onOpenDownloadApp
        ? {
            id: 'phone',
            title: t('phone.title'),
            description: t('phone.description'),
            cta: t('phone.cta'),
            onClick: follow('phone', onOpenDownloadApp),
          }
        : null,
      {
        id: 'mcp',
        title: t('mcp.title'),
        description: t('mcp.description'),
        cta: t('mcp.cta'),
        onClick: follow('mcp', onOpenMcp),
      },
      chrome,
      computer,
    ];
    const open = cards.filter((card): card is PromoCard => card !== null && !closed.includes(card.id));
    // The X puts away every card, the one that steps aside for a tip included.
    return <PromoStack cards={open.filter((card) => card.id !== tipOnScreen)} onClose={() => closeCards(open.map((card) => card.id))} />;
  };

  // Chrome and the computer read a list from the API, so a closed card mounts neither.
  const withChrome = (computer: PromoCard | null): ReactNode =>
    !onOpenChrome || closed.includes('chrome') || !canOfferChrome() ? (
      show(computer, null)
    ) : (
      <ChromeCard
        onOpen={() => {
          onOpenChrome();
          leaveSheet();
        }}
      >
        {(chrome) => show(computer, chrome)}
      </ChromeCard>
    );

  if (closed.includes('computer')) return withChrome(null);
  return (
    <ComputerCard
      projectId={projectId}
      onOpen={() => {
        onOpenComputer();
        leaveSheet();
      }}
    >
      {withChrome}
    </ComputerCard>
  );
}

/** No card while the browser list loads, and none once a browser is connected. */
function ChromeCard({ onOpen, children }: { onOpen: () => void; children: (card: PromoCard | null) => ReactNode }) {
  const t = useTranslations('promo.chrome');
  // One a minute until the first browser connects: the connect dialog polls faster while it is open.
  const connections = useChromeConnections({ refetchInterval: 60_000 });
  if (!connections.isSuccess || connections.data.length > 0) return children(null);
  return children({ id: 'chrome', title: t('title'), description: t('description'), cta: t('cta'), onClick: onOpen });
}

/**
 * No card while the machines load, once one is paired, or on a deployment with
 * computers off (the list answers 503). In the desktop app one click pairs this
 * machine; in a browser the card opens the download and CLI dialog.
 */
function ComputerCard({
  projectId,
  onOpen,
  children,
}: {
  projectId: string;
  onOpen: () => void;
  children: (card: PromoCard | null) => ReactNode;
}) {
  const t = useTranslations('promo.computer');
  const tComputers = useTranslations('computers');
  const paired = useOwnsPairedComputer();
  // `oneClick` is false when the bundled agent cannot run. A local pairing this backend does not list is re-paired (`stale`).
  const { desktop, oneClick, stale } = useThisComputerState();
  const connect = useConnectDesktopComputer(projectId);
  if (!paired.isSuccess || paired.owns || desktop.isPending) return children(null);
  return children({
    id: 'computer',
    title: t('title'),
    description: t('description'),
    cta: connect.isPending ? tComputers('connecting') : oneClick ? t('ctaOneClick') : t('cta'),
    pending: connect.isPending,
    onClick: () => (oneClick ? connect.mutate({ reauth: stale }) : onOpen()),
  });
}
