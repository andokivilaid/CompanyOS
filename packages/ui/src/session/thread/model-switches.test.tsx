import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { modelSwitchName, parseModelSwitches, placeModelSwitches } from './model-switches';
import { ModelSwitchMarkers } from './session-history';
import { TranscriptRowsContext } from './transcript-rows';

const switches = (...entries: Array<Record<string, unknown>>) => parseModelSwitches(entries);
const turn = (id: string, created_at: string | null) => ({ id, user: { created_at } });

test('a switch goes before the first turn sent after it, and a later one at the end', () => {
  const parsed = switches(
    { id: 'late', from: 'kortix/b', to: 'kortix/c', at: '2026-11-30T12:00:00Z' },
    { id: 'early', from: 'kortix/a', to: 'kortix/b', at: '2026-11-30T10:30:00Z' },
    { id: 'first', to: 'kortix/a', at: '2026-11-30T09:00:00Z' },
  );
  const placed = placeModelSwitches(parsed, [
    turn('t1', '2026-11-30T10:00:00Z'),
    turn('t2', '2026-11-30T11:00:00Z'),
  ]);
  expect(placed.beforeTurn.get('t1')?.map((s) => s.id)).toEqual(['first']);
  expect(placed.beforeTurn.get('t2')?.map((s) => s.id)).toEqual(['early']);
  expect(placed.atEnd.map((s) => s.id)).toEqual(['late']);
});

test('two switches between the same turns keep their order, and a switch with no time goes last', () => {
  const placed = placeModelSwitches(
    switches(
      { id: 'untimed', to: 'kortix/x' },
      { id: 'second', from: 'kortix/a', to: 'kortix/b', at: '2026-11-30T10:20:00Z' },
      { id: 'first', from: 'kortix/b', to: 'kortix/a', at: '2026-11-30T10:10:00Z' },
    ),
    [turn('t1', '2026-11-30T10:00:00Z'), turn('t2', '2026-11-30T11:00:00Z')],
  );
  expect(placed.beforeTurn.get('t2')?.map((s) => s.id)).toEqual(['first', 'second']);
  expect(placed.atEnd.map((s) => s.id)).toEqual(['untimed']);
});

test('a turn with no prompt time takes no switch; the next timed turn does', () => {
  const placed = placeModelSwitches(
    switches({ id: 's', to: 'kortix/b', at: '2026-11-30T10:00:00Z' }),
    [turn('pending', null), turn('t2', '2026-11-30T11:00:00Z')],
  );
  expect(placed.beforeTurn.has('pending')).toBe(false);
  expect(placed.beforeTurn.get('t2')?.map((s) => s.id)).toEqual(['s']);
});

test('malformed entries and switches to the same model are left out', () => {
  expect(parseModelSwitches(undefined)).toEqual([]);
  expect(
    parseModelSwitches([null, {}, { id: 'bad', to: 42 }, { id: 'same', from: 'kortix/a', to: 'kortix/a', at: '2026-11-30T10:00:00Z' }]),
  ).toEqual([]);
  expect(switches({ id: 'agent', to: 'kortix/a', actor_session_id: 'session-1' })[0]?.byAgent).toBe(true);
});

test('a model shows the name the model picker gives it, else its id without the kortix prefix', () => {
  const models = [
    { providerID: 'kortix', modelID: 'deepseek-v4.1-flash', modelName: 'DeepSeek V4.1 Flash' },
    { providerID: 'openrouter', modelID: 'vendor/model', modelName: 'Vendor Model' },
  ];
  expect(modelSwitchName(models, 'kortix/deepseek-v4.1-flash')).toBe('DeepSeek V4.1 Flash');
  expect(modelSwitchName(models, 'openrouter/vendor/model')).toBe('Vendor Model');
  expect(modelSwitchName(models, 'kortix/unlisted-model')).toBe('unlisted-model');
  expect(modelSwitchName(undefined, 'custom/model')).toBe('custom/model');
});

test('the marker names who switched, both models and when', () => {
  const html = renderToStaticMarkup(
    <ModelSwitchMarkers
      models={[{ providerID: 'kortix', modelID: 'deepseek-v4.1-flash', modelName: 'DeepSeek V4.1 Flash' }]}
      switches={switches(
        { id: 'p', from: 'kortix/kimi-k3.1-pro', to: 'kortix/deepseek-v4.1-flash', at: '2026-11-30T03:40:54Z' },
        { id: 'a', to: 'kortix/deepseek-v4.1-flash', actor_session_id: 'session-1', at: '2026-11-30T03:41:00Z' },
      )}
    />,
  );
  expect(html).toContain('Switched from kimi-k3.1-pro to DeepSeek V4.1 Flash');
  expect(html).toContain('The agent switched to DeepSeek V4.1 Flash');
  expect(html).toContain('dateTime="2026-11-30T03:40:54.000Z"');
  expect(html.match(/data-transcript-marker="model"/g)?.length).toBe(2);
});

test('a channel thread that shows messages only draws no switch', () => {
  const html = renderToStaticMarkup(
    <TranscriptRowsContext.Provider value={{ messagesOnly: true } as never}>
      <ModelSwitchMarkers switches={switches({ id: 's', to: 'kortix/a', at: '2026-11-30T10:00:00Z' })} />
    </TranscriptRowsContext.Provider>,
  );
  expect(html).toBe('');
});
