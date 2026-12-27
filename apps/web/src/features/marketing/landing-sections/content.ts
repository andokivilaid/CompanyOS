/**
 * Copy for the landing sections under the hero.
 *
 * Every claim below is a sentence from `kortix-brand` verbal/claims.md
 * (section 2), shortened by deletion only, or a fact from the project docs
 * (`content/docs/developers.mdx` "Git", `content/docs/guide.mdx` "Drive"). The
 * FAQ is not here: it is imported from `faq/content.ts`, whose accuracy gate
 * and translations stay where they are.
 *
 * Do not add, in this file or in the sections it feeds:
 *   - a licence name ("open source" and stop);
 *   - a number other than "20,000+ GitHub stars" (claims.md allows "3,000+
 *     apps" on the agent-computer page only);
 *   - "microVM", "container" or "air-gapped";
 *   - "secrets never enter the machine": only CONNECTOR credentials don't;
 *   - "only a human can merge" or "gates are on": merge is default-deny for
 *     agents and approval gates are off until you set them;
 *   - a SOC 2 line without its Type.
 *
 * New English strings have no translation key yet, so every locale shows the
 * English until `marketing` keys are generated for them.
 */

export const faqHeading = {
  title: 'The questions people ask.',
  titleMuted: 'Answered plainly.',
} as const;
