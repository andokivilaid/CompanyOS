import { runAppDomainsTick } from '../../apps/domains';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const INTERVAL_MS = 2 * 60_000;

// Leader only, serial: every 2 minutes, move App custom domains along (TXT
// found → connect; certificate issued → active), take the domains of deleted
// Apps off the edge, and charge each active domain's 30-day period
// (apps/domains.ts). A deployment without custom domains has no rows, so a
// tick is three empty reads.
const worker = leaderTimer(async () => {
  await runWorkerTick('app-domains', () => runAppDomainsTick());
  return INTERVAL_MS;
}, { name: 'app-domains' });

export function startAppDomainsWorker(): void {
  worker.start();
}

export const stopAppDomainsWorker = worker.stop;
