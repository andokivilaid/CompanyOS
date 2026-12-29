/**
 * The project sidebar's nav rows, in order. Every row shows: there is no
 * saved layout. A row a project does not offer (flag off, permission denied)
 * renders nothing. The Bots section is not a row here: it stays last.
 */
export const SIDEBAR_NAV_ITEM_IDS = ['review', 'customize', 'files', 'apps', 'artifacts', 'goals'] as const;
export type SidebarNavItemId = (typeof SIDEBAR_NAV_ITEM_IDS)[number];
