/**
 * Copy for the "close the lid" story (/stories/close-the-lid): a night train,
 * a coding agent's run half done, a laptop at 4%. Plain English here, like
 * the landing copy in `landing/content.ts`; wire i18n keys once the copy is
 * locked.
 *
 * Voice rules: the `kortix-brand` skill. "Cloud computer" is the glossary
 * noun for a session's machine (voice-and-tone.md); "computer" alone is a
 * person's own. Every capability line is a claims.md row or a sanctioned
 * developer phrase (positioning.md, Developers), word for word or shortened
 * by deletion only: "Each session has its own isolated
 * machine and branch." (One sandbox per session), "Merge is default-deny for
 * agents." (Path to `main`), "A managed cloud for your coding agents."
 * (Developers: Promise). The phone shows a change request a person merges
 * ("read a change request's diff and merge it", `surfaces/content.ts`). No
 * preview link: a change request carries no preview URL today
 * (`apps/api/src/projects/review-adapters.ts`). No harness name, no metric.
 */
export const closeTheLid = {
  kicker: 'A short story about coding agents that keep running in the cloud.',
  /** One line per beat, in story order. The scene times them. */
  captions: [
    { line: 'The run is half done.' },
    { line: 'The battery isn’t.' },
    { line: 'So the lid stays open.', sub: 'And you watch it.' },
    { line: 'What if the work didn’t need your laptop?' },
    {
      line: 'Hand it to its own cloud computer.',
      sub: 'Each session has its own isolated machine and branch.',
    },
    { line: 'Close the lid.', sub: 'Look out the window.' },
    { line: 'It keeps going.', sub: 'While your laptop sleeps.' },
    { line: 'A change request is waiting.' },
    { line: 'You decide what lands.', sub: 'Merge is default-deny for agents.' },
  ],
  /** The run on the laptop: an illustration of a coding agent at work, with placeholder data. */
  run: {
    repo: 'acme/web',
    task: 'Move checkout to the new payments API',
    done: ['Read the codebase', 'Plan the change', 'Update 23 files'],
    current: 'Run the tests',
    next: ['Fix what fails', 'Write the summary'],
  },
  /** The phone on the platform: the finished work, waiting for a person. An illustration, not a Kortix screen. The scene keeps `time` on the story's clock. */
  phone: {
    time: '6:52',
    repo: 'acme/web',
    kind: 'Change request',
    number: '#42',
    title: 'Move checkout to the new payments API',
    by: 'Opened by an agent',
    files: '23 files',
    added: '+412',
    removed: '−96',
    diff: [
      { sign: '−', code: 'await legacyPay(order)' },
      { sign: '+', code: 'await payments.charge(order)' },
      { sign: '+', code: 'await receipts.send(order.id)' },
    ],
    view: 'View diff',
    merge: 'Merge',
    merged: 'Merged',
  },
  final: {
    title: 'Close the lid.',
    lead: 'A managed cloud for your coding agents.',
  },
  hint: 'Scroll to begin',
} as const;
