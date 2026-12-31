/**
 * GoalsPage — native workspace Goals list + detail sheet backed by `@kortix/sdk/react`.
 *
 * Shows every goal the viewer may read (`useWorkspaceGoals`), grouped into
 * active and finished goals with pull-to-refresh. Tapping a goal opens a
 * `KortixBottomSheetModal` showing its status, description/summary, done
 * criteria, and server-gated Pause / Resume / Stop actions.
 */

import * as React from 'react';
import { View, useWindowDimensions } from 'react-native';
import { useIsFocused } from 'expo-router';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  WorkspaceGoalConflictError,
  type WorkspaceGoal,
  type WorkspaceGoalBlockedReason,
} from '@kortix/sdk';
import {
  useFeatureFlag,
  useWorkspaceGoalControl,
  useWorkspaceGoals,
} from '@kortix/sdk/react';

import { useConfirmDialog } from '@/components/kortix/confirm-dialog';
import {
  CollapsibleLargeHeader,
  CollapsibleLargeTitle,
  useCollapsibleHeaderScroll,
} from '@/components/kortix/collapsible-large-header';
import { PageList } from '@/components/kortix/page-list';
import { SettingsGroup, SettingsGroupItem, SettingsRow } from '@/components/kortix/settings-list';
import { KortixBottomSheetModal } from '@/components/kortix/sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { useToast } from '@/components/kortix/toast-provider';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import {
  CaretRightIcon,
  CheckCircleIcon,
  CircleIcon,
  PauseIcon,
  PlayIcon,
  StopCircleIcon,
} from '@/lib/icons';
import { relativeTime } from '@/lib/projects/triggers-format';

export interface GoalsPageProps {
  projectId: string;
  onOpenMenu: () => void;
  /** Optional back handler when pushed as a sub-page. */
  onBack?: () => void;
}

type StatusTone = 'neutral' | 'success' | 'warning' | 'destructive';

const STATUS_TONE_CLASS: Record<StatusTone, string> = {
  neutral: 'bg-secondary',
  success: 'bg-kortix-green/15',
  warning: 'bg-kortix-orange/15',
  destructive: 'bg-kortix-red/15',
};

