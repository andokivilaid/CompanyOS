import type { Metadata } from 'next';
import type { ReactNode } from 'react';

// A per-sign-in launch page carries a signed ticket: never in a search index.
export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function ConnectorSignInLayout({ children }: { children: ReactNode }) {
  return children;
}
