import { expect, test, type Page, type Route } from "@playwright/test";

const INTRO = "https://cal.com/team/kortix/intro";
const EMBED = "https://app.cal.com/team/kortix/intro/embed";
const EMAIL = "booking@example.test";
const PERSONAL_EMAIL = "Booking@Gmail.com";
const COMPANY_EMAIL_ERROR =
  "Use your company email, not a personal one like Gmail.";

// Model the small part of Cal's public embed API this test uses. No synthetic
// contact information leaves the browser and no live appointment can be made.
const CAL_SCRIPT = `
  const cal = window.Cal;
  const initialized = new Set();
  const initNamespace = ([name, namespace]) => {
    if (name !== 'initNamespace' || initialized.has(namespace)) return;
    initialized.add(namespace);
    const queue = cal.ns[namespace].q;
    const events = new Map();
    const emit = (action, data) => events.get(action)?.({ detail: { data } });
    const api = (method, opts) => {
      if (method === 'on') events.set(opts.action, opts.callback);
      if (method === 'off' && events.get(opts.action) === opts.callback) events.delete(opts.action);
      if (method !== 'inline') return;
      const frame = document.createElement('iframe');
      frame.title = 'Cal.com calendar';
      frame.style.width = '100%';
      const url = new URL('https://app.cal.com/' + opts.calLink + '/embed');
      if (opts.config.email) url.searchParams.set('email', opts.config.email);
      frame.src = url.href;
      if (opts.config.iframeAttrs?.id) frame.id = opts.config.iframeAttrs.id;
      opts.elementOrSelector.append(frame);
      const receive = (event) => {
        if (event.source === frame.contentWindow) emit(event.data.action, event.data.data);
      };
      window.addEventListener('message', receive);
    };
    for (const event of queue) api(...event);
    queue.length = 0;
    queue.push = (event) => api(...event);
  };
  cal.q.forEach(initNamespace);
  cal.q.length = 0;
  cal.q.push = initNamespace;
`;

