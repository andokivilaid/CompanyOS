'use client';

import { type ReactNode, useCallback, useEffect, useState } from 'react';

import { NewAgentContext, onNewAgentRequest } from '../../internal/layout/project-capability-nav';
import { lazyClient } from '../../lib/lazy-client';

/** Behind an import: it brings the icon registry and the manifest schema, which no page needs before the click. */
const NewAgentDialog = lazyClient(() => import('../../customize/agents/new-agent-dialog').then((m) => m.NewAgentDialog));

/**
 * The sidebar's New agent opens the create dialog in place, with no
 * navigation. The dialog is mounted here, beside `<Sidebar>`, never inside it:
 * on mobile the sidebar is a sheet that unmounts its content when it closes,
 * and New agent closes it, so a dialog inside it shut the moment it opened.
 * `null` until the first click, so the dialog and its hooks mount only when used.
 */
export function NewAgentModalProvider({ projectId, children }: { projectId: string; children: ReactNode }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const openModal = useCallback(() => setOpen(true), []);
  useEffect(() => onNewAgentRequest(openModal), [openModal]);
  return (
    <NewAgentContext.Provider value={openModal}>
      {children}
      {open !== null ? <NewAgentDialog projectId={projectId} open={open} onOpenChange={setOpen} /> : null}
    </NewAgentContext.Provider>
  );
}
