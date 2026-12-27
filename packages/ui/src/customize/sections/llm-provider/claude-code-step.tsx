'use client';

import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from '../../../i18n';
import { Button } from '../../../primitives/button';
import { Field, FieldLabel } from '../../../primitives/field';
import { Input } from '../../../primitives/input';
import Loading from '../../../primitives/loading';

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Claude's step where ChatGPT shows a device code: Kortix ran the unmodified
 * `claude setup-token`, claude.com is open in a new tab, and the member pastes
 * the code it shows after the approval. The Google AI Ultra sign-in uses the
 * same step with its own copy (`copy="googleAiUltra"`): the member pastes the
 * address of the page Google opens after the approval.
 *
 * The sign-in finishes only when the code comes back here, and a flow that
 * gets no code expires after 10 minutes (`FLOW_TTL_MS`). Most expired Claude
 * sign-ins were people who approved on claude.com and never came back, so the
 * step spells out the round trip as three numbered steps, puts the code field
 * below them as its own labeled field, and moves the cursor there when the
 * person returns to this tab.
 */
export function ClaudeCodeStep({
  url,
  checking,
  onSubmit,
  copy = 'claudeSubscription',
}: {
  url: string | null;
  checking: boolean;
  onSubmit: (code: string) => void;
  /** The translation namespace of the steps, the field and the button. */
  copy?: 'claudeSubscription' | 'googleAiUltra';
}) {
  const t = useTranslations(copy);
  const tSheet = useTranslations('providerSheet');
  const [code, setCode] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const codeId = useId();
  const canSubmit = !!url && code.trim().length > 0 && !checking;

  // claude.com opens in another tab. Back on this one, the code field is
  // where the next keystroke (the paste) belongs.
  useEffect(() => {
    const focusCode = () => {
      if (document.visibilityState === 'visible' && !input.current?.value) input.current?.focus();
    };
    window.addEventListener('focus', focusCode);
    document.addEventListener('visibilitychange', focusCode);
    return () => {
      window.removeEventListener('focus', focusCode);
      document.removeEventListener('visibilitychange', focusCode);
    };
  }, []);

  return (
    <div className="space-y-4" data-provider-claude-code="">
      <ol className="bg-muted/60 divide-border divide-y rounded-xl px-4">
        <ClaudeStep number={1} title={t('stepApproveTitle')} description={t('stepApproveDescription')}>
          {url ? (
            <Button variant="secondary" className="gap-1.5" asChild>
              <a href={url} target="_blank" rel="noopener noreferrer">
                {tSheet('openLink', { host: hostOf(url) })}
                <ArrowSquareOutIcon className="shrink-0" />
              </a>
            </Button>
          ) : (
            <p className="text-muted-foreground flex items-center gap-2 text-xs">
              <Loading className="size-3.5 shrink-0" />
              {t('starting')}
            </p>
          )}
        </ClaudeStep>
        <ClaudeStep number={2} title={t('stepCopyTitle')} description={t('stepCopyDescription')} />
        <ClaudeStep number={3} title={t('stepPasteTitle')} description={t('stepPasteDescription')} />
      </ol>
      {/* The code is where the sign-in finishes: a labeled field of its own, outside the muted steps. */}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) onSubmit(code.trim());
        }}
      >
        <Field>
          <FieldLabel htmlFor={codeId}>{t('codeLabel')}</FieldLabel>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              id={codeId}
              ref={input}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              data-1p-ignore=""
              data-lpignore="true"
              placeholder={t('codePlaceholder')}
              value={code}
              disabled={!url || checking}
              onChange={(event) => setCode(event.target.value)}
              className="min-w-0 font-mono sm:flex-1"
            />
            <Button type="submit" disabled={!canSubmit} className="gap-1.5">
              {checking ? <Loading className="shrink-0" /> : null}
              {checking ? t('connecting') : t('connect')}
            </Button>
          </div>
        </Field>
      </form>
    </div>
  );
}

function ClaudeStep({
  number,
  title,
  description,
  children,
}: {
  number: number;
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <li className="flex gap-3 py-3">
      <span
        aria-hidden
        className="bg-background text-muted-foreground flex size-6 shrink-0 items-center justify-center rounded-md text-xs font-medium tabular-nums"
      >
        {number}
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <div className="space-y-0.5">
          <p className="text-sm font-medium">{title}</p>
          <p className="text-muted-foreground text-xs text-pretty">{description}</p>
        </div>
        {children}
      </div>
    </li>
  );
}
