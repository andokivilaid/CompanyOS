import { InteractionProvider } from '@kortix/ui/interaction-provider';
import type { ReactNode } from 'react';

export default function BlogPostLayout({ children }: { children: ReactNode }) {
  return <InteractionProvider>{children}</InteractionProvider>;
}
