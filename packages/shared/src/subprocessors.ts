/**
 * The authoritative subprocessor list that the Data Processing Addendum
 * (section 7.2, Annex III) points to. `/legal/subprocessors` renders it, and the
 * API emails it (`apps/api/src/billing/services/subprocessor-notices.ts`).
 * Procedure: the `compliance` skill.
 *
 * A new subprocessor needs 30 days' notice before it processes customer
 * personal data (DPA section 7.3). Add its row with `addedOn` set to the day
 * the change merges, and move `SUBPROCESSORS_UPDATED` to the same day. Prod
 * emails the notice once the row is live there (the release has 7 days), and
 * the row takes effect `addedOn` + 37 days: every customer gets 30 to 37 days.
 * Send the subprocessor no customer data before that date.
 *
 * Changing an existing row (purpose, location) needs no `addedOn`. Delete the
 * row of a vendor that no longer receives customer data; that sends no email.
 *
 * Prefer a vendor or region in the EU. A row whose location is outside the EU
 * also needs its EU data boundary decision in the same PR
 * (apps/api/src/accounts/data-boundary.ts): the `compliance` skill, section
 * "EU data residency for a new service".
 *
 * `tests/unit/subprocessors.test.ts` ties the list to the code: every key of
 * the prod API environment (`apps/api/.env.prod`) is classified there, a vendor
 * key needs a row, and a row needs evidence that the vendor is still used.
 */

export type Subprocessor = {
  name: string;
  purpose: string;
  location: string;
  /** `YYYY-MM-DD`: the day the row merged. Set on a newly added row only. */
  addedOn?: string;
};

/** The notice the DPA promises (section 7.3). */
export const SUBPROCESSOR_NOTICE_DAYS = 30;
/** The time a merged row has to reach prod before its notice gives fewer than 30 days. */
export const SUBPROCESSOR_RELEASE_DAYS = 7;

export const SUBPROCESSORS_UPDATED = "2026-12-07";

/** The first day `row` may process customer personal data (`YYYY-MM-DD`), or null for an established row. */
export function subprocessorEffectiveDate(row: Subprocessor): string | null {
  if (!row.addedOn) return null;
  const date = new Date(`${row.addedOn}T00:00:00Z`);
  date.setUTCDate(
    date.getUTCDate() + SUBPROCESSOR_NOTICE_DAYS + SUBPROCESSOR_RELEASE_DAYS,
  );
  return date.toISOString().slice(0, 10);
}

