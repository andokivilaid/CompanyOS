/**
 * PermissionPromptCard — pending tool-permission asks, pinned above the
 * composer (COR-137 Task 7; Paper board 20). Supports batched permissions,
 * expandable mono detail, in-place loading spinners that hold button widths
 * steady, and session-level "Allow everything" / auto-approve controls.
 *
 * Mirrors `packages/ui/src/session/prompts/session-permission-prompt.tsx`:
 * - per request: Deny / Allow for session / Allow once → `reject` / `always` / `once`
 * - per session (when `sessionControls` and `sessionId` are set): "Allow everything"
 *   writes a blanket allow ruleset onto the runtime session + approves pending asks +
 *   runs a client-side auto-approve backstop while showing a compact banner with "Turn off".
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, View } from 'react-native';
import { FirstLine } from '@/components/kortix/first-line';
import {
  allowAllPermissionsForSession,
  resetSessionPermissions,
  useRuntimePendingStore,
} from '@kortix/sdk/react';

import { useToast } from '@/components/kortix/toast-provider';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { CaretDownIcon, CaretUpIcon, ShieldCheckIcon, ShieldWarningIcon } from '@/lib/icons';
import {
  permissionCapabilityLabel,
  permissionPromptDetail,
} from '@/lib/session/permission-prompt';
import { BUTTON_LABEL_MAX_FONT_SCALE } from '@/lib/ui/font-scale';
import { cn } from '@/lib/utils/index';
import { MONO_FONT_FAMILY } from '@/lib/utils/mono-font';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import type { PermissionRequest } from '@/lib/session/types';
import type { PermissionReply } from '@/components/session/tool/tool-part-renderer';
import { NEEDS_INPUT_PRIMARY_BUTTON, NEEDS_INPUT_PRIMARY_LABEL } from './needs-input-primary';

/** Details longer than this threshold collapse to two lines with a tap-to-expand toggle. */
const EXPANDABLE_DETAIL_LENGTH = 64;
/** The waits before an auto-approve reply that failed goes out again. */
export const AUTO_REPLY_RETRY_MS = [1_500, 6_000];
const EMPTY_PERMISSIONS: readonly PermissionRequest[] = [];

export interface PermissionPromptCardProps {
  /** Batch of pending permission requests. Takes precedence over `permission`. */
  permissions?: readonly PermissionRequest[];
  /** Legacy single-permission prop kept for backwards compatibility. */
  permission?: PermissionRequest;
  /** Runtime session id used for session-level auto-approve controls. */
  sessionId?: string;
  /** Show session-level controls ("Allow everything" and auto-approve banner). Defaults to true when `sessionId` is provided. */
  sessionControls?: boolean;
  /** Optional outer container classes applied only when the card/banner renders. */
  containerClassName?: string;
  /** Must reject on failure so busy states reset and failed rows remain actionable. */
  onReply: (requestId: string, reply: PermissionReply) => void | Promise<void>;
}

/**
 * Keeps the label mounted (`opacity-0`) while a reply is in flight so adjacent
 * decision buttons never shift horizontally mid-tap.
 */
function PendingButtonLabel({
  pending,
  spinnerColor,
  className,
  children,
}: {
  pending: boolean;
  spinnerColor: string;
  className?: string;
  children: string;
}) {
  return (
    <View className="relative items-center justify-center">
      <Text
        numberOfLines={1}
        maxFontSizeMultiplier={BUTTON_LABEL_MAX_FONT_SCALE.sm}
        className={cn('font-roobert-medium text-[13px]', className, pending && 'opacity-0')}
      >
        {children}
      </Text>
      {pending ? (
        <View className="absolute inset-0 items-center justify-center" pointerEvents="none">
          <ActivityIndicator size="small" color={spinnerColor} />
        </View>
      ) : null}
    </View>
  );
}

