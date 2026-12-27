/**
 * The activity sheet — what a burst's summary row, and a settled turn's
 * "Worked for" row, open on mobile. The transcript never expands reasoning or
 * tool steps inline: this sheet is the one place they show.
 *
 * A content-sized `KortixBottomSheetModal`: as tall as its timeline, up to the
 * full height, the timeline starting right under the title row. The timeline
 * (`activitySheetEntries`) is one step per row: a small filled dot in a fixed
 * left column, the step's text to its right, and a hairline joining one dot to
 * the next in the gap between them. No icon tiles, no cards. A running step's
 * dot is the foreground colour and its text shimmers; with parallel calls
 * only the last running one sweeps, the others hold still. A failed step's dot
 * is destructive and its error is a muted second line. Thinking never shows.
 * Tapping a tool step with a body pushes its detail inside the same sheet;
 * Back returns to the list.
 *
 * The title row is the sheet's own (`title`): close at the far left, the
 * title centred ("Activity", or the "Worked for" row's words). In a detail,
 * Back takes the close button's slot.
 *
 * `ActivitySheetHost` is mounted once by the transcript screen and renders the
 * sheet from `useActivitySheetStore`. The owning burst row keeps the store's
 * view live, and the sheet outlives the row (a re-keyed, bare, or unmounted
 * burst leaves the last view on screen). The sheet steps aside for a pending
 * permission prompt on one of its calls and for any tab navigation.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BackHandler, Pressable, View } from 'react-native';
import Animated from 'react-native-reanimated';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { Text } from '@/components/ui/text';
import { KortixBottomSheetModal, useContentSheetBottomInset } from '@/components/kortix/sheet';
import { POP_IN, PUSH_IN, SheetBackButton } from '@/components/kortix/sheet-push';
import { LoopMotionContext, TextShimmer } from '@/components/kortix/text-shimmer';
import { CodeBlockFullHeightContext } from '@/components/markdown/code-block';
import { MarkdownActionsProvider, type MarkdownActions } from '@/components/markdown/inline-code';
import { usePendingPermissions } from '@/lib/session/session-store';
import { activitySheetEntries, burstHasPendingPermission, type ActivitySheetEntry } from '@/lib/session/activity-sheet';
import { useActivitySheetStore } from '@/lib/session/activity-sheet-store';
import { useTabStore } from '@/stores/tab-store';
import { ToolPartRenderer } from '@/components/session/tool/tool-part-renderer';
import '@/components/session/tool/tools/register';
import { TURN_TYPE, useTurnPalette } from '@/components/session/tool/shared/styles';
import { ToolDetailContext } from '@/components/session/tool/shared/surface';
import {
  ConnectorHandoffContext,
  type ConnectorHandoffApi,
  type ConnectorHandoffRequest,
} from '@/components/session/tool/shared/connector-handoff-context';
import type { ActivityContextValue } from '@/lib/session/activity-sheet-store';

/**
 * Lengths in pt, measured on the reference timeline (1206px @3x): dot centre
 * 36pt from the sheet edge, text from 66pt, 26pt line pitch, ~30pt between
 * steps, the hairline clear of each dot.
 */
const SHEET = {
  // Content: the title row's 16pt edge; 12pt under the title row; 24pt above the home indicator.
  padX: 16,
  padTop: 12,
  padBottom: 24,
  // Dot column: 40pt wide, the 8pt dot centred in it (centre at 16 + 20 = 36pt).
  column: 40,
  dot: 8,
  // Column to text 10pt (text starts at 66pt); 28pt between steps.
  textGap: 10,
  entryGap: 28,
  // Hairline clearance from each dot's edge.
  railGap: 12,
} as const;

/** The dot sits centred on the step's first line. */
const DOT_TOP = (TURN_TYPE.sheetStep.lineHeight - SHEET.dot) / 2;

// ─── Timeline ────────────────────────────────────────────────────────────────

function EntryDot({ entry }: { entry: ActivitySheetEntry }) {
  const palette = useTurnPalette();
  const color = entry.failed ? palette.destructive : entry.running ? palette.foreground : palette.mutedForeground;
  return (
    <View
      style={{
        width: SHEET.column,
        height: TURN_TYPE.sheetStep.lineHeight,
        alignItems: 'center',
        paddingTop: DOT_TOP,
      }}
    >
      <View style={{ width: SHEET.dot, height: SHEET.dot, borderRadius: SHEET.dot / 2, backgroundColor: color }} />
    </View>
  );
}

