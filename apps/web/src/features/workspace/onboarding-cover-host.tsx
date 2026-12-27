'use client';

import { projectIdFromPathname } from '@kortix/ui/internal/stores/project-switch-store';
import { OnboardingCover } from '@kortix/ui/workspace/home/onboarding-cover';
import { usePathname, useSearchParams } from 'next/navigation';

import { SIGNUP_TRIAL_PARAM } from '@/features/billing/signup-trial';

/**
 * Holds the setup screen while a workspace still in its setup opens. Only on
 * the workspace's home, where the setup wizard opens. Back from a paid
 * Checkout the setup is over, and that return draws its own screen
 * (`SignupTrialReturnWatcher`).
 */
export function OnboardingCoverHost() {
  const pathname = usePathname();
  const paid = useSearchParams().has(SIGNUP_TRIAL_PARAM);
  const projectId = projectIdFromPathname(pathname);
  if (!projectId || paid || !pathname.endsWith(`/${projectId}`)) return null;
  return <OnboardingCover key={projectId} projectId={projectId} />;
}
