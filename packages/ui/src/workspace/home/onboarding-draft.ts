import { inviteWorkspaceMember } from '@kortix/sdk';
import { ONBOARDING_STEPS, type OnboardingStep } from './workspace-onboarding-steps';

/**
 * What the browser keeps of one workspace's unfinished setup: the step on
 * screen, so a reload or a checkout the person left comes back to it; its step
 * bar, so `OnboardingCover` can draw that screen before the workspace has
 * loaded; and the teammates to invite once the trial runs. A workspace nobody
 * has paid for yet emails nobody, so their invites wait here
 * (`sendHeldInvites`). The sign-out sweep removes the key (`kortix:` in
 * apps/web `APP_STORAGE_PREFIXES`).
 */
const draftKey = (projectId: string) => `kortix:onboarding-draft:${projectId}`;

/** The top of the setup screen, as it was last drawn. `asked`: how many of its steps came before the workspace. */
export type OnboardingBar = { current: number; total: number; asked: number; signOut: boolean };
type OnboardingDraft = { step?: OnboardingStep; bar?: OnboardingBar; invites?: string[] };

const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

/** `useSyncExternalStore` over this tab's own draft writes. */
export function subscribeDraft(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The stored draft as text: a stable snapshot for `useSyncExternalStore`. */
export function readDraftText(projectId: string): string | null {
  try {
    return window.localStorage.getItem(draftKey(projectId));
  } catch {
    return null;
  }
}

/** An unknown step or bar reads as none: an older build may have written it. */
export function parseDraft(text: string | null): OnboardingDraft {
  try {
    const stored = JSON.parse(text ?? '{}') as Record<string, unknown>;
    const bar = stored.bar as Partial<OnboardingBar> | undefined;
    return {
      step: ONBOARDING_STEPS.find((name) => name === stored.step),
      bar:
        typeof bar?.current === 'number' && typeof bar.total === 'number'
          ? {
              current: bar.current,
              total: bar.total,
              asked: typeof bar.asked === 'number' ? bar.asked : 0,
              signOut: bar.signOut === true,
            }
          : undefined,
      invites: Array.isArray(stored.invites)
        ? stored.invites.filter((email): email is string => typeof email === 'string')
        : undefined,
    };
  } catch {
    return {};
  }
}

const readDraft = (projectId: string): OnboardingDraft => parseDraft(readDraftText(projectId));

/** False when the browser keeps nothing (privacy mode). */
function writeDraft(projectId: string, change: OnboardingDraft): boolean {
  try {
    window.localStorage.setItem(draftKey(projectId), JSON.stringify({ ...readDraft(projectId), ...change }));
    changed();
    return true;
  } catch {
    return false;
  }
}

export const readDraftStep = (projectId: string): OnboardingStep | undefined => readDraft(projectId).step;
export const readDraftAsked = (projectId: string): number => readDraft(projectId).bar?.asked ?? 0;
export const rememberDraftStep = (projectId: string, step: OnboardingStep, bar: OnboardingBar): void =>
  void writeDraft(projectId, { step, bar });
/** The setup has ended, here or somewhere else (another tab, member or device). The held invites stay for their own send. */
export const forgetDraftStep = (projectId: string): void =>
  void (readDraftStep(projectId) && writeDraft(projectId, { step: undefined, bar: undefined }));

export const readHeldInvites = (projectId: string): string[] => readDraft(projectId).invites ?? [];
/** Keep these teammates for later. False when the browser cannot: invite them now instead. */
export const holdInvites = (projectId: string, invites: string[]): boolean => writeDraft(projectId, { invites });

/** Ends the draft's life: the setup is over. */
export function forgetOnboardingDraft(projectId: string): void {
  try {
    window.localStorage.removeItem(draftKey(projectId));
    changed();
  } catch {
    // Storage unavailable: there is nothing to forget.
  }
}

/**
 * Invite the teammates kept during the setup, once. Returns the emails the
 * server refused, for the caller to name; opening the workspace never waits
 * on this.
 */
export async function sendHeldInvites(projectId: string): Promise<string[]> {
  const emails = readHeldInvites(projectId);
  if (emails.length === 0) return [];
  // Emptied first: a second return to this page must not invite anybody twice.
  holdInvites(projectId, []);
  const results = await Promise.allSettled(
    emails.map((email) => inviteWorkspaceMember(projectId, { email, role: 'member' })),
  );
  return emails.filter((_, index) => results[index]?.status === 'rejected');
}
