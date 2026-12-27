import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import en from '../../translations/en.json';

// Executed by next.config only. Include the copy maps as well as direct calls:
// menus, the walkthrough and the team ruler translate data, not just JSX.
export function homeCatalog() {
  const keys = new Set(['openThreadAction']);
  for (const dir of [
    'src/components/home', 'src/components/announcements', 'src/components/impersonation',
    'src/features/contact', 'src/features/marketing/landing-hero', 'src/features/marketing/case-studies',
    'src/features/marketing/landing-sections', 'src/features/marketing/kit',
    '../../packages/ui/src/i18n/ui-catalog',
  ]) {
    for (const name of readdirSync(dir)) {
      if (/\.tsx?$/.test(name)) collect(join(dir, name));
    }
  }
  for (const name of ['agents-landing', 'marketing-release', 'site-config', 'footer']) {
    collect(`src/i18n/${name}-translation-keys.generated.ts`);
  }
  collect('src/components/pwa/pwa-client.tsx');
  collect('src/components/projects/project-pending-screen.tsx');
  collect('../../packages/ui/src/internal/components/copy-button.tsx');
  collect('../../packages/ui/src/internal/layout/sidebar-opener.ts');
  collect('../../packages/ui/src/internal/lib/web-notifications.ts');
  function collect(file: string) {
    for (const key of readFileSync(file, 'utf8').match(/text[0-9a-f]{12}/g) ?? []) keys.add(key);
  }
  const { common, commandPalette, demoBooking, workingSession, mfaStepUp, ssoRequired, trustBadges, hardcodedUi } = en;
  return {
    home: { heroDescription: en.home.heroDescription },
    sidebar: { openMenu: en.sidebar.openMenu, tasks: en.sidebar.tasks, spaces: { channels: en.sidebar.spaces.channels } },
    imageGen: { loading: en.imageGen.loading, unavailable: en.imageGen.unavailable },
    common, commandPalette, demoBooking, workingSession, mfaStepUp, ssoRequired, trustBadges,
    hardcodedUi: {
      componentsMarkdownUnifiedMarkdown: hardcodedUi.componentsMarkdownUnifiedMarkdown,
      ...Object.fromEntries(Object.entries(hardcodedUi).filter(([key]) =>
        /^(autoAppError|autoComponentsPwa|autoComponentsHome|componentsHome|autoFeaturesContact|componentsAnnouncements)/.test(key))),
      i18nComplete: Object.fromEntries(Object.entries(hardcodedUi.i18nComplete).filter(([key]) => keys.has(key))),
    },
  };
}
