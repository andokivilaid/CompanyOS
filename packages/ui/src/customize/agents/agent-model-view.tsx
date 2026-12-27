'use client';

/**
 * The agent page's Model view, in the Settings dialect the rest of the agent
 * page uses (`EditorSection` in `panel` style): a title per group, no
 * sentence under it, and the settings as rows in one bordered group. The
 * model (the project default or a pinned one) and its thinking effort, then
 * sampling and limits, then the provider options. Every control writes the
 * page's draft through `setOc`, the same keys `ModelSection` writes.
 *
 * With `kortix_v2_ux` on (`simple`) the pane is shorter: Model, Thinking effort
 * and Step limit, with sampling and provider options read-only
 * (`SimpleModelView`).
 */

import { type RuntimeAgentConfig, modelRefToKey } from '@kortix/sdk';
import { flattenModels, modelKeyToWire, modelProviderMode, useModelDefaults, useRuntimeProviders } from '@kortix/sdk/react';
import { type ReactNode, useState } from 'react';

import { useTranslations as useI18nTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Input } from '../../primitives/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Slider } from '../../primitives/slider';
import { Textarea } from '../../primitives/textarea';
import { ModelSelector } from '../../session/models/model-selector';
import { isSliderAtDefault } from '../sections/view/agent-editor-basics-fields';
import {
  EditorSection,
  EditorSectionStyleProvider,
  InlineAction,
  SettingBlock,
  SettingRow,
} from '../sections/view/agent-editor-primitives';
import { modelPaneRows, modelTuning, resetOptions, resetTuning } from './agent-model-tuning';

type SetRuntime = <K extends keyof RuntimeAgentConfig>(key: K, value: RuntimeAgentConfig[K]) => void;

/** The select's value for "no variant": the model decides. */
const AUTO = '__auto__';
/** Duration syntax the program timeout field parses (`parseDurationSeconds`), not copy. */
const TIMEOUT_EXAMPLE = '30m';

/** A slider that can be unset: `—` and no Reset while it follows the default. */
function SliderField({
  label,
  help,
  value,
  fallback,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  help: ReactNode;
  value: number | undefined;
  fallback: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number | undefined) => void;
}) {
  const t = useI18nTranslations('agentEditor.modelView');
  return (
    <SettingBlock label={label} help={help}>
      <div className="flex items-center gap-4">
        <Slider
          className="flex-1"
          value={[value ?? fallback]}
          min={min}
          max={max}
          step={step}
          thumbLabel={label}
          formatValue={(v) => v.toFixed(2)}
          onValueChange={([v]) => onChange(v)}
        />
        <div className="flex w-24 shrink-0 items-baseline justify-end gap-2.5 text-sm tabular-nums">
          {isSliderAtDefault(value, fallback) ? null : (
            <button
              type="button"
              onClick={() => onChange(undefined)}
              className="text-muted-foreground hover:text-foreground transition-colors duration-fast"
            >
              {t('reset')}
            </button>
          )}
          <span className={value === undefined ? 'text-muted-foreground' : 'text-foreground'}>
            {value === undefined ? '—' : value.toFixed(2)}
          </span>
        </div>
      </div>
    </SettingBlock>
  );
}

/** `options` as JSON: the draft changes only when the text parses to an object. */
function ProviderOptions({
  value,
  onChange,
}: {
  value: Record<string, unknown> | undefined;
  onChange: (next: Record<string, unknown> | undefined) => void;
}) {
  const tTabs = useI18nTranslations('agentEditor.tabs');
  const [text, setText] = useState(() => (value ? JSON.stringify(value, null, 2) : ''));
  const [invalid, setInvalid] = useState(false);
  const commit = (next: string) => {
    setText(next);
    if (!next.trim()) {
      setInvalid(false);
      return onChange(undefined);
    }
    try {
      const parsed: unknown = JSON.parse(next);
      const ok = !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
      setInvalid(!ok);
      if (ok) onChange(parsed as Record<string, unknown>);
    } catch {
      setInvalid(true);
    }
  };
  return (
    // The section title names it; the row holds the rule and the field.
    <div className="space-y-2.5 px-4 py-3">
      <p className="text-muted-foreground text-xs leading-normal text-pretty">{tTabs('providerOptionsHelp')}</p>
      <Textarea
        aria-label={tTabs('providerOptions')}
        value={text}
        placeholder={JSON.stringify({ reasoning: 'high' })}
        className="min-h-20 font-mono text-xs"
        aria-invalid={invalid || undefined}
        onChange={(e) => commit(e.target.value)}
      />
      {invalid ? <p className="text-destructive text-xs">{tTabs('providerOptionsInvalid')}</p> : null}
    </div>
  );
}

