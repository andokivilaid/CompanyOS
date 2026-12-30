import type { ReactNode } from 'react';

import { keyCaps } from '../lib/keys';
import { Kbd, KbdGroup } from './kbd';

/** A shortcut as key caps, in this system's own words: `<Keys keys={['mod', 'I']} />` is ⌘ I or Ctrl I. */
export function Keys({ keys }: { keys: readonly string[] }) {
  return (
    <KbdGroup>
      {keyCaps(keys).map((key) => (
        <Kbd key={key}>{key}</Kbd>
      ))}
    </KbdGroup>
  );
}

/** A tooltip's content: the action, then its keys. */
export function KeyHint({ label, keys }: { label: ReactNode; keys: readonly string[] }) {
  return (
    <span className="flex items-center gap-2">
      {label}
      <Keys keys={keys} />
    </span>
  );
}
