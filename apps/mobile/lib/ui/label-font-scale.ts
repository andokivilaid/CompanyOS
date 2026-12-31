import * as React from 'react';

/**
 * How far text inside a control with a fixed height grows with the system text
 * size. Past it the label is taller than the control and gets cut.
 */
export const CONTROL_LABEL_MAX_FONT_SCALE = 1.5;

/** The cap `Text` uses when it has none of its own. `Button` sets it for its label. */
export const LabelFontScaleContext = React.createContext<number | undefined>(undefined);
