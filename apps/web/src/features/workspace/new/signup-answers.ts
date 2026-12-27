import { setWorkspaceOnboardingProfile, type KortixProject, type OnboardingUseCase } from '@kortix/sdk';
import { HEARD_FROM, type HeardFrom } from '@kortix/shared/heard-from';
import { useCases } from '@kortix/ui/workspace/home/workspace-onboarding-steps';

/**
 * The two questions a new person answers while their workspace is created
 * (`SignupQuestions`). It does not exist yet, so the browser keeps the
 * answers: a reload never asks twice. `heard_from` goes to PostHog
 * only; `use_case` is written to the workspace once there is one
 * (`saveSignupUseCase`). The sign-out sweep removes the key
 * (`APP_STORAGE_PREFIXES`).
 */
export const SIGNUP_ANSWERS_KEY = 'kortix:signup-answers';

export type SignupAnswers = {
  heard_from?: HeardFrom | 'skipped';
  use_case?: OnboardingUseCase | 'skipped';
};

/** The stored answers. An unknown value, an older shape or no storage reads as not answered. */
export function readSignupAnswers(): SignupAnswers {
  try {
    const stored = JSON.parse(window.localStorage.getItem(SIGNUP_ANSWERS_KEY) ?? '{}') as Record<string, unknown>;
    const known = <T extends string>(value: unknown, ids: readonly T[]) =>
      value === 'skipped' ? value : ids.find((id) => id === value);
    return { heard_from: known(stored.heard_from, HEARD_FROM), use_case: known(stored.use_case, useCases) };
  } catch {
    return {};
  }
}

export function rememberSignupAnswers(answers: SignupAnswers): void {
  try {
    window.localStorage.setItem(SIGNUP_ANSWERS_KEY, JSON.stringify(answers));
  } catch {
    // Storage unavailable (privacy mode): a reload asks again.
  }
}

/** Both questions were answered or skipped in this browser. */
export function signupQuestionsDone(): boolean {
  const answers = readSignupAnswers();
  return Boolean(answers.heard_from && answers.use_case);
}

/**
 * Write the use case to the new workspace, as the setup wizard's first step
 * does, so the wizard never asks it again and the first chat suggests prompts
 * for it. Returns the updated workspace, or null when there was nothing to
 * save or the write failed: a lost answer must not keep a person out of their
 * workspace.
 */
export async function saveSignupUseCase(projectId: string): Promise<KortixProject | null> {
  const { use_case: useCase } = readSignupAnswers();
  if (!useCase || useCase === 'skipped') return null;
  return setWorkspaceOnboardingProfile(projectId, { use_case: useCase }).catch(() => null);
}
