/**
 * The size of the round icon buttons in a page's header row: the hamburger
 * (`MenuButton`), Go back (`BackButton`), the thread's `···`
 * (`ProjectHeaderActions`), the project home bell (`NotificationsButton`) and
 * `PageHeader`'s right column.
 *
 * Both platforms render a 44pt box (`button.tsx` `size="icon"` and `size="icon-lg"`
 * are both `h-11 w-11` = 44pt). iOS uses a 22pt icon; Android uses a 20pt icon.
 */
import { Platform } from 'react-native';

const IOS = Platform.OS === 'ios';

/** `Button` `size` for a header icon button. */
export const HEADER_BUTTON_SIZE = IOS ? 'icon-lg' : 'icon';
/** The same box in points (layout maths: `FloatingMenuButton`'s clearance). */
export const HEADER_BUTTON_PT = 44;
/** The glyph inside it. */
export const HEADER_ICON_SIZE = IOS ? 22 : 20;
/** The hamburger's three bars: a little larger than the other header glyphs, so the thin bars read clearly. */
export const MENU_ICON_SIZE = HEADER_ICON_SIZE + 4;
