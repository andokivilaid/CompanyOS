'use client';

/**
 * The pane's reply box, docked under a change, in the shape of the session
 * composer. It sends one prompt to the change's origin session
 * (`replyToChangeRequest`): Ask (a question, nothing recorded) or Ask for
 * changes (recorded on the change). It is the Bot chat's composer
 * (`SessionChatInput`, inline): the same card, field, dictation and send. A
 * menu in the row, beside dictation, picks the mode; Enter or Send sends in it. Text only:
 * attach is hidden, and a pasted file is refused with a toast.
 *
 * Optimistic: the box empties and "Sent to the session · Open session" shows
 * on the click frame. A refused send puts the text back (unless the person
 * typed something new meanwhile) and the host names the failure in a toast.
 * The agent's answer stays in the session (Jay, 2026-12-02).
 */

import { useEffect, useMemo, useState } from 'react';
import type { ChangeRequestReplyMode } from '@kortix/sdk';
import { useTranslations } from '../../i18n';
import { SessionChatInput, type AttachedFile } from '../../session/composer/session-chat-input';
import { errorToast } from '../../primitives/toast';
import { Kbd } from '../../primitives/kbd';
import { cn } from '../../internal/lib/utils';
import { CaretDownIcon as CaretDown, XIcon as X } from '@phosphor-icons/react';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';

/** Focuses the composer field (the session composer's own focus request). */
function focusReviewComposer(): void {
  window.dispatchEvent(new CustomEvent('focus-session-textarea'));
}

/**
 * A key cap after a text action: the key that does the same from the pane.
 * The key is drawn from `data-key` (CSS content), so it is not part of the
 * control's name: the control says its key in `aria-keyshortcuts`.
 */
export function KeyCap({ children, className }: { children: string | number; className?: string }) {
  return (
    <Kbd
      aria-hidden
      data-key={String(children)}
      className={cn('bg-muted font-normal tabular-nums before:content-[attr(data-key)]', className)}
    />
  );
}

export interface ReviewComposerProps {
  projectId: string;
  /** The change's origin session: the composer's dictation and draft live under it. */
  sessionId: string | null;
  /** Keys the draft to this change, so each change keeps its own unsent words. */
  draftScope: string;
  /** The viewer may ask for changes (`project.review.act`). Without it, Ask only. */
  canAskChanges: boolean;
  /**
   * Sends one reply. Called after the box has emptied; resolves when the
   * server accepted it and rejects with the API error.
   */
  onSend: (mode: ChangeRequestReplyMode, text: string) => Promise<unknown>;
  onOpenSession?: () => void;
  /** A key (`a`, `e`) picked a mode: focus the box in it. `seq` makes each press count. */
  request?: { mode: ChangeRequestReplyMode; seq: number } | null;
  /** The last send went through (or is in flight): the line under the box. */
  sent: boolean;
  onTyping: () => void;
  /** Folds the composer back into the page's action pill. Absent: no × button. */
  onCollapse?: () => void;
  collapseLabel?: string;
}

/** The Bot chat's card: one rounded row that grows into a card as text wraps. */
const CARD_CLASS =
  'data-[composer-collapsed]:rounded-full [&_.kortix-composer-underbar_button]:rounded-full [&_.kortix-composer-underbar]:hidden';

