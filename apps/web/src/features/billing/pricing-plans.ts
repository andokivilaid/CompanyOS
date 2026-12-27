/**
 * Ids for the MARKETING plan cards. DISPLAY-ONLY.
 *
 * These are React keys and copy lookups for the three cards on /pricing and the
 * cards in the upgrade modal. They are NOT billing identifiers and must never
 * be compared against an API tier key, `subscription.tier_key`, a Stripe
 * price/product id, or an entitlement key. To branch on what an account is
 * actually on, use `resolvedPlan(accountState)` from `@kortix/sdk`.
 *
 * `PRICING_PLANS` is the English source for server-rendered surfaces that
 * cannot call a translation hook: the JSON-LD offers in the root layout and the
 * `/markdown/pricing.md` page. The pages themselves read the same copy from
 * `billing.pricing.plans.*` in the translation catalogs through
 * `usePricingPlans()`. `pricing-copy.test.ts` fails when the two differ.
 *
 * /pricing leads with the signup trial (KRTX-5516): a new account's first
 * workspace starts a card-backed trial, not Free. `FREE_PLAN` is the Free card
 * the in-app upgrade modal still shows: a workspace that is on Free keeps it.
 */
export type PricingPlanId = 'trial' | 'free' | 'credits' | 'enterprise';

/**
 * The signup trial's terms, as /pricing states them. The API's
 * `SIGNUP_TRIAL` (apps/api/src/billing/services/tiers.ts) is the source;
 * `pricing-copy.test.ts` checks the copy against these numbers.
 */
export const SIGNUP_TRIAL_TERMS = { days: 7, credits: 500, monthlyUsd: 50 } as const;

export type PricingPlan = {
  id: PricingPlanId;
  name: string;
  price: string;
  unit?: string;
  note: string;
  highlight?: boolean;
  features: string[];
};

/** How many `f<n>` feature keys each plan has in the catalogs. */
export const PRICING_FEATURE_COUNTS: Record<PricingPlanId, number> = {
  trial: 4,
  free: 4,
  credits: 7,
  enterprise: 6,
};

/** The Free card of the in-app upgrade modal: what a workspace on Free has. */
export const FREE_PLAN: PricingPlan = {
  id: 'free',
  name: 'Free',
  price: '$0',
  note: 'Start with real sandbox credits.',
  features: [
    '500 credits / month on your first workspace',
    'No card needed',
    // resolve-billing.ts `paysForManagedModels`: the free family never gets
    // managed models, so the card states what sending needs (KRTX-4494).
    'Models run on your own API key or ChatGPT subscription',
    'Managed models are on the Credits plan only',
  ],
};

export const PRICING_PLANS: PricingPlan[] = [
  {
    id: 'trial',
    name: 'Free trial',
    price: '$0',
    unit: 'for 7 days',
    note: 'Try Kortix for 7 days. A card is required.',
    features: [
      '500 credits for 7 days',
      'No charge today. Then $50 a month on Credits',
      'Cancel in Billing before day 7 and pay nothing',
      // The trial is the Credits plan (resolve-billing.ts `paysForManagedModels`).
      'Managed models included',
    ],
  },
  {
    id: 'credits',
    name: 'Credits',
    price: '$50',
    unit: '/ month and up',
    note: 'From $50 a month. Pick the credits your team needs.',
    highlight: true,
    features: [
      'Managed models: DeepSeek, GLM. Zero data retention',
      'Unlimited members, one shared credit pool',
      'Unused credits roll over one month',
      'Raise your tier any time. The new credits land at once',
      'Higher model rate limits',
      'Support via email',
      // PLAN_BONUS_STEPS' top percent (compute-pricing.ts); pricing-copy.test.ts checks it.
      'Up to 30% bonus credits on bigger tiers',
    ],
  },
  {
    id: 'enterprise',
    name: 'Enterprise',
    price: 'Custom',
    note: 'Scale, security, and your deployment.',
    features: [
      'Everything in Credits',
      'SAML SSO + SCIM directory sync',
      'Advanced RBAC + audit logs',
      'Cloud, VPC, or on-prem',
      'BYOK, ChatGPT subscription, and managed model controls',
      'SLA & dedicated support',
    ],
  },
];
