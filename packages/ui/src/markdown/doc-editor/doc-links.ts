import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

/** Opens a doc's link: the host's own way (a file in the workspace), else a new browser tab. */
export type OpenLink = (href: string) => void;

/** A link opens in a new tab, never in place of the app. */
export function openInNewTab(href: string) {
  window.open(href, '_blank', 'noopener,noreferrer');
}

/** The `href` of the link a click landed in, inside `root`; null for any other click. */
function clickedHref(root: HTMLElement, target: EventTarget | null): string | null {
  const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  const link = element?.closest('a[href]');
  return link && root.contains(link) ? link.getAttribute('href') : null;
}

/**
 * A doc's links. Reading (the editor is not editable), a click opens one.
 * Editing, a click puts the caret in it; ⌘-click (Ctrl-click) or the link
 * menu's Open opens it (`DocMenus`).
 */
export const DocLinkClicks = Extension.create<{ open: OpenLink }>({
  name: 'docLinkClicks',
  addOptions: () => ({ open: openInNewTab }),
  addProseMirrorPlugins() {
    const { open } = this.options;
    return [
      new Plugin({
        key: new PluginKey('docLinkClicks'),
        props: {
          handleDOMEvents: {
            click: (view, event) => {
              if (event.button !== 0) return false;
              if (view.editable && !(event.metaKey || event.ctrlKey)) return false;
              const href = clickedHref(view.dom, event.target);
              if (!href) return false;
              event.preventDefault();
              open(href);
              return true;
            },
          },
        },
      }),
    ];
  },
});
