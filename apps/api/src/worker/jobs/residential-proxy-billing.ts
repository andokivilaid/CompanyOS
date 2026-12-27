import { syncResidentialProxyCharges } from '../../billing/services/residential-proxy-charges';
import { config } from '../../config';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const INTERVAL_MS = 5 * 60_000;

// Leader only, serial: every 5 minutes, debit the residential proxy charges and
// browser CAPTCHA solves Platinum published since the last tick
// (billing/services/residential-proxy-charges.ts).
const worker = leaderTimer(async () => {
  await runWorkerTick('residential-proxy-billing', () => syncResidentialProxyCharges());
  return INTERVAL_MS;
}, { name: 'residential-proxy-billing' });

/**
 * Runs only where Kortix charges for usage and something can spend residential
 * bytes or CAPTCHA solves: sandboxes with the residential proxy turned on, or Browser accounts
 * (connectors/kortix-agent/browser: every browser on Platinum, managed exit by
 * default).
 */
export function residentialProxyBillingRuns(env: {
  KORTIX_BILLING_INTERNAL_ENABLED?: boolean;
  PLATINUM_API_KEY?: string;
  PLATINUM_API_URL?: string;
  KORTIX_PLATINUM_RESIDENTIAL_PROXY?: boolean;
} = config): boolean {
  if (!env.KORTIX_BILLING_INTERNAL_ENABLED || !env.PLATINUM_API_KEY) return false;
  return Boolean(env.KORTIX_PLATINUM_RESIDENTIAL_PROXY || env.PLATINUM_API_URL);
}

export function startResidentialProxyBillingWorker(): void {
  if (!residentialProxyBillingRuns()) return;
  worker.start();
}

export const stopResidentialProxyBillingWorker = worker.stop;
