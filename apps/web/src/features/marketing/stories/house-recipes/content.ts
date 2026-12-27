/**
 * Copy for "House recipes" (/stories/house-recipes): a company's know-how,
 * scattered over one work table, filed into one recipe box. Plain English
 * here, like go-home's; wire i18n keys once the copy is locked.
 *
 * Voice rules: the `kortix-brand` skill. Every capability line is a
 * claims.md row, word for word or shortened by deletion only: "Everyone works
 * with the same agents, skills, memory and connectors." (Multiplayer, word
 * for word); "An agent can propose the change. A person approves it." (Agents
 * edit themselves, by deletion); "You decide what lands." (Path to `main`,
 * the short form for a story); and the last frame's lead is the what-is line
 * in positioning.md, word for word. Sample data is Acme, Northwind, Globex,
 * Initech, Umbrella; people are numbers. No metric, no customer, no fear.
 */
export const houseRecipes = {
  kicker: 'A short story about one place for your team’s AI skills, prompts and memory.',
  /** One line per beat, in story order. The scene times them. */
  captions: [
    { line: 'Every company has its recipes.' },
    { line: 'They live everywhere.', sub: 'In a DM, in a doc, in someone’s head.' },
    { line: 'So everyone does it a little differently.' },
    { line: 'Put them in one box.' },
    { line: 'Skills: how the work is done.' },
    { line: 'Prompts: how you sound.' },
    { line: 'Memory: what you learned the hard way.' },
    {
      line: 'Every agent works from the same box.',
      sub: 'Everyone works with the same agents, skills, memory and connectors.',
    },
    {
      line: 'You decide what lands.',
      sub: 'An agent can propose the change. A person approves it.',
    },
    { line: 'Day one. The new hire gets it right.' },
  ],
  /** The box's three dividers, front to back. The same words, in the same order, everywhere. */
  sections: ['Skills', 'Prompts', 'Memory'],
  /** What lies on the table before the box: each scrap is one recipe. */
  scraps: {
    napkin: 'New client welcome',
    index: { title: 'Monthly close', lines: ['Invoices', 'Accruals', 'Sign-off'] },
    triage: ['Bug triage', 'Repro first'],
    pdf: ['Northwind', 'wants a PDF'],
  },
  /** Where the renewal email lives today: a DM, a doc, a sticky note, one person's head. */
  sources: {
    dm: { from: 'Member 6', text: 'Use this for renewals:' },
    doc: 'Renewal email (old)',
    note: 'less formal!',
    head: 'Never quote before the call.',
  },
  /** The same email, four ways: one per member, then the house way. */
  emails: {
    title: 'Renewal email',
    authors: ['Member 1', 'Member 2', 'Member 3', 'Member 4'],
    greetings: ['Hi Acme team,', 'Hello Northwind,', 'Hey Globex!!', 'Dear Initech,'],
    /** The old price in the old doc, crossed out. Sample data. */
    oldPrice: '$4,800',
    house: [
      'Hi Acme team,',
      'Hi Northwind team,',
      'Hi Globex team,',
      'Hi Initech team,',
      'Hi Umbrella team,',
    ],
    ask: 'Can we talk this week?',
    /** Who signs the new hire's first email (beat 10). */
    newHire: 'Member 5',
    /** The attachment on the new hire's email: the approved fourth step at work. */
    attachment: 'PDF',
  },
  /** The card each divider holds up. */
  cards: {
    skill: {
      title: 'Renewal email',
      lines: ['1  Read the account notes', '2  Lead with their results', '3  Ask for a call'],
      /** The step an agent proposes in beat 9, from what the team learned ("Northwind wants a PDF."). A person approves it. */
      proposed: '4  Attach a PDF',
    },
    prompt: { title: 'How we write', lines: ['Short, warm, no jargon.', 'Sign with your name.'] },
    memory: {
      title: 'What we learned',
      lines: ['Northwind wants a PDF.', 'Never quote before the call.'],
    },
  },
  /** The other cards filed in the box, by divider. */
  filed: {
    skills: ['Monthly close', 'Bug triage', 'New client welcome'],
    prompts: ['Renewal prompt'],
  },
  final: {
    title: 'Your company’s recipes, in one place you own.',
    lead: 'Your agents, their skills, your company memory, and every connector in one git repo you own.',
  },
  hint: 'Scroll to begin',
} as const;
