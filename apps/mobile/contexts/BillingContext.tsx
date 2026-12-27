/**
 * Billing Context — DISABLED
 *
 * No-op wrapper kept for the root layout provider tree.
 */

import type { ReactNode } from 'react';

export function BillingProvider({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
