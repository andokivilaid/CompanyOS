/**
 * Copy for "The someday list" (/stories/someday): a year-old list of ideas on
 * a kitchen fridge, handed over one night. Plain English here, like the
 * landing copy in `landing/content.ts`; wire i18n keys once the copy is
 * locked.
 *
 * Voice rules: the `kortix-brand` skill. Every capability line is a claims.md
 * row, shortened by deletion only: "Hand it an outcome, AI agents run it
 * 24/7" (Promise line, word for word); "Agents in parallel, each on its own
 * computer" (Parallel work); "Checked by a separate agent and a change
 * request" (Outcome loop); "You decide what lands" (Path to `main`: work lands
 * through a change request, the go-home precedent). No metric, no customer,
 * no fear.
 */
export const someday = {
  kicker: 'A short story about AI agents for founders and small businesses.',
  /** One line per beat, in story order. The scene times them. */
  captions: [
    { line: 'Every founder keeps a someday list.' },
    { line: 'This one has been up for a year.' },
    { line: 'The business always needed you more.' },
    { line: 'Tonight, hand over the list.' },
    { line: 'Agents in parallel, each on its own computer.' },
    {
      // A no-break space keeps "some of" together, so the line breaks after it: "someday is done" stays whole.
      line: 'By breakfast, some\u00a0of someday is done.',
      sub: 'Checked by a separate agent and a change request.',
    },
    { line: 'You decide what lands.' },
    { line: 'Then you add one more.' },
  ],
  /** The list on the fridge, in the founder's hand. `added` is the line written at the end. */
  list: {
    title: 'Someday',
    items: [
      'Launch in Germany',
      'Call everyone who cancelled',
      'Start the newsletter',
      'Answer every review',
      'Try a yearly plan',
      'Find a café that stocks us',
    ],
    added: 'Launch in Japan',
  },
  /** The line written under the photo of the list, one entry per written line. An example outcome. */
  outcome: ['Start on my someday list.', 'Drafts by breakfast.'],
  /** The quiet mark a separate agent leaves on each sheet it checked. */
  reviewed: 'Reviewed',
  /** What comes back by morning, one sheet per list line (`item` is its index). The last one goes back with a note. */
  sheets: [
    { item: 2, label: 'Newsletter', title: 'Issue 1' },
    { item: 3, label: 'Reviews', title: 'Thank you' },
    { item: 0, label: 'German site', title: 'Willkommen', note: 'Less formal.' },
  ],
  /** The status line while the year goes by. */
  months: [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ],
  final: {
    title: 'Someday starts tonight.',
    lead: 'Hand it an outcome, AI agents run it 24/7.',
  },
  hint: 'Scroll to begin',
} as const;
