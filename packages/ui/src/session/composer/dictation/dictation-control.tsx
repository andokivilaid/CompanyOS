'use client';

import { MicrophoneIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../../i18n';
import { Button } from '../../../primitives/button';
import Hint from '../../../primitives/hint';
import type { ComposerDictation } from './use-composer-dictation';

/** The composer's other icon buttons: round, a press scale, color on hover. */
/**
 * The composer's microphone: one ghost button before Send. Once a take runs,
 * `DictationBar` replaces the whole toolbar row and this draws nothing.
 */
export function DictationControl({ dictation, disabled = false }: { dictation: ComposerDictation; disabled?: boolean }) {
  const t = useTranslations('dictation');
  const { phase } = dictation;

  if (phase === 'idle' || phase === 'starting') {
    return (
      <Hint
        side="top"
        label={
          <span className="flex flex-col">
            <span>{t('start')}</span>
            <span className="text-muted-foreground">{t('price', { credits: dictation.creditsPerMinute })}</span>
          </span>
        }
      >
        <span className="inline-flex">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('start')}
            disabled={disabled || phase === 'starting'}
            onClick={dictation.start}
          >
            <MicrophoneIcon className="size-4" />
          </Button>
        </span>
      </Hint>
    );
  }

  // A take in progress owns the whole toolbar row: `DictationBar`.
  return null;
}
