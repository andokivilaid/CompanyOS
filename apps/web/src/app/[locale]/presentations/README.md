# Films and share cards

Two route trees built to be rendered, never browsed:

- `film/` — launch and product videos as code. Every frame is a pure function
  of the frame number; the same tree plays live and renders to MP4
  (`scripts/film/render.ts`).
- `card/` — the share card of each scroll story and the stories index,
  rendered to the 1200 × 630 PNGs in `public/` (`scripts/film/card.ts`).

Both are public and `noindex`. The authoring guide is the `kortix-film` skill
(`.agents/skills/kortix-film/SKILL.md`).
