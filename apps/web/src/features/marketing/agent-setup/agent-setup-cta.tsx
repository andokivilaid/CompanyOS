'use client';

import {
  AGENT_SETUP_EVENTS,
  agentSetupEventProperties,
  type AgentSetupSource,
} from '@kortix/shared/setup-guide';
import { ArrowRightIcon } from '@phosphor-icons/react';
import dynamic from 'next/dynamic';
import { useState } from 'react';

import { track } from '@/lib/track';

const AgentSetupDialog = dynamic(
  () => import('./agent-setup-dialog').then((mod) => mod.AgentSetupDialog),
  { ssr: false },
);

/**
 * The second way in on the homepage (KRTX-5433), beside the sign-up button:
 * "Set up with your coding agent" opens the general-purpose setup prompt, a
 * button that copies it, and where to paste it. The prompt is
 * `setupPromptFor` for the deployment that serves the page, the same text the
 * docs quickstart renders (`blume-components/SetupPrompt.astro`).
 *
 * Analytics (`AGENT_SETUP_EVENTS`): one `agent_setup_cta_clicked` per click
 * that opens the dialog, and one `agent_setup_prompt_copied` per clipboard
 * write that succeeded. Neither carries the prompt or anything the visitor
 * typed.
 */
export function AgentSetupCta({ source }: { source: AgentSetupSource }) {
  // Undefined until the first open, so nothing loads before it.
  const [open, setOpen] = useState<boolean>();

  const openDialog = () => {
    track(AGENT_SETUP_EVENTS.ctaClicked, agentSetupEventProperties(source, window.location.pathname));
    setOpen(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={openDialog}
        className="text-muted-foreground hover:text-foreground hit-area-y-4 inline-flex items-center gap-1.5 text-sm font-medium transition-colors"
      >
        Set up with your coding agent
        <ArrowRightIcon aria-hidden className="size-3.5" />
      </button>
      {open === undefined ? null : (
        <AgentSetupDialog source={source} open={open} onOpenChange={setOpen} />
      )}
    </>
  );
}
