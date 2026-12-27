'use client';

/**
 * The composer every Customize "ask in chat" action opens (KRTX-5328). It
 * shows the request the action would send, over the page the person is on,
 * with its `[placeholder]` selected so typing replaces it. Opening or closing
 * it sends nothing and changes nothing; Send starts the configure session
 * (`useConfigureThread`).
 */

import { ArrowUpIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';

import { useTranslations } from '../i18n';
import { Button } from '../primitives/button';
import Loading from '../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../primitives/modal';
import { type AutosizeTextAreaRef, Textarea } from '../primitives/textarea';

/** The first `[…]` of a prompt: the part the person fills in. null when there is none. */
export function placeholderRange(text: string): [number, number] | null {
  const match = /\[[^\]\n]+\]/.exec(text);
  return match ? [match.index, match.index + match[0].length] : null;
}

export function ConfigureComposer({
  open,
  seed,
  seedKey,
  pending,
  onSend,
  onClose,
}: {
  open: boolean;
  /** The request it opens with; kept after close so the exit animation shows it. */
  seed: string | null;
  /** Changes on each opening, so each one starts from its own request. */
  seedKey: number;
  pending: boolean;
  onSend: (text: string) => void;
  onClose: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  return (
    <Modal open={open} onOpenChange={(next) => (next || pending ? undefined : onClose())}>
      <ModalContent className="lg:max-w-xl" closeLabel={tI18nComplete.raw('text19766ed6ccb2')}>
        {seed !== null ? (
          <ComposerBody key={seedKey} seed={seed} pending={pending} onSend={onSend} onClose={onClose} />
        ) : null}
      </ModalContent>
    </Modal>
  );
}

function ComposerBody({
  seed,
  pending,
  onSend,
  onClose,
}: {
  seed: string;
  pending: boolean;
  onSend: (text: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations('configureComposer');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const [text, setText] = useState(seed);
  const ref = useRef<AutosizeTextAreaRef>(null);
  useEffect(() => {
    const field = ref.current?.textArea;
    if (!field) return;
    const [start, end] = placeholderRange(seed) ?? [seed.length, seed.length];
    field.focus();
    field.setSelectionRange(start, end);
  }, [seed]);
  const ready = text.trim().length > 0 && !pending;
  const send = () => {
    if (ready) onSend(text.trim());
  };
  return (
    <>
      <ModalHeader>
        <ModalTitle>{t('title')}</ModalTitle>
        <ModalDescription>{t('description')}</ModalDescription>
      </ModalHeader>
      <ModalBody>
        <Textarea
          ref={ref}
          autoFocus
          aria-label={t('title')}
          value={text}
          minHeight={96}
          maxHeight={320}
          disabled={pending}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            send();
          }}
        />
      </ModalBody>
      <ModalFooter>
        <Button variant="ghost" disabled={pending} onClick={onClose}>
          {tI18nComplete.raw('text19766ed6ccb2')}
        </Button>
        <Button className="gap-1.5" disabled={!ready} aria-busy={pending || undefined} onClick={send}>
          {pending ? <Loading className="size-3.5 shrink-0" /> : <ArrowUpIcon className="size-3.5 shrink-0" />}
          {tI18nComplete.raw('textf6f4688ff23d')}
        </Button>
      </ModalFooter>
    </>
  );
}
