import { expect, test } from 'bun:test';

test('sidebar navigation bundles without the agent editor', async () => {
  const build = await Bun.build({
    entrypoints: [import.meta.resolveSync('./agent-section-nav')],
    packages: 'external',
    plugins: [{
      name: 'reject-editor',
      setup(builder) {
        builder.onLoad({ filter: /\/agents\/agent-editor\.tsx$/ }, () => {
          throw new Error('Sidebar navigation must not load the agent editor');
        });
      },
    }],
  });
  expect(build.success).toBe(true);
});
