import type {
  OnboardingCompanySize,
  OnboardingProfile,
  OnboardingUseCase,
} from '@kortix/sdk';

/**
 * Every step, in order. Two are conditional: `chat` exists only when `/signup`
 * was told the team works in Slack or Teams, and `invite` exists only for a
 * person who may invite members and did not tell `/signup` they work alone.
 * `connect` always counts, so the step bar holds still; with no app picked on
 * `apps`, the way forward passes over it. The last step opens the workspace.
 * No step asks for a model: Kortix models run without one, and the workspace
 * home offers the ChatGPT and Claude subscriptions.
 */
export const ONBOARDING_STEPS = ['profile', 'chat', 'apps', 'connect', 'invite'] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/** Where `/signup` heard the team works: its first question. */
export type SignupChannel = 'slack' | 'teams' | 'email' | 'solo';
/** A team chat the workspace setup offers to connect. */
export type OnboardingChat = 'slack' | 'teams';

/**
 * The browser keeps the `/signup` answer for the workspace setup, so the
 * question is asked once. Nothing is sent: the answer only decides which
 * channel the setup offers to connect. The sign-in storage sweep keeps this
 * key (`KEEP_STORAGE_KEYS` in apps/web); the setup forgets it when it ends.
 */
export const SIGNUP_CHANNEL_KEY = 'kortix:signup-channel';

export function rememberSignupChannel(channel: SignupChannel): void {
  try {
    window.localStorage.setItem(SIGNUP_CHANNEL_KEY, channel);
  } catch {
    // Storage unavailable (privacy mode): the setup offers no channel step.
  }
}

/** Ends the answer's life: the workspace setup that used it has finished. */
export function forgetSignupChannel(): void {
  try {
    window.localStorage.removeItem(SIGNUP_CHANNEL_KEY);
  } catch {
    // Storage unavailable: there is nothing to forget.
  }
}

/** `true` when `/signup` was told, in this browser, that the person works alone. */
export function readSignupSolo(): boolean {
  try {
    return window.localStorage.getItem(SIGNUP_CHANNEL_KEY) === 'solo';
  } catch {
    return false;
  }
}

/** Slack or Teams when `/signup` was told so in this browser, else `null`. */
export function readOnboardingChat(): OnboardingChat | null {
  try {
    const value = window.localStorage.getItem(SIGNUP_CHANNEL_KEY);
    return value === 'slack' || value === 'teams' ? value : null;
  } catch {
    return null;
  }
}

/**
 * The steps this workspace shows. The step on screen always stays, so an
 * answer that settles late does not pull it away.
 */
export function visibleOnboardingSteps(input: {
  current: OnboardingStep;
  chat: OnboardingChat | null;
  /** The person may invite members and did not say they work alone. */
  invite: boolean;
}): OnboardingStep[] {
  return ONBOARDING_STEPS.filter((name) => {
    if (name === input.current) return true;
    if (name === 'chat') return input.chat !== null;
    if (name === 'invite') return input.invite;
    return true;
  });
}

/**
 * The one question the host asks before the workspace exists
 * (`signup-questions.tsx`). A setup that ends on a checkout always started with
 * it; any other one did where the browser's draft says so.
 */
export const ASKED_BEFORE = 1;

/** How many steps the wizard will count, before it is on screen. */
export function onboardingStepCount(): number {
  return visibleOnboardingSteps({ current: 'profile', chat: readOnboardingChat(), invite: !readSignupSolo() }).length;
}

/** Every use case the API keeps (`ONBOARDING_USE_CASES` in project-settings.ts), in display order. */
export const useCases: readonly OnboardingUseCase[] = [
  'founder',
  'engineering',
  'product_design',
  'sales',
  'marketing',
  'support',
  'finance_ops',
  'hr_recruiting',
  'other',
];

/**
 * The apps each use case meets first in the apps step's grid, by their slug in the
 * Kortix app catalogue (`apps/api/src/connectors/mcp-apps.ts`), most useful
 * first. "Something else" names none: it gets the popular apps.
 */
