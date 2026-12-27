import { createContext, type ReactNode } from 'react';

/**
 * A section a host draws above Conversation density on the Appearance tab:
 * the settings page puts its Language and motion rows
 * here. Its own module, so the pane does not load the Appearance tab's code.
 */
export const AppearanceBeforeDensityContext = createContext<ReactNode>(null);
