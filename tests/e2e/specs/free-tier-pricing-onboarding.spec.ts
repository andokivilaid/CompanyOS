import { expect, test } from '@playwright/test';

test.describe('free-tier pricing and onboarding surface', () => {
  test('@target-smoke pricing page presents the 7-day card trial, model options, and sandbox compute terms', async ({
    page,
  }) => {
    await page.goto('/pricing', { waitUntil: 'domcontentloaded' });

    await expect(
      page.getByRole('heading', { level: 1, name: /^Put agents to work across your company\./ }),
    ).toBeVisible();
    // The plan names inside the plans section: the navbar holds hidden links with the same words.
    const plans = page.locator('#plans');
    await expect(plans.getByText('Free trial', { exact: true }).first()).toBeVisible();
    await expect(plans.getByText('Credits', { exact: true }).first()).toBeVisible();
    await expect(plans.getByText('Enterprise', { exact: true }).first()).toBeVisible();

    // The trial card states the signup trial's terms (KRTX-5516, SIGNUP_TRIAL in
    // billing/services/tiers.ts): 7 days, 500 credits, a card, then the $50 plan.
    await expect(page.getByText('Try Kortix for 7 days. A card is required.').first()).toBeVisible();
    await expect(page.getByText('500 credits for 7 days').first()).toBeVisible();
    await expect(page.getByText('No charge today. Then $50 a month on Credits')).toBeVisible();
    await expect(page.getByText('Managed models included')).toBeVisible();
    await expect(page.getByText('No card needed', { exact: true })).toHaveCount(0);
    // The Credits card states the shared pool.
    await expect(page.getByText('Unlimited members, one shared credit pool')).toBeVisible();
    await expect(page.getByText('Unused credits roll over one month')).toBeVisible();

    // Models and sandbox compute are billed apart: the agent-hours and models sections.
    await expect(page.getByRole('heading', { name: /1 credit buys about \d+ minutes of agent computer/ })).toBeVisible();
    await expect(page.getByText('Compute rates', { exact: true })).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Models are billed separately from the agent computer' }),
    ).toBeVisible();

    // The Credits card opens on the $200 tier; picking a tier updates the card live.
    const tier = page.getByRole('slider', { name: 'Monthly credits tier' });
    await expect(tier).toHaveAttribute('aria-valuetext', '20,000 credits, $200 / mo');
    await tier.focus();
    for (let step = 0; step < 3; step++) await tier.press('ArrowRight');
    await expect(tier).toHaveAttribute('aria-valuetext', '50,000 credits, $500 / mo');
    await expect(page.getByText('$500', { exact: true })).toBeVisible();
    await expect(page.getByText(/agent hours/)).toBeVisible();

    await expect(page.getByRole('link', { name: /get started/i }).first()).toHaveAttribute(
      'href',
      '/auth',
    );
  });
});
