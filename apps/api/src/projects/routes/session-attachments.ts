import { createRoute, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { MAX_SESSION_ATTACHMENT_BYTES } from "@kortix/shared";
import { auth, errors, json } from "../../openapi";
import { PROJECT_ACTIONS } from "../../iam";
import { projectsApp } from "../lib/app";
import {
  assertProjectCapability,
  loadProjectForUser,
  loadVisibleSession,
  sessionIsTombstoned,
} from "../lib/access";
import { callerKortixSessionId } from "../../middleware/caller-session";
import { sessionAttachmentStore } from "../lib/session-attachments";
import { openSessionAttachmentMedia, sessionAttachmentMediaResponse } from "../lib/session-attachment-media";
import { isUuid } from '../../shared/validate';
import { assertUploadType, UPLOAD_SNIFF_BYTES } from '../../shared/upload-type-policy';

const path = "/{workspaceId}/sessions/{sessionId}/attachments";
const params = z.object({
  workspaceId: z.string().uuid(),
  sessionId: z.string().uuid(),
});
const attachmentSchema = z.object({
  attachment_id: z.string(),
  filename: z.string(),
  mime: z.string(),
  size: z.number(),
  url: z.string(),
});

export function registerSessionAttachmentsRoutes(): void {
  projectsApp.use(
    "/:workspaceId/sessions/:sessionId/attachments",
    bodyLimit({
      maxSize: MAX_SESSION_ATTACHMENT_BYTES + 64 * 1024,
      onError: (c) =>
        c.json({ error: "Attachments must be 50 MiB or smaller." }, 413),
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: "post",
      path,
      operationId: 'sessions.attachments.create',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_START,
      'x-kortix-exposure': 'agent',
      tags: ["sessions"],
      summary: "Save a private session attachment before sandbox startup",
      ...auth,
      request: {
        params,
        body: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: z.object({
                attachment_id: z.string().uuid(),
                file: z.any().openapi({ type: "string", format: "binary" }),
              }),
            },
          },
        },
      },
      responses: {
        201: json(attachmentSchema, "Saved attachment"),
        ...errors(400, 403, 404, 409, 413, 415, 503),
      },
    }),
    async (c) => {
      const { workspaceId: projectId, sessionId } = c.req.valid("param");
      const loaded = await loadProjectForUser(c, projectId, "session");
      if (!loaded) return c.json({ error: "Not found" }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_SESSION_START,
      );
      const visible = await loadVisibleSession(
        loaded,
        sessionId,
        callerKortixSessionId(c),
        callerKortixSessionId(c),
      );
      if (!visible || sessionIsTombstoned(visible.row))
        return c.json({ error: "Not found" }, 404);
      const body = await c.req.formData();
      const file = body.get("file");
      const attachmentId = body.get("attachment_id");
      if (
        !(file instanceof File) ||
        typeof attachmentId !== "string" ||
        !isUuid(attachmentId)
      ) {
        return c.json(
          { error: "A file and attachment_id UUID are required" },
          400,
        );
      }
      if (file.size > MAX_SESSION_ATTACHMENT_BYTES)
        return c.json({ error: "Attachments must be 50 MiB or smaller." }, 413);
      const filename = file.name.trim() || "File";
      if (filename.length > 1024) {
        return c.json({ error: "Invalid attachment filename or MIME type" }, 400);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      // The shared upload type policy: 415 for a program, a type off the
      // allowlist, or bytes that contradict the name. The stored type is the
      // one the policy accepted, never the client's Content-Type.
      const { mime } = assertUploadType({
        surface: 'session_attachment',
        filename,
        mime: file.type,
        head: bytes.subarray(0, UPLOAD_SNIFF_BYTES),
      });
      const scope = { projectId, sessionId, attachmentId };
      try {
        const saved = await sessionAttachmentStore().put({
          ...scope,
          filename,
          mime,
          bytes,
        });
        const current = await loadVisibleSession(
          loaded,
          sessionId,
          callerKortixSessionId(c),
          callerKortixSessionId(c),
        );
        if (!current || sessionIsTombstoned(current.row)) {
          await sessionAttachmentStore().remove(scope);
          return c.json({ error: "Session was deleted during upload" }, 404);
        }
        return c.json(saved, 201);
      } catch (error) {
        if (error instanceof Error && error.message.includes("different file"))
          return c.json({ error: error.message }, 409);
        console.error("[session-attachments] upload failed", {
          sessionId,
          attachmentId,
          error,
        });
        return c.json({ error: "Could not save attachment. Please retry." }, 503);
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: "get",
      path: `${path}/{attachmentId}`,
      operationId: 'sessions.attachments.get',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_READ,
      'x-kortix-exposure': 'agent',
      tags: ["sessions"],
      summary: "Read private attachment bytes without starting the sandbox",
      ...auth,
      request: {
        params: params.extend({ attachmentId: z.string().uuid() }),
        query: z.object({ media: z.string().optional().openapi({ description: "1 streams audio/video bytes and enables HTTP Range" }) }),
      },
      responses: {
        200: {
          description: "Attachment bytes",
          content: {
            "application/octet-stream": {
              schema: z.string().openapi({ format: "binary" }),
            },
          },
        },
        206: { description: "Partial audio or video bytes" },
        416: { description: "Requested byte range is not satisfiable" },
        ...errors(400, 403, 404, 415, 503),
      },
    }),
    async (c) => {
      const { workspaceId: projectId, sessionId, attachmentId } = c.req.valid("param");
      const loaded = await loadProjectForUser(c, projectId, "read");
      if (!loaded) return c.json({ error: "Not found" }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_SESSION_READ,
      );
      // A message's attachment is chat: account session oversight reads it.
      const visible = await loadVisibleSession(
        loaded,
        sessionId,
        callerKortixSessionId(c),
        callerKortixSessionId(c),
        { oversight: true },
      );
      if (!visible || sessionIsTombstoned(visible.row))
        return c.json({ error: "Not found" }, 404);
      try {
        const scope = { projectId, sessionId, attachmentId };
        if (c.req.valid("query").media === "1") {
          const range = c.req.header("range");
          const upstream = await openSessionAttachmentMedia(scope, range, c.req.raw.signal);
          if (!upstream) return c.json({ error: "Attachment not found" }, 404);
          return sessionAttachmentMediaResponse(upstream, Boolean(range));
        }
        const blob = await sessionAttachmentStore().read(scope);
        if (!blob) return c.json({ error: "Attachment not found" }, 404);
        return c.body(await blob.arrayBuffer(), 200, {
          "Content-Type": blob.type || "application/octet-stream",
          "Content-Disposition": "attachment",
          "Content-Length": String(blob.size),
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        });
      } catch (error) {
        console.error("[session-attachments] read failed", {
          sessionId,
          attachmentId,
          error,
        });
        return c.json({ error: "Could not load attachment. Please retry." }, 503);
      }
    },
  );
}
