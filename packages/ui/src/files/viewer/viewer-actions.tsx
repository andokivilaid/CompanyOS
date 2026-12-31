'use client';

import { useTranslations } from '../../i18n';
/**
 * Toolbar controls shared by the detail layer's three viewers — `FileViewer`
 * (text), `PreviewShell` (everything else) and `AppPreview` (a running port).
 *
 * All three are deliberately identical so the actions never move between one
 * output and the next. That contract only holds if they render the SAME
 * controls, not three copies that drift apart the first time any is touched.
 *
 * ─── The address pill ──────────────────────────────────────────────────────
 *
 * The header is one filled pill that names the output, plus the panel's own
 * controls outside it:
 *
 *     ( 📄 src / pages / Home.tsx        ↻  ⧉  🔗 )   [⬇]   [⤢]   [✕]
 *     ←  →  ( 🌐 http://localhost:5000/      ↻  🔗 )   [↗]   [⤢]   [✕]
 *
 * The actions that act on the thing the pill names — reload it, copy it, copy
 * a link to it — sit inside the pill, at its trailing edge. Download, open in
 * a new tab, full screen and close sit outside: they take the output out of
 * the panel or act on the panel itself.
 *
 * Inside the pill every action is an icon with a tooltip. Copy and Copy link
 * confirm in place: the glyph flips to a check for 2s, so no toast is needed.
 * There is no menu: each action is one click, and a surface simply omits the
 * actions it cannot do.
 */

import { Button } from '../../primitives/button';
import { ButtonGroup } from '../../primitives/button-group';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { Popover, PopoverAnchor, PopoverContent } from '../../primitives/popover';
import { ViewerDownloadButton } from '../renderers/shared/viewer-download-button';
import { downloadFile, readFileAsBlob } from '../../internal/files/runtime-files';
import { FileContextMenu } from '../actions/file-menu';
import { OpenInDrive } from '../actions/open-in-drive';
import { downloadTarget, type FileTarget } from '../actions/file-operations';
import { Copy } from '../../icons/copy';
import { SidebarGlyph } from '../../icons/sidebar-toggle';
import { SolidCheckIcon } from '../../internal/icons/solid-check-icon';
import { usePublicShareLink } from '../../internal/share/use-public-share-link';
import {
  findLiveSharesFor,
  publicShareUrl,
  useRevokePublicShare,
  useSessionPublicShares,
} from '../../internal/share/use-session-public-shares';
import { track } from '../../lib/telemetry';
import { cn } from '../../lib/utils';
import { useInPanelTab } from './in-panel-tab';
import { useOverPage } from './over-page';
import { useIsExpanded, useToggleExpanded } from '../../internal/stores/kortix-computer-store';
import type { CreateSessionPublicShareInput } from '@kortix/sdk';
import {
  ArrowClockwiseIcon,
  LinkSimpleIcon,
  ArrowsOutSimpleIcon as Maximize2,
  ArrowsInSimpleIcon as Minimize2,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useRef, useState } from 'react';

/** Project-session ids a share link is scoped to. */
export interface ShareContext {
  projectId: string;
  sessionId: string;
}

/**
 * The output's own content, put on the clipboard. `run` throwing is treated as
 * "did not copy" — no check, no toast: matching the rest of this panel's copy
 * affordances, which stay quiet on a denied clipboard permission rather than
 * raising an error for a low-stakes action.
 */
export interface ViewerCopy {
  run: () => void | Promise<void>;
  /** Tooltip and screen-reader label, e.g. "Copy file contents". */
  ariaLabel: string;
}

/** The bytes behind this output, for the Download button. */
export interface ViewerDownload {
  path: string;
  fileName: string;
  /** The source's own download, for a file the open session does not hold. */
  run?: (path: string, fileName: string) => Promise<unknown>;
  /** That source's bytes and id, so the desktop app can name the finished download. */
  read?: FileTarget['source']['read'];
  sourceId?: string;
}

