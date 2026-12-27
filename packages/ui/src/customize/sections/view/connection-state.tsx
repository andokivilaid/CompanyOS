'use client';

import { WarningIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

import { SolidCheckIcon } from '../../../internal/icons/solid-check-icon';
import type { ConnectionTone } from './git-view-helpers';

/** A connection's state in words: a green check when it works, orange when it needs a person, quiet otherwise. */
export function ConnectionState({ tone, children }: { tone: ConnectionTone; children: ReactNode }) {
  return (
    <span className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs">
      {tone === 'connected' ? <SolidCheckIcon className="text-kortix-green size-4" /> : null}
      {tone === 'attention' ? <WarningIcon weight="fill" className="text-kortix-orange size-4 shrink-0" /> : null}
      {children}
    </span>
  );
}
