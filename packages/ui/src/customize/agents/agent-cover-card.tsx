'use client';

import { useId, type ReactNode } from 'react';

import { UiLink as Link } from '../../providers/ui-provider';
import { AgentMark, useAgentMarkVars } from '../../internal/components/agent-mark';
import { plainTextFromMarkdown, shortSummary } from '../../markdown/inline-code-text';
import { cn } from '../../internal/lib/utils';

/**
 * An Agents-page card led by the agent's pixel-mark cover. The cover gives
 * every agent a face that is the same wherever the agent appears, so a long
 * list is scanned by shape and tone before names are read.
 */
export function AgentCoverCard({
  slug,
  href,
  onIntent,
  title,
  description,
  badges,
  meta,
  coverLabel,
  action,
}: {
  slug: string;
  href: string;
  onIntent?: () => void;
  title: ReactNode;
  description?: string | null;
  badges?: ReactNode;
  meta?: ReactNode;
  /** A short pill on the cover's top-left corner — "Default". */
  coverLabel?: string;
  /** A control on the cover's top-right corner (the pin). A sibling of the
   *  card's link, never inside it: a button may not sit in a link. */
  action?: ReactNode;
}) {
  // The link's name is the title alone; the summary is its description, not
  // part of the name (same rule as `CatalogCard`).
  const id = useId();
  const markVars = useAgentMarkVars(slug, true);
  const titleId = `${id}-title`;
  const descriptionId = `${id}-description`;
  const summary = description ? plainTextFromMarkdown(description) : '';
  return (
    <div className="group/card relative flex">
      <Link
        href={href}
        prefetch
        onPointerEnter={onIntent}
        onFocus={onIntent}
        aria-labelledby={titleId}
        aria-describedby={summary ? descriptionId : undefined}
        style={markVars}
        className={cn(
          'group bg-card flex-1 border-border flex flex-col overflow-hidden rounded-lg border text-left',
          'hover:border-border transition-[border-color] duration-(--duration-normal) ease-out',
          'focus-visible:ring-ring/50 focus-visible:ring-2 focus-visible:outline-none',
        )}
      >
        <span className="relative flex h-31 items-center justify-center bg-(--mark-tile)">
          <AgentMark slug={slug} size={42} tile={56} hint={false} />
          {coverLabel ? (
            <span className="bg-background/25 absolute top-2.5 left-2.5 rounded-md px-2 py-0.5 text-foreground text-xs font-medium">
              {coverLabel}
            </span>
          ) : null}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1 px-3.5 pt-3 pb-3.5">
          <span className="flex items-center gap-1.5">
            <span id={titleId} className="text-foreground truncate text-sm font-medium">
              {title}
            </span>
            {badges}
          </span>
          {summary ? (
            <>
              <span className="text-muted-foreground line-clamp-2 text-xs text-pretty">{summary}</span>
              {/* The description a Tab stop reads: one sentence, not the whole text the clamp hides.
                 Hidden from browse mode, which already reads the visible summary. */}
              <span id={descriptionId} className="sr-only" aria-hidden>
                {shortSummary(description ?? '')}
              </span>
            </>
          ) : null}
          {meta ? (
            <span className="text-muted-foreground mt-auto flex flex-wrap items-center gap-x-2 gap-y-0.5 pt-1.5 text-xs">
              {meta}
            </span>
          ) : null}
        </span>
      </Link>
      {action ? <span className="absolute top-2 right-2">{action}</span> : null}
    </div>
  );
}
