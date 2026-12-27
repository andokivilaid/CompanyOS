/**
 * Environments — kortix.yaml `environments`, `default_environment` and an
 * agent's `environment`, read back through the API. Maps to spec §ENV-*.
 *
 *   ENV-1  GET /environments lists the declared environments with their
 *          network; an agent's `environment` reads back on the agent config,
 *          an undeclared one is refused; an old `sandbox.templates` file reads
 *          as environments; GET /sessions/:id/network reports the session
 *          agent's environment network.
 *
 * Enforcement itself runs on Platinum and is not part of the local profile.
 */
import { flow } from "../core/flow";
import { createDatabaseSession } from "../fixtures/database-project";
import { seedSessionTranscript } from "../fixtures/session-transcript";

const MANIFEST = [
  "default_agent: writer",
  "default_environment: research",
  "environments:",
  "  research:",
  "    name: Research",
  "    cpu: 2",
  "    network:",
  '      allow: [pypi.org, "*.githubusercontent.com"]',
  "    setup: [pip install requests]",
  "  locked:",
  "    network: { allow: [] }",
  "agents:",
  "  writer:",
  "    prompt: You write.",
  '    tools: "*"',
  "    environment: locked",
  "  reader:",
  "    prompt: You read.",
  '    tools: "*"',
  "",
].join("\n");

const OLD_SHAPE = [
  "default_agent: writer",
  "sandbox:",
  "  default: py",
  "  templates:",
  "    - slug: py",
  "      cpu: 2",
  "agents:",
  "  writer:",
  "    prompt: You write.",
  '    tools: "*"',
  "",
].join("\n");

flow(
  "ENV-1",
  {
    domain: "sandboxes",
    requires: ["database"],
    routes: [
      "GET /v1/workspaces/:projectId/files/content",
      "PUT /v1/workspaces/:projectId/files/content",
      "GET /v1/workspaces/:projectId/environments",
      "GET /v1/workspaces/:projectId/agents/:agentName/config",
      "PUT /v1/workspaces/:projectId/agents/:agentName/config",
      "GET /v1/workspaces/:projectId/sessions/:sessionId/network",
    ],
  },
  async (ctx) => {
    const project = await ctx.fixtures.project({ managedGit: true });
    const params = { projectId: project.id };
    const owner = ctx.client.as(ctx.P.OWNER);
    const write = async (content: string) => {
      const current = (await owner.get("/v1/workspaces/:projectId/files/content", { params, query: { path: "kortix.yaml" } }))
        .status(200)
        .json<{ ref: string; revision: string }>();
      (await owner.put("/v1/workspaces/:projectId/files/content", { path: "kortix.yaml", ref: current.ref, content, expected_revision: current.revision }, { params })).status(200);
    };

    await ctx.step("OWNER commits a kortix.yaml with two environments → GET /environments lists both with their network", async () => {
      await write(MANIFEST);
      const r = await owner.get("/v1/workspaces/:projectId/environments", { params });
      r.status(200)
        .body()
        .has("$.default_environment", "research")
        .has("$.environments[0].name", "research")
        .has("$.environments[0].display_name", "Research")
        .has("$.environments[0].builds_image", true)
        .has("$.environments[0].network.mode", "allow")
        .has("$.environments[0].network.allow", ["pypi.org", "*.githubusercontent.com"])
        .has("$.environments[0].setup", 1)
        .has("$.environments[1].name", "locked")
        .has("$.environments[1].builds_image", false)
        .has("$.environments[1].network.mode", "allow")
        .has("$.environments[1].network.allow", []);
    });

    await ctx.step("the agent config reads `environment: locked`; a PUT naming an undeclared environment → 400 invalid_config", async () => {
      const agentParams = { ...params, agentName: "writer" };
      const got = await owner.get("/v1/workspaces/:projectId/agents/:agentName/config", { params: agentParams });
      got.status(200).body().has("$.block.environment", "locked");
      const block = got.json<{ block: Record<string, unknown> }>().block;
      (await owner.put("/v1/workspaces/:projectId/agents/:agentName/config", { ...block, environment: "nope" }, { params: agentParams }))
        .status(400)
        .body()
        .has("$.code", "invalid_config");
    });

    await ctx.step("a session of the default agent reports its environment network: only Kortix (allow: [])", async () => {
      const sessionId = await createDatabaseSession(ctx.env, { projectId: project.id, accountId: project.accountId!, userId: ctx.P.OWNER.userId! });
      ctx.track("session", sessionId, { projectId: project.id });
      await seedSessionTranscript(ctx.env, { projectId: project.id, accountId: project.accountId!, sessionId });
      const r = await owner.get("/v1/workspaces/:projectId/sessions/:sessionId/network", { params: { ...params, sessionId } });
      r.status(200).body().has("$.environment", "locked").has("$.mode", "allow").has("$.allow", []).has("$.deny", null);
      (await ctx.client.as(ctx.P.NONMEMBER).get("/v1/workspaces/:projectId/sessions/:sessionId/network", { params: { ...params, sessionId } })).status([403, 404]);
    });

    await ctx.step("an old `sandbox.templates` file reads as environments: the template is the environment, its default the default_environment", async () => {
      await write(OLD_SHAPE);
      (await owner.get("/v1/workspaces/:projectId/environments", { params }))
        .status(200)
        .body()
        .has("$.default_environment", "py")
        .has("$.environments[0].name", "py")
        .has("$.environments[0].builds_image", true)
        .has("$.environments[0].network.mode", "open");
    });

    await ctx.step("NONMEMBER → 403/404; ANON → 401", async () => {
      (await ctx.client.as(ctx.P.NONMEMBER).get("/v1/workspaces/:projectId/environments", { params })).status([403, 404]);
      (await ctx.client.as(ctx.P.ANON).get("/v1/workspaces/:projectId/environments", { params })).status(401);
    });
  },
);
