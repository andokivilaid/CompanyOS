// `kortix sessions resize`: the argv → `POST …/sessions/:id/resize` mapping,
// the one-line answer, and the refusals, against a fake API.
import { cliCommand } from './support/cli-command.ts';
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PROJECT_ID = "00000000-0000-4000-a000-000000000111";
const ACCOUNT_ID = "00000000-0000-4000-a000-000000000222";
const SESSION_ID = "11111111-1111-4111-8111-111111111111";

let root = "";
let server: ReturnType<typeof Bun.serve> | null = null;
let posts: Array<{ path: string; body: unknown }> = [];
let answer: () => Response = () =>
  Response.json({ size: { cpu: 8, memoryGb: 16, diskGb: 40 }, restarting: true }, { status: 202 });

const session = {
  session_id: SESSION_ID,
  account_id: ACCOUNT_ID,
  project_id: PROJECT_ID,
  branch_name: "b",
  base_ref: "main",
  sandbox_provider: "platinum",
  sandbox_id: SESSION_ID,
  status: "running",
  metadata: {},
  created_at: "2026-12-10T00:00:00.000Z",
  updated_at: "2026-12-10T00:00:00.000Z",
};

async function runCli(args: string[], extraEnv: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    KORTIX_CONFIG_FILE: join(root, "config.json"),
    KORTIX_NO_UPDATE_CHECK: "1",
    KORTIX_DISABLE_SANDBOX_ENV_FILE: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
  for (const key of ["KORTIX_API_URL", "KORTIX_TOKEN", "KORTIX_PROJECT_ID", "KORTIX_SESSION_ID", "BASH_ENV"]) delete env[key];
  Object.assign(env, extraEnv);
  const p = Bun.spawn({ cmd: [...cliCommand, ...args], cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code, stdout, stderr };
}

beforeEach(() => {
  posts = [];
  answer = () => Response.json({ size: { cpu: 8, memoryGb: 16, diskGb: 40 }, restarting: true }, { status: 202 });
  root = mkdtempSync(join(tmpdir(), "kortix-sessions-resize-cli-"));
  mkdirSync(join(root, ".kortix"), { recursive: true });
  writeFileSync(
    join(root, ".kortix", "link.json"),
    JSON.stringify({ project_id: PROJECT_ID, account_id: ACCOUNT_ID, host: "test", host_url: "http://127.0.0.1", linked_at: "2026-12-10T00:00:00.000Z" }),
  );
  server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname.endsWith("/resize")) {
        posts.push({ path: url.pathname, body: await request.json() });
        return answer();
      }
      if (url.pathname === `/v1/workspaces/${PROJECT_ID}/sessions/${SESSION_ID}`) return Response.json(session);
      if (url.pathname === `/v1/workspaces/${PROJECT_ID}/sessions`) return Response.json([session]);
      return Response.json({ error: "nf" }, { status: 404 });
    },
  });
  writeFileSync(
    join(root, "config.json"),
    JSON.stringify({
      active: "test",
      hosts: { test: { url: `http://127.0.0.1:${server.port}`, token: "t", user_id: "user-1", user_email: "u@example.test", account_id: ACCOUNT_ID, logged_in_at: "2026-12-10T00:00:00.000Z" } },
    }),
  );
});

afterEach(() => {
  server?.stop(true);
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("kortix sessions resize", () => {
  test("maps --cpu, --memory and --disk to the resize body and prints one line", async () => {
    const r = await runCli(["sessions", "resize", SESSION_ID, "--cpu", "8", "--memory", "16", "--disk", "40"]);
    expect(r.code).toBe(0);
    expect(posts).toEqual([{ path: `/v1/workspaces/${PROJECT_ID}/sessions/${SESSION_ID}/resize`, body: { cpu: 8, memory: 16, disk: 40 } }]);
    expect(r.stdout.trim()).toBe("Restarting the computer of session 11111111 at 8 vCPU / 16 GB / 40 GB disk. /workspace is kept.");
  });

  test("inside a session box the id defaults to KORTIX_SESSION_ID, and only the given flags go", async () => {
    const r = await runCli(["sessions", "resize", "--memory", "16", "--json"], { KORTIX_SESSION_ID: SESSION_ID });
    expect(r.code).toBe(0);
    expect(posts).toEqual([{ path: `/v1/workspaces/${PROJECT_ID}/sessions/${SESSION_ID}/resize`, body: { memory: 16 } }]);
    expect(JSON.parse(r.stdout)).toEqual({ size: { cpu: 8, memoryGb: 16, diskGb: 40 }, restarting: true });
  });

  test("this session's own computer reads as this session's", async () => {
    const r = await runCli(["sessions", "resize", "--memory", "16"], { KORTIX_SESSION_ID: SESSION_ID });
    expect(r.stdout.trim()).toBe("Restarting this session's computer at 8 vCPU / 16 GB / 40 GB disk. /workspace is kept.");
  });

  test("a saved size (200) exits 0 and says nothing restarted", async () => {
    answer = () => Response.json({ size: { cpu: 2, memoryGb: 8, diskGb: 20 }, restarted: false });
    const r = await runCli(["sessions", "resize", SESSION_ID, "--memory", "8"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("Session 11111111 is set to 2 vCPU / 8 GB / 20 GB disk. Nothing restarted.");
  });

  test("outside a box and with no id: exit 2, no request", async () => {
    const r = await runCli(["sessions", "resize", "--memory", "16"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Name the session: kortix sessions resize <session-id>");
    expect(posts).toEqual([]);
  });

  test("no size flag, or a value that is not a whole number of at least 1: exit 2, no request", async () => {
    for (const args of [[SESSION_ID], [SESSION_ID, "--memory", "1.5"], [SESSION_ID, "--cpu", "0"], [SESSION_ID, "--disk", "big"]]) {
      const r = await runCli(["sessions", "resize", ...args]);
      expect(r.code).toBe(2);
    }
    expect(posts).toEqual([]);
  });

  test("a refusal exits non-zero with the server's message", async () => {
    answer = () =>
      Response.json(
        { error: "An agent can resize its computer up to 8 vCPU / 16 GB / 100 GB disk. A person can make it bigger, up to 16 vCPU / 32 GB / 100 GB disk.", code: "session_size_over_cap" },
        { status: 403 },
      );
    const r = await runCli(["sessions", "resize", SESSION_ID, "--memory", "24"]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("A person can make it bigger");
  });
});
