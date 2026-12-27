'use client';

import {
  BasicTool,
  isErrorOutput,
  partInput,
  partOutput,
  partStatus,
  ToolOutputFallback,
  partRawOutput,
} from '../shared/infrastructure';
import { JsonFailureOutputCard } from '../shared/infrastructure-output';
import { ToolRegistry } from '../shared/registry';
import { ToolResultCard } from '../shared/result-card';
import type { ToolProps } from '../shared/types';
import { WebResultsCard, WebSourceRow, WebTriggerLabel } from '../shared/web-source-row';
import { MagnifyingGlassIcon as Search } from '@phosphor-icons/react';
import { useMemo } from 'react';
import { useTranslations } from '../../../i18n';

import { humanizeSearchQuery } from '@kortix/sdk';
import {
  parseJsonFailure,
  parseWebSearchOutput,
  type WebSearchQueryResult,
} from '@kortix/sdk';

/** A failed query's error as the shared failure card reads it: a nested JSON
 *  message (a provider's "over plan quota") becomes its own line. */
function queryFailure(error: string) {
  return parseJsonFailure(JSON.stringify({ success: false, error })) ?? { errorSummary: error };
}

/**
 * Every source, flat, inside one tinted card under a muted "Results" caption.
 *
 * The card is the point: a run of sources reads as a single object the search
 * returned, not as loose rows leaking into the step list around it. See
 * `WebResultsCard` for the surface.
 *
 * A URL appears once: the first row that names it wins, across every query of
 * a batch. Long lists scroll inside the card (`max-h` + overflow).
 * Multi-query searches get a muted one-line query caption between segments —
 * a caption, not a control. No accordions, no "show more" button.
 */
/** The one error every query of a batch failed with, or null. A provider
 *  limit fails them all alike, and five copies of it read as five problems. */
function sharedFailure(queryResults: WebSearchQueryResult[]): string | null {
  const first = queryResults[0]?.error;
  if (queryResults.length < 2 || !first) return null;
  return queryResults.every((qr) => qr.error === first && qr.sources.length === 0) ? first : null;
}

function QueryCaption({ query }: { query: string }) {
  return (
    <div className="text-muted-foreground flex items-center gap-2 px-2 pt-2 pb-1 text-xs">
      <Search className="size-3 shrink-0" />
      <span className="truncate">{humanizeSearchQuery(query)}</span>
    </div>
  );
}

function FlatSourceList({ queryResults }: { queryResults: WebSearchQueryResult[] }) {
  const shared = sharedFailure(queryResults);
  if (shared) {
    // The failure once, then the searches it stopped (KRTX-3022).
    return (
      <ToolResultCard>
        <JsonFailureOutputCard failure={queryFailure(shared)} />
        {queryResults.map((qr, qi) => (
          <QueryCaption key={qi} query={qr.query} />
        ))}
      </ToolResultCard>
    );
  }
  // Repeats drop within a query; a result two queries share stays under both, so no query of a
  // batch ends up with an empty list.
  const segments = queryResults.map((qr) => {
    const seen = new Set<string>();
    return {
      ...qr,
      sources: qr.sources.filter((src) => {
        if (seen.has(src.url)) return false;
        seen.add(src.url);
        return true;
      }),
    };
  });
  return (
    <WebResultsCard>
      {segments.map((qr, qi) => (
        <div key={qi}>
          {segments.length > 1 && (qr.sources.length > 0 || qr.error) && <QueryCaption query={qr.query} />}
          {/* A failed query of a batch says why: without it a quota-limited
              batch rendered an empty card (KRTX-3016). */}
          {qr.error && <JsonFailureOutputCard failure={queryFailure(qr.error)} />}
          {qr.sources.map((src) => (
            <WebSourceRow key={src.url} url={src.url} title={src.title || src.url} />
          ))}
        </div>
      ))}
    </WebResultsCard>
  );
}

export function WebSearchTool({ call, defaultOpen, forceOpen, locked }: ToolProps) {
  const tWeb = useTranslations('tools.web');
  const input = partInput(call);
  const output = partOutput(call);
  const status = partStatus(call);
  const query = (input.query as string) || '';

  const rawOutput = call.status === 'complete' ? partRawOutput(call) : undefined;
  const queryResults = useMemo(
    () => parseWebSearchOutput(rawOutput ?? output),
    [rawOutput, output],
  );
  // `isErrorOutput` runs a second full `trim()` + `JSON.parse` over the same
  // payload `parseWebSearchOutput` already parsed above — unmemoised, that was a
  // whole extra parse of the search result set on every render.
  const isError = useMemo(() => status === 'completed' && isErrorOutput(output), [status, output]);

  // Muted verb, then what was searched for in foreground ink — the same
  // "verb muted, subject foreground" rule every inline row follows.
  //
  // The query cannot go through raw: models write engine syntax
  // (`site:daytona.io Daytona sandboxes`), and a search-results page never
  // shows you your own operators back. See `humanizeSearchQuery`.
  const subject =
    queryResults.length === 1
      ? humanizeSearchQuery(queryResults[0].query) || humanizeSearchQuery(query)
      : queryResults.length > 1
        ? tWeb('searches', { count: queryResults.length })
        : humanizeSearchQuery(query);
  const verb = status === 'running' ? tWeb('searching') : tWeb('searched');

  return (
    <BasicTool
      icon={<Search className="size-3.5 shrink-0" />}
      trigger={<WebTriggerLabel verb={verb} subject={subject} />}
      defaultOpen={defaultOpen}
      forceOpen={forceOpen}
      locked={locked}
    >
      <>
        {isError ? (
          <ToolOutputFallback output={output} toolName="web_search" />
        ) : queryResults.length > 0 ? (
          <FlatSourceList queryResults={queryResults} />
        ) : output ? (
          <ToolOutputFallback
            output={output}
            isStreaming={status === 'running'}
            toolName="web_search"
          />
        ) : null}
      </>
    </BasicTool>
  );
}
ToolRegistry.register('websearch', WebSearchTool);
ToolRegistry.register('web-search', WebSearchTool);
