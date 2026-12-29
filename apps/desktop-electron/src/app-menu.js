// The native application menu, as a pure function of the platform.
//
// macOS puts the app-level actions (About, Settings, Check for Updates, the
// instance switch, Quit) in the app menu that only macOS has (`label:
// app.name` + its roles). Windows and Linux have no app menu, so they get the
// same actions as a first "Kortix" menu: on Windows it opens from the title
// bar's menu button and from Alt (main.js), on Linux from the menu bar.
//
// Split out of main.js so a test can assert every platform's shape without
// the Electron runtime.

/**
 * @param {{
 *   platform: NodeJS.Platform,
 *   appName: string,
 *   shortcuts: { back: string, forward: string, home: string },
 *   frontendMenu: object,
 *   quickEntry: {
 *     accelerator: string | null,
 *     registered: boolean | null,
 *     wayland?: boolean,
 *     choices: { accelerator: string, label: string }[],
 *   },
 *   on: {
 *     command: (command: string) => void,
 *     about: () => void,
 *     checkForUpdates: () => void,
 *     showQuickEntry: () => void,
 *     chooseQuickEntryShortcut: (accelerator: string | null) => void,
 *     closeTab: (focusedWindow?: object) => void,
 *     closeWindow: () => void,
 *     back: () => void,
 *     forward: () => void,
 *     home: () => void,
 *     copyUrl: () => void,
 *     keepOnTop: (on: boolean, focusedWindow?: object) => void,
 *   },
 * }} opts
 * @returns {object[]} an Electron menu template
 */