export function ReviewComposer({
  projectId,
  sessionId,
  draftScope,
  canAskChanges,
  onSend,
  onOpenSession,
  request,
  sent,
  onTyping,
  onCollapse,
  collapseLabel,
}: ReviewComposerProps) {
  const t = useTranslations('hardcodedUi.reviewV2.composer');
  // Mounted by a key (the pill opens on `a` or `e`): start in that key's mode.
  const [mode, setMode] = useState<ChangeRequestReplyMode>(() =>
    request?.mode === 'changes' && canAskChanges ? 'changes' : 'ask',
  );
  const [prefill, setPrefill] = useState<{ text: string; id: number } | null>(null);

  // A key picked a mode: take it (during render), then focus the field.
  const [requestSeen, setRequestSeen] = useState(request?.seq ?? null);
  if (request && request.seq !== requestSeen) {
    setRequestSeen(request.seq);
    setMode(request.mode === 'changes' && !canAskChanges ? 'ask' : request.mode);
  }
  useEffect(() => {
    if (request) focusReviewComposer();
  }, [request]);

  const send = (text: string, files?: AttachedFile[]) => {
    const body = text.trim();
    if (files?.length) errorToast(t('textOnly'));
    if (!body) return;
    onTyping();
    void onSend(mode, body).catch(() => {
      // Put the words back for a retry.
      setPrefill({ text: body, id: Date.now() });
    });
  };

  // One quiet menu in the input row picks how the reply is sent; it never sends.
  const modeMenu = canAskChanges ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="composer-mode"
          aria-label={`${t('modeLabel')}: ${mode === 'changes' ? t('changes') : t('ask')}`}
          className="text-muted-foreground hover:text-foreground gap-1 font-normal"
        >
          {mode === 'changes' ? t('changes') : t('ask')}
          <CaretDown data-icon="inline-end" className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="w-72">
        <DropdownMenuRadioGroup
          value={mode}
          onValueChange={(v) => {
            setMode(v as ChangeRequestReplyMode);
            focusReviewComposer();
          }}
        >
          {(['ask', 'changes'] as const).map((as) => (
            <DropdownMenuRadioItem
              key={as}
              value={as}
              data-testid={`composer-${as}`}
              aria-keyshortcuts={as === 'ask' ? 'A' : 'E'}
              className="items-start py-1.5"
            >
              <span className="flex min-w-0 flex-col">
                <span className="text-foreground text-sm">{as === 'ask' ? t('ask') : t('changes')}</span>
                <span className="text-muted-foreground text-xs">{as === 'ask' ? t('askHint') : t('changesHint')}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  // Each change keeps its own unsent words, apart from its session's draft.
  const scope = useMemo(() => ({ kind: 'session' as const, sessionId: draftScope }), [draftScope]);
  const placeholder = mode === 'changes' ? t('placeholderChanges') : t('placeholder');

  return (
    <div data-pane-part="composer" data-mode={mode} className="space-y-1.5">
      {sent || onCollapse ? (
        <div className="flex items-center gap-2">
          {/* At the row's end: the dock is anchored to the bottom, so nothing sits under the field. */}
          <p
            data-testid="composer-sent"
            aria-live="polite"
            data-sent={sent || undefined}
            className={cn(
              'text-muted-foreground ml-auto flex h-6 items-center gap-1.5 px-1 text-xs',
              'duration-fast transition-opacity motion-reduce:transition-none',
              sent ? 'opacity-100' : 'pointer-events-none opacity-0',
            )}
          >
            {sent ? (
              <>
                <span>{t('sent')}</span>
                {onOpenSession ? (
                  <>
                    <span aria-hidden>·</span>
                    <button
                      type="button"
                      data-testid="composer-open-session"
                      onClick={onOpenSession}
                      className="hover:text-foreground focus-visible:ring-ring duration-fast rounded-sm underline-offset-2 transition-colors hover:underline focus-visible:ring-2 focus-visible:outline-none"
                    >
                      {t('openSession')}
                    </button>
                  </>
                ) : null}
              </>
            ) : null}
          </p>
          {onCollapse ? (
            <button
              type="button"
              data-testid="composer-collapse"
              aria-label={collapseLabel}
              title={collapseLabel}
              onClick={onCollapse}
              className={cn(
                'text-muted-foreground hover:text-foreground hover:bg-hover focus-visible:ring-ring flex size-6 shrink-0 items-center justify-center rounded-full',
                'duration-fast transition-colors focus-visible:ring-2 focus-visible:outline-none',
                !sent && 'ml-auto',
              )}
            >
              <X aria-hidden className="size-3.5" />
            </button>
          ) : null}
        </div>
      ) : null}
      <SessionChatInput
        inline
        cardClassName={CARD_CLASS}
        projectId={projectId}
        sessionId={sessionId ?? undefined}
        draftScope={scope}
        hideAgentPicker
        hideModelPicker
        hideContextMeter
        underbarPlacement="inline"
        parentClassName="max-w-none px-0"
        placeholder={placeholder}
        hint={placeholder}
        prefill={prefill}
        toolbarSlot={modeMenu}
        onSend={send}
      />
    </div>
  );
}
