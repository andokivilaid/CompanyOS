import type { SessionAudit } from '@kortix/sdk';
import { qk, readSessionAudit } from '@kortix/sdk/react';
import { useIsMutating, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  ReviewDetailSheet,
  type ReviewDetailSheetRef,
} from '@/components/review/ReviewDetailSheet';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { reviewKeys } from '@/lib/review/use-review';
import { sessionApprovals } from '@/lib/session/session-approvals';

/** Actionable decisions come from the server, not from a frozen transcript tool result. */
export function SessionPendingApprovals({
  projectId,
  sessionId,
  isBusy = false,
  streamConnected = false,
}: {
  projectId: string;
  sessionId: string;
  isBusy?: boolean;
  streamConnected?: boolean;
}) {
  const { t } = useTranslation();
  const sheet = useRef<ReviewDetailSheetRef>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sheetMounted, setSheetMounted] = useState(false);
  const [resolved, setResolved] = useState<ReadonlySet<string>>(new Set());
  const client = useQueryClient();
  const queryKey = ['mobile-session-approvals', projectId, sessionId] as const;
  const watermark = useQuery({
    queryKey: qk.project.sessionAuditWatermark(projectId, sessionId),
    queryFn: () => null,
    enabled: false,
  }).dataUpdatedAt;
  const busy = useIsMutating({ mutationKey: reviewKeys.verdict(projectId) }) > 0;
  const previousBusy = useRef(false);
  const review = useQuery({
    queryKey,
    queryFn: () =>
      readSessionAudit(projectId, sessionId, client.getQueryData<SessionAudit>(queryKey), 100, {
        showErrors: false,
      }),
    refetchInterval: (query) => {
      const hasPending =
        query.state.data?.actions.some((action) => action.status === 'pending_approval') ?? false;
      if (hasPending) return 5_000;
      if (isBusy || !streamConnected) return 15_000;
      return false;
    },
    refetchOnReconnect: 'always',
    refetchOnWindowFocus: 'always',
  });
  const { refetch } = review;
  useEffect(() => {
    if (watermark) void refetch();
  }, [watermark, refetch]);
  useEffect(() => {
    if (previousBusy.current && !busy) void refetch();
    previousBusy.current = busy;
  }, [busy, refetch]);
  const pending =
    review.isError || review.fetchStatus === 'paused'
      ? []
      : sessionApprovals(review.data, projectId, sessionId).filter(
          (item) => !resolved.has(item.id),
        );
  const selected = pending.find((item) => item.id === selectedId) ?? null;
  const index = Math.max(
    0,
    pending.findIndex((item) => item.id === selectedId),
  );
  const current = pending[index];
  // Mount the detail sheet lazily only once this session actually has a pending
  // approval (keeping it mounted across dismissal so close animations and null
  // item resets work cleanly), avoiding a duplicate mounted bottom sheet on
  // every idle session.
  const shouldMountSheet = pending.length > 0 || selected !== null;
  const showSheet = sheetMounted || shouldMountSheet;
  useEffect(() => {
    if (shouldMountSheet && !sheetMounted) {
      setSheetMounted(true);
    }
  }, [shouldMountSheet, sheetMounted]);
  useEffect(() => {
    if (selectedId && !selected) sheet.current?.close();
  }, [selectedId, selected]);

  return (
    <>
      {review.isError ? (
        <Button
          variant="ghost"
          size="sm"
          disabled={review.isFetching}
          onPress={() => void refetch()}
        >
          <Text>
            {t('common.error')} · {t('approvals.waitingTitle')} · {t('common.retry')}
          </Text>
        </Button>
      ) : pending.length ? (
        <View className="gap-1 px-4 pb-2">
          <Text variant="muted">{t('approvals.waitingTitle')}</Text>
          <View className="flex-row items-center gap-1">
            {pending.length > 1 ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={index === 0 || busy}
                onPress={() => setSelectedId(pending[index - 1].id)}
              >
                <Text>{t('common.previous')}</Text>
              </Button>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              className="flex-1 rounded-full"
              disabled={busy}
              onPress={() => {
                setSelectedId(current.id);
                sheet.current?.open();
              }}
            >
              <Text numberOfLines={1}>{current.title}</Text>
            </Button>
            {pending.length > 1 ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={index === pending.length - 1 || busy}
                onPress={() => setSelectedId(pending[index + 1].id)}
              >
                <Text>{t('common.next')}</Text>
              </Button>
            ) : null}
          </View>
        </View>
      ) : null}
      {showSheet ? (
        <ReviewDetailSheet
          ref={sheet}
          projectId={projectId}
          item={selected}
          requireLiveApproval
          onApprovalResolved={(id) => setResolved((previous) => new Set([...previous, id]))}
        />
      ) : null}
    </>
  );
}
