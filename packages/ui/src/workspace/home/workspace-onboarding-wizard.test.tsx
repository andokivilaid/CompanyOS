import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type {
  AdminConnector,
  DiscoverConnector,
  KortixProject,
  OnboardingProfile,
} from "@kortix/sdk";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { act } from "react";

/**
 * The workspace setup wizard: every answer is a real write the wizard waits
 * for, a refused write keeps the step with its reason, and a skipped step
 * reads "Not connected" / "Skip for now", never "Connected".
 */

const browser = new Window({ url: "http://localhost" });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser,
  document: browser.document,
  navigator: browser.navigator,
  HTMLElement: browser.HTMLElement,
  HTMLInputElement: browser.HTMLInputElement,
  Element: browser.Element,
  Node: browser.Node,
  Event: browser.Event,
  MouseEvent: browser.MouseEvent,
  PointerEvent: browser.PointerEvent,
  FocusEvent: browser.FocusEvent,
  KeyboardEvent: browser.KeyboardEvent,
  CustomEvent: browser.CustomEvent,
  getComputedStyle: browser.getComputedStyle.bind(browser),
  // The pick grid's scroll area watches its size; happy-dom has no observer.
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

// After the globals: react-dom decides at load whether the DOM has `input` events.
const { createRoot } = await import("react-dom/client");

const PROJECT = "synthetic-workspace";
let connectors: AdminConnector[] = [];
let extraCatalog: DiscoverConnector[] = [];
let installedProfiles: string[] | undefined;
let detailVariants: { kind: string; url: string | null; installed?: string[] }[] = [];
/** The server's installed profiles per managed app id (catalog `installed`). */
let managedInstalled: Record<string, string[]> = {};
/** The workspace's Slack install and Teams install, as the server returns them. */
let slackInstallation: unknown = null;
let teamsInstallation: { publishState?: string | null } | null = null;
const catalog = (): DiscoverConnector[] => [
  ...extraCatalog,
  ...["GitHub", "Gmail", "Notion", "Figma"].map((name): DiscoverConnector => ({ id: name.toLowerCase(), slug: name.toLowerCase(), name, kind: "composio", description: null, url: null, icon: null, domain: "example.test", categories: [], feeds: [], popularity: null, installed: managedInstalled[name.toLowerCase()] ?? [] })),
];
const saveProfile = mock(async (_id: string, profile: OnboardingProfile) =>
  project({ onboarding: profile }),
);
// The server stamps once and names the request that did (KRTX-5732).
const stamp = mock(
  async (
    _id: string,
    _completed: boolean,
  ): Promise<KortixProject & { onboarding_completed_now?: boolean }> => ({
    ...project({ onboarding_completed_at: "2026-11-27T00:00:00Z" }),
    onboarding_completed_now: true,
  }),
);
const connectApp = mock(
  async (_input: unknown, _deps?: unknown, _onCreated?: () => void) => {},
);
const invite = mock(async (_id: string, input: { email: string; role?: string }) => {
  if (input.email.startsWith("taken")) throw new Error("Already a member");
  return {} as never;
});
/** The `member.invite` verdict the permission probe answers. */
let canInvite = false;
/** Whether the probe has not answered yet. */
let inviteLoading = false;
const connectMcpApp = mock(
  async (_input: unknown, _deps?: unknown, _onCreated?: () => void) => {},
);

function project(metadata: Record<string, unknown>): KortixProject {
  return {
    id: PROJECT,
    account_id: "synthetic-account",
    metadata,
  } as unknown as KortixProject;
}

const sdk = await import("@kortix/sdk");
mock.module("@kortix/sdk", () => ({
  ...sdk,
  setWorkspaceOnboardingProfile: saveProfile,
  setWorkspaceOnboardingComplete: stamp,
  inviteWorkspaceMember: invite,
  listConnectors: async () => ({ connectors }),
  listDiscoverConnectors: async () => ({ items: catalog(), hasMore: false }),
  listDiscoverSections: async () => ({ popular: [], categories: [], sections: [] }),
  listConnectToolkits: async (_id: string, query: { q?: string }) => ({ provider: 'composio', toolkits: query.q === 'Slack' ? [{ slug: 'Slack', name: 'Slack', connected: false, isNoAuth: false, logo: null }] : query.q === 'Figma' ? [{ slug: 'figma', name: 'Figma', connected: false, isNoAuth: false, logo: null }] : [], hasMore: false }),
  getDiscoverConnector: async (_id: string, id: string) => ({ item: catalog().find((item) => item.id === id), variants: detailVariants, installed: installedProfiles ?? catalog().find((item) => item.id === id)?.installed }),
  getSlackInstallation: async () => slackInstallation,
  getSlackMode: async () => ({
    oauth_available: true,
    install_url: "https://slack.test/install",
  }),
}));
const sdkReact = await import("@kortix/sdk/react");
mock.module("@kortix/sdk/react", () => ({
  ...sdkReact,
  useTeamsInstall: () => ({ data: teamsInstallation, refetch: async () => {} }),
}));
const permission = await import("../../internal/lib/use-permission");
mock.module("../../internal/lib/use-permission", () => ({
  ...permission,
  useCan: () => ({ allowed: canInvite, reason: "test", isLoading: inviteLoading, isError: false }),
}));
const connect = await import("../projects/onboarding/connect-app");
mock.module("../projects/onboarding/connect-app", () => ({
  ...connect,
  connectApp,
  connectMcpApp,
}));

// The entrance animation is motion's; happy-dom cancels it with an AbortError.
const primitives = await import("../../internal/auth/auth-primitives");
mock.module("../../internal/auth/auth-primitives", () => ({
  ...primitives,
  Rise: ({ children }: { children: React.ReactNode }) => children,
}));

