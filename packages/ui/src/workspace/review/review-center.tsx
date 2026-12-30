'use client';

/**
 * Review Center: the one place that collects everything a person has to
 * decide. One list, newest first: outputs, changes, connector approvals, the
 * questions and permissions agents ask, access requests. One item is open at a
 * time beside it, and the next one opens when it is decided.
 *
 * Built for speed: keyboard-driven (j/k, Enter, a, e, d, x, 1-3, /, ?) and
 * live search. A row's checkbox (on hover), `x` or the ⋯ menu starts select
 * mode: the floating bar approves, denies, merges or dismisses up to 50 items.
 * Dismissing a change offers Undo (it reopens it); a merged change offers Undo
 * merge. Without a host it runs on mock data with local actions.
 */

import type {
  ChangeRequestDismissInput,
  ChangeRequestReplyInput,
  ReviewVerdict,
  SessionAsk,
} from '@kortix/sdk';
import { agentDisplayName } from '@kortix/shared';
import {
  CardsIcon as Cards,
  RowsIcon as Rows,
  TrayIcon as Tray,
  WarningIcon,
  GitMergeIcon,
} from '@phosphor-icons/react';
import {
  lazy,
  Suspense,
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

import { mergeFailure } from '../../files/project/merge-failure';
import { isEasyApply } from '../../files/project/risk-copy';
import { mergeNote } from '../../files/project/undo-copy';
import { useTranslations } from '../../i18n';
import { localizeUiCatalog } from '../../i18n/ui-catalog/localize-ui-catalog';
import { PRODUCT_CATALOG_TRANSLATION_KEYS } from '../../i18n/ui-catalog/product-catalog-translation-keys.generated';
import { AgentMark } from '../../internal/components/agent-mark';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { cn } from '../../internal/lib/utils';
import { selectRange, toggleId } from '../../internal/selection/selection';
import { SelectionBar, type SelectionBarAction } from '../../internal/selection/selection-bar';
import { reviewItemLink } from '../../lib/routes';
import { hasOpenFloatingLayer } from '../../lib/z-stack';
import { CopyButton } from '../../markdown/copy-button';
import { approvalIdentity } from '../../markdown/setup-links/approval-decision';
import { ConnectorAppMark } from '../../markdown/setup-links/connector-handshake';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { CountBadge } from '../../primitives/count-badge';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import { Kbd } from '../../primitives/kbd';
import { useLoadReveal } from '../../primitives/load-reveal';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalHeader, ModalTitle } from '../../primitives/modal';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../../primitives/resizable';
import { useOptionalSidebar } from '../../primitives/sidebar-context';
import { Skeleton } from '../../primitives/skeleton';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import {
  errorToast,
  infoToast,
  successToast,
  toastIcon,
  undoToast,
} from '../../primitives/toast';
import { useUiPathname, useUiSearchParams, useUiShallowNavigate } from '../../providers/ui-provider';
import { isAskLink } from '../../session/prompts/ask-deck-model';
import { reviewArgsSummary } from '../../session/prompts/session-approval-review';
import {
  ApprovalDecisionPane,
  reviewApprovalAsker,
  reviewApprovalDetails,
} from './approval-modal';
import { statusToVerdict } from './map';
import { getLocalizedMockItems } from './mock-data';
import {
  BULK_MAX,
  BULK_VERDICT,
  BULK_VERBS,
  type BulkResult,
  type BulkVerb,
  bulkResultMessage,
  bulkSelectable,
  bulkSupports,
  connectorCallId,
  crChangeRequestId,
} from './review-actions';
import {
  ClosePaneButton,
  type PaneHandle,
  REVIEW_BAR,
  type ReviewActions,
  ReviewCrumb,
  ReviewDetail,
  ReviewStepper,
} from './review-detail';
import { BOT_SIGNAL_TONE } from '../bots/bot-status';
import { FoldButton } from '../sidebar/fold-button';
import { ReviewFilterMenu } from './review-filter-menu';
import { useProjectContext } from '../../files/project/context';
import { chatAbout } from './review-context';
import { ActivitySide, ReviewSideButtons, useReviewSide } from './review-side';
import { REVIEW_PEEK_SEARCH_ID, ReviewListPane, ReviewListToggle, ReviewSidebarTools } from './review-list-peek';
import type { ReviewOrder } from './review-order';
import {
  ACTIVE_TAB,
  changeNumber,
  DismissOldDialog,
  hasPageMenu,
  ReviewPageMenu,
  type ReviewPageMenuProps,
  ReviewTitleList,
} from './review-page-menu';
import {
  bulkSetStatus,
  decideApprovalAction,
  isPromiseLike,
  REVIEW_VERDICT_ANNOUNCED,
  setStatus,
} from './review-reducer';
import { ReviewListRow } from './review-row';
import {
  askRow,
  filterCount,
  filterOptions,
  groupRows,
  itemRow,
  matchesRow,
  matchesScope,
  NO_FILTERS,
  orderRows,
  requestRow,
  type ReviewFilters,
  type ReviewGrouping,
  type ReviewRequest,
  type ReviewRow,
  type ReviewType,
} from './review-rows';
import { ReviewPageSkeleton } from './review-skeleton';
import { ReviewSwipeDeck } from './review-swipe-deck';
import { canReplyOn, changeChoices } from './review-v2';
import { type RecentReviewItem, ReviewViewMenu } from './review-view-menu';
import type { SettableRisk } from './risk-menu';
import {
  type ReviewedAccept,
  type ReviewItem,
  type ReviewKind,
  type ReviewRisk,
  type ReviewSegment,
  type ReviewStatus,
  segmentForStatus,
} from './types';

const ReviewChat = lazy(() => import('./review-chat').then((m) => ({ default: m.ReviewChat })));

const SEGMENTS: ReviewSegment[] = ['needs_you', 'waiting', 'done'];

const NO_ASKS: readonly SessionAsk[] = [];
const NO_REQUESTS: readonly ReviewRequest[] = [];

const TYPE_LABELS: { value: Exclude<ReviewType, 'quick'>; label: string }[] = [
  { value: 'change', label: 'Changes' },
  { value: 'approval', label: 'Approvals' },
  { value: 'output', label: 'Outputs' },
  { value: 'question', label: 'Questions' },
  { value: 'finished', label: 'Finished' },
];

const SHORTCUTS: { keys: string[]; label: string }[] = [
  { keys: ['j', 'k'], label: 'Move down / up' },
  { keys: ['←', '→'], label: 'Previous / next item' },
  { keys: ['↵'], label: 'Open the focused item' },
  { keys: ['a'], label: 'Approve / ship' },
  { keys: ['e'], label: 'Ask for changes' },
  { keys: ['d'], label: 'Dismiss' },
  { keys: ['1', '2', '3'], label: 'Switch lists' },
  { keys: ['/'], label: 'Search' },
  { keys: ['?'], label: 'This help' },
];

/** Flat rows, no chrome: the row itself lifts on hover, focus and selection. */
const LIST_CLASS = 'space-y-px';
/** Whether the Review page's list pane was left open, per browser. */
const REVIEW_LIST_OPEN_KEY = 'kortix:review-list-open';

/** One plain bar per row, row height, while the inbox loads. */
function ListSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className="space-y-1 p-1.5">
      {Array.from({ length: rows }).map((_, i) => (
        <Skeleton key={i} className="h-14 w-full rounded-lg" />
      ))}
    </div>
  );
}

function KeyboardHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tHelp = useTranslations('hardcodedUi.reviewV2.help');
  // The keys of an open change: its pane's actions.
  const paneKeys = [
    { keys: ['m'], label: tHelp('merge') },
    { keys: ['a'], label: tHelp('ask') },
    { keys: ['e'], label: tHelp('changes') },
    { keys: ['d'], label: tHelp('dismiss') },
    { keys: ['1', '2', '3'], label: tHelp('choose') },
    { keys: ['Esc'], label: tHelp('close') },
  ];
  const localized = localizeUiCatalog(SHORTCUTS, tI18nComplete, PRODUCT_CATALOG_TRANSLATION_KEYS);
  // `x` after `d`. Its label is the shared "Select" message, which the
  // generated catalog map does not list.
  const shortcuts = [
    ...localized.slice(0, 5),
    { keys: ['x'], label: tI18nComplete.raw('text2a78025de6aa') },
    ...localized.slice(5),
  ];
  return (
    <Modal open={open} onOpenChange={(o) => !o && onClose()}>
      <ModalContent className="lg:max-w-sm">
        <ModalHeader>
          <ModalTitle>{tI18nComplete.raw('texte9bef0b0f3c2')}</ModalTitle>
        </ModalHeader>
        <ModalBody>
          <ul className="space-y-2">
            {shortcuts.map((s) => (
              <li key={s.label} className="flex items-center justify-between gap-4">
                <span className="text-muted-foreground text-sm">{s.label}</span>
                <span className="flex shrink-0 items-center gap-1">
                  {s.keys.map((k) => (
                    <Kbd key={k}>{k}</Kbd>
                  ))}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-foreground mt-6 mb-2 text-sm font-medium">{tHelp('openChange')}</p>
          <ul className="space-y-2">
            {paneKeys.map((s) => (
              <li key={s.label} className="flex items-center justify-between gap-4">
                <span className="text-muted-foreground text-sm">{s.label}</span>
                <span className="flex shrink-0 items-center gap-1">
                  {s.keys.map((k) => (
                    <Kbd key={k} className={k.length > 1 ? 'w-auto' : undefined}>
                      {k}
                    </Kbd>
                  ))}
                </span>
              </li>
            ))}
          </ul>
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}

/** How long the prototype's Undo toast stays up: a display time, not motion. */
const UNDO_TOAST_MS = 6000;

/** The prototype inbox's rule: every verdict, since nothing reaches a route. */
const EVERY_VERDICT = () => true;

/** The status a bar verb leaves an item in, for the optimistic update. */
const BULK_STATUS: Record<BulkVerb, ReviewStatus> = {
  approve: 'approved',
  deny: 'rejected',
  merge: 'approved',
  dismiss: 'dismissed',
};
const BULK_PROGRESS = { approve: 'approving', deny: 'denying', dismiss: 'dismissing' } as const;
const RISK_BADGE: Record<
  ReviewRisk,
  {
    variant: 'muted' | 'warning' | 'destructive';
    key: 'riskNone' | 'riskLow' | 'riskMedium' | 'riskHigh';
  }
> = {
  none: { variant: 'muted', key: 'riskNone' },
  low: { variant: 'muted', key: 'riskLow' },
  medium: { variant: 'warning', key: 'riskMedium' },
  high: { variant: 'destructive', key: 'riskHigh' },
};

/** `@3xl` in px: the inbox width from which list and detail sit side by side. */
const TWO_PANE_PX = 768;
/** Room for the work and its activity side by side. Narrower, the activity stays under the work. */
const ACTIVITY_PANE_PX = 960;
/** The same with the list as a pane of its own. */
const THREE_PANE_PX = 1240;

/** Whether `ref`'s element is at least `min` px wide, kept current on resize.
 *  True until measured: the server render and a desktop first paint agree. */
function useContainerWide(ref: React.RefObject<HTMLElement | null>, min: number): boolean {
  const [wide, setWide] = useState(true);
  // Before paint: a narrow inbox mounts the asks deck above the list on its
  // first frame, not one frame late.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => setWide(el.getBoundingClientRect().width >= min);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, min]);
  return wide;
}

export type ReviewView = 'list' | 'cards';
const REVIEW_VIEW_KEY = 'kortix.review.view';
/** Beside the sidebar's own list, cards are a separate choice: the list is the page there. */
const SIDEBAR_VIEW_KEY = 'kortix.review.view.sidebar';

/** The Needs you view, kept per browser. Storage may be absent or throw. */
function useReviewView(fallback: ReviewView, key: string): [ReviewView, (next: ReviewView) => void, boolean] {
  // The viewer's own choice, else the default (which can change once the
  // project's flags load). `read`: storage was read, so the view is settled.
  const [choice, setChoice] = useState<ReviewView | null>(null);
  const [read, setRead] = useState(false);
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(key);
      setChoice(saved === 'list' || saved === 'cards' ? saved : null);
    } catch {
      // No storage: the fallback stands.
    }
    setRead(true);
  }, [key]);
  const view = choice ?? fallback;
  const choose = useCallback((next: ReviewView) => {
    setChoice(next);
    try {
      window.localStorage.setItem(key, next);
    } catch {
      // No storage: the choice lasts this visit.
    }
  }, [key]);
  return [view, choose, read];
}