/** A program agent's command (`run`): what each turn runs in place of a model. */
export interface AgentProgram {
  command: string;
  onChange: (command: string) => void;
  /** `timeout`, a duration (`30m`); undefined follows the default. */
  timeout: string | undefined;
  onTimeoutChange: (timeout: string | undefined) => void;
}

function ProgramView({ program, footer }: { program: AgentProgram; footer?: ReactNode }) {
  const t = useI18nTranslations('agentEditor.modelView');
  return (
    <EditorSectionStyleProvider value="panel">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
        <EditorSection title={t('programTitle')} lead>
          <SettingBlock label={t('programCommand')} help={t('programHelp')}>
            <Input
              aria-label={t('programCommand')}
              value={program.command}
              spellCheck={false}
              className="font-mono text-xs"
              onChange={(e) => program.onChange(e.target.value)}
            />
          </SettingBlock>
          <SettingRow label={t('programTimeout')} help={t('programTimeoutHelp')}>
            <Input
              aria-label={t('programTimeout')}
              value={program.timeout ?? ''}
              placeholder={TIMEOUT_EXAMPLE}
              spellCheck={false}
              className="font-mono text-xs"
              onChange={(e) => program.onTimeoutChange(e.target.value.trim() || undefined)}
            />
          </SettingRow>
        </EditorSection>
        {footer}
      </div>
    </EditorSectionStyleProvider>
  );
}

export function AgentModelView({
  oc,
  setOc,
  footer,
  program,
  pinOnly,
  simple = false,
  projectId,
  agentName,
}: {
  oc: RuntimeAgentConfig;
  setOc: SetRuntime;
  footer?: ReactNode;
  /** Set for a program agent: the view shows its command instead of the model. */
  program?: AgentProgram;
  /**
   * Only the model pin: the one model setting a Personal agent's owner may
   * change without `project.agent.write` (it saves through the Bot API).
   */
  pinOnly?: boolean;
  /** The editor with `kortix_v2_ux` on: Model, Thinking effort and Step limit, tuning read-only. */
  simple?: boolean;
  /** The simple pane reads the model an unpinned agent inherits, to know its thinking-effort variants. */
  projectId?: string;
  agentName?: string;
}) {
  if (program) return <ProgramView program={program} />;
  if (simple) return <SimpleModelView oc={oc} setOc={setOc} footer={footer} pinOnly={pinOnly} projectId={projectId} agentName={agentName} />;
  return <ModelView oc={oc} setOc={setOc} footer={footer} pinOnly={pinOnly} />;
}

/** The models the runtime offers, the pinned one, and its thinking-effort variants. */
function usePinnedModel(oc: RuntimeAgentConfig) {
  const { data: providers } = useRuntimeProviders();
  const models = flattenModels(providers, { providerMode: modelProviderMode(providers) });
  const pinned = oc.model ? modelRefToKey(oc.model) : null;
  const pinnedModel = pinned
    ? models.find((m) => m.providerID === pinned.providerID && m.modelID === pinned.modelID)
    : undefined;
  // The pinned model's published variants: the composer's thinking-effort choices.
  const variants = pinnedModel?.variants ? Object.keys(pinnedModel.variants) : [];
  return { providers, models, pinned, pinnedModel, variants };
}

/**
 * The simple Model pane (`kortix_v2_ux` on): one group of rows, each control at
 * the row's right edge, no card around them.
 *
 *  - Model: the workspace default or a pinned model.
 *  - Thinking effort: only when the pinned model lists variants, or a variant
 *    is already set (`showThinkingEffort`).
 *  - Step limit: a number.
 *  - Tuning: read-only. Temperature and Top-p have no control; a value set in
 *    kortix.yaml is listed with Reset, which clears it in the draft.
 *
 * Provider options have no control: the pi runtime does not apply them. A
 * value set in kortix.yaml gets one muted line that says so, with Reset.
 */
