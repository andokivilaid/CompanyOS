'use client';

import { UnifiedMarkdown } from '../../../markdown/unified-markdown';
import {
  Disclosure,
  DisclosureBody,
  DisclosureContent,
  DisclosureTrigger,
} from '../../../primitives/disclosure';
import { FaviconAvatar } from '../../../primitives/favicon-avatar';
import { STATUS_TEXT } from '../../../primitives/status';
import {
  BasicTool,
  MD_FLUSH_CLASSES,
  partInput,
  partOutput,
  partStatus,
  partRawOutput,
} from '../shared/infrastructure';
import { ToolRegistry } from '../shared/registry';
import type { ToolProps } from '../shared/types';
import { WebResultsCard, WebTriggerLabel } from '../shared/web-source-row';
import {
  resolveScrapeResults,
  wsDomain,
  type ScrapeResult,
} from '@kortix/sdk';
import { openSafeExternalUrl } from '../../../internal/lib/safe-url';
import { safeHttpUrl } from '@kortix/shared';
import { cn } from '../../../lib/utils';
import {
  CaretRightIcon,
  WarningIcon as DangerTriangleSolid,
  GlobeIcon,
} from '@phosphor-icons/react';
import { useMemo } from 'react';
import { useTranslations } from '../../../i18n';

const MAX_CONTENT_CHARS = 8000;

function capContent(content: string): string {
  return content.length > MAX_CONTENT_CHARS
    ? content.slice(0, MAX_CONTENT_CHARS).trimEnd() + '…'
    : content;
}

function getScrapeContent(result: ScrapeResult): string {
  if (!result.success && result.error) return result.error;
  const content = result.content?.trim();
  if (!content) return 'No content extracted.';
  return capContent(content);
}

/**
 * One scraped page: the same flat row a search source gets, expandable into the
 * page's own content.
 *
 * The row deliberately carries NO border of its own. It used to be a
 * `Disclosure variant="outline"` — its own `rounded-lg border` per result — so
 * putting the list in the shared result card would have nested a rounded border
 * directly inside a rounded border, the one thing the radius rules forbid. The
 * border moved up to the card instead, which is also how `web-search-tool`
 * renders the same shape: one card, flat rows, so a web source looks identical
 * whether it was searched or scraped.
 */
function ScrapeResultItem({ result }: { result: ScrapeResult }) {
  // `getScrapeContent` trims and slices up to 8000 characters of page text.
  // That ran in this body on every render of the row — for every scraped page
  // in the list — even though only the expanded disclosure reads it. `results`
  // is memoised upstream, so each `result` identity is stable and these memos
  // actually hold.
  const url = useMemo(() => safeHttpUrl(result.url), [result.url]);
  const hostname = useMemo(() => (url ? wsDomain(url) : ''), [url]);
  const content = useMemo(() => getScrapeContent(result), [result]);

  if (!url) return null;

  return (
    <Disclosure className="group">
      <DisclosureTrigger>
        {/* Row grammar copied from `WebSourceRow`: favicon → title → domain,
				    `rounded-md` because the row sits inside the card's `p-1.5` and
				    concentric radius wants inner = outer − padding.
				    The caret is the one deliberate addition. A source row that looks
				    exactly like a search result reads as a link to somewhere else, but
				    this one opens the scraped page IN PLACE — same glyph `InlineFileList`
				    uses to say "this expands rather than navigates". */}
        <div className="hover:bg-muted/60 flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-md px-2 transition-colors duration-150">
          <CaretRightIcon className="text-muted-foreground size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-90" />
          <FaviconAvatar value={url} size="2xs" className="shrink-0" />
          <span className="text-foreground min-w-0 flex-1 truncate text-sm">
            {result.title || hostname}
          </span>
          {!result.success && (
            <DangerTriangleSolid
              weight="fill"
              className={cn('size-3 shrink-0', STATUS_TEXT.destructive)}
            />
          )}
          <span className="text-muted-foreground max-w-[40%] shrink-0 truncate text-sm">
            {hostname}
          </span>
        </div>
      </DisclosureTrigger>
      <DisclosureContent className="p-0">
        <DisclosureBody className="px-2 pb-2">
          <div className={cn('text-foreground/80 text-xs', MD_FLUSH_CLASSES)}>
            <UnifiedMarkdown content={content} trust="untrusted" isStreaming={false} />
          </div>
        </DisclosureBody>
      </DisclosureContent>
    </Disclosure>
  );
}

export function ScrapeWebpageTool({ call, defaultOpen, forceOpen, locked }: ToolProps) {
  const tWeb = useTranslations('tools.web');
  const input = partInput(call);
  const output = partOutput(call);
  const status = partStatus(call);

  const rawOutput = call.status === 'complete' ? partRawOutput(call) : undefined;
  const results = useMemo(
    () => resolveScrapeResults(rawOutput ?? output, input),
    [rawOutput, output, input],
  );
  // A URL appears once: the first result that names it wins.
  const uniqueResults = useMemo(() => {
    const seen = new Set<string>();
    return results.filter((result) => {
      if (seen.has(result.url)) return false;
      seen.add(result.url);
      return true;
    });
  }, [results]);

  // Muted verb, then the page in foreground ink: its title when there is one
  // page, the count when there are several.
  const first = uniqueResults[0];
  const subject =
    uniqueResults.length > 1
      ? tWeb('pages', { count: uniqueResults.length })
      : first
        ? first.title || (safeHttpUrl(first.url) ? wsDomain(first.url) : first.url)
        : '';
  const firstUrl = uniqueResults.length === 1 && first ? safeHttpUrl(first.url) : null;
  const verb = status === 'running' ? tWeb('fetching') : tWeb('fetched');

  return (
    <BasicTool
      icon={<GlobeIcon className="size-3.5 shrink-0" />}
      trigger={
        <WebTriggerLabel
          verb={verb}
          subject={subject}
          onOpen={firstUrl ? () => openSafeExternalUrl(firstUrl) : undefined}
        />
      }
      defaultOpen={defaultOpen}
      forceOpen={forceOpen}
      locked={locked}
    >
      {uniqueResults.length > 0 ? (
        <WebResultsCard>
          {uniqueResults.map((result) => (
            <ScrapeResultItem key={result.url} result={result} />
          ))}
        </WebResultsCard>
      ) : null}
    </BasicTool>
  );
}
ToolRegistry.register('scrape-webpage', ScrapeWebpageTool);
ToolRegistry.register('scrapewebpage', ScrapeWebpageTool);
