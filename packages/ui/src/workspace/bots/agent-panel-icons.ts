import {
  BrowserIcon,
  CardsThreeIcon,
  ChatCircleIcon,
  GitPullRequestIcon,
  GlobeSimpleIcon,
  HardDrivesIcon,
  LightningIcon,
  ListChecksIcon,
  PlugsConnectedIcon,
  TargetIcon,
  TerminalWindowIcon,
  TimerIcon,
  type Icon,
} from '@phosphor-icons/react';

import type { PanelSection } from './bot-panel-tabs';

/** Each panel section's glyph: the same in the tab strip, on the new-tab page and in the header. */
export const SECTION_ICON: Record<PanelSection, Icon> = {
  artifacts: CardsThreeIcon,
  apps: GlobeSimpleIcon,
  tasks: ListChecksIcon,
  browser: BrowserIcon,
  review: GitPullRequestIcon,
  drive: HardDrivesIcon,
  goals: TargetIcon,
  triggers: TimerIcon,
  skills: LightningIcon,
  connectors: PlugsConnectedIcon,
  terminal: TerminalWindowIcon,
};

/** An open session's glyph, and its terminal's and browser's: the sections' own. */
export const SESSION_ICON = { session: ChatCircleIcon, terminal: TerminalWindowIcon, browser: BrowserIcon } satisfies Record<string, Icon>;
