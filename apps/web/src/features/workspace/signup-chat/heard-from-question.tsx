'use client';

import { HEARD_FROM, HEARD_FROM_NAMES, type HeardFrom } from '@kortix/shared/heard-from';
import { KortixLogo } from '@kortix/ui/kortix-logo';

import { useTranslations } from '@/i18n/use-translations';
import { track } from '@/lib/track';

import { rememberSignupAnswers } from '../new/signup-answers';
import { HEARD_FROM_ICONS } from '../new/signup-questions';
import { Activity, type ChatOption, Options, SkipLink } from './chat-parts';
import { useSignupChatStore } from './signup-chat-store';

export function useHeardFromOptions(): ChatOption<HeardFrom>[] {
  const t = useTranslations('signupQuestions');
  return HEARD_FROM.map((id) => {
    const Mark = HEARD_FROM_ICONS[id];
    return { id, label: HEARD_FROM_NAMES[id] ?? t(`heardFrom.${id}`), mark: <Mark className="text-muted-foreground size-4 shrink-0" /> };
  });
}

/** Keep the answer: the chat's transcript, the browser, and PostHog. */
export function saveHeardFrom(id: HeardFrom | 'skipped', label: string): void {
  const chat = useSignupChatStore.getState();
  rememberSignupAnswers({ use_case: chat.answers.work?.useCase, heard_from: id });
  track('signup_question_answered', { question: 'heard_from', answer: id });
  chat.answer('heard_from', { id, label });
}

/**
 * The question a person passed by with "Finish this document", asked after
 * the card while the workspace is set up (`SignupTrialReturnWatcher`).
 */
export function HeardFromQuestion({ onDone }: { onDone: () => void }) {
  const t = useTranslations('signupQuestions');
  const tChat = useTranslations('signupChat');
  const tTrial = useTranslations('signupTrial');
  const options = useHeardFromOptions();
  const pick = (id: HeardFrom | 'skipped', label: string) => {
    saveHeardFrom(id, label);
    onDone();
  };
  return (
    <div className="bg-background fixed inset-0 z-50 overflow-y-auto" data-testid="signup-heard-from">
      <main className="mx-auto flex min-h-full w-full max-w-xl flex-col justify-center gap-6 px-5 py-10">
        <KortixLogo size={20} variant="icon" />
        <div className="flex flex-col gap-2">
          <h1 className="text-2xl font-medium tracking-tight text-balance">{t('heardFrom.title')}</h1>
          <Activity state="running">{tTrial('setupTitle')}</Activity>
        </div>
        <div className="flex flex-col gap-3">
          <Options label={t('heardFrom.title')} columns={3} options={options} onPick={({ id, label }) => pick(id, label)} />
          <SkipLink label={tChat('skip')} onSkip={() => pick('skipped', tChat('skip'))} />
        </div>
      </main>
    </div>
  );
}