const USE_CASE_APPS: Record<OnboardingUseCase, readonly string[]> = {
  founder: ['gmail', 'google_calendar', 'notion', 'google_drive', 'linear', 'hubspot'],
  engineering: ['github', 'linear', 'sentry', 'atlassian', 'vercel', 'supabase'],
  product_design: ['figma', 'linear', 'notion', 'atlassian', 'posthog', 'miro'],
  sales: ['hubspot', 'gmail', 'google_calendar', 'google_sheets', 'notion', 'google_drive'],
  marketing: ['hubspot', 'canva', 'webflow', 'google_docs', 'posthog', 'notion'],
  support: ['intercom', 'gmail', 'linear', 'atlassian', 'notion', 'hubspot'],
  finance_ops: ['stripe', 'google_sheets', 'airtable', 'paypal', 'gmail', 'google_drive'],
  hr_recruiting: ['gmail', 'google_calendar', 'google_docs', 'google_sheets', 'notion', 'google_drive'],
  other: [],
};

/** The catalogue ids of the apps a use case meets first. Empty with no answer. */
export function onboardingAppIds(useCase: OnboardingUseCase | undefined): readonly string[] {
  return (useCase ? USE_CASE_APPS[useCase] : []).map((slug) => `kortix:${slug}`);
}

export const companySizes: readonly OnboardingCompanySize[] = ['1-10', '11-50', '51-200', '201-1000', '1000+'];

/** The setup answers saved on the workspace (`metadata.onboarding`). Empty before the first answer. */
export function readOnboardingProfile(
  project: { metadata?: unknown } | null | undefined,
): OnboardingProfile {
  const metadata = project?.metadata as { onboarding?: OnboardingProfile } | null | undefined;
  return metadata?.onboarding ?? {};
}

/** Whether the workspace holds any profile answer the API keeps. */
export function hasSavedProfile(profile: OnboardingProfile): boolean {
  return Boolean(profile.use_case || profile.use_case_note || profile.company_size || profile.company_domain);
}

/** The step after the profile: the team chat `/signup` heard about, else the apps. */
export const stepAfterProfile = (chat: OnboardingChat | null): OnboardingStep => (chat ? 'chat' : 'apps');

/**
 * Where the wizard opens: the profile until it holds an answer, else the step
 * after it. Saved answers live on the workspace, so this resumes on any device.
 */
export function firstOnboardingStep(profile: OnboardingProfile, chat: OnboardingChat | null): OnboardingStep {
  return hasSavedProfile(profile) ? stepAfterProfile(chat) : 'profile';
}

/**
 * The step a person comes back to: the one this browser last showed, else the
 * first one unanswered. The apps picked are not kept, so `connect` resumes on
 * the pick.
 */
export function resumedOnboardingStep(
  remembered: string | undefined,
  profile: OnboardingProfile,
  chat: OnboardingChat | null,
): OnboardingStep {
  const step = ONBOARDING_STEPS.find((name) => name === remembered);
  if (step === 'connect') return 'apps';
  // On the profile, the workspace's own answer decides: another device may have saved it.
  return !step || step === 'profile' ? firstOnboardingStep(profile, chat) : step;
}

/** `https://www.Acme.com/about` → `acme.com`. Not a validator: the API keeps any non-empty text. */
export function normalizeDomain(value: string): string {
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/^www\./, '');
  // Cut at the first path, query or fragment mark: a scan, not `/[/?#].*$/`, which is quadratic on "####…".
  const cut = host.search(/[/?#]/);
  return cut === -1 ? host : host.slice(0, cut);
}

/**
 * The fields worth sending: only what the person answered. An empty string
 * would not clear a saved answer (the API ignores it), so it is left out, and
 * the note goes only with `other`.
 */
export function profileToSave(input: {
  use_case?: OnboardingUseCase;
  use_case_note: string;
  company_size?: OnboardingCompanySize;
  company_domain: string;
}): OnboardingProfile {
  const profile: OnboardingProfile = {};
  if (input.use_case) profile.use_case = input.use_case;
  const note = input.use_case_note.trim();
  if (input.use_case === 'other' && note) profile.use_case_note = note;
  if (input.company_size) profile.company_size = input.company_size;
  const domain = normalizeDomain(input.company_domain);
  if (domain) profile.company_domain = domain;
  return profile;
}