/** `2026-11-24` → `November 24, 2026`. */
export function formatSubprocessorDate(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

/**
 * Platinum Inference serves every Kortix-managed model. These are the upstream
 * ids of Platinum's model tables (`UpstreamName` in Platinum
 * `apps/api/src/inferenceModels.ts`) that may receive Kortix customer data, and
 * the row that names each one. An upstream that is not here gets no Kortix
 * customer data, a fallback included: add its row (with `addedOn`) and its id
 * here first, then route to it from the row's effective date.
 * `tests/unit/subprocessors.test.ts` checks that every value is a row.
 */
export const PLATINUM_INFERENCE_UPSTREAMS: Readonly<Record<string, string>> = {
  morph: "OpenCode Zen; Morph",
  zen: "OpenCode Zen; Morph",
  google: "Google LLC",
  inworld: "Theai, Inc. (Inworld AI)",
  // Announced for EU dictation; Platinum has no Mistral route yet.
  mistral: "Mistral AI",
};

/** Treg's operator: Kortix Toolbox sends it no customer data before this row's effective date. */
export const TREG_SUBPROCESSOR_NAME = "Superdesign Dev Pty Ltd";

export const SUBPROCESSORS_CORE: readonly Subprocessor[] = [
  {
    name: "Amazon Web Services, Inc.",
    purpose:
      "Hosting of the API and gateway, storage, secrets, transactional email (SES)",
    location: "Germany",
  },
  {
    name: "Supabase, Inc.",
    purpose: "Database and authentication",
    location: "Germany",
  },
  {
    name: "Cloudflare, Inc.",
    purpose:
      "DNS, content delivery, web application firewall, and the proxy in front of the Kortix and Kortix Platinum APIs",
    location: "Global edge network",
  },
  {
    name: "Vercel Inc.",
    purpose: "Website and web app hosting, web analytics",
    location: "Global edge network; functions in Germany",
  },
  {
    name: "Scaleway SAS",
    purpose:
      "Servers and storage for agent sandboxes and their files, and the sandbox control plane (Kortix Platinum, EU)",
    location: "Netherlands",
  },
  {
    name: "PlanetScale, Inc.",
    purpose: "Sandbox control-plane database (Kortix Platinum)",
    location: "Germany; United States for the US region",
  },
  {
    name: "OpenCode Zen; Morph",
    purpose:
      "Inference for Kortix-managed AI models, through Kortix Platinum Inference",
    location: "United States",
  },
  {
    name: "Theai, Inc. (Inworld AI)",
    purpose:
      "Speech-to-text for dictation and text-to-speech for voice, for Kortix-managed audio models",
    location: "United States",
    addedOn: "2026-12-03",
  },
  {
    name: "Google LLC",
    purpose:
      "Inference for Kortix-managed AI models (Gemini), through Kortix Platinum Inference; second speech-to-text and text-to-speech service for dictation and voice",
    location: "United States",
    addedOn: "2026-12-03",
  },
  {
    name: "GitHub, Inc.",
    purpose: "Hosting of Kortix-managed project repositories",
    location: "United States",
  },
  {
    name: "Resend, Inc.",
    purpose:
      "Transactional email delivery (fallback provider); agent email inboxes, when you connect one",
    location: "United States",
  },
  {
    name: "Better Stack, Inc.",
    purpose: "Application logs and error reporting",
    location: "European Union",
  },
  {
    name: "Langfuse GmbH",
    purpose:
      "AI request metadata (model, tokens, latency); no prompts or outputs",
    location: "European Union",
  },
  {
    name: "PostHog, Inc.",
    purpose: "Product analytics and session replay; replays of signed-in use hide input and all text except our interface labels",
    location: "European Union",
  },
  {
    name: "Tavily; Serper; Firecrawl",
    purpose:
      "Web search and page retrieval when an agent uses these tools, in workspaces without the EU data boundary",
    location: "United States",
  },
  {
    name: TREG_SUBPROCESSOR_NAME,
    purpose: "Data tools in Kortix Toolbox (Treg) when an agent uses them",
    location: "United States",
    addedOn: "2026-12-05",
  },
  {
    name: "Plain",
    purpose: "Customer support tickets and replies",
    location: "United Kingdom",
  },
  {
    name: "Stripe, Inc.",
    purpose: "Payment processing and billing",
    location: "United States, European Union",
  },
];

export const SUBPROCESSORS_OPTIONAL: readonly Subprocessor[] = [
  {
    name: "Hivelocity, Inc.",
    purpose:
      "Servers and the control plane for agent sandboxes in the US region (Kortix Platinum), when your workspace uses it",
    location: "United States",
  },
  {
    name: "Wasabi Technologies, LLC",
    purpose:
      "Storage of sandbox templates and files in the US region (Kortix Platinum), when your workspace uses it",
    location: "United States",
    addedOn: "2026-10-27",
  },
  {
    name: "Mistral AI",
    purpose:
      "Speech-to-text for dictation, in workspaces with the EU data boundary on",
    location: "European Union",
    addedOn: "2026-12-03",
  },
  {
    name: "Telnyx LLC",
    purpose:
      "Agent phone numbers: text messages, calls and call recordings, when you add a number",
    location: "United States",
    addedOn: "2026-12-03",
  },
  {
    name: "Composio",
    purpose: "Managed connectors to third-party apps, when you connect one",
    location: "United States",
  },
  {
    name: "Expo (650 Industries, Inc.)",
    purpose:
      "Push notifications to the Kortix mobile app, when you enable them (title, short message, and a link; no files)",
    location: "United States",
  },
  {
    name: "Slack Technologies, LLC",
    purpose: "Slack channel, when you connect a workspace",
    location: "United States",
  },
  {
    name: "Microsoft Corporation",
    purpose: "Microsoft Teams channel, when you connect a tenant",
    location: "United States",
  },
];
