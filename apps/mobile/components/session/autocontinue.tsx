import React, { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { Pressable, View, useWindowDimensions } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Line } from 'react-native-svg';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { KortixBottomSheetModal, SheetBackdrop, useSheetOpenMove } from '@/components/kortix/sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { SheetBackButton } from '@/components/kortix/sheet-push';
import { haptics } from '@/lib/haptics';
import { CheckIcon, InfinityIcon, InfoIcon } from '@/lib/icons';
import { THEME } from '@/lib/utils/theme';
import type { Command } from '@/lib/session/runtime-data';

// ─── AutoContinue configuration (shared with frontend) ────────────────────────

export type AutoContinueMode = 'autowork' | 'autowork1' | 'autowork2' | 'autowork3';

interface AutoContinueAlgorithm {
  id: AutoContinueMode;
  label: string;
  role: string;
  description: string;
  commandName: string;
  bestFor: string;
  strengths: string[];
  weaknesses: string[];
  howItWorks: string;
}

const AUTOCONTINUE_ALGORITHMS: AutoContinueAlgorithm[] = [
  {
    id: 'autowork',
    label: 'Standard',
    role: 'Fast loop',
    description: 'Fast TDD loop — reliable for clear specs',
    commandName: 'autowork',
    bestFor: 'Clear specs, coding tasks, and straightforward builds',
    strengths: [
      'Balanced speed and cost',
      'Writes tests first, implements, and verifies',
      'No overhead from extra validation passes',
    ],
    weaknesses: [
      'Can miss subtle edge cases that need a second-pass review',
      'No separate adversarial self-review pass',
    ],
    howItWorks:
      'Runs an autonomous work loop until the task is complete, then runs a self-verification pass to check the result before finishing.',
  },
  {
    id: 'autowork1',
    label: 'Validated',
    role: 'Multi-pass review',
    description: 'Adversarial review — catches hidden issues',
    commandName: 'autowork1',
    bestFor: 'Correctness-critical tasks, complex logic, and risk analysis',
    strengths: [
      'Catches hidden issues through adversarial self-review',
      'Highest reliability across complex tasks',
      'Three-level validation checks format, tests, and edge cases',
      'Monitors progress and nudges when work stalls',
    ],
    weaknesses: [
      'Slower and uses more credits due to validation passes',
      'Can over-review simple tasks',
    ],
    howItWorks:
      'After the initial work finishes, runs a three-level validator pipeline checking build validity, test coverage and requirements, and edge cases or regressions.',
  },
  {
    id: 'autowork2',
    label: 'Structured',
    role: 'Task breakdown',
    description: 'Card-based breakdown for multi-part tasks',
    commandName: 'autowork2',
    bestFor: 'Multi-domain work, audits, research, and modular systems',
    strengths: [
      'Breaks large work into discrete tracked units',
      'Each unit gets its own review and test cycle',
      'Thorough coverage across multiple domains',
    ],
    weaknesses: [
      'Can miss scope if a unit is omitted up front',
      'Higher cost due to per-unit overhead',
    ],
    howItWorks:
      'Organizes work into sequential cards moving from backlog through review and testing, followed by a final integration check once every card finishes.',
  },
  {
    id: 'autowork3',
    label: 'Exploratory',
    role: 'Design and strategy',
    description: 'Explores multiple approaches before building',
    commandName: 'autowork3',
    bestFor: 'Design, strategy, architecture, and ambiguous problems',
    strengths: [
      'Fast and cost-effective exploration',
      'Produces clean, well-architected solutions',
      'Compares genuinely distinct approaches before committing',
    ],
    weaknesses: [
      'Upfront exploration adds little on tightly specified tasks',
      'Implementation details may need a follow-up check',
    ],
    howItWorks:
      'Diverges into distinct problem framings and candidate designs, stress-tests them against each other, picks the strongest path, and executes it with tests.',
  },
];

const DEFAULT_AUTOCONTINUE_MODE: AutoContinueMode = 'autowork';