function SimpleModelView({
  oc,
  setOc,
  footer,
  pinOnly = false,
  projectId,
  agentName,
}: {
  oc: RuntimeAgentConfig;
  setOc: SetRuntime;
  footer?: ReactNode;
  pinOnly?: boolean;
  projectId?: string;
  agentName?: string;
}) {
  const t = useI18nTranslations('agentEditor.modelView');
  const { providers, models, pinned, variants: pinnedVariants } = usePinnedModel(oc);
  // Unpinned, the agent runs the model it inherits: its variants decide Thinking effort.
  const defaults = useModelDefaults(pinned ? null : projectId);
  const inherited = pinned ? undefined : defaults.resolveDefaultFor(agentName);
  const inheritedModel = inherited
    ? models.find((m) => m.providerID === inherited.providerID && m.modelID === inherited.modelID)
    : undefined;
  const variants = pinned ? pinnedVariants : inheritedModel?.variants ? Object.keys(inheritedModel.variants) : [];
  const tuning = modelTuning(oc);
  // `pinned` here means "the effective model is known": unknown, the row stays.
  const shown = new Set(modelPaneRows({ oc, variants, pinOnly, pinned: !!pinned || !!inheritedModel }));
  const samplingLabel = { temperature: t('temperature'), top_p: t('topP') } as const;

  return (
    <EditorSectionStyleProvider value="flush">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
        <EditorSection title={t('title')} lead>
          <SettingRow
            label={t('title')}
            help={
              pinned ? (
                <>
                  {t('pinned')} · <InlineAction onClick={() => setOc('model', undefined)}>{t('followDefault')}</InlineAction>
                </>
              ) : (
                t('followsDefault')
              )
            }
          >
            <ModelSelector
              models={models}
              providers={providers}
              selectedModel={pinned}
              unsetLabel={t('pinModel')}
              triggerVariant="secondary"
              onSelect={(m) => setOc('model', m ? modelKeyToWire(m) : undefined)}
            />
          </SettingRow>
          {shown.has('thinkingEffort') ? (
            <SettingRow label={t('thinkingEffort')} help={oc.variant ? t('effortSetHelp') : t('effortAutoHelp')}>
              {variants.length > 0 ? (
                <Select
                  value={oc.variant || AUTO}
                  onValueChange={(v) => setOc('variant', v === AUTO ? undefined : v)}
                >
                  <SelectTrigger aria-label={t('thinkingEffort')} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={AUTO}>{t('auto')}</SelectItem>
                    {/* A saved value the model does not list still shows, so Auto can clear it. */}
                    {(oc.variant && !variants.includes(oc.variant) ? [...variants, oc.variant] : variants).map((v) => (
                      <SelectItem key={v} value={v} className="capitalize">
                        {v}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  aria-label={t('thinkingEffort')}
                  value={oc.variant ?? ''}
                  placeholder={t('auto')}
                  onChange={(e) => setOc('variant', e.target.value || undefined)}
                />
              )}
            </SettingRow>
          ) : null}
          {shown.has('stepLimit') ? (
            <SettingRow label={t('stepLimit')} help={t('stepLimitHelp')}>
              <StepLimitInput oc={oc} setOc={setOc} />
            </SettingRow>
          ) : null}
          {shown.has('tuning') ? (
            <SettingRow
              label={t('tuning')}
              help={tuning.sampling.map((item) => `${samplingLabel[item.key]} ${item.value}`).join(' · ')}
            >
              <Button
                variant="secondary"
                onClick={() => resetTuning(setOc)}
              >
                {t('reset')}
              </Button>
            </SettingRow>
          ) : null}
        </EditorSection>
        {shown.has('optionsNotApplied') ? (
          <p className="text-muted-foreground text-xs text-pretty" data-testid="agent-model-options-not-applied">
            {t('optionsNotApplied')} <InlineAction onClick={() => resetOptions(setOc)}>{t('reset')}</InlineAction>
          </p>
        ) : null}
        {footer}
      </div>
    </EditorSectionStyleProvider>
  );
}

/** The step limit: a number, empty for no limit. */
function StepLimitInput({ oc, setOc }: { oc: RuntimeAgentConfig; setOc: SetRuntime }) {
  const t = useI18nTranslations('agentEditor.modelView');
  return (
    <div className="relative w-full">
      <Input
        aria-label={t('stepLimit')}
        type="number"
        min={1}
        value={oc.steps ?? ''}
        placeholder={t('noLimit')}
        className="pr-12 tabular-nums"
        onChange={(e) => setOc('steps', e.target.value ? Math.max(1, Number(e.target.value)) : undefined)}
      />
      <span className="text-muted-foreground pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-xs">
        {t('steps')}
      </span>
    </div>
  );
}

function ModelView({
  oc,
  setOc,
  footer,
  pinOnly = false,
}: {
  oc: RuntimeAgentConfig;
  setOc: SetRuntime;
  footer?: ReactNode;
  pinOnly?: boolean;
}) {
  const t = useI18nTranslations('agentEditor.modelView');
  const tTabs = useI18nTranslations('agentEditor.tabs');
  const { providers, models, pinned, pinnedModel, variants } = usePinnedModel(oc);

  return (
    <EditorSectionStyleProvider value="panel">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
        <EditorSection title={t('title')} lead>
          <SettingRow
            label={pinned ? (pinnedModel?.modelName ?? pinned.modelID) : t('projectDefault')}
            help={
              pinned ? (
                <>
                  {t('pinned')} ·{' '}
                  <button
                    type="button"
                    onClick={() => setOc('model', undefined)}
                    className="text-foreground decoration-border hover:decoration-foreground underline underline-offset-4 transition-colors"
                  >
                    {t('followDefault')}
                  </button>
                </>
              ) : (
                t('followsDefault')
              )
            }
          >
            <div className="flex sm:justify-end">
              <ModelSelector
                models={models}
                providers={providers}
                selectedModel={pinned}
                unsetLabel={t('pinModel')}
                triggerVariant="secondary"
                onSelect={(m) => setOc('model', m ? modelKeyToWire(m) : undefined)}
              />
            </div>
          </SettingRow>
          {pinOnly ? null : (
            <SettingRow
              label={t('thinkingEffort')}
              help={variants.length > 0 ? (oc.variant ? t('effortSetHelp') : t('effortAutoHelp')) : t('effortNoVariantsHelp')}
            >
              {variants.length > 0 ? (
                <Select
                  value={oc.variant && variants.includes(oc.variant) ? oc.variant : AUTO}
                  onValueChange={(v) => setOc('variant', v === AUTO ? undefined : v)}
                >
                  <SelectTrigger aria-label={t('thinkingEffort')} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={AUTO}>{t('auto')}</SelectItem>
                    {variants.map((v) => (
                      <SelectItem key={v} value={v} className="capitalize">
                        {v}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  aria-label={t('thinkingEffort')}
                  value={oc.variant ?? ''}
                  placeholder={t('auto')}
                  onChange={(e) => setOc('variant', e.target.value || undefined)}
                />
              )}
            </SettingRow>
          )}
        </EditorSection>

        {pinOnly ? null : (
          <>
            <EditorSection title={t('samplingTitle')}>
              <SliderField
                label={t('temperature')}
                help={`${t('temperatureMin')} · ${t('temperatureMax')}`}
                value={oc.temperature}
                fallback={0}
                min={0}
                max={2}
                step={0.05}
                onChange={(v) => setOc('temperature', v)}
              />
              <SliderField
                label={t('topP')}
                help={t('topPHelp')}
                value={oc.top_p}
                fallback={1}
                min={0}
                max={1}
                step={0.01}
                onChange={(v) => setOc('top_p', v)}
              />
              <SettingRow label={t('stepLimit')} help={t('stepLimitHelp')}>
                <div className="relative">
                  <Input
                    aria-label={t('stepLimit')}
                    type="number"
                    min={1}
                    value={oc.steps ?? ''}
                    placeholder={t('noLimit')}
                    className="pr-12 tabular-nums"
                    onChange={(e) => setOc('steps', e.target.value ? Math.max(1, Number(e.target.value)) : undefined)}
                  />
                  <span className="text-muted-foreground pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-xs">
                    {t('steps')}
                  </span>
                </div>
              </SettingRow>
            </EditorSection>

            <EditorSection title={tTabs('providerOptions')}>
              <ProviderOptions value={oc.options} onChange={(next) => setOc('options', next)} />
            </EditorSection>
          </>
        )}
        {footer}
      </div>
    </EditorSectionStyleProvider>
  );
}
