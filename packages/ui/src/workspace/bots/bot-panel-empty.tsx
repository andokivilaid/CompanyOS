import type { ReactNode } from 'react';

/** A tab of the Agent's panel with nothing in it: one line. */
export function PanelEmpty({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground px-6 py-10 text-center text-sm text-pretty">{children}</p>;
}
