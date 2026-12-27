'use client';

import { CopyButton } from './copy-button';
import { cn } from '../../lib/utils';

/**
 * A shell command, shown as the thing you would actually type.
 *
 * Radius is concentric: `rounded-lg` (6px) outer, `py-1` (4px) padding, so the
 * copy button inside takes `rounded-md` (2px) — which is what `CopyButton`'s
 * `size="sm"` already carries.
 */
export function DeployCommand({ code, className }: { code: string; className?: string }) {
  return (
    <span
      className={cn(
        'bg-popover inline-flex max-w-full items-center gap-2 rounded-lg border py-1 pr-1 pl-2.5',
        className,
      )}
    >
      <span aria-hidden className="text-muted-foreground shrink-0 font-mono text-xs select-none">
        $
      </span>
      <code className="text-foreground truncate font-mono text-xs">{code}</code>
      <CopyButton code={code} size="sm" className="shrink-0" />
    </span>
  );
}