const REVIEW_GROUP_KEY = 'kortix.review.group';

/** How the list is grouped, kept per browser. */
function useReviewGrouping(): [ReviewGrouping, (next: ReviewGrouping) => void] {
  const [grouping, setGrouping] = useState<ReviewGrouping>('none');
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(REVIEW_GROUP_KEY);
      if (saved === 'agent' || saved === 'session') setGrouping(saved);
    } catch {
      // No storage: one flat list.
    }
  }, []);
  const choose = useCallback((next: ReviewGrouping) => {
    setGrouping(next);
    try {
      window.localStorage.setItem(REVIEW_GROUP_KEY, next);
    } catch {
      // No storage: the choice lasts this visit.
    }
  }, []);
  return [grouping, choose];
}

const REVIEW_FOLDS_KEY = 'kortix.review.folded';
/** The folds a browser keeps. Sessions come and go, so the oldest leave first. */
const FOLDS_KEPT = 100;

/** The groups that are folded, kept per browser. */
function useReviewFolds(): [ReadonlySet<string>, (key: string, folded: boolean) => void] {
  const [folds, setFolds] = useState<readonly string[]>([]);
  useEffect(() => {
    try {
      const saved: unknown = JSON.parse(window.localStorage.getItem(REVIEW_FOLDS_KEY) ?? '[]');
      if (Array.isArray(saved)) setFolds(saved.filter((key) => typeof key === 'string'));
    } catch {
      // No storage, or an unreadable one: every group is open.
    }
  }, []);
  const fold = (key: string, folded: boolean) => {
    const next = [...folds.filter((k) => k !== key), ...(folded ? [key] : [])].slice(-FOLDS_KEPT);
    setFolds(next);
    try {
      window.localStorage.setItem(REVIEW_FOLDS_KEY, JSON.stringify(next));
    } catch {
      // No storage: the fold lasts this visit.
    }
  };
  return [useMemo(() => new Set(folds), [folds]), fold];
}

/** Pages a filter reads by itself. Past that the person continues with Load more. */
const READ_AHEAD_PAGES = 20;

/** Every open item, for the actions that reach past the loaded pages. */
export interface AllReviewItems {
  items: ReviewItem[];
  /** False: the read stopped before the end of the list. */
  complete: boolean;
}

