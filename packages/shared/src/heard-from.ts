/**
 * "How did you hear about Kortix?", asked once of a new person on the web
 * (`SignupQuestions`) and in the mobile app (`HeardFromQuestion`). Both send
 * `signup_question_answered` with `question: 'heard_from'`.
 */

/** Where a person heard about Kortix, in display order. PostHog keeps these ids: never rename one. */
export const HEARD_FROM = [
  'youtube',
  'x',
  'linkedin',
  'tiktok',
  'reddit',
  'github',
  'google_search',
  'ai_assistant',
  'friend_or_colleague',
  'other',
] as const;
export type HeardFrom = (typeof HEARD_FROM)[number];

/** Product names read the same in every language; each app translates the rest. */
export const HEARD_FROM_NAMES: Partial<Record<HeardFrom, string>> = {
  youtube: 'YouTube',
  x: 'X (Twitter)',
  linkedin: 'LinkedIn',
  tiktok: 'TikTok',
  reddit: 'Reddit',
  github: 'GitHub',
};
