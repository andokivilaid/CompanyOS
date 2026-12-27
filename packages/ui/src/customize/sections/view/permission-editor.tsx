'use client';

import { useTranslations as useI18nTranslations } from '../../../i18n';
/** The tool permissions editor (`tool_permissions`, AD93): a default action
 *  plus per-tool rules (a bare action, or a map of path/command patterns to
 *  actions), each set with the one Allow / Ask / Block control (AD94). */

import { Button } from '../../../primitives/button';
import Hint from '../../../primitives/hint';
import { Input } from '../../../primitives/input';
import type { PermissionAction, PermissionConfig, PermissionRule } from '@kortix/sdk';
import { PlusIcon as Plus, TrashIcon as Trash2 } from '@phosphor-icons/react';
import { AnimatePresence, m } from 'motion/react';
import { useState } from 'react';
import {
  PERMISSION_ACTION_LABEL,
  PERMISSION_ACTION_ONLY_GROUP_LABEL,
  PERMISSION_ACTION_ONLY_KEYS,
  PERMISSION_KEY_HELP,
  PERMISSION_KEY_LABEL,
  PERMISSION_RULE_GROUPS,
} from './agent-editor-catalog';
import { SettingsRow, SettingsRowGroup } from '../../../primitives/settings-row';
import { SettingsSubsectionHeader } from '../../../primitives/settings-subsection-header';
import { EditorSection } from './agent-editor-primitives';
import { AllowAskBlockControl } from '../../shared/allow-ask-block-control';
import { agentRuleAction, agentRuleChoice } from '../../shared/tool-rules';

type PermObject = Record<string, PermissionRule | PermissionAction | undefined>;

/** The action a tool with no rule of its own takes: no rule at all is `allow`. */
const RUNTIME_DEFAULT: PermissionAction = 'allow';

/**
 * One agent action on the Allow / Ask / Block control. `fallback` is what an
 * unset key does: the control lights it in muted ink beside "Default", and
 * Reset unsets the key. Without `fallback` the action is mandatory (a pattern
 * rule), and the control has no Default and Reset slot.
 */
