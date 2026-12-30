import { REMAINING_UI_TRANSLATION_KEYS } from '@kortix/ui/i18n/ui-catalog/remaining-ui-translation-keys.generated';
import { AGENTS_LANDING_TRANSLATION_KEYS } from './agents-landing-translation-keys.generated';
import { MARKETING_RELEASE_TRANSLATION_KEYS } from './marketing-release-translation-keys.generated';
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
    'src/features/marketing/how-it-work/step',
    '../../packages/ui/src/session/tool', '../../packages/ui/src/session/turn',
  ]) {
    for (const name of readdirSync(dir)) {
      if (/\.tsx?$/.test(name)) collect(join(dir, name));
    }
  }
  for (const name of ['site-config', 'footer']) {
    collect(`src/i18n/${name}-translation-keys.generated.ts`);
  }
  // These maps already carry the authored English. Keep editorial overrides
  // and all direct keys above, even when they also appear in a map.
  const english: Record<string, string> = en.hardcodedUi.i18nComplete;
  for (const map of [AGENTS_LANDING_TRANSLATION_KEYS, MARKETING_RELEASE_TRANSLATION_KEYS, REMAINING_UI_TRANSLATION_KEYS]) {
    for (const [source, key] of Object.entries(map)) {
      if (english[key] !== source) keys.add(key);
    }
  }
  collect('src/app/[locale]/error.tsx');
  for (const tool of ['bash', 'edit', 'grep', 'web-search']) {
    collect(`../../packages/ui/src/session/tool/tools/${tool}-tool.tsx`);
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
