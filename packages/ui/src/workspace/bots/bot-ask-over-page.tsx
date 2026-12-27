'use client';

import type { NeedsYouItem } from '@kortix/sdk';
import { useNeedsYou, useSessionAsks } from '@kortix/sdk/react';
import { useEffect, useMemo, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Modal, ModalBody, ModalContent, ModalTitle } from '../../primitives/modal';
import { BotAskCards } from './bot-ask-cards';
import { botAskPlan } from './bot-ask-plan';

const NO_THREADS = new Map<string, string>();

/** One ask of an agent (a question, a permission, access) over the page on screen, with the card its session draws. It closes once the ask is answered. */
export function AskOverPage({ projectId, ask, onClose }: { projectId: string; ask: NeedsYouItem | null; onClose: () => void }) {
  const t = useTranslations('botPage.panel');
  // The closing dialog keeps its ask while it fades.
  const [shown, setShown] = useState(ask);
  if (ask && ask !== shown) setShown(ask);
  const { data: feed } = useNeedsYou(projectId, { enabled: !!ask });
  const asks = useSessionAsks(projectId, { enabled: !!ask }).data?.asks;
  const plan = useMemo(
    () => (shown ? botAskPlan({ botId: shown.bot_id ?? '', items: [{ ...shown, bot_id: shown.bot_id ?? '' }], asks, roots: NO_THREADS }) : null),
    [shown, asks],
  );
  // The feed is cut at its first page: an ask missing from a longer one is not answered.
  const answered = !!ask && !!feed && !feed.next_cursor && !feed.failed_sources?.length && !feed.items.some((item) => item.id === ask.id);
  useEffect(() => {
    if (answered) onClose();
  }, [answered, onClose]);
  return (
    <Modal open={!!ask} onOpenChange={(open) => !open && onClose()}>
      <ModalContent variant="base" aria-describedby={undefined} data-testid="ask-over-page" className="lg:max-w-2xl">
        <ModalTitle className="sr-only">{shown?.title ?? t('tab.review')}</ModalTitle>
        <ModalBody className="flex max-h-[80dvh] flex-col gap-4 overflow-y-auto pt-11">{plan ? <BotAskCards projectId={projectId} plan={plan} /> : null}</ModalBody>
      </ModalContent>
    </Modal>
  );
}
