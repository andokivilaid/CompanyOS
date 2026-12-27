import { Suspense, type ReactNode } from 'react';

import { OnboardingCoverHost } from '@/features/workspace/onboarding-cover-host';

/**
 * Above every `/workspaces` route, and so above `loading.tsx`, which is blank:
 * the cover holds through the whole way from the create screen to the opened
 * workspace.
 */
export default function WorkspacesLayout({ children }: { children: ReactNode }) {
  return (
    <>
      {/* useSearchParams needs a Suspense boundary of its own. */}
      <Suspense fallback={null}>
        <OnboardingCoverHost />
      </Suspense>
      {children}
    </>
  );
}
