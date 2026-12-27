'use client';

import type { ReactNode } from 'react';

import { useLocale } from '../i18n';
import { cn } from '../lib/utils';
import { AvatarGroup, AvatarGroupCount } from './avatar';
import { UserAvatar } from './user-avatar';

export interface MemberFace {
  id: string;
  name: string | null;
  email: string | null;
  avatarUrl: string | null;
}

/** "+8", "+97", "+1.2K": short at any size, so the stack never outgrows its slot. */
export function moreFaces(count: number, locale: string): string {
  return `+${new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(count)}`;
}

/**
 * Overlapping faces with a limit, then a count for the rest: `phoneMax` faces
 * below `sm`, `max` from there up. A workspace holds thousands of members and
 * only the faces on screen are drawn. `total` counts everyone, also people the
 * list does not carry.
 */
export function MemberFaces({
  people,
  total = people.length,
  max = 5,
  phoneMax = 3,
  wrap,
}: {
  people: readonly MemberFace[];
  total?: number;
  max?: number;
  phoneMax?: number;
  /** Wraps one face, for a hover hint. */
  wrap?: (person: MemberFace, face: ReactNode) => ReactNode;
}) {
  const locale = useLocale();
  const shown = people.slice(0, max);
  const count = (limit: number) => total - Math.min(limit, shown.length);
  const chip = (limit: number, className: string) =>
    count(limit) > 0 ? (
      // `min-w-6 w-auto`: the tile grows with the count, never under 24px.
      <AvatarGroupCount className={cn('h-6 w-auto min-w-6 px-1.5 text-xs tabular-nums', className)}>
        {moreFaces(count(limit), locale)}
      </AvatarGroupCount>
    ) : null;
  return (
    <AvatarGroup className="-space-x-1.5">
      {shown.map((person, index) => {
        const face = (
          <span className="ring-background relative inline-flex rounded-md ring-2">
            <UserAvatar size="sm" name={person.name} email={person.email ?? ''} avatarUrl={person.avatarUrl} />
          </span>
        );
        return (
          <span key={person.id} className={cn('inline-flex', index >= phoneMax && 'max-sm:hidden')}>
            {wrap ? wrap(person, face) : face}
          </span>
        );
      })}
      {/* One child for both chips: a hidden one after the shown one would pull it past the stack's end. */}
      {count(phoneMax) > 0 ? (
        <span className="inline-flex">
          {chip(phoneMax, 'sm:hidden')}
          {chip(max, 'max-sm:hidden')}
        </span>
      ) : null}
    </AvatarGroup>
  );
}
