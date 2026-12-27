'use client';

import { getChannelDeliveryHealth, type ChannelDeliveryHealth, type ChannelDeliveryOutcome } from '@kortix/sdk';
import { useQuery } from '@tanstack/react-query';

export type { ChannelDeliveryHealth, ChannelDeliveryOutcome };

/**
 * The delivery health of the project's channels: one entry per channel install
 * that has received a message (`GET /workspaces/{id}/channels/health`). A
 * failing install's messages start no session until someone fixes the cause.
 */
export function useChannelDeliveryHealth(projectId: string | null) {
  return useQuery({
    queryKey: ['channels', 'delivery-health', projectId ?? 'none'] as const,
    enabled: !!projectId,
    staleTime: 30_000,
    queryFn: async (): Promise<ChannelDeliveryHealth[]> => (projectId ? getChannelDeliveryHealth(projectId) : []),
  });
}

/** The outcome when its failure streak is open, else null: a closed streak is not news. */
export function openFailure<T extends ChannelDeliveryOutcome>(outcome: T | null | undefined): T | null {
  return outcome?.failing_since ? outcome : null;
}

/**
 * The open failure streak of one platform's install, or null. A project has
 * one install per chat platform; should it hold more, the latest failure wins.
 */
export function platformFailure(
  channels: readonly ChannelDeliveryHealth[] | undefined,
  platform: string,
): ChannelDeliveryHealth | null {
  let latest: ChannelDeliveryHealth | null = null;
  for (const entry of channels ?? []) {
    if (entry.platform !== platform || !openFailure(entry)) continue;
    if (!latest || (entry.last_failure_at ?? '') > (latest.last_failure_at ?? '')) latest = entry;
  }
  return latest;
}

/** The open failure streak of `platform` in the project, or null (also while loading). */
export function useChannelFailure(projectId: string, platform: string): ChannelDeliveryHealth | null {
  return platformFailure(useChannelDeliveryHealth(projectId).data, platform);
}