const { WorkspaceOnboardingWizard } =
  await import("./workspace-onboarding-wizard");
const { setUiTelemetry } = await import("../../lib/telemetry");
/** What the wizard reported through the @kortix/ui telemetry sink. */
const tracked: Array<{ event: string; properties?: Record<string, string | number | boolean> }> = [];
setUiTelemetry({ track: (event, properties) => tracked.push({ event, properties }) });
const { TestUiHost } = await import("../../test-utils/ui-host");
const { IntlTestProvider } = await import("../../test-utils/intl");
const { defaultUiMessages } = await import("../../i18n");

const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
const onFinished = mock((_started: boolean, _skipped: boolean) => {});
let renderedClient: QueryClient;
// Every client a render made: an earlier one's in-flight query can resolve after
// teardown removes `window`, and its notification then throws (CI, 2026-12-04).
const clients: QueryClient[] = [];

/** The host's checkout: what each `open` answers, or the error it throws. */
let checkoutOpens: Array<boolean | Error> = [];
const openCheckout = mock(async () => {
  const outcome = checkoutOpens.shift() ?? true;
  if (outcome instanceof Error) throw outcome;
  return outcome;
});
const signOut = mock(() => {});
const CHECKOUT = { open: openCheckout, signOut };

async function render(saved: OnboardingProfile = {}, projectId = PROJECT, checkout?: typeof CHECKOUT) {
  renderedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(renderedClient);
  await act(async () =>
    root.render(
      <QueryClientProvider
        client={
          renderedClient
        }
      >
        <IntlTestProvider
          locale="en"
          messages={defaultUiMessages}
          onError={() => {}}
        >
          <TestUiHost viewerId="synthetic-user">
            <WorkspaceOnboardingWizard
              projectId={projectId}
              project={{ ...project({ onboarding: saved }), project_id: projectId }}
              onFinished={onFinished}
              checkout={checkout}
            />
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
}

const settle = () =>
  act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
const heading = () => document.querySelector("[data-testid=workspace-onboarding] h1")?.textContent;
const text = () => document.querySelector("[data-testid=workspace-onboarding]")?.textContent ?? "";
const button = (name: string) =>
  Array.from(document.body.querySelectorAll("button")).find(
    (b) => (b.getAttribute("aria-label") ?? document.getElementById(b.getAttribute("aria-labelledby") ?? "")?.textContent ?? b.textContent) === name,
  );
const click = async (name: string) => {
  const target = button(name);
  if (!target)
    throw new Error(
      `no button "${name}" in: ${Array.from(document.body.querySelectorAll("button"))
        .map((b) => b.textContent)
        .join(" | ")}`,
    );
  await act(async () => target.click());
  await settle();
};
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    // React tracks the last value it saw; the prototype setter bypasses that
    // tracker, so the input event reads as a change.
    const setter = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(input),
      "value",
    )!.set!;
    setter.call(input, value);
    input.dispatchEvent(
      new browser.Event("input", { bubbles: true }) as unknown as Event,
    );
    input.dispatchEvent(
      new browser.Event("change", { bubbles: true }) as unknown as Event,
    );
  });
}

