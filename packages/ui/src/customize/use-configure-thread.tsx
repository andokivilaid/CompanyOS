'use client';

/**
 * useConfigureThread — the agent-led "configure" path of Customize.
 *
 * Project config (agents, skills, triggers, …) lives in the repo and is
 * read-only from the UI: a change is made by a session that edits the files on
 * a branch and opens a change request. So "Create in chat", "Edit" and "Ask My
 * Kortix" do not write anything. `compose(prompt)` opens `composer`, a request
 * the person edits on the page they are on (KRTX-5328); nothing is sent until
 * they press Send. Send mints the session with the edited request as its
 * durable first prompt, closes Customize and opens the thread. `send(prompt)`
 * skips the composer, for a form the person already submitted (New agent).
 */

import { useCallback, useState, type ReactNode } from 'react';

import type { PendingSessionPrompt } from '@kortix/sdk';
import { useNewProjectSession } from '../internal/hooks/projects/use-new-project-session';
import { useSettingsPanelStore } from '../internal/stores/settings-panel-store';
import { ConfigureComposer } from './configure-composer';
import { useGuardedLeave } from './shared/leave-guard';

export { editConfigPrompt, newConfigPrompt, type ConfigureKind } from '@kortix/shared';

/** A bare string runs on the default agent; a `PendingSessionPrompt` keeps its agent pick. */
type ConfigurePrompt = string | PendingSessionPrompt;

export interface ConfigureThread {
  /** Open the composer with `prompt`. Sends nothing. */
  compose: (prompt: ConfigurePrompt) => void;
  /** Start the configure session with `prompt` now. */
  send: (prompt: ConfigurePrompt) => void;
  /**
   * True while a session is being created. Creating one is a network round-trip
   * (same as the project-home composer), so callers show a spinner and disable
   * their trigger.
   */
  pending: boolean;
  /** The composer `compose` opens. Render it inside the caller, so a modal under it stays open. */
  composer: ReactNode;
}

const asPending = (prompt: ConfigurePrompt): PendingSessionPrompt =>
  typeof prompt === 'string' ? { text: prompt, agent: null, model: null, variant: null } : prompt;

/**
 * `resetOnNavigate`: free the button once the new session opens. For a control that
 * stays on screen (the sidebar); an overlay closes instead, so it keeps `pending`.
 */
export function useConfigureThread(projectId: string, { resetOnNavigate = false }: { resetOnNavigate?: boolean } = {}): ConfigureThread {
  const closeCustomize = useSettingsPanelStore((s) => s.close);
  const [pending, setPending] = useState(false);
  // The last request composed; `open` false once it is closed, so the closing modal still shows it.
  const [draft, setDraft] = useState<{ prompt: PendingSessionPrompt; open: boolean; key: number } | null>(null);
  const close = useCallback(() => setDraft((d) => (d ? { ...d, open: false } : d)), []);
  const newSession = useNewProjectSession(projectId);
  const guardedLeave = useGuardedLeave();

  const send = useCallback(
    (prompt: ConfigurePrompt) => {
      // Guard re-entry: ignore extra clicks while a session is being minted so
      // we don't fire two creates (two billed sessions for one click).
      if (pending) return;
      // Under a page with unsaved edits (the agent editor), the new session
      // waits until the person chooses to leave them.
      guardedLeave(() => {
        setPending(true);
        newSession({
          // The prompt is a durable inbox row from the create itself — the API
          // converts `pending_prompt` inside the session-create transaction, so
          // a closed tab between here and the workbench cannot lose it.
          create: { pending_prompt: asPending(prompt) },
          onNavigate: () => {
            close();
            closeCustomize();
            if (resetOnNavigate) setPending(false);
          },
          // The create failed and said why: the composer stays open with the
          // request, ready to send again.
          onError: () => setPending(false),
        });
      });
    },
    [pending, newSession, closeCustomize, guardedLeave, resetOnNavigate, close],
  );

  const compose = useCallback(
    (prompt: ConfigurePrompt) => setDraft((d) => ({ prompt: asPending(prompt), open: true, key: (d?.key ?? 0) + 1 })),
    [],
  );

  const composer = (
    <ConfigureComposer
      open={draft?.open === true}
      seed={draft?.prompt.text ?? null}
      seedKey={draft?.key ?? 0}
      pending={pending}
      onSend={(text) => (draft ? send({ ...draft.prompt, text }) : undefined)}
      onClose={close}
    />
  );

  return { compose, send, pending, composer };
}
