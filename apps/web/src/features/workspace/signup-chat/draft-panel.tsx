'use client';

import { Button } from '@kortix/ui/button';
import { useAccountState } from '@kortix/ui/internal/billing/index';
import { Close } from '@kortix/ui/icons';
import { UnifiedMarkdown } from '@kortix/ui/markdown';
import { Skeleton } from '@kortix/ui/skeleton';
import { FileTextIcon } from '@phosphor-icons/react';

import { useTranslations } from '@/i18n/use-translations';

import { type DraftDocument } from './draft-document';
import type { Draft } from './signup-chat-store';

/** "Writing part 1 of 4", then "Part 1 of 4 ready". */
export function useDraftStatus(draft: Draft, doc: DraftDocument): string {
  const t = useTranslations('signupChat.draft');
  const total = Math.max(doc.parts.length, 1);
  return draft.state === 'done' ? t('written', { total }) : doc.body ? t('writing', { total }) : t('researching');
}

/**
 * The first document, written beside the chat. Part one streams in. The other
 * parts are a list of names, never a placeholder: nothing is loading, the
 * trial writes them. `finish` puts the way there under the list once part one
 * is done; null when the card is already on screen.
 */
export function DraftPanel({
  draft,
  doc,
  preparedFor,
  onClose,
  finish,
}: {
  draft: Draft;
  doc: DraftDocument;
  preparedFor: string;
  /** Phone: the document covers the chat. */
  onClose: () => void;
  finish: { accountId: string; onFinish: () => void } | null;
}) {
  const t = useTranslations('signupChat.draft');
  const status = useDraftStatus(draft, doc);
  return (
    <div className="flex h-full flex-col" data-testid="signup-chat-draft">
      <div className="flex h-14 shrink-0 items-center gap-2 border-b px-5">
        <FileTextIcon className="text-muted-foreground size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{doc.title || t('untitled')}</span>
        <span className="text-muted-foreground shrink-0 text-xs" role="status">
          {status}
        </span>
        <Button type="button" variant="ghost" size="icon" className="lg:hidden" onClick={onClose} aria-label={t('close')}>
          <Close />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-8 lg:px-10">
        <article className="mx-auto flex max-w-2xl flex-col gap-8">
          <header className="flex flex-col gap-1">
            {doc.title ? <h2 className="text-2xl font-medium tracking-tight text-balance">{doc.title}</h2> : <Skeleton className="h-8 w-2/3" />}
            {preparedFor ? <p className="text-muted-foreground text-sm">{t('preparedFor', { name: preparedFor })}</p> : null}
          </header>
          <section className="flex flex-col gap-3">
            {doc.parts[0] ? <h3 className="text-base font-medium">{doc.parts[0]}</h3> : null}
            {doc.body ? (
              <UnifiedMarkdown content={doc.body} trust="untrusted" isStreaming={draft.state === 'writing'} />
            ) : (
              <div className="flex flex-col gap-2" aria-hidden>
                {['w-full', 'w-5/6', 'w-1/2'].map((width) => (
                  <Skeleton key={width} className={`h-3 rounded-md py-0 ${width}`} />
                ))}
              </div>
            )}
          </section>
          {doc.parts.length > 1 ? (
            <section className="flex flex-col gap-3 border-t pt-6" aria-labelledby="signup-chat-left">
              <h3 id="signup-chat-left" className="text-muted-foreground text-sm">
                {t('left')}
              </h3>
              <ol start={2} className="flex flex-col gap-2 text-sm">
                {doc.parts.slice(1).map((part, index) => (
                  <li key={`${index}-${part}`} className="flex gap-3">
                    <span className="text-muted-foreground w-3 shrink-0 tabular-nums">{index + 2}</span>
                    <span className="min-w-0 wrap-break-word">{part}</span>
                  </li>
                ))}
              </ol>
              {draft.state === 'done' && finish ? <FinishDocument {...finish} /> : null}
            </section>
          ) : null}
        </article>
      </div>
    </div>
  );
}

/** The way to the card. Nothing for an account that can start no trial. */
function FinishDocument({ accountId, onFinish }: { accountId: string; onFinish: () => void }) {
  const t = useTranslations('signupChat.draft');
  const { data: account } = useAccountState({ accountId });
  const terms = account?.signup_trial;
  if (!terms) return null;
  return (
    <div className="animate-in fade-in-0 mt-3 flex flex-col items-start gap-2">
      <Button type="button" onClick={onFinish}>
        {t('finish')}
      </Button>
      <p className="text-muted-foreground text-xs">{t('finishNote', { days: terms.days })}</p>
    </div>
  );
}