function EntryTitle({ entry }: { entry: ActivitySheetEntry }) {
  const palette = useTurnPalette();
  // A tool step is one label, two lines at most; interim text reads in full.
  const lines = entry.kind === 'tool' ? 2 : undefined;
  if (entry.running) {
    return (
      <TextShimmer tone="default" style={TURN_TYPE.sheetStep} numberOfLines={lines}>
        {entry.title}
      </TextShimmer>
    );
  }
  return (
    <Text numberOfLines={lines} style={[TURN_TYPE.sheetStep, { color: palette.foreground }]}>
      {entry.title}
    </Text>
  );
}

function TimelineEntry({
  entry,
  last,
  onOpen,
}: {
  entry: ActivitySheetEntry;
  last: boolean;
  onOpen: (key: string) => void;
}) {
  const palette = useTurnPalette();
  // The row layout lives on a plain View. NativeWind's css-interop drops a
  // function `style` on `Pressable`, which stacked the marker above the title
  // and ran the rail through the text; press feedback is an `active:` class.
  return (
    <Pressable
      accessibilityRole={entry.openable ? 'button' : undefined}
      accessibilityHint={entry.openable ? 'Opens the details' : undefined}
      accessibilityLabel={entry.failed ? `${entry.title}, failed${entry.error ? `: ${entry.error}` : ''}` : undefined}
      disabled={!entry.openable}
      onPress={() => onOpen(entry.key)}
      className="active:opacity-60"
    >
      <View style={{ flexDirection: 'row', gap: SHEET.textGap, paddingBottom: last ? 0 : SHEET.entryGap }}>
        <EntryDot entry={entry} />
        {last ? null : (
          // From under this dot to above the next one, in the gap between steps.
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: (SHEET.column - 1) / 2,
              width: 1,
              top: DOT_TOP + SHEET.dot + SHEET.railGap,
              bottom: SHEET.railGap - DOT_TOP,
              backgroundColor: palette.border,
            }}
          />
        )}
        <View style={{ flex: 1, minWidth: 0 }}>
          <EntryTitle entry={entry} />
          {entry.failed && entry.error ? (
            <Text numberOfLines={2} style={[TURN_TYPE.sheetStepNote, { color: palette.mutedForeground }]}>
              {entry.error}
            </Text>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

// ─── Detail ──────────────────────────────────────────────────────────────────

function EntryDetail({ entry, context }: { entry: ActivitySheetEntry; context: ActivityContextValue }) {
  if (entry.block?.type !== 'tool_call') return null;
  return (
    <ToolDetailContext.Provider value="body">
      <ToolPartRenderer
        call={entry.block}
        sessionId={context.sessionId}
        turnLive={context.turnLive}
        onPermissionReply={context.onPermissionReply}
      />
    </ToolDetailContext.Provider>
  );
}

// ─── Sheet ───────────────────────────────────────────────────────────────────

interface ActivitySheetProps {
  entries: ReadonlyArray<ActivitySheetEntry>;
  /** "Activity" for a burst, the row's words ("Worked for 2m 14s") for a settled turn. */
  title: string;
  /**
   * The burst's session, liveness, and permission replies, plus the screen's
   * markdown actions. Passed as props: gorhom renders the sheet in its portal
   * host, outside the transcript's providers.
   */
  context: ActivityContextValue;
  markdownActions?: MarkdownActions;
  /**
   * The transcript's connector hand-off (COR-158). A connector call that asks
   * for a connect renders as its own transcript row (`standaloneCallIdsFor`),
   * so this is a guard: a Connect tapped in here first dismisses this sheet,
   * and the auth sheet opens only once this one is gone — never two overlays.
   */
  connectorHandoff?: ConnectorHandoffApi | null;
  /** Dismiss now, animated (a permission prompt needs the screen). */
  dismissRequested: boolean;
  onDismiss: () => void;
}

function ActivitySheetImpl({
  entries,
  title,
  context,
  markdownActions,
  connectorHandoff,
  dismissRequested,
  onDismiss,
}: ActivitySheetProps) {
  const ref = useRef<BottomSheetModal>(null);
  // A Connect tapped inside this sheet: held until the sheet has dismissed.
  const pendingConnectRef = useRef<ConnectorHandoffRequest | null>(null);
  const handoffValue = useMemo<ConnectorHandoffApi | null>(
    () =>
      connectorHandoff
        ? {
            projectId: connectorHandoff.projectId,
            requestConnect: (request) => {
              pendingConnectRef.current = request;
              ref.current?.dismiss();
            },
          }
        : null,
    [connectorHandoff],
  );
  const handleDismiss = useCallback(() => {
    onDismiss();
    const request = pendingConnectRef.current;
    pendingConnectRef.current = null;
    if (request) connectorHandoff?.requestConnect(request);
  }, [onDismiss, connectorHandoff]);
  const bottomInset = useContentSheetBottomInset();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // The list animates only when it comes back from a detail, never on open.
  const [returning, setReturning] = useState(false);

  useEffect(() => {
    ref.current?.present();
  }, []);

  useEffect(() => {
    if (dismissRequested) ref.current?.dismiss();
  }, [dismissRequested]);

  const close = useCallback(() => ref.current?.dismiss(), []);
  const open = useCallback((key: string) => setSelectedKey(key), []);
  const back = useCallback(() => {
    setReturning(true);
    setSelectedKey(null);
  }, []);

  // Android back: the first press leaves the detail, the next closes the sheet.
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (selectedKey) back();
      else close();
      return true;
    });
    return () => subscription.remove();
  }, [selectedKey, back, close]);

  const selected = selectedKey ? entries.find((entry) => entry.key === selectedKey) : undefined;
  const lastRunning = entries.map((entry) => entry.running).lastIndexOf(true);
  const contentStyle = {
    paddingHorizontal: SHEET.padX,
    paddingTop: SHEET.padTop,
    paddingBottom: bottomInset + SHEET.padBottom,
  };

  return (
    <KortixBottomSheetModal
      ref={ref}
      // Content-sized up to the full height: the sheet ends where the timeline ends.
      enableDynamicSizing
      enablePanDownToClose
      title={selected ? selected.title : title}
      titleLeading={selected ? <SheetBackButton onPress={back} /> : undefined}
      onDismiss={handleDismiss}
    >
      <ConnectorHandoffContext.Provider value={handoffValue}>
      <MarkdownActionsProvider value={markdownActions ?? NO_MARKDOWN_ACTIONS}>
        {/* One scrollable child: dynamic sizing needs it. */}
        <SheetScrollView contentContainerStyle={contentStyle} showsVerticalScrollIndicator={false}>
          {selected ? (
            <Animated.View key={selected.key} entering={PUSH_IN}>
              <CodeBlockFullHeightContext.Provider value>
                <EntryDetail entry={selected} context={context} />
              </CodeBlockFullHeightContext.Provider>
            </Animated.View>
          ) : (
            <Animated.View key="list" entering={returning ? POP_IN : undefined}>
              {entries.map((entry, index) => (
                // Parallel calls run together: only the last running entry sweeps.
                <LoopMotionContext.Provider key={entry.key} value={index === lastRunning}>
                  <TimelineEntry entry={entry} last={index === entries.length - 1} onOpen={open} />
                </LoopMotionContext.Provider>
              ))}
            </Animated.View>
          )}
        </SheetScrollView>
      </MarkdownActionsProvider>
      </ConnectorHandoffContext.Provider>
    </KortixBottomSheetModal>
  );
}

