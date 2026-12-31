/**
 * SessionAccessPrompt — native mobile card for colleague `access` and standing
 * `grant` asks parked on a session. Mirrors web's
 * `packages/ui/src/session/prompts/session-access-prompt.tsx`.
 *
 * - `access`: My Kortix requests extra connectors/secrets for a colleague task.
 *   Renders a `1 / N` pager when multiple access asks are open, lists each
 *   connector and secret with its kind, notes "Only these, for this task", and
 *   offers Deny / Allow.
 * - `grant`: Standing access request with title, optional reason, and
 *   Deny / Approve.
 */

import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, View } from 'react-native';
import type { SessionAsk } from '@kortix/sdk';
import { useAnswerSessionAsk } from '@kortix/sdk/react';

import { useToast } from '@/components/kortix/toast-provider';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { CaretLeftIcon, CaretRightIcon, KeyIcon, PlugIcon } from '@/lib/icons';
import { accessAsksOnScreen } from '@/lib/session/permission-prompt';
import { BUTTON_LABEL_MAX_FONT_SCALE } from '@/lib/ui/font-scale';
import { cn } from '@/lib/utils/index';
import { MONO_FONT_FAMILY } from '@/lib/utils/mono-font';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import { NEEDS_INPUT_PRIMARY_BUTTON, NEEDS_INPUT_PRIMARY_LABEL } from './needs-input-primary';

export type AccessDecision = 'allow' | 'deny';

export interface SessionAccessPromptProps {
  projectId: string;
  asks: readonly SessionAsk[];
  /** Optional outer container classes applied only when a card renders. */
  containerClassName?: string;
}

export { accessAsksOnScreen };

