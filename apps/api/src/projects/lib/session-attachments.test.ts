import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fakeFolderS3 } from "../../__tests__/helpers/fake-folder-s3";
import { config } from "../../config";
import { __resetStorageStoresForTests, bucketStorage } from "../../object-store/bucket-storage";
import { createSessionAttachmentStore } from "./session-attachments";
const scope = {
  projectId: "11111111-1111-4111-8111-111111111111",
  sessionId: "22222222-2222-4222-8222-222222222222",
  attachmentId: "33333333-3333-4333-8333-333333333333",
};
const objects = new Map<string, Blob>();
// No getBucket/createBucket/updateBucket: a migration owns the bucket, and a call to one fails the test.
const storage = {
  from: (bucket: string) => {
    expect(bucket).toBe("session-attachments");
    return {
      upload: async (
        key: string,
        bytes: Uint8Array,
        options: { upsert: boolean; contentType: string },
      ) => {
        expect(options.upsert).toBe(false);
        if (objects.has(key))
          return { error: { statusCode: "409", message: "already exists" } };
        objects.set(
          key,
          new Blob([Uint8Array.from(bytes)], { type: options.contentType }),
        );
        return { error: null };
      },
      download: async (key: string) => ({
        data: objects.get(key) ?? null,
        error: objects.has(key)
          ? null
          : { statusCode: "404", message: "not found" },
      }),
      list: async (prefix: string) => ({
        data: [...objects.keys()]
          .filter((k) => k.startsWith(prefix + "/"))
          .map((k) => ({ name: k.slice(prefix.length + 1) })),
        error: null,
      }),
      remove: async (keys: string[]) => {
        keys.forEach((key) => objects.delete(key));
        return { error: null };
      },
    };
  },
};
beforeEach(() => objects.clear());
const input = () => ({
  ...scope,
  filename: "notes.txt",
  mime: "text/plain",
  bytes: new TextEncoder().encode("saved before wake"),
});

test("private bytes survive without a sandbox and repeat uploads are idempotent", async () => {
  const store = createSessionAttachmentStore(storage as never);
  const saved = await store.put(input());
  expect(saved.url).toBe(
    `kortix-attachment://${scope.projectId}/${scope.sessionId}/${scope.attachmentId}`,
  );
  await store.put(input());
  expect(objects.size).toBe(1);
  expect(await (await store.read(scope))?.text()).toBe("saved before wake");
});
test("an existing attachment cannot be replaced by another body", async () => {
  const store = createSessionAttachmentStore(storage as never);
  await store.put(input());
  await expect(
    store.put({ ...input(), bytes: new TextEncoder().encode("replacement") }),
  ).rejects.toThrow("different file");
  expect(await (await store.read(scope))?.text()).toBe("saved before wake");
});
test("references cannot cross projects or sessions", async () => {
  const store = createSessionAttachmentStore(storage as never);
  await store.put(input());
  expect(await store.read({ ...scope, sessionId: scope.projectId })).toBeNull();
  expect(await store.read({ ...scope, projectId: scope.sessionId })).toBeNull();
});
test("cleanup removes only this session objects", async () => {
  const store = createSessionAttachmentStore(storage as never);
  await store.put(input());
  await store.put({ ...input(), sessionId: scope.projectId });
  await store.removeSession(scope.projectId, scope.sessionId);
  expect(await store.read(scope)).toBeNull();
  expect(objects.size).toBe(1);
});
test("removeProject deletes the files of every session under the project, and only that project", async () => {
  // Real Storage lists ONE level: a project prefix names its session folders.
  const bucket = new Set([
    "p1/s1/a1",
    "p1/s1/a2",
    "p1/s2/a3",
    "p2/s3/a4",
  ]);
  const oneLevel = {
    from: () => ({
      list: async (prefix: string) => ({
        data: [...new Set([...bucket]
          .filter((k) => k.startsWith(prefix + "/"))
          .map((k) => k.slice(prefix.length + 1).split("/")[0]!))].map((name) => ({ name })),
        error: null,
      }),
      remove: async (keys: string[]) => {
        keys.forEach((k) => bucket.delete(k));
        return { error: null };
      },
    }),
  };
  const store = createSessionAttachmentStore(oneLevel as never);
  await store.removeProject("p1");
  expect([...bucket]).toEqual(["p2/s3/a4"]);
});

test("removeProject stops with an error when a folder does not empty", async () => {
  const stuck = {
    from: () => ({
      list: async (prefix: string) => ({ data: [{ name: prefix === "p1" ? "s1" : "a1" }], error: null }),
      remove: async () => ({ error: null }),
    }),
  };
  const store = createSessionAttachmentStore(stuck as never);
  await expect(store.removeProject("p1")).rejects.toThrow("Could not delete the files under p1/s1");
});

test("removeSession stops with an error when its folder does not empty", async () => {
  const stuck = {
    from: () => ({
      list: async () => ({ data: [{ name: "a1" }], error: null }),
      remove: async () => ({ error: null }),
    }),
  };
  const store = createSessionAttachmentStore(stuck as never);
  await expect(store.removeSession(scope.projectId, scope.sessionId)).rejects.toThrow(
    `Could not delete the files under ${scope.projectId}/${scope.sessionId}`,
  );
});

test("removeProject stops with an error when the project keeps listing the same session folder", async () => {
  const stuck = {
    from: () => ({
      list: async (prefix: string) => ({ data: prefix === "p1" ? [{ name: "s1" }] : [], error: null }),
      remove: async () => ({ error: null }),
    }),
  };
  const store = createSessionAttachmentStore(stuck as never);
  await expect(store.removeProject("p1")).rejects.toThrow("Could not delete the session files of project p1");
});