function buildAppMenuTemplate({ platform, appName, shortcuts, frontendMenu, quickEntry, on }) {
  const isMac = platform === 'darwin';

  const settings = {
    id: 'kx-app-settings',
    label: 'Settings…',
    accelerator: 'CommandOrControl+,',
    click: () => on.command('open-settings'),
  };
  const checkForUpdates = {
    id: 'kx-app-check-updates',
    label: 'Check for Updates…',
    click: () => on.checkForUpdates(),
  };

  /** One row that acts on the open file. */
  const fileItem = (id, label, command, accelerator) => [
    { id, label, enabled: false, ...(accelerator ? { accelerator } : {}), click: () => on.command(command) },
  ];

  const appMenu = isMac
    ? {
        label: appName,
        submenu: [
          { role: 'about' },
          settings,
          checkForUpdates,
          { type: 'separator' },
          frontendMenu,
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      }
    : {
        id: 'kx-app-menu',
        label: appName,
        submenu: [
          { id: 'kx-app-about', label: `About ${appName}`, click: () => on.about() },
          { type: 'separator' },
          settings,
          checkForUpdates,
          { type: 'separator' },
          frontendMenu,
          { type: 'separator' },
          { id: 'kx-app-quit', role: 'quit', label: `Quit ${appName}`, accelerator: 'Control+Q' },
        ],
      };

  return [
    appMenu,
    {
      label: 'File',
      submenu: [
        {
          id: 'kx-file-new-session',
          label: 'New Session',
          accelerator: 'CommandOrControl+N',
          enabled: false,
          click: () => on.command('new-session'),
        },
        {
          // Tab items are native accelerators: an artifact or App frame holds
          // focus, and a keystroke there never reaches the page's handlers.
          id: 'kx-file-new-tab',
          // Off until the page reports its tab strip (menu-state.js TAB_MENU_IDS).
          enabled: false,
          visible: false,
          label: 'New Tab',
          accelerator: 'CommandOrControl+T',
          click: () => on.command('new-tab'),
        },
        {
          id: 'kx-file-reopen-tab',
          // Off until the page reports its tab strip (menu-state.js TAB_MENU_IDS).
          enabled: false,
          visible: false,
          label: 'Reopen Closed Tab',
          accelerator: 'CommandOrControl+Shift+T',
          click: () => on.command('reopen-tab'),
        },
        {
          // The accelerator is the global shortcut; the menu only displays it.
          id: 'kx-file-quick-entry',
          label: 'Open Quick Entry',
          ...(quickEntry.accelerator ? { accelerator: quickEntry.accelerator, registerAccelerator: false } : {}),
          click: () => on.showQuickEntry(),
        },
        // On Wayland no app can have a key everywhere, so there is none to choose.
        ...(quickEntry.wayland ? [] : [{
          label: 'Quick Entry Shortcut',
          submenu: [
            ...quickEntry.choices.map(({ accelerator, label }) => ({
              type: 'radio',
              label: `${label}${
                accelerator === quickEntry.accelerator && quickEntry.registered === false ? ' (in use)' : ''
              }`,
              checked: accelerator === quickEntry.accelerator,
              click: () => on.chooseQuickEntryShortcut(accelerator),
            })),
            {
              type: 'radio',
              label: 'Off',
              checked: quickEntry.accelerator === null,
              click: () => on.chooseQuickEntryShortcut(null),
            },
          ],
        }]),
        { type: 'separator' },
        // The file open in the window. Off until the page reports one
        // (`set_open_file`), so the keys stay the page's own without a file.
        ...fileItem('kx-file-download', 'Download', 'file-download', 'CommandOrControl+Shift+S'),
        ...fileItem('kx-file-download-as', 'Download As…', 'file-download-as'),
        ...fileItem('kx-file-copy-link', 'Copy Link', 'file-copy-link'),
        ...fileItem('kx-file-copy-path', 'Copy Absolute Path', 'file-copy-path', 'CommandOrControl+Alt+C'),
        ...fileItem('kx-file-print', 'Print…', 'file-print', 'CommandOrControl+P'),
        { type: 'separator' },
        {
          id: 'kx-file-close-tab',
          label: 'Close Tab',
          accelerator: 'CommandOrControl+W',
          enabled: false,
          click: (_item, window) => on.closeTab(window),
        },
        {
          id: 'kx-file-close-window',
          label: 'Close Window',
          accelerator: 'CommandOrControl+Shift+W',
          click: (_item, window) => on.closeWindow(window),
        },
      ],
    },
    {
      // Electron's own Edit menu has no Find, so its rows are written out.
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
        { type: 'separator' },
        // A page with its own find (a document, a sheet) takes the key first:
        // an accelerator runs only when the page did not handle it.
        { id: 'kx-edit-find', label: 'Find…', accelerator: 'CommandOrControl+F', click: () => on.command('find') },
        { id: 'kx-edit-find-next', label: 'Find Next', accelerator: 'CommandOrControl+G', click: () => on.command('find-next') },
        {
          id: 'kx-edit-find-previous',
          label: 'Find Previous',
          accelerator: 'CommandOrControl+Shift+G',
          click: () => on.command('find-previous'),
        },
        ...(isMac
          ? [
              { type: 'separator' },
              {
                label: 'Substitutions',
                submenu: [
                  { role: 'showSubstitutions' },
                  { type: 'separator' },
                  { role: 'toggleSmartQuotes' },
                  { role: 'toggleSmartDashes' },
                  { role: 'toggleTextReplacement' },
                ],
              },
              { label: 'Speech', submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] },
            ]
          : []),
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        {
          id: 'kx-view-actual-size',
          label: 'Actual Size',
          accelerator: 'CommandOrControl+0',
          click: () => on.command('zoom-reset'),
        },
        {
          id: 'kx-view-zoom-in',
          label: 'Zoom In',
          accelerator: 'CommandOrControl+Plus',
          click: () => on.command('zoom-in'),
        },
        {
          id: 'kx-view-zoom-out',
          label: 'Zoom Out',
          accelerator: 'CommandOrControl+-',
          click: () => on.command('zoom-out'),
        },
        { type: 'separator' },
        ...fileItem('kx-view-file-full-screen', 'Show File Full Screen', 'file-full-screen', 'CommandOrControl+Shift+F'),
        { role: 'togglefullscreen' },
      ],
    },
    {
      // Browser-standard history, so no page can strand the user. The
      // accelerators are native menu accelerators, so they work on any page,
      // including one the web app did not render.
      label: 'Go',
      submenu: [
        { id: 'kx-go-back', label: 'Back', accelerator: shortcuts.back, click: () => on.back() },
        {
          id: 'kx-go-forward',
          label: 'Forward',
          accelerator: shortcuts.forward,
          enabled: false,
          click: () => on.forward(),
        },
        { type: 'separator' },
        { id: 'kx-go-home', label: 'Home', accelerator: shortcuts.home, click: () => on.home() },
        { type: 'separator' },
        {
          // The shell has no address bar, so a session link is otherwise
          // unshareable. Enabled state follows refreshNavigationMenu (main.js).
          id: 'kx-go-copy-url',
          label: 'Copy Current URL',
          accelerator: 'CommandOrControl+L',
          enabled: false,
          click: () => on.copyUrl(),
        },
        { type: 'separator' },
        {
          id: 'kx-go-next-tab',
          // Off until the page reports its tab strip (menu-state.js TAB_MENU_IDS).
          enabled: false,
          visible: false,
          label: 'Show Next Tab',
          accelerator: 'Control+Tab',
          click: () => on.command('next-tab'),
        },
        {
          id: 'kx-go-prev-tab',
          // Off until the page reports its tab strip (menu-state.js TAB_MENU_IDS).
          enabled: false,
          visible: false,
          label: 'Show Previous Tab',
          accelerator: 'Control+Shift+Tab',
          click: () => on.command('prev-tab'),
        },
        // Mod+1…9 picks a tab (9 = the last), as in a browser. Hidden: nine
        // rows would crowd the menu, and the keys are the convention.
        ...Array.from({ length: 9 }, (_, index) => ({
          id: `kx-go-tab-${index + 1}`,
          // Electron rejects an item with no label, role or type (hidden or not).
          label: index === 8 ? 'Show Last Tab' : `Show Tab ${index + 1}`,
          accelerator: `CommandOrControl+${index + 1}`,
          enabled: false,
          visible: false,
          acceleratorWorksWhenHidden: true,
          click: () => on.command(`select-tab-${index + 1}`),
        })),
      ],
    },
    {
      role: 'windowMenu',
      // Off macOS, Electron's default Window menu also binds Mod+W to Close.
      // Keep File's Close Tab as the only owner of that accelerator.
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        {
          // The window in front: watch an Agent above another app.
          id: 'kx-window-keep-on-top',
          label: 'Keep on Top',
          type: 'checkbox',
          checked: false,
          click: (item, window) => on.keepOnTop(item.checked, window),
        },
        ...(isMac ? [{ type: 'separator' }, { role: 'front' }] : []),
      ],
    },
    {
      role: 'help',
      submenu: [
        {
          id: 'kx-help-shortcuts',
          label: 'Keyboard Shortcuts',
          accelerator: 'CommandOrControl+/',
          click: () => on.command('open-shortcuts'),
        },
      ],
    },
  ];
}

/** The rows a file open in the window turns on. */
const FILE_MENU_IDS = [
  'kx-file-download',
  'kx-file-download-as',
  'kx-file-copy-link',
  'kx-file-copy-path',
  'kx-file-print',
  'kx-view-file-full-screen',
];

/** Which file rows the page's open file takes. `file` null: no file is open. Pure. */
function fileMenuState(file) {
  const on = Boolean(file);
  return {
    'kx-file-download': on,
    'kx-file-download-as': on,
    'kx-file-copy-link': on && file.link === true,
    'kx-file-copy-path': on,
    'kx-file-print': on && file.print === true,
    'kx-view-file-full-screen': on,
  };
}

module.exports = { FILE_MENU_IDS, buildAppMenuTemplate, fileMenuState };