/** Size and shape of every icon button inside the address pill. */
export const PILL_ICON_BUTTON = 'size-6 shrink-0 rounded-md active:scale-[0.96]';

/**
 * What a public share for a workspace file describes. Both file toolbars build
 * it the same way — a file with no path cannot be shared, and `null` is what
 * withholds `Copy link` for that case.
 */
export function fileShareInput(
  path: string | undefined,
  label: string,
): CreateSessionPublicShareInput | null {
  return path ? { mode: 'view', file: { label, path } } : null;
}

/**
 * The folders above a file, as the pill shows them: `/workspace/src/pages/Home.tsx`
 * → `['src', 'pages']`. The sandbox root is implied, so it is never shown.
 * `label` names a folder that shows another name than its stored one.
 */
export function pathCrumbs(path: string | undefined, label?: (path: string) => string | undefined): string[] {
  if (!path) return [];
  const parts = path
    .replace(/^\/workspace(?=\/|$)/, '')
    .split('/')
    .filter(Boolean);
  return parts.slice(0, -1).map((part, i) => label?.(`/${parts.slice(0, i + 1).join('/')}`) ?? part);
}

/**
 * The filled pill a file viewer's header is built around: the file's icon, its
 * folders and its name, with the file's own actions at the trailing edge.
 * Folders truncate before the name does — the name is what tells two open
 * files apart.
 */
export function ViewerPathPill({
  icon,
  path,
  pathLabel,
  fileName,
  nameRef,
  target,
  children,
  className,
}: {
  icon: React.ReactNode;
  path?: string;
  /** The name a folder shows in place of its stored one, as the host's own breadcrumb does. */
  pathLabel?: (path: string) => string | undefined;
  fileName: string;
  /** The name element, for a host that measures whether it is still readable. */
  nameRef?: React.Ref<HTMLSpanElement>;
  /** The file the pill names: a right-click on it offers everything the file does. */
  target?: FileTarget;
  /** The file's actions — `RefreshButton`, `ViewerActions`. */
  children?: React.ReactNode;
  className?: string;
}) {
  const crumbs = pathCrumbs(path, pathLabel);
  // The window over the page names the file in its own bar.
  const named = !!useOverPage();
  const name = (
      <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
        {crumbs.length > 0 && (
          <span className="text-muted-foreground min-w-0 shrink-[3] truncate">
            {crumbs.join(' / ')}{named ? null : ' /'}
          </span>
        )}
        {named ? null : (
          <span ref={nameRef} className="text-foreground min-w-0 truncate font-medium">
            {fileName}
          </span>
        )}
      </span>
  );
  const pill = (
    <span className={cn('bg-muted flex min-w-0 flex-1 items-center gap-1 rounded-lg p-1', className)}>
      <span className="flex h-6 min-w-6 shrink-0 items-center justify-center">{icon}</span>
      {path ? (
        <Hint label={path} side="bottom" className="max-w-96 break-all">
          {name}
        </Hint>
      ) : (
        name
      )}
      {children && (
        <ButtonGroup className="shrink-0">
          {children}
          <OpenInDrive href={target?.driveLink} variant="ghost" className={PILL_ICON_BUTTON} />
        </ButtonGroup>
      )}
    </span>
  );
  return target ? <FileContextMenu target={target} everyRow>{pill}</FileContextMenu> : pill;
}

/**
 * `true` for 2s after `flash()` — the window a copy button shows its check.
 */
function useFlash() {
  const [on, setOn] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const flash = useCallback(() => {
    setOn(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setOn(false), 2000);
  }, []);
  return [on, flash] as const;
}

