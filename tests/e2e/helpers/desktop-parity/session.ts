import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { runDatabaseSql } from "../database";
import { installBrowserSessionDirect } from "../session-auth";
import { expectSettingsLayout } from "../settings-layout";
import { dismissOnboarding, selectAccountForUi } from "../ui";
import {
  api,
  authOptions,
  pinMacPlatform,
  provisionDesktopScene,
  resize,
  desktopDatabaseUrl,
  chooseAppearanceTheme,
  expectSeparateRows,
  test,
  settingsBackRow,
  settingsNavigation,
  WORKSPACE_SWITCHER,
} from "./fixture";
import { defineFrameParity } from "./frame";
import { defineQueueParity } from "./queue";
import { defineShellParity } from "./shell";
import { defineSessionChildrenParity } from './session-children.spec';

/**
 * The 27 desktop parity journeys for one runtime: `web` (a browser user agent)
 * or `desktop` (the KortixDesktop user agent, or the real Electron shell with
 * E2E_DESKTOP_NATIVE=1). Two spec files call this, one per runtime, so the
 * browser shard planner places the halves on two lanes: as one file the
 * journeys took 655 s on one lane (browser-1, run 38777589705).
 */
export function defineDesktopParity(runtime: "web" | "desktop"): void {
  const desktop = runtime === "desktop";
  test.describe(`27 — desktop parity (${runtime})`, () => {
    test.use({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36" +
        (desktop ? " KortixDesktop/0.1.0" : ""),
    });
    defineSessionParity(desktop);
    defineSessionChildrenParity();
    defineQueueParity();
    defineShellParity();
    defineFrameParity(desktop);
  });
}

