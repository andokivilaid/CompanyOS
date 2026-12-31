'use client';

import { createContext, type ReactNode } from 'react';

/** What a host floats over the end of a session's transcript, right above its message box. Null: nothing, and no room for it. */
export const TranscriptFloatContext = createContext<ReactNode>(null);

/** The host's float in the middle, the scroll button right beside it: the button comes and goes, and the float never moves. */
export function TranscriptFloatRow({ float, button }: { float: ReactNode; button: ReactNode }) {
  if (!float) return button;
  return (
    <div className="grid w-full grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)] items-center gap-1.5 px-3">
      <span />
      {float}
      <div className="flex min-w-0">{button}</div>
    </div>
  );
}