/** Informational status pill matching `AGENTS.md` StatusChip spec (tint + ink label). */
function StatusChip({ label, tone = 'neutral' }: { label: string; tone?: StatusTone }) {
  return (
    <View className={`shrink-0 self-start rounded-full px-2 py-0.5 ${STATUS_TONE_CLASS[tone]}`}>
      <Text variant="small" className="leading-5 text-foreground" numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

const BLOCKED_REASON_LABEL: Record<WorkspaceGoalBlockedReason, string> = {
  credits: 'Out of credits',
  wake_cap: 'Daily wake limit reached',
  session_cap: 'Session limit reached',
  owner_lost: 'Owner session stopped',
  storage: 'Goal folder unavailable',
  flag_off: 'Goals turned off',
  setup: 'Finishing setup',
};

function goalStatus(goal: WorkspaceGoal): { label: string; tone: StatusTone } {
  const { state, paused_at } = goal.record;
  if (paused_at && state !== 'done' && state !== 'stopped') {
    return { label: 'Paused', tone: 'warning' };
  }
  switch (state) {
    case 'active':
      return goal.blockedReason
        ? { label: 'Blocked', tone: 'destructive' }
        : { label: 'Active', tone: 'success' };
    case 'waiting_on_user':
      return { label: 'Needs you', tone: 'warning' };
    case 'verifying':
      return { label: 'Verifying', tone: 'neutral' };
    case 'done':
      return { label: 'Done', tone: 'success' };
    case 'stopped':
      return { label: 'Stopped', tone: 'neutral' };
    case 'draft':
    default:
      return { label: 'Draft', tone: 'neutral' };
  }
}

function isClosedGoal(goal: WorkspaceGoal): boolean {
  return goal.record.state === 'done' || goal.record.state === 'stopped';
}

function goalSubtitle(goal: WorkspaceGoal): string | undefined {
  const parts: string[] = [];
  if (goal.criteria.length > 0) {
    const met = goal.criteria.filter((c) => c.verified || c.reported_met).length;
    parts.push(`${met}/${goal.criteria.length} criteria`);
  }
  if (goal.record.updated_at) {
    parts.push(relativeTime(goal.record.updated_at));
  }
  if (goal.record.agent) {
    parts.push(goal.record.agent);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

const GoalRow = React.memo(function GoalRow({
  goal,
  onPress,
}: {
  goal: WorkspaceGoal;
  onPress: (goalId: string) => void;
}) {
  const status = goalStatus(goal);
  const title = goal.record.title || goal.slug;
  const handlePress = React.useCallback(() => onPress(goal.goalId), [onPress, goal.goalId]);

  return (
    <SettingsRow
      label={title}
      description={goalSubtitle(goal)}
      accessibilityLabel={`${title}, ${status.label}`}
      onPress={handlePress}
      right={
        <View className="flex-row items-center gap-2">
          <StatusChip label={status.label} tone={status.tone} />
          <Icon as={CaretRightIcon} size={16} className="text-muted-foreground" />
        </View>
      }
    />
  );
});

type GoalListItem =
  | { kind: 'header'; key: string; title: string; gap: boolean }
  | { kind: 'goal'; key: string; goal: WorkspaceGoal; index: number; count: number };

const GROUP_TITLE_STYLE = { fontSize: 13, lineHeight: 18 } as const;
const goalListKey = (item: GoalListItem) => item.key;

export function GoalsPage({ projectId, onOpenMenu, onBack }: GoalsPageProps) {
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const { confirm, dialog: confirmDialog } = useConfirmDialog();
  const headerScroll = useCollapsibleHeaderScroll();
  const scrollY = headerScroll?.scrollY;
  const headerInset = headerScroll?.headerInset;
  const isFocused = useIsFocused();

  const goalsFlag = useFeatureFlag(projectId, 'goals');
  const goalsQuery = useWorkspaceGoals(goalsFlag.enabled ? projectId : null, { poll: isFocused });
  const control = useWorkspaceGoalControl(projectId);

  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const detailSheetRef = React.useRef<BottomSheetModal>(null);

  const goals = goalsQuery.data ?? [];
  const { activeGoals, closedGoals } = React.useMemo(() => {
    const sorted = [...goals].sort((a, b) =>
      (b.record.updated_at ?? '').localeCompare(a.record.updated_at ?? ''),
    );
    return {
      activeGoals: sorted.filter((g) => !isClosedGoal(g)),
      closedGoals: sorted.filter(isClosedGoal),
    };
  }, [goals]);

  const listItems = React.useMemo<GoalListItem[]>(() => {
    const items: GoalListItem[] = [];
    if (activeGoals.length > 0) {
      if (closedGoals.length > 0) {
        items.push({ kind: 'header', key: 'header:active', title: 'Active', gap: false });
      }
      activeGoals.forEach((goal, index) => {
        items.push({ kind: 'goal', key: goal.goalId, goal, index, count: activeGoals.length });
      });
    }
    if (closedGoals.length > 0) {
      if (activeGoals.length > 0) {
        items.push({ kind: 'header', key: 'header:completed', title: 'Completed', gap: true });
      }
      closedGoals.forEach((goal, index) => {
        items.push({ kind: 'goal', key: goal.goalId, goal, index, count: closedGoals.length });
      });
    }
    return items;
  }, [activeGoals, closedGoals]);

  const selectedGoal = React.useMemo(
    () => goals.find((g) => g.goalId === selectedId) ?? null,
    [goals, selectedId],
  );

  const openGoal = React.useCallback((goalId: string) => {
    haptics.tap();
    setSelectedId(goalId);
    detailSheetRef.current?.present();
  }, []);

  const handleControlError = React.useCallback(
    (err: unknown) => {
      haptics.warning();
      if (err instanceof WorkspaceGoalConflictError) {
        toast.error('This goal changed. Review the latest status and try again.');
        return;
      }
      toast.error(err instanceof Error && err.message ? err.message : 'Could not update the goal. Try again.');
    },
    [toast],
  );

  const handlePause = React.useCallback(
    (goal: WorkspaceGoal) => {
      haptics.tap();
      control.mutate(
        { goal, action: 'pause', reason: 'Paused from mobile' },
        {
          onSuccess: () => {
            haptics.success();
            toast.success('Goal paused');
          },
          onError: handleControlError,
        },
      );
    },
    [control, handleControlError, toast],
  );

  const handleResume = React.useCallback(
    (goal: WorkspaceGoal) => {
      haptics.tap();
      control.mutate(
        { goal, action: 'resume' },
        {
          onSuccess: () => {
            haptics.success();
            toast.success('Goal resumed');
          },
          onError: handleControlError,
        },
      );
    },
    [control, handleControlError, toast],
  );

  const handleStop = React.useCallback(
    (goal: WorkspaceGoal) => {
      const title = goal.record.title || goal.slug;
      confirm({
        title: `Stop “${title}”?`,
        description: 'The agent stops working on this goal.',
        confirmLabel: 'Stop',
        destructive: true,
        onConfirm: () => {
          haptics.medium();
          control.mutate(
            { goal, action: 'stop', reason: 'Stopped from mobile' },
            {
              onSuccess: () => {
                haptics.success();
                toast.success('Goal stopped');
              },
              onError: handleControlError,
            },
          );
        },
      });
    },
    [confirm, control, handleControlError, toast],
  );

  const renderGoalItem = React.useCallback(
    (item: GoalListItem) => {
      if (item.kind === 'header') {
        return (
          <View className={item.gap ? 'mt-6 px-4' : 'px-4'}>
            <Text
              variant="muted"
              className="mb-2 px-4 font-roobert-medium text-muted-foreground"
              style={GROUP_TITLE_STYLE}>
              {item.title}
            </Text>
          </View>
        );
      }
      return (
        <View className="px-4">
          <SettingsGroupItem index={item.index} count={item.count}>
            <GoalRow goal={item.goal} onPress={openGoal} />
          </SettingsGroupItem>
        </View>
      );
    },
    [openGoal],
  );

  // `isPending`, not `isLoading`: an offline paused first read is not an empty list.
  const isLoading = goalsFlag.isLoading || (goalsFlag.enabled && goalsQuery.isPending);
  const errorMessage =
    goalsFlag.enabled && goalsQuery.isError && goals.length === 0
      ? ((goalsQuery.error as Error)?.message || 'Could not load goals.')
      : null;
  const emptyLabel = !goalsFlag.isLoading && !goalsFlag.enabled
    ? 'Goals are not enabled for this workspace'
    : goals.length === 0
      ? 'No goals yet'
      : null;

  const selectedStatus = selectedGoal ? goalStatus(selectedGoal) : null;
  const hasActions =
    selectedGoal != null &&
    (selectedGoal.capabilities.resume || selectedGoal.capabilities.pause || selectedGoal.capabilities.stop);

  return (
    <View className="flex-1 bg-background">
      <CollapsibleLargeHeader
        title="Goals"
        scrollY={scrollY}
        onBack={onBack}
        onOpenDrawer={onBack ? undefined : onOpenMenu}
      />

      <PageList<GoalListItem>
        isLoading={isLoading}
        errorMessage={errorMessage}
        onRetry={() => void goalsQuery.refetch()}
        onRefresh={goalsFlag.enabled ? () => goalsQuery.refetch() : undefined}
        emptyLabel={emptyLabel}
        scrollY={scrollY}
        topInset={headerInset}
        header={
          <>
            <CollapsibleLargeTitle title="Goals" scrollY={scrollY} />
            <View className="h-1" />
          </>
        }
        data={listItems}
        keyExtractor={goalListKey}
        renderItem={renderGoalItem}
      />

      <KortixBottomSheetModal
        ref={detailSheetRef}
        title={selectedGoal ? selectedGoal.record.title || selectedGoal.slug : undefined}
        enableDynamicSizing
        maxDynamicContentSize={Math.floor(windowHeight * 0.85)}
        enablePanDownToClose
        onDismiss={() => setSelectedId(null)}>
        {selectedGoal && selectedStatus ? (
          <SheetScrollView
            showsVerticalScrollIndicator={false}
            contentContainerStyle={{
              paddingHorizontal: 16,
              paddingTop: 4,
              paddingBottom: Math.max(insets.bottom, 16) + 12,
              gap: 18,
            }}>
            <SettingsGroup>
              <SettingsRow
                label="Status"
                right={<StatusChip label={selectedStatus.label} tone={selectedStatus.tone} />}
              />
              {selectedGoal.record.agent ? (
                <SettingsRow label="Agent" value={selectedGoal.record.agent} />
              ) : null}
              {selectedGoal.blockedReason ? (
                <SettingsRow
                  label="Blocked"
                  value={BLOCKED_REASON_LABEL[selectedGoal.blockedReason] ?? selectedGoal.blockedReason}
                  valueDestructive
                />
              ) : null}
              {selectedGoal.record.updated_at ? (
                <SettingsRow label="Updated" value={relativeTime(selectedGoal.record.updated_at)} />
              ) : null}
            </SettingsGroup>

            {selectedGoal.record.waiting_on ? (
              <SettingsGroup title="Needs you">
                <SettingsRow label={selectedGoal.record.waiting_on} multiline />
              </SettingsGroup>
            ) : null}

            {selectedGoal.record.summary ? (
              <SettingsGroup title="Summary">
                <SettingsRow label={selectedGoal.record.summary} multiline />
              </SettingsGroup>
            ) : null}

            {selectedGoal.criteria.length > 0 ? (
              <SettingsGroup title="Criteria">
                {selectedGoal.criteria.map((criterion) => {
                  const met = criterion.verified || criterion.reported_met;
                  return (
                    <SettingsRow
                      key={criterion.id}
                      icon={met ? CheckCircleIcon : CircleIcon}
                      label={criterion.text}
                      value={criterion.verified ? 'Verified' : criterion.reported_met ? 'Reported' : undefined}
                      multiline
                    />
                  );
                })}
              </SettingsGroup>
            ) : null}

            {hasActions ? (
              <View className="gap-2.5 pt-1">
                {selectedGoal.capabilities.resume ? (
                  <Button
                    size="lg"
                    className="rounded-full"
                    disabled={control.isPending}
                    onPress={() => handleResume(selectedGoal)}>
                    <Icon as={PlayIcon} size={18} className="text-primary-foreground" />
                    <Text>{control.isPending ? 'Updating…' : 'Resume'}</Text>
                  </Button>
                ) : null}
                {selectedGoal.capabilities.pause ? (
                  <Button
                    variant="secondary"
                    size="lg"
                    className="rounded-full"
                    disabled={control.isPending}
                    onPress={() => handlePause(selectedGoal)}>
                    <Icon as={PauseIcon} size={18} className="text-foreground" />
                    <Text>{control.isPending ? 'Updating…' : 'Pause'}</Text>
                  </Button>
                ) : null}
                {selectedGoal.capabilities.stop ? (
                  <Button
                    variant="destructive"
                    size="lg"
                    className="rounded-full"
                    disabled={control.isPending}
                    onPress={() => handleStop(selectedGoal)}>
                    <Icon as={StopCircleIcon} size={18} className="text-destructive-foreground" />
                    <Text>Stop goal</Text>
                  </Button>
                ) : null}
              </View>
            ) : null}
          </SheetScrollView>
        ) : null}
      </KortixBottomSheetModal>

      {confirmDialog}
    </View>
  );
}
