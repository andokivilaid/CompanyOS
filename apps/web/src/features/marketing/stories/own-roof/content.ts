/**
 * Copy for the "under your own roof" story (/stories/own-roof): one evening in
 * a company's own house, told twice. Plain English here, like the landing copy
 * in `landing/content.ts`; wire i18n keys once the copy is locked.
 *
 * Voice rules: the `kortix-brand` skill. Every capability line is a claims.md
 * row, shortened by deletion only: "Open source. Read it, fork it, audit it."
 * (Source, word for word), "Every action is recorded." (Audit), "Run it … on
 * your own on-prem network." (Hosting), "Any model … your … keys" (Models).
 * "Their model. Their cloud. Your company on their side of the wall." is the
 * sanctioned line for the lab-hosted alternative (concepts.md): a fact about
 * ownership, never an attack. The on-prem beat's sub, "We scope isolated
 * topologies with you.", is the claims.md line for a fully isolated setup: on
 * a default self-host the control plane is yours and agent sandboxes run on
 * the provider you configure (self-hosted/content.ts), so no line here says
 * the agents run on your box by default.
 * "You decide what lands" is the Path to `main` row as go-home states it. The
 * last lead is the /sovereign hero line. No metric, no customer, no fear.
 */
export const ownRoof = {
  kicker: 'A short story about open-source AI agents on your own infrastructure.',
  /** One line per beat, in story order. The scene times them. */
  captions: [
    { line: 'Everything your company knows lives here.' },
    { line: 'To use AI, you send it out.' },
    { line: 'Their model. Their cloud.', sub: 'Your company on their side of the wall.' },
    { line: 'What if the agents came to you?' },
    /** No-break spaces keep each verb with its "it" when the line wraps on a phone. */
    { line: 'Open source. Read\u00a0it, fork\u00a0it, audit\u00a0it.' },
    { line: 'Every action is recorded.', sub: 'You decide what lands.' },
    /**
     * The story draws agents working inside the house. On a default self-host
     * the agents' sandboxes run on the configured provider (self-hosted/content.ts
     * honesty gate), so this beat names the topology that does put them inside
     * your walls: on-prem, scoped with us (claims.md, the "air-gapped" rule's
     * sanctioned line, cut by deletion).
     */
    { line: 'Run it on your own on-prem network.', sub: 'We scope isolated topologies with you.' },
    { line: 'Any model. Your keys.' },
    { line: 'Lock up. You keep the keys.' },
  ],
  /** Words drawn inside the house: the ledger's entries (sample data) and the label on the server. */
  art: {
    ledger: [
      'Read the Acme contract',
      'Drafted Northwind invoice',
      'Compared Globex terms',
      'Updated Initech report',
      'Drafted Umbrella reply',
      'Checked Vandelay forecast',
    ],
    label: 'ours',
  },
  final: {
    title: 'Under your own roof.',
    lead: 'Open source, on your infrastructure, with any model.',
  },
  hint: 'Scroll to begin',
} as const;

export type OwnRoofArt = typeof ownRoof.art;
