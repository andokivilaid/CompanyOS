import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ModelSwitchEvent } from './model-switch-event';

test('model switch timeline names both models, author and continuation', () => {
  const html = renderToStaticMarkup(
    <ModelSwitchEvent
      summary={{
        from: 'old/model',
        to: 'new/model',
        actor_session_id: 'self',
        prompt: 'Finish the task',
      }}
    />,
  );
  for (const text of ['old/model', 'new/model', 'self', 'Finish the task'])
    expect(html).toContain(text);
});
test('unrelated or malformed events do not claim a model switch', () => {
  expect(renderToStaticMarkup(<ModelSwitchEvent summary={null} />)).toBe('');
  expect(renderToStaticMarkup(<ModelSwitchEvent summary={{ to: 42 }} />)).toBe(
    '',
  );
});