/** One icon button inside the pill: a glyph that flips to a check once done. */
function PillIconButton({
  label,
  done,
  busy = false,
  onClick,
  children,
}: {
  label: string;
  done: boolean;
  busy?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Hint label={done ? 'Copied' : label} side="bottom">
      <Button
        variant="ghost"
        size="icon"
        onClick={onClick}
        disabled={busy}
        aria-label={done ? 'Copied' : label}
        aria-busy={busy}
        className={cn(PILL_ICON_BUTTON, 'disabled:opacity-100')}
      >
        {busy ? (
          <Loading className="text-muted-foreground size-3.5 shrink-0 motion-reduce:animate-none" />
        ) : done ? (
          <SolidCheckIcon className="size-3.5" />
        ) : (
          children
        )}
      </Button>
    </Hint>
  );
}

/**
 * `Copy` and `Copy link` as icons inside the address pill.
 *
 * Self-gating: hand it whatever the surface has. `Copy` needs content a
 * clipboard can hold; `Copy link` needs a share context and a share input.
 * With neither it renders nothing.
 */
export function ViewerActions({
  copy,
  shareContext,
  shareInput,
}: {
  /** Omit where the output has no content a clipboard can hold — a PDF, a
   *  spreadsheet, a running app. */
  copy?: ViewerCopy;
  /** Absent on a booting or transient session, which is why `Copy link` is
   *  omitted rather than disabled there (W4). */
  shareContext?: ShareContext;
  /** What the public share describes. Null suppresses `Copy link` for the same
   *  reason `shareContext` does. */
  shareInput: CreateSessionPublicShareInput | null;
}) {
  const [copied, flashCopied] = useFlash();

  const runCopy = useCallback(async () => {
    if (!copy) return;
    try {
      await copy.run();
    } catch {
      // Clipboard denied — the button simply doesn't confirm.
      return;
    }
    flashCopied();
  }, [copy, flashCopied]);

  return (
    <>
      {copy && (
        <PillIconButton label={copy.ariaLabel} done={copied} onClick={() => void runCopy()}>
          <Copy className="size-3.5" />
        </PillIconButton>
      )}
      {/* The share hooks query the session: mounted only when there is one,
          so a viewer of text the host holds needs no SDK and sends no request. */}
      {shareContext && shareInput && (
        <ViewerShareAction shareContext={shareContext} shareInput={shareInput} />
      )}
    </>
  );
}

function ViewerShareAction({
  shareContext,
  shareInput,
}: {
  shareContext: ShareContext;
  shareInput: CreateSessionPublicShareInput;
}) {
  const share = usePublicShareLink({
    projectId: shareContext.projectId,
    sessionId: shareContext.sessionId,
    input: shareInput,
  });
  if (!share.canShare) return null;
  return <PublicLinkPopover share={share} shareContext={shareContext} shareInput={shareInput} />;
}

const EXPIRY_OPTIONS = [
  { id: 'never', days: null },
  { id: '1d', days: 1 },
  { id: '7d', days: 7 },
  { id: '30d', days: 30 },
] as const;
type ExpiryId = (typeof EXPIRY_OPTIONS)[number]['id'];