export function useAutoContinue(commands: Command[], onCommand?: (command: Command, args?: string) => boolean | void) {
  const [mode, setMode] = useState<AutoContinueMode | null>(null);
  const algorithms = useMemo(
    () =>
      AUTOCONTINUE_ALGORITHMS.filter(
        (alg) => Array.isArray(commands) && commands.some((c) => c.name === alg.commandName),
      ),
    [commands],
  );
  const current = useMemo(() => algorithms.find((alg) => alg.id === mode) || null, [algorithms, mode]);
  useEffect(() => {
    if (mode && !current) setMode(null);
  }, [mode, current]);
  /** `kept`: the host did not take the command. */
  const dispatch = (text: string): boolean | 'kept' => {
    if (!mode || !onCommand) return false;
    const alg = AUTOCONTINUE_ALGORITHMS.find((a) => a.id === mode);
    const command = alg && commands.find((c) => c.name === alg.commandName);
    if (!command) return false;
    return onCommand(command, text || undefined) === false ? 'kept' : true;
  };
  return { mode, setMode, algorithms, current, dispatch };
}

function InfinityOffIcon({ color, size }: { color: string; size: number }) {
  return (
    <View style={{ width: size, height: size }}>
      <InfinityIcon color={color} size={size} />
      <Svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        style={{ position: 'absolute', left: 0, top: 0 }}>
        <Line x1={22} y1={2} x2={2} y2={22} stroke={color} strokeWidth={1.5} strokeLinecap="round" />
      </Svg>
    </View>
  );
}

function AutoContinueBackdrop(props: React.ComponentProps<typeof SheetBackdrop>) {
  return <SheetBackdrop {...props} opacity={0.4} />;
}

export interface AutoContinueSheetProps {
  visible: boolean;
  onClose: () => void;
  selected: AutoContinueMode | null;
  onSelect: (mode: AutoContinueMode | null) => void;
  algorithms: AutoContinueAlgorithm[];
  isDark: boolean;
}

