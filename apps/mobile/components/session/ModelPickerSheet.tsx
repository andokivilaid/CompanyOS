/**
 * ModelPickerSheet — the agent and model sheet behind the composer's model
 * pill, on the project home and in a thread.
 *
 * One sheet, two tabs (Jay, 2026-09-23), full screen so the tab bar shows:
 * an Agent · Model tab bar pinned at the bottom (`PickerSheet tabs`). It
 * opens on Model. Picking an agent applies it and moves to Model, the way
 * picking an account moves to Projects. The header's agent pill is gone.
 * The Agent tab's `+` (title row, far right) closes the sheet and starts a
 * new session on the shared "configure a new agent" prompt
 * (`newConfigPrompt('agent')`) — web's Agents page "New" does the same.
 * With fewer than two selectable agents (`isSelectableAgent`) and no `+` there is
 * nothing to do on the Agent tab: no tab bar, the sheet is the model list
 * alone. With a `+`, the tab shows even for one agent — a new one is made there.
 *
 * Model tab: a `PickerSheet` of models (grouped by provider when the options
 * carry one). Choosing a model applies and the sheet stays open. `thinking`
 * adds one stepped slider above the list for the active model's thinking
 * levels: Default, then each level. A level applies on release and the sheet
 * stays open.
 * `autoContinue` adds one row under Thinking in a thread: AutoContinue is a
 * per-run autonomy setting, so it lives beside Thinking, not in the `+` sheet.
 */
import * as React from 'react';

import type { SheetRef } from '@/components/kortix/sheet';
import type { FloatingTabItem } from '@/components/navigation/FloatingTabBar';
import { ThinkingSlider, type ModelThinking } from '@/components/session/ThinkingSlider';
import { PickerSheet, type PickerRowOption } from '@/components/session/PickerSheet';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { isSelectableAgent } from '@kortix/sdk';
import { haptics } from '@/lib/haptics';
import { CubeIcon, InfinityIcon, PlusIcon, RobotIcon } from '@/lib/icons';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import type { Agent } from '@/lib/session/runtime-data';
import {
  agentDisplayName,
  type PickerOption,
} from '@/lib/session/composer-config';

/** Agent left, Model right — the switcher's order (Account, Projects). */
const TABS: FloatingTabItem[] = [
  { key: 'agent', label: 'Agent', icon: <Icon as={RobotIcon} size={19} className="text-foreground" /> },
  { key: 'model', label: 'Model', icon: <Icon as={CubeIcon} size={19} className="text-foreground" /> },
];
const AGENT_TAB = 0;
const MODEL_TAB = 1;

interface AgentChoice {
  /** The roster (`@kortix/sdk`); the tab lists its `isSelectableAgent` agents. */
  agents: Agent[];
  /** The agent the next message runs on; its row carries the check. */
  activeName: string | null;
  onSelect: (name: string) => void;
  /** The `+`: start a new session that creates an agent. Omit to hide it. */
  onCreate?: () => void;
}

interface ModelAutoContinue {
  /** The current mode's name, or "Off". */
  value: string;
  /** Opens the AutoContinue sheet. */
  onPress: () => void;
}

interface ModelPickerSheetProps {
  options: PickerOption[];
  /** The model a send would use now; its row carries the check. */
  activeKey: string | null;
  onSelect: (key: string) => void;
  thinking?: ModelThinking;
  /** "Connect provider" in the empty state: the project offers no model. */
  onConnect?: () => void;
  /** The Agent tab: the project config's agents (`projectConfigAgentsToRuntimeAgents`). */
  agent?: AgentChoice;
  /** The thread's AutoContinue row, under Thinking. */
  autoContinue?: ModelAutoContinue;
}

/** Memoized: the composer around it re-renders on every keystroke and passes stable props. */
export const ModelPickerSheet = React.memo(React.forwardRef<SheetRef, ModelPickerSheetProps>(
  ({ options, activeKey, onSelect, thinking, onConnect, agent, autoContinue }, ref) => {
    const pickerRef = React.useRef<SheetRef>(null);
    const [tab, setTab] = React.useState(MODEL_TAB);

    const agentOptions = React.useMemo<PickerRowOption[]>(
      () =>
        (agent?.agents ?? [])
          .filter(isSelectableAgent)
          .map((a) => ({
            key: a.name,
            label: agentDisplayName(a.name, a.title),
            ...(a.description ? { description: a.description } : null),
          })),
      [agent?.agents],
    );
    const hasAgentTab = !!agent && (agentOptions.length >= 2 || !!agent.onCreate);
    const onAgentTab = hasAgentTab && tab === AGENT_TAB;

    // Every open starts on Model: the pill the user tapped names the model.
    React.useImperativeHandle(ref, () => ({
      open: () => {
        setTab(MODEL_TAB);
        pickerRef.current?.open();
      },
      close: () => pickerRef.current?.close(),
    }));

    const tabs = React.useMemo(
      () => (hasAgentTab ? { items: TABS, activeIndex: tab, onSelect: setTab } : undefined),
      [hasAgentTab, tab],
    );

    const onAgent = onAgentTab && !!agent;
    const pickerProps = onAgent
      ? {
          title: 'Agent',
          options: agentOptions,
          activeKey: agent?.activeName,
          searchLabel: 'Search agents',
          emptyLabel: 'No matching agents',
          // Web's copy (model-selector.tsx, the truly-empty state) is the
          // Model tab's alone.
          empty: undefined as { title: string; actionLabel: string; onAction: () => void } | undefined,
        }
      : {
          title: 'Model',
          options,
          activeKey,
          searchLabel: 'Search models',
          emptyLabel: 'No matching models',
          empty: onConnect
            ? { title: 'No models available', actionLabel: 'Connect provider', onAction: onConnect }
            : undefined,
        };

    return (
      <PickerSheet
        ref={pickerRef}
        {...pickerProps}
        onSelect={
          onAgent
            ? (name) => {
                // An agent is picked on the way to a model: go straight there.
                agent?.onSelect(name);
                setTab(MODEL_TAB);
              }
            : onSelect
        }
        // Stays open after a pick (Jay, 2026-09-21): the check moves, the
        // Thinking slider switches to the new model's levels, and the user
        // closes the sheet with a swipe or a tap outside when done.
        closeOnSelect={false}
        tabs={tabs}
        titleTrailing={
          onAgent && agent?.onCreate ? (
            <Button
              variant="ghost"
              size="icon"
              className="rounded-full"
              onPress={() => {
                haptics.tap();
                pickerRef.current?.close();
                agent.onCreate?.();
              }}
              accessibilityLabel="New agent"
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
              <Icon as={PlusIcon} size={20} className="text-foreground" />
            </Button>
          ) : undefined
        }>
        {!onAgent ? (
          <>
            {thinking && thinking.levels.length > 0 ? <ThinkingSlider {...thinking} /> : null}
            {autoContinue ? (
              <SettingsGroup>
                <SettingsRow
                  icon={InfinityIcon}
                  label="AutoContinue"
                  value={autoContinue.value}
                  onPress={autoContinue.onPress}
                />
              </SettingsGroup>
            ) : null}
          </>
        ) : null}
      </PickerSheet>
    );
  },
));
ModelPickerSheet.displayName = 'ModelPickerSheet';
