/**
 * Web billing links. Mobile has no in-app purchase; a
 * Stripe subscriber manages billing on the web app.
 */

import { log } from '@/lib/logger';
import { openLink } from '@/lib/utils/open-link';

/**
 * Open an external URL (web billing management, the Stripe portal, …) through
 * the app's one link rule (`openLink`): the in-app browser (KRTX-2104).
 * Rejects when the link cannot open.
 */
export async function openExternalUrl(url: string): Promise<void> {
  log.log('🌐 Opening external URL:', url);
  await openLink(url);
}