/** Memoized: the composer around it re-renders on every keystroke and passes stable props. */
export const AutoContinueSheet = React.memo(function AutoContinueSheet({
  visible,
  onClose,
  selected,
  onSelect,
  algorithms,
  isDark,
}: AutoContinueSheetProps) {
  const insets = useSafeAreaInsets();
  const [detailAlg, setDetailAlg] = useState<AutoContinueAlgorithm | null>(null);
  const isActive = selected !== null;
  const currentAlg = algorithms.find((alg) => alg.id === selected) || null;
  const defaultMode = useMemo(() => {
    const preferred = algorithms.find((alg) => alg.id === DEFAULT_AUTOCONTINUE_MODE);
    return preferred?.id ?? algorithms[0]?.id ?? null;
  }, [algorithms]);

  const { height: screenHeight } = useWindowDimensions();
  const fgColor = isDark ? THEME.dark.foreground : THEME.light.foreground;

  // Bridge `visible` prop to the imperative BottomSheetModal API without a
  // mount-time `dismiss()` that leaves gorhom stuck closed.
  const sheetRef = useRef<BottomSheetModal>(null);
  const { isPresented, markDismissed } = useSheetOpenMove(sheetRef, visible);

  const handleSheetDismiss = useCallback(() => {
    const wasPresented = isPresented();
    markDismissed();
    setDetailAlg(null);
    if (wasPresented) onClose();
  }, [isPresented, markDismissed, onClose]);

  const handleBackPress = useCallback(() => {
    if (!detailAlg) return false;
    haptics.tap();
    setDetailAlg(null);
    return true;
  }, [detailAlg]);

  useEffect(() => {
    if (!visible) {
      setDetailAlg(null);
    }
  }, [visible]);

  if (algorithms.length === 0) return null;

  return (
    <KortixBottomSheetModal
      ref={sheetRef}
      title={detailAlg ? detailAlg.label : 'AutoContinue'}
      onBackPress={handleBackPress}
      titleLeading={
        detailAlg ? (
          <SheetBackButton
            onPress={() => {
              haptics.tap();
              setDetailAlg(null);
            }}
          />
        ) : undefined
      }
      titleTrailing={
        detailAlg ? (
          <Button
            variant="ghost"
            size="sm"
            className="rounded-full"
            onPress={() => {
              haptics.selection();
              onSelect(detailAlg.id);
              setDetailAlg(null);
              onClose();
            }}
            accessibilityLabel={`Use ${detailAlg.label}`}>
            <Text>Use</Text>
            <Icon as={CheckIcon} size={16} className="text-foreground" />
          </Button>
        ) : undefined
      }
      enableDynamicSizing
      maxDynamicContentSize={Math.floor(screenHeight * 0.86)}
      enablePanDownToClose={!detailAlg}
      enableOverDrag={false}
      onDismiss={handleSheetDismiss}
      backdropComponent={AutoContinueBackdrop}>
      {detailAlg ? (
        <SheetScrollView
          contentContainerStyle={{
            paddingHorizontal: 16,
            paddingTop: 4,
            paddingBottom: Math.max(insets.bottom, 16) + 12,
            gap: 18,
          }}
          showsVerticalScrollIndicator={false}>
          <SettingsGroup>
            <SettingsRow label="Focus" value={detailAlg.role} />
            <SettingsRow label={detailAlg.bestFor} multiline />
          </SettingsGroup>

          <SettingsGroup title="Strengths">
            {detailAlg.strengths.map((strength) => (
              <SettingsRow key={strength} icon={CheckIcon} label={strength} multiline />
            ))}
          </SettingsGroup>

          <SettingsGroup title="Trade-offs">
            {detailAlg.weaknesses.map((weakness) => (
              <SettingsRow key={weakness} icon={InfoIcon} label={weakness} multiline />
            ))}
          </SettingsGroup>

          <SettingsGroup title="How it works">
            <SettingsRow label={detailAlg.howItWorks} multiline />
          </SettingsGroup>
        </SheetScrollView>
      ) : (
        <SheetScrollView
          contentContainerStyle={{
            paddingHorizontal: 16,
            paddingTop: 4,
            paddingBottom: Math.max(insets.bottom, 16) + 12,
            gap: 18,
          }}
          showsVerticalScrollIndicator={false}>
          <SettingsGroup>
            <SettingsRow
              leading={<InfinityOffIcon color={fgColor} size={20} />}
              label="Off"
              description="Manual — you send each message"
              radio
              checked={!isActive}
              right={null}
              onPress={() => {
                haptics.selection();
                onSelect(null);
                onClose();
              }}
            />
            <SettingsRow
              icon={InfinityIcon}
              label="On"
              description={
                isActive && currentAlg
                  ? `Running ${currentAlg.label}`
                  : 'Pick a mode to continue automatically'
              }
              radio
              checked={isActive}
              right={null}
              onPress={() => {
                haptics.selection();
                if (!isActive && defaultMode) {
                  onSelect(defaultMode);
                }
              }}
            />
          </SettingsGroup>

          <SettingsGroup title="Modes">
            {algorithms.map((alg) => {
              const isSelected = selected === alg.id;
              return (
                <View key={alg.id} className="flex-row items-center">
                  <Pressable
                    onPress={() => {
                      haptics.selection();
                      onSelect(alg.id);
                      onClose();
                    }}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: isSelected }}
                    accessibilityLabel={`${alg.label}, ${alg.description}`}
                    className="flex-1 flex-row items-center py-3 active:bg-accent"
                    style={{ paddingLeft: 22, paddingRight: 8, minHeight: 53 }}>
                    <View className="flex-1">
                      <Text numberOfLines={1}>{alg.label}</Text>
                      <Text variant="muted" className="mt-0.5" numberOfLines={1}>
                        {alg.description}
                      </Text>
                    </View>
                    {isSelected ? (
                      <View className="ml-3">
                        <Icon as={CheckIcon} size={16} className="text-primary" />
                      </View>
                    ) : null}
                  </Pressable>
                  <View className="pr-3">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="rounded-full"
                      accessibilityLabel={`About ${alg.label}`}
                      onPress={() => {
                        haptics.tap();
                        setDetailAlg(alg);
                      }}>
                      <Icon as={InfoIcon} size={18} className="text-muted-foreground" />
                    </Button>
                  </View>
                </View>
              );
            })}
          </SettingsGroup>
        </SheetScrollView>
      )}
    </KortixBottomSheetModal>
  );
});