afterEach(async () => {
  await act(async () => root.render(null));
  for (const client of clients.splice(0)) {
    await client.cancelQueries();
    client.clear();
  }
  await settle();
  connectors = [];
  extraCatalog = [];
  installedProfiles = undefined;
  detailVariants = [];
  managedInstalled = {};
  slackInstallation = null;
  teamsInstallation = null;
  window.localStorage.clear();
  canInvite = false;
  inviteLoading = false;
  invite.mockClear();
  saveProfile.mockClear();
  stamp.mockClear();
  connectApp.mockClear();
  connectMcpApp.mockClear();
  onFinished.mockClear();
  tracked.length = 0;
  openCheckout.mockClear();
  signOut.mockClear();
  checkoutOpens = [];
});
afterAll(async () => {
  await act(async () => root.unmount());
  await settle();
  await browser.happyDOM.abort();
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const progress = () =>
  document.body.querySelector("[data-testid=workspace-onboarding] nav")?.getAttribute("aria-label");
/** The first progress segment: a button only once that step is passed. */
const firstStep = () =>
  document.body.querySelector<HTMLButtonElement>("[data-testid=workspace-onboarding] nav button") ?? undefined;
const goToStep = async (position: number) => {
  const target = document.body.querySelectorAll<HTMLButtonElement>("[data-testid=workspace-onboarding] nav button")[position - 1];
  if (!target) throw new Error(`step ${position} is not a passed step`);
  await act(async () => target.click());
  await settle();
};
const goToFirstStep = async () => {
  const target = firstStep();
  if (!target) throw new Error("the first step is not a passed step");
  await act(async () => target.click());
  await settle();
};
const link = (name: string) =>
  Array.from(document.body.querySelectorAll("a")).find((a) => a.textContent === name);
const row = (name: string) =>
  Array.from(document.body.querySelectorAll("li")).find((item) => item.textContent?.includes(name));
/** The catalog read starts with the apps step; wait for its row. */
async function waitForRow(name: string) {
  for (let attempt = 0; attempt < 20 && !row(name); attempt++) await settle();
}
/** An app's tile in the pick grid. */
const tile = (name: string) => row(name)?.querySelector("button") ?? undefined;
/** Picks each app on the apps step, then moves on to the connect step. */
async function pickAndContinue(...names: string[]) {
  for (const name of names) {
    await waitForRow(name);
    await click(name);
  }
  await click(`Continue with ${names.length} ${names.length === 1 ? "app" : "apps"}`);
  expect(heading()).toBe("Connect your tools");
}

test("a new workspace starts on the profile; one pick saves it and moves on", async () => {
  await render();
  expect(heading()).toBe("What will you use Kortix for?");
  expect(button("Skip for now")).toBeDefined();
  expect(progress()).toBe("Step 1 of 3");

  await click("Engineering");

  expect(saveProfile).toHaveBeenCalledWith(PROJECT, { use_case: "engineering" });
  expect(heading()).toBe("Which tools does your team use?");
  expect(progress()).toBe("Step 2 of 3");
});

test("switching workspace resets the step", async () => {
  await render({ use_case: "engineering" });
  expect(heading()).toBe("Which tools does your team use?");

  await render({}, "synthetic-second-workspace");
  expect(heading()).toBe("What will you use Kortix for?");
  expect(progress()).toBe("Step 1 of 3");
  expect(firstStep()).toBeUndefined();
  expect(connectApp).not.toHaveBeenCalled();
});

test("a refused profile save keeps the step and shows the reason", async () => {
  saveProfile.mockImplementationOnce(async () => {
    throw new Error("You cannot change this workspace.");
  });
  await render();
  await click("Sales");

  expect(heading()).toBe("What will you use Kortix for?");
  expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(
    "Your answers were not saved. You cannot change this workspace.",
  );
});

test("a saved use case resumes on the apps; nothing connected never reads as connected", async () => {
  await render({ use_case: "founder" });
  expect(heading()).toBe("Which tools does your team use?");
  expect(text()).not.toContain("Connected");
  expect(button("Open workspace")).toBeDefined();
  expect(stamp).not.toHaveBeenCalled();
});

test("a connected app reads as connected and cannot be picked", async () => {
  connectors = [
    {
      slug: "github-a1",
      name: "GitHub",
      provider: "composio",
      status: "active",
      state: "connected",
    } as AdminConnector,
  ];
  managedInstalled = { github: ["github-a1"] };
  await render({ use_case: "founder" });
  expect(heading()).toBe("Which tools does your team use?");
  // The connect step counts while picking, so the total holds still as tiles toggle.
  expect(progress()).toBe("Step 2 of 3");
  await waitForRow("GitHub");
  // A connected app reads Connected, in words, and cannot be picked; the rest can.
  expect(tile("GitHub")?.getAttribute("aria-disabled")).toBe("true");
  expect(tile("GitHub")?.textContent).toContain("Connected");
  expect(tile("Gmail")?.getAttribute("aria-pressed")).toBe("false");
  await goToFirstStep();
  expect(heading()).toBe("What will you use Kortix for?");
});

test("Slack picked on /signup adds one chat step with the one-click install; skipping it reads as not connected", async () => {
  window.localStorage.setItem("kortix:signup-channel", "slack");
  await render({ use_case: "founder" });
  expect(progress()).toBe("Step 2 of 4");
  expect(heading()).toBe("Add Kortix to Slack");
  const install = link("Add to Slack");
  expect(install?.getAttribute("href")).toBe("https://slack.test/install");
  expect(install?.getAttribute("target")).toBe("_blank");
  expect(text()).not.toContain("Connected");
  await click("Skip for now");
  expect(heading()).toBe("Which tools does your team use?");
});

test("an installed Slack reads as connected", async () => {
  window.localStorage.setItem("kortix:signup-channel", "slack");
  slackInstallation = { team_id: "synthetic-team" };
  await render({ use_case: "founder" });
  expect(heading()).toBe("Add Kortix to Slack");
  expect(document.body.querySelector('li [role="status"]')?.textContent).toBe("Connected");
  await click("Continue");
  expect(heading()).toBe("Which tools does your team use?");
});

test("Teams picked on /signup links to the Channels page until its install is live", async () => {
  window.localStorage.setItem("kortix:signup-channel", "teams");
  teamsInstallation = { publishState: "pending" };
  await render({ use_case: "founder" });
  expect(heading()).toBe("Add Kortix to Microsoft Teams");
  expect(link("Set up Teams")?.getAttribute("href")).toBe(
    `/workspaces/${PROJECT}/settings/connectors?scope=channels`,
  );
  expect(text()).not.toContain("Connected");

  teamsInstallation = { publishState: "published" };
  await render({ use_case: "founder" });
  expect(document.body.querySelector('li [role="status"]')?.textContent).toBe("Connected");
});

test("email or solo on /signup adds no chat step", async () => {
  window.localStorage.setItem("kortix:signup-channel", "email");
  await render({ use_case: "founder" });
  expect(progress()).toBe("Step 2 of 3");
  expect(heading()).toBe("Which tools does your team use?");
});

test("finishing waits for the stamp: a refused stamp keeps the wizard open with the reason", async () => {
  stamp.mockImplementationOnce(async () => {
    throw new Error("Network error");
  });
  await render({ use_case: "founder" });
  await click("Open workspace");

  expect(stamp).toHaveBeenCalledWith(PROJECT, true);
  expect(onFinished).not.toHaveBeenCalled();
  const alerts = Array.from(document.body.querySelectorAll('[role="alert"]')).map(
    (alert) => alert.textContent,
  );
  expect(alerts).toContain("Setup could not be finished. Network error");

  await click("Open workspace");
  expect(stamp).toHaveBeenCalledTimes(2);
  expect(onFinished).toHaveBeenCalledTimes(1);
});

test("while the stamp is in flight the passed steps are disabled, so a late answer cannot pull the person off another step", async () => {
  let resolveStamp!: (value: KortixProject) => void;
  stamp.mockImplementationOnce(
    () => new Promise<KortixProject>((resolve) => (resolveStamp = resolve)),
  );
  await render({ use_case: "founder" });
  await click("Open workspace");

  expect(firstStep()?.disabled).toBe(true);
  expect(button("Open workspace")?.getAttribute("aria-busy")).toBe("true");
  expect(onFinished).not.toHaveBeenCalled();

  await act(async () =>
    resolveStamp(project({ onboarding_completed_at: "2026-11-27T00:00:00Z" })),
  );
  await settle();
  expect(onFinished).toHaveBeenCalledTimes(1);
});

test("finishing first starts the onboarding; a tab that finishes after another does not", async () => {
  await render({ use_case: "founder" });
  await click("Open workspace");
  expect(onFinished).toHaveBeenLastCalledWith(true, false);

  // Another tab or member stamped it first: the server answers the stamped
  // row with `onboarding_completed_now: false`.
  stamp.mockImplementationOnce(async () => ({
    ...project({ onboarding_completed_at: "2026-11-27T00:00:00Z" }),
    onboarding_completed_now: false,
  }));
  await render({ use_case: "founder" }, "synthetic-project-2");
  await click("Open workspace");
  expect(onFinished).toHaveBeenLastCalledWith(false, false);
  // The cached row is the stamp, without the one-request flag.
  expect(renderedClient.getQueryData(sdkReact.qk.project.summary("synthetic-project-2"))).toEqual(
    project({ onboarding_completed_at: "2026-11-27T00:00:00Z" }),
  );
});

test("a profile saved with only a team size resumes past the profile", async () => {
  await render({ company_size: "51-200" });
  expect(heading()).toBe("Which tools does your team use?");
  await goToFirstStep();
  expect(heading()).toBe("What will you use Kortix for?");
});

test("the apps step lists the catalogue to pick from; picking connects nothing", async () => {
  await render({ use_case: "engineering" });
  await waitForRow("GitHub");
  for (const name of ["GitHub", "Gmail", "Notion", "Figma"]) expect(tile(name)).toBeDefined();
  // Nothing picked: the step is the last one and opens the workspace.
  expect(button("Open workspace")).toBeDefined();
  await click("GitHub");
  expect(tile("GitHub")?.getAttribute("aria-pressed")).toBe("true");
  await click("Gmail");
  await click("Gmail");
  expect(tile("Gmail")?.getAttribute("aria-pressed")).toBe("false");
  expect(connectApp).not.toHaveBeenCalled();
  // A pick adds the connect step, so the forward action moves on.
  expect(progress()).toBe("Step 2 of 3");
  expect(button("Open workspace")).toBeUndefined();
});

test("with nothing picked, Continue passes over the connect step and the step total holds", async () => {
  canInvite = true;
  await render({ use_case: "engineering" });
  await waitForRow("GitHub");
  const onPick = progress();
  await click("Continue");
  expect(heading()).toBe("Invite your team");
  // Same total as on the pick: the passed-over step still counts.
  expect(progress()?.split(" of ")[1]).toBe(onPick?.split(" of ")[1]);
});

test("a use-case app connected here reads Connected from the detail's installed profiles", async () => {
  extraCatalog = [{
    id: "kortix:linear", slug: "linear", name: "Linear", kind: "mcp",
    mcpUrl: "https://mcp.example.test/linear", oneClick: true,
    description: null, url: null, icon: null, domain: "example.test",
    categories: [], feeds: ["kortix"], popularity: null, installed: [],
  }];
  // The detail endpoint answers the installed profiles beside the item.
  installedProfiles = ["linear-a1"];
  connectors = [{
    slug: "linear-a1", name: "Linear", provider: "mcp", status: "active", state: "connected",
    credentialMode: "shared", authorizationStrategy: "project",
    sensitive: false, actions: [], authSecret: null, secretSet: true,
  }];
  await render({ use_case: "engineering" });
  await waitForRow("Linear");
  for (let attempt = 0; attempt < 20 && tile("Linear")?.getAttribute("aria-disabled") !== "true"; attempt++) await settle();
  expect(tile("Linear")?.getAttribute("aria-disabled")).toBe("true");
});

for (const way of ["same endpoint", "other endpoint"] as const) {
  test(`a use-case tile reads Connected only from a profile of its own endpoint: ${way}`, async () => {
    extraCatalog = [{
      id: "kortix:linear", slug: "linear", name: "Linear", kind: "mcp",
      mcpUrl: "https://mcp.example.test/linear", oneClick: true,
      description: null, url: null, icon: null, domain: "example.test",
      categories: [], feeds: ["kortix"], popularity: null, installed: [],
    }];
    installedProfiles = ["linear-a1"];
    // The server lists profiles per way; the same URL may end in a slash.
    detailVariants = [
      { kind: "mcp", url: "https://mcp.example.test/linear/", installed: way === "same endpoint" ? ["linear-a1"] : [] },
      { kind: "mcp", url: "https://other.example.test/linear", installed: way === "same endpoint" ? [] : ["linear-a1"] },
    ];
    connectors = [{
      slug: "linear-a1", name: "Linear", provider: "mcp", status: "active", state: "connected",
      credentialMode: "shared", authorizationStrategy: "project",
      sensitive: false, actions: [], authSecret: null, secretSet: true,
    }];
    await render({ use_case: "engineering" });
    await waitForRow("Linear");
    for (let attempt = 0; attempt < 20; attempt++) await settle();
    expect(tile("Linear")?.getAttribute("aria-disabled") ?? null).toBe(way === "same endpoint" ? "true" : null);
  });
}

test("an app the catalogue holds twice shows once, and one pick marks it", async () => {
  extraCatalog = [{
    id: "kortix:github", slug: "github-kortix", name: "GitHub", kind: "mcp",
    mcpUrl: "https://mcp.example.test/github", oneClick: true,
    description: null, url: null, icon: null, domain: "example.test",
    categories: [], feeds: ["kortix"], popularity: null, installed: [],
  }];
  await render({ use_case: "engineering" });
  await waitForRow("Gmail");
  const tiles = () => Array.from(document.body.querySelectorAll("ul button")).filter((b) => b.textContent === "GitHub");
  expect(tiles().length).toBe(1);
  await click("GitHub");
  expect(tiles()[0]?.getAttribute("aria-pressed")).toBe("true");
  expect(button("Continue with 1 app")).toBeDefined();
});

test("the connect step lists only the picked apps and signs in only the one clicked", async () => {
  await render({ use_case: "engineering" });
  await pickAndContinue("GitHub", "Notion");
  expect(row("Gmail")).toBeUndefined();
  expect(button("Connect Notion")).toBeDefined();
  await click("Connect GitHub");
  expect(connectApp).toHaveBeenCalledTimes(1);
  expect((connectApp.mock.calls[0]?.[0] as { app: { slug: string } }).app.slug).toBe("github");
  expect(row("GitHub")?.querySelector('[role="status"]')?.textContent).toBe("Connected");
  expect(button("Open workspace")).toBeDefined();
  // Back on the pick, the picks are kept.
  await goToStep(2);
  expect(tile("Notion")?.getAttribute("aria-pressed")).toBe("true");
  // The app signed in here reads Connected, though the catalogue data is cached.
  expect(tile("GitHub")?.getAttribute("aria-disabled")).toBe("true");
});

for (const match of ["other-kind", "other-profile", "needs-auth", "connected"] as const) {
  test(`MCP setup uses its installed profile and kind: ${match}`, async () => {
    extraCatalog = [{
      id: "synthetic-mcp", slug: "github-mcp", name: "GitHub MCP", kind: "mcp",
      mcpUrl: "https://mcp.example.test/mcp", oneClick: true,
      description: null, url: null, icon: null, domain: "example.test",
      categories: [], feeds: [], popularity: null, installed: ["github-mcp-a1"],
    }];
    connectors = [{
      slug: match === "other-profile" ? "other-github" : "github-mcp-a1",
      name: "GitHub MCP", provider: match === "other-kind" ? "composio" : "mcp",
      status: match === "needs-auth" ? "needs_auth" : "active",
      state: match === "needs-auth" ? "needs_account" : "connected",
      credentialMode: "shared", authorizationStrategy: "project",
      sensitive: false, actions: [], authSecret: null, secretSet: match !== "needs-auth",
    }];
    await render({ use_case: "engineering" });
    await waitForRow("GitHub MCP");
    // Only the connected profile of this app's kind reads Connected, and it cannot be picked.
    expect(tile("GitHub MCP")?.getAttribute("aria-disabled") ?? null).toBe(match === "connected" ? "true" : null);
    if (match === "connected") return;
    await pickAndContinue("GitHub MCP");
    expect(row("GitHub MCP")?.querySelector('[role="status"]')).toBeNull();
    // Never a link out to Settings: the row signs in here.
    expect(row("GitHub MCP")?.querySelector("a")).toBeNull();
    expect(button("Connect GitHub MCP")).toBeDefined();
    expect(connectApp).not.toHaveBeenCalled();
  });
}

test("Connect on a Kortix MCP app signs in here instead of opening Settings", async () => {
  extraCatalog = [{
    id: "synthetic-atlassian", slug: "atlassian", name: "Atlassian", kind: "mcp",
    mcpUrl: "https://mcp.example.test/v1/mcp", oneClick: true,
    description: null, url: null, icon: null, domain: "example.test",
    categories: [], feeds: ["kortix"], popularity: null, installed: [],
  }];
  await render({ use_case: "engineering" });
  await pickAndContinue("Atlassian");
  await click("Connect Atlassian");
  expect(connectMcpApp).toHaveBeenCalledTimes(1);
  const input = connectMcpApp.mock.calls[0]?.[0] as { app: { name: string; url: string }; existingSlug?: string; returnUrl: string };
  expect(input.app).toEqual({ name: "Atlassian", url: "https://mcp.example.test/v1/mcp" });
  expect(input.existingSlug).toBeUndefined();
  // The provider returns the popup to the bare result frame, never a Settings page.
  expect(input.returnUrl.endsWith("/connect/done")).toBe(true);
  expect(connectApp).not.toHaveBeenCalled();
  expect(heading()).toBe("Connect your tools");
});

test("MCP setup refreshes installation identity after a new profile arrives", async () => {
  extraCatalog = [{ id: "fresh-mcp", slug: "fresh-mcp", name: "Fresh MCP", kind: "mcp", mcpUrl: "https://fresh.example.test/mcp", oneClick: true, description: null, url: null, icon: null, domain: "example.test", categories: [], feeds: [], popularity: null, installed: [] }];
  await render({ use_case: "engineering" });
  await pickAndContinue("Fresh MCP");
  expect(text()).not.toContain("Connected");
  installedProfiles = ["fresh-profile"];
  connectors = [{ slug: "fresh-profile", name: "Renamed profile", provider: "mcp", status: "active", state: "connected", credentialMode: "shared", authorizationStrategy: "project", sensitive: false, actions: [], authSecret: null, secretSet: true }];
  await act(async () => { await renderedClient.invalidateQueries(); });
  for (let attempt = 0; attempt < 20 && !document.body.querySelector('li [role="status"]'); attempt++) await settle();
  expect(heading()).toBe("Connect your tools");
  expect(document.body.querySelector('li [role="status"]')?.textContent).toBe("Connected");
});

for (const match of ["same-name-other-app", "renamed-installed", "installed-needs-auth"] as const) {
  test(`managed setup uses the server-installed profile, not the name: ${match}`, async () => {
    const installed = match !== "same-name-other-app";
    connectors = [{
      slug: installed ? "work-github" : "slack-x1",
      name: installed ? "Work code" : "GitHub",
      provider: "composio",
      status: match === "installed-needs-auth" ? "needs_auth" : "active",
      state: match === "installed-needs-auth" ? "needs_account" : "connected",
      credentialMode: "shared", authorizationStrategy: "project",
      sensitive: false, actions: [], authSecret: null, secretSet: true,
    }];
    if (installed) managedInstalled = { github: ["work-github"] };
    await render({ use_case: "engineering" });
    await waitForRow("GitHub");
    expect(tile("GitHub")?.getAttribute("aria-disabled") ?? null).toBe(match === "renamed-installed" ? "true" : null);
    if (match === "renamed-installed") return;
    await pickAndContinue("GitHub");
    await click("Connect GitHub");
    const input = connectApp.mock.calls[0]?.[0] as { connectorSlug: string; created: boolean };
    // An installed profile is reused; a same-name profile of another app is never taken over.
    expect(input.created).toBe(installed);
    if (installed) expect(input.connectorSlug).toBe("work-github");
    else expect(input.connectorSlug).not.toBe("slack-x1");
  });
}

test("a person who may invite members gets an invite step last; each email is one invite, a refused one stays typed", async () => {
  canInvite = true;
  await render({ use_case: "founder" });
  expect(progress()).toBe("Step 2 of 4");
  expect(heading()).toBe("Which tools does your team use?");
  // The apps step is no longer the last: its forward action moves on.
  expect(button("Open workspace")).toBeUndefined();
  await click("Continue");
  expect(heading()).toBe("Invite your team");

  const field = document.body.querySelector<HTMLInputElement>('input[aria-label="Teammate emails"]')!;
  await type(field, "Ada@example.test, taken@example.test");
  await click("Invite");

  expect(invite.mock.calls.map(([id, input]) => [id, input])).toEqual([
    [PROJECT, { email: "ada@example.test", role: "member" }],
    [PROJECT, { email: "taken@example.test", role: "member" }],
  ]);
  expect(row("ada@example.test")?.textContent).toContain("Invited");
  expect(row("taken@example.test")).toBeUndefined();
  expect(field.value).toBe("taken@example.test");
  expect(document.body.querySelector('[role="alert"]')?.textContent).toBe("taken@example.test: Already a member");

  await click("Open workspace");
  expect(stamp).toHaveBeenCalledWith(PROJECT, true);
});

test("an entry that is not an email sends nothing and says which", async () => {
  canInvite = true;
  await render({ use_case: "founder" });
  await click("Continue");
  const field = document.body.querySelector<HTMLInputElement>('input[aria-label="Teammate emails"]')!;
  await type(field, "ada@example.test nope");
  await click("Invite");
  expect(invite).not.toHaveBeenCalled();
  expect(document.body.querySelector('[role="alert"]')?.textContent).toBe("Not an email: nope");
});

test("solo on /signup, or no right to invite, adds no invite step", async () => {
  canInvite = true;
  window.localStorage.setItem("kortix:signup-channel", "solo");
  await render({ use_case: "founder" });
  expect(progress()).toBe("Step 2 of 3");
  await act(async () => root.render(null));
  window.localStorage.clear();
  canInvite = false;
  await render({ use_case: "founder" });
  expect(progress()).toBe("Step 2 of 3");
});

test("while the invite permission is unanswered, Apps holds Continue instead of finishing", async () => {
  inviteLoading = true;
  await render({ use_case: "founder" });
  expect(button("Open workspace")).toBeUndefined();
  expect(button("Continue")?.disabled).toBe(true);
});

test("with a checkout, the last action goes there: nothing is stamped, and invites wait in this browser", async () => {
  canInvite = true;
  await render({ use_case: "sales" }, PROJECT, CHECKOUT);
  // One question came before this screen: it counts, and nobody can go back to it.
  const bar = () => document.querySelector("[data-testid=workspace-onboarding] nav")!;
  expect(bar().getAttribute("aria-label")).toBe("Step 3 of 5");
  expect(Array.from(bar().querySelectorAll("button")).map((b) => b.getAttribute("aria-label"))).toEqual(["Step 2 of 5"]);
  await click("Continue");
  expect(heading()).toBe("Invite your team");

  const input = document.querySelector<HTMLInputElement>("[data-testid=workspace-onboarding] input")!;
  await type(input, "ada@example.test");
  await click("Invite");
  expect(invite).not.toHaveBeenCalled();
  expect(text()).toContain("Gets an email once your trial starts");

  await click("Start free trial");
  expect(openCheckout).toHaveBeenCalledTimes(1);
  expect(stamp).not.toHaveBeenCalled();
  expect(onFinished).not.toHaveBeenCalled();

  // Back from the checkout without a card: the same step, the teammate still listed.
  await act(async () => root.render(null));
  await render({ use_case: "sales" }, PROJECT, CHECKOUT);
  expect(heading()).toBe("Invite your team");
  expect(text()).toContain("ada@example.test");
  await click("Sign out");
  expect(signOut).toHaveBeenCalledTimes(1);
});

test("no checkout for this workspace after all: the setup ends as usual and the waiting invites go out", async () => {
  canInvite = true;
  checkoutOpens = [new Error("Stripe unavailable"), false];
  window.localStorage.setItem(
    `kortix:onboarding-draft:${PROJECT}`,
    JSON.stringify({ step: "invite", invites: ["ada@example.test"] }),
  );
  await render({ use_case: "sales" }, PROJECT, CHECKOUT);
  await click("Start free trial");
  expect(text()).toContain("Could not open the trial checkout. Try again.");
  expect(stamp).not.toHaveBeenCalled();

  await click("Start free trial");
  expect(stamp).toHaveBeenCalledTimes(1);
  expect(invite.mock.calls.map(([id, input]) => [id, input.email])).toEqual([[PROJECT, "ada@example.test"]]);
  expect(onFinished).toHaveBeenCalledWith(true, false);
  expect(window.localStorage.getItem(`kortix:onboarding-draft:${PROJECT}`)).toBeNull();
});

test("a use case skipped before the wizard is not asked again", async () => {
  window.localStorage.setItem(`kortix:onboarding-draft:${PROJECT}`, JSON.stringify({ step: "apps" }));
  await render({}, PROJECT, CHECKOUT);
  expect(heading()).toBe("Which tools does your team use?");
});

test("a setup that began with the question before the workspace counts it, with or without a checkout", async () => {
  const bar = { current: 2, total: 4, asked: 1, signOut: true };
  window.localStorage.setItem(`kortix:onboarding-draft:${PROJECT}`, JSON.stringify({ step: "apps", bar }));
  await render({}, PROJECT);
  expect(progress()).toBe("Step 3 of 4");
});

test("a reload comes back to the step it left; the apps picked are gone, so connecting resumes on the pick", async () => {
  await render({ use_case: "sales" });
  await act(async () => root.render(null));
  await render({ use_case: "sales" });
  expect(heading()).toBe("Which tools does your team use?");
  window.localStorage.setItem(`kortix:onboarding-draft:${PROJECT}`, JSON.stringify({ step: "connect" }));
  await act(async () => root.render(null));
  await render({ use_case: "sales" });
  expect(heading()).toBe("Which tools does your team use?");
});

// Skip setup (KRTX-5545): one quiet exit from any step that is not the last,
// through the same stamp as "Open workspace". It sends nothing itself.
const skipped = () => tracked.filter((entry) => entry.event === "onboarding_setup_skipped");

test("Skip setup on the profile stamps the workspace once and opens the first chat as skipped", async () => {
  await render();
  await click("Skip setup");

  expect(stamp).toHaveBeenCalledTimes(1);
  expect(stamp).toHaveBeenCalledWith(PROJECT, true);
  expect(saveProfile).not.toHaveBeenCalled();
  expect(onFinished).toHaveBeenCalledTimes(1);
  expect(onFinished).toHaveBeenCalledWith(true, true);
  expect(skipped().map((entry) => entry.properties)).toEqual([{ step: "profile", position: 1, total: 3 }]);
});

test("Skip setup leaves from the chat, apps and a connect step that is not the last", async () => {
  canInvite = true;
  window.localStorage.setItem("kortix:signup-channel", "slack");
  await render({ use_case: "founder" });
  expect(heading()).toBe("Add Kortix to Slack");
  await click("Skip setup");
  expect(onFinished).toHaveBeenLastCalledWith(true, true);
  expect(skipped().at(-1)?.properties).toEqual({ step: "chat", position: 2, total: 5 });
  window.localStorage.clear();

  await render({ use_case: "founder" }, "synthetic-project-apps");
  expect(heading()).toBe("Which tools does your team use?");
  await click("Skip setup");
  expect(onFinished).toHaveBeenLastCalledWith(true, true);
  expect(skipped().at(-1)?.properties).toEqual({ step: "apps", position: 2, total: 4 });

  await render({ use_case: "founder" }, "synthetic-project-connect");
  await pickAndContinue("GitHub");
  await click("Skip setup");
  expect(onFinished).toHaveBeenLastCalledWith(true, true);
  expect(skipped().at(-1)?.properties).toEqual({ step: "connect", position: 3, total: 4 });
  expect(connectApp).not.toHaveBeenCalled();
  expect(stamp).toHaveBeenCalledTimes(3);
  expect(skipped()).toHaveLength(3);
});

test("the last step offers Open workspace, not Skip setup", async () => {
  await render({ use_case: "founder" });
  expect(button("Open workspace")).toBeDefined();
  expect(button("Skip setup")).toBeUndefined();

  canInvite = true;
  await render({ use_case: "founder" }, "synthetic-project-invite");
  await click("Continue");
  expect(heading()).toBe("Invite your team");
  expect(button("Skip setup")).toBeUndefined();
});

test("a setup that ends on the trial checkout offers no Skip setup: Sign out keeps that corner", async () => {
  await render({}, PROJECT, CHECKOUT);
  expect(heading()).toBe("What will you use Kortix for?");
  expect(button("Sign out")).toBeDefined();
  expect(button("Skip setup")).toBeUndefined();
});

test("a refused Skip setup keeps the step and its picks, shows the reason, and reports no skip", async () => {
  canInvite = true;
  stamp.mockImplementationOnce(async () => {
    throw new Error("Network error");
  });
  await render({ use_case: "founder" });
  await waitForRow("GitHub");
  await click("GitHub");
  await click("Skip setup");

  expect(heading()).toBe("Which tools does your team use?");
  expect(tile("GitHub")?.getAttribute("aria-pressed")).toBe("true");
  expect(onFinished).not.toHaveBeenCalled();
  expect(skipped()).toEqual([]);
  const alerts = Array.from(document.body.querySelectorAll('[role="alert"]')).map(
    (alert) => alert.textContent,
  );
  expect(alerts).toContain("Setup could not be finished. Network error");

  await click("Skip setup");
  expect(stamp).toHaveBeenCalledTimes(2);
  expect(onFinished).toHaveBeenCalledWith(true, true);
  expect(skipped()).toHaveLength(1);
});

test("while the stamp is in flight Skip setup is disabled, so a second click sends no second stamp", async () => {
  let resolveStamp!: (value: KortixProject) => void;
  stamp.mockImplementationOnce(
    () => new Promise<KortixProject>((resolve) => (resolveStamp = resolve)),
  );
  await render();
  await click("Skip setup");
  expect(button("Skip setup")?.disabled).toBe(true);
  await act(async () => button("Skip setup")?.click());
  expect(stamp).toHaveBeenCalledTimes(1);
  expect(onFinished).not.toHaveBeenCalled();
  expect(heading()).toBe("What will you use Kortix for?");

  await act(async () =>
    resolveStamp(project({ onboarding_completed_at: "2026-11-27T00:00:00Z" })),
  );
  await settle();
  expect(onFinished).toHaveBeenCalledTimes(1);
  expect(skipped()).toHaveLength(1);
});

test("while an app's sign-in popup is open, Skip setup waits for it", async () => {
  canInvite = true;
  let finishSignIn = () => {};
  connectApp.mockImplementationOnce(() => new Promise<void>((resolve) => (finishSignIn = resolve)));
  await render({ use_case: "founder" });
  await pickAndContinue("GitHub");
  await click("Connect GitHub");

  expect(button("Skip setup")?.disabled).toBe(true);
  await act(async () => finishSignIn());
  await settle();
  expect(button("Skip setup")?.disabled).toBe(false);
  expect(stamp).not.toHaveBeenCalled();
});

test("while a profile answer saves, Skip setup waits, so the answer's reply cannot land after the stamp", async () => {
  canInvite = true;
  let releaseSave = () => {};
  saveProfile.mockImplementationOnce(async (_id, profile) => {
    await new Promise<void>((resolve) => (releaseSave = resolve));
    return project({ onboarding: profile });
  });
  await render();
  await click("Engineering");

  expect(button("Skip setup")?.disabled).toBe(true);
  await act(async () => releaseSave());
  await settle();
  expect(heading()).toBe("Which tools does your team use?");
  expect(button("Skip setup")?.disabled).toBe(false);
  expect(stamp).not.toHaveBeenCalled();
});

// The other order: Skip setup first. While its stamp is in flight every step
// holds, so nothing started then can land after the stamp or outlive the wizard.
/** Holds the next stamp until the returned function answers it. */
function holdStamp() {
  let answer!: (value: KortixProject) => void;
  stamp.mockImplementationOnce(() => new Promise<KortixProject>((resolve) => (answer = resolve)));
  return async () => {
    await act(async () => answer(project({ onboarding_completed_at: "2026-11-27T00:00:00Z" })));
    await settle();
  };
}

test("while Skip setup stamps, the profile answers wait, so no answer's reply can put the unstamped row back", async () => {
  const answerStamp = holdStamp();
  await render();
  await click("Skip setup");

  await act(async () => button("Engineering")?.click());
  await settle();
  expect(saveProfile).not.toHaveBeenCalled();
  expect(button("Engineering")?.disabled).toBe(true);
  expect(button("Skip for now")?.disabled).toBe(true);

  await answerStamp();
  expect(onFinished).toHaveBeenCalledTimes(1);
  expect(onFinished).toHaveBeenCalledWith(false, true);
  expect(renderedClient.getQueryData<KortixProject>(sdkReact.qk.project.summary(PROJECT))?.metadata).toEqual({
    onboarding_completed_at: "2026-11-27T00:00:00Z",
  });
});

test("while Skip setup stamps, Connect waits, so no sign-in popup outlives the wizard", async () => {
  canInvite = true;
  await render({ use_case: "founder" });
  await pickAndContinue("GitHub");
  const answerStamp = holdStamp();
  await click("Skip setup");

  await act(async () => button("Connect GitHub")?.click());
  await settle();
  expect(connectApp).not.toHaveBeenCalled();
  expect(button("Connect GitHub")?.disabled).toBe(true);
  expect(button("Continue")?.disabled).toBe(true);
  expect(heading()).toBe("Connect your tools");

  await answerStamp();
  expect(onFinished).toHaveBeenCalledTimes(1);
  expect(onFinished).toHaveBeenCalledWith(false, true);
  expect(connectApp).not.toHaveBeenCalled();
});

test("while Skip setup stamps, the chat and apps steps hold too", async () => {
  canInvite = true;
  window.localStorage.setItem("kortix:signup-channel", "slack");
  slackInstallation = { team_id: "synthetic-team" };
  await render({ use_case: "founder" });
  let answerStamp = holdStamp();
  await click("Skip setup");
  expect(button("Continue")?.disabled).toBe(true);
  await answerStamp();
  window.localStorage.clear();

  await render({ use_case: "founder" }, "synthetic-project-apps");
  answerStamp = holdStamp();
  await click("Skip setup");
  await act(async () => button("Continue")?.click());
  await settle();
  expect(heading()).toBe("Which tools does your team use?");
  expect(button("Continue")?.disabled).toBe(true);
  await answerStamp();
  expect(onFinished).toHaveBeenCalledTimes(2);
});
