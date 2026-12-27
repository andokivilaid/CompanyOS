'use client';

import {
  DotsThreeIcon,
  GithubLogoIcon,
  GoogleLogoIcon,
  type Icon,
  LinkedinLogoIcon,
  RedditLogoIcon,
  SparkleIcon,
  TiktokLogoIcon,
  UsersIcon,
  XLogoIcon,
  YoutubeLogoIcon,
} from '@phosphor-icons/react';
import type { ProvisionPhase } from '@kortix/sdk';
import { HEARD_FROM, HEARD_FROM_NAMES, type HeardFrom } from '@kortix/shared/heard-from';
import { useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';
import { track } from '@/lib/track';
import { useAuth } from '@/features/providers/auth-provider';
import { OnboardingFrame, SkipButton, StepActions } from '@kortix/ui/workspace/home/onboarding-frame';
import { OnboardingOptions, USE_CASE_ICONS } from '@kortix/ui/workspace/home/onboarding-options';
import { rememberDraftStep } from '@kortix/ui/workspace/home/onboarding-draft';
import {
  ASKED_BEFORE,
  onboardingStepCount,
  readOnboardingChat,
  stepAfterProfile,
  useCases,
} from '@kortix/ui/workspace/home/workspace-onboarding-steps';
import { HandoffSteps } from '@kortix/ui/workspace/new/workspace-handoff';

import {
  readSignupAnswers,
  rememberSignupAnswers,
  type SignupAnswers,
} from './signup-answers';

export const HEARD_FROM_ICONS: Record<HeardFrom, Icon> = {
  youtube: YoutubeLogoIcon,
  x: XLogoIcon,
  linkedin: LinkedinLogoIcon,
  tiktok: TiktokLogoIcon,
  reddit: RedditLogoIcon,
  github: GithubLogoIcon,
  google_search: GoogleLogoIcon,
  ai_assistant: SparkleIcon,
  friend_or_colleague: UsersIcon,
  other: DotsThreeIcon,
};

const QUESTIONS = ['heard_from', 'use_case'] as const;

/** The wizard's own count, plus the question only this screen asks. */
const stepTotal = () => ASKED_BEFORE + onboardingStepCount();

/**
 * Open the new workspace's setup on the step after the questions: answered or
 * skipped, the use case was asked once. Its bar is kept too, so this screen's
 * own frame stands until the wizard is up (`OnboardingCover`).
 */
export function continueSetupIn(projectId: string): void {
  rememberDraftStep(projectId, stepAfterProfile(readOnboardingChat()), {
    current: QUESTIONS.length,
    total: stepTotal(),
    asked: ASKED_BEFORE,
    signOut: true,
  });
}

/**
 * The first two steps of a new person's setup: where they heard about Kortix,
 * and what they will use it for. One click each, and each can be skipped.
 * They are asked before there is a workspace: it is created while they answer
 * (`onFirstAnswer`), and its setup wizard goes on from the third step, on the
 * same screen with the same step bar (`OnboardingFrame`). Every answer is one
 * `signup_question_answered` event, sent on the click.
 *
 * `creating`: both are done and the workspace is not there yet. The third step
 * waits for it on this same screen, with the server's progress.
 */
export function SignupQuestions({
  creating,
  phase,
  onFirstAnswer,
  onDone,
}: {
  creating: boolean;
  /** The latest provisioning phase the create streamed. */
  phase: ProvisionPhase | null;
  onFirstAnswer: () => void;
  onDone: () => void;
}) {
  const t = useTranslations('signupQuestions');
  const tSetup = useTranslations('workspaceOnboarding');
  const { signOut } = useAuth();
  const [answers, setAnswers] = useState<SignupAnswers>(readSignupAnswers);
  const [index, setIndex] = useState(answers.heard_from ? 1 : 0);
  const question = QUESTIONS[index]!;
  const [total] = useState(stepTotal);

  const answer = (given: SignupAnswers) => {
    const next = { ...answers, ...given };
    setAnswers(next);
    rememberSignupAnswers(next);
    track(
      'signup_question_answered',
      { question, answer: given[question] ?? 'skipped' },
      { beforeNavigation: true },
    );
    onFirstAnswer();
    if (index < QUESTIONS.length - 1) setIndex(index + 1);
    else onDone();
  };

  if (creating) {
    return (
      <OnboardingFrame
        data-testid="signup-questions"
        step="creating"
        title={t('creating')}
        progress={{ current: QUESTIONS.length, total, locked: QUESTIONS.length, onSelect: () => {} }}
        onSignOut={() => void signOut()}
      >
        <div role="status" aria-live="polite" aria-busy="true" className="flex justify-center">
          <HandoffSteps phase={phase} hold />
        </div>
      </OnboardingFrame>
    );
  }

  const title = question === 'heard_from' ? t('heardFrom.title') : tSetup('profile.title');

  return (
    <OnboardingFrame
      data-testid="signup-questions"
      step={question}
      title={title}
      progress={{ current: index, total, onSelect: setIndex }}
      onSignOut={() => void signOut()}
    >
      {question === 'heard_from' ? (
        <OnboardingOptions
          label={title}
          options={HEARD_FROM.map((id) => ({
            id,
            label: HEARD_FROM_NAMES[id] ?? t(`heardFrom.${id}`),
            mark: HEARD_FROM_ICONS[id],
          }))}
          value={answers.heard_from === 'skipped' ? undefined : answers.heard_from}
          onPick={(id) => answer({ heard_from: id })}
        />
      ) : (
        <OnboardingOptions
          label={title}
          options={useCases.map((id) => ({ id, label: tSetup(`useCases.${id}`), mark: USE_CASE_ICONS[id] }))}
          value={answers.use_case === 'skipped' ? undefined : answers.use_case}
          onPick={(id) => answer({ use_case: id })}
        />
      )}
      <StepActions>
        <SkipButton onClick={() => answer({ [question]: 'skipped' })} />
      </StepActions>
    </OnboardingFrame>
  );
}
