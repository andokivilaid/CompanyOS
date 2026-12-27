'use client';

import { useParams } from 'next/navigation';

import { BotsPage } from '@kortix/ui/workspace/bots/bots-page';

/**
 * /workspaces/[id]/agent — Kortix Agent (flag `kortix_v2_ux`): the workspace's Bots.
 * The page renders the feature gate while the flag is off. One Bot is
 * /workspaces/[id]/agent/[botId].
 */
export default function BotPage() {
  const { id } = useParams<{ id: string }>();
  return <BotsPage projectId={id} />;
}
