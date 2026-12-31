/**
 * Confirmed connection faults stay actionable. Routine sleep, wake and
 * connecting states are silent, matching web's sessionComposerReadiness.
 */

import React, { useEffect, useState } from 'react';
import { Animated, Easing } from 'react-native';
import { useTranslation } from 'react-i18next';
import { WarningCircleIcon as CircleAlert } from '@/lib/icons';
import { useSandboxContext } from '@/contexts/SandboxContext';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import { sessionConnectionLabel } from '@kortix/sdk';
import {
  useElapsedSince,
  useSandboxReachability,
} from '@/hooks/useSandboxReachability';
import { ComposerStatusAction, ComposerStatusPill } from './ComposerStatusPill';
import { useReduceMotion } from '@/lib/ui/reduce-motion';

interface SandboxHealthPillProps {
  /** Optional — opens a detailed health sheet. Hidden when omitted. */
  onHealth?: () => void;
}

export function SandboxHealthPill({ onHealth }: SandboxHealthPillProps) {
  const { t } = useTranslation();
  const { sandboxUrl } = useSandboxContext();
  const { reachable, downSince, checked, connection } = useSandboxReachability(sandboxUrl);
  const elapsed = useElapsedSince(downSince);
  const wording = sessionConnectionLabel(connection);
  const faulted = wording?.tone === 'danger';
  const dotColor = THEME.accent[useTone()].orange;
  const reduceMotion = useReduceMotion();

  const show = checked && !reachable && faulted;

  // Amber dot ping animation (mirrors `animate-ping` on web), disabled under reduced motion.
  const [pingAnim] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!show || reduceMotion) return;
    const loop = Animated.loop(
      Animated.timing(pingAnim, {
        toValue: 1,
        duration: 1400,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [show, reduceMotion, pingAnim]);

  if (!show) return null;

  const pingScale = pingAnim.interpolate({ inputRange: [0, 1], outputRange: [1, 2.2] });
  const pingOpacity = pingAnim.interpolate({ inputRange: [0, 1], outputRange: [0.6, 0] });

  return (
    <ComposerStatusPill
      dotColor={dotColor}
      ping={reduceMotion ? undefined : { scale: pingScale, opacity: pingOpacity }}
      label={t('sessionIssue.dropped.title')}
      elapsed={elapsed}
      actions={faulted && onHealth ? <ComposerStatusAction icon={CircleAlert} label={t('sessionIssue.actions.tryAgain')} onPress={onHealth} /> : null}
    />
  );
}
