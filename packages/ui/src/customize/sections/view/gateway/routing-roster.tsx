'use client';

/**
 * The Routing tab: the workspace's route on top, every agent's route under
 * it, then the requests that go somewhere else (images, one model's
 * exception). `gateway-routing.tsx` owns the policy and saves every edit.
 */

import { CaretDownIcon, DotsThreeIcon } from '@phosphor-icons/react';
import type { GatewayFallbackChain, GatewayRoutingRule } from '@kortix/sdk';
import { type ReactNode, useState } from 'react';

import { useTranslations } from '../../../../i18n';
import { cn } from '../../../../internal/lib/utils';
import { Badge } from '../../../../primitives/badge';
import { Button } from '../../../../primitives/button';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from '../../../../primitives/disclosure';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../../primitives/dropdown-menu';
import { SettingsRow, SettingsRowGroup } from '../../../../primitives/settings-row';
import { RouteStrip, RoutingHead } from './route-strip';
import { RoutingAgents } from './routing-agents';
import {
  ConditionSelect,
  type FallbackMode,
  isSelectableModel,
  MAX_RULES,
  ModelPicker,
  ModelPickerButton,
  modelLabel,
  type RoutingModel,
} from './routing-parts';

export interface RoutingRosterProps {
  projectId: string;
  /** Every model the policy can name, including ones that are no longer runnable. */
  models: RoutingModel[];
  availability: Record<string, boolean>;
  primaryModel: string;
  mode: FallbackMode;
  /** The workspace's chain: its own, or the one Kortix picks. */
  chain: GatewayFallbackChain;
  rules: GatewayRoutingRule[];
  visionModel: string | null;
  /** What "Auto" resolves to for image requests. Null: the request's own model. */
  autoVisionModel: string | null;
  /** Generation controls for the primary model, rendered by the host. */
  generationControls: ReactNode;
  writable: boolean;
  /** Writable, but another change must settle first. */
  busy: boolean;
  onMode: (mode: FallbackMode) => void;
  onChain: (chain: GatewayFallbackChain) => void;
  onRules: (rules: GatewayRoutingRule[]) => void;
  onVisionModel: (model: string | null) => void;
  onReset: () => void;
}