function defineSessionParity(desktop: boolean): void {
    test("settings and account exits use the correct host alignment", async ({
      page,
      baseURL,
      desktopApp,
    }) => {
      test.setTimeout(120_000);
      await resize(page, desktopApp, 1100, 700);
      const databaseUrl = desktopDatabaseUrl();
      // The macOS row rule keys on `data-desktop-platform`, which the app reads
      // from `navigator.platform`, not from the user agent. Pin it, or a Linux
      // CI runner renders the Linux desktop layout and the row stays left.
      await pinMacPlatform(page);
      const { session, accounts, project, dispose } = await provisionDesktopScene({
        databaseUrl,
        emailPrefix: "e2e-desktop-exit",
        name: "Desktop exit alignment",
      });
      try {
        await installBrowserSessionDirect(
          page,
          session,
          `${baseURL}/workspaces/${project.id}`,
          authOptions,
        );
        await selectAccountForUi(page, accounts[0].account_id);
        await dismissOnboarding(page);
        // Mod+, is bound only after auth hydrates (until then the shell renders
        // an empty div). A keystroke sent before that has no listener. The local
        // stack hydrates before `dismissOnboarding` returns; a deployed origin
        // does not, so this step failed 4 of 4 attempts on staging. Wait for the
        // shell's own sidebar, then press until the effect has bound: the page
        // must still come from Mod+,.
        await expect(page.getByRole("button", { name: WORKSPACE_SWITCHER })).toBeVisible({ timeout: 60_000 });
        const settingsUrl = new RegExp(`/workspaces/${project.id}/settings/account$`);
        await expect(async () => {
          await page.keyboard.press("Meta+,");
          await expect(page).toHaveURL(settingsUrl, { timeout: 5_000 });
        }).toPass({ timeout: 60_000 });
        // One settings page, not a dialog over the workspace.
        await expect(page.getByRole("dialog")).toHaveCount(0);
        const settingsBack = settingsBackRow(page);
        await expect(settingsBack).toBeVisible({ timeout: 30_000 });
        const titlebarRow = page.locator(".kx-project-sidebar-titlebar");
        await expect(titlebarRow).toBeVisible();
        const rowBox = (await titlebarRow.boundingBox())!;
        const backBox = (await settingsBack.boundingBox())!;
        expect(backBox.x - rowBox.x, "Back starts at the sidebar's left edge").toBeLessThan(24);
        if (desktop) {
          // The window's toolbar holds the band's right end; Back starts under it.
          const toggleBox = (await titlebarRow.getByRole("button", { name: "Collapse sidebar", exact: true }).boundingBox())!;
          const forwardBox = (await titlebarRow.getByRole("button", { name: "Forward", exact: true }).boundingBox())!;
          expect(toggleBox.x, "the toolbar clears the native window controls").toBeGreaterThanOrEqual(62);
          expect(
            rowBox.x + rowBox.width - (forwardBox.x + forwardBox.width),
            "the toolbar ends at the sidebar's right edge",
          ).toBeLessThan(24);
          expect(backBox.y, "Back clears the native window controls").toBeGreaterThanOrEqual(40);
        } else {
          expect(backBox.y + backBox.height, "Back shares the sidebar's title row").toBeLessThanOrEqual(
            rowBox.y + rowBox.height + 1,
          );
        }
        await settingsBack.click();
        await expect(page).toHaveURL(new RegExp(`/workspaces/${project.id}$`), { timeout: 30_000 });

        await page.goto(
          `${baseURL}/workspaces/${project.id}?accountId=${accounts[0].account_id}`,
        );
        // Workspaces: the account hub is no longer a modal. An old
        // `?accountId=` link opens the workspace's settings page in the shell.
        await expect(page).toHaveURL(new RegExp(`/workspaces/${project.id}/settings`), {
          timeout: 30_000,
        });
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(page.getByText("General", { exact: true }).first()).toBeVisible();
      } finally {
        await dispose();
      }
    });

    // The shipped shell (KortixDesktop/0.1.0) opens /projects/start at launch
    // and /projects/<id> for a workspace, never /workspaces. On prod every one
    // of those answered 404 for a signed-in user (2026-11-10, v0.15.3): the
    // middleware rewrote /projects/… onto /en/projects/…, which no page serves.
    test("a signed-in shell opens its legacy /projects paths in place", async ({
      page,
      baseURL,
    }) => {
      test.skip(!desktop, "only the desktop shell keeps the /projects paths");
      test.setTimeout(120_000);
      const databaseUrl = desktopDatabaseUrl();
      const { session, project, dispose } = await provisionDesktopScene({
        databaseUrl,
        emailPrefix: "e2e-desktop-legacy",
        name: "Desktop legacy paths",
      });
      try {
        const opened = await installBrowserSessionDirect(
          page,
          session,
          `${baseURL}/projects/${project.id}`,
          authOptions,
        );
        // Served in place (no redirect the shell would open in a browser),
        // then DesktopLegacyPathSync shows the canonical /workspaces URL.
        expect(opened?.status()).toBe(200);
        expect(opened?.request().redirectedFrom()).toBeNull();
        await expect(page).toHaveURL(new RegExp(`/workspaces/${project.id}`), {
          timeout: 30_000,
        });
        await expect(page.getByText("404 Page not found")).toHaveCount(0);

        const start = await page.goto(`${baseURL}/projects/start`);
        expect(start?.status()).toBe(200);
        await expect(page.getByText("404 Page not found")).toHaveCount(0);
      } finally {
        await dispose();
      }
    });

    test("Workspace settings keeps one collapsible sidebar and a centered column", async ({
      page,
      baseURL,
      desktopApp,
    }) => {
      test.setTimeout(240_000);
      await resize(page, desktopApp, 1440, 900);
      await pinMacPlatform(page);
      const { session, accounts, project, dispose } = await provisionDesktopScene({
        databaseUrl: desktopDatabaseUrl(),
        emailPrefix: "e2e-desktop-settings",
        name: "Desktop settings layout",
      });
      try {
        const general = `${baseURL}/workspaces/${project.id}/settings/general`;
        await installBrowserSessionDirect(page, session, general, authOptions);
        await selectAccountForUi(page, accounts[0].account_id);
        await page.goto(general);
        await dismissOnboarding(page);
        await expect(page.locator("main h1")).toBeVisible({ timeout: 60_000 });
        const opener = page.getByRole("button", { name: "Open sidebar", exact: true });
        const collapse = page.getByRole("button", { name: "Collapse sidebar", exact: true });
        if (await opener.isVisible()) await opener.click();
        await expect(collapse).toBeVisible();
        // Off the sidebar's edge, so a collapsed sidebar does not peek open.
        await page.mouse.move(1000, 600);
        await expectSettingsLayout(page, 1, "sidebar open");

        await collapse.click();
        await page.mouse.move(1000, 600);
        // Collapsed, the page draws no second settings sidebar, and one
        // opener brings the app sidebar back: on the desktop shell it is the
        // title-bar control, clear of the traffic lights.
        await expectSettingsLayout(page, 0, "sidebar collapsed");
        await expect(opener).toHaveCount(1);
        if (desktop) {
          const box = await opener.boundingBox();
          expect(box?.x ?? -1, "the opener clears the native window controls").toBeGreaterThanOrEqual(62);
          expect(box?.y ?? Infinity, "the opener shares the traffic-light row").toBeLessThan(40);
        }
        await page.screenshot({ path: test.info().outputPath("settings-collapsed.png"), scale: "css" });
        await opener.click();
        await page.mouse.move(1000, 600);
        await expectSettingsLayout(page, 1, "sidebar reopened");

        if (desktopApp) {
          // Browser zoom keeps one sidebar and the centered column.
          const window = await desktopApp.browserWindow(page);
          const zoom = await window.evaluate((window) => window.webContents.getZoomFactor());
          await window.evaluate((window) => window.webContents.setZoomFactor(1.25));
          await expectSettingsLayout(page, 1, "zoomed in");
          await window.evaluate((window, factor) => window.webContents.setZoomFactor(factor), zoom);
        }

        // The minimum window: the sidebar is a sheet, the page shows its
        // strip of sections, and the column still centers.
        await resize(page, desktopApp, 720, 480);
        await expectSettingsLayout(page, 1, "minimum window");
        await page.screenshot({ path: test.info().outputPath("settings-minimum-window.png"), scale: "css" });
      } finally {
        await dispose();
      }
    });

    test("the default sidebar opens Review in one click, with what waits on you", async ({
      page,
      baseURL,
      desktopApp,
    }) => {
      // Change requests were one tap away in the mobile drawer and had no
      // sidebar row on web and desktop with `chat` off (2026-11).
      test.setTimeout(180_000);
      await resize(page, desktopApp, 1440, 900);
      const databaseUrl = desktopDatabaseUrl();
      await pinMacPlatform(page);
      const { session, user, accounts, project, dispose } = await provisionDesktopScene({
        databaseUrl,
        emailPrefix: "e2e-desktop-review",
        name: "Desktop review row",
      });
      const crId = randomUUID();
      try {
        await runDatabaseSql(
          `INSERT INTO kortix.change_requests
             (cr_id, account_id, project_id, number, title, base_ref, head_ref, created_by)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'Desktop parity change', 'main', 'e2e-desktop-review', $4::uuid)`,
          [crId, accounts[0].account_id, project.id, user.id],
          databaseUrl,
        );
        await installBrowserSessionDirect(page, session, `${baseURL}/workspaces/${project.id}`, authOptions);
        await selectAccountForUi(page, accounts[0].account_id);
        await page.goto(`${baseURL}/workspaces/${project.id}`);
        await dismissOnboarding(page);
        const review = page.getByRole("link", { name: /^Review/ });
        await expect(review).toHaveCount(1, { timeout: 60_000 });
        await expect(review).toHaveText(/^Review\s*1$/, { timeout: 60_000 });
        await review.click();
        await expect(page).toHaveURL(new RegExp(`/workspaces/${project.id}/review`));
        await expect(review).toHaveAttribute("data-active", "true");
        await expect(page.getByRole("heading", { level: 1, name: "Desktop parity change", exact: true })).toBeVisible({ timeout: 60_000 });
      } finally {
        await runDatabaseSql("DELETE FROM kortix.change_requests WHERE cr_id = $1::uuid", [crId], databaseUrl).catch(() => {});
        await dispose();
      }
    });

    test("sidebar, settings, agents and connectors remain aligned and clickable", async ({
      page,
      baseURL,
      desktopApp,
    }) => {
      // 3.9-5.1 min on the 4 vCPU CI runners (runs 38913477440, 38919869428):
      // every route it visits compiles cold. 300 s timed out 1 of 4 attempts.
      test.setTimeout(480_000);
      await resize(page, desktopApp, 1440, 900);
      const databaseUrl = desktopDatabaseUrl();
      await pinMacPlatform(page);
      const { session, accounts, project, dispose } = await provisionDesktopScene({
        databaseUrl,
        emailPrefix: "e2e-desktop",
        name: "Desktop parity",
      });
      const accountId = accounts[0].account_id;
      let pooledResource: { accountId: string; secretId: string } | undefined;
      try {
        await installBrowserSessionDirect(
          page,
          session,
          `${baseURL}/workspaces/${project.id}`,
          authOptions,
        );
        await selectAccountForUi(page, accountId);
        await page.goto(`${baseURL}/workspaces/${project.id}`);
        await dismissOnboarding(page);
        if (desktop)
          await expect(page.locator("html")).toHaveAttribute(
            "data-desktop-platform",
            "macos",
          );
        else
          await expect(page.locator("html")).not.toHaveAttribute(
            "data-desktop",
            "true",
          );

        const switcher = page.getByRole("button", { name: WORKSPACE_SWITCHER });
        await expect(switcher).toBeVisible();
        // The project shell owns the band's corner: on the desktop shell the
        // sidebar toggle, Back and Forward share the traffic-light row, and
        // no second window Back floats over the page. The web draws none.
        const windowBack = page.getByRole("button", { name: "Back", exact: true });
        await expect(windowBack).toHaveCount(desktop ? 1 : 0);
        const box = (await switcher.boundingBox())!;
        expect(box.x, "workspace selector is on screen").toBeGreaterThanOrEqual(0);
        if (desktop) {
          for (const name of ["Collapse sidebar", "Back", "Forward"]) {
            const control = page.getByRole("button", { name, exact: true });
            await expect(control).toHaveCount(1);
            const controlBox = (await control.boundingBox())!;
            expect(controlBox.x, `${name} clears the native window controls`).toBeGreaterThanOrEqual(62);
            expect(controlBox.y + controlBox.height, `${name} shares the traffic-light row`).toBeLessThanOrEqual(40);
          }
          // The workspace selector sits in the sidebar footer, clear of the
          // window's controls and of its bottom edge.
          expect(box.y, "workspace selector clears the title-bar row").toBeGreaterThan(40);
          expect(box.y + box.height, "workspace selector is not clipped").toBeLessThanOrEqual(
            await page.evaluate(() => window.innerHeight),
          );
        }
        // The promo card (its dots carry the slide titles) shows on phones
        // only, so no page in a desktop-size window draws it.
        await expect(
          page.getByRole("button", { name: "Get the desktop app", exact: true }),
        ).toHaveCount(0);
        await switcher.click();
        await page.getByRole("menuitem", { name: /^Preferences/ }).click();
        await expect(page).toHaveURL(/\/settings\/account$/);
        await expect(page.getByRole("dialog")).toHaveCount(0);
        const settingsNav = settingsNavigation(page);
        const settingsBack = settingsBackRow(page);
        await expect(settingsBack).toBeVisible();
        if (desktop) {
          const backBox = (await settingsBack.boundingBox())!;
          expect(backBox.y, "Back clears the traffic-light row").toBeGreaterThanOrEqual(40);
        }
        await expectSeparateRows(settingsNav.getByRole("link"));
        for (const [name, section] of [
          ["Notifications", "notifications"],
          ["Connect", "connect"],
          ["API keys", "keys"],
          ["Account", "account"],
          ["Appearance", "appearance"],
        ] as const) {
          const row = settingsNav.getByRole("link", { name, exact: true });
          await row.click();
          await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
          await expect(row).toHaveAttribute("aria-current", "page");
          await expect(page.locator("main h1")).toHaveText(name, { timeout: 60_000 });
        }
        for (const theme of ["Light", "Dark", "System"] as const) {
          await chooseAppearanceTheme(page, theme);
          const expectedTheme =
            theme === "System"
              ? (await page.evaluate(
                  () => matchMedia("(prefers-color-scheme: dark)").matches,
                ))
                ? "dark"
                : "light"
              : theme.toLowerCase();
          await expect(page.locator("html")).toHaveClass(
            new RegExp(expectedTheme),
          );
          if (desktopApp) {
            await expect
              .poll(() =>
                desktopApp.evaluate(
                  ({ nativeTheme }) => nativeTheme.themeSource,
                ),
              )
              .toBe(theme.toLowerCase());
          }
          await expectSeparateRows(settingsNav.getByRole("link"));
          // Cold dev routes can load the mono font after the dialog appears.
          // Finish font loading within the journey deadline before capture.
          await page.evaluate(async () => {
            await document.fonts.ready;
          });
          await page.screenshot({
            path: test.info().outputPath(`settings-${theme.toLowerCase()}.png`),
            scale: "css",
          });
        }
        await settingsBack.click();
        await expect(page).toHaveURL(new RegExp(`/workspaces/${project.id}$`));
        // The gear, last in the sidebar footer, opens the one settings page.
        await page
          .locator('[data-sidebar="footer"]')
          .getByRole("link", { name: "Settings", exact: true })
          .click();
        await expect(page).toHaveURL(/\/settings\/general/);
        await settingsNav.getByRole("link", { name: "Agents", exact: true }).click();
        await expect(page).toHaveURL(/\/settings\/agents$/);
        // By href, not by name: the agent the project's manifest declares.
        await page
          .locator('a[href$="/settings/agents/worker"], a[href$="/settings/agents/kortix"]')
          .first()
          .click();
        await expect(page).toHaveURL(/\/settings\/agents\/(?:worker|kortix)/);
        // The agent page's left rail: General, Access and Runtime rows.
        // By test id: the Triggers row's name carries its count.
        for (const key of ["basics", "skills", "connectors", "model", "triggers", "overview"]) {
          const tab = page.getByTestId(`agent-rail-${key}`);
          await tab.click();
          await expect(tab).toHaveAttribute("aria-current", "page");
          await expect(page.locator("main main")).toBeVisible();
          await expect(page.locator("main main")).toContainText(/\S/);
        }
        await page.screenshot({
          path: test.info().outputPath("agent-sections.png"),
          scale: "css",
        });
        // The settings nav's row, not the agent page's "Connectors" row of
        // the same name, which does not change the route.
        const connectors = settingsNav.getByRole("link", {
          name: "Connectors",
          exact: true,
        });
        const isConnectorList = (response: import("@playwright/test").Response) =>
          new URL(response.url()).pathname ===
            `/v1/connectors/workspaces/${project!.id}/connectors` &&
          response.request().method() === "GET";
        // The page just mounted fetches its connectors too. Let that request
        // finish before the reload: one that starts in the few ms between
        // `reloadStartedAt` and the reload's own document passes the start-time
        // filter below, and the reload then discards its body (gate 37548429782:
        // "Response body is not available for a response that was navigated away").
        const mountedFetch = page
          .waitForResponse(isConnectorList, { timeout: 10_000 })
          .catch(() => undefined);
        await connectors.click();
        await expect(page).toHaveURL(/\/settings\/connectors/);
        await mountedFetch;
        // A fresh document must also load real data, independent of the agent
        // editor's cached connector query. Do not accept a Next.js page GET.
        // Only a request the RELOADED document started counts: the page just
        // mounted may still be revalidating its cached connectors (and the
        // Customize prefetch warms that entry), and that response arrives after
        // the reload with its body already discarded.
        // Read the body in a route handler: a response object loses its body
        // when the document navigates, and a start-time filter still lets one
        // through (gates 37548429782 and 37953042131).
        const listPath = `/v1/connectors/workspaces/${project!.id}/connectors`;
        const reloadedLists: Array<{ status: number; body: unknown }> = [];
        let reloaded = false;
        const captureList = async (route: import("@playwright/test").Route) => {
          if (route.request().method() !== "GET" || new URL(route.request().url()).pathname !== listPath) {
            return route.fallback();
          }
          const fetched = await route.fetch();
          const body = await fetched.json().catch(() => undefined);
          if (reloaded) reloadedLists.push({ status: fetched.status(), body });
          await route.fulfill({ response: fetched, json: body }).catch(() => {});
        };
        await page.route(`**${listPath}*`, captureList);
        reloaded = true;
        await page.reload();
        await expect.poll(() => reloadedLists.length, { timeout: 30_000 }).toBeGreaterThan(0);
        await page.unroute(`**${listPath}*`, captureList);
        expect(reloadedLists[0].status).toBe(200);
        expect(reloadedLists[0].body).toMatchObject({
          connectors: expect.any(Array),
        });
        await expect(
          page.getByRole("tab", { name: "Connectors", exact: true }),
        ).toBeVisible();
        await page.getByRole("tab", { name: "Connectors", exact: true }).click();
        await expect(
          page.getByRole("tab", { name: "Connectors", exact: true }),
        ).toHaveAttribute("aria-selected", "true");
        await page.screenshot({
          path: test.info().outputPath("desktop-connectors.png"),
          scale: "css",
        });
        if (desktopApp) {
          await page
            .getByRole("button", { name: "Collapse sidebar", exact: true })
            .click();
          const edgePeek = page.locator('[data-slot="sidebar-edge-peek"]');
          await expect(edgePeek).toBeVisible();
          await edgePeek.hover();
          await expect(switcher).toBeVisible();
          const peekingSidebar = page.locator(
            '[data-slot="sidebar"][data-peek]',
          );
          const peekHeader = peekingSidebar.locator(
            '[data-slot="sidebar-header"]',
          );
          await expect(peekHeader).toBeVisible();
          const peekPadding = await peekHeader.evaluate((header) => {
            const style = getComputedStyle(header);
            return {
              top: Number.parseFloat(style.paddingTop),
              left: Number.parseFloat(style.paddingLeft),
            };
          });
          expect(peekPadding.top).toBeCloseTo(peekPadding.left, 2);
          await expect(
            page.getByRole("button", { name: "Pin sidebar", exact: true }),
          ).toHaveCount(1);
          await page.mouse.move(1300, 850);
        }
        await resize(page, desktopApp, 720, 480);
        // The sidebar is hidden at this width on both shells, so the toggle
        // reads "Open sidebar" (#9566: the mobile Sheet's own state names it,
        // not the desktop dock cookie).
        const opener = page.getByRole("button", {
          name: "Open sidebar",
          exact: true,
        });
        await expect(opener).toBeVisible();
        await opener.click();
        await expect(switcher).toBeVisible();
        await page.screenshot({
          path: test.info().outputPath("desktop-narrow-sidebar.png"),
          scale: "css",
        });
        await page.keyboard.press("Escape");
        await expect(switcher).toBeHidden();
        // Below the sidebar's breakpoint the page shows its strip of sections.
        const settingsTab = settingsNav.getByRole("tab", {
          name: "General",
          exact: true,
        });
        await settingsTab.click();
        await expect(page).toHaveURL(/\/settings\/general/);
        await expect(settingsTab).toHaveAttribute("aria-selected", "true");
        await expect(settingsTab).toBeInViewport();
        await page.screenshot({
          path: test.info().outputPath("desktop-narrow-settings.png"),
          scale: "css",
        });
        await resize(page, desktopApp, 1440, 900);
        if (desktopApp) {
          const window = await desktopApp.browserWindow(page);
          const originalZoom = await window.evaluate((window) =>
            window.webContents.getZoomFactor(),
          );
          await page.keyboard.press("Meta+=");
          await expect
            .poll(() =>
              window.evaluate((window) => window.webContents.getZoomFactor()),
            )
            .toBeGreaterThan(originalZoom);
          await page.keyboard.press("Meta+-");
          await page.keyboard.press("Meta+0");
          await expect
            .poll(() =>
              window.evaluate((window) => window.webContents.getZoomFactor()),
            )
            .toBe(originalZoom);
          const clickNativeMenu = (id: string) =>
            desktopApp.evaluate(({ Menu, BrowserWindow }, itemId) => {
              const item = Menu.getApplicationMenu()?.getMenuItemById(itemId);
              item?.click(
                undefined,
                BrowserWindow.getAllWindows()[0],
                undefined,
              );
            }, id);
          await clickNativeMenu("kx-view-zoom-in");
          await expect
            .poll(() =>
              window.evaluate((window) => window.webContents.getZoomFactor()),
            )
            .toBeGreaterThan(originalZoom);
          await clickNativeMenu("kx-view-actual-size");
          await expect
            .poll(() =>
              window.evaluate((window) => window.webContents.getZoomFactor()),
            )
            .toBe(originalZoom);

          await window.evaluate(async (window) => {
            if (window.isFullScreen()) return;
            await new Promise<void>((resolve) => {
              window.once("enter-full-screen", resolve);
              window.setFullScreen(true);
            });
          });
          await expect(page.locator("html")).toHaveAttribute(
            "data-desktop-fullscreen",
            "true",
          );
          await expect
            .poll(() =>
              page
                .locator("html")
                .evaluate((html) =>
                  getComputedStyle(html)
                    .getPropertyValue("--kx-titlebar-inset")
                    .trim(),
                ),
            )
            .toBe("0px");
          await page.reload();
          await expect(page.locator("html")).toHaveAttribute(
            "data-desktop-fullscreen",
            "true",
          );
          await window.evaluate(async (window) => {
            if (!window.isFullScreen()) return;
            await new Promise<void>((resolve) => {
              window.once("leave-full-screen", resolve);
              window.setFullScreen(false);
            });
          });
          await expect(page.locator("html")).not.toHaveAttribute(
            "data-desktop-fullscreen",
          );

          const windowsBeforePopup = desktopApp.windows().length;
          await page.evaluate(() => {
            window.open("", "connector-auth", "width=520,height=720");
          });
          await expect
            .poll(() => desktopApp.windows().length)
            .toBe(windowsBeforePopup + 1);
          const popup = desktopApp
            .windows()
            .find((candidate) => candidate !== page);
          expect(popup?.url()).toBe("about:blank");
          await popup?.close();

          const menuState = (id: string) =>
            desktopApp.evaluate(({ Menu }, itemId) => {
              const item = Menu.getApplicationMenu()?.getMenuItemById(itemId);
              return item
                ? { enabled: item.enabled, accelerator: item.accelerator }
                : null;
            }, id);
          await expect
            .poll(() => menuState("kx-file-new-session"))
            .toMatchObject({
              enabled: true,
              accelerator: "CommandOrControl+N",
            });
          await expect
            .poll(() => menuState("kx-file-close-tab"))
            .toMatchObject({
              enabled: true,
              accelerator: "CommandOrControl+W",
            });
          // KRTX-48: a production build (the shipped channel) shows one
          // "Change Kortix Instance…" entry and hides the developer presets.
          const frontendMenu = await desktopApp.evaluate(({ Menu }) => {
            const menu = Menu.getApplicationMenu();
            return {
              changeLabel:
                menu?.getMenuItemById("kx-change-instance")?.label ?? null,
              hasDevPresets: Boolean(menu?.getMenuItemById("kx-frontend-url")),
            };
          });
          expect(frontendMenu).toEqual({
            changeLabel: "Change Kortix Instance…",
            hasDevPresets: false,
          });
          // Settings reopens on the section opened last: Language, on Appearance.
          await page.goto(`${baseURL}/workspaces/${project.id}`);
          await expect(page.getByRole("textbox", { name: "Message input" })).toBeVisible({ timeout: 60_000 });
          await clickNativeMenu("kx-app-settings");
          await expect(page).toHaveURL(/\/settings\/(account|appearance)(?:#.*)?$/);
          await expect(page.getByRole("dialog")).toHaveCount(0);
          await page
            .getByRole("button", { name: "Open sidebar", exact: true })
            .click();
          await expect(switcher).toBeInViewport();
          await switcher.click();
          await expect(
            page.getByRole("menuitem", { name: /^Preferences/ }),
          ).toBeVisible();
          await page.keyboard.press("Escape");
          // Full document navigation also stays in the explicitly configured
          // frontend. SPA routing alone does not exercise Electron's gate.
          await page.evaluate(
            (url) => window.location.assign(url),
            `${baseURL}/workspaces/${project.id}/settings/connectors`,
          );
          await expect(page).toHaveURL(/\/settings\/connectors/);
          await expect(
            page.getByRole("tab", { name: "Connectors", exact: true }),
          ).toBeVisible();
          const denied = await desktopApp.evaluate(
            async ({ BrowserWindow }, options) => {
              const other = new BrowserWindow({
                show: false,
                webPreferences: {
                  contextIsolation: true,
                  preload: options.preload,
                },
              });
              try {
                await other.webContents.loadURL(options.url);
                return await other.webContents.executeJavaScript(
                  "window.__TAURI__.core.invoke('get_frontend_url').then(() => 'allowed', error => error.message)",
                );
              } finally {
                other.destroy();
              }
            },
            {
              url: `${baseURL}/favicon.png`,
              preload: fileURLToPath(
                new URL(
                  "../../../../apps/desktop-electron/src/preload.js",
                  import.meta.url,
                ),
              ),
            },
          );
          expect(denied).toContain("Unauthorized IPC sender");

          await resize(page, desktopApp, 720, 480);
          await page.goto(`${baseURL}/workspaces/${project.id}/settings/git`);
          const changeRepository = page.getByRole('button', { name: 'Connect', exact: true });
          await expect(changeRepository).toBeVisible();
          await changeRepository.click();
          const repositoryDialog = page.getByRole('dialog', { name: 'Change repository' });
          await expect(repositoryDialog.getByRole('textbox', { name: 'New GitHub repository URL' })).toBeVisible();
          const confirmRepository = repositoryDialog.getByRole('button', { name: 'Change repository', exact: true });
          await expect(confirmRepository).toBeVisible();
          await expect.poll(() => confirmRepository.evaluate((button) => {
            const bounds = button.getBoundingClientRect();
            return bounds.bottom <= window.innerHeight;
          })).toBe(true);
          const cancelRepository = repositoryDialog.getByRole('button', { name: 'Cancel' });
          await expect.poll(() => cancelRepository.evaluate((button) => {
            const bounds = button.getBoundingClientRect();
            const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
            return hit === button || button.contains(hit);
          })).toBe(true);
          await page.screenshot({ path: test.info().outputPath('desktop-repository-change.png'), scale: 'css' });
          await cancelRepository.click();
          await expect(repositoryDialog).toBeHidden();
        }
        const key = await api<{ secret_id: string }>(
          session.access_token, 'POST', `/accounts/${accountId}/secret-resources`, {
            label: 'Desktop pooled key', provider_id: 'anthropic', name: 'ANTHROPIC_API_KEY',
            value: 'fake-desktop-key', consumer: 'llm_gateway', strategy: 'broker',
          }, 201,
        );
        pooledResource = { accountId, secretId: key.secret_id };
        await resize(page, desktopApp, 720, 480);
        await page.goto(`${baseURL}/workspaces/${project.id}/settings/models`);
        // Since #9801 a provider's keys open in its sheet; below 48rem it covers the list.
        await page.locator('[data-provider-row="anthropic"]').click();
        const providerKeys = page.getByRole('region', { name: 'Anthropic API keys' });
        await expect(providerKeys.getByText('Desktop pooled key')).toBeVisible();
        const welcome = page.getByRole('complementary', { name: 'Welcome from Marko' });
        if (await welcome.isVisible().catch(() => false)) {
          await welcome.getByRole('button', { name: 'Dismiss' }).click();
        }
        await providerKeys.getByRole('button', { name: 'Actions for Desktop pooled key' }).click();
        // Below 768px a menu is a bottom drawer of rows (#14211); its last row is not clipped.
        const keyActions = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Delete key', exact: true }) }).last();
        await expect(keyActions.getByRole('button', { name: 'Manage access', exact: true })).toBeVisible();
        const lastAction = keyActions.getByRole('button', { name: 'Delete key', exact: true });
        await expect
          .poll(() => lastAction.evaluate((row) => row.getBoundingClientRect().bottom <= window.innerHeight))
          .toBe(true);
        await page.keyboard.press('Escape');
        await expect(lastAction).toBeHidden();
        await page.goto(`${baseURL}/workspaces/${project.id}`);
        await page.getByRole('button', { name: 'What this chat can reach' }).click();
        await page.getByRole('button', { name: /Provider keys/ }).click();
        await expect(page.getByRole('checkbox', { name: 'Desktop pooled key' })).toBeVisible();
      } finally {
        if (pooledResource) {
          await api(session.access_token, 'DELETE', `/accounts/${pooledResource.accountId}/secret-resources/${pooledResource.secretId}`).catch(() => {});
        }
        await dispose();
      }
    });
}
