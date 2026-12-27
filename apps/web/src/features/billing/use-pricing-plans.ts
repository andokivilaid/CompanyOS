'use client';

import {
  FREE_PLAN,
  PRICING_FEATURE_COUNTS,
  PRICING_PLANS,
  type PricingPlan,
  type PricingPlanId,
} from '@/features/billing/pricing-plans';
import { useTranslations } from '@/i18n/use-translations';
import { useCallback, useMemo } from 'react';

/** One plan card in the visitor's language: structure from the plan, every string from `billing.pricing.plans.*`. */
function useLocalizePlan() {
  const t = useTranslations('billing.pricing.plans');
  return useCallback(
    (plan: PricingPlan): PricingPlan => {
      const id: PricingPlanId = plan.id;
      return {
        ...plan,
        name: t(`${id}.name`),
        note: t(`${id}.note`),
        ...(id === 'enterprise' ? { price: t('enterprise.price') } : {}),
        ...(plan.unit ? { unit: t(`${id}.unit`) } : {}),
        features: Array.from({ length: PRICING_FEATURE_COUNTS[id] }, (_, index) => t(`${id}.f${index + 1}`)),
      };
    },
    [t],
  );
}

/** The three /pricing cards in the visitor's language: the signup trial, Credits, Enterprise. */
export function usePricingPlans(): PricingPlan[] {
  const localize = useLocalizePlan();
  return useMemo(() => PRICING_PLANS.map(localize), [localize]);
}

/**
 * The cards the in-app upgrade modal shows: Free and Credits, no Enterprise.
 * Free, not the trial: the modal's plan view is for a workspace already on
 * Free. A workspace that may still start the trial gets the trial view.
 */
export function useUpgradePlans(): PricingPlan[] {
  const localize = useLocalizePlan();
  return useMemo(
    () => [FREE_PLAN, ...PRICING_PLANS.filter((plan) => plan.id === 'credits')].map(localize),
    [localize],
  );
}
