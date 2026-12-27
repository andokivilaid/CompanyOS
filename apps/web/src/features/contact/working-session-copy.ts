import { defaultLocale, locales } from '@/i18n/config';
import { useLocale, useTranslations } from '@/i18n/use-translations';

export const WORKING_SESSION_PATH = '/working-session';

/** True for the booking path with or without a supported locale prefix (SSR uses the prefixed path). */
export function isWorkingSessionPath(pathname: string | null): boolean {
  if (!pathname) return false;
  const [, first, ...rest] = pathname.split('/');
  const publicPath = (locales as readonly string[]).includes(first)
    ? `/${rest.join('/')}`
    : pathname;
  return publicPath.replace(/\/$/, '') === WORKING_SESSION_PATH;
}

export const workingSessionCopy = {
  cta: 'Book a working session',
  solutions: 'Solutions',
  email: 'Work email',
  continue: 'Continue',
  errorEmail: 'Enter a valid email address.',
  errorWorkEmail: 'Use your company email, not a personal one like Gmail.',
  formTitle: 'Tell us about the workflow',
  formDescription: 'Share the process you want to improve. We’ll use it to tailor your session.',
  goal: 'What would you like an agent to do?',
  goalPlaceholder: 'Describe the work in a sentence or two. No sensitive data.',
  errorGoal: 'Tell us what you want the agent to do.',
  skipSize: 'Prefer not to say',
  submit: 'Save and pick a time',
  saveError: 'We couldn’t save your details. They’re still here. Please try again.',
  saved: 'Details received. Pick a time for your call.',
  calendarLoading: 'Loading available times…',
  calendarUnavailable: 'The calendar didn’t load here. Your details are saved.',
  calendarDetails: 'Choose a time for a 30-minute call with the Kortix team.',
  openCalendar: 'Open calendar in a new tab',
  privacyNote: 'We’ll use your details to prepare and follow up on this session.',
  privacyLink: 'Privacy policy',
  intakeTitle: 'Start with your email',
  intakeIntro: 'Share a few details so we can tailor your session, then choose a time.',
} as const;

export function useWorkingSessionCopy() {
  const t = useTranslations('workingSession');
  return (key: keyof typeof workingSessionCopy) =>
    t.has?.(key) ? t(key) : workingSessionCopy[key];
}

export function useWorkingSessionHref() {
  const locale = useLocale();
  return locale === defaultLocale ? WORKING_SESSION_PATH : `/${locale}${WORKING_SESSION_PATH}`;
}