function WorkspaceMenu({
  mode,
  disabled,
  onMode,
  onReset,
}: {
  mode: FallbackMode;
  disabled: boolean;
  onMode: (mode: FallbackMode) => void;
  onReset: () => void;
}) {
  const t = useTranslations('gatewayRouting');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={t('modeLabel')}
          className="text-muted-foreground hover:text-foreground"
        >
          <DotsThreeIcon weight="bold" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={mode} onValueChange={(next) => onMode(next as FallbackMode)}>
          <DropdownMenuRadioItem value="custom">{t('modeCustom')}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="inherit">{t('modeInherit')}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="disabled">{t('modeDisabled')}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={onReset}>
          {tI18nComplete.raw('textf665e07f2a78')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function RoutingRoster({
  projectId,
  models,
  availability,
  primaryModel,
  mode,
  chain,
  rules,
  visionModel,
  autoVisionModel,
  generationControls,
  writable,
  busy,
  onMode,
  onChain,
  onRules,
  onVisionModel,
  onReset,
}: RoutingRosterProps) {
  const t = useTranslations('gatewayRouting');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const [defaultsOpen, setDefaultsOpen] = useState(false);
  const disabled = !writable || busy;
  const selectable = models.filter(isSelectableModel);
  const ruleModels = rules.map((rule) => rule.model);
  const autoLabel = autoVisionModel
    ? t('autoModel', { model: modelLabel(models, autoVisionModel) })
    : t('sameModels');
  const setRule = (index: number, rule: GatewayRoutingRule) =>
    onRules(rules.map((current, other) => (other === index ? rule : current)));

  return (
    <div className="space-y-8">
      <section className="space-y-3">
        <RoutingHead
          title={t('workspace')}
          action={
            writable ? (
              <WorkspaceMenu mode={mode} disabled={busy} onMode={onMode} onReset={onReset} />
            ) : (
              <Badge variant="muted" size="sm">
                {tI18nComplete.raw('text8ac767353080')}
              </Badge>
            )
          }
        />
        <SettingsRowGroup>
          <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
            <RouteStrip
              primary={primaryModel}
              chain={chain}
              models={models}
              availability={availability}
              onChange={disabled || mode === 'inherit' ? undefined : onChain}
              end={
                mode === 'inherit' ? (
                  <span className="text-muted-foreground text-xs">{t('pickedByKortix')}</span>
                ) : null
              }
            />
            {mode === 'custom' ? (
              <ConditionSelect
                value={chain.fallbackOn}
                disabled={disabled}
                onChange={(fallbackOn) => onChain({ ...chain, fallbackOn })}
              />
            ) : null}
          </div>
        </SettingsRowGroup>
      </section>

      <RoutingAgents projectId={projectId} models={models} />

      <section className="space-y-3">
        <RoutingHead
          title={t('special')}
          action={
            writable ? (
              <ModelPicker
                align="end"
                models={selectable}
                selected={[]}
                exclude={[primaryModel, ...ruleModels]}
                disabled={busy || rules.length >= MAX_RULES}
                // Starts as the workspace's chain, so adding one changes nothing by itself.
                onToggle={(model) =>
                  onRules([
                    ...rules,
                    {
                      model,
                      fallbackModels: chain.models.filter((wire) => wire !== model),
                      fallbackOn: chain.fallbackOn,
                    },
                  ])
                }
                trigger={
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={busy || rules.length >= MAX_RULES}
                  >
                    {t('addException')}
                  </Button>
                }
              />
            ) : null
          }
        />
        <SettingsRowGroup>
          <SettingsRow label={t('imageRequests')}>
            <ModelPicker
              align="end"
              models={selectable}
              selected={visionModel ? [visionModel] : []}
              disabled={disabled}
              onToggle={onVisionModel}
              leading={{
                label: autoLabel,
                active: visionModel === null,
                onSelect: () => onVisionModel(null),
              }}
              trigger={
                <ModelPickerButton
                  wire={visionModel}
                  models={models}
                  disabled={disabled}
                  unavailable={visionModel ? availability[visionModel] === false : false}
                  placeholder={autoLabel}
                  className="sm:max-w-96"
                />
              }
            />
          </SettingsRow>
          {rules.map((rule, index) => (
            <div
              key={rule.model}
              className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between"
            >
              <RouteStrip
                primary={rule.model}
                primaryControl={
                  disabled ? undefined : (
                    <ModelPicker
                      models={selectable}
                      selected={[rule.model]}
                      exclude={ruleModels.filter((_, other) => other !== index)}
                      onToggle={(model) =>
                        setRule(index, {
                          ...rule,
                          model,
                          fallbackModels: rule.fallbackModels.filter((wire) => wire !== model),
                        })
                      }
                      trigger={
                        <ModelPickerButton
                          variant="ghost"
                          className="-ml-2.5"
                          wire={rule.model}
                          models={models}
                          unavailable={availability[rule.model] === false}
                          placeholder={rule.model}
                        />
                      }
                    />
                  )
                }
                chain={{ models: rule.fallbackModels, fallbackOn: rule.fallbackOn }}
                models={models}
                availability={availability}
                onChange={
                  disabled
                    ? undefined
                    : (next) =>
                        setRule(index, {
                          ...rule,
                          fallbackModels: next.models,
                          fallbackOn: next.fallbackOn,
                        })
                }
              />
              <div className="flex shrink-0 items-center gap-2">
                {rule.fallbackModels.length ? (
                  <ConditionSelect
                    value={rule.fallbackOn}
                    disabled={disabled}
                    onChange={(fallbackOn) => setRule(index, { ...rule, fallbackOn })}
                  />
                ) : null}
                {writable ? (
                  <Button
                    type="button"
                    variant="ghost"
                    className="text-muted-foreground"
                    disabled={busy}
                    onClick={() => onRules(rules.filter((_, other) => other !== index))}
                  >
                    {t('remove')}
                  </Button>
                ) : null}
              </div>
            </div>
          ))}
        </SettingsRowGroup>
      </section>

      <Disclosure open={defaultsOpen} onOpenChange={setDefaultsOpen}>
        <DisclosureTrigger>
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/40 -mx-1 flex cursor-pointer items-center gap-1.5 rounded-lg px-1 py-1 text-xs font-medium outline-none transition-colors duration-fast focus-visible:ring-2"
          >
            <CaretDownIcon
              className={cn(
                'size-3.5 shrink-0 transition-transform duration-normal ease-out motion-reduce:transition-none',
                defaultsOpen && 'rotate-180',
              )}
            />
            {t('modelDefaults')}
          </button>
        </DisclosureTrigger>
        <DisclosureContent>
          <div className="pt-3">{generationControls}</div>
        </DisclosureContent>
      </Disclosure>
    </div>
  );
}