export function ReviewCenter({
  initialItems,
  segment: segmentProp,
  onSegmentChange,
  loadMore,
  onAct,
  onBulkAct,
  onMergeLowRisk,
  onCloseChange,
  onBulkChangesDone,
  onOpenSession,
  onRecoverChange,
  recoveringCrId,
  onRefresh,
  isLoading,
  isFetching,
  isFetched,
  isError,
  incomplete = false,
  sessionLabels,
  verdictAllowed = EVERY_VERDICT,
  needsYouDeck,
  sessionAsks = NO_ASKS,
  accessRequests = NO_REQUESTS,
  renderAccessRequest,
  autoDismiss,
  defaultView = 'list',
  deckEnabled = false,
  lowRiskReadyTotal,
  needsYouTotal,
  segmentTotals,
  listAllItems,
  onReply,
  onSetRisk,
  onPrefetch,
  onDismissChange,
}: {
  /** Connected mode: every open low-risk change ready to merge, on every page (`low_risk_ready_total`). */
  lowRiskReadyTotal?: number;
  /** What waits on the viewer, on every page: the one count every surface shows. */
  needsYouTotal?: number;
  /** How many items Waiting and Done hold (the review summary): the page offers no empty view. */
  segmentTotals?: { waiting: number; done: number };
  /** Connected mode: every open item, read through every page. Merge all and Dismiss old read it. */
  listAllItems?: () => Promise<AllReviewItems>;
  /** Send a reply to a change's origin session. Rejects with the API error. */
  onReply?: (id: string, input: ChangeRequestReplyInput) => Promise<unknown>;
  /** Set a change's risk level. Rejects with the API error. */
  onSetRisk?: (id: string, level: SettableRisk) => Promise<unknown>;
  /** A row the person hovers or focuses: load what its pane reads before the click. */
  onPrefetch?: (item: ReviewItem) => void;
  /** Dismiss a change with a reason; the host offers Undo. */
  onDismissChange?: (id: string, input: ChangeRequestDismissInput) => Promise<unknown>;
  /** The `review_swipe` flag: Needs you may show as the swipe deck. Off, it is the list. */
  deckEnabled?: boolean;
  /**
   * How Needs you opens: the list, or the swipe deck (one card at a time).
   * The viewer's own choice, once made, is kept in this browser.
   */
  defaultView?: ReviewView;
  /**
   * The card of the open ask, answered in place. It stays mounted while
   * something else is open, `paused`, so a staged answer keeps its Undo window
   * and its keys answer nothing out of sight.
   */
  needsYouDeck?: (opts: {
    paused: boolean;
    /** Select mode: the list's keys are in charge, the card's answer nothing. */
    keysOff: boolean;
    visibleAskIds: readonly string[];
    selectedAskId: string | null;
    onClearSelection?: () => void;
    /** Shows a session: beside the open ask where there is room, else its page. */
    onOpenSession: (sessionId: string) => void;
  }) => ReactNode;
  /** The questions, permissions and access asks open sessions wait on. */
  sessionAsks?: readonly SessionAsk[];
  /** Access requests no session carries. */
  accessRequests?: readonly ReviewRequest[];
  /** The card that decides them, with the open one marked. */
  renderAccessRequest?: (id: string | null) => ReactNode;
  /** The setting under Dismiss old changes that does the same on its own after `days`. */
  autoDismiss?: (days: number) => ReactNode;
  /** When provided, the inbox renders real data instead of the mock fixtures. */
  initialItems?: ReviewItem[];
  /** Connected mode: the segment is the server's filter, so the parent owns it. */
  segment?: ReviewSegment;
  onSegmentChange?: (segment: ReviewSegment) => void;
  /** Connected mode: the segment has more pages than `initialItems` holds. */
  loadMore?: { onLoadMore: () => void; isLoading: boolean; isError: boolean; pages?: number };
  /**
   * Connected mode: fire the server verdict for a single item. Return a
   * promise to make the inbox wait for the server: it rolls the optimistic
   * status back on a rejection (the host toasts the error), and it shows its
   * own success toast only on resolve, unless the host resolves with
   * `REVIEW_VERDICT_ANNOUNCED` because it already told the user.
   */
  onAct?: (id: string, verdict: ReviewVerdict, feedback?: string, reviewed?: ReviewedAccept) => unknown;
  /** Connected mode: fire the server verdict for many items (the select-mode
   *  bar and `d`). Resolves with one result per id; absent results mean all ok. */
  onBulkAct?: (
    ids: string[],
    verdict: ReviewVerdict,
  ) => void | Promise<readonly BulkResult[] | undefined>;
  /** Connected mode: merge one change only if the server rates it low risk now.
   *  Resolves when the change is in the workspace, whoever merged it. */
  onMergeLowRisk?: (id: string) => Promise<void>;
  /** Connected mode: dismiss one change with no toast of its own. */
  onCloseChange?: (id: string) => Promise<void>;
  /** Connected mode: a run over many changes ended; read the inbox again. */
  onBulkChangesDone?: () => void;
  /** Connected mode: open a session (e.g. to watch the agent revise a change). */
  onOpenSession?: (sessionId: string) => void;
  /** Connected mode: start a recovery session for a conflicted change. */
  onRecoverChange?: (item: Extract<ReviewItem, { kind: 'change' }>, conflicts: string[]) => void;
  recoveringCrId?: string | null;
  /** Read the list again. */
  onRefresh?: () => void;
  isLoading?: boolean;
  isFetching?: boolean;
  /** The list has been fetched at least once — until then a `?id=` in the URL
   *  holds a skeleton rather than flashing the inbox. */
  isFetched?: boolean;
  /** The initial/only load failed — show a retry state instead of an empty
   *  inbox (an empty list and a failed fetch must never look the same). */
  isError?: boolean;
  /** A store did not answer: the list says it is incomplete, never that nothing waits. */
  incomplete?: boolean;
  /** sessionId → human name, for the rows, the session filter and the group headers. */
  sessionLabels?: Record<string, string>;
  /** Connected mode: whether this viewer may give `verdict` on `item`
   *  (`reviewVerdictAllowed`, KRTX-1720). A control or shortcut for a verdict
   *  it refuses does nothing and does not render. Absent: every verdict. */
  verdictAllowed?: (item: ReviewItem, verdict: ReviewVerdict) => boolean;
} = {}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tBulk = useTranslations('hardcodedUi.reviewBulk');
  const tSidebar = useTranslations('sidebar');
  const tDeck = useTranslations('hardcodedUi.reviewDeck');
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const tFail = useTranslations('hardcodedUi.mergeFailure');
  const tChange = useTranslations('sessionUi.changeRequest');
  const tOutcome = useTranslations('hardcodedUi.reviewWork');
  const tApprovalWaiting = useTranslations('hardcodedUi.approvalWaiting');
  const tPage = useTranslations('hardcodedUi.reviewPage');
  const typeLabels = useMemo(() => {
    const labels = localizeUiCatalog(TYPE_LABELS, tI18nComplete, PRODUCT_CATALOG_TRANSLATION_KEYS);
    return Object.fromEntries([['quick', tPage('filter.quick')], ...labels.map(({ value, label }) => [value, label])]) as Record<ReviewType, string>;
  }, [tI18nComplete, tPage]);
  const connected = !!onAct;
  const localizedMockItems = useMemo(
    () => (!connected && initialItems === undefined ? getLocalizedMockItems(tI18nComplete) : []),
    [connected, initialItems, tI18nComplete],
  );
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const [items, setItems] = useState<ReviewItem[]>(
    initialItems ?? (connected ? [] : localizedMockItems),
  );
  const [localSegment, setLocalSegment] = useState<ReviewSegment>('needs_you');
  const segment = segmentProp ?? localSegment;
  const setSegment = onSegmentChange ?? setLocalSegment;
  // The page's bar row sits above the list split, full width: the open item's
  // bar renders into it, so only the content below resizes.
  const [barEl, setBarEl] = useState<HTMLDivElement | null>(null);
  // The in-page list, left of the open item (no list in the sidebar). Closed by
  // default; the bar's toggle (or `/`) opens it, and the choice is kept per browser.
  const [peekOpen, setPeekOpenState] = useState(() => {
    try {
      return globalThis.localStorage?.getItem(REVIEW_LIST_OPEN_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [query, setQuery] = useState('');
  const setPeekOpen = useCallback((next: boolean) => {
    setPeekOpenState(next);
    // A search lives with the pane: closed, ← → walk the whole view again.
    if (!next) setQuery('');
    try {
      globalThis.localStorage?.setItem(REVIEW_LIST_OPEN_KEY, next ? '1' : '0');
    } catch {
      // Private mode: the pane still opens, it is just not remembered.
    }
  }, []);
  const deferredQuery = useDeferredValue(query);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // Below `@3xl` (48rem) of the page's own width the list and the item take turns.
  const wide = useContainerWide(rootRef, TWO_PANE_PX);
  const roomForActivity = useContainerWide(rootRef, ACTIVITY_PANE_PX);
  const roomForThree = useContainerWide(rootRef, THREE_PANE_PX);
  const [activityEl, setActivityEl] = useState<HTMLElement | null>(null);
  const [sideChoice, setSideChoice] = useReviewSide();
  const [chatOpened, setChatOpened] = useState<string | null>(null);
  const projectId = useProjectContext()?.projectId ?? '';
  const sidebar = useOptionalSidebar();
  // The sidebar holds the list: the page is the open item alone.
  const panel = sidebar?.pagePanel ?? null;
  const panelTools = panel ? (sidebar?.pageTools ?? null) : null;
  const panelShown = !!panel && !!(sidebar?.open || sidebar?.peek);
  const [searching, setSearching] = useState(false);
  const [view, setView, viewRead] = useReviewView(panel ? 'list' : defaultView, panel ? SIDEBAR_VIEW_KEY : REVIEW_VIEW_KEY);
  /* ── Filters: one set for reviews, asks and access requests ── */
  const [order, setOrder] = useState<ReviewOrder>('newest');
  const [grouping, setGrouping] = useReviewGrouping();
  const [folds, setFold] = useReviewFolds();
  const [narrowing, setNarrowing] = useState(NO_FILTERS);
  // The menu was opened: read more of the list, so its agents and sessions are whole.
  const [menuOpened, setMenuOpened] = useState(false);
  const filters = useMemo<ReviewFilters>(
    () => ({ query: deferredQuery, ...narrowing }),
    [deferredQuery, narrowing],
  );
  const filterTotal = filterCount(filters);
  const filtersActive = !!(query.trim() || deferredQuery.trim() || filterTotal);
  // Needs you as cards: the swipe deck stands where the open item would be. A
  // card opens its item; closing the item returns to the deck.
  // `viewRead`: the saved Cards/List choice is known, so neither view flashes first.
  const focusCards = deckEnabled && viewRead && view === 'cards' && segment === 'needs_you';
  const [deckTabChoice, setDeckTab] = useState<'reviews' | 'questions' | null>(null);
  // The open row lives in the URL (`?id=<row id>`), not in state, so a refresh
  // or a shared link lands on the same item.
  const search = useUiSearchParams();
  const navigate = useUiShallowNavigate();
  const pathname = useUiPathname();
  const urlId = search?.get('id') ?? null;
  // The id a click or a key just chose, shown before the URL catches up (a
  // soft navigation takes 100-400 ms): the pane opens on the input frame.
  // Any change of the URL, the one asked for or another (Back), ends it.
  const [chosen, setChosen] = useState<{ id: string | null; from: string | null } | null>(null);
  if (chosen && chosen.from !== urlId) setChosen(null);
  const idParam = chosen ? chosen.id : urlId;
  const [focusedIdx, setFocusedIdx] = useState(0);
  // Only show the focused-row highlight while the user is actually navigating by
  // keyboard — otherwise the first row looks arbitrarily tinted on load.
  const [kbNav, setKbNav] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  // "Fresh" = items that arrived on a poll while the user wasn't looking. We diff
  // incoming ids against the last-known set of each segment (each segment is
  // its own read); any interaction clears the marks.
  const knownIdsRef = useRef(new Map<ReviewSegment, Set<string>>());
  const [freshIds, setFreshIds] = useState<Set<string>>(new Set());
  const markSeen = () => setFreshIds((prev) => (prev.size ? new Set() : prev));
  // The single item id currently mid-mutation + which verdict, so the button
  // that fired it — and only that one — shows `Loading` while connected.
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [pendingDecision, setPendingDecision] = useState<'approve' | 'deny' | null>(null);
  // The single verdict still waiting for the server (an `onAct` that returned
  // a promise). While it waits, a poll keeps its optimistic status and does
  // not clear the spinner, so the row cannot flicker back to "needs you" and a
  // second verdict cannot go out.
  const [inFlight, setInFlight] = useState<{ id: string; status: ReviewStatus } | null>(null);
  // Every verdict still waiting for the server, by item: the swipe deck sends
  // one per Undo window, so several can overlap. A refetch keeps each one's
  // optimistic status until its own request settles.
  const pendingStatusesRef = useRef<Map<string, ReviewStatus>>(new Map());

  const undoRef = useRef<ReviewItem[] | null>(null);
  // Query root for scroll-into-view: the container of the [data-idx] rows.
  const listRef = useRef<HTMLElement | null>(null);

  // Matched against the server list when connected: `items` (the optimistic
  // state copy) is reconciled from `initialItems` in an effect, so it lags the
  // server list by one commit — long enough for a fresh page load to see "no
  // match" once and flash the inbox before the review page.
  const sourceItems = initialItems ?? items;
  const selectedItemId = useMemo(
    () => (idParam && sourceItems.some((i) => i.id === idParam) ? idParam : null),
    [sourceItems, idParam],
  );
  // An ask link opens its card even when the ask is gone: the card says so.
  const selectedAskId = needsYouDeck && isAskLink(idParam) ? idParam : null;
  const selectedRequest = accessRequests.find((request) => request.id === idParam) ?? null;
  const openId = selectedItemId ?? selectedAskId ?? selectedRequest?.id ?? null;
  const listLoaded = !connected || isFetched === true;
  const setSelectedId = useCallback(
    (id: string | null, how?: 'push' | 'replace') => {
      setChosen({ id, from: urlId });
      const params = new URLSearchParams(search?.toString() ?? '');
      if (id) params.set('id', id);
      else params.delete('id');
      const suffix = params.toString();
      const href = suffix ? `${pathname}?${suffix}` : pathname;
      // Opening from nothing pushes, so the browser's Back returns to the
      // empty pane. Moving between items (j/k, the next row after a verdict)
      // and closing replace: Back never walks the list item by item.
      // The URL changes alone: the open item is drawn from data already here.
      navigate(href, { replace: (how ?? (id && !idParam ? 'push' : 'replace')) === 'replace' });
    },
    [idParam, urlId, pathname, navigate, search],
  );
  const labelFor = useCallback((id: string) => sessionLabels?.[id], [sessionLabels]);

  /* ── The one list ── */
  const segmentRows = useMemo<ReviewRow[]>(() => {
    const rows = items.filter((i) => segmentForStatus(i.status) === segment).map((i) => itemRow(i, labelFor));
    // Only Needs you holds what agents ask: an answered ask leaves no item.
    if (segment !== 'needs_you') return rows;
    return [...rows, ...sessionAsks.map((ask) => askRow(ask, labelFor)), ...accessRequests.map(requestRow)];
  }, [items, segment, labelFor, sessionAsks, accessRequests]);
  const options = useMemo(() => filterOptions(segmentRows), [segmentRows]);
  const scopeItems = useMemo(
    () => segmentRows.flatMap((row) => (row.item && matchesScope(row, filters) ? [row.item] : [])),
    [segmentRows, filters],
  );
  const ordered = useMemo(
    () => orderRows(segmentRows.filter((row) => matchesRow(row, filters)), order),
    [segmentRows, filters, order],
  );
  const groups = useMemo(() => (grouping === 'none' ? null : groupRows(ordered, grouping)), [ordered, grouping]);
  // The order on screen: j/k, ‹ › and the next item after a verdict follow it.
  const visible = useMemo(() => (groups ? groups.flatMap((group) => group.rows) : ordered), [groups, ordered]);
  const visibleItems = useMemo(() => visible.flatMap((row) => (row.item ? [row.item] : [])), [visible]);
  const visibleAskIds = useMemo(() => visible.flatMap((row) => (row.ask ? [row.ask.id] : [])), [visible]);
  const indexById = useMemo(() => new Map(visible.map((row, idx) => [row.id, idx])), [visible]);
  const asksShown = visibleAskIds.length > 0 || visible.some((row) => row.request);

  const mergesLowRisk = connected && !!onMergeLowRisk && segment === 'needs_you';
  const easyApply = useMemo(
    () => (mergesLowRisk ? visibleItems.filter((i) => isEasyApply(i) && verdictAllowed(i, 'approve')) : []),
    [visibleItems, mergesLowRisk, verdictAllowed],
  );
  // The same changes by the agent that made them: one agent's merge needs no filter first.
  const easyByAgent = useMemo(() => {
    const ids = new Set(easyApply.map((item) => item.id));
    return filterOptions(visible.filter((row) => ids.has(row.id))).agents;
  }, [visible, easyApply]);
  const lowRiskCount = filtersActive ? easyApply.length : Math.max(easyApply.length, mergesLowRisk ? (lowRiskReadyTotal ?? 0) : 0);
  const paneRef = useRef<PaneHandle | null>(null);

  /** Every open row in the filters in effect, past the loaded pages. */
  const readAll = async (): Promise<{ rows: ReviewRow[]; partial: number | null }> => {
    const all = listAllItems ? await listAllItems() : { items, complete: !loadMore };
    const rows = all.items
      .filter((i) => segmentForStatus(i.status) === 'needs_you' && !pendingStatusesRef.current.has(i.id))
      .map((i) => itemRow(i, labelFor))
      .filter((row) => matchesRow(row, filters));
    return { rows, partial: all.complete ? null : all.items.length };
  };

  /* ── Many changes at once: one request per change, with progress and Stop ── */
  const [changeRun, setChangeRun] = useState<{ verb: 'merge' | 'dismiss'; done: number; total: number } | null>(null);
  const stopRunRef = useRef(false);
  // Why a bulk action skipped a row. The row keeps it until the next run.
  const [notes, setNotes] = useState<ReadonlyMap<string, string>>(() => new Map());

  /**
   * Merge or dismiss the confirmed changes in order. A failure never stops the
   * rest; its row says why. `before`: what the same action already did in one
   * request, so one action ends in one toast.
   */
  /** After a run: when it decided the open item, the pane moves to the first one left. */
  const openRowsRef = useRef({ openId, visible });
  openRowsRef.current = { openId, visible };
  const leaveDecided = (decided: ReadonlySet<string>) => {
    const { openId: open, visible: rows } = openRowsRef.current;
    if (!open || !decided.has(open)) return;
    setSelectedId(focusCards ? null : (rows.find((row) => !decided.has(row.id))?.id ?? null), 'replace');
  };

  const runChanges = async (
    verb: 'merge' | 'dismiss',
    ids: readonly string[],
    before = { done: 0, skipped: 0 },
  ) => {
    const run = verb === 'merge' ? onMergeLowRisk : onCloseChange;
    if (!run || !ids.length || changeRun) return;
    stopRunRef.current = false;
    setChangeRun({ verb, done: 0, total: ids.length });
    const failed = new Map<string, string>();
    let ok = before.done;
    let done = 0;
    for (const id of ids) {
      if (stopRunRef.current) break;
      try {
        await run(id);
        ok += 1;
        setItems((current) => setStatus(current, id, BULK_STATUS[verb]));
      } catch (e) {
        // The row keeps the reason in plain words: never the server's raw text.
        failed.set(
          id,
          verb === 'merge'
            ? mergeFailure(e, 'merge', (key, values) => tFail(key as never, values as never)).title
            : tPage('run.notDismissed'),
        );
      }
      done += 1;
      setChangeRun({ verb, done, total: ids.length });
    }
    leaveDecided(new Set(ids.slice(0, done).filter((id) => !failed.has(id))));
    const left = ids.length - done;
    const skipped = failed.size + before.skipped;
    setChangeRun(null);
    setNotes(failed);
    onBulkChangesDone?.();
    if (verb === 'merge') {
      if (stopRunRef.current && left) infoToast(tRisk('stopped', { merged: ok, left }));
      else if (skipped === 0) successToast(tRisk('doneAll', { count: ok }));
      else infoToast(tRisk('doneSome', { merged: ok, skipped }));
      return;
    }
    if (stopRunRef.current && left) infoToast(tPage('run.stopped', { done: ok, left }));
    else if (skipped === 0) successToast(tPage('run.dismissed', { done: ok }));
    else infoToast(tPage('run.dismissedSome', { done: ok, skipped }));
  };

  // Merge all resolves its batch before it asks. A later page or refetch cannot
  // add changes once the person has seen the titles.
  const [mergeConfirm, setMergeConfirm] = useState<{ agent?: string; rows?: ReviewRow[]; partial?: number | null } | null>(null);
  const prepareMerge = async (agent?: string) => {
    const batch: { agent?: string; rows?: ReviewRow[] } = { agent };
    setMergeConfirm(batch);
    try {
      const all = await readAll();
      const rows = all.rows.filter(
        (row) => (agent === undefined || row.agent === agent) && row.item && isEasyApply(row.item) && verdictAllowed(row.item, 'approve'),
      );
      setMergeConfirm((current) => (current === batch ? (rows.length ? { agent, rows, partial: all.partial } : null) : current));
      if (!rows.length) {
        infoToast(tPage('menu.nothingLowRisk'));
        onBulkChangesDone?.();
      }
    } catch {
      setMergeConfirm((current) => (current === batch ? null : current));
      errorToast(tI18nComplete.raw('text23686ff6ba91'));
    }
  };

  const [oldChanges, setOldChanges] = useState<{ open: boolean; rows: ReviewRow[] | null; partial: number | null }>({
    open: false,
    rows: null,
    partial: null,
  });
  const prepareDismissOld = async () => {
    setOldChanges({ open: true, rows: null, partial: null });
    try {
      const all = await readAll();
      const rows = all.rows.filter((row) => row.item && bulkSupports(row.item, 'dismiss', verdictAllowed));
      setOldChanges((current) => (current.open ? { open: true, rows, partial: all.partial } : current));
    } catch {
      setOldChanges((current) => ({ ...current, open: false }));
      errorToast(tPage('old.failed'));
    }
  };

  // Cards hold two stacks: reviews, and what agents ask. Reviews first;
  // questions when no review waits, until the viewer picks.
  const [tabLink, setTabLink] = useState<string | null>(null);
  if (idParam !== tabLink) {
    setTabLink(idParam);
    if (isAskLink(idParam)) setDeckTab('questions');
  }
  const deckTab = !asksShown ? 'reviews' : (deckTabChoice ?? (visibleItems.length === 0 ? 'questions' : 'reviews'));
  // Asks live in Needs you: a link to one brings that list back.
  useEffect(() => {
    if (selectedAskId && segment !== 'needs_you') setSegment('needs_you');
    // Only a new link moves the view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAskId]);

  // Read matching candidates through the normal page cache. Never retry a
  // failed page in a loop.
  const loadNext = loadMore && !loadMore.isLoading && !loadMore.isError ? loadMore.onLoadMore : null;
  const readAhead =
    query === deferredQuery &&
    (filtersActive || order !== 'newest' || menuOpened
      ? (loadMore?.pages ?? 0) < READ_AHEAD_PAGES
      : focusCards && visibleItems.length < 3);
  useEffect(() => {
    if (loadNext && !isFetching && readAhead) loadNext();
  }, [loadNext, readAhead, isFetching]);

  // Where the open row stands, kept after a verdict takes it out of the list.
  const [openPlace, setOpenPlace] = useState<{ id: string; at: number }>();
  const openAt = openId ? indexById.get(openId) : undefined;
  if (openId && openAt !== undefined && (openPlace?.id !== openId || openPlace.at !== openAt)) {
    setOpenPlace({ id: openId, at: openAt });
  }
  /** Opens the row above (-1) or below (1) the open one; undefined at an end. */
  const neighbour = (id: string, step: -1 | 1) => {
    const at = indexById.get(id);
    // Decided, so it left the list: the row that took its place is the next one.
    const gone = at === undefined && openPlace?.id === id ? openPlace.at : undefined;
    const to = at !== undefined ? visible[at + step] : gone !== undefined ? visible[step < 0 ? gone - 1 : gone] : undefined;
    return to ? () => setSelectedId(to.id, 'replace') : undefined;
  };
  /** After a verdict the row leaves its list: open the one that took its place
   *  (the next one, else the one above). Reads the list as it was before. */
  const advanceFrom = (id: string) => {
    // Cards: a decided item hands back to the deck, which shows the next card.
    if (focusCards) return setSelectedId(null, 'replace');
    const at = indexById.get(id) ?? -1;
    const next = at >= 0 ? (visible[at + 1] ?? visible[at - 1]) : undefined;
    setSelectedId(next?.id ?? null, 'replace');
  };

  /* ── Select mode: pick up to 50 rows, then act on all of them ── */
  // 'key' when `x` opened it: the bar then skips its enter animation.
  const [selectMode, setSelectMode] = useState<false | 'pointer' | 'key'>(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const [bulkProgress, setBulkProgress] = useState<{ label: string; done: number; total: number } | null>(null);
  // The verb outlives `open` so the dialog keeps its copy while it closes.
  const [confirm, setConfirm] = useState<{ verb: BulkVerb; open: boolean }>({ verb: 'approve', open: false });
  // A verb the host cannot run is no verb: the bar never offers an action that fails.
  const canRun = useCallback(
    (item: ReviewItem, verb: BulkVerb) => {
      if (connected && crChangeRequestId(item.id) !== null && !(verb === 'merge' ? onMergeLowRisk : onCloseChange)) return false;
      return bulkSupports(item, verb, verdictAllowed);
    },
    [connected, onMergeLowRisk, onCloseChange, verdictAllowed],
  );
  // Only Needs you holds rows a bar verb acts on.
  const selectableIds = useMemo(
    () =>
      segment === 'needs_you'
        ? visibleItems
            .filter((i) => bulkSelectable(i, verdictAllowed) && BULK_VERBS.some((verb) => canRun(i, verb)))
            .map((i) => i.id)
        : [],
    [visibleItems, segment, verdictAllowed, canRun],
  );
  const selectableIdSet = useMemo(() => new Set(selectableIds), [selectableIds]);
  // Rows that left the list (decided, filtered) drop out of the selection.
  const selectedItems = useMemo(
    () => visibleItems.filter((i) => selectedIds.has(i.id)),
    [visibleItems, selectedIds],
  );
  const bulkIds = useMemo(() => {
    const idsFor = (verb: BulkVerb) => selectedItems.filter((i) => canRun(i, verb)).map((i) => i.id);
    return { approve: idsFor('approve'), deny: idsFor('deny'), merge: idsFor('merge'), dismiss: idsFor('dismiss') };
  }, [selectedItems, canRun]);
  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedIds(new Set());
    setAnchorId(null);
  };
  /** Select mode needs its rows on screen: the sidebar's list, else the in-page one. */
  const showList = () => {
    if (panel) {
      if (!panelShown) sidebar?.setOpen(true);
      return;
    }
    if (focusCards) setView('list');
    setPeekOpen(true);
  };
  const enterSelectMode = () => {
    showList();
    setSelectMode('pointer');
  };
  const toggleSelected = (id: string, range: boolean, via: 'pointer' | 'key') => {
    let next = range
      ? selectRange(selectedIds, selectableIds, anchorId, id)
      : toggleId(selectedIds, id);
    if (next.size > BULK_MAX) {
      // A 51st single toggle changes nothing, the anchor included; a range
      // keeps its first 50.
      if (!range) return;
      next = new Set([...next].slice(0, BULK_MAX));
    }
    setSelectedIds(next);
    setAnchorId(id);
    // The toggled row takes the cursor, so select mode focuses it.
    setFocusedIdx(indexById.get(id) ?? 0);
    if (!selectMode) showList();
    setSelectMode((mode) => mode || via);
  };
  // A segment or filter change drops the selection: a bulk verb never reaches
  // a hidden row. Leaving Needs you leaves select mode.
  const selectionScope = JSON.stringify([segment, query, narrowing]);
  const [selectionScopeSeen, setSelectionScopeSeen] = useState(selectionScope);
  if (selectionScope !== selectionScopeSeen) {
    setSelectionScopeSeen(selectionScope);
    setSelectedIds(new Set());
    setAnchorId(null);
    if (segment !== 'needs_you') setSelectMode(false);
  }

  // Keep the focus cursor in range as the visible list changes.
  const [visibleCountSeen, setVisibleCountSeen] = useState<number | null>(null);
  if (visible.length !== visibleCountSeen) {
    setVisibleCountSeen(visible.length);
    setFocusedIdx((i) => Math.max(0, Math.min(i, visible.length - 1)));
  }

  // Select mode: DOM focus follows the cursor (j/k, a toggled row), so Space
  // and Enter act on the row the user sees, and a pointer entry that
  // unmounts the clicked checkbox keeps focus on its row.
  useEffect(() => {
    if (!selectMode) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-idx="${focusedIdx}"]`)
      ?.focus({ preventScroll: true });
  }, [selectMode, focusedIdx]);

  // Scroll the focused row into view.
  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-idx="${focusedIdx}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [focusedIdx]);

  // Connected mode: reconcile with the server list as it (re)loads. Each
  // reconciliation is also the "settled" signal for a row/modal quick-decide
  // mutation (there's no per-call settle callback threaded through `apply`),
  // so clear the pending marker here rather than leave a button spinning
  // forever if the item already left the list (e.g. a stale poll raced it).
  const [initialItemsSeen, setInitialItemsSeen] = useState(initialItems);
  if (initialItems !== initialItemsSeen) {
    setInitialItemsSeen(initialItems);
    if (initialItems) {
      let next = inFlight ? setStatus(initialItems, inFlight.id, inFlight.status) : initialItems;
      for (const [id, status] of pendingStatusesRef.current) next = setStatus(next, id, status);
      setItems(next);
    }
    if (!inFlight) {
      setPendingId(null);
      setPendingDecision(null);
    }
  }

  // Detect items that arrived since the user last looked → flag them "fresh".
  // The first load of each segment seeds its known set silently (nothing is
  // "new" on open, or on a first visit to a segment).
  // Reads the server list, not the optimistic copy: the copy lags a segment
  // switch by one commit and would seed the new segment with nothing.
  useEffect(() => {
    if (!connected || isLoading || !initialItems) return;
    const ids = initialItems
      .filter((i) => segmentForStatus(i.status) === segment)
      .map((i) => i.id);
    const known = knownIdsRef.current.get(segment);
    knownIdsRef.current.set(segment, new Set(ids));
    if (!known) return;
    const arrived = ids.filter((id) => !known.has(id));
    if (arrived.length > 0) {
      setFreshIds((prev) => {
        const n = new Set(prev);
        for (const id of arrived) n.add(id);
        return n;
      });
    }
  }, [initialItems, connected, segment, isLoading]);

  /** Prototype mode: optimistic change with an Undo affordance in the toast. */
  function commit(next: ReviewItem[], message: string, tone: 'success' | 'info' = 'success') {
    undoRef.current = items;
    setItems(next);
    undoToast(message, {
      duration: UNDO_TOAST_MS,
      icon: tone === 'info' ? toastIcon('info') : toastIcon('success'),
      undoLabel: tI18nComplete.raw('texta8283ade3185'),
      onUndo: () => {
        if (undoRef.current) {
          setItems(undoRef.current);
          undoRef.current = null;
          infoToast(tI18nComplete.raw('text5d561a1e3f17'));
        }
      },
    });
  }

  /**
   * Apply an optimistic change. Connected mode fires the server mutation and
   * lets the refetch reconcile (the action is a real state change, so no local
   * Undo); prototype mode is fully local and undoable.
   */
  function apply(
    next: ReviewItem[],
    message: string,
    tone: 'success' | 'info' = 'success',
    server?: () => unknown,
    optimistic?: { id: string; status: ReviewStatus },
  ) {
    if (!connected) {
      commit(next, message, tone);
      return;
    }
    const before = items;
    // Functional when it is one item's status: verdicts flushed in the same
    // tick (the deck's unmount) must not overwrite each other's update.
    if (optimistic) setItems((current) => setStatus(current, optimistic.id, optimistic.status));
    else setItems(next);
    const result = server?.();
    const announce = () => (tone === 'info' ? infoToast : successToast)(message);
    if (!isPromiseLike(result)) {
      announce();
      return;
    }
    // Wait for the server: no "done" toast before it answers, and a refused
    // verdict puts the item back where it was.
    if (optimistic) {
      setInFlight(optimistic);
      pendingStatusesRef.current.set(optimistic.id, optimistic.status);
    }
    void Promise.resolve(result)
      .then(
        (value) => {
          if (value !== REVIEW_VERDICT_ANNOUNCED) announce();
        },
        // A refused verdict puts back only its own item: other verdicts
        // in flight (the deck sends one per Undo window) keep theirs.
        () =>
          setItems((current) => {
            if (!optimistic) return before;
            const prior = before.find((i) => i.id === optimistic.id);
            return prior ? current.map((i) => (i.id === prior.id ? prior : i)) : current;
          }),
      )
      .finally(() => {
        if (!optimistic) return;
        pendingStatusesRef.current.delete(optimistic.id);
        setInFlight(null);
        setPendingId(null);
        setPendingDecision(null);
      });
  }

  /** Every verdict path checks here first, so a refused verdict never commits. */
  const allowsId = (id: string, verdict: ReviewVerdict) => {
    const item = items.find((i) => i.id === id) ?? sourceItems.find((i) => i.id === id);
    return !!item && verdictAllowed(item, verdict);
  };

  const actions: ReviewActions = {
    resolve: (id, status, message, feedback, reviewed) => {
      const verdict = statusToVerdict(status);
      if (verdict && !allowsId(id, verdict)) return;
      // One verdict per item at a time.
      if (inFlight?.id === id) return;
      if (connected && (status === 'approved' || status === 'rejected')) {
        setPendingId(id);
        setPendingDecision(status === 'approved' ? 'approve' : 'deny');
      }
      apply(
        setStatus(items, id, status),
        message ?? tPage('toast.updated'),
        status === 'rejected' || status === 'changes_requested' ? 'info' : 'success',
        verdict && onAct ? () => onAct(id, verdict, feedback, reviewed) : undefined,
        { id, status },
      );
    },
    decideAction: (itemId, actionId, decision) =>
      setItems(decideApprovalAction(items, itemId, actionId, decision)),
    openSession: onOpenSession,
    recoverChange: onRecoverChange,
    recoveringCrId,
    allows: verdictAllowed,
    connected,
    pendingId,
    pendingDecision,
    reply: onReply ? (item, input) => onReply(item.id, input) : undefined,
    setRisk: onSetRisk ? (item, level) => onSetRisk(item.id, level) : undefined,
    dismissChange: onDismissChange
      ? (item, input) => {
          if (!allowsId(item.id, 'dismiss') || inFlight?.id === item.id) return;
          apply(
            setStatus(items, item.id, 'dismissed'),
            tI18nComplete.raw('text5280b011dd29'),
            'info',
            // The host shows Dismissed with Undo.
            () => Promise.resolve(onDismissChange(item.id, input)).then(() => REVIEW_VERDICT_ANNOUNCED),
            { id: item.id, status: 'dismissed' },
          );
        }
      : undefined,
  };

  const quickPrimary = (item: ReviewItem): boolean => {
    // A change, an approval, a question and an output with versions need their
    // content in view: the key opens them, it never decides them.
    if (item.kind === 'approval' || item.kind === 'decision' || item.kind === 'change' || (item.kind === 'output' && item.detail.work)) {
      setSelectedId(item.id);
      return false;
    }
    if (!verdictAllowed(item, 'approve')) return false;
    apply(
      setStatus(items, item.id, 'approved'),
      tPage('toast.approved'),
      'success',
      onAct ? () => onAct(item.id, 'approve') : undefined,
    );
    return true;
  };

  const quickAskChanges = (item: ReviewItem): boolean => {
    if (item.kind === 'output' && item.detail.work) {
      setSelectedId(item.id);
      return false;
    }
    if (item.kind === 'change' || item.kind === 'output') {
      if (!verdictAllowed(item, 'changes')) return false;
      apply(
        setStatus(items, item.id, 'changes_requested'),
        tPage('toast.sentBack'),
        'info',
        onAct ? () => onAct(item.id, 'changes') : undefined,
      );
      return true;
    }
    setSelectedId(item.id);
    return false;
  };

  /** The `d` key: one item, through the flow its kind has. True once it is decided. */
  const dismissOne = (item: ReviewItem): boolean => {
    if (!allowsId(item.id, 'dismiss')) return false;
    // A change closes through its own flow, which offers Undo (reopen).
    if (connected && crChangeRequestId(item.id) !== null) {
      actions.resolve(item.id, 'dismissed', tI18nComplete.raw('text5280b011dd29'));
      return true;
    }
    // A held call is a live question to an agent, and an output with versions
    // needs the version on screen: neither has a one-key dismiss.
    if (connected && (connectorCallId(item.id) !== null || (item.kind === 'output' && item.detail.work))) {
      setSelectedId(item.id);
      return false;
    }
    apply(
      bulkSetStatus(items, [item.id], 'dismissed'),
      tBulk('dismissed', { count: 1 }),
      'info',
      onBulkAct
        ? () => void Promise.resolve(onBulkAct([item.id], 'dismiss')).catch((e: Error) => errorToast(e.message))
        : undefined,
    );
    return true;
  };

  /** The bar's verb on every selected row that supports it. Native items and
   *  held calls go in one request; changes go one by one through their own flow. */
  const runBulk = async (verb: BulkVerb) => {
    setConfirm((c) => ({ ...c, open: false }));
    const ids = bulkIds[verb];
    if (ids.length === 0) return;
    const changes = connected ? ids.filter((id) => crChangeRequestId(id) !== null) : [];
    const rest = ids.filter((id) => !changes.includes(id));
    setNotes(new Map());
    let before = { done: 0, skipped: 0 };
    if (rest.length > 0) {
      setBulkProgress({
        label: verb === 'merge' ? tRisk('merging', { done: 0, total: rest.length }) : tBulk(BULK_PROGRESS[verb], { count: rest.length }),
        done: 0,
        total: rest.length,
      });
      let results: readonly BulkResult[];
      try {
        results = (await onBulkAct?.(rest, BULK_VERDICT[verb])) ?? rest.map((id) => ({ id, ok: true }));
      } catch (e) {
        setBulkProgress(null);
        errorToast(e instanceof Error ? e.message : String(e));
        return;
      }
      setBulkProgress(null);
      const okIds = new Set(results.filter((r) => r.ok).map((r) => r.id));
      setItems((prev) => bulkSetStatus(prev, okIds, BULK_STATUS[verb]));
      leaveDecided(okIds);
      setSelectedIds((prev) => new Set([...prev].filter((id) => !okIds.has(id))));
      before = { done: okIds.size, skipped: results.length - okIds.size };
      if (changes.length === 0) {
        const message = bulkResultMessage(tBulk, verb, results);
        if (okIds.size === results.length) successToast(message);
        else if (okIds.size > 0) infoToast(message);
        else errorToast(message);
        return;
      }
    }
    // The run shows its own progress and Stop in the toolbar.
    exitSelectMode();
    await runChanges(verb === 'merge' ? 'merge' : 'dismiss', changes, before);
  };
  // Every bulk verb confirms first, listing what it will decide.
  const startBulk = (verb: BulkVerb) => setConfirm({ verb, open: true });

  // ── Keyboard shortcuts ──────────────────────────────────────────────────
  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (e: KeyboardEvent) => {
    const el = document.activeElement;
    if (el?.closest('video, audio, [role="slider"], [role="menu"], [role="grid"]')) return;
    const typing =
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      (el as HTMLElement | null)?.isContentEditable;

    // Every shortcut below is a BARE letter or digit, so a keystroke carrying a
    // command/control/alt modifier is never one of them: it belongs to the
    // browser, the OS, or another surface (⌘K, ⌘J, ⌘A). Not Shift: `?` is Shift+/.
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === '?' && !typing) {
      e.preventDefault();
      setHelpOpen((v) => !v);
      return;
    }
    if (e.key === 'Escape') {
      if (helpOpen) return setHelpOpen(false);
      if (typing) return (el as HTMLElement).blur();
      // A modal closes itself on Escape and marks it handled: only the top
      // layer closes. The page always has an item open: Escape closes nothing
      // here, except over the cards, where it returns to the deck.
      if (openId && !e.defaultPrevented && focusCards) return back();
      if (selectMode && !bulkProgress && !e.defaultPrevented && !hasOpenFloatingLayer()) {
        exitSelectMode();
      }
      return;
    }
    // Help or the bulk confirm owns the keyboard. An open item does not:
    // j/k walk the list beside it.
    if (helpOpen || confirm.open) return;
    if (typing) return; // don't hijack search typing
    if (hasOpenFloatingLayer()) return; // a menu or dialog owns its keys

    if (e.key === '/') {
      // `/` opens the list (if closed) and puts the cursor in its search.
      if (!panel && focusCards) return;
      e.preventDefault();
      if (panel) {
        sidebar?.setOpen(true);
        setSearching(true);
        requestAnimationFrame(() => document.getElementById(REVIEW_PEEK_SEARCH_ID)?.focus());
      } else {
        setPeekOpen(true);
        requestAnimationFrame(() => document.getElementById(REVIEW_PEEK_SEARCH_ID)?.focus());
      }
      return;
    }
    const openItem = selectedItemId
      ? (items.find((i) => i.id === selectedItemId) ?? sourceItems.find((i) => i.id === selectedItemId))
      : undefined;
    // An open ask owns the keys it answers with: Y, N, S, and the digits that
    // pick a question's choice. Every other key still belongs to the list.
    const askOpen = !!selectedAskId || (focusCards && deckTab === 'questions' && !openId);
    if (askOpen && !selectMode) {
      if (['y', 'n', 's'].includes(e.key.toLowerCase())) return;
      const asked = selectedAskId ? sessionAsks.find((ask) => ask.id === selectedAskId) : undefined;
      if (/^[1-9]$/.test(e.key) && (!selectedAskId || asked?.kind === 'question')) return;
    }
    if (openItem && !selectMode && openItem.kind === 'change') {
      const digit = ['1', '2', '3'].indexOf(e.key);
      if (digit >= 0 && digit < changeChoices(openItem).length) {
        e.preventDefault();
        paneRef.current?.choose(digit);
        return;
      }
      const replies = Boolean(onReply) && canReplyOn(openItem);
      if (e.key === 'a' && replies) {
        e.preventDefault();
        paneRef.current?.compose('ask');
        return;
      }
      if (e.key === 'e' && replies && verdictAllowed(openItem, 'changes')) {
        e.preventDefault();
        paneRef.current?.compose('changes');
        return;
      }
      if (e.key === 'm' && openItem.status === 'needs_you' && verdictAllowed(openItem, 'approve')) {
        e.preventDefault();
        paneRef.current?.merge();
        return;
      }
      if (e.key === 'd' && onDismissChange && openItem.status === 'needs_you' && verdictAllowed(openItem, 'dismiss')) {
        e.preventDefault();
        paneRef.current?.dismiss();
        return;
      }
    }
    if (e.key === '1' || e.key === '2' || e.key === '3') {
      switchView(SEGMENTS[Number(e.key) - 1]!);
      return;
    }
    // a/e/d decide the open item whenever one is open, even when a filter
    // hides its row or empties the list: the verdict goes to what the pane
    // shows. Select mode gives them no verb.
    if (openItem && !selectMode && (e.key === 'a' || e.key === 'e' || e.key === 'd')) {
      const decide = e.key === 'a' ? quickPrimary : e.key === 'e' ? quickAskChanges : dismissOne;
      // As after the pane's own buttons: on to the next item.
      if (decide(openItem)) advanceFrom(openItem.id);
      return;
    }
    // The deck owns its keys; the hidden list's cursor must not decide
    // an item the deck does not show.
    if (focusCards) {
      if (openId && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        neighbour(openId, e.key === 'ArrowLeft' ? -1 : 1)?.();
      }
      return;
    }
    if (visible.length === 0) return;
    // j/k/x move from the open row when one is open, else from the cursor's
    // row. Select mode moves the cursor, not the open item: there it wins.
    const openAt = openId && !selectMode ? (indexById.get(openId) ?? -1) : -1;
    const from = openAt >= 0 ? openAt : Math.min(focusedIdx, visible.length - 1);
    const cur = visible[from];
    setKbNav(true);

    // ← → step through open items like ↑ ↓; with nothing open they do nothing.
    const sideways = (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !!openId && !selectMode;
    if (e.key === 'j' || e.key === 'ArrowDown' || e.key === 'k' || e.key === 'ArrowUp' || sideways) {
      e.preventDefault();
      const down = e.key === 'j' || e.key === 'ArrowDown' || e.key === 'ArrowRight';
      const to = down ? Math.min(visible.length - 1, from + 1) : Math.max(0, from - 1);
      setFocusedIdx(to);
      // DOM focus follows the cursor out of the list (a click left it on a
      // row), so a later Enter clicks the row the user sees.
      const active = document.activeElement;
      if (active && listRef.current?.contains(active)) {
        listRef.current
          .querySelector<HTMLElement>(`[data-idx="${to}"] [data-row-open]`)
          ?.focus({ preventScroll: true });
      }
      // With an item open, the pane follows the cursor.
      if (openId && !selectMode && visible[to]) setSelectedId(visible[to].id, 'replace');
    } else if (e.key === 'x') {
      if (cur && selectableIdSet.has(cur.id)) toggleSelected(cur.id, false, 'key');
    } else if (selectMode) {
      // Select mode: a row's Space or Enter toggles it; no verb shortcut fires.
      return;
    } else if (e.key === 'Enter' || e.key === 'o') {
      // Enter on a focused button or link (Approve, an answer, a session
      // link) is that control's click, not "open the focused row".
      if (
        e.defaultPrevented ||
        (e.key === 'Enter' && el instanceof HTMLElement && el.closest('button, a, [role="button"]'))
      ) {
        return;
      }
      e.preventDefault();
      if (cur) setSelectedId(cur.id);
    } else if (cur?.item && !askOpen) {
      // With an ask open, a/e/d never decide a row the pane does not show.
      if (e.key === 'a') quickPrimary(cur.item);
      else if (e.key === 'e') quickAskChanges(cur.item);
      else if (e.key === 'd') dismissOne(cur.item);
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandlerRef.current(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Stable row callbacks so `memo(ReviewListRow)` holds across state updates.
  const openRow = (id: string) => {
    setSelectedId(id);
    // A narrow page shows the list or the item, not both.
    if (!wide && !panel) setPeekOpen(false);
  };
  const rowHandlersRef = useRef({ toggleSelected, onPrefetch, openRow });
  rowHandlersRef.current = { toggleSelected, onPrefetch, openRow };
  const handleRowOpen = useCallback((id: string) => rowHandlersRef.current.openRow(id), []);
  const handleRowToggleSelect = useCallback(
    (id: string, range: boolean) => rowHandlersRef.current.toggleSelected(id, range, 'pointer'),
    [],
  );
  const handleRowIntent = useCallback((row: ReviewRow) => {
    if (row.item) rowHandlersRef.current.onPrefetch?.(row.item);
  }, []);

  // Prefer the optimistic copy (it carries the status you just set); fall
  // back to the server row for the one commit before the copy catches up.
  const selected = selectedItemId
    ? (items.find((i) => i.id === selectedItemId) ??
      sourceItems.find((i) => i.id === selectedItemId) ??
      null)
    : null;

  // Nothing open: open the first row, or the one that took the place of the row
  // that left. A `?id=` the list holds wins; one it does not hold yields.
  const lastIdxRef = useRef(0);
  const openIdx = openId ? indexById.get(openId) : undefined;
  useEffect(() => {
    if (openIdx !== undefined) lastIdxRef.current = openIdx;
  }, [openIdx]);
  const nextOpenId = visible[Math.min(lastIdxRef.current, visible.length - 1)]?.id ?? null;
  useEffect(() => {
    if (!viewRead || focusCards || openId || !listLoaded || !nextOpenId || idParam === nextOpenId) return;
    setSelectedId(nextOpenId, 'replace');
  }, [viewRead, focusCards, openId, listLoaded, nextOpenId, idParam, setSelectedId]);
  // The items opened on this page, newest first: the switcher's Recent.
  const [recent, setRecent] = useState<RecentReviewItem[]>([]);
  if (selected && recent[0]?.id !== selected.id) {
    const entry = {
      id: selected.id,
      title: selected.title,
      number: selected.kind === 'change' ? selected.detail.number : null,
    };
    setRecent((prev) => [entry, ...prev.filter((r) => r.id !== entry.id)].slice(0, 4));
  }
  function switchView(next: ReviewSegment) {
    if (next === segment) return;
    lastIdxRef.current = 0;
    setSegment(next);
    markSeen();
    setSelectedId(null, 'replace');
  }
  // The open item stays while the menu is open: swapping it would remount
  // the bar and close the menu. On close, an open item the filter hides gives
  // way to the first match.
  const settleFilters = () => {
    if (openId && !indexById.has(openId)) {
      setSelectedId(focusCards ? null : (visible[0]?.id ?? null), 'replace');
    }
  };
  const clearFilters = () => setNarrowing(NO_FILTERS);
  // Closing the pane hands focus back to the row it was opened from.
  function back() {
    const closed = openId;
    setSelectedId(null);
    if (!closed) return;
    requestAnimationFrame(() =>
      listRef.current
        ?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(closed)}"] [data-row-open]`)
        ?.focus({ preventScroll: true }),
    );
  }

  /* ── The bar ── */
  const listPaneShown = !panel && !focusCards && peekOpen;
  const listToggle =
    !panel && !focusCards ? <ReviewListToggle open={peekOpen} onToggle={() => setPeekOpen(!peekOpen)} /> : null;
  const toBar = (node: ReactNode) => (barEl ? createPortal(node, barEl) : null);
  // Needs you: Cards or List, the viewer's choice kept in this browser.
  const toggleCards = deckEnabled && segment === 'needs_you' ? () => {
    const next = focusCards ? 'list' : 'cards';
    setView(next);
    // Cards open on the deck, unfiltered by the hidden list's search;
    // the list opens its first item again.
    if (next === 'cards') {
      if (!panel) setQuery('');
      setSelectedId(null, 'replace');
    }
  } : undefined;
  const viewToggle =
    toggleCards ? (
      <Hint label={focusCards ? tDeck('showList') : tDeck('showCards')} side="bottom">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={focusCards ? tDeck('showList') : tDeck('showCards')}
          data-testid="review-view-toggle"
          className="text-muted-foreground hover:text-foreground shrink-0"
          onClick={toggleCards}
        >
          {focusCards ? <Rows className="size-4" /> : <Cards className="size-4" />}
        </Button>
      </Hint>
    ) : null;
  // Outside the scrolling rows, so it shows with the list closed. A run over
  // many changes takes its place: how far it is, and Stop.
  const runStatus = changeRun ? (
    <span className="flex min-w-0 items-center gap-1.5" data-testid="review-run">
      <Loading className="size-3.5 shrink-0" />
      <span role="status" className="text-muted-foreground truncate text-xs tabular-nums">
        {changeRun.verb === 'merge'
          ? tRisk('merging', { done: changeRun.done, total: changeRun.total })
          : tPage('run.dismissing', { done: changeRun.done, total: changeRun.total })}
      </span>
      <Button size="xs" variant="ghost" onClick={() => { stopRunRef.current = true; }}>
        {tRisk('stop')}
      </Button>
    </span>
  ) : null;
  const mergeControl = runStatus ?? (lowRiskCount > 0 ? (
    <span className="flex shrink-0 items-center gap-1.5">
      {panel ? null : (
        <span className="text-muted-foreground hidden text-xs tabular-nums @3xl/inbox:inline">
          {`${tRisk('sectionTitle')} ${lowRiskCount}`}
        </span>
      )}
      <Button
        size="xs"
        variant="secondary"
        data-testid="review-merge-all"
        disabled={query !== deferredQuery || !!mergeConfirm}
        onClick={() => void prepareMerge()}
      >
        {tRisk('mergeAll')}
      </Button>
    </span>
  ) : null);
  const matchCount = filtersActive && !loadMore && !isLoading && !isError ? visible.length : undefined;
  const viewCounts = {
    needs_you: (segment === 'needs_you' ? matchCount : undefined) ?? needsYouTotal ?? (segment === 'needs_you' ? visible.length : undefined),
    waiting: (segment === 'waiting' ? matchCount : undefined) ?? segmentTotals?.waiting,
    done: (segment === 'done' ? matchCount : undefined) ?? segmentTotals?.done,
  };
  const queueMenu = (
    <ReviewFilterMenu
      items={scopeItems}
      filters={narrowing}
      onChange={setNarrowing}
      options={options}
      typeLabels={typeLabels}
      view={panel ? { value: segment, counts: viewCounts, onChange: switchView } : undefined}
      order={order}
      setOrder={setOrder}
      group={grouping}
      setGroup={setGrouping}
      onOpen={() => setMenuOpened(true)}
      onClose={settleFilters}
    />
  );
  // What acts on many rows. One ⋯ per bar: an open change carries these rows in its own.
  const pageMenu: ReviewPageMenuProps = {
    lowRiskCount,
    busy: !!changeRun || !!mergeConfirm,
    onSelect: selectableIds.length > 0 ? enterSelectMode : undefined,
    cards: panel && toggleCards ? { label: focusCards ? tDeck('showList') : tDeck('showCards'), on: focusCards, toggle: toggleCards } : undefined,
    onMergeLowRisk: mergesLowRisk ? (agent) => void prepareMerge(agent) : undefined,
    lowRiskByAgent: easyByAgent,
    onDismissOld: connected && onCloseChange && segment === 'needs_you' ? () => void prepareDismissOld() : undefined,
  };
  // The open item's bar draws its own ⋯ for a change and for an output.
  const itemHasMenu = selected?.kind === 'change' || selected?.kind === 'output';
  const pageMenuInItem = !panel && itemHasMenu && hasPageMenu(pageMenu) ? pageMenu : undefined;
  // With the list in the sidebar its tools are there too, and the bar says only what is open.
  // A run over many changes still shows its Stop when the sidebar is closed.
  const barTools = panel ? (panelShown ? null : runStatus) : (
    <>
      {mergeControl}
      {viewToggle}
      {queueMenu}
      {pageMenuInItem ? null : <ReviewPageMenu {...pageMenu} />}
    </>
  );
  const viewMenu = panel ? null : (
    <ReviewViewMenu
      view={segment}
      onViewChange={switchView}
      counts={viewCounts}
      // Only items this view holds open in place; the open one is not recent.
      recent={recent.filter((r) => r.id !== openId && sourceItems.some((i) => i.id === r.id)).slice(0, 3)}
      onOpenRecent={(id) => setSelectedId(id, 'replace')}
    />
  );
  // Where the open item stands. The server's total, while more pages are to come.
  const openTotal = loadMore ? Math.max(visible.length, filtersActive ? 0 : (viewCounts[segment] ?? 0)) : visible.length;
  const position = panel && openAt !== undefined && !focusCards ? tPage('position', { at: openAt + 1, total: openTotal }) : undefined;

  /* ── The list ── */
  const doneNoteOf = (item: ReviewItem): string | null => {
    if (item.kind === 'change' && item.status === 'approved') {
      return (
        mergeNote(item.detail, (key, values) => tChange(key as never, values as never)) ??
        (item.detail.mergeMode === 'auto'
          ? item.detail.autoMergeAgent
            ? tOutcome('autoMergedBy', { agent: agentDisplayName(item.detail.autoMergeAgent) })
            : tChange('mergedAutomatically')
          : null)
      );
    }
    if (item.kind !== 'output' || !item.detail.work) return null;
    const outcome = item.detail.work.events.findLast((event) => event.kind === 'approve' || event.kind === 'reject');
    if (outcome?.agent_name) {
      return tOutcome(outcome.kind === 'approve' ? 'approvedBy' : 'rejectedBy', { agent: outcome.agent_name });
    }
    // The first version is the item itself; a later one says the work came back.
    return item.detail.work.revision > 1 ? tOutcome('version', { number: item.detail.work.revision }) : null;
  };
  const renderRow = (row: ReviewRow) => {
    const isSelectable = selectableIdSet.has(row.id);
    return (
      <ReviewListRow
        key={row.id}
        row={row}
        idx={indexById.get(row.id) ?? 0}
        mounted={mounted}
        focused={kbNav && indexById.get(row.id) === focusedIdx}
        active={row.id === openId}
        fresh={freshIds.has(row.id)}
        group={grouping}
        calm={!!panel}
        onOpen={handleRowOpen}
        onIntent={onPrefetch ? handleRowIntent : undefined}
        note={notes.get(row.id)}
        doneNote={row.item ? doneNoteOf(row.item) : null}
        hasSelection={!!selectMode || isSelectable}
        selectionChecked={selectedIds.has(row.id)}
        selectionSelecting={!!selectMode}
        selectionDisabled={!isSelectable}
        onToggleSelect={handleRowToggleSelect}
      />
    );
  };

  // Select mode makes each row list a multi-select listbox (trigger-list.tsx).
  const listboxProps = {
    role: selectMode ? 'listbox' : undefined,
    'aria-multiselectable': selectMode ? true : undefined,
  };

  // The Sessions page's Load more, same control and words (`sidebar.*`).
  const loadMoreButton = loadMore ? (
    <div className="flex justify-center py-2">
      <Button variant="outline" disabled={loadMore.isLoading} onClick={loadMore.onLoadMore}>
        {/* A failed page keeps the rows above it; the button is the retry. */}
        {loadMore.isLoading
          ? tSidebar('loadingMore')
          : loadMore.isError
            ? tSidebar('retry')
            : tSidebar('loadMore')}
      </Button>
    </div>
  ) : null;

  const loadFailed = !!isError && segmentRows.length === 0;
  const partialList = incomplete || (!!isError && segmentRows.length > 0);
  const errorState = (
    <ErrorState
      size="sm"
      title={tI18nComplete.raw('text23686ff6ba91')}
      description={tI18nComplete.raw('text481859b689b0')}
      action={
        <Button variant="outline" onClick={onRefresh} disabled={isFetching}>
          {isFetching ? <Loading className="size-3.5 shrink-0" /> : null}
          {tI18nComplete.raw('text942087cc2d41')}
        </Button>
      }
    />
  );
  /** Nothing in this view, in words that are true: filtered, incomplete, more to load, or really empty. */
  const emptyState = filtersActive && !loadMore ? (
    <EmptyState
      media={<EmptyArt icon={Tray} />}
      size="sm"
      title={tPage('filter.emptyTitle')}
      description={tPage('filter.emptyDescription')}
      action={
        <Button variant="outline" size="sm" data-testid="review-filter-empty-clear" onClick={() => { clearFilters(); setQuery(''); }}>
          {tPage('filter.clear')}
        </Button>
      }
    />
  ) : partialList ? (
    <EmptyState
      icon={WarningIcon}
      size="sm"
      title={tPage('incomplete.title')}
      description={tPage('incomplete.description')}
      action={
        <Button variant="outline" size="sm" onClick={onRefresh} disabled={isFetching}>
          {tPage('incomplete.retry')}
        </Button>
      }
    />
  ) : (
    <EmptyState
      media={<EmptyArt icon={Tray} />}
      size="sm"
      title={tPage(`empty.${segment}.title`)}
      description={tPage(`empty.${segment}.description`)}
    />
  );
  const listBody = loadFailed ? (
    errorState
  ) : isLoading && segmentRows.length === 0 ? (
    <ListSkeleton />
  ) : visible.length === 0 ? (
    // More pages exist: offer them, never the empty state (KRTX-1727).
    loadMore ? <div className="pt-4">{loadMoreButton}</div> : (
      <p className="text-muted-foreground px-2 py-6 text-center text-sm">
        {filtersActive ? tPage('filter.emptyTitle') : partialList ? tPage('incomplete.title') : tPage(`empty.${segment}.title`)}
      </p>
    )
  ) : (
    <div
      ref={(el) => {
        listRef.current = el;
      }}
      onPointerMove={() => {
        setKbNav((k) => (k ? false : k));
        markSeen();
      }}
      className={groups ? 'space-y-1' : undefined}
    >
      {groups ? (
        groups.map((group) => {
          const { key } = group;
          const label =
            grouping === 'agent'
              ? key === null ? tPage('noAgent') : agentDisplayName(key)
              : key === null ? tPage('noSession') : (group.title ?? tPage('untitledSession'));
          const foldKey = `${grouping}:${key ?? ''}`;
          // Picking rows, and a search, show every row they reach.
          const folded = folds.has(foldKey) && !selectMode && !filters.query.trim();
          return (
            <section key={key ?? 'none'} aria-label={label} data-testid="review-group">
              <h2 className="group/heading flex h-8 items-center">
                <FoldButton
                  name={label}
                  icon={grouping === 'agent' && key !== null ? <AgentMark slug={key} hint={false} /> : undefined}
                  folded={folded}
                  count={group.rows.length}
                  holdsOpen={group.rows.some((row) => row.id === openId)}
                  tone={segment === 'needs_you' ? BOT_SIGNAL_TONE.needs_you : undefined}
                  onFold={(next) => setFold(foldKey, next)}
                />
                {grouping === 'agent' && key !== null && easyByAgent.has(key) && !selectMode ? (
                  <Hint label={tPage('menu.mergeAgent', { agent: label })} side="bottom">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      data-testid="review-group-merge"
                      aria-label={tPage('menu.mergeAgent', { agent: label })}
                      disabled={!!changeRun || !!mergeConfirm}
                      onClick={() => void prepareMerge(key)}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <GitMergeIcon className="size-3.5" />
                    </Button>
                  </Hint>
                ) : null}
              </h2>
              {folded ? null : <ul {...listboxProps} className={LIST_CLASS}>{group.rows.map(renderRow)}</ul>}
            </section>
          );
        })
      ) : (
        <ul {...listboxProps} className={LIST_CLASS}>{visible.map(renderRow)}</ul>
      )}
      {loadMoreButton}
    </div>
  );
  const searchFor = (next: string) => {
    setQuery(next);
    setFocusedIdx(0);
  };
  const reviewList = (
    <ReviewListPane
      sidebar={!!panel}
      query={query}
      onQueryChange={searchFor}
    >
      {partialList && visible.length > 0 ? (
        <div role="status" className="text-muted-foreground flex items-center justify-between gap-2 px-2.5 pb-1 text-xs">
          <span className="min-w-0 truncate">{tPage('incomplete.title')}</span>
          <Button size="xs" variant="ghost" onClick={onRefresh} disabled={isFetching}>
            {tPage('incomplete.retry')}
          </Button>
        </div>
      ) : null}
      {listBody}
    </ReviewListPane>
  );

  /* ── What is open ── */
  // A linked item (`?id=`) still loading holds the page: the deck waits, hidden and paused.
  const linkPending = !!idParam && !openId && !listLoaded && !isError;
  // Nothing on the pages read so far, and more pages exist: never "caught up".
  // The deck stays mounted behind Load more: a staged verdict keeps its Undo.
  const deckAwaitsPages = visibleItems.length === 0 && !!loadMore;
  const deckReviews = deckTab === 'reviews';
  const deckBody = loadFailed ? (
    errorState
  ) : isLoading && items.length === 0 ? (
    <ListSkeleton />
  ) : (
    <>
      {deckAwaitsPages ? <div className="pt-6">{loadMoreButton}</div> : null}
      <div className={cn('flex min-h-0 flex-1 flex-col', deckAwaitsPages && 'hidden')}>
        <ReviewSwipeDeck
          items={visibleItems}
          sessionLabels={sessionLabels}
          allows={verdictAllowed}
          paused={!!openId || linkPending || deckAwaitsPages || !deckReviews}
          onOpen={(item) => setSelectedId(item.id)}
          onDecide={(item, verdict, feedback, reviewed) =>
            actions.resolve(
              item.id,
              verdict === 'approve'
                ? 'approved'
                : verdict === 'reject'
                  ? 'rejected'
                  : verdict === 'changes'
                    ? 'changes_requested'
                    : 'dismissed',
              undefined,
              feedback,
              reviewed,
            )
          }
        />
      </div>
    </>
  );

  // Until the list and the Cards/List choice settle, the page is loading, not empty.
  const pageLoading =
    !isError &&
    (((isLoading || isFetching) && visible.length === 0) ||
      !listLoaded ||
      !viewRead ||
      // The list opens its first row on the next effect: no empty flash before it.
      (!focusCards && visible.length > 0));
  // The page column fades in once, when the skeleton gives way on the first load.
  const reveal = useLoadReveal(!openId && (pageLoading || linkPending));

  // An approval's shareable Review link: it opens this approval, and grants nothing.
  const copyLink = selected ? <CopyButton code={reviewItemLink(pathname, selected.id)} label={tApprovalWaiting('copyLink')} size="sm" /> : null;
  // A Connector call renders the standalone approve page's panel in the
  // detail pane, so it reads and decides the same way on both surfaces.
  const approval = selected ? reviewApprovalDetails(selected) : null;
  const approvalCall =
    approval && selected?.kind === 'approval' ? selected.detail.actions?.[0] : undefined;
  /** The bar over everything the item's own page does not draw: a call, an ask, a request, nothing open. */
  const plainBar = (title: string | undefined, action?: ReactNode) =>
    toBar(
      <header className={REVIEW_BAR}>
        <SidebarToggle className="ml-0.5 sm:-ml-1.5" />
        {focusCards && openId ? <ClosePaneButton onClick={back} part="back" /> : null}
        <ReviewCrumb inSidebar={!!panel} viewMenu={viewMenu} title={title} />
        {barTools}
        {position && openId ? <ReviewStepper position={position} onPrev={neighbour(openId, -1)} onNext={neighbour(openId, 1)} /> : null}
        {action}
        {focusCards && openId ? (
          <>
            <span aria-hidden className="bg-border mx-1 hidden h-4 w-px @3xl/inbox:block" />
            <ClosePaneButton onClick={back} part="close" />
          </>
        ) : null}
      </header>,
    );
  // What happened to the work and the session it came from: panels beside it, where there is room for one.
  // A question and an approval have their session there too: it opens beside them, never in place of them.
  const openAsk = selectedAskId ? sessionAsks.find((ask) => ask.id === selectedAskId) : undefined;
  const beside = selected
    ? { key: selected.id, sessionId: selected.sessionId ?? null, ...chatAbout(selected) }
    : openAsk
      ? { key: openAsk.id, sessionId: openAsk.surface_session_id, agent: openAsk.agent_name ?? undefined, about: undefined }
      : null;
  const roomForSide = (listPaneShown ? roomForThree : roomForActivity) && !!beside;
  const hasSide = {
    activity: roomForSide && selected?.kind === 'output' && !!selected.detail.work,
    session: roomForSide && connected && !!beside.sessionId && !!onOpenSession,
  };
  const side = sideChoice && hasSide[sideChoice] ? sideChoice : null;
  // Once opened, the chat stays mounted behind the other panel or the closed one: a typed reply is not lost.
  const sideSession = hasSide.session ? (beside?.sessionId ?? null) : null;
  if (side === 'session' && chatOpened !== sideSession) setChatOpened(sideSession);
  const keepsChat = !!sideSession && (side === 'session' || chatOpened === sideSession);
  const sideButtons = hasSide.activity || hasSide.session ? <ReviewSideButtons side={side} has={hasSide} onSide={setSideChoice} /> : undefined;
  // Beside the item where there is room; a narrow page goes to the session.
  const showSession = (sessionId: string) => (sideSession === sessionId ? setSideChoice('session') : onOpenSession?.(sessionId));
  const detail = selected ? (
    approval ? (
      <div className="flex min-h-full flex-col">
        {plainBar(selected.title, <>{copyLink}{sideButtons}</>)}
        <div className="flex flex-1 items-start justify-center px-6 py-8">
          <ApprovalDecisionPane
            key={selected.id}
            details={approval}
            previewAuthorized={approvalCall?.previewAuthorized !== false}
            resolvers={approvalCall?.resolvers}
            {...reviewApprovalAsker(selected, sessionLabels)}
            busyDecision={pendingId === selected.id ? pendingDecision : null}
            onDecision={
              // Only the viewer the API lets decide this call gets the decision.
              connected && verdictAllowed(selected, 'approve')
                ? (decision, note) => {
                    actions.resolve(
                      selected.id,
                      decision === 'approve' ? 'approved' : 'rejected',
                      decision === 'approve'
                        ? tI18nComplete.raw('text0674d4a026cb')
                        : tI18nComplete.raw('text4341be8eb7f0'),
                      note,
                    );
                    advanceFrom(selected.id);
                  }
                : undefined
            }
            onOpenSession={
              selected.sessionId && onOpenSession
                ? () => showSession(selected.sessionId!)
                : undefined
            }
          />
        </div>
      </div>
    ) : (
      <ReviewDetail
        key={selected.id}
        item={selected}
        sessionTitle={selected.sessionId ? labelFor(selected.sessionId) : undefined}
        actions={actions}
        onBack={back}
        onResolved={() => advanceFrom(selected.id)}
        paneRef={paneRef}
        onPrev={neighbour(selected.id, -1)}
        onNext={neighbour(selected.id, 1)}
        lead={!listPaneShown ? listToggle : undefined}
        stepper={!focusCards}
        inSidebar={!!panel}
        position={position}
        viewMenu={viewMenu}
        tools={barTools}
        pageMenu={pageMenuInItem}
        barTarget={barEl}
        activityTarget={!hasSide.activity ? undefined : side === 'activity' ? activityEl : null}
        sideTools={sideButtons}
        closable={focusCards}
      />
    )
  ) : selectedRequest ? (
    <div className="mx-auto w-full max-w-2xl px-6 py-8">{renderAccessRequest?.(selectedRequest.id)}</div>
  ) : linkPending || pageLoading ? (
    // A `?id=` we cannot resolve yet, or the first load: the item's own frame.
    <ReviewPageSkeleton inSidebar={!!panel} />
  ) : (
    <div className="flex min-h-full flex-1 items-center justify-center px-6 py-8">
      {loadFailed ? errorState : loadMore && visible.length === 0 ? loadMoreButton : emptyState}
    </div>
  );
  // The cards where the open item would be. They stay mounted (paused, hidden)
  // while a card is open, so a staged verdict keeps its Undo window.
  const deckMounted = focusCards && listLoaded;
  // Nothing to deal: the empty state shows, and the deck stays mounted behind it.
  const deckEmpty = focusCards && visible.length === 0 && !isLoading && !isError && !loadMore;
  const deckShown = deckMounted && !openId && !linkPending && !deckEmpty;
  const askShown = !!selectedAskId || (deckShown && !deckReviews);
  const barTitle = selectedAskId
    ? sessionAsks.find((ask) => ask.id === selectedAskId)?.title
    : selectedRequest?.title;

  /* ── Bulk: the bar and what it asks before it runs ── */
  const bulkActions: SelectionBarAction[] = BULK_VERBS.filter(
    // Only the verbs the selected rows can take (with none selected, the rows on screen): any other is noise.
    (verb) =>
      selectedItems.length > 0
        ? bulkIds[verb].length > 0
        : visibleItems.some((i) => selectableIdSet.has(i.id) && canRun(i, verb)),
  ).map((verb) => ({
    id: verb,
    label: tBulk(verb),
    ...(verb === 'deny' || verb === 'dismiss' ? { tone: 'destructive' as const } : {}),
    disabled: bulkIds[verb].length === 0 || !!changeRun,
    onSelect: () => startBulk(verb),
  }));
  const confirmCount = bulkIds[confirm.verb].length;
  // Every item the verb will decide. Built only while the confirm dialog is open.
  const confirmList = confirm.open ? (() => {
    const confirmIds = new Set(bulkIds[confirm.verb]);
    return (
      <ul className="border-border divide-border max-h-72 w-full min-w-0 divide-y overflow-y-auto rounded-lg border">
        {selectedItems
          .filter((i) => confirmIds.has(i.id))
          .map((i) => {
            const risk = RISK_BADGE[i.risk];
            // The arguments, as the approval modal reads them: the content
            // Kortix resolved, else the call's own preview.
            const details = reviewApprovalDetails(i);
            const args = reviewArgsSummary(details?.resolved_preview, details?.args_preview);
            const who = details ? approvalIdentity(details) : null;
            return (
              <li key={i.id} className="flex min-w-0 items-center gap-3 px-3 py-2.5">
                {who ? <ConnectorAppMark name={who.connector ?? i.title} slug={who.slug} iconUrl={who.iconUrl} size="md" /> : null}
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-foreground truncate text-sm leading-5">
                    {who?.connector && who.action ? `${who.connector} · ${who.action}` : i.title}
                  </span>
                  {args ? <span className="text-muted-foreground truncate text-xs leading-4">{args}</span> : null}
                </span>
                {i.risk === 'medium' || i.risk === 'high' ? (
                  <Badge variant={risk.variant} className="shrink-0">
                    {tBulk(risk.key)}
                  </Badge>
                ) : null}
              </li>
            );
          })}
      </ul>
    );
  })() : null;
  const withList = (text: string) => (
    <div className="space-y-3">
      <p>{text}</p>
      {confirmList}
    </div>
  );
  const confirmCopy = {
    approve: {
      title: tBulk('approveTitle', { count: confirmCount }),
      confirm: tBulk('approveConfirm', { count: confirmCount }),
      description: tBulk('approveDescription'),
    },
    deny: {
      title: tBulk('denyTitle', { count: confirmCount }),
      confirm: tBulk('denyConfirm', { count: confirmCount }),
      description: tBulk('denyDescription'),
    },
    merge: {
      title: tRisk('confirmTitle', { count: confirmCount }),
      confirm: tRisk('confirmAction', { count: confirmCount }),
      description: tRisk('confirmDescription'),
    },
    dismiss: {
      title: tBulk('dismissTitle', { count: confirmCount }),
      confirm: tBulk('dismissConfirm', { count: confirmCount }),
      description: tBulk('dismissDescription', { count: confirmCount }),
    },
  }[confirm.verb];
  const mergeRows = mergeConfirm?.rows;
  const mergeCount = mergeRows?.length ?? (mergeConfirm?.agent !== undefined ? (easyByAgent.get(mergeConfirm.agent) ?? 0) : lowRiskCount);

  const column = (
    <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', reveal)}>
      {selected ? null : plainBar(barTitle ?? (panel ? tPage(`view.${segment}`) : undefined), sideButtons)}
      {deckShown && asksShown ? (
        <div className="flex shrink-0 justify-center px-6 pt-4">
          <Tabs value={deckTab} onValueChange={(value) => setDeckTab(value as 'reviews' | 'questions')}>
            <TabsList variant="secondary" size="xs">
              <TabsTrigger value="reviews" className={ACTIVE_TAB}>{tDeck('reviews')}{visibleItems.length > 0 ? <CountBadge count={visibleItems.length} /> : null}</TabsTrigger>
              <TabsTrigger value="questions" className={ACTIVE_TAB}>{tDeck('questions')}<CountBadge count={visible.length - visibleItems.length} /></TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
      ) : null}
      {needsYouDeck ? (
        // Never unmounted while the page is open: a staged answer keeps its Undo window.
        <div className={cn('min-h-0 flex-1 flex-col overflow-y-auto', askShown ? 'flex' : 'hidden')} data-testid="review-ask-pane">
          <div className="mx-auto flex min-h-full w-full max-w-2xl flex-col justify-center gap-6 px-6 py-8">
            {askShown && !selectedAskId && accessRequests.length > 0 ? renderAccessRequest?.(null) : null}
            {needsYouDeck({
              paused: !askShown,
              keysOff: !!selectMode,
              visibleAskIds,
              selectedAskId,
              onClearSelection: selectedAskId ? () => advanceFrom(selectedAskId) : undefined,
              onOpenSession: showSession,
            })}
          </div>
        </div>
      ) : null}
      {deckMounted ? (
        <div className={cn('min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto', deckShown && deckReviews ? 'flex' : 'hidden')}>
          <div className="mx-auto flex min-h-full w-full max-w-2xl flex-col px-6 py-8">
            {deckBody}
            {/* A failed next-page read stops the automatic paging: offer Retry under the deck. */}
            {visibleItems.length > 0 && loadMore?.isError ? loadMoreButton : null}
          </div>
        </div>
      ) : null}
      {askShown || deckShown ? null : (
        // Keyed by the open item: each one opens scrolled to its top.
        <div key={openId ?? 'none'} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {detail}
        </div>
      )}
    </div>
  );

  // Below `@3xl` the open list stands alone; the item stays mounted behind it.
  const listAlone = listPaneShown && !wide;
  const split = listPaneShown && wide;
  const selectionBar = selectMode && segment === 'needs_you' ? (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-10 flex justify-center px-4" data-testid="review-selection-bar">
      <div className="pointer-events-auto w-full max-w-xl">
        <SelectionBar
          selectedCount={selectedItems.length}
          allSelected={
            selectableIds.length > 0 &&
            selectedItems.length >= Math.min(BULK_MAX, selectableIds.length)
          }
          canSelectAll={selectableIds.length > 0}
          onSelectAll={() => setSelectedIds(new Set(selectableIds.slice(0, BULK_MAX)))}
          onClear={() => setSelectedIds(new Set())}
          onExit={exitSelectMode}
          actions={bulkActions}
          progress={bulkProgress}
          animateIn={selectMode !== 'key'}
          note={
            selectedItems.length >= BULK_MAX && selectableIds.length > BULK_MAX
              ? tBulk('limitNote', { count: BULK_MAX })
              : undefined
          }
        />
      </div>
    </div>
  ) : null;

  return (
    <div
      ref={rootRef}
      className={cn(
        '@container/inbox relative flex h-full min-h-0 flex-col',
        // The selection bar stands where the open item's own actions do.
        selectMode && '[&_[data-testid=action-pill]]:hidden',
      )}
    >
      {panel && createPortal(reviewList, panel)}
      {panelTools && createPortal(
        <ReviewSidebarTools
          // Needs you is the home view: only another one is named.
          view={segment === 'needs_you' ? null : tPage(`view.${segment}`)}
          query={query}
          onQueryChange={searchFor}
          searching={searching || !!query}
          onSearchingChange={setSearching}
        >
          {mergeControl}
          {queueMenu}
          <ReviewPageMenu {...pageMenu} />
        </ReviewSidebarTools>,
        panelTools,
      )}
      {/* The bar on top, full width; below it the list and the open item. */}
      <div ref={setBarEl} className="shrink-0" />
      <div className="relative flex min-h-0 flex-1">
        {listToggle && (listPaneShown || !selected || approval) ? <div className="absolute top-2.5 left-2.5 z-20">{listToggle}</div> : null}
        {listAlone ? <div className="min-h-0 min-w-0 flex-1">{reviewList}</div> : null}
        {/* The item keeps one place in the tree whatever the list does: a remount
            would drop a typed note and send a staged answer before its Undo window. */}
        <div className={cn('min-h-0 min-w-0 flex-1', listAlone ? 'hidden' : 'flex')}>
          <ResizablePanelGroup direction="horizontal" autoSaveId="kortix:review-list-split" className="min-h-0 flex-1">
            {split ? (
              <ResizablePanel id="review-list" order={1} minSize={18} maxSize={45} defaultSize={28} className="flex min-w-0 flex-col">
                {reviewList}
              </ResizablePanel>
            ) : null}
            {split ? <ResizableHandle className="w-0 border-l after:absolute after:inset-y-0 after:-left-1.5 after:w-3" /> : null}
            <ResizablePanel id="review-main" order={2} minSize={40} className="relative flex min-w-0 flex-col">
              {column}
              {listAlone ? null : selectionBar}
            </ResizablePanel>
            {beside && (side || keepsChat) ? (
              <>
                <ResizableHandle className={cn('w-0 border-l after:absolute after:inset-y-0 after:-left-1.5 after:w-3', !side && 'hidden')} />
                <ResizablePanel id="review-side" order={3} minSize={26} maxSize={50} defaultSize={32} className={cn('flex min-w-0 flex-col', !side && 'hidden')} data-testid="review-side-pane">
                  {side === 'activity' ? <ActivitySide key={beside.key} target={setActivityEl} /> : null}
                  {keepsChat ? (
                    <div hidden={side !== 'session'} className="h-full">
                      <Suspense fallback={<Loading />}>
                        <ReviewChat key={sideSession} projectId={projectId} sessionId={sideSession} agent={beside.agent} about={beside.about} onHide={() => setSideChoice(null)} />
                      </Suspense>
                    </div>
                  ) : null}
                </ResizablePanel>
              </>
            ) : null}
          </ResizablePanelGroup>
        </div>
      </div>

      {listAlone ? selectionBar : null}

      <ConfirmDialog
        open={confirm.open}
        onOpenChange={(open) => setConfirm((c) => ({ ...c, open }))}
        title={confirmCopy.title}
        description={withList(confirmCopy.description)}
        confirmLabel={confirmCopy.confirm}
        confirmVariant={confirm.verb === 'approve' || confirm.verb === 'merge' ? 'default' : 'destructive'}
        onConfirm={() => void runBulk(confirm.verb)}
      />

      <ConfirmDialog
        open={!!mergeConfirm}
        onOpenChange={(open) => { if (!open) setMergeConfirm(null); }}
        confirmDisabled={!mergeRows?.length}
        title={tRisk('confirmTitle', { count: mergeCount })}
        description={
          mergeRows ? (
            <div className="space-y-3">
              <p>{tRisk('confirmDescription')}</p>
              {mergeConfirm?.agent !== undefined ? <p>{tPage('menu.fromAgent', { agent: agentDisplayName(mergeConfirm.agent) })}</p> : null}
              <ReviewTitleList rows={mergeRows.map((row) => ({ id: row.id, title: row.title, number: changeNumber(row) }))} />
              {mergeConfirm?.partial != null ? <p className="text-xs">{tPage('partial', { count: mergeConfirm.partial })}</p> : null}
            </div>
          ) : (
            <Loading className="size-4" />
          )
        }
        confirmLabel={tRisk('confirmAction', { count: mergeCount })}
        confirmVariant="default"
        onConfirm={() => {
          const ids = mergeRows?.map((row) => row.id) ?? [];
          setMergeConfirm(null);
          void runChanges('merge', ids);
        }}
      />

      <DismissOldDialog
        open={oldChanges.open}
        onOpenChange={(open) => setOldChanges((current) => ({ ...current, open }))}
        rows={oldChanges.rows}
        auto={autoDismiss}
        partial={oldChanges.partial}
        filtered={filtersActive}
        onConfirm={(ids) => {
          setOldChanges((current) => ({ ...current, open: false }));
          void runChanges('dismiss', ids);
        }}
      />

      <KeyboardHelp open={helpOpen} onClose={() => setHelpOpen(false)} />
    </div>
  );
}