function ActionControl({
  value,
  onChange,
  fallback,
  label,
}: {
  value: PermissionAction | undefined;
  onChange: (v: PermissionAction | undefined) => void;
  fallback?: PermissionAction;
  label: string;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const unsettable = fallback !== undefined;
  return (
    <AllowAskBlockControl
      label={label}
      value={agentRuleChoice(value)}
      onChange={(choice) => onChange(agentRuleAction(choice))}
      defaultAction={fallback ? (agentRuleChoice(fallback) as Exclude<ReturnType<typeof agentRuleChoice>, 'default'>) : undefined}
      defaultNote={unsettable ? tI18nComplete.raw('text21b111cbfe6e') : undefined}
      resetLabel={unsettable ? tI18nComplete.raw('textdaee7606b339') : undefined}
      resetHint={unsettable ? tI18nComplete.raw('textbc5b45ae7b60') : undefined}
    />
  );
}

function asPermObject(permission: PermissionConfig | undefined): PermObject {
  if (permission && typeof permission === 'object') return { ...(permission as PermObject) };
  return {};
}

/**
 * The name of one permission key: what it lets the agent do, then the manifest
 * token in mono.
 *
 * The row used to print `external_directory` and nothing else, with the
 * sentence hidden in a tooltip. The sentence is the thing being decided, so it
 * leads; the token stays because people grep for it and hand-edit the YAML.
 */
function PermissionKeyName({ permKey }: { permKey: string }) {
  return (
    <Hint label={PERMISSION_KEY_HELP[permKey] ?? permKey} side="top">
      <span className="flex min-w-0 cursor-default items-baseline gap-2">
        <span className="text-foreground truncate text-sm">
          {PERMISSION_KEY_LABEL[permKey] ?? permKey}
        </span>
        <span className="text-muted-foreground shrink-0 font-mono text-xs">{permKey}</span>
      </span>
    </Hint>
  );
}

/** One action-typed key: Allow / Ask / Block or the default, plus expandable
 *  pattern → action rules. */
function PermissionRuleRow({
  label,
  rule,
  fallback,
  onChange,
}: {
  label: string;
  rule: PermissionRule | PermissionAction | undefined;
  /** What the key does while unset: the default for every tool. */
  fallback: PermissionAction;
  onChange: (next: PermissionRule | undefined) => void;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  // One rule is a default plus patterns. Alone, the default is a bare action;
  // with patterns it is the map's `*` entry, the form both harnesses read.
  const isMap = rule !== undefined && typeof rule === 'object';
  const full = isMap ? (rule as Record<string, PermissionAction>) : {};
  const bare = typeof rule === 'string' ? (rule as PermissionAction) : full['*'];
  const map = Object.fromEntries(Object.entries(full).filter(([pattern]) => pattern !== '*'));
  const [showRules, setShowRules] = useState(isMap);
  const ruleCount = Object.keys(map).length;

  /** Write a default and patterns back in the smallest form. */
  const write = (fallback: PermissionAction | undefined, patterns: Record<string, PermissionAction>) => {
    if (Object.keys(patterns).length === 0) return onChange(fallback);
    onChange(fallback ? { ...patterns, '*': fallback } : patterns);
  };
  const setBare = (v: PermissionAction | undefined) => write(v, map);
  const setRuleEntry = (pattern: string, action: PermissionAction) => write(bare, { ...map, [pattern]: action });
  const removeRuleEntry = (pattern: string) => {
    const next = { ...map };
    delete next[pattern];
    write(bare, next);
  };
  const addRule = () => write(bare, { ...map, '': 'deny' });
  const renameRule = (from: string, to: string) => {
    if (from === to) return;
    const next: Record<string, PermissionAction> = {};
    for (const [k, v] of Object.entries(map)) next[k === from ? to : k] = v;
    write(bare, next);
  };

  return (
    <div className="space-y-2 px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <PermissionKeyName permKey={label} />
        <div className="flex shrink-0 items-center gap-1.5">
          <ActionControl
            value={bare}
            onChange={setBare}
            fallback={fallback}
            label={tI18nComplete('textfaaaefbff336', {
              value0: PERMISSION_KEY_LABEL[label] ?? label,
            })}
          />
          {/* A word, not a slider glyph. The old icon button said nothing
              about what it opened, its pressed state was the only place the
              rule count lived, and opening it WROTE an empty `'' → deny` rule
              — so peeking at the rules dirtied the agent. It only expands now;
              "Add a pattern" inside is what writes. */}
          <Button
            type="button"
            variant={isMap || showRules ? 'secondary' : 'outline'}
            className="gap-1 px-2 text-xs"
            aria-expanded={showRules}
            onClick={() => setShowRules((s) => !s)}
          >
            {tI18nComplete.raw('text4228aeb07c41')}
            {ruleCount > 0 ? <span className="tabular-nums">{ruleCount}</span> : null}
          </Button>
        </div>
      </div>
      <AnimatePresence initial={false}>
        {showRules && (
          <m.div
            key="rules"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ type: 'spring', duration: 0.3, bounce: 0 }}
            className="overflow-hidden"
          >
            <div className="bg-muted/40 space-y-1.5 rounded-lg p-2">
              {ruleCount === 0 ? (
                <p className="text-muted-foreground px-1 pt-0.5 text-xs text-pretty">
                  {tI18nComplete.raw('text8d1833ac5f65')}
                </p>
              ) : null}
              {Object.entries(map).map(([pattern, action]) => (
                <div key={pattern} className="flex items-center gap-1.5">
                  <Input
                    value={pattern}
                    aria-label={tI18nComplete.raw('text4288ade73ff9')}
                    placeholder={tI18nComplete.raw('textcf134a1de504')}
                    variant="popover"
                    className="h-8 flex-1 font-mono text-xs"
                    onChange={(e) => renameRule(pattern, e.target.value)}
                  />
                  <ActionControl
                    value={action}
                    label={tI18nComplete('text494cb0162c19', {
                      value0: pattern || tI18nComplete.raw('textc6fbcde46fa9'),
                    })}
                    onChange={(v) => v && setRuleEntry(pattern, v)}
                  />
                  <Hint label={tI18nComplete.raw('text3fab7379af90')}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={tI18nComplete.raw('text3fab7379af90')}
                      onClick={() => removeRuleEntry(pattern)}
                    >
                      <Trash2 className="size-3.5 shrink-0" />
                    </Button>
                  </Hint>
                </div>
              ))}
              <Button
                type="button"
                variant="ghost"
                className="h-7 gap-1 px-2 text-xs"
                onClick={addRule}
              >
                <Plus className="size-3 shrink-0" /> {tI18nComplete.raw('textcb23e849693a')}
              </Button>
            </div>
          </m.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * The tool permissions section (`tool_permissions`).
 *
 * Fourteen tools, each with a three-way action and an optional pattern list, is
 * the longest thing in the editor and the thing fewest agents change. It opens
 * behind one summary row that reports how many tools are already customized,
 * so the count is visible without expanding it.
 */
export function ToolsSection({
  permission,
  onChange,
  title,
}: {
  permission: PermissionConfig | undefined;
  onChange: (next: PermissionConfig | undefined) => void;
  /** Set when the section sits under another lead section (the tool switches): it becomes a subsection with this title. */
  title?: string;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  // A bare string is one action applied to EVERY tool, not one customized
  // tool — the old count printed "1" for it, which read as "one tool changed"
  // when it is the widest setting available. `*` is that default beside
  // per-tool rules, not a tool.
  const customized = permission && typeof permission === 'object' ? Object.keys(permission).filter((key) => key !== '*').length : 0;
  const summary =
    typeof permission === 'string'
      ? `Every tool set to ${PERMISSION_ACTION_LABEL[permission as PermissionAction] ?? permission}`
      : customized > 0
        ? `${customized} tool${customized === 1 ? '' : 's'} customized`
        : 'Every tool follows the runtime default';

  return (
    <EditorSection
      title={title ?? tI18nComplete.raw('textea93d6a262ec')}
      description={tI18nComplete.raw('textecb48af54c2d')}
      lead={title === undefined}
      bare
    >
      {/* Open, not behind a disclosure: the page gives Tools a full column
          of its own (Marko, 2026-09-03). */}
      <PermissionEditor permission={permission} onChange={onChange} summary={summary} />
    </EditorSection>
  );
}

function PermissionEditor({
  permission,
  onChange,
  summary,
}: {
  permission: PermissionConfig | undefined;
  onChange: (next: PermissionConfig | undefined) => void;
  /** What the rules add up to, under the default row's label. */
  summary: string;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const obj = asPermObject(permission);
  // The default for every tool: a bare action alone, or the `*` key beside per-tool rules.
  const starDefault = typeof obj['*'] === 'string' ? (obj['*'] as PermissionAction) : undefined;
  const bareDefault = typeof permission === 'string' ? (permission as PermissionAction) : starDefault;
  const fallback = bareDefault ?? RUNTIME_DEFAULT;
  const perTool = Object.keys(obj).some((key) => key !== '*');

  /** Write per-tool rules and the default in the smallest form: a bare action when no tool has its own rule. */
  const write = (rules: PermObject, every: PermissionAction | undefined) => {
    const next: PermObject = { ...rules };
    delete next['*'];
    if (Object.keys(next).length === 0) return onChange(every);
    onChange((every ? { ...next, '*': every } : next) as PermissionConfig);
  };
  // Changing the default keeps every per-tool rule (it used to replace them all).
  const setDefault = (v: PermissionAction | undefined) => write(perTool ? obj : {}, v);
  const setKey = (key: string, value: PermissionRule | PermissionAction | undefined) => {
    const next: PermObject = { ...obj };
    if (value === undefined) delete next[key];
    else next[key] = value;
    write(next, bareDefault);
  };

  return (
    <div className="space-y-8">
      <SettingsRowGroup>
        <SettingsRow
          label={tI18nComplete.raw('text9b99443d24c5')}
          description={
            bareDefault
              ? tI18nComplete.raw('textabba11786cee')
              : perTool
                ? `${summary}.`
                : tI18nComplete.raw('texte640da5d14fd')
          }
        >
          <ActionControl
            value={bareDefault}
            onChange={setDefault}
            fallback={RUNTIME_DEFAULT}
            label={tI18nComplete.raw('text9b99443d24c5')}
          />
        </SettingsRow>
      </SettingsRowGroup>

      {PERMISSION_RULE_GROUPS.map((group) => (
        <section key={group.label} className="space-y-3">
          <SettingsSubsectionHeader title={group.label} />
          <div className="bg-popover divide-border divide-y rounded-lg border">
            {group.keys.map((key) => (
              <PermissionRuleRow
                key={key}
                label={key}
                rule={obj[key]}
                fallback={fallback}
                onChange={(next) => setKey(key, next)}
              />
            ))}
          </div>
        </section>
      ))}

      <section className="space-y-3">
        <SettingsSubsectionHeader title={PERMISSION_ACTION_ONLY_GROUP_LABEL} />
        <div className="bg-popover divide-border divide-y rounded-lg border">
          {PERMISSION_ACTION_ONLY_KEYS.map((key) => (
            <div key={key} className="flex items-center justify-between gap-3 px-4 py-3">
              <PermissionKeyName permKey={key} />
              <ActionControl
                value={typeof obj[key] === 'string' ? (obj[key] as PermissionAction) : undefined}
                onChange={(v) => setKey(key, v)}
                fallback={fallback}
                label={PERMISSION_KEY_LABEL[key] ?? key}
              />
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
