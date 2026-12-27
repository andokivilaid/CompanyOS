/**
 * The toast of a write the API held for a person (202, a suggestion,
 * `isHeldWrite`), the same on every surface, as Files has it (PR9): "Sent as
 * a suggestion", "Change request #N waits for review.", and Open to its
 * review page. Never the held answer's `message`: it names the review URL,
 * and its length covered the agent page's save bar. Any other failure keeps
 * its error toast (Drive-style Access Plan A7.7).
 */
import { agentConfigHeld, connectorRulesHeld, driveWriteHeld, isHeldWrite, type ConfigChangeHeld } from '@kortix/sdk';
import { useMemo } from 'react';

import { useTranslations } from '../../i18n';
import { errorToast, successToast } from '../../primitives/toast';
import { useUiRouter } from '../../providers/ui-provider';

export interface HeldToastText {
  sent: string;
  request: (number: number) => string;
  open: string;
}

/** The page a change request's `url` names, as an in-app path: the API may name another origin for the same app. */
export function appPathOf(url: string): string {
  const u = new URL(url, 'http://localhost');
  return `${u.pathname}${u.search}${u.hash}`;
}

/** The suggestion a held write became, of any kind, or null. */
export function heldOf(error: unknown): ConfigChangeHeld | null {
  return agentConfigHeld(error) ?? connectorRulesHeld(error) ?? driveWriteHeld(error);
}

/** "Sent as a suggestion", its change request and Open; the title alone when the answer names none. */
export function announceHeld(held: ConfigChangeHeld | null, text: HeldToastText, open: (path: string) => void): void {
  if (!held) {
    successToast(text.sent);
    return;
  }
  const { number, url } = held.change_request;
  successToast(text.sent, {
    description: text.request(number),
    actions: url ? [{ label: text.open, onClick: () => open(appPathOf(url)) }] : undefined,
  });
}

/** `held`: the suggestion toast was shown; `failed`: the error toast (`failed`). */
export function toastWriteFailure(error: unknown, failed: string, text: HeldToastText, open: (path: string) => void): 'held' | 'failed' {
  if (isHeldWrite(error)) {
    announceHeld(heldOf(error), text, open);
    return 'held';
  }
  errorToast(failed);
  return 'failed';
}

/** The held toast with the app's strings (`drives.suggestion.*`) and router: what every surface calls. */
export function useHeldWriteToast() {
  const t = useTranslations('drives');
  const router = useUiRouter();
  return useMemo(() => {
    const text: HeldToastText = {
      sent: t('suggestion.sent'),
      request: (number) => t('suggestion.request', { number }),
      open: t('suggestion.open'),
    };
    const open = (path: string) => router.push(path);
    return {
      announce: (held: ConfigChangeHeld | null) => announceHeld(held, text, open),
      toastWriteFailure: (error: unknown, failed: string) => toastWriteFailure(error, failed, text, open),
    };
  }, [t, router]);
}