function PendingDecisionLabel({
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

export function SessionAccessPrompt({ projectId, asks, containerClassName }: SessionAccessPromptProps) {
  const colors = THEME[useTone()];
  const toast = useToast();
  const answer = useAnswerSessionAsk(projectId);

  const [currentId, setCurrentId] = useState<string | null>(null);
  const [deciding, setDeciding] = useState<{ ask: SessionAsk; decision: AccessDecision } | null>(
    null,
  );
  // Synchronous double-tap lock while the mutation is in flight.
  const decidingRef = useRef(false);

  const shown = accessAsksOnScreen(asks, deciding?.ask ?? null);

  const decide = useCallback(
    (ask: SessionAsk, decision: AccessDecision) => {
      if (decidingRef.current) return;
      decidingRef.current = true;
      if (decision === 'deny') haptics.warning();
      else haptics.success();
      setDeciding({ ask, decision });
      answer.mutate(
        { askId: ask.id, answer: { decision } },
        {
          onSuccess: () => {
            if (ask.kind === 'grant') {
              toast.success(decision === 'allow' ? 'Access approved' : 'Access denied');
            } else {
              toast.success(
                decision === 'allow' ? 'Colleague access allowed' : 'Colleague access denied',
                {
                  description:
                    decision === 'allow'
                      ? 'Your agent can start the colleague with this access.'
                      : 'Your agent was notified that access was denied.',
                },
              );
            }
          },
          onError: (cause: unknown) => {
            toast.error(
              cause instanceof Error && cause.message
                ? cause.message
                : 'Could not send your decision. Try again.',
            );
          },
          onSettled: () => {
            decidingRef.current = false;
            setDeciding(null);
          },
        },
      );
    },
    [answer, toast],
  );

  if (shown.length === 0) return null;

  const busy = deciding !== null;

  // One card at a time: the one being decided, else colleague access, else standing grant.
  const grantAsk = deciding
    ? deciding.ask.kind === 'grant'
      ? deciding.ask
      : null
    : shown.some((ask) => ask.kind === 'access')
      ? null
      : (shown[0] ?? null);

  if (grantAsk) {
    const grantCard = (
      <View className="gap-3 rounded-xl border border-border bg-background p-3.5">
        <View className="flex-row items-start gap-2.5">
          <View className="pt-0.5">
            <Icon as={KeyIcon} size={16} className="text-muted-foreground" />
          </View>
          <View className="min-w-0 flex-1 gap-1">
            <Text variant="small" className="font-roobert-medium leading-5 text-foreground">
              {grantAsk.title}
            </Text>
            {grantAsk.grant?.reason ? (
              <Text variant="muted" className="text-xs leading-5">
                {grantAsk.grant.reason}
              </Text>
            ) : null}
          </View>
        </View>
        <View className="flex-row items-center justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            className="rounded-full px-4"
            disabled={busy}
            onPress={() => decide(grantAsk, 'deny')}
          >
            <PendingDecisionLabel
              pending={deciding?.ask.id === grantAsk.id && deciding.decision === 'deny'}
              spinnerColor={colors.foreground}
              className="text-foreground"
            >
              Deny
            </PendingDecisionLabel>
          </Button>
          <Button
            variant="default"
            size="sm"
            className={cn('rounded-full px-4', NEEDS_INPUT_PRIMARY_BUTTON)}
            disabled={busy}
            onPress={() => decide(grantAsk, 'allow')}
          >
            <PendingDecisionLabel
              pending={deciding?.ask.id === grantAsk.id && deciding.decision === 'allow'}
              spinnerColor="#ffffff"
              className={NEEDS_INPUT_PRIMARY_LABEL}
            >
              Approve
            </PendingDecisionLabel>
          </Button>
        </View>
      </View>
    );
    return containerClassName ? <View className={containerClassName}>{grantCard}</View> : grantCard;
  }

  const openAccess = shown.filter((ask) => ask.kind === 'access' && Boolean(ask.access));
  if (openAccess.length === 0) return null;

  const activeId = deciding?.ask.id ?? currentId;
  const index = Math.max(
    0,
    openAccess.findIndex((ask) => ask.id === activeId),
  );
  const ask = openAccess[index]!;
  const access = ask.access!;
  const total = openAccess.length;
  const items = [
    ...access.connectors.map((name) => ({ name, kind: 'connector' as const })),
    ...access.secrets.map((name) => ({ name, kind: 'secret' as const })),
  ];

  const rows = items.map((item, rowIndex) => (
    <View
      key={`${item.kind}:${item.name}`}
      className={cn(
        'flex-row items-center gap-2.5 px-3.5 py-2',
        rowIndex > 0 && 'border-t border-border/60',
      )}
    >
      <Icon
        as={item.kind === 'connector' ? PlugIcon : KeyIcon}
        size={15}
        className="text-muted-foreground"
      />
      <Text
        numberOfLines={1}
        style={{
          fontFamily: MONO_FONT_FAMILY,
          fontSize: 12,
          lineHeight: 16,
          color: colors.foreground,
        }}
        className="min-w-0 flex-1"
      >
        {item.name}
      </Text>
      <Text variant="muted" className="shrink-0 text-xs">
        {item.kind === 'connector' ? 'Connector' : 'Secret'}
      </Text>
    </View>
  ));

  const accessCard = (
    <View className="overflow-hidden rounded-xl border border-border bg-background">
      <View className="flex-row items-start gap-2 bg-muted/50 px-3.5 py-2.5">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text variant="small" className="font-roobert-medium leading-5 text-foreground">
            Colleague access requested
          </Text>
          <Text variant="muted" className="text-xs leading-4">
            Task:{' '}
            <Text className="text-xs text-foreground">{access.colleague}</Text>
          </Text>
        </View>
        {total > 1 ? (
          <View className="flex-row items-center">
            <Button
              variant="ghost"
              size="icon-sm"
              className="rounded-full"
              disabled={index === 0 || busy}
              accessibilityLabel="Previous access request"
              onPress={() => setCurrentId(openAccess[index - 1]!.id)}
            >
              <Icon as={CaretLeftIcon} size={14} className="text-muted-foreground" />
            </Button>
            <Text
              variant="muted"
              className="px-0.5 text-xs"
              style={{ fontVariant: ['tabular-nums'] }}
            >
              {index + 1} / {total}
            </Text>
            <Button
              variant="ghost"
              size="icon-sm"
              className="rounded-full"
              disabled={index === total - 1 || busy}
              accessibilityLabel="Next access request"
              onPress={() => setCurrentId(openAccess[index + 1]!.id)}
            >
              <Icon as={CaretRightIcon} size={14} className="text-muted-foreground" />
            </Button>
          </View>
        ) : null}
      </View>

      {items.length > 0 ? (
        <View className="border-t border-border/60">
          {items.length > 4 ? (
            <ScrollView
              nestedScrollEnabled
              keyboardShouldPersistTaps="handled"
              style={{ maxHeight: 220 }}
            >
              {rows}
            </ScrollView>
          ) : (
            <View>{rows}</View>
          )}
        </View>
      ) : null}

      <View className="gap-2 border-t border-border/60 px-3.5 py-2.5">
        <Text variant="muted" className="text-xs leading-4">
          Only these, for this task
        </Text>
        <View className="flex-row items-center justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            className="rounded-full px-4"
            disabled={busy}
            onPress={() => decide(ask, 'deny')}
          >
            <PendingDecisionLabel
              pending={deciding?.ask.id === ask.id && deciding.decision === 'deny'}
              spinnerColor={colors.foreground}
              className="text-foreground"
            >
              Deny
            </PendingDecisionLabel>
          </Button>
          <Button
            variant="default"
            size="sm"
            className={cn('rounded-full px-4', NEEDS_INPUT_PRIMARY_BUTTON)}
            disabled={busy}
            onPress={() => decide(ask, 'allow')}
          >
            <PendingDecisionLabel
              pending={deciding?.ask.id === ask.id && deciding.decision === 'allow'}
              spinnerColor="#ffffff"
              className={NEEDS_INPUT_PRIMARY_LABEL}
            >
              Allow
            </PendingDecisionLabel>
          </Button>
        </View>
      </View>
    </View>
  );
  return containerClassName ? <View className={containerClassName}>{accessCard}</View> : accessCard;
}
