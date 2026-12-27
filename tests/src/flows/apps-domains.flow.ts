/**
 * APP-16: custom domains of an App. A project writer connects a domain they
 * own; the answer lists the two DNS records it needs and what is missing. The
 * domain stays `pending` (nothing on the edge, nothing served, no certificate)
 * until its ownership TXT record appears. The same domain on the same App
 * answers the existing one; on another App it is a separate claim with its own
 * token, because an unproven claim holds nothing; an App holds at most 5.
 * Removing a domain deletes it. DNS is not changed by this flow, so no domain
 * leaves `pending` here: the lifecycle past it (the first proven claim wins,
 * then another App is refused 409) is apps/api/src/apps/domains.integration.test.ts.
 */
import { flow } from "../core/flow";
import { CliSandbox } from "../fixtures/cli";

flow(
  "APP-16",
  {
    domain: "apps",
    routes: [
      "POST /v1/workspaces/:projectId/apps",
      "GET /v1/workspaces/:projectId/apps/:appId",
      "DELETE /v1/workspaces/:projectId/apps/:appId",
      "GET /v1/workspaces/:workspaceId/apps/:appId/domains",
      "POST /v1/workspaces/:workspaceId/apps/:appId/domains",
      "GET /v1/workspaces/:workspaceId/apps/:appId/domains/:domainId",
      "POST /v1/workspaces/:workspaceId/apps/:appId/domains/:domainId/verify",
      "DELETE /v1/workspaces/:workspaceId/apps/:appId/domains/:domainId",
      "GET /v1/edge/tls-check",
    ],
  },
  async (ctx) => {
    const project = await ctx.fixtures.project({ managedGit: true });
    const owner = ctx.client.as(ctx.P.OWNER);
    const projectParams = { projectId: project.id };
    const slug = (name: string) => ctx.fixtures.name(name).toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40).replace(/-+$/, "");
    /** A unique domain under the reserved `.example` top-level domain: it never resolves. */
    const domain = (label: string) => `${label}.${slug("shop")}.example`;
    const appIds: string[] = [];
    const app = (index = 0) => ({ workspaceId: project.id, appId: appIds[index]! });

    await ctx.step("two Apps exist, and a new App serves on no custom domain", async () => {
      for (const name of ["domains", "domains-other"]) {
        const created = await owner.post("/v1/workspaces/:projectId/apps", { slug: slug(name), name: "ke2e domains" }, { params: projectParams });
        created.status(201).body().has("$.custom_domains", []);
        appIds.push(created.json<any>().app_id);
      }
    });

    await ctx.step("the domain list says custom domains are available, the CNAME target, the price and the limit", async () => {
      const list = await owner.get("/v1/workspaces/:workspaceId/apps/:appId/domains", { params: app() });
      list.status(200).body()
        .has("$.available", true)
        .has("$.credits_per_month", 30)
        .has("$.max_domains", 5)
        .has("$.domains", [])
        .matches("$.cname_target", /^cname\./);
    });

    let domainId = "";
    const hostname = domain("app");
    await ctx.step("adding a domain answers 201 pending, with the TXT and CNAME records it needs", async () => {
      const added = await owner.post(
        "/v1/workspaces/:workspaceId/apps/:appId/domains",
        { hostname: `https://${hostname.toUpperCase()}/` },
        { params: app() },
      );
      added.status(201).body()
        .has("$.hostname", hostname)
        .has("$.status", "pending")
        .has("$.url", `https://${hostname}`)
        .has("$.credits_per_month", 30)
        .has("$.next_charge_at", null)
        .has("$.dns_records[0].type", "TXT")
        .has("$.dns_records[0].name", `_kortix.${hostname}`)
        .matches("$.dns_records[0].value", /^kortix-verify=[0-9a-f]{32}$/)
        .has("$.dns_records[0].done", false)
        .has("$.dns_records[1].type", "CNAME")
        .has("$.dns_records[1].name", hostname)
        .has("$.dns_records[1].done", false)
        .exists("$.message");
      domainId = added.json<any>().domain_id;
    });

    await ctx.step("the same domain again answers the existing one; another App gets its own pending claim, which removing leaves the first intact", async () => {
      const again = await owner.post("/v1/workspaces/:workspaceId/apps/:appId/domains", { hostname }, { params: app() });
      again.status(200).body().has("$.domain_id", domainId);
      const first = again.json<any>().dns_records[0].value;
      // An unproven claim holds nothing: nobody can keep a domain from its owner by adding it first.
      const elsewhere = await owner.post("/v1/workspaces/:workspaceId/apps/:appId/domains", { hostname }, { params: app(1) });
      elsewhere.status(201).body().has("$.status", "pending").has("$.hostname", hostname);
      const claim = elsewhere.json<any>();
      if (claim.domain_id === domainId || claim.dns_records[0].value === first) throw new Error("the second claim reused the first claim's id or token");
      (await owner.del("/v1/workspaces/:workspaceId/apps/:appId/domains/:domainId", { params: { ...app(1), domainId: claim.domain_id } })).status(204);
      (await owner.get("/v1/workspaces/:workspaceId/apps/:appId/domains/:domainId", { params: { ...app(), domainId } })).status(200).body().has("$.status", "pending");
    });

    await ctx.step("a value that is not one public domain name is refused 400 with a reason", async () => {
      for (const bad of ["not a domain", "app.example.test:8443", "*.shop.example", "203.0.113.7", "printer.localhost"]) {
        const refused = await owner.post("/v1/workspaces/:workspaceId/apps/:appId/domains", { hostname: bad }, { params: app() });
        refused.status(400).body().has("$.code", "app_domain_invalid").exists("$.error");
      }
    });

    await ctx.step("verify checks DNS and keeps a domain without its TXT record pending, with what is missing", async () => {
      const verified = await owner.post(
        "/v1/workspaces/:workspaceId/apps/:appId/domains/:domainId/verify",
        {},
        { params: { ...app(), domainId } },
      );
      verified.status(200).body().has("$.status", "pending").exists("$.last_checked_at").matches("$.message", /_kortix\./);
    });

    await ctx.step("a pending domain gets no certificate, and the App payload lists no live custom domain", async () => {
      (await ctx.client.as(ctx.P.ANON).get("/v1/edge/tls-check", { query: { domain: hostname } })).status(403);
      (await owner.get("/v1/workspaces/:projectId/apps/:appId", { params: { projectId: project.id, appId: appIds[0]! } }))
        .status(200).body().has("$.custom_domains", []);
    });

    await ctx.step("an App holds at most 5 domains", async () => {
      for (const label of ["b", "c", "d", "e"]) {
        (await owner.post("/v1/workspaces/:workspaceId/apps/:appId/domains", { hostname: domain(label) }, { params: app() })).status(201);
      }
      const sixth = await owner.post("/v1/workspaces/:workspaceId/apps/:appId/domains", { hostname: domain("f") }, { params: app() });
      sixth.status(409).body().has("$.code", "app_domain_limit");
      (await owner.get("/v1/workspaces/:workspaceId/apps/:appId/domains", { params: app() })).status(200).body().has("$.domains.length", 5);
    });

    await ctx.step("a non-member can neither read nor add a domain", async () => {
      const outsider = ctx.client.as(ctx.P.NONMEMBER);
      (await outsider.get("/v1/workspaces/:workspaceId/apps/:appId/domains", { params: app() })).status([403, 404]);
      (await outsider.post("/v1/workspaces/:workspaceId/apps/:appId/domains", { hostname: domain("outsider") }, { params: app() })).status([403, 404]);
    });

    await ctx.step("removing a domain answers 204; it is gone, and the hostname is free for another App", async () => {
      const params = { ...app(), domainId };
      (await owner.del("/v1/workspaces/:workspaceId/apps/:appId/domains/:domainId", { params })).status(204);
      (await owner.get("/v1/workspaces/:workspaceId/apps/:appId/domains/:domainId", { params })).status(404);
      (await owner.post("/v1/workspaces/:workspaceId/apps/:appId/domains", { hostname }, { params: app(1) })).status(201);
    });

    await ctx.step("the real CLI: add prints the records, ls lists, verify keeps it pending, a second App can claim it too, remove needs --yes", async () => {
      const cli = new CliSandbox("app16");
      try {
        const pat = await ctx.fixtures.pat({ name: ctx.fixtures.name("cli-app16") });
        const login = await cli.login(pat, { noProject: true, account: project.accountId });
        if (login.exitCode !== 0) throw new Error(`kortix login: ${login.stderr}`);
        const P = ["--project", project.id];
        const cliHost = domain("cli");

        const added = await cli.run(["apps", "domains", "add", appIds[1]!, cliHost, ...P]);
        if (added.exitCode !== 0) throw new Error(`kortix apps domains add: ${added.exitCode} ${added.stderr}`);
        for (const expected of [`_kortix.${cliHost}`, "kortix-verify=", "CNAME", "30 credits per 30 days"]) {
          if (!added.stdout.includes(expected)) throw new Error(`add printed no ${expected}: ${added.stdout.slice(0, 600)}`);
        }

        const listed = await cli.run(["apps", "domains", appIds[1]!, ...P, "--json"]);
        if (listed.exitCode !== 0) throw new Error(`kortix apps domains: ${listed.exitCode} ${listed.stderr}`);
        const hostnames = (JSON.parse(listed.stdout) as { domains: Array<{ hostname: string }> }).domains.map((entry) => entry.hostname).sort();
        if (JSON.stringify(hostnames) !== JSON.stringify([hostname, cliHost].sort())) throw new Error(`ls listed ${hostnames.join(", ")}`);

        const verified = await cli.run(["apps", "domains", "verify", appIds[1]!, cliHost, ...P, "--json"]);
        if (verified.exitCode !== 0 || JSON.parse(verified.stdout).status !== "pending") {
          throw new Error(`kortix apps domains verify: ${verified.exitCode} ${verified.stderr} ${verified.stdout.slice(0, 300)}`);
        }

        // Another App's unproven claim blocks no one: this App makes its own.
        const claimed = await cli.run(["apps", "domains", "add", appIds[0]!, cliHost, ...P]);
        if (claimed.exitCode !== 0) throw new Error(`a second claim: ${claimed.exitCode} ${claimed.stderr}`);
        const dropped = await cli.run(["apps", "domains", "remove", appIds[0]!, cliHost, ...P, "--yes"]);
        if (dropped.exitCode !== 0) throw new Error(`removing the second claim: ${dropped.exitCode} ${dropped.stderr}`);

        const unconfirmed = await cli.run(["apps", "domains", "remove", appIds[1]!, cliHost, ...P]);
        if (unconfirmed.exitCode === 0 || !/--yes/.test(unconfirmed.stderr)) throw new Error(`remove without --yes: ${unconfirmed.exitCode} ${unconfirmed.stderr}`);
        const removed = await cli.run(["apps", "domains", "remove", appIds[1]!, cliHost, ...P, "--yes"]);
        if (removed.exitCode !== 0) throw new Error(`kortix apps domains remove: ${removed.exitCode} ${removed.stderr}`);
        const after = await owner.get("/v1/workspaces/:workspaceId/apps/:appId/domains", { params: app(1) });
        after.status(200);
        if (after.json<any>().domains.some((entry: { hostname: string }) => entry.hostname === cliHost)) throw new Error("the removed domain is still listed");
      } finally {
        cli.dispose();
      }
    });

    await ctx.step("cleanup: deleting the Apps", async () => {
      for (const appId of appIds) {
        (await owner.del("/v1/workspaces/:projectId/apps/:appId", { params: { projectId: project.id, appId } })).status([200, 204]);
      }
    });
  },
);
