/**
 * SessionChangeRequestSheets — the change requests of one session, in a bottom
 * sheet (Jay, 2026-12-24: never a row above the chat input). Opened by the
 * header's `SessionChangeRequestsButton`.
 *
 * The list: what waits on the viewer in the first card, the rest in a second, in
 * the thread card's rows (`SessionChangeRequests`): each names its state. A row closes the list, then opens the review sheet
 * (`ReviewDetailSheet`: Merge, Request changes, Dismiss), whose Back returns to
 * the list: never two overlays. A session with one request has nothing to
 * choose from, so the button opens that request's review at once.
 *
 * A card in the thread opens the same review sheet, without Back.
 */
import * as React from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { KortixBottomSheetModal, useCloseThen, useSheetHandle, type SheetRef } from '@/components/kortix/sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { ReviewDetailSheet, type ReviewDetailSheetRef } from '@/components/review/ReviewDetailSheet';
import { summarizeSessionChanges, type ChangeItem } from '@/lib/session/session-change-requests';

import { SessionChangeRequests } from './SessionChangeRequests';
import { SessionChangeRequestsContext, type SessionChangeRequestsValue } from './session-change-requests-context';

export interface SessionChangeRequestSheetsRef {
  /** The header button: the list, or the one request's review. */
  open: () => void;
  /** A card in the thread: that request's review. */
  openRequest: (id: string) => void;
}

interface SessionChangeRequestSheetsProps {
  projectId: string;
  /** Read live, so a merge made elsewhere updates the open sheet. */
  items: readonly ChangeItem[];
}

export const SessionChangeRequestSheets = React.forwardRef<
  SessionChangeRequestSheetsRef,
  SessionChangeRequestSheetsProps
>(function SessionChangeRequestSheets({ projectId, items }, ref) {
  const listRef = React.useRef<SheetRef>(null);
  const reviewRef = React.useRef<ReviewDetailSheetRef>(null);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [fromList, setFromList] = React.useState(false);
  const backToListRef = React.useRef(false);
  const selected = items.find((item) => item.id === selectedId) ?? null;

  const review = React.useCallback((id: string, viaList: boolean) => {
    setSelectedId(id);
    setFromList(viaList);
    reviewRef.current?.open();
  }, []);
  const reviewFromList = React.useCallback((id: string) => review(id, true), [review]);

  React.useImperativeHandle(
    ref,
    () => ({
      open: () => (items.length === 1 ? review(items[0].id, false) : listRef.current?.open()),
      openRequest: (id) => review(id, false),
    }),
    [items, review],
  );

  return (
    <>
      <ChangeRequestListSheet ref={listRef} items={items} onOpen={reviewFromList} />
      <ReviewDetailSheet
        ref={reviewRef}
        projectId={projectId}
        item={selected}
        onBack={
          fromList
            ? () => {
                backToListRef.current = true;
                reviewRef.current?.close();
              }
            : undefined
        }
        onDismiss={() => {
          if (!backToListRef.current) return;
          backToListRef.current = false;
          listRef.current?.open();
        }}
      />
    </>
  );
});

interface ChangeRequestListSheetProps {
  items: readonly ChangeItem[];
  /** Runs once the list has closed. */
  onOpen: (id: string) => void;
}

const ChangeRequestListSheet = React.forwardRef<SheetRef, ChangeRequestListSheetProps>(
  function ChangeRequestListSheet({ items, onOpen }, ref) {
    const { t } = useTranslation();
    const insets = useSafeAreaInsets();
    const { deferAfterClose, takeAfterClose, clearAfterClose } = useCloseThen();
    const modalRef = useSheetHandle(ref, clearAfterClose);
    const requests = React.useContext(SessionChangeRequestsContext);
    const summary = summarizeSessionChanges(items, requests?.recordOf);

    const closeThen = React.useCallback(
      (next: () => void) => {
        deferAfterClose(next);
        modalRef.current?.dismiss();
      },
      [deferAfterClose, modalRef],
    );
    const openRow = React.useCallback((id: string) => closeThen(() => onOpen(id)), [closeThen, onOpen]);
    // Handed down again inside the modal, whose portal starts a new tree.
    // Revert asks in a dialog, so the list closes first.
    const value = React.useMemo<SessionChangeRequestsValue | null>(
      () => requests && { ...requests, requestRevert: (cr) => closeThen(() => requests.requestRevert(cr)) },
      [requests, closeThen],
    );

    return (
      <KortixBottomSheetModal
        ref={modalRef}
        enableDynamicSizing
        title={t('review.session.title')}
        topInset={insets.top}
        onDismiss={() => takeAfterClose()?.()}
        enablePanDownToClose>
        <SheetScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}>
          <SessionChangeRequestsContext.Provider value={value}>
            <View className="gap-4 px-4">
              {summary?.needsYou.length ? <SessionChangeRequests items={summary.needsYou} onOpen={openRow} /> : null}
              {summary?.others.length ? <SessionChangeRequests items={summary.others} onOpen={openRow} /> : null}
            </View>
          </SessionChangeRequestsContext.Provider>
        </SheetScrollView>
      </KortixBottomSheetModal>
    );
  },
);
