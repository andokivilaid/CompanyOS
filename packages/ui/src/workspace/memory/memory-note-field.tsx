'use client';

import { ApiError } from '@kortix/sdk';
import { useAddProjectMemoryNote } from '@kortix/sdk/react';
import { useEffect, useId, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { InputGroup, InputGroupAddon, InputGroupButton } from '../../primitives/input-group';
import { errorToast, loadingToast } from '../../primitives/toast';

/** The API's cap on a note (`MEMORY_LIMITS.note_chars`). */
const NOTE_MAX = 1000;

type Failure = 'secret' | 'readOnly' | 'failed';
const FAILURE_BY_CODE: Record<string, Failure> = {
  secret_detected: 'secret',
  layer_read_only: 'readOnly',
};

/**
 * The box at the top of a memory, always there for a writer: the words,
 * then Save. Enter saves, Shift+Enter starts a new line.
 * A save runs on its own: the box is empty and ready at once, a toast carries
 * the save, and the list takes the note when it lands. A save that fails gives
 * the words back.
 */
export function MemoryNoteField({
  projectId,
  layerKey,
  place,
  autoFocus = false,
  onDraftChange,
  className,
}: {
  projectId: string;
  layerKey: string;
  /** "#marketing", the DM's agent, or "Company". */
  place: string;
  /** A link opened the memory to add to it (`?remember=1`). */
  autoFocus?: boolean;
  /** Whether it holds words that are not saved. */
  onDraftChange?: (hasDraft: boolean) => void;
  className?: string;
}) {
  const t = useTranslations('spaces.memory');
  const failureId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const add = useAddProjectMemoryNote(projectId, layerKey);
  const [text, setText] = useState('');
  const [failure, setFailure] = useState<Failure | null>(null);
  const hasDraft = text.trim().length > 0;
  useEffect(() => {
    onDraftChange?.(hasDraft);
  }, [hasDraft, onDraftChange]);
  useEffect(() => () => onDraftChange?.(false), [onDraftChange]);

  // Notes go out one after the other, in the order they were written.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const send = (note: string) => {
    const saving = queue.current.then(() => add.mutateAsync({ text: note }));
    queue.current = saving.catch(() => undefined);
    void loadingToast(t('remember.saving'), saving, { success: t('rememberThis.saved') }).catch((error: unknown) => {
      const reason = (error instanceof ApiError && error.code && FAILURE_BY_CODE[error.code]) || 'failed';
      // The memory was closed meanwhile: the toast keeps the words.
      if (!field.current) {
        errorToast(t(`remember.status.${reason}`), {
          description: note,
          duration: 10_000,
          actions: reason === 'failed' ? [{ label: t('retry'), onClick: () => send(note) }] : undefined,
        });
        return;
      }
      // Before the words typed since, if any.
      setText((now) => (now.trim() ? `${note}\n${now}` : note));
      setFailure(reason);
    });
  };
  const save = () => {
    field.current?.focus({ preventScroll: true });
    const note = text.trim();
    if (!note) return;
    setText('');
    setFailure(null);
    send(note);
  };

  return (
    <form
      data-testid="memory-note-field"
      className={cn('flex flex-col gap-1.5', className)}
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <InputGroup>
        <textarea
          ref={field}
          data-slot="input-group-control"
          value={text}
          maxLength={NOTE_MAX}
          rows={2}
          autoFocus={autoFocus}
          aria-label={t('remember.title')}
          placeholder={t('remember.placeholder', { place })}
          aria-invalid={failure ? true : undefined}
          aria-describedby={failure ? failureId : undefined}
          className="placeholder:text-muted-foreground field-sizing-content max-h-40 min-h-13 w-full min-w-0 resize-none bg-transparent px-[calc(--spacing(2.5)-1px)] pt-2.5 pb-1.5 text-base leading-5 outline-none md:text-sm"
          onChange={(event) => {
            setText(event.target.value);
            setFailure(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              save();
            }
          }}
        />
        {/* `px-2.5` counts the box's 1px border, so the words and Save line up with a row's. Save stands as far from the bottom. */}
        <InputGroupAddon align="block-end" className="justify-end px-[calc(--spacing(2.5)-1px)] pt-0 pb-[calc(--spacing(2.5)-1px)]">
          <InputGroupButton type="submit" size="sm" variant="default">
            {t('editor.save')}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      {failure ? (
        <p id={failureId} role="alert" className="text-destructive text-xs">
          {t(`remember.status.${failure}`)}
        </p>
      ) : null}
    </form>
  );
}
