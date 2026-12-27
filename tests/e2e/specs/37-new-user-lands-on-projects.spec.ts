import { expect, test } from "@playwright/test";

import { queryDatabaseRows, runDatabaseSql } from "../helpers/database";
import { apiJson } from "../helpers/http";
import {
  createAuthUser,
  deleteAuthUser,
  installBrowserSessionDirect,
  signIn,
} from "../helpers/session-auth";

const apiBase = process.env.E2E_API_URL || "http://localhost:8008/v1";
const supabaseUrl = process.env.E2E_SUPABASE_URL || "http://localhost:13740";
const databaseUrl =
  process.env.KE2E_DATABASE_URL || process.env.E2E_DATABASE_URL;
const password = "E2eNewUserLanding123!";
const authOptions = { supabaseUrl, password };

test.describe("37 — A new user lands on create-or-join", () => {
  // Regression: KRTX-638 put a "Name your account" form in front of the
  // selector and then forwarded every new user to `/new?account=<id>`, the
  // create form. A member who joins to work in a team's project was forced to
  // create one. The landing page is the selector: open a project, join an
  // invite, or choose to create a project. Onboarding belongs to a project.
  // Workspaces (2026-11-05): sign-up creates no account, so a new user has 0
  // workspaces and the selector is "Create a workspace" with the invite hint.
  test("lands on /workspaces with create-or-join, no account, no redirect to /workspaces/new", async ({
    page,
  }) => {
    test.skip(!databaseUrl, "KE2E_DATABASE_URL is required");
    test.setTimeout(180_000);

    const email = `e2e-new-user-landing-${Date.now().toString(36)}@example.test`;
    const user = await createAuthUser(email, authOptions);

    try {
      const session = await signIn(email, authOptions);
      // Advanced is optional, and starts collapsed, only where the instance has
      // managed Git. Without it (the default local stack) the Git account
      // choice inside is required, so Advanced stays open.
      const { configured: managedGit } = await apiJson<{ configured: boolean }>(
        apiBase,
        session.access_token,
        "GET",
        "/workspaces/git/backend",
      );
      const form = page.getByTestId("workspace-create-form");
      const advanced = page.getByTestId("new-workspace-advanced");
      const euBoundary = page.getByTestId("create-eu-data-boundary");
      const eu = euBoundary.getByRole("checkbox");
      await installBrowserSessionDirect(page, session, "/workspaces/start", authOptions);

      await test.step("The landing door opens the selector on /workspaces", async () => {
        await expect(page).toHaveURL(/\/workspaces(\?|$)/, { timeout: 60_000 });
        await expect(
          page.getByRole("heading", { name: "Create a workspace" }),
        ).toBeVisible({ timeout: 60_000 });
        // The create form `/workspaces/new` renders is on the page (KRTX-5440):
        // a suggested name, one submit button, and Advanced.
        await expect(form).toBeVisible();
        await expect(page.getByLabel("Workspace name")).not.toHaveValue("");
        await expect(form.locator('button[type="submit"]')).toHaveCount(1);
        await expect(advanced).toHaveAttribute("aria-expanded", managedGit ? "false" : "true");
        await expect(euBoundary).toHaveCount(managedGit ? 0 : 1);
        await expect(page.getByText(`ask an admin to invite ${email}`)).toBeVisible();
        await expect(page.getByLabel("Account name")).toHaveCount(0);
        const members = await queryDatabaseRows<{ n: string }>(
          "select count(*)::text as n from kortix.account_members where user_id = $1::uuid",
          [user.id],
        );
        expect(members[0]?.n).toBe("0");
      });

      await test.step("The selector stays: nothing forwards the user to /workspaces/new", async () => {
        await page.waitForTimeout(3_000);
        await expect(page).toHaveURL(/\/workspaces(\?|$)/);
      });

      if (managedGit) {
        await test.step("Managed Git: Advanced opens in place and closes again, keeping the EU choice", async () => {
          await advanced.focus();
          await page.keyboard.press("Enter");
          await expect(advanced).toHaveAttribute("aria-expanded", "true");
          await eu.check();
          await advanced.focus();
          await page.keyboard.press("Enter");
          await expect(euBoundary).toHaveCount(0);
          await advanced.click();
          await expect(eu).toBeChecked();
          await expect(page).toHaveURL(/\/workspaces(\?|$)/);
        });
      } else {
        await test.step("No managed Git: Advanced stays open on the Git account choice, keeping the EU choice", async () => {
          await expect(form.getByText("Git account", { exact: true })).toBeVisible();
          await eu.check();
          await advanced.focus();
          await page.keyboard.press("Enter");
          await expect(advanced).toHaveAttribute("aria-expanded", "true");
          await expect(eu).toBeChecked();
          await expect(page).toHaveURL(/\/workspaces(\?|$)/);
        });
      }
    } finally {
      const rows = await queryDatabaseRows<{ account_id: string }>(
        "select distinct account_id::text from kortix.account_members where user_id = $1::uuid",
        [user.id],
      ).catch(() => []);
      for (const row of rows) {
        await runDatabaseSql("delete from kortix.accounts where account_id = $1::uuid", [
          row.account_id,
        ]).catch(() => {});
      }
      await deleteAuthUser(user.id, authOptions);
    }
  });
});
