import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { qk } from "@kortix/sdk/react";
import { IntlTestProvider } from "../test-utils/intl";
import { SessionIdsProvider } from "../providers/session-ids";
import { MarkdownLink, UnifiedMarkdown } from "./unified-markdown";
import { isSessionLink, parseSessionLink } from "./session-link";

const pid = "aaaaaaaa-0000-4000-8000-000000000002";
const sid = "00000000-0000-4000-8000-000000000003";
const path = `/workspaces/${pid}/sessions/${sid}`;
const row = {
  session_id: sid,
  project_id: pid,
  name: "Launch plan",
  custom_name: null,
  status: "running",
  work_state: "completed",
  metadata: {},
  created_at: "2026-11-14T00:00:00Z",
  updated_at: "2026-11-14T00:00:00Z",
};

function clientWith({ flag = true, session }: { flag?: boolean; session?: object } = {}) {
  const client = new QueryClient();
  client.setQueryData(qk.project.summary(pid), { project_id: pid, experimental: { kortix_v2_ux: flag } });
  if (session) client.setQueryData(qk.project.session(pid, sid), session);
  return client;
}

function render(node: React.ReactNode, client?: QueryClient) {
  const tree = (
    <IntlTestProvider locale="en" onError={() => {}}>
      <SessionIdsProvider projectId={pid}>{node}</SessionIdsProvider>
    </IntlTestProvider>
  );
  return renderToStaticMarkup(client ? <QueryClientProvider client={client}>{tree}</QueryClientProvider> : tree);
}

const text = (html: string) => html.replace(/<[^>]+>/g, "");

test("parse accepts session pages on Kortix and refuses every other link", () => {
  expect(parseSessionLink(path)).toEqual({ projectId: pid, sessionId: sid });
  for (const href of [
    `/projects/${pid}/sessions/${sid}`,
    `/de${path}`,
    `${path}/`,
    `${path}?view=files#end`,
    `https://kortix.com${path}`,
    `https://dev.kortix.com${path}`,
    `/workspaces/${pid.toUpperCase()}/sessions/${sid}`,
  ]) {
    expect(parseSessionLink(href)).toEqual({ projectId: pid, sessionId: sid });
  }
  for (const href of [
    `https://example.com${path}`,
    `https://kortix.com.evil.test${path}`,
    `https://kortix.com@evil.test${path}`,
    `http://dev.kortix.com${path}`,
    `//evil.test${path}`,
    path.slice(1),
    `/xx${path}`,
    `${path}/files`,
    `/workspaces/${pid}/sessions/launch-plan`,
    `/workspaces/${pid}/artifacts/${sid}`,
    `javascript:${path}`,
  ]) {
    expect(isSessionLink(href)).toBe(false);
  }
});

test("a bare URL takes the session's title, and the URL stays the destination", () => {
  const client = clientWith({ session: row });
  const html = render(<MarkdownLink href={path}>{path}</MarkdownLink>, client);
  expect(text(html)).toBe("Launch plan");
  expect(html).toContain(`href="${path}"`);
  expect(html).toContain('data-slot="hover-card-trigger"');
  expect(html).toContain('text-ring');
  expect(html).not.toContain("decoration-dotted");
  expect(html).toContain("<svg");
  client.clear();
});

test("the glyph says when the session works or waits for a person", () => {
  const glyph = (session: object) => {
    const client = clientWith({ session: { ...row, ...session } });
    const html = render(<MarkdownLink href={path}>{path}</MarkdownLink>, client);
    client.clear();
    return /<path d="[^"]+"/.exec(html)?.[0];
  };
  const working = glyph({ work_state: "running" });
  const done = glyph({ work_state: "completed" });
  expect(done).toBeTruthy();
  expect(working).not.toBe(done);
  expect(glyph({ work_state: "completed", attention: "question" })).toBe(working);
  expect(glyph({ work_state: "failed" })).toBe(done);
});

test("a pull request is drawn as a request, and with the flag off as its host's link", () => {
  const pull = "https://github.com/acme/site/pull/12";
  const on = clientWith();
  const html = render(<MarkdownLink href={pull}>{pull}</MarkdownLink>, on);
  expect(text(html)).toBe("GitHub: PR #12");
  expect(html).toContain("text-foreground");
  const off = clientWith({ flag: false });
  expect(render(<MarkdownLink href={pull}>{pull}</MarkdownLink>, off)).toBe(render(<MarkdownLink href={pull}>{pull}</MarkdownLink>));
  on.clear();
  off.clear();
});

test("the author's label stays", () => {
  const client = clientWith({ session: row });
  const html = render(<MarkdownLink href={path}>the launch session</MarkdownLink>, client);
  expect(text(html)).toBe("the launch session");
  expect(html).toContain('data-slot="hover-card-trigger"');
  client.clear();
});

test("a session the reader may not open is a plain link with the author's label", async () => {
  const client = clientWith();
  await client.prefetchQuery({
    queryKey: qk.project.session(pid, sid),
    queryFn: () => Promise.reject(new Error("Forbidden")),
    retry: false,
  });
  const html = render(<MarkdownLink href={path}>the launch session</MarkdownLink>, client);
  expect(html).toBe(render(<MarkdownLink href={path}>the launch session</MarkdownLink>));
  expect(text(html)).toBe("the launch session");
  expect(html).not.toContain("hover-card-trigger");
  client.clear();
});

test("while the session loads, the glyph slot is kept and the label shows", () => {
  const client = clientWith();
  const html = render(<MarkdownLink href={path}>{path}</MarkdownLink>, client);
  expect(text(html)).toBe(path);
  expect(html).toContain("size-[1.1em]");
  expect(html).not.toContain("decoration-dotted");
  expect(html).not.toContain("hover-card-trigger");
  client.clear();
});

test("with the flag off the link is today's plain link", () => {
  const client = clientWith({ flag: false, session: row });
  const html = render(<MarkdownLink href={path}>{path}</MarkdownLink>, client);
  expect(html).toBe(render(<MarkdownLink href={path}>{path}</MarkdownLink>));
  expect(html).not.toContain("Launch plan");
  client.clear();
});

test("a full stop sits right after the link, and document markdown keeps the URL", () => {
  const client = clientWith({ session: row });
  const reply = render(<UnifiedMarkdown trust="agent" content={`Done: [the session](${path}).`} />, client);
  expect(reply).toContain("</a>.</div>");
  expect(reply).not.toContain("decoration-dotted");
  const doc = render(<UnifiedMarkdown trust="agent" variant="document" content={`https://kortix.com${path}`} />, client);
  expect(doc).not.toContain("Launch plan");
  expect(doc).not.toContain("hover-card-trigger");
  client.clear();
});
