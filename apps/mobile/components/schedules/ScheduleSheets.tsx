import { useMemo, useState } from 'react';
import { Pressable, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { type TriggerControls } from '@kortix/sdk';
import {
  ClockIcon as Clock,
  PauseIcon as Pause,
  PlayIcon as Play,
  TrashIcon as Trash2,
} from '@/lib/icons';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Text } from '@/components/ui/text';
import { useConfirmDialog } from '@/components/kortix/confirm-dialog';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { PinnedBar, usePinnedBarInset } from '@/components/kortix/pinned-bar';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { SheetTitleRow, useSheetBackground } from '@/components/kortix/sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { SheetTextInput } from '@/components/kortix/SheetInput';
import { POP_IN, PUSH_IN } from '@/components/kortix/sheet-push';
import { SheetSelectField } from '@/components/kortix/sheet-select-field';
import { useToast } from '@/components/kortix/toast-provider';
import { AgentPickerField, ModelPickerField } from '@/components/pages/TriggerAgentModelFields';
import { PromptEditView, PromptPreview } from '@/components/pages/TriggerPromptField';
import { NATIVE_DATE_PICKER_AVAILABLE, NativeDatePicker } from '@/components/schedules/NativeDatePicker';
import { useSheetBottomPadding } from '@/hooks/useSheetKeyboard';
import { haptics } from '@/lib/haptics';
import {
  useCreateProjectTrigger,
  useDeleteProjectTrigger,
  useFireProjectTrigger,
  useUpdateProjectTrigger,
} from '@/lib/projects/hooks';
import type { ProjectTrigger } from '@/lib/projects/projects-client';
import {
  deviceTimezone,
  normalizeCron,
  timezoneOptions,
  toFiveFieldCron,
} from '@/lib/projects/schedule-input';
import {
  CRON_PRESETS,
  DEFAULT_CRON,
  RUN_AT_PRESETS,
  cronTimeOfDay,
  defaultRunAt,
  describeCron,
  describeRunAt,
  isFutureRunAt,
  relativeTime,
  sameCronDays,
  withCronTimeOfDay,
} from '@/lib/projects/triggers-format';

/** The detail sheet's pinned action row: `Button size="lg"`, 44pt. */
const ACTION_BAR_HEIGHT = 44;

const TRIGGER_TYPE_LABEL: Record<ProjectTrigger['type'], string> = {
  cron: 'Schedule',
  webhook: 'Webhook',
  event: 'Event',
  app: 'App',
  change_request: 'Change request',
  log: 'Log',
  monitor: 'Monitor',
};

// ─── Create schedule ──────────────────────────────────────────────────────────

