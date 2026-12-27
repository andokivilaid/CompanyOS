import type { OnboardingUseCase } from '@kortix/sdk';
import { onboardingAppIds } from '@kortix/ui/workspace/home/workspace-onboarding-steps';

/**
 * The apps the chat offers, by slug in the Kortix app catalogue. Brand names,
 * so not translated. The marks are `public/connector-icons/<slug>.svg`: the
 * question shows before the catalogue could load.
 */
const TOOL_NAMES: Record<string, string> = {
  gmail: 'Gmail',
  google_calendar: 'Google Calendar',
  google_drive: 'Google Drive',
  google_docs: 'Google Docs',
  google_sheets: 'Google Sheets',
  slack: 'Slack',
  notion: 'Notion',
  linear: 'Linear',
  github: 'GitHub',
  hubspot: 'HubSpot',
  sentry: 'Sentry',
  atlassian: 'Atlassian',
  vercel: 'Vercel',
  supabase: 'Supabase',
  figma: 'Figma',
  posthog: 'PostHog',
  miro: 'Miro',
  canva: 'Canva',
  webflow: 'Webflow',
  intercom: 'Intercom',
  stripe: 'Stripe',
  airtable: 'Airtable',
  paypal: 'PayPal',
};

const ANYONE = ['gmail', 'google_calendar', 'notion', 'google_drive', 'slack', 'github'];
const PERSONAL = ['gmail', 'google_calendar', 'notion', 'google_drive', 'google_docs', 'google_sheets'];

export interface OnboardingTool {
  slug: string;
  name: string;
  icon: string;
}

export const onboardingTools = (slugs: readonly string[]): OnboardingTool[] =>
  slugs.flatMap((slug) => (TOOL_NAMES[slug] ? [{ slug, name: TOOL_NAMES[slug], icon: `/connector-icons/${slug}.svg` }] : []));

/** The six apps to offer: the use case's own, as the setup wizard leads with. */
export function toolsFor(useCase: OnboardingUseCase | undefined, personal: boolean): OnboardingTool[] {
  if (personal) return onboardingTools(PERSONAL);
  const own = onboardingTools(onboardingAppIds(useCase).map((id) => id.replace(/^kortix:/, '')));
  return own.length > 0 ? own : onboardingTools(ANYONE);
}