export function PermissionPromptCard({
  permissions,
  permission,
  sessionId,
  sessionControls = true,
  containerClassName,
  onReply,
}: PermissionPromptCardProps) {
  const colors = THEME[useTone()];
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const list = useMemo(
    () => permissions ?? (permission ? [permission] : EMPTY_PERMISSIONS),
    [permissions, permission],
  );

  const autoApprove = useRuntimePendingStore((s) =>
    sessionId ? !!s.autoApproveAllSessions[sessionId] : false,
  );
  const setAutoApproveAll = useRuntimePendingStore((s) => s.setAutoApproveAll);

  const showSessionControls = Boolean(sessionControls && sessionId);
  const autoApproveActive = showSessionControls && autoApprove;

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const busyRef = useRef(false);
  const [expandedRows, setExpandedRows] = useState<ReadonlySet<string>>(() => new Set());

  const toggleExpanded = useCallback((requestId: string) => {
    setExpandedRows((current) => {
      const next = new Set(current);
      if (next.has(requestId)) next.delete(requestId);
      else next.add(requestId);
      return next;
    });
  }, []);

  // Client-side backstop while "auto-approving for this session" is on: reply
  // `once` to any incoming permission request that the runtime still surfaces.
  // A failed reply is sent again (`AUTO_REPLY_RETRY_MS`). Out of tries,
  // auto-approve turns off, so the request shows its buttons: it used to wait
  // under "auto-approving" with nothing said and nothing to tap.
  const autoRepliedRef = useRef<Set<string>>(new Set());
  const autoTriesRef = useRef<Map<string, number>>(new Map());
  const [autoRetry, setAutoRetry] = useState(0);
  const autoTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  useEffect(() => {
    const timers = autoTimersRef.current;
    autoRepliedRef.current.clear();
    autoTriesRef.current.clear();
    return () => {
      timers.forEach(clearTimeout);
      timers.clear();
    };
  }, [sessionId]);

  useEffect(() => {
    if (!autoApproveActive || !sessionId) return;
    for (const p of list) {
      if (autoRepliedRef.current.has(p.id)) continue;
      autoRepliedRef.current.add(p.id);
      void Promise.resolve()
        .then(() => onReply(p.id, 'once'))
        .catch(() => {
          const tries = autoTriesRef.current.get(p.id) ?? 0;
          autoTriesRef.current.set(p.id, tries + 1);
          if (tries >= AUTO_REPLY_RETRY_MS.length) {
            autoTriesRef.current.delete(p.id);
            autoRepliedRef.current.delete(p.id);
            setAutoApproveAll(sessionId, false);
            toastRef.current.error('Could not approve automatically. Choose below.');
            return;
          }
          const timer = setTimeout(() => {
            autoTimersRef.current.delete(timer);
            autoRepliedRef.current.delete(p.id);
            setAutoRetry((count) => count + 1);
          }, AUTO_REPLY_RETRY_MS[tries]);
          autoTimersRef.current.add(timer);
        });
    }
  }, [autoApproveActive, sessionId, list, onReply, autoRetry, setAutoApproveAll]);

  const reply = useCallback(
    async (requestId: string, kind: PermissionReply) => {
      if (busyRef.current) return;
      busyRef.current = true;
      if (kind === 'reject') haptics.warning();
      else haptics.success();
      setBusyKey(`${requestId}:${kind}`);
      try {
        // No optimistic remove: the row stays until the runtime accepts the
        // reply, and a failed reply re-enables controls for retry.
        await onReply(requestId, kind);
      } catch (err) {
        toast.error(
          err instanceof Error && err.message
            ? err.message
            : 'Could not send your decision. Try again.',
        );
      } finally {
        busyRef.current = false;
        setBusyKey(null);
      }
    },
    [onReply, toast],
  );

  const allowAllForSession = useCallback(async () => {
    if (!sessionId || busyRef.current) return;
    busyRef.current = true;
    haptics.success();
    setBusyKey('session-all');
    const pendingSnapshot = [...list];
    try {
      try {
        await allowAllPermissionsForSession(sessionId);
      } catch {
        // Fall through to the client-side auto-approve backstop.
      }
      for (const p of pendingSnapshot) autoRepliedRef.current.add(p.id);
      setAutoApproveAll(sessionId, true);
      const results = await Promise.allSettled(
        pendingSnapshot.map((p) => Promise.resolve().then(() => onReply(p.id, 'once'))),
      );
      let failedCount = 0;
      let firstError: unknown = null;
      results.forEach((result, idx) => {
        if (result.status === 'rejected') {
          failedCount += 1;
          if (!firstError) firstError = result.reason;
          autoRepliedRef.current.delete(pendingSnapshot[idx].id);
        }
      });
      if (failedCount > 0) {
        toast.error(
          firstError instanceof Error && firstError.message
            ? firstError.message
            : `Could not approve ${failedCount} pending ${failedCount === 1 ? 'request' : 'requests'}.`,
        );
      } else {
        toast.success('Allowing permissions for this session');
      }
    } finally {
      busyRef.current = false;
      setBusyKey(null);
    }
  }, [sessionId, setAutoApproveAll, list, onReply, toast]);

  const turnOffAutoApprove = useCallback(async () => {
    if (!sessionId) return;
    haptics.tap();
    autoRepliedRef.current.clear();
    setAutoApproveAll(sessionId, false);
    try {
      await resetSessionPermissions(sessionId);
    } catch {
      // Flag is already off; ignore a best-effort reset failure.
    }
  }, [sessionId, setAutoApproveAll]);

  if (autoApproveActive) {
    const banner = (
      <View className="flex-row items-center gap-2 rounded-xl border border-border bg-background px-3 py-2">
        <Icon as={ShieldCheckIcon} size={16} className="text-kortix-green" />
        <Text variant="muted" className="flex-1 text-xs leading-4">
          Auto-approving permissions for this session
        </Text>
        <Button
          variant="ghost"
          size="sm"
          className="rounded-full px-3"
          onPress={() => void turnOffAutoApprove()}
        >
          <Text
            maxFontSizeMultiplier={BUTTON_LABEL_MAX_FONT_SCALE.sm}
            className="font-roobert-medium text-[13px] text-foreground"
          >
            Turn off
          </Text>
        </Button>
      </View>
    );
    return containerClassName ? <View className={containerClassName}>{banner}</View> : banner;
  }

  if (list.length === 0) return null;

  const isBusy = busyKey !== null;
  const headline =
    list.length === 1
      ? 'Action needs your permission'
      : `${list.length} actions need your permission`;

  const rows = list.map((p) => {
    const label = permissionCapabilityLabel(p.permission, p.metadata);
    const rawDetail = permissionPromptDetail(p.patterns, p.metadata);
    const detail = rawDetail && !p.patterns?.length && rawDetail === label ? null : rawDetail;
    const expandable = Boolean(detail && detail.length > EXPANDABLE_DETAIL_LENGTH);
    const expanded = expandedRows.has(p.id);

    return (
      <View key={p.id} className="gap-2 border-t border-border/60 px-3 py-2.5">
        <Text variant="small" className="font-roobert-medium leading-5 text-foreground">
          {label}
        </Text>

        {detail ? (
          expandable ? (
            <Pressable
              onPress={() => toggleExpanded(p.id)}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              accessibilityLabel={expanded ? 'Collapse details' : 'Expand details'}
              className="flex-row items-start gap-1.5 rounded-lg bg-secondary/70 px-2.5 py-1.5 active:opacity-80"
            >
              <Text
                selectable={expanded}
                numberOfLines={expanded ? undefined : 2}
                style={{
                  fontFamily: MONO_FONT_FAMILY,
                  fontSize: 12,
                  lineHeight: 17,
                  color: colors.foreground,
                }}
                className="min-w-0 flex-1"
              >
                {detail}
              </Text>
              <View className="pt-0.5">
                <Icon
                  as={expanded ? CaretUpIcon : CaretDownIcon}
                  size={13}
                  className="text-muted-foreground"
                />
              </View>
            </Pressable>
          ) : (
            <View className="rounded-lg bg-secondary/70 px-2.5 py-1.5">
              <Text
                selectable
                style={{
                  fontFamily: MONO_FONT_FAMILY,
                  fontSize: 12,
                  lineHeight: 17,
                  color: colors.foreground,
                }}
              >
                {detail}
              </Text>
            </View>
          )
        ) : null}

        <View className="flex-row flex-wrap items-center gap-1.5">
          <Button
            variant="outline"
            size="sm"
            className="rounded-full px-3"
            disabled={isBusy}
            onPress={() => void reply(p.id, 'reject')}
          >
            <PendingButtonLabel
              pending={busyKey === `${p.id}:reject`}
              spinnerColor={colors.foreground}
              className="text-foreground"
            >
              Deny
            </PendingButtonLabel>
          </Button>
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full px-3"
            disabled={isBusy}
            onPress={() => void reply(p.id, 'always')}
          >
            <PendingButtonLabel
              pending={busyKey === `${p.id}:always`}
              spinnerColor={colors.secondaryForeground}
              className="text-secondary-foreground"
            >
              Allow for session
            </PendingButtonLabel>
          </Button>
          <Button
            variant="default"
            size="sm"
            className={cn('rounded-full px-3', NEEDS_INPUT_PRIMARY_BUTTON)}
            disabled={isBusy}
            onPress={() => void reply(p.id, 'once')}
          >
            <PendingButtonLabel
              pending={busyKey === `${p.id}:once`}
              spinnerColor="#ffffff"
              className={NEEDS_INPUT_PRIMARY_LABEL}
            >
              Allow once
            </PendingButtonLabel>
          </Button>
        </View>
      </View>
    );
  });

  const card = (
    <View className="overflow-hidden rounded-xl border border-kortix-orange/25 bg-background">
      <View className="flex-row items-start gap-2 px-3 py-2.5">
        <FirstLine lineHeight={20}>
          <Icon as={ShieldWarningIcon} size={15} className="text-kortix-orange" />
        </FirstLine>
        <View className="min-w-0 flex-1">
          <Text variant="small" className="font-roobert-medium leading-5 text-foreground">
            {headline}
          </Text>
          <Text variant="muted" className="text-xs leading-4">
            Paused until you decide
          </Text>
        </View>
      </View>

      {list.length > 1 ? (
        <ScrollView
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          style={{ maxHeight: 320 }}
        >
          {rows}
        </ScrollView>
      ) : (
        <View>{rows}</View>
      )}

      {showSessionControls ? (
        <View className="flex-row items-center justify-between border-t border-border/60 px-3 py-2">
          <Text variant="muted" className="text-xs">
            This session
          </Text>
          <Button
            variant="ghost"
            size="sm"
            className="rounded-full px-3"
            disabled={isBusy}
            onPress={() => void allowAllForSession()}
          >
            <PendingButtonLabel
              pending={busyKey === 'session-all'}
              spinnerColor={colors.mutedForeground}
              className="text-muted-foreground"
            >
              Allow everything
            </PendingButtonLabel>
          </Button>
        </View>
      ) : null}
    </View>
  );
  return containerClassName ? <View className={containerClassName}>{card}</View> : card;
}
