import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { ProviderFailureRecovery } from './provider-failure-recovery';

const noop = () => {};
const render = (props: Partial<Parameters<typeof ProviderFailureRecovery>[0]>) =>
  renderToStaticMarkup(
    <ProviderFailureRecovery
      pendingPrompt={null}
      isRetrying={false}
      onRetry={noop}
      onCopy={noop}
      onDelete={noop}
      {...props}
    />,
  );

describe('ProviderFailureRecovery', () => {
  const savedPrompt = { text: 'Plan the launch', agent: null, model: null, variant: null, attachment_names: [] };

  test('an established session shows neither the saved prompt, its missing copy, nor Copy prompt', () => {
    for (const pendingPrompt of [null, savedPrompt]) {
      const html = render({ established: true, pendingPrompt });
      expect(html).not.toContain('No saved prompt is available.');
      expect(html).not.toContain('Plan the launch');
      expect(html).not.toContain('Copy prompt');
      expect(html).toContain('Retry');
      expect(html).toContain('Delete');
    }
  });

  test('a session that never ran keeps its unsent prompt on the card', () => {
    const html = render({ pendingPrompt: savedPrompt });
    expect(html).toContain('Plan the launch');
    expect(html).toContain('Copy prompt');
  });

  test('a new session without a saved prompt still explains that none is available', () => {
    const html = render({});
    expect(html).toContain('No saved prompt is available.');
  });

  test('a refused Git credential leads with Git settings, beside Retry', () => {
    const html = render({ established: true, gitSettingsProjectId: 'p1' });
    expect(html).toMatch(/<a [^>]*href="[^"]*\/p1\/[^"]*git"[^>]*>Open Git settings<\/a>/);
    expect(html).toContain('Retry');
    expect(render({ established: true })).not.toContain('Open Git settings');
  });
});
