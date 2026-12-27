/**
 * Pricing Configuration
 *
 * Display-only plan cards. Mirrors apps/web/src/features/billing/pricing-plans.ts.
 */

import { SparkleIcon as Sparkles, UsersIcon as Users, BuildingsIcon as Building2 } from '@/lib/icons';

// =============================================================================
// WEB-SYNCED PLANS (credits-only)
//
// Source of truth: apps/web/src/features/billing/pricing-plans.ts
// Mobile has NO in-app purchase — plans are display-only and the "Get Started"
// button sends users to the web pricing page to subscribe. Keep this array in
// sync with the web file above; only `icon` is mobile-specific.
// =============================================================================

export type PricingPlanId = 'free' | 'credits' | 'enterprise';

export interface PricingPlan {
  id: PricingPlanId;
  name: string;
  price: string;
  unit?: string;
  note: string;
  highlight?: boolean;
  features: string[];
  icon?: any; // mobile-only: React component for the card icon
}

export const PRICING_PLANS: PricingPlan[] = [
  {
    id: 'free',
    name: 'Free',
    price: '$0',
    note: 'Start with real sandbox credits.',
    icon: Sparkles,
    features: [
      '500 credits / month on your first workspace',
      'No card needed',
      // KRTX-4494: kept in sync with apps/web/src/features/billing/pricing-plans.ts —
      // the free family never gets managed models.
      'Models run on your own API key or ChatGPT subscription',
      'Managed models are on the Credits plan only',
    ],
  },
  {
    id: 'credits',
    name: 'Credits',
    price: '$50',
    unit: '/ month and up',
    note: 'From $50 a month. Pick the credits your team needs.',
    highlight: true,
    icon: Users,
    features: [
      'Everything in Free',
      'Managed models: DeepSeek, GLM. Zero data retention',
      'Unlimited members, one shared credit pool',
      'Unused credits roll over one month',
      'Top up any time. Top-ups never expire',
      'Higher model rate limits',
      'Support via email',
    ],
  },
  {
    id: 'enterprise',
    name: 'Enterprise',
    price: 'Custom',
    note: 'Scale, security, and your deployment.',
    icon: Building2,
    features: [
      'Everything in Credits',
      'SAML SSO + SCIM directory sync',
      'Advanced RBAC + audit logs',
      'Cloud, VPC, or on-prem',
      'BYOK, ChatGPT subscription, and managed model controls',
      'SLA, DPA & dedicated support',
    ],
  },
];
