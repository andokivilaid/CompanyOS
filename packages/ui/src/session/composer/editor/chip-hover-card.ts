/**
 * The hover card for chips inside the composer editor.
 *
 * Chips carry their card as `data-chip-kind` / `data-chip-info`
 * (`mention-chip.tsx`'s `chipTipAttrs`). In a sent message a CSS
 * pseudo-element paints it (`.kortix-chip-tip` in `styles/components.css`).
 * Inside the editor it cannot: the editor is a scroll container one line tall,
 * so anything drawn in it is clipped. This draws the same card as one element
 * on `document.body`, above the hovered chip, after the tooltip delay (150ms)
 * and with no animation (motion.md).
 */
const SHOW_DELAY_MS = 150;

export function attachChipHoverCard(root: HTMLElement): () => void {
  let card: HTMLDivElement | null = null;
  let timer: number | null = null;
  let current: HTMLElement | null = null;

  const hide = () => {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    current = null;
    card?.remove();
    card = null;
  };

  const show = (chip: HTMLElement) => {
    const kind = chip.dataset.chipKind;
    if (!kind) return;
    card?.remove();
    card = document.createElement('div');
    card.setAttribute('role', 'tooltip');
    card.className =
      'bg-foreground text-background pointer-events-none fixed z-[100000] max-w-80 rounded-md px-2 py-1 text-xs break-words';
    const head = document.createElement('div');
    head.textContent = kind;
    card.append(head);
    const info = chip.dataset.chipInfo;
    if (info) {
      const line = document.createElement('div');
      line.className = 'opacity-70';
      line.textContent = info;
      card.append(line);
    }
    // Above the chip, the side `Hint` opens on (`side="top"`); below it only
    // when there is no room above.
    const rect = chip.getBoundingClientRect();
    card.style.left = `${Math.round(rect.left)}px`;
    card.style.visibility = 'hidden';
    document.body.append(card);
    const above = rect.top - card.offsetHeight - 6;
    card.style.top = `${Math.round(above >= 4 ? above : rect.bottom + 6)}px`;
    card.style.visibility = '';
  };

  const onOver = (event: MouseEvent) => {
    const chip = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-chip-kind]');
    if (!chip || chip === current) return;
    hide();
    current = chip;
    timer = window.setTimeout(() => show(chip), SHOW_DELAY_MS);
  };
  const onOut = (event: MouseEvent) => {
    const to = event.relatedTarget as Node | null;
    if (current && to && current.contains(to)) return;
    hide();
  };

  root.addEventListener('mouseover', onOver);
  root.addEventListener('mouseout', onOut);
  root.addEventListener('keydown', hide);
  window.addEventListener('scroll', hide, { capture: true, passive: true });
  return () => {
    hide();
    root.removeEventListener('mouseover', onOver);
    root.removeEventListener('mouseout', onOut);
    root.removeEventListener('keydown', hide);
    window.removeEventListener('scroll', hide, { capture: true });
  };
}
