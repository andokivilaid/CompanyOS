'use client';

import { useMemo } from 'react';

import { CopyButton } from '../../markdown/copy-button';
import { ButtonGroup } from '../../primitives/button-group';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import { InlineMeta } from '../../primitives/inline-meta';
import {
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
} from '../../primitives/modal';
import { useTranslations } from '../../i18n';

import { CloseButton } from '../../files/viewer/viewer-chrome';

/**
 * A paste's full text, in the side panel's detail view or `PastedTextModal`.
 * Its one action, Copy, sits in the header (`PastedTextCopy`): the text is
 * already in the chat, so there is nothing to download or add.
 */
export function PastedTextBody({ text }: { text: string }) {
  const blocks = useMemo(() => textBlocks(text), [text]);
  return (
    <pre className="text-foreground font-mono text-xs break-words whitespace-pre-wrap select-text">
      {blocks.length === 1
        ? text
        : blocks.map((block, index) => (
            // Only the blocks near the view are laid out: a paste of half a megabyte opens at once.
            <span key={index} className="block [contain-intrinsic-block-size:auto_100rem] [content-visibility:auto]">
              {block}
            </span>
          ))}
    </pre>
  );
}

const BLOCK_CHARS = 8_000;

/** A long text in blocks that end at a line break; short text, or one endless line, is one block. */
export function textBlocks(text: string): string[] {
  const blocks: string[] = [];
  let start = 0;
  while (text.length - start > BLOCK_CHARS) {
    const end = text.indexOf('\n', start + BLOCK_CHARS);
    if (end < 0) break;
    // The block boundary breaks the line, so its own line break is left out.
    blocks.push(text.slice(start, end));
    start = end + 1;
  }
  return [...blocks, text.slice(start)];
}

export function PastedTextCopy({ text }: { text: string }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  // The same `Button` as `CloseButton`, so the two halves of the group share one height.
  return (
    <CopyButton
      code={text}
      variant="secondary"
      className="shrink-0"
      label={t.raw('texte21f935f11d7')}
    />
  );
}

const graphemeSegmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter() : null;

/** Splitting a longer text into graphemes would hold the page up. */
const GRAPHEMES_MAX = 50_000;

/** Word and character counts for the header. Characters are what the user sees: graphemes, else code points. */
export function pastedTextCounts(text: string) {
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  let chars = 0;
  if (graphemeSegmenter && text.length <= GRAPHEMES_MAX) {
    for (const _segment of graphemeSegmenter.segment(text)) chars++;
  } else for (const _point of text) chars++;
  return { words, chars };
}

/** "72 words · 449 characters", the header meta of the panel and the modal. */
export function PastedTextMeta({ text }: { text: string }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const { words, chars } = useMemo(() => pastedTextCounts(text), [text]);
  return (
    <InlineMeta>
      <span>{t('text23d0bb29fca0', { count: words })}</span>
      <span>{t('text426699d5a8c0', { count: chars })}</span>
    </InlineMeta>
  );
}

/** The side panel's paste view, as a modal, for hosts with no side panel (project home). */
export function PastedTextModal({ text, onClose }: { text: string | null; onClose: () => void }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  return (
    <Modal open={text !== null} onOpenChange={(open) => !open && onClose()}>
      <ModalContent
        // Only the body scrolls: the header, Copy and Close (absolute in the
        // content box) stay in view on a long paste.
        className="flex flex-col overflow-hidden lg:h-auto lg:max-h-[85svh] lg:max-w-2xl"
        // Copy and Close as one `ButtonGroup`, as in the side panel's toolbar.
        showCloseButton={false}
        closeButtonChildren={
          <ButtonGroup>
            {text !== null && <PastedTextCopy text={text} />}
            <CloseButton onClose={onClose} />
          </ButtonGroup>
        }
        // Opening focus would land on Copy and open its tooltip, so the first
        // Esc only closed the tooltip. Keep focus off the controls: one Esc closes.
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <ModalHeader className="pr-20">
          <ModalTitle>{t.raw('text39cfc32bd12c')}</ModalTitle>
          <ModalDescription asChild>
            <div>{text !== null && <PastedTextMeta text={text} />}</div>
          </ModalDescription>
        </ModalHeader>
        {/* The text fades out under the header instead of being cut by it. */}
        <FadedScrollArea fadeMode="mask" rootClassName="flex min-h-0 flex-1 flex-col" className="min-h-0 flex-1 px-5 pb-5">
          {text !== null && <PastedTextBody text={text} />}
        </FadedScrollArea>
      </ModalContent>
    </Modal>
  );
}
