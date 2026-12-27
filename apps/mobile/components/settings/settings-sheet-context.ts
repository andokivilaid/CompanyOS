/**
 * The Settings sheet's context (`SettingsSheet.tsx`): a screen inside the
 * sheet pushes its next page in the sheet's own stack, never on a stack
 * under the sheet, where iOS would show it behind the sheet.
 */
import * as React from 'react';
import { StackActions, useNavigation } from 'expo-router/react-navigation';

/** The pages Settings opens from its own rows. */
export type AccountSettingsPage = 'sounds' | 'notifications' | 'language' | 'account-deletion';

/** A route of the sheet's own stack. */
export type SettingsSheetRoute = AccountSettingsPage | 'page' | 'billing';

export interface SettingsSheetValue {
  projectId: string;
  /** Close the whole sheet. */
  close: () => void;
}

export const SettingsSheetContext = React.createContext<SettingsSheetValue | null>(null);

/** The open Settings sheet, or null outside it. */
export function useSettingsSheet(): SettingsSheetValue | null {
  return React.useContext(SettingsSheetContext);
}

/**
 * Push a route inside the Settings sheet, from a screen of the sheet's stack.
 * Null outside the sheet: the caller then uses its own root route.
 */
export function useSettingsSheetPush(): ((route: SettingsSheetRoute, params?: Record<string, string>) => void) | null {
  const sheet = React.useContext(SettingsSheetContext);
  const navigation = useNavigation();
  return React.useMemo(
    () =>
      sheet
        ? (route: SettingsSheetRoute, params?: Record<string, string>) =>
            navigation.dispatch(StackActions.push(route, { id: sheet.projectId, ...params }))
        : null,
    [sheet, navigation]
  );
}
