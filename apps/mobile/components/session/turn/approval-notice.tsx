/**
 * What became of an approval, in place of the user bubble: nobody typed this
 * turn. Port of web `session/turn/approval-notice-row.tsx`.
 */

import { humanizeReviewActionPath } from '@kortix/sdk';
import type { ApprovalNotice as ApprovalNoticeInfo, ApprovalNoticeState } from '@kortix/shared';
import { View } from 'react-native';

import { Text } from '@/components/ui/text';
import { TURN_SPACE, TURN_TYPE, useTurnPalette } from '@/components/session/tool/shared/styles';
import { CheckCircleIcon, ClockIcon, ProhibitIcon, WarningCircleIcon, XCircleIcon, type AppIcon } from '@/lib/icons';
import { APPROVAL_STATE, approvalWhy } from '@/lib/session/approval-notice';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';

/** Green only for a call that ran: an approval alone is not a result. */
const GLYPH: Record<ApprovalNoticeState, { icon: AppIcon; tone: 'green' | 'orange' | 'red' | null }> = {
  approved: { icon: ClockIcon, tone: null },
  denied: { icon: ProhibitIcon, tone: 'orange' },
  succeeded: { icon: CheckCircleIcon, tone: 'green' },
  failed: { icon: XCircleIcon, tone: 'red' },
  unknown: { icon: WarningCircleIcon, tone: 'orange' },
  not_run: { icon: WarningCircleIcon, tone: 'orange' },
};

export function ApprovalNotice({ notice }: { notice: ApprovalNoticeInfo }) {
  const palette = useTurnPalette();
  const accent = THEME.accent[useTone()];
  const { icon: Glyph, tone } = GLYPH[notice.state];
  const why = approvalWhy(notice);
  const muted = { color: palette.mutedForeground };
  return (
    <View testID="approval-notice" className="flex-row px-4" style={{ gap: TURN_SPACE.gap2 }}>
      <View style={{ height: TURN_TYPE.sm.lineHeight, justifyContent: 'center' }}>
        <Glyph weight="fill" size={TURN_SPACE.icon} color={tone ? accent[tone] : palette.mutedForeground} />
      </View>
      <View className="min-w-0 flex-1">
        <Text style={[TURN_TYPE.sm, muted]}>
          <Text style={[TURN_TYPE.sm, { color: palette.foreground }]}>{humanizeReviewActionPath(notice.action)}</Text>
          {`  ${APPROVAL_STATE[notice.state]}`}
        </Text>
        {why ? <Text style={[TURN_TYPE.sm, muted]}>{why}</Text> : null}
        {notice.note ? <Text style={[TURN_TYPE.sm, { color: palette.foreground }]}>{notice.note}</Text> : null}
      </View>
    </View>
  );
}
