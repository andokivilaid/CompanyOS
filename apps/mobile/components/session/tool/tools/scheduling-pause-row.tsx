/**
 * SchedulingPauseRow — the in-chat notice under a tool call that armed a
 * schedule while the workspace pauses its triggers. The mobile twin of web's
 * `SessionSchedulingPauseCard`: one row per call, the same rule, the same copy.
 *
 * Detection comes from the tool call, never from the prompt:
 * `toolCallScheduledTriggers(call)` (`@kortix/sdk`) reads the rows a
 * `kortix_schedules` call or a `kortix loop … --json` / `kortix triggers add
 * … --json` shell run armed, with the `scheduling` state the API answered,
 * and the follow-ups and wake-ons of this session a `list` named.
 *
 * The rule is the SDK's `useSchedulingPauseNotice`, the hook web uses: only a
 * row the call reported paused counts; the live state (`useSchedulingState`)
 * must still say paused, so a resume anywhere hides the row and a later pause
 * shows it again; each row's own read (`getRuntimeTrigger`) says whether it
 * still exists, whether a person already exempted it ("Runs while triggers
 * are paused" after a reload), and whether it is a schedule that is on ("Run
 * just this one" only then). A failed read draws nothing.
 *
 * Web links a viewer with no action to the row on its Triggers page. Mobile
 * has no screen that lists loops and runtime triggers (the Schedules page
 * lists kortix.yaml schedules only), so that viewer reads who can resume.
 *
 * Built on `ConnectRowShell` (the connect row's tile · title · status shape),
 * with the two actions in its footer.
 */
import * as React from 'react';
import { View } from 'react-native';
import { useColorScheme } from 'nativewind';
import { useTranslation } from 'react-i18next';
import type { ScheduledTriggerCall } from '@kortix/sdk';
import { useResumeScheduling, useSchedulingPauseNotice, useTriggerPauseExempt } from '@kortix/sdk/react';

import { useConfirmDialog } from '@/components/kortix/confirm-dialog';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { useToast } from '@/components/kortix/toast-provider';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { PauseIcon } from '@/lib/icons';
import { pauseAskKey, pauseBodyKey } from '@/lib/session/scheduling-pause';
import { THEME } from '@/lib/utils/theme';
import { ConnectRowShell } from './connector-connect-row';
import { RESULT_ROW_TILE } from '../shared/result-row';
import { TURN_SPACE, TURN_TYPE, useTurnPalette } from '../shared/styles';

function PauseTile() {
  const palette = useTurnPalette();
  const { colorScheme } = useColorScheme();
  const theme = colorScheme === 'dark' ? THEME.dark : THEME.light;
  return (
    <View
      style={{
        width: RESULT_ROW_TILE,
        height: RESULT_ROW_TILE,
        borderRadius: TURN_SPACE.radiusMd,
        backgroundColor: theme.secondary,
        alignItems: 'center',
        justifyContent: 'center',
      }}>
      <Icon as={PauseIcon} size={20} color={palette.mutedForeground} />
    </View>
  );
}

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message.trim() ? error.message : fallback;

const NO_IDS: ReadonlySet<string> = new Set();

export function SchedulingPauseRow({ projectId, triggers }: { projectId: string; triggers: readonly ScheduledTriggerCall[] }) {
  const { t } = useTranslation();
  const palette = useTurnPalette();
  const { colorScheme } = useColorScheme();
  const toast = useToast();
  const { confirm, dialog } = useConfirmDialog();
  const resume = useResumeScheduling(projectId);
  const exempt = useTriggerPauseExempt(projectId);
  const [exemptIds, setExemptIds] = React.useState<ReadonlySet<string>>(NO_IDS);
  const notice = useSchedulingPauseNotice(projectId, triggers, exemptIds);

  // Triggers run again (resumed here or anywhere else), the rows are gone, or a read is pending or failed.
  // Read live, never latched: a resume writes the state at once, and a later pause shows the row again.
  if (notice.kind === 'hidden') return dialog;

  if (notice.kind === 'exempt') {
    return (
      <>
        <Text style={[TURN_TYPE.xs, { color: palette.mutedForeground }]}>
          {t('triggers.pausedNotice.runningWhilePaused')}
        </Text>
        {dialog}
      </>
    );
  }

  const { pending, canResume, canExempt } = notice;
  const busy = resume.isPending || exempt.isPending;

  const runResume = () => {
    resume.mutate(notice.resume, {
      onSuccess: () => haptics.success(),
      onError: (error) => toast.error(errorText(error, t('triggers.pausedNotice.resumeFailed'))),
    });
  };

  const askResume = () => {
    confirm({
      title: t('triggers.pausedNotice.confirmTitle'),
      description: t('triggers.pausedNotice.confirmDescription'),
      confirmLabel: t('triggers.pausedNotice.resume'),
      onConfirm: runResume,
    });
  };

  const runPending = async () => {
    try {
      for (const trigger of pending) {
        await exempt.mutateAsync({ ref: trigger, exempt: true });
        setExemptIds((ids) => new Set([...ids, trigger.id]));
      }
      haptics.success();
    } catch (error) {
      toast.error(errorText(error, t('triggers.pausedNotice.exemptFailed')));
    }
  };

  // The primary pill is ink on paper: its loader takes the opposite theme.
  const onPrimary = colorScheme === 'dark' ? 'light' : 'dark';

  const footer =
    canResume || canExempt ? (
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: TURN_SPACE.gap2 }}>
        {canExempt ? (
          <Button size="sm" disabled={busy} onPress={() => void runPending()}>
            {exempt.isPending ? <KortixLoader customSize={16} forceTheme={onPrimary} /> : null}
            <Text>{pending.length > 1 ? t('triggers.pausedNotice.runThese') : t('triggers.pausedNotice.runThisOne')}</Text>
          </Button>
        ) : null}
        {canResume ? (
          <Button size="sm" variant="ghost" className="bg-kortix-orange/15" disabled={busy} onPress={askResume}>
            {resume.isPending ? <KortixLoader customSize={16} /> : null}
            <Text>{t('triggers.pausedNotice.resume')}</Text>
          </Button>
        ) : null}
      </View>
    ) : (
      <Text style={[TURN_TYPE.xs, { color: palette.mutedForeground }]}>{t(`triggers.pausedNotice.${pauseAskKey(notice)}`)}</Text>
    );

  return (
    <>
      <ConnectRowShell
        media={<PauseTile />}
        title={t('triggers.pausedNotice.title')}
        status={t(`triggers.pausedNotice.${pauseBodyKey(notice)}`)}
        statusLines={3}
        footer={footer}
      />
      {dialog}
    </>
  );
}
