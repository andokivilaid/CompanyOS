import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { TooltipProvider } from '../../primitives/tooltip';
import { IntlTestProvider } from '../../test-utils/intl';
import { InPanelTabProvider } from './in-panel-tab';
import { PanelWidthButton } from './viewer-actions';
import { CloseButton } from './viewer-chrome';

const controls = (
  <>
    <PanelWidthButton isMobile={false} />
    <CloseButton onClose={() => {}} />
  </>
);
const buttons = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <IntlTestProvider locale="en" messages={{}} onError={() => {}}>
      <TooltipProvider>{node}</TooltipProvider>
    </IntlTestProvider>,
  ).match(/<button/g)?.length ?? 0;

test('a viewer draws its own close and full screen, except in a tabbed panel', () => {
  expect(buttons(controls)).toBe(2);
  expect(buttons(<InPanelTabProvider>{controls}</InPanelTabProvider>)).toBe(0);
  // A window opened from the tab closes itself.
  expect(buttons(<InPanelTabProvider><InPanelTabProvider inTab={false}>{controls}</InPanelTabProvider></InPanelTabProvider>)).toBe(2);
});
