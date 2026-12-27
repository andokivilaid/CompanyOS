'use client';

import { useState } from 'react';

import { FooterAlertsButton, type FooterAlert } from './footer-alert-button';
import { useManifestIssuesAlert } from './project-manifest-issues-alert';
import { useSandboxAlert } from './project-sandbox-alert';

/** What needs a fix in this workspace: the sandbox image, then kortix.yaml, behind one icon. Nothing while both are fine. */
export function WorkspaceAlerts({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const sandbox = useSandboxAlert(projectId, close);
  // One filled button in the card: the sandbox's, while it has a fix to offer.
  const manifest = useManifestIssuesAlert(projectId, close, !sandbox || sandbox.tone === 'neutral');
  const alerts = [sandbox, manifest.alert].filter((alert): alert is FooterAlert => alert !== null);
  return (
    <>
      <FooterAlertsButton alerts={alerts} open={open} onOpenChange={setOpen} />
      {manifest.composer}
    </>
  );
}