const NO_MARKDOWN_ACTIONS: MarkdownActions = {};

const ActivitySheet = memo(ActivitySheetImpl);

// ─── Host ────────────────────────────────────────────────────────────────────


/**
 * Mount once per transcript screen, next to `ToolFilePreviewHost`. It shows the
 * sheet only for its own session, so two mounted transcripts never both
 * present it. Without a host the summary row opens nothing.
 */
export function ActivitySheetHost({
  sessionId: hostSessionId,
  markdownActions,
  connectorHandoff,
}: {
  sessionId: string;
  markdownActions?: MarkdownActions;
  /** The transcript's connector hand-off; see `ActivitySheetProps`. */
  connectorHandoff?: ConnectorHandoffApi | null;
}) {
  const store = useActivitySheetStore((state) => state.sheet);
  const sheet = store?.context.sessionId === hostSessionId ? store : null;
  const closeSheet = useActivitySheetStore((state) => state.close);
  const sessionId = sheet?.context.sessionId;
  const permissions = usePendingPermissions(sessionId);
  const view = sheet?.view;
  const entries = useMemo(() => (view ? activitySheetEntries(view) : []), [view]);

  // Navigating to another tab or page leaves the transcript: the sheet goes with it.
  useEffect(
    () =>
      useTabStore.subscribe((state, previous) => {
        if (state.activeSessionId !== previous.activeSessionId || state.activePageId !== previous.activePageId) {
          closeSheet();
        }
      }),
    [closeSheet],
  );

  // The host outlives every burst; the sheet never outlives the host.
  useEffect(
    () => () => {
      if (useActivitySheetStore.getState().sheet?.context.sessionId === hostSessionId) closeSheet();
    },
    [closeSheet, hostSessionId],
  );

  if (!sheet) return null;
  return (
    <ActivitySheet
      entries={entries}
      title={sheet.title ?? 'Activity'}
      context={sheet.context}
      markdownActions={markdownActions}
      connectorHandoff={connectorHandoff}
      dismissRequested={burstHasPendingPermission(sheet.callIds, permissions)}
      onDismiss={closeSheet}
    />
  );
}
