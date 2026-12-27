'use client';

import { useMemo, useState } from 'react';

import { useTranslations } from '../../../i18n';
/**
 * `ContextCard` — "what the agent LOOKED AT," as up to three calm rows:
 * Web sources, Files read, and one aggregated Tools row.
 *
 * Listing every individual tool name directly in the docked rail turned long
 * multi-tool runs into a 60+ row wall of internal RPC names (`Glob`, `Grep`,
 * `Todowrite`, `Agent Spawn`, `Session List Background`, …) that pushed
 * Preview and Plan off screen. Collapsing all tool invocations into a single
 * `Tools` row keeps the Context card scannable (max 3 rows) while preserving
 * full inspectability on demand in the `DetailLayer`, where tools sort by
 * failure then frequency and mount `<ToolParts>` lazily on expand.
 */

import { Button } from '../../../primitives/button';
import { FaviconAvatar } from '../../../primitives/favicon-avatar';
import { getFileIcon } from '../../../files/project/components/file-icon';
import {
  InputGroupSearch,
  InputGroupSearchClear,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from '../../../primitives/input-group';
import { ContextMeter, ContextMeterToggle } from './context-meter';
import type { ContextUsage } from '../../composer/context-usage';
import { cn } from '../../../lib/utils';
import {
  CaretRightIcon,
  ChatsTeardropIcon,
  FileTextIcon as FileText,
  GlobeIcon as Globe,
  MagnifyingGlassIcon,
  PlusIcon as Plus,
  WrenchIcon,
} from '@phosphor-icons/react';
import type { ContextItem } from '../shared/derive-panels';
import type { StepFamily } from '@kortix/sdk';
import { familyForTool, narrateFailedStep, narrateStep } from '@kortix/sdk';
import type { Detail } from './detail-view';
import { safeHttpUrl } from '@kortix/shared';
import { lazyClient } from '../../../lib/lazy-client';
import { multiAgentTool } from '../../tool/tools/kortix-tool-card';
import { PANEL_ROW, PANEL_ROW_ICON, PanelCard } from './panel-card';
import { STATUS_DOT } from '../../../primitives/status';
import { StepIcon } from './step-icon';

// Opening a Tools row is the only way this panel ever shows a tool body; keep
// the tool renderers and their markdown stack out of the session route entry.
const ToolParts = lazyClient(() => import('./detail-view').then((m) => m.ToolParts));

/** One row = one group of things the agent consulted. */
interface ContextGroup {
  id: string;
  label: string;
  count: number;
  icon: React.ReactNode;
  /** What the detail view shows when this row is opened. */
  body: React.ReactNode;
  /** One of its calls failed: the row carries a red dot. */
  failed?: boolean;
}

export function ContextCard({
  files,
  web,
  tools,
  sessionId,
  onOpenDetail,
  onOpenFile,
  onAddContext,
  usage,
}: {
  /** How full the model's context window is (`useSessionContextUsage`). Drawn
   *  as the meter on top; null before the first reply. */
  usage?: ContextUsage | null;
  files: ContextItem[];
  web: ContextItem[];
  tools: ContextItem[];
  sessionId: string;
  /** Detail replaces the whole panel — so the panel, not this card, owns it. */
  onOpenDetail: (detail: Detail) => void;
  /** Opens a "Files read" row in the file viewer, with the ordered path list
   *  of every OTHER openable row in the group so the viewer can wire prev/next
   *  nav across the read set — see `FileList`. */
  onOpenFile: (path: string, allPaths: string[]) => void;
  /** Empty-state "Add context" button. A plain callback, same pattern as
   *  `onOpenFile` — this card grows no store dependency of its own; see
   *  `easy-panel.tsx` for what it's wired to. */
  onAddContext: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  // Closed by default: the bar beside the label says enough at a glance.
  const [meterOpen, setMeterOpen] = useState(false);
  const groups: ContextGroup[] = [];

  if (web.length) {
    groups.push({
      id: 'web',
      label: tI18nComplete.raw('text033c214ae9a3'),
      count: web.length,
      icon: <Globe className="text-foreground size-4 shrink-0" />,
      body: <WebSourceList items={web} />,
    });
  }

  if (files.length) {
    groups.push({
      id: 'files',
      label: tI18nComplete.raw('text83480f565627'),
      count: files.length,
      icon: <FileText className="text-foreground size-4 shrink-0" />,
      body: <FileList items={files} onOpenFile={onOpenFile} />,
    });
  }

  if (tools.length) {
    let totalCalls = 0;
    let anyFailed = false;
    for (const tool of tools) {
      const calls = tool.calls ?? [];
      totalCalls += calls.length || 1;
      if (!anyFailed && calls.some((c) => c.status === 'error')) anyFailed = true;
    }
    groups.push({
      id: 'tools',
      label: tI18nComplete.raw('textea93d6a262ec'),
      count: totalCalls,
      failed: anyFailed,
      icon: (
        <WrenchIcon
          className={cn('size-4 shrink-0', anyFailed ? 'text-kortix-red' : 'text-foreground')}
        />
      ),
      body: <ToolsDetailList items={tools} sessionId={sessionId} />,
    });
  }

  return (
    <PanelCard
      title={tI18nComplete.raw('texta6e600a10fed')}
      // The label and the bar on one row: the bar opens the breakdown.
      headerAction={usage ? <ContextMeterToggle usage={usage} open={meterOpen} onOpenChange={setMeterOpen} /> : undefined}
      isEmpty={groups.length === 0 && !usage}
      emptyText={tI18nComplete.raw('textc63adab9bd56')}
      emptyActions={
        <Button variant="outline" className="gap-1.5" onClick={onAddContext}>
          <Plus className="size-3.5" />
          {tI18nComplete.raw('text0f01d14cacf0')}
        </Button>
      }
    >
      {usage && <ContextMeter usage={usage} open={meterOpen} />}
      {/* What the agent brought into the conversation, under the meter: one
          row per source, each opening what it did. The source's own glyph
          leads (a caret read as "expands here"; the row opens a detail), the
          count trails, on the same label edge as the meter's legend. */}
      <ul className={cn('flex flex-col', usage && meterOpen && groups.length > 0 && 'mt-2')}>
        {groups.map((g) => (
          <li key={g.id} className="flex">
            <button
              type="button"
              onClick={() => onOpenDetail({ key: g.id, title: g.label, icon: g.icon, body: g.body })}
              className={cn(PANEL_ROW, 'text-muted-foreground hover:text-foreground cursor-pointer')}
            >
              <span className={PANEL_ROW_ICON}>{g.icon}</span>
              <span className="min-w-0 flex-1 truncate">{g.label}</span>
              {g.failed && (
                <span className={cn('size-1.5 shrink-0 rounded-full', STATUS_DOT.destructive)} aria-hidden />
              )}
              <span className="tabular-nums">{g.count}</span>
            </button>
          </li>
        ))}
      </ul>
    </PanelCard>
  );
}

const ROW = cn(
  'flex min-h-12 w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left',
  'bg-muted/40 transition-colors',
);

/**
 * Favicon, then the page title, then its URL pushed to the far edge — the
 * title is what you're looking for and the URL is what confirms it, so they
 * sit at opposite ends of the row rather than stacked on top of each other.
 * The title takes the slack; the URL keeps its own width and never squeezes
 * the title out.
 */
function WebSourceList({ items }: { items: ContextItem[] }) {
  return (
    <ul className="flex min-w-0 flex-col gap-1.5">
      {items.map((it) => (
        <li key={`${it.callID}:${it.url ?? it.label}`}>
          <a
            href={safeHttpUrl(it.url) ?? undefined}
            target="_blank"
            rel="noreferrer noopener"
            className={cn(ROW, 'hover:bg-muted cursor-pointer justify-between gap-4')}
          >
            <span className="flex min-w-0 flex-1 items-center gap-3">
              <FaviconAvatar value={it.url ?? it.label} size="sm" alt="" className="shrink-0" />
              <span className="text-foreground truncate text-sm">{it.label}</span>
            </span>
            {it.url && (
              <span className="text-muted-foreground max-w-[45%] shrink-0 truncate text-xs">
                {prettyUrl(it.url)}
              </span>
            )}
          </a>
        </li>
      ))}
    </ul>
  );
}

/**
 * Every item carries its own per-extension glyph, the same tile the files
 * explorer and the Outputs card use — a `.md` reads as a `.md` here too, not
 * as an anonymous document. An item with a `path` opens in the file viewer:
 * clicking it calls `onOpenFile` with its own path plus the ordered path list
 * of every OTHER openable item in the group, so the viewer can wire prev/next
 * nav across the whole read set. An item without a `path` (`deriveContext`
 * only sets one when a `read` call actually resolved to a real file) stays a
 * plain row — nothing to open, so no button semantics to fake.
 */
function FileList({
  items,
  onOpenFile,
}: {
  items: ContextItem[];
  onOpenFile: (path: string, allPaths: string[]) => void;
}) {
  const allPaths = items.flatMap((it) => (it.path ? [it.path] : []));

  return (
    <ul className="flex min-w-0 flex-col gap-1.5">
      {items.map((it) =>
        it.path ? (
          <li key={it.callID}>
            <button
              type="button"
              onClick={() => onOpenFile(it.path as string, allPaths)}
              className={cn(
                ROW,
                'hover:bg-muted cursor-pointer transition-[background-color,transform] active:scale-[0.998]',
              )}
            >
              {/* `rounded-md` (6px) inside the row's `rounded-lg` (8px): a
                  tile is a status tile, and a tile that matched its own row's
                  radius read as a second card rather than a mark inside one.
                  Same tile the Outputs card's `OutputIcon` draws. */}
              <span className="bg-muted/70 flex size-7 shrink-0 items-center justify-center rounded-md">
                {getFileIcon(basename(it.label), { className: 'size-4', variant: 'monochrome' })}
              </span>
              <span className="text-foreground truncate text-sm">{it.label}</span>
            </button>
          </li>
        ) : (
          <li key={it.callID} className={ROW}>
            <span className="bg-muted/70 flex size-7 shrink-0 items-center justify-center rounded-md">
              <FileText className="text-muted-foreground size-3.5" />
            </span>
            <span className="text-foreground truncate text-sm">{it.label}</span>
          </li>
        ),
      )}
    </ul>
  );
}

const TOOL_SEARCH_THRESHOLD = 8;

function ToolsDetailList({
  items,
  sessionId,
}: {
  items: ContextItem[];
  sessionId: string;
}) {
  const tCommon = useTranslations('common');
  const [query, setQuery] = useState('');
  // Single tool group opens directly so inspecting it takes one click total.
  const [expandedId, setExpandedId] = useState<string | null>(() =>
    items.length === 1 ? items[0]!.callID : null,
  );

  const sorted = useMemo(() => {
    const entries = items.map((tool) => {
      const calls = tool.calls ?? [];
      const failed = calls.some((c) => c.status === 'error');
      const family: StepFamily = (familyForTool(calls[0]?.name ?? '') as StepFamily) ?? 'other';
      return {
        tool,
        calls,
        count: calls.length || 1,
        failed,
        family,
      };
    });
    // Failed groups surface first; otherwise highest call count first so
    // high-signal tools (Workflow, Memory, Terminal) lead over one-off calls.
    entries.sort((a, b) => Number(b.failed) - Number(a.failed) || b.count - a.count);
    return entries;
  }, [items]);

  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () => (needle ? sorted.filter((e) => e.tool.label.toLowerCase().includes(needle)) : sorted),
    [sorted, needle],
  );

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {items.length > TOOL_SEARCH_THRESHOLD ? (
        <InputGroupSearch>
          <InputGroupSearchIcon>
            <MagnifyingGlassIcon />
          </InputGroupSearchIcon>
          <InputGroupSearchInput
            size="sm"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tCommon('search')}
            aria-label={tCommon('search')}
          />
          {query ? <InputGroupSearchClear onClick={() => setQuery('')} /> : null}
        </InputGroupSearch>
      ) : null}
      <ul className="flex min-w-0 flex-col gap-1.5">
        {visible.map(({ tool, calls, count, failed, family }) => {
          const open = expandedId === tool.callID;
          const icon =
            multiAgentTool(calls[0]?.name ?? '') === 'send_message' ? (
              <ChatsTeardropIcon
                className={cn('size-4 shrink-0', failed ? 'text-kortix-red' : 'text-foreground')}
              />
            ) : (
              <StepIcon family={family} status={failed ? 'error' : 'done'} tone="foreground" />
            );
          return (
            <li key={tool.callID} className="flex min-w-0 flex-col">
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setExpandedId(open ? null : tool.callID)}
                className={cn(ROW, 'hover:bg-muted cursor-pointer justify-between gap-3')}
              >
                <span className="flex min-w-0 flex-1 items-center gap-2.5">
                  <CaretRightIcon
                    className={cn(
                      'text-muted-foreground size-3.5 shrink-0 transition-transform duration-fast ease-out motion-reduce:transition-none',
                      open && 'rotate-90',
                    )}
                    aria-hidden
                  />
                  {icon}
                  <span className="text-foreground truncate text-sm">{tool.label}</span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  {failed && (
                    <span className={cn('size-1.5 shrink-0 rounded-full', STATUS_DOT.destructive)} aria-hidden />
                  )}
                  <span className="text-muted-foreground text-xs tabular-nums">{count}</span>
                </span>
              </button>
              {open ? (
                <div className="pt-2 pb-1 pl-2">
                  <ToolParts
                    calls={calls}
                    sessionId={sessionId}
                    summary={failed ? narrateFailedStep(family, calls) : narrateStep(family, calls)}
                  />
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Last path segment — `getFileIcon` keys off the extension, and `it.label`
 *  can occasionally BE a full path (`deriveContext`'s `label: ... || path`
 *  fallback), which would otherwise feed it directory segments instead of a
 *  filename. */
function basename(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path;
}

/** The URL, minus the ceremony a non-technical reader doesn't need. */
function prettyUrl(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\/$/, '');
}

