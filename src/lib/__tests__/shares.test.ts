import { beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "@/lib/db/schema";
import type { DB } from "@/lib/db";

const state = vi.hoisted(() => ({ db: null as unknown, userId: null as string | null }));

vi.mock("@/lib/db", () => ({ getDb: async () => state.db, schema: {} }));
vi.mock("@/lib/session", () => ({
  requireUserId: async () => {
    if (!state.userId) throw Object.assign(new Error("Unauthorized"), { name: "UnauthorizedError" });
    return state.userId;
  },
}));

import { DELETE as deleteCommentRoute } from "@/app/api/drafts/[id]/comments/[commentId]/route";
import { DELETE as revokeRoute, GET as feedbackRoute, POST as shareRoute } from "@/app/api/drafts/[id]/share/route";
import { POST as commentRoute } from "@/app/api/share/[token]/comments/route";
import { GET as mediaRoute } from "@/app/api/share/[token]/media/[id]/route";
import { createDraft, deleteDraft, updateDraft } from "@/lib/drafts";
import { appendMediaChunk, startMediaUpload } from "@/lib/media";
import { getSharedDraft, MAX_COMMENTS_PER_DRAFT } from "@/lib/shares";

const ORIGIN = "http://localhost:3000";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);

let db: DB;
let ip = 0;
const ctx = <T extends object>(params: T) => ({ params: Promise.resolve(params) });
const req = (method: string, headers: Record<string, string> = {}, body?: unknown) =>
  new Request(`${ORIGIN}/x`, {
    method,
    headers: { origin: ORIGIN, "content-type": "application/json", "x-real-ip": `10.0.0.${++ip}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function share(id: string): Promise<string> {
  const res = await shareRoute(req("POST"), ctx({ id }));
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url.split("/share/")[1];
}
const feedback = async (id: string) => (await feedbackRoute(req("GET"), ctx({ id }))).json();
const comment = (token: string, body: object, headers = {}) =>
  commentRoute(req("POST", headers, { postId: "p1", name: "Ann", body: "Nice", ...body }), ctx({ token }));
const media = (token: string, id: string, headers = {}) => mediaRoute(req("GET", headers), ctx({ token, id }));

async function upload(userId: string, name: string): Promise<string> {
  const { id } = await startMediaUpload(db, userId, { name, contentType: "image/png", size: PNG.length });
  await appendMediaChunk(db, userId, id, { offset: 0, data: PNG.toString("base64") });
  return id;
}

beforeEach(async () => {
  const pg = drizzle(new PGlite(), { schema });
  await migrate(pg, { migrationsFolder: "./drizzle" });
  db = pg as unknown as DB;
  state.db = db;
  state.userId = "u1";
  delete process.env.APP_URL;
  await db.insert(schema.users).values([
    { id: "u1", username: "alice", name: "Alice" },
    { id: "u2", username: "bob", name: "Bob" },
  ]);
});

describe("share links", () => {
  it("creates one stable link, and a new one after it is turned off", async () => {
    const { id } = await createDraft(db, "u1", { posts: [{ id: "p1", text: "hello" }] });
    expect(await feedback(id)).toEqual({ url: null, comments: [] });
    const first = await share(id);
    expect(first).toMatch(/^[\w-]{32}$/);
    expect(await share(id)).toBe(first);
    expect((await feedback(id)).url).toBe(`${ORIGIN}/share/${first}`);

    expect((await revokeRoute(req("DELETE"), ctx({ id }))).status).toBe(200);
    expect(await getSharedDraft(db, first)).toBeNull();
    expect((await comment(first, {})).status).toBe(404);
    const second = await share(id);
    expect(second).not.toBe(first);
    expect(await getSharedDraft(db, first)).toBeNull();
  });

  it("exposes only the post content and public profile, and follows edits", async () => {
    const mediaId = await upload("u1", "secret-client.png");
    const { id } = await createDraft(db, "u1", { posts: [{ id: "p1", text: "v1", media: [{ id: mediaId, altText: "alt" }] }] });
    const token = await share(id);
    await updateDraft(db, "u1", id, { posts: [{ id: "p1", text: "v2" }] });
    expect(await getSharedDraft(db, token)).toEqual({
      author: { name: "Alice", username: "alice", profileImageUrl: null, verifiedType: null },
      posts: [{
        id: "p1",
        text: "v2",
        media: [{ id: mediaId, name: "Attachment", contentType: "image/png", size: PNG.length, altText: "alt" }],
      }],
    });
  });

  it("is owner-only, needs a session and rejects cross-origin changes", async () => {
    const { id } = await createDraft(db, "u1", { posts: [{ id: "p1", text: "hello" }] });
    const token = await share(id);
    await comment(token, {});
    const [{ id: commentId }] = (await feedback(id)).comments;
    const evil = { origin: "https://evil.example" };
    expect((await shareRoute(req("POST", evil), ctx({ id }))).status).toBe(403);
    expect((await revokeRoute(req("DELETE", evil), ctx({ id }))).status).toBe(403);
    expect((await deleteCommentRoute(req("DELETE", evil), ctx({ id, commentId }))).status).toBe(403);
    for (const [user, status] of [["u2", 404], [null, 401]] as const) {
      state.userId = user;
      expect((await feedbackRoute(req("GET"), ctx({ id }))).status).toBe(status);
      expect((await shareRoute(req("POST"), ctx({ id }))).status).toBe(status);
      expect((await revokeRoute(req("DELETE"), ctx({ id }))).status).toBe(status);
      expect((await deleteCommentRoute(req("DELETE"), ctx({ id, commentId }))).status).toBe(status);
    }
    state.userId = "u1";
    expect((await feedback(id)).comments).toHaveLength(1);
  });

  it("can't delete another draft's comment through your own draft", async () => {
    const a = await createDraft(db, "u1", { posts: [{ id: "p1", text: "a" }] });
    const b = await createDraft(db, "u2", { posts: [{ id: "p1", text: "b" }] });
    await comment(await share(a.id), {});
    const [{ id: commentId }] = (await feedback(a.id)).comments;
    state.userId = "u2";
    expect((await deleteCommentRoute(req("DELETE"), ctx({ id: b.id, commentId }))).status).toBe(404);
    state.userId = "u1";
    expect((await deleteCommentRoute(req("DELETE"), ctx({ id: a.id, commentId }))).status).toBe(200);
    expect((await feedback(a.id)).comments).toEqual([]);
  });
});

describe("shared media", () => {
  it("serves only files attached to the shared draft, while the link is on", async () => {
    const [shared, unattached, other] = [await upload("u1", "a.png"), await upload("u1", "b.png"), await upload("u1", "c.png")];
    const { id } = await createDraft(db, "u1", { posts: [{ id: "p1", text: "", media: [{ id: shared }] }] });
    await createDraft(db, "u1", { posts: [{ id: "p1", text: "", media: [{ id: other }] }] });
    const token = await share(id);
    state.userId = null; // signed-out visitor

    const ok = await media(token, shared);
    expect(ok.status).toBe(200);
    expect(Buffer.from(await ok.arrayBuffer()).equals(PNG)).toBe(true);
    expect((await media(token, shared, { range: "bytes=0-7" })).status).toBe(206);
    expect((await media(token, unattached)).status).toBe(404);
    expect((await media(token, other)).status).toBe(404);
    expect((await media("x".repeat(32), shared)).status).toBe(404);

    await updateDraft(db, "u1", id, { posts: [{ id: "p1", text: "no media", media: [] }] });
    expect((await media(token, shared)).status).toBe(404);
  });
});

describe("comments", () => {
  it("accepts signed-out feedback and keeps it after the link or post goes away", async () => {
    const { id } = await createDraft(db, "u1", { posts: [{ id: "p1", text: "one" }, { id: "p2", text: "two" }] });
    const token = await share(id);
    state.userId = null;
    expect((await comment(token, { postId: "p2", name: " Ann ", body: " Cut this " })).status).toBe(201);
    state.userId = "u1";
    await updateDraft(db, "u1", id, { posts: [{ id: "p1", text: "one" }] });
    expect((await comment(token, { postId: "p2" })).status).toBe(409);
    await revokeRoute(req("DELETE"), ctx({ id }));
    expect((await feedback(id)).comments).toMatchObject([{ postId: "p2", authorName: "Ann", body: "Cut this" }]);

    await deleteDraft(db, "u1", id);
    expect(await db.select().from(schema.draftComments)).toEqual([]);
    expect(await db.select().from(schema.draftShares)).toEqual([]);
  });

  it("validates input and origin", async () => {
    const { id } = await createDraft(db, "u1", { posts: [{ id: "p1", text: "one" }] });
    const token = await share(id);
    for (const bad of [{ name: " " }, { body: "" }, { body: "x".repeat(1001) }, { name: "x".repeat(51) }, { body: "a\0b" }]) {
      expect((await comment(token, bad)).status).toBe(400);
    }
    expect((await comment(token, { body: "x".repeat(5000) })).status).toBe(413);
    expect((await comment(token, {}, { origin: "https://evil.example" })).status).toBe(403);
    // The longest allowed comment in a 3-byte script still fits the request limit.
    expect((await comment(token, { name: "名".repeat(50), body: "字".repeat(1000) })).status).toBe(201);
  });

  it("limits comments per visitor, per link and per draft", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-01-01T00:00:00Z") });
    try {
      const { id } = await createDraft(db, "u1", { posts: [{ id: "p1", text: "one" }] });
      const token = await share(id);
      const statuses = [];
      for (let i = 0; i < 6; i++) statuses.push((await comment(token, {}, { "x-real-ip": "10.1.1.1" })).status);
      expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
      for (let i = 5; i < 30; i++) expect((await comment(token, {})).status).toBe(201);
      expect((await comment(token, {})).status).toBe(429);

      vi.setSystemTime(new Date("2030-01-01T00:05:00Z"));
      await db.insert(schema.draftComments).values(Array.from({ length: MAX_COMMENTS_PER_DRAFT - 30 }, (_, i) => ({
        id: `c${i}`, draftId: id, postId: "p1", authorName: "Ann", body: "x",
      })));
      const full = await comment(token, {});
      expect(full.status).toBe(403);
      expect(await full.json()).toMatchObject({ code: "comment_limit" });
    } finally {
      vi.useRealTimers();
    }
  });
});
