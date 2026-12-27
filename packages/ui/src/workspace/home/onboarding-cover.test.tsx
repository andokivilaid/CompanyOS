import { afterAll, afterEach, expect, test } from "bun:test";
import { qk } from "@kortix/sdk/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { act } from "react";


/**
 * The setup screen held while a workspace still in its setup opens: no shell
 * and no empty home show between the create and the wizard, and it never stands
 * in front of a workspace whose setup is over.
 */

const browser = new Window({ url: "https://kortix.test/" });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser,
  document: browser.document,
  navigator: browser.navigator,
  Node: browser.Node,
  Element: browser.Element,
  HTMLElement: browser.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}
const { createRoot } = await import("react-dom/client");
const { TestUiHost } = await import("../../test-utils/ui-host");
const { IntlTestProvider } = await import("../../test-utils/intl");
const { OnboardingCover } = await import("./onboarding-cover");
const { forgetDraftStep, holdInvites, readHeldInvites, readDraftStep, rememberDraftStep } = await import("./onboarding-draft");

const PROJECT = "synthetic-workspace";
const host = document.createElement("div");
document.body.append(host);
let root = createRoot(host);
let client = new QueryClient();

async function open(metadata?: Record<string, unknown>) {
  client = new QueryClient();
  if (metadata) client.setQueryData(qk.project.summary(PROJECT), { project_id: PROJECT, metadata });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <IntlTestProvider>
          <TestUiHost>
            <OnboardingCover projectId={PROJECT} />
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
}
const cover = () => document.querySelector("[data-testid=workspace-onboarding-cover]");

afterEach(async () => {
  await act(async () => root.unmount());
  root = createRoot(host);
  window.localStorage.clear();
});
afterAll(async () => {
  await browser.happyDOM.abort();
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test("a setup underway is covered before anything has loaded, on its own step", async () => {
  rememberDraftStep(PROJECT, "apps", { current: 2, total: 5, asked: 1, signOut: true });
  await open();
  expect(cover()?.querySelector("nav")?.getAttribute("aria-label")).toBe("Step 3 of 5");
  expect(cover()?.querySelector("h1")?.textContent).toBe("Which tools does your team use?");
  expect(cover()?.textContent).toContain("Sign out");
  // A picture: nothing in it takes a click or focus.
  expect(cover()?.hasAttribute("inert")).toBe(true);

  // The workspace has loaded and is still in its setup: the wizard opens on top of it.
  await open({});
  expect(cover()).not.toBeNull();
});

test("no setup underway in this browser: nothing is covered", async () => {
  await open();
  expect(cover()).toBeNull();
  // Teammates held for the trial are no setup on screen.
  holdInvites(PROJECT, ["ada@example.test"]);
  await open();
  expect(cover()).toBeNull();
});

test("a setup that ended elsewhere takes the cover down for good, and keeps the invites for their own send", async () => {
  rememberDraftStep(PROJECT, "invite", { current: 4, total: 5, asked: 1, signOut: true });
  holdInvites(PROJECT, ["ada@example.test"]);
  await open({ onboarding_completed_at: "2026-12-14T00:00:00Z" });
  expect(cover()).toBeNull();
  expect(readDraftStep(PROJECT)).toBeUndefined();
  expect(readHeldInvites(PROJECT)).toEqual(["ada@example.test"]);
});

test("the wizard ends the setup: the cover goes at once, before the workspace's own row says so", async () => {
  rememberDraftStep(PROJECT, "invite", { current: 4, total: 5, asked: 1, signOut: false });
  await open({});
  expect(cover()).not.toBeNull();
  await act(async () => forgetDraftStep(PROJECT));
  expect(cover()).toBeNull();
});
