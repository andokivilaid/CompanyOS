import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { TooltipProvider } from '../../primitives/tooltip';

import { AllowAskBlockControl, type AllowAskBlockControlProps } from './allow-ask-block-control';
import { agentRuleAction, agentRuleChoice } from './tool-rules';

const render = (props: Partial<AllowAskBlockControlProps>) =>
  renderToStaticMarkup(
    <TooltipProvider>
      <AllowAskBlockControl value="default" onChange={() => {}} label="Permission for a" defaultNote="Default" resetLabel="Reset to default" {...props} />
    </TooltipProvider>,
  );

const segment = (markup: string, label: string) =>
  new RegExp(`<button[^>]*>${label}</button>`).exec(markup)?.[0] ?? '';

describe('AllowAskBlockControl', () => {
  test('three decisions, in order; no Inherit or Default segment', () => {
    const markup = render({ defaultAction: 'always_run' });
    const order = ['Allow', 'Ask', 'Block'].map((l) => markup.indexOf(`>${l}</button>`));
    expect(order.every((i) => i > -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(markup).not.toContain('>Inherit');
    expect(markup).not.toContain('Default ·');
  });

  test('on the default: what it decides is lit in muted ink, unpressed, with "Default" beside it', () => {
    const markup = render({ defaultAction: 'require_approval' });
    expect(markup).toContain('data-testid="tool-policy-default"');
    expect(markup.match(/aria-pressed="true"/g)).toBeNull();
    expect(segment(markup, 'Ask')).toContain('text-muted-foreground');
    expect(segment(markup, 'Ask')).toContain('bg-popover');
    expect(markup).not.toContain('Reset to default');
  });

  test('an override is pressed in its own ink and offers Reset; "Default" is gone', () => {
    const markup = render({ value: 'block', defaultAction: 'always_run' });
    expect(markup.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(segment(markup, 'Block')).toContain('text-destructive');
    expect(markup).toContain('Reset to default');
    expect(markup).not.toContain('data-testid="tool-policy-default"');
  });

  test('only Block carries a hue: Allow and Ask overrides are plain ink', () => {
    for (const value of ['always_run', 'require_approval'] as const) {
      const markup = render({ value });
      expect(markup).not.toContain('text-kortix-');
      expect(markup).not.toMatch(/[\s"]text-destructive[\s"]/);
    }
  });

  test('an always-ask tool keeps only Block open: Allow and Ask are disabled', () => {
    const markup = render({ defaultAction: 'require_approval', alwaysAsksReason: 'always asks' });
    expect(segment(markup, 'Allow')).toContain('disabled=""');
    expect(segment(markup, 'Ask')).toContain('disabled=""');
    expect(segment(markup, 'Block')).not.toContain('disabled=""');
  });

  test('a group that decides differently lights nothing and offers Reset', () => {
    const markup = render({ mixed: true, defaultAction: 'always_run' });
    expect(markup).not.toContain('bg-popover');
    expect(markup).toContain('Reset to default');
  });

  test('a locked row disables every decision and offers no Reset', () => {
    const markup = render({ value: 'block', lockedReason: 'A workspace rule decides this' });
    for (const label of ['Allow', 'Ask', 'Block']) expect(segment(markup, label)).toContain('disabled=""');
    expect(markup).not.toContain('Reset to default');
  });
});

describe('AllowAskBlockControl without a default (a pattern rule)', () => {
  test('no Default note and no Reset slot; the chosen decision is pressed', () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <AllowAskBlockControl value="block" onChange={() => {}} label="rm -rf * — action" />
      </TooltipProvider>,
    );
    expect(markup).not.toContain('data-testid="tool-policy-default"');
    expect(markup).not.toContain('w-28');
    expect(markup.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(segment(markup, 'Block')).toContain('text-destructive');
  });
});

describe('agent rules on the control (AD94)', () => {
  test('allow, ask and deny map to Allow, Ask and Block and back; unset is the default', () => {
    expect([agentRuleChoice('allow'), agentRuleChoice('ask'), agentRuleChoice('deny'), agentRuleChoice(undefined)]).toEqual([
      'always_run',
      'require_approval',
      'block',
      'default',
    ]);
    for (const action of ['allow', 'ask', 'deny'] as const) expect(agentRuleAction(agentRuleChoice(action))).toBe(action);
    expect(agentRuleAction('default')).toBeUndefined();
  });
});