async function mockScheduler(page: Page, state: "ready" | "unavailable") {
  await page.route(/https:\/\/(?:app\.)?cal\.com\//, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/embed/embed.js") {
      return route.fulfill({
        contentType: "text/javascript",
        body: CAL_SCRIPT,
      });
    }
    if (`${url.origin}${url.pathname}` !== EMBED) return route.abort();
    if (state === "unavailable") {
      return route.fulfill({
        contentType: "text/html",
        body: `<script>parent.postMessage({ action: 'linkFailed' }, '*')</script>`,
      });
    }
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
        <h1>Kortix intro call</h1>
        <p>Test calendar (no live booking)</p>
        <button id="time">10:30 AM</button><button id="book" hidden>Confirm test booking</button>
        <script>
          parent.postMessage({ action: 'linkReady' }, '*');
          time.onclick = () => { book.hidden = false; book.focus(); };
          book.onclick = () => parent.postMessage({ action: 'bookingSuccessfulV2', data: {
            uid: 'booking-fixture', startTime: '2027-01-08T10:30:00Z', endTime: '2027-01-08T11:00:00Z'
          } }, '*');
        </script>`,
    });
  });
}

async function startFromHomepage(page: Page) {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const entry = page.locator("#hero form");
  const button = entry.getByRole("button", { name: "Book a working session" });
  await button.click();
  await expect(entry.getByText("Enter a valid email address.")).toBeVisible();
  await entry.getByLabel("Work email").fill(PERSONAL_EMAIL);
  await button.click();
  await expect(entry.getByRole("alert")).toHaveText(COMPANY_EMAIL_ERROR);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await entry.getByLabel("Work email").fill(EMAIL);
  await button.click();
  return button;
}

async function fillDetails(page: Page) {
  const dialog = page.getByRole("dialog", {
    name: "Tell us about the workflow",
  });
  await expect(dialog.getByLabel("Work email")).toHaveValue(EMAIL);
  await dialog.getByLabel("Name", { exact: true }).fill("Test Reader");
  await dialog.getByLabel("Company name").fill("Example Team");
  await dialog
    .getByLabel("What would you like an agent to do?")
    .fill("Match invoices to orders.");
  return dialog;
}

async function expectNoOverflow(
  page: Page,
  dialog: ReturnType<Page["getByRole"]>,
  width: number,
) {
  await expect
    .poll(() =>
      dialog.evaluate((el) => {
        const { left, top, width, height } = el.getBoundingClientRect();
        return {
          left: Math.round(left),
          top: Math.round(top),
          width: Math.round(width),
          fitsHeight: Math.abs(height - innerHeight) <= 1,
        };
      }),
    )
    .toEqual({ left: 0, top: 0, width, fitsHeight: true });
  expect(
    await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
}

test("a failed intake keeps the details; a successful retry opens the full-width intro calendar and confirms booking", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockScheduler(page, "ready");
  const requests: Record<string, unknown>[] = [];
  await page.route("**/api/demo-request", async (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill(
      requests.length === 1
        ? { status: 503, json: { error: "Try again" } }
        : { status: 200, json: { persisted: true } },
    );
  });
  const opener = await startFromHomepage(page);
  const intake = page.getByRole("dialog", {
    name: "Tell us about the workflow",
  });
  await expectNoOverflow(page, intake, 1440);
  await intake.getByRole("button", { name: "Save and pick a time" }).click();
  await expect(intake.getByLabel("Name", { exact: true })).toBeFocused();
  expect(requests).toHaveLength(0);
  await fillDetails(page);
  await intake.getByRole("button", { name: "Save and pick a time" }).click();
  await expect(intake.getByRole("alert")).toContainText("Please try again.");
  await expect(
    intake.getByLabel("What would you like an agent to do?"),
  ).toHaveValue("Match invoices to orders.");
  await expect(page.getByTitle("Cal.com calendar")).toHaveCount(0);
  await intake.getByRole("button", { name: "Save and pick a time" }).click();

  const calendar = page.getByRole("dialog", { name: "Pick a time" });
  await expectNoOverflow(page, calendar, 1440);
  await expect(calendar.getByRole("status")).toHaveText(
    "Details received. Pick a time for your call.",
  );
  await expect(
    calendar.getByRole("link", { name: "Open calendar in a new tab" }),
  ).toHaveAttribute("href", INTRO);
  await expect(calendar.getByTitle("Cal.com calendar")).toHaveAttribute(
    "src",
    `${EMBED}?email=${encodeURIComponent(EMAIL)}`,
  );
  await calendar.getByRole("button", { name: "Close" }).click();
  await expect(calendar).not.toBeVisible();
  await expect.soft(opener).toBeFocused({ timeout: 1_000 });
  await opener.click();
  await expect(calendar.getByRole("status")).toHaveText(
    "Details received. Pick a time for your call.",
  );
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({
    email: EMAIL,
    source: "landing-hero",
    qualified: true,
  });
  expect(requests[1]).not.toHaveProperty("company_size");

  const frame = calendar.frameLocator("iframe");
  await frame.getByRole("button", { name: "10:30 AM" }).click();
  await frame.getByRole("button", { name: "Confirm test booking" }).click();
  const confirmed = page.getByRole("dialog", { name: "Booking confirmed" });
  await expect(confirmed.getByText(`Invite sent to ${EMAIL}`)).toBeVisible();
  await confirmed.getByRole("button", { name: "Done" }).click();
  await expect(confirmed).not.toBeVisible();
});

test("closing during a stalled save cancels it; the details stay and a retry opens the calendar", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockScheduler(page, "ready");
  const requests: Route[] = [];
  await page.route("**/api/demo-request", (route) => {
    requests.push(route);
    if (requests.length > 1)
      return route.fulfill({ json: { persisted: true } });
  });
  const opener = await startFromHomepage(page);
  const intake = await fillDetails(page);
  await intake.getByRole("button", { name: "Save and pick a time" }).click();
  await expect(intake.getByRole("button", { name: "Sending…" })).toBeDisabled();
  await intake
    .locator("form")
    .evaluate((form: HTMLFormElement) => form.requestSubmit());
  expect(requests).toHaveLength(1);

  const cancelled = page.waitForEvent("requestfailed", (r) =>
    r.url().endsWith("/api/demo-request"),
  );
  await intake.getByRole("button", { name: "Close" }).click();
  await expect(intake).not.toBeVisible();
  await expect.soft(opener).toBeFocused({ timeout: 1_000 });
  await cancelled;
  // A late answer to the cancelled save must not move the flow on.
  await requests[0].fulfill({ json: { persisted: true } }).catch(() => {});

  await opener.click();
  await expect(
    intake.getByLabel("What would you like an agent to do?"),
  ).toHaveValue("Match invoices to orders.");
  await expect(intake.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Pick a time" })).toHaveCount(
    0,
  );
  await intake.getByRole("button", { name: "Save and pick a time" }).click();
  await expect(page.getByRole("dialog", { name: "Pick a time" })).toBeVisible();
  expect(requests).toHaveLength(2);
});

test("the mobile intake and unavailable scheduler fit the screen and keep a direct booking link", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await mockScheduler(page, "unavailable");
  await page.route("**/api/demo-request", (route) =>
    route.fulfill({ json: { persisted: true } }),
  );
  await startFromHomepage(page);
  const intake = await fillDetails(page);
  await expectNoOverflow(page, intake, 375);
  await intake.getByRole("button", { name: "Save and pick a time" }).click();
  const calendar = page.getByRole("dialog", { name: "Pick a time" });
  await expectNoOverflow(page, calendar, 375);
  await expect(calendar.getByRole("status")).toContainText(
    "calendar didn’t load",
  );
  await expect(
    calendar.getByRole("link", { name: "Open calendar in a new tab" }),
  ).toHaveAttribute("href", INTRO);
  await page.keyboard.press("Escape");
  await expect(calendar).not.toBeVisible();
});

test("a story booking CTA uses the same email-first intake and intro calendar", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockScheduler(page, "ready");
  let submissions = 0;
  await page.route("**/api/demo-request", (route) => {
    submissions++;
    return route.fulfill({ json: { persisted: true } });
  });
  await page.goto("/stories", { waitUntil: "domcontentloaded" });
  await page
    .getByRole("button", { name: "Book a working session" })
    .first()
    .click();
  const emailStep = page.getByRole("dialog", { name: "Start with your email" });
  await expectNoOverflow(page, emailStep, 1440);
  await emailStep.getByRole("button", { name: "Continue" }).click();
  await expect(
    emailStep.getByText("Enter a valid email address."),
  ).toBeVisible();
  await emailStep.getByLabel("Work email").fill(PERSONAL_EMAIL);
  await emailStep.getByRole("button", { name: "Continue" }).click();
  await expect(emailStep.getByText(COMPANY_EMAIL_ERROR)).toBeVisible();
  await emailStep.getByLabel("Work email").fill(EMAIL);
  await emailStep.getByRole("button", { name: "Continue" }).click();
  const intake = await fillDetails(page);
  await intake.getByLabel("Work email").fill(PERSONAL_EMAIL);
  await intake.getByRole("button", { name: "Save and pick a time" }).click();
  await expect(intake.getByText(COMPANY_EMAIL_ERROR)).toBeVisible();
  await intake.getByLabel("Work email").fill(EMAIL);
  expect(submissions).toBe(0);
  await intake.getByRole("button", { name: "Save and pick a time" }).click();
  const calendar = page.getByRole("dialog", { name: "Pick a time" });
  await expect(
    calendar.getByRole("link", { name: "Open calendar in a new tab" }),
  ).toHaveAttribute("href", INTRO);
  expect(submissions).toBe(1);
});

for (const locale of [
  {
    path: "/working-session",
    title: "Book a call with our team.",
    calendar: "Select a date and time",
    email: "Work email",
    next: "Continue",
    emailError: "Enter a valid email address.",
    companyEmailError: COMPANY_EMAIL_ERROR,
    fallback: "Open in a new tab",
    unavailable: "The calendar didn’t load.",
    agenda: "On the call",
  },
  {
    path: "/de/working-session",
    title: "Gespräch mit unserem Team buchen.",
    calendar: "Datum und Uhrzeit wählen",
    email: "Geschäftliche E-Mail",
    next: "Weiter",
    emailError: "Geben Sie eine gültige E-Mail-Adresse ein.",
    companyEmailError:
      "Verwenden Sie Ihre geschäftliche E-Mail-Adresse, keine private wie Gmail.",
    fallback: "In neuem Tab öffnen",
    unavailable: "Der Kalender konnte nicht geladen werden.",
    agenda: "Im Gespräch",
  },
]) {
  for (const width of [390, 1440]) {
    test(`${locale.path} opens the inline calendar for a company email only at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await mockScheduler(page, "ready");
      const intakeRequests: string[] = [];
      await page.route("**/api/demo-request", (route) => {
        intakeRequests.push(route.request().url());
        return route.abort();
      });
      await page.goto(locale.path, { waitUntil: "domcontentloaded" });
      await expect(
        page.getByRole("heading", { name: locale.title }),
      ).toBeVisible();
      await expect(
        page.getByRole("region", { name: locale.agenda }),
      ).toBeVisible();
      await expect(
        page.getByRole("main").getByText(/SOC 2|VPC|GitHub|Microsoft/),
      ).toHaveCount(0);
      const calendar = page.getByRole("region", { name: locale.calendar });
      const frame = calendar.locator("iframe");
      const email = calendar.getByLabel(locale.email);
      const next = calendar.getByRole("button", { name: locale.next });
      for (const [address, error] of [
        ["booking@", locale.emailError],
        [PERSONAL_EMAIL, locale.companyEmailError],
      ]) {
        await email.fill(address);
        await next.click();
        await expect(calendar.getByRole("alert")).toHaveText(error);
        await expect(email).toBeFocused();
      }
      await expect(frame).toHaveCount(0);
      await email.fill(EMAIL);
      await next.click();
      await expect(frame).toHaveAttribute(
        "src",
        `${EMBED}?email=${encodeURIComponent(EMAIL)}`,
      );
      await expect(frame).toHaveAttribute("title", locale.calendar);
      await expect(calendar.getByRole("status")).toBeEmpty();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.locator('input[type="email"]')).toHaveCount(0);
      await expect(
        calendar.getByRole("link", { name: locale.fallback }),
      ).toHaveCount(0);
      const picker = calendar.frameLocator("iframe");
      await expect(
        picker.getByRole("heading", { name: "Kortix intro call" }),
      ).toBeVisible();
      await picker.getByRole("button", { name: "10:30 AM" }).click();
      await expect(
        picker.getByRole("button", { name: "Confirm test booking" }),
      ).toBeVisible();
      expect(intakeRequests).toHaveLength(0);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      // Stop before confirmation: the fixture, not the live vendor, owns this booking.
    });
  }

  test(`inline calendar failure at ${locale.path} offers the direct team link`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockScheduler(page, "unavailable");
    await page.goto(locale.path, { waitUntil: "domcontentloaded" });
    const calendar = page.getByRole("region", { name: locale.calendar });
    await calendar.getByLabel(locale.email).fill(EMAIL);
    await calendar.getByRole("button", { name: locale.next }).click();
    await expect(calendar.getByRole("status")).toContainText(
      locale.unavailable,
    );
    const fallback = calendar.getByRole("link", { name: locale.fallback });
    await expect(fallback).toHaveAttribute("href", INTRO);
    await expect(fallback).toHaveAttribute("target", "_blank");
    await expect(page.locator('input[type="email"]')).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });
}