test("a missing listing is already deleted, any other listing error is thrown", async () => {
  const failing = (error: { statusCode?: string; message: string }) => ({
    from: () => ({ list: async () => ({ data: null, error }), remove: async () => ({ error: null }) }),
  });
  const gone = createSessionAttachmentStore(failing({ statusCode: "404", message: "not found" }) as never);
  await gone.removeProject("p1");
  await gone.removeSession(scope.projectId, scope.sessionId);
  const broken = createSessionAttachmentStore(failing({ statusCode: "500", message: "boom" }) as never);
  await expect(broken.removeProject("p1")).rejects.toMatchObject({ message: "boom" });
  await expect(broken.removeSession(scope.projectId, scope.sessionId)).rejects.toMatchObject({ message: "boom" });
});

test("a remove error on a page is thrown", async () => {
  const failing = {
    from: () => ({
      list: async () => ({ data: [{ name: "a1" }], error: null }),
      remove: async () => ({ error: { message: "denied" } }),
    }),
  };
  const store = createSessionAttachmentStore(failing as never);
  await expect(store.removeSession(scope.projectId, scope.sessionId)).rejects.toMatchObject({ message: "denied" });
});

describe("on an S3 store whose folders are real (Platinum volume S3)", () => {
  // Platinum lists every folder, empty too, as a common prefix: a folder walk
  // that lists the project one level down never sees it empty (staging,
  // 2026-12-15: account deletion answered 500 three times in a row).
  const BUCKET = "session-attachments";
  const p1 = "11111111-1111-4111-8111-111111111111";
  const p2 = "44444444-4444-4444-8444-444444444444";
  const [s1, s2, s3] = ["22222222-2222-4222-8222-222222222222", "55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666"];
  const [a1, a2, a3] = ["33333333-3333-4333-8333-333333333333", "77777777-7777-4777-8777-777777777777", "88888888-8888-4888-8888-888888888888"];
  const KEYS = ["KORTIX_STORAGE_BACKEND", "KORTIX_STORAGE_S3_ENDPOINT", "KORTIX_STORAGE_S3_PUBLIC_ENDPOINT", "KORTIX_STORAGE_S3_PUBLIC_URL", "KORTIX_STORAGE_S3_REGION", "KORTIX_STORAGE_S3_FORCE_PATH_STYLE", "KORTIX_STORAGE_S3_ACCESS_KEY_ID", "KORTIX_STORAGE_S3_SECRET_ACCESS_KEY", "KORTIX_STORAGE_S3_BUCKETS", "KORTIX_STORAGE_S3_BUCKET_CREDENTIALS"];
  const settings = config as unknown as Record<string, unknown>;
  let saved: Record<string, unknown>;
  let server: ReturnType<typeof fakeFolderS3>;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, settings[k]]));
    server = fakeFolderS3();
    Object.assign(settings, {
      KORTIX_STORAGE_BACKEND: "s3",
      KORTIX_STORAGE_S3_ENDPOINT: server.url,
      KORTIX_STORAGE_S3_PUBLIC_ENDPOINT: "",
      KORTIX_STORAGE_S3_PUBLIC_URL: "",
      KORTIX_STORAGE_S3_REGION: "test-region-1",
      KORTIX_STORAGE_S3_FORCE_PATH_STYLE: true,
      KORTIX_STORAGE_S3_ACCESS_KEY_ID: "synthetic-access-key",
      KORTIX_STORAGE_S3_SECRET_ACCESS_KEY: "synthetic-secret-key",
      KORTIX_STORAGE_S3_BUCKETS: "",
      KORTIX_STORAGE_S3_BUCKET_CREDENTIALS: "",
    });
    __resetStorageStoresForTests();
  });
  afterEach(() => {
    Object.assign(settings, saved);
    __resetStorageStoresForTests();
    server.stop();
  });
  const s3Store = () =>
    createSessionAttachmentStore({
      from: (bucket) =>
        bucketStorage(bucket, () => {
          throw new Error("Supabase must not be asked");
        }),
    });
  const file = (projectId: string, sessionId: string, attachmentId: string) => ({ ...input(), projectId, sessionId, attachmentId });

  test("removeProject deletes every file and folder of the project, and nothing of another project", async () => {
    const store = s3Store();
    await store.put(file(p1, s1, a1));
    await store.put(file(p1, s2, a2));
    await store.put(file(p2, s3, a3));
    await store.removeProject(p1);
    expect(server.files(BUCKET)).toEqual([`${p2}/${s3}/${a3}`]);
    expect(server.folders(BUCKET)).toEqual([`${p2}/`, `${p2}/${s3}/`]);
    // A second erasure of the same project finds nothing and succeeds.
    await store.removeProject(p1);
  });

  test("removeSession deletes the session's files and folder, and keeps its sibling sessions", async () => {
    const store = s3Store();
    await store.put(file(p1, s1, a1));
    await store.put(file(p1, s2, a2));
    await store.removeSession(p1, s1);
    expect(server.files(BUCKET)).toEqual([`${p1}/${s2}/${a2}`]);
    expect(server.folders(BUCKET)).toEqual([`${p1}/`, `${p1}/${s2}/`]);
    expect(await store.read({ projectId: p1, sessionId: s2, attachmentId: a2 })).not.toBeNull();
  });
});
