/**
 * Copy for the "one table" story (/stories/one-table): one office seen from
 * above, where everyone works with their own AI behind their own walls, until
 * the walls come down. Plain English here, like go-home's; wire i18n keys once
 * the copy is locked.
 *
 * Voice rules: the `kortix-brand` skill. Every capability line is a sanctioned
 * line, word for word or shortened by deletion only: "Everyone works with the
 * same agents, skills, memory and connectors. Share a session, write in it
 * together, and approve what the agent does." and "Multiplayer AI. One AI for
 * the whole team." (multiplayer/model.ts), "Each message shows who sent it.
 * Anyone with access can pick up where the last person stopped."
 * (multiplayer/model.ts), "Approval gates you set. Off until you set them."
 * (claims.md, Approval gates), "Members are unlimited and free, and the
 * workspace shares one credit pool." (claims.md, Price). No metric, no
 * customer, no fear.
 */
export const oneTable = {
  kicker: 'A short story about AI for the whole team.',
  /** One line per screen of scroll, in story order. The scene times them. */
  captions: [
    { line: 'Everyone on the team has an AI now.' },
    { line: 'Each in its own booth.', sub: 'Its own chat. Its own memory.' },
    { line: 'Three of them are writing the same report.' },
    { line: 'Context travels by hand.', sub: 'Some of it never arrives.' },
    { line: 'Take the walls down.' },
    { line: 'Everyone works with the same agents.', sub: 'Share a session, write in it together.' },
    {
      line: 'Each message shows who sent it.',
      sub: 'Anyone with access can pick up where the last person stopped.',
    },
    {
      line: 'Approve what the agent does.',
      sub: 'Approval gates you set. Off until you set them.',
    },
    {
      line: 'Bring the whole team.',
      sub: 'Members are free, and the workspace shares one credit pool.',
    },
  ],
  /** The status line, bottom left: how many copies of the same report exist. */
  copies: 'Copies of the report',
  /** The messages on the table, in thread order. Each shows who sent it. */
  messages: [{ who: 'Member 2' }, { who: 'Member 3' }, { who: 'Member 6' }],
  /** The one exact action the agent holds for a person's decision, and the stamp it takes. An example. */
  approval: {
    app: 'Agent · Gmail',
    action: 'Send the Q3 report to Northwind',
    deny: 'Deny',
    approve: 'Approve',
    approved: 'Approved',
  },
  final: {
    title: 'One table.',
    lead: 'One AI for the whole team.',
  },
  hint: 'Scroll to begin',
} as const;
