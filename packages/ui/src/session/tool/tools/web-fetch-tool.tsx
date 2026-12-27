'use client';

import {
  BasicTool,
  looksLikeError,
  partInput,
  partOutput,
  partStatus,
  ToolOutputFallback,
} from '../shared/infrastructure';
import { ToolRegistry } from '../shared/registry';
import type { ToolProps } from '../shared/types';
import { WebSourceRow, WebTriggerLabel } from '../shared/web-source-row';
import { extractReadableHtml, safeHttpUrl } from '@kortix/shared';
import { openSafeExternalUrl } from '../../../internal/lib/safe-url';
import { cn } from '../../../lib/utils';
import { CaretRightIcon as ChevronRight } from '@phosphor-icons/react';
import { useTranslations } from '../../../i18n';
import { useCallback, useMemo, useState } from 'react';

import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../../primitives/disclosure';
import { FaviconAvatar } from '../../../primitives/favicon-avatar';
import { looksLikeHtml, wsDomain } from '@kortix/sdk';

export function WebFetchTool({ call, defaultOpen, forceOpen, locked }: ToolProps) {
  const tI18nHardcoded = useTranslations('hardcodedUi');
  const tWeb = useTranslations('tools.web');
  const input = partInput(call);
  const output = partOutput(call);
  const status = partStatus(call);
  const url = (input.url as string) || '';
  const format = (input.format as string) || '';
  // Both of these parse the URL. `new URL()` twice per render, per fetched page
  // on screen, for a string that only changes when the part does.
  const domain = useMemo(() => (url ? wsDomain(url) : ''), [url]);
  const safeUrl = useMemo(() => safeHttpUrl(url), [url]);
  const [rawOpen, setRawOpen] = useState(false);
  const openUrl = useCallback(() => openSafeExternalUrl(url), [url]);

  // `looksLikeHtml` lowercases the first 600 chars then runs a regex over the
  // first 3000; `looksLikeError` copies the ENTIRE body via `trim()` before it
  // can bail on length. A fetched page is routinely tens of kilobytes, and none
  // of this was memoised — it ran on every render, open or collapsed.
  const isHtml = useMemo(
    () => format === 'html' || (!format && looksLikeHtml(output)),
    [format, output],
  );
  const readable = useMemo(
    () => (isHtml && output ? extractReadableHtml(output) : null),
    [isHtml, output],
  );
  const isError = useMemo(() => status !== 'running' && looksLikeError(output), [status, output]);
  const errorSummary = useMemo(
    () => (isError ? output.replace(/^Error:\s*/i, '').trim() : ''),
    [isError, output],
  );

  // Both previews were sliced inline in JSX, so a 4 KB and an 8 KB string were
  // copied per render — the raw one even while its disclosure stayed closed,
  // because the children of `DisclosureContent` are built either way.
  const readableText = useMemo(() => readable?.text.slice(0, 4000) ?? '', [readable]);
  const rawHtmlPreview = useMemo(() => output.slice(0, 8000), [output]);

  // Muted verb, then the page's own title in foreground ink — a reader
  // recognizes a fetched page by its title, the way a browser tab does, and
  // the favicon says "this is a website" without a word having to. The title
  // carries a quiet persistent underline: it opens the page.
  const pageTitle = readable?.title?.trim();
  const verb = status === 'running' ? tWeb('reading') : tWeb('read');

  return (
    <BasicTool
      icon={<FaviconAvatar value={safeUrl ?? url} size="xs" className="shrink-0" />}
      trigger={
        <WebTriggerLabel
          verb={verb}
          subject={pageTitle || domain || url}
          onOpen={safeUrl ? openUrl : undefined}
        />
      }
      defaultOpen={defaultOpen}
      forceOpen={forceOpen}
      locked={locked}
    >
      {!output ? null : isError && safeUrl ? (
        <div data-scrollable className="max-h-[28rem] overflow-auto">
          <div className="border-border border-b p-1">
            <WebSourceRow url={url} title={domain} />
          </div>
          <p className="text-muted-foreground px-3 py-2 font-mono text-xs leading-relaxed wrap-break-word whitespace-pre-wrap">
            {errorSummary}
          </p>
        </div>
      ) : readable ? (
        <div data-scrollable className="max-h-[28rem] overflow-auto">
          <div className="border-border border-b p-1">
            <WebSourceRow url={url} title={readable.title || domain} />
          </div>

          <p className="text-foreground/80 px-3 py-2 text-xs leading-relaxed wrap-break-word whitespace-pre-wrap">
            {readableText || tI18nHardcoded.raw('i18nComplete.texta94794d69ea1')}
          </p>

          <Disclosure open={rawOpen} onOpenChange={setRawOpen}>
            <DisclosureTrigger>
              <button
                type="button"
                className="border-border text-muted-foreground hover:text-foreground flex w-full items-center gap-1.5 border-t px-3 py-2 text-xs transition-colors"
              >
                <ChevronRight
                  className={cn('size-3 transition-transform', rawOpen && 'rotate-90')}
                />
                {tI18nHardcoded.raw('autoFeaturesSessionToolRenderersJsxTextViewRawHTMLa2f4484f')}
              </button>
            </DisclosureTrigger>
            <DisclosureContent>
              {/* No `data-scrollable` here, deliberately. That attribute is
                  the panel's opt-in to un-cap a height (`detail-view.tsx`),
                  and this is 8000 characters of raw markup behind an explicit
                  "View raw HTML" fold — the one thing on this card that should
                  stay boxed on every surface. Un-capping it would flood the
                  pane with the source of a page whose readable text is already
                  rendered above. It is the exception the un-cap is for:
                  everything the reader came for uncaps; the dump does not. */}
              <pre className="text-muted-foreground max-h-96 overflow-auto px-3 pb-2 font-mono text-[11px] leading-relaxed wrap-break-word whitespace-pre-wrap">
                {rawHtmlPreview}
              </pre>
            </DisclosureContent>
          </Disclosure>
        </div>
      ) : (
        <ToolOutputFallback
          output={output}
          isStreaming={status === 'running'}
          toolName="web_fetch"
        />
      )}
    </BasicTool>
  );
}
ToolRegistry.register('webfetch', WebFetchTool);
ToolRegistry.register('web_fetch', WebFetchTool);