export function ScheduleCreateSheet({
  projectId,
  onClose,
  isDark,
}: {
  projectId: string;
  onClose: () => void;
  isDark: boolean;
}) {
  const footerPadding = useSheetBottomPadding();
  const create = useCreateProjectTrigger(projectId);

  const [mode, setMode] = useState<'recurring' | 'once'>('recurring');
  // The field shows the usual 5-field cron; `normalizeCron` sends the stored
  // 6-field form (COR-155).
  const [cron, setCron] = useState(() => toFiveFieldCron(DEFAULT_CRON));
  const [runAt, setRunAt] = useState<string | null>(null);
  // The device's zone, not UTC (COR-155). The picker lists it first when the
  // fixed list lacks it.
  const [timezone, setTimezone] = useState(deviceTimezone);
  const zones = useMemo(() => timezoneOptions(deviceTimezone()).map((tz) => ({ value: tz, label: tz })), []);
  const cronResult = useMemo(() => normalizeCron(cron), [cron]);
  // A daily or weekly schedule: its time of day, set by the native picker.
  const timeOfDay = cronResult.ok ? cronTimeOfDay(cronResult.cron) : null;
  // The one-off picker offers nothing before the sheet opened.
  const [openedAt] = useState(() => new Date());
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [agent, setAgent] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const canSave =
    name.trim().length > 0 &&
    prompt.trim().length > 0 &&
    (mode === 'recurring' ? cronResult.ok : isFutureRunAt(runAt, Date.now())) &&
    !create.isPending;

  const handleSave = () => {
    if (!canSave) return;
    setErr(null);
    haptics.tap();
    create.mutate(
      {
        name: name.trim(),
        type: 'cron',
        prompt_template: prompt,
        ...(agent ? { agent } : {}),
        ...(model ? { model } : {}),
        enabled: true,
        ...(mode === 'recurring' && cronResult.ok
          ? { cron: cronResult.cron, timezone }
          : { run_at: runAt!, timezone }),
      },
      {
        onSuccess: () => {
          haptics.success();
          onClose();
        },
        onError: (e: any) => setErr(e?.message || 'Could not create schedule.'),
      },
    );
  };

  return (
    <View className="flex-1">
      <SheetTitleRow
        title="New schedule"
        onClose={() => {
          haptics.tap();
          onClose();
        }}
      />

      <SheetScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: 16 }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled">
        <Tabs
          value={mode}
          onValueChange={(next) => {
            haptics.selection();
            setMode(next as 'recurring' | 'once');
            // The native picker shows a time at once: it is the value until changed.
            if (next === 'once' && !runAt && NATIVE_DATE_PICKER_AVAILABLE) {
              setRunAt(defaultRunAt(Date.now()).toISOString());
            }
          }}
          className="mb-4">
          <TabsList className="w-full">
            <TabsTrigger value="recurring" className="flex-1">
              <Text>Recurring</Text>
            </TabsTrigger>
            <TabsTrigger value="once" className="flex-1">
              <Text>Run once</Text>
            </TabsTrigger>
          </TabsList>
        </Tabs>

        {mode === 'recurring' ? (
          <>
            <Text variant="muted" className="mb-2 px-1">
              Schedule
            </Text>
            <View className="mb-3 flex-row flex-wrap gap-2">
              {CRON_PRESETS.map((p) => {
                const on = cronResult.ok && (cronResult.cron === p.cron || sameCronDays(cronResult.cron, p.cron));
                // A daily or weekly chip keeps the time already picked, and its
                // label names that time ("Weekdays at 14:30").
                const next = !timeOfDay || !cronTimeOfDay(p.cron) ? p.cron : withCronTimeOfDay(p.cron, timeOfDay);
                const label = next === p.cron ? p.label : describeCron(next);
                return (
                  <Pressable
                    key={p.cron}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={label}
                    accessibilityState={{ selected: on }}
                    onPress={() => {
                      haptics.selection();
                      setCron(toFiveFieldCron(next));
                    }}
                    className={
                      on
                        ? 'rounded-full bg-primary px-3 py-2'
                        : 'rounded-full bg-secondary px-3 py-2 active:bg-accent'
                    }>
                    <Text
                      variant="small"
                      className={on ? 'leading-5 text-primary-foreground' : 'leading-5 text-foreground'}>
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            {timeOfDay && cronResult.ok && NATIVE_DATE_PICKER_AVAILABLE ? (
              <View className="mb-3">
                <NativeDatePicker
                  title="Time"
                  components={['hourAndMinute']}
                  value={new Date(2000, 0, 1, timeOfDay.hour, timeOfDay.minute)}
                  onChange={(date) =>
                    setCron(
                      toFiveFieldCron(
                        withCronTimeOfDay(cronResult.cron, { hour: date.getHours(), minute: date.getMinutes() }),
                      ),
                    )
                  }
                />
              </View>
            ) : null}
            <Text variant="muted" className="mb-1.5 px-1">
              Custom cron
            </Text>
            <SheetTextInput
              mono
              value={cron}
              onChangeText={setCron}
              placeholder="0 9 * * *"
              autoCapitalize="none"
              autoCorrect={false}
              accessibilityLabel="Custom cron"
            />
            {!cronResult.ok ? (
              <Text variant="small" className="mt-1.5 leading-5 text-destructive">
                {cronResult.error}
              </Text>
            ) : null}

            <Text variant="muted" className="mb-1.5 mt-4 px-1">
              Timezone
            </Text>
            <SheetSelectField
              label="Timezone"
              selected={{ value: timezone, label: timezone }}
              options={zones}
              placeholder="Timezone"
              onChange={setTimezone}
            />
          </>
        ) : (
          <>
            <Text variant="muted" className="mb-2 px-1">
              Run once
            </Text>
            <View className="mb-2.5 flex-row flex-wrap gap-2">
              {RUN_AT_PRESETS.map((p) => (
                <Pressable
                  key={p.label}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={p.label}
                  onPress={() => {
                    haptics.selection();
                    setRunAt(new Date(Date.now() + p.offset).toISOString());
                  }}
                  className="rounded-full bg-secondary px-3 py-2 active:bg-accent">
                  <Text variant="small" className="leading-5 text-foreground">
                    {p.label}
                  </Text>
                </Pressable>
              ))}
            </View>
            {NATIVE_DATE_PICKER_AVAILABLE ? (
              <NativeDatePicker
                title="Date and time"
                components={['date', 'hourAndMinute']}
                value={runAt ? new Date(runAt) : defaultRunAt(Date.now())}
                minimumDate={openedAt}
                onChange={(date) => setRunAt(date.toISOString())}
              />
            ) : (
              <Text variant={runAt ? 'small' : 'muted'} className={runAt ? 'leading-5 text-primary' : undefined}>
                {runAt ? describeRunAt(runAt) : 'Pick when it should fire.'}
              </Text>
            )}
            {NATIVE_DATE_PICKER_AVAILABLE && runAt && !isFutureRunAt(runAt, Date.now()) ? (
              <Text variant="small" className="mt-1.5 leading-5 text-destructive">
                Pick a time at least a minute from now.
              </Text>
            ) : null}
          </>
        )}

        <Text variant="muted" className="mb-1.5 mt-4 px-1">
          Name
        </Text>
        <SheetTextInput
          value={name}
          onChangeText={setName}
          placeholder="Daily digest"
          maxLength={64}
          accessibilityLabel="Name"
        />

        <Text variant="muted" className="mb-1.5 mt-4 px-1">
          Prompt
        </Text>
        <SheetTextInput
          value={prompt}
          onChangeText={setPrompt}
          placeholder="What should the agent do when this fires?"
          multiline
          accessibilityLabel="Prompt"
          style={{
            height: undefined,
            minHeight: 96,
            borderRadius: 16,
            paddingTop: 12,
            paddingBottom: 12,
            textAlignVertical: 'top',
          }}
        />

        <AgentPickerField projectId={projectId} value={agent} onChange={setAgent} isDark={isDark} />
        <ModelPickerField projectId={projectId} value={model} onChange={setModel} isDark={isDark} />

        {err ? (
          <View className="mt-3.5 rounded-xl bg-destructive/15 p-3">
            <Text variant="small" className="leading-5 text-destructive">
              {err}
            </Text>
          </View>
        ) : null}
      </SheetScrollView>

      <View className="px-4 pt-3" style={{ paddingBottom: footerPadding }}>
        <Button size="lg" onPress={handleSave} disabled={!canSave} className="rounded-full">
          {create.isPending ? <KortixLoader size="small" forceTheme={isDark ? 'light' : 'dark'} /> : null}
          <Text>Create schedule</Text>
        </Button>
      </View>
    </View>
  );
}

// ─── Schedule detail ──────────────────────────────────────────────────────────

export function ScheduleDetailSheet({
  projectId,
  trigger,
  controls,
  onClose,
}: {
  projectId: string;
  trigger: ProjectTrigger;
  /** Which controls the viewer gets: one leaf per control. */
  controls: TriggerControls;
  onClose: () => void;
  isDark: boolean;
}) {
  const sheetBackground = useSheetBackground();
  const { canFire, canUpdate, canDelete } = controls;
  const hasActions = canFire || canUpdate || canDelete;
  const barInset = usePinnedBarInset(hasActions ? ACTION_BAR_HEIGHT : 0);
  const fire = useFireProjectTrigger(projectId);
  const update = useUpdateProjectTrigger(projectId);
  const del = useDeleteProjectTrigger(projectId);
  const toast = useToast();
  const { confirm, dialog: confirmDialog } = useConfirmDialog();
  const [editingPrompt, setEditingPrompt] = useState(false);
  // The detail slides back in only after the editor was open, never on first open.
  const [returning, setReturning] = useState(false);
  const closePromptEditor = () => {
    setReturning(true);
    setEditingPrompt(false);
  };

  const isCron = trigger.type === 'cron';
  const oneOff = !!trigger.run_at;
  const eventSummary = trigger.event
    ? [trigger.event.connector, trigger.event.type].filter(Boolean).join(' · ') || 'Event'
    : null;

  // Every schedule toast names the trigger, behind its clock (web's trigger toast).
  const entity = { icon: Clock, label: trigger.name || trigger.slug };

  const handleFire = () => {
    haptics.tap();
    fire.mutate(trigger.slug, {
      onSuccess: (res) => {
        if (res.status === 'failed') {
          toast.error('Unable to fire the trigger', { entity, description: res.error || res.reason || 'Try again.' });
        } else {
          toast.success(res.status === 'queued' ? 'Trigger queued' : 'Trigger fired', { entity });
        }
      },
      onError: (e: any) => toast.error('Unable to fire the trigger', { entity, description: e?.message || 'Try again.' }),
    });
  };
  const togglePaused = () => {
    haptics.tap();
    update.mutate(
      { slug: trigger.slug, input: { enabled: !trigger.enabled } },
      {
        onError: (e: any) =>
          toast.error('Unable to update the trigger', { entity, description: e?.message || 'Try again.' }),
      },
    );
  };
  const handleSavePrompt = (next: string) => {
    haptics.tap();
    update.mutate(
      { slug: trigger.slug, input: { prompt_template: next } },
      {
        onSuccess: closePromptEditor,
        onError: (e: any) =>
          toast.error('Unable to save the prompt', { entity, description: e?.message || 'Try again.' }),
      },
    );
  };
  const handleAgentChange = (agent: string) => {
    update.mutate(
      { slug: trigger.slug, input: { agent } },
      {
        onError: (e: any) =>
          toast.error('Unable to change the agent', { entity, description: e?.message || 'Try again.' }),
      },
    );
  };
  const handleModelChange = (model: string | null) => {
    update.mutate(
      { slug: trigger.slug, input: { model } },
      {
        onError: (e: any) =>
          toast.error('Unable to change the model', { entity, description: e?.message || 'Try again.' }),
      },
    );
  };
  const handleDelete = () => {
    confirm({
      title: `Remove “${trigger.name || trigger.slug}”?`,
      description: 'Its future runs stop.',
      confirmLabel: 'Remove',
      destructive: true,
      onConfirm: () => {
        haptics.medium();
        del.mutate(trigger.slug, {
          onSuccess: onClose,
          onError: (e: any) =>
            toast.error('Unable to remove the trigger', { entity, description: e?.message || 'Try again.' }),
        });
      },
    });
  };

  if (editingPrompt) {
    return (
      <Animated.View key="prompt" entering={PUSH_IN} style={{ flex: 1 }}>
        <PromptEditView
          value={trigger.prompt_template}
          placeholders="{{ message.text }} · {{ fired_at }}"
          saving={update.isPending}
          onSave={handleSavePrompt}
          onBack={closePromptEditor}
        />
      </Animated.View>
    );
  }

  return (
    <Animated.View key="detail" entering={returning ? POP_IN : undefined} style={{ flex: 1 }}>
      {/* No status badge and no slug here (Jay, 2026-09-22): the title names the
          trigger, and the pause button below says whether it runs. */}
      <SheetTitleRow
        title={trigger.name || trigger.slug}
        onClose={() => {
          haptics.tap();
          onClose();
        }}
      />

      <View className="flex-1">
        <SheetScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: barInset, gap: 16 }}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled">
          {isCron ? (
            <SettingsGroup>
              <SettingsRow label="Runs" value={oneOff ? describeRunAt(trigger.run_at) : describeCron(trigger.cron)} />
              {!oneOff && trigger.cron ? <SettingsRow label="Cron" value={trigger.cron} /> : null}
              {!oneOff && trigger.timezone ? <SettingsRow label="Time zone" value={trigger.timezone} /> : null}
            </SettingsGroup>
          ) : (
            <SettingsGroup>
              <SettingsRow label="Type" value={TRIGGER_TYPE_LABEL[trigger.type] ?? trigger.type} />
              {trigger.type === 'webhook' && trigger.webhook_url ? (
                <SettingsRow label="Webhook URL" value={trigger.webhook_url} />
              ) : null}
              {trigger.type === 'event' && eventSummary ? (
                <SettingsRow label="Event" value={eventSummary} />
              ) : null}
              {trigger.type === 'app' && trigger.app ? <SettingsRow label="App" value={trigger.app} /> : null}
            </SettingsGroup>
          )}

          <PromptPreview
            value={trigger.prompt_template}
            onEdit={canUpdate ? () => setEditingPrompt(true) : undefined}
          />

          <AgentPickerField
            projectId={projectId}
            value={trigger.agent}
            onChange={handleAgentChange}
            disabled={!canUpdate}
            flush
          />
          <ModelPickerField
            projectId={projectId}
            value={trigger.model}
            onChange={handleModelChange}
            disabled={!canUpdate}
            flush
          />

          <SettingsGroup>
            <SettingsRow label="Last fired" value={relativeTime(trigger.last_fired_at)} />
            <SettingsRow label="Source" value={trigger.path} />
          </SettingsGroup>
        </SheetScrollView>

        {/* Pinned action bar, floating over a fade of the sheet, the content
            scrolling under it — the agent and skill detail's fade (Jay,
            2026-09-22). Fire now · pause or resume · delete, each on its own
            leaf. Without Fire now, Pause/Resume takes its full-width slot; with
            no control at all there is no bar. */}
        {hasActions ? (
          <PinnedBar controlHeight={ACTION_BAR_HEIGHT} background={sheetBackground} className="gap-3 px-4">
            {canFire ? (
              <Button size="lg" onPress={handleFire} disabled={fire.isPending} className="min-w-0 flex-1 rounded-full">
                <Icon as={Play} size={16} className="text-primary-foreground" />
                <Text>{fire.isPending ? 'Firing…' : 'Fire now'}</Text>
              </Button>
            ) : null}
            {canUpdate ? (
              <Button
                variant="secondary"
                size="lg"
                className="min-w-0 flex-1 rounded-full"
                onPress={togglePaused}
                disabled={update.isPending}
                accessibilityLabel={trigger.enabled ? 'Pause schedule' : 'Resume schedule'}>
                <Icon as={trigger.enabled ? Pause : Play} size={16} className="text-foreground" />
                <Text>{trigger.enabled ? 'Pause' : 'Resume'}</Text>
              </Button>
            ) : null}
            {canDelete ? (
              <Button
                variant="secondary"
                size="icon-lg"
                className="rounded-full"
                onPress={handleDelete}
                disabled={del.isPending}
                accessibilityLabel="Delete schedule">
                <Icon as={Trash2} size={18} className="text-destructive" />
              </Button>
            ) : null}
          </PinnedBar>
        ) : null}
      </View>
      {confirmDialog}
    </Animated.View>
  );
}
