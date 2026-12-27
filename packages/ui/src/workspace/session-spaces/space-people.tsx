'use client';

import type { ProjectSessionGroup } from '@kortix/sdk';

import { useTranslations } from '../../i18n';

/** Who sees a space: everyone in the workspace, its creator alone, or its creator and the people it is shared with. */
export type SpaceAudience = { kind: 'everyone' } | { kind: 'private' } | { kind: 'people'; ids: string[] };

export function spaceAudience(space: ProjectSessionGroup): SpaceAudience {
  if (space.visibility === 'project') return { kind: 'everyone' };
  const members = space.member_ids ?? [];
  if (members.length === 0) return { kind: 'private' };
  return { kind: 'people', ids: [space.created_by, ...members].filter((id): id is string => !!id) };
}

/** The audience in words: "Everyone in this workspace", "Only you", "Shared with 3 people". */
export function useSpaceAudienceLabel(space: ProjectSessionGroup): string {
  const t = useTranslations('sessionSpaces');
  const audience = spaceAudience(space);
  if (audience.kind === 'everyone') return t('visibility');
  if (audience.kind === 'private') return space.can_manage === true ? t('onlyYou') : t('private');
  return t('sharedWith', { count: audience.ids.length - 1 });
}

/** One person of the workspace as the avatars draw them. */
export interface WorkspacePerson {
  email: string;
  /** Their profile's display name; null when they set none. */
  name: string | null;
  avatarUrl: string | null;
}

/**
 * The space's own people (creator, then members) with their profiles, as the
 * API returns them on the space: every viewer of the space can read these,
 * unlike the workspace access list, which only managers can.
 */
export function spacePeople(space: ProjectSessionGroup): Map<string, WorkspacePerson> {
  const out = new Map<string, WorkspacePerson>();
  for (const person of space.people ?? []) {
    out.set(person.user_id, { email: person.email ?? '', name: person.name?.trim() || null, avatarUrl: person.avatar_url });
  }
  return out;
}

/** A space's people in the shape of the session header's avatar stack (`SessionParticipantStack`), creator first. */
export function spaceParticipants(space: ProjectSessionGroup) {
  const people = space.people ?? [];
  return {
    participants: people.map((person) => ({
      user_id: person.user_id,
      name: person.name,
      email: person.email,
      avatar_url: person.avatar_url,
      is_viewer: false,
    })),
    total: people.length,
    multi_user: people.length > 1,
  };
}
