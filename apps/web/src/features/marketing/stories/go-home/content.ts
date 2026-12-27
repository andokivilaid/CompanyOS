/**
 * Copy for the "go home" story (/stories/go-home): one evening at the office,
 * lived twice. Plain English here, like the landing copy in
 * `landing/content.ts`; wire i18n keys once the copy is locked.
 *
 * Voice rules: the `kortix-brand` skill. Every capability line is a claims.md
 * row: "Hand it an outcome, AI agents run it 24/7" (Promise line, word for
 * word), "on their own computers at any hour" and "checked by a separate
 * agent" (Outcome loop), "You decide what lands" (Path to `main`: work lands
 * through a change request). No metric, no customer, no fear.
 */
export const goHome = {
  kicker: 'A short story about AI agents, and one evening at the office.',
  /** One line per screen of scroll, in story order. The scene times them. */
  captions: [
    { line: 'Every company has one window that never goes dark.' },
    { line: 'It’s yours.' },
    { line: 'You came here to build something.', sub: 'Not to copy, paste and chase.' },
    { line: 'What if tonight went differently?' },
    { line: 'Hand it an outcome.' },
    { line: 'Agents take it from there.', sub: 'Each on its own computer, at any hour.' },
    { line: 'Go home.', sub: 'Dinner’s still warm.' },
    { line: 'Morning. It’s done.', sub: 'You decide what lands.' },
  ],
  /** The work that piles up on the desk. A red dot marks the overdue ones. */
  cards: [
    { label: 'Invoices · 214', late: true },
    { label: 'Board deck' },
    { label: 'Reply to investors', late: true },
    { label: 'CRM cleanup' },
    { label: 'Weekly report' },
    { label: 'Support · 58 open' },
    { label: 'Vendor contracts' },
    { label: 'Q3 forecast' },
    { label: 'Hiring pipeline' },
    { label: 'Expense reports' },
    { label: 'Churn analysis' },
    { label: 'Slack · 99+' },
    { label: 'Onboarding bug', late: true },
    { label: 'Pricing page' },
  ],
  /** The one sentence you hand over. An example outcome. */
  outcome: 'Reconcile this month’s invoices and have the report ready by morning.',
  phone: {
    time: '6:12',
    day: 'Tuesday',
    app: 'Kortix',
    when: 'now',
    title: 'Month-end report is ready',
    body: 'Invoices reconciled and checked by a second agent.',
    review: 'Review',
    approve: 'Approve',
    approved: 'Approved',
  },
  final: {
    title: 'Tonight, go home.',
    lead: 'Hand it an outcome, AI agents run it 24/7.',
  },
  hint: 'Scroll to begin',
} as const;
