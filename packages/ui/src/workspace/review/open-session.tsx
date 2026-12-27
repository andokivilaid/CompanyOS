'use client';

import { ChatTeardropTextIcon } from '@phosphor-icons/react';
import { Hint } from '../../primitives/hint';

/** The way from a review to the session it came from. The words say what it does; the session's name is in the tooltip. */
export function OpenSession({ label, name, onClick }: { label: string; name?: string | null; onClick: () => void }) {
  const button = (
    <button
      type="button"
      data-testid="review-session"
      onClick={onClick}
      className="hover:text-foreground focus-visible:ring-ring duration-fast inline-flex cursor-pointer items-center gap-1 rounded-sm whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:outline-none"
    >
      <ChatTeardropTextIcon aria-hidden className="size-4 shrink-0" />
      {label}
    </button>
  );
  return name ? <Hint label={name} side="bottom">{button}</Hint> : button;
}
