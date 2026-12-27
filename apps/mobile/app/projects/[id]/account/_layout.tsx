/**
 * `/projects/[id]/account` — the Settings sheet, opened from the project
 * drawer's avatar. The project stack presents it as a page sheet; this
 * layout is the sheet's own stack, so every page opened from Settings
 * pushes inside the sheet. See components/settings/SettingsSheet.tsx.
 */
import { SettingsSheetLayout } from '@/components/settings/SettingsSheet';

export default SettingsSheetLayout;