function expiryLabel(expiresAt: string | null): string {
  if (!expiresAt) return 'Never expires';
  const date = new Date(expiresAt);
  return Number.isNaN(date.getTime())
    ? 'Never expires'
    : `Expires ${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
}

/**
 * `Copy link` and everything about the link behind it, in one popover.
 *
 * A file or app mint always makes a NEW public token, so the popover reads
 * the session's live shares first:
 *
 *   - a live link for this exact file or port → show it, copy it, see when it
 *     expires, revoke it;
 *   - none → confirm creating one, with an expiry. A public link needs no
 *     sign-in, so it is a decision, not a copy.
 *
 * After a create the share list refetches and the open popover turns into the
 * first state — the link it just made.
 */
function PublicLinkPopover({
  share,
  shareContext,
  shareInput,
}: {
  share: ReturnType<typeof usePublicShareLink>;
  shareContext?: ShareContext;
  shareInput: CreateSessionPublicShareInput | null;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tHardcodedUi = useTranslations('hardcodedUi');
  const [open, setOpen] = useState(false);
  const [expiry, setExpiry] = useState<ExpiryId>('7d');
  const [copied, flashCopied] = useFlash();
  const { shares } = useSessionPublicShares(shareContext?.projectId, shareContext?.sessionId);
  const { revokeAll, isRevoking } = useRevokePublicShare(
    shareContext?.projectId,
    shareContext?.sessionId,
  );

  const liveShares = findLiveSharesFor(shares, shareInput);
  const live = liveShares[0] ?? null;
  const url = live ? publicShareUrl(live.public_path) : null;

  const copyUrl = async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      return;
    }
    track('deliverable_link_copied');
    flashCopied();
  };

  const create = () => {
    const days = EXPIRY_OPTIONS.find((o) => o.id === expiry)?.days ?? null;
    share.confirmation.onConfirm(
      days === null ? null : new Date(Date.now() + days * 86_400_000).toISOString(),
    );
  };

  return (
    <Popover open={open} onOpenChange={(next) => !share.isPending && setOpen(next)}>
      <PopoverAnchor asChild>
        <span className="flex">
          <PillIconButton
            label={tI18nComplete.raw('textdbf362d4f210')}
            done={copied || share.copied}
            busy={share.isPending}
            onClick={() => setOpen((o) => !o)}
          >
            <LinkSimpleIcon className="size-3.5" />
          </PillIconButton>
        </span>
      </PopoverAnchor>
      <PopoverContent align="end" className="flex flex-col gap-3">
        {live && url ? (
          <>
            <div className="flex flex-col gap-1">
              <p className="text-foreground text-sm font-medium">
                {tHardcodedUi('publicShareConfirm.liveTitle')}
              </p>
              <p className="text-muted-foreground text-xs">
                {tHardcodedUi('publicShareConfirm.liveDescription')} {expiryLabel(live.expires_at)}.
                {liveShares.length > 1 &&
                  ` ${tHardcodedUi('publicShareConfirm.liveCount', { count: liveShares.length })}`}
              </p>
            </div>
            <div className="bg-muted flex h-8 items-center gap-1 rounded-lg pr-1 pl-2">
              <span className="text-foreground min-w-0 flex-1 truncate text-xs" title={url}>
                {url}
              </span>
              <PillIconButton
                label={tHardcodedUi('publicShareConfirm.copy')}
                done={copied}
                onClick={() => void copyUrl()}
              >
                <Copy className="size-3.5" />
              </PillIconButton>
            </div>
            <div className="flex justify-end">
              <Button
                variant="ghost"
                disabled={isRevoking}
                onClick={() => revokeAll(liveShares.map((s) => s.share_id))}
                className="text-destructive"
              >
                {isRevoking && <Loading className="size-3.5 shrink-0 motion-reduce:animate-none" />}
                {tHardcodedUi('publicShareConfirm.revoke', { count: liveShares.length })}
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-col gap-1">
              <p className="text-foreground text-sm font-medium">
                {tHardcodedUi.raw('publicShareConfirm.title')}
              </p>
              <p className="text-muted-foreground text-xs">
                {tHardcodedUi('publicShareConfirm.createDescription')}
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <p className="text-muted-foreground text-xs">
                {tHardcodedUi('publicShareConfirm.expiresAfter')}
              </p>
              <div className="bg-muted flex rounded-lg p-0.5" role="radiogroup">
                {EXPIRY_OPTIONS.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={expiry === option.id}
                    onClick={() => setExpiry(option.id)}
                    className={cn(
                      'h-6 flex-1 rounded-md text-xs transition-colors',
                      expiry === option.id
                        ? 'bg-background text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {option.days === null
                      ? tHardcodedUi('publicShareConfirm.expiryNever')
                      : tHardcodedUi('publicShareConfirm.expiryDays', { count: option.days })}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                disabled={share.isPending}
                onClick={() => setOpen(false)}
              >
                {tHardcodedUi('publicShareConfirm.cancel')}
              </Button>
              <Button disabled={share.isPending} onClick={create}>
                {share.isPending && (
                  <Loading className="size-3.5 shrink-0 motion-reduce:animate-none" />
                )}
                {tHardcodedUi.raw('publicShareConfirm.confirm')}
              </Button>
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * Download, outside the pill: it takes the bytes out of the panel.
 *
 * Download fetches the file's real bytes before the browser's save dialog can
 * appear, so on anything bigger than a note there is a real wait. Without a
 * pending state the control looks broken and gets invoked again — which starts
 * a second fetch. The spinner renders on the button itself.
 */
export function ViewerDownloadAction({
  download,
  variant = 'secondary',
}: {
  download?: ViewerDownload;
  /** `ghost` in a plain header row, like the artifact header's. */
  variant?: 'secondary' | 'ghost';
}) {
  const [pending, setPending] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  if (!download) return null;

  const run = async () => {
    if (pending) return;
    setPending(true);
    try {
      await downloadTarget({
        path: download.path,
        name: download.fileName,
        source: { id: download.sourceId ?? 'sandbox-workspace', download: download.run ?? downloadFile, read: download.read ?? (download.run ? undefined : readFileAsBlob) },
      });
      track('deliverable_downloaded', { scope: 'one' });
    } catch {
      // The browser reports its own failure; the control just needs to recover.
    } finally {
      if (alive.current) setPending(false);
    }
  };

  // Secondary, like full screen and close beside it in the toolbar's
  // `ButtonGroup`: every member carries the same weight.
  return (
    <ViewerDownloadButton variant={variant} onDownload={() => void run()} pending={pending} />
  );
}

/**
 * Re-read the open file from the sandbox now.
 *
 * The safety net under the automatic refresh: the agent's turn end already
 * refetches every open file, so this is for edits the turn end cannot see — a
 * terminal, another tab, a stylesheet an HTML page loads. It acts on the file,
 * so it sits inside the address pill with the file's other actions. The
 * glyph gives way to the product's one spinner while the read is in flight.
 */
export function RefreshButton({
  onRefresh,
  refreshing,
}: {
  onRefresh: () => void;
  refreshing: boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const label = tI18nComplete.raw('text0e9161011702');

  return (
    <Hint label={label} side="bottom">
      <Button
        variant="ghost"
        size="icon"
        onClick={onRefresh}
        disabled={refreshing}
        aria-label={label}
        aria-busy={refreshing}
        className={PILL_ICON_BUTTON}
      >
        {refreshing ? (
          <Loading className="text-muted-foreground size-3.5 shrink-0 motion-reduce:animate-none" />
        ) : (
          <ArrowClockwiseIcon className="size-3.5" />
        )}
      </Button>
    </Hint>
  );
}

/**
 * Expand the side panel to fill the window, and back.
 *
 * Absent on mobile, where the drawer never reads `isExpanded` and the control
 * would be dead weight. Self-gating so every toolbar can mount it the same way.
 * In the window over the page (`FileOverPage`), whose bar holds full screen, it moves the file to the page's right panel.
 */
export function PanelWidthButton({
  isMobile,
  variant = 'secondary',
}: {
  isMobile: boolean;
  variant?: 'secondary' | 'ghost';
}) {
  const isExpanded = useIsExpanded();
  const toggleExpanded = useToggleExpanded();
  const inTab = useInPanelTab();
  const overPage = useOverPage();
  const tMedia = useTranslations('mediaViewer');

  if ((isMobile && !overPage) || inTab) return null;

  const label = overPage ? tMedia('openInPanel') : isExpanded ? 'Exit full screen' : 'Full screen';

  return (
    <Hint label={label} side="bottom">
      <Button
        variant={variant}
        size="icon"
        onClick={overPage ? overPage.toPanel : toggleExpanded}
        aria-label={label}
        className="shrink-0 active:scale-[0.96]"
      >
        {overPage ? <SidebarGlyph mirrored className="size-3.5" /> : isExpanded ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
      </Button>
    </Hint>
  );
}
