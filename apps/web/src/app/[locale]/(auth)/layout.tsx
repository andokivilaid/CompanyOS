import { InteractionProvider } from '@kortix/ui/interaction-provider';
import type { ReactNode } from 'react';

export default function AuthGroupLayout({ children }: { children: ReactNode }) {
  return <InteractionProvider>{children}</InteractionProvider>;
}
