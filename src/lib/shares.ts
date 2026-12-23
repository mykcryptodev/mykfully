import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { execRows } from "./credits";
import type { DB } from "./db";
import { draftComments, drafts, draftShares, users } from "./db/schema";
import { getDraft } from "./drafts";
import { env } from "./env";
import { HttpError } from "./errors";
import { mediaResponse } from "./media";
import type { MediaAttachment } from "./media-types";
import { MAX_COMMENT_LENGTH, MAX_COMMENT_NAME_LENGTH } from "./share-limits";

export const MAX_COMMENTS_PER_DRAFT = 200;
const TOKEN_PATTERN = /^[\w-]{32}$/;

// Postgres text can't store NUL.
const plainText = (max: number) => z.string().trim().min(1).max(max).refine((value) => !value.includes("\0"));
const commentSchema = z.object({
  postId: plainText(100),
  name: plainText(MAX_COMMENT_NAME_LENGTH),
  body: plainText(MAX_COMMENT_LENGTH),
});

export type DraftComment = { id: string; postId: string; authorName: string; body: string; createdAt: string };
export type DraftFeedback = { url: string | null; comments: DraftComment[] };

/** Everything a share link reveals. Build it field by field; never spread a draft or user row into it. */
export type SharedDraft = {
  author: { name: string; username: string; profileImageUrl: string | null; verifiedType: string | null };
  posts: { id: string; text: string; media?: MediaAttachment[] }[];
};

const shareUrl = (token: string) => `${env.appUrl}/share/${token}`;

async function requireDraft(db: DB, userId: string, draftId: string): Promise<void> {
  if (!(await getDraft(db, userId, draftId))) throw new HttpError(404, "Draft not found");
}

// ---------- owner ----------

export async function getFeedback(db: DB, userId: string, draftId: string): Promise<DraftFeedback> {
  await requireDraft(db, userId, draftId);
  const [share] = await db.select({ token: draftShares.token }).from(draftShares).where(eq(draftShares.draftId, draftId)).limit(1);
  const comments = await db
    .select({
      id: draftComments.id,
      postId: draftComments.postId,
      authorName: draftComments.authorName,
      body: draftComments.body,
      createdAt: draftComments.createdAt,
    })
    .from(draftComments)
    .where(eq(draftComments.draftId, draftId))
    .orderBy(asc(draftComments.createdAt));
  return {
    url: share ? shareUrl(share.token) : null,
    comments: comments.map((c) => ({ ...c, createdAt: c.createdAt.toISOString() })),
  };
}

/** Turn the link on. Returns the existing link if it is already on. */
export async function createShare(db: DB, userId: string, draftId: string): Promise<string> {
  await requireDraft(db, userId, draftId);
  await db.insert(draftShares).values({ draftId, token: randomBytes(24).toString("base64url") }).onConflictDoNothing();
  const [share] = await db.select({ token: draftShares.token }).from(draftShares).where(eq(draftShares.draftId, draftId)).limit(1);
  if (!share) throw new HttpError(409, "The link was turned off. Try again.");
  return shareUrl(share.token);
}

/** Turn the link off for good; sharing again makes a new URL. Comments are kept. */
export async function revokeShare(db: DB, userId: string, draftId: string): Promise<void> {
  await requireDraft(db, userId, draftId);
  await db.delete(draftShares).where(eq(draftShares.draftId, draftId));
}

export async function deleteComment(db: DB, userId: string, draftId: string, commentId: string): Promise<void> {
  await requireDraft(db, userId, draftId);
  const deleted = await db
    .delete(draftComments)
    .where(and(eq(draftComments.id, commentId), eq(draftComments.draftId, draftId)))
    .returning({ id: draftComments.id });
  if (!deleted.length) throw new HttpError(404, "Comment not found");
}

// ---------- public (the token is the only credential) ----------

async function findShared(db: DB, token: string) {
  if (!TOKEN_PATTERN.test(token)) return null;
  const [row] = await db
    .select({
      userId: drafts.userId,
      posts: drafts.posts,
      name: users.name,
      username: users.username,
      profileImageUrl: users.profileImageUrl,
      verifiedType: users.verifiedType,
    })
    .from(draftShares)
    .innerJoin(drafts, eq(drafts.id, draftShares.draftId))
    .innerJoin(users, eq(users.id, drafts.userId))
    .where(eq(draftShares.token, token))
    .limit(1);
  return row ?? null;
}

export async function getSharedDraft(db: DB, token: string): Promise<SharedDraft | null> {
  const row = await findShared(db, token);
  if (!row) return null;
  return {
    author: {
      name: row.name,
      username: row.username,
      profileImageUrl: row.profileImageUrl,
      verifiedType: row.verifiedType,
    },
    posts: row.posts.map(({ id, text, media }) => ({
      id,
      text,
      // File names can be private, so they are replaced.
      ...(media?.length
        ? {
            media: media.map((m) => ({
              id: m.id,
              name: "Attachment",
              contentType: m.contentType,
              size: m.size,
              ...(m.altText ? { altText: m.altText } : {}),
            })),
          }
        : {}),
    })),
  };
}

/** Serve a file only while it is attached to the draft behind this link. */
export async function sharedMediaResponse(db: DB, token: string, mediaId: string, range: string | null): Promise<Response> {
  const row = await findShared(db, token);
  if (!row?.posts.some((post) => post.media?.some((m) => m.id === mediaId))) throw new HttpError(404, "Media not found");
  return mediaResponse(db, row.userId, mediaId, range);
}

export async function addComment(db: DB, token: string, input: unknown): Promise<void> {
  const { postId, name, body } = commentSchema.parse(input);
  // One statement, so a comment can't land after the link is turned off or its post is removed.
  const result = await db.execute(sql`
    INSERT INTO ${draftComments} (id, draft_id, post_id, author_name, body)
    SELECT ${randomUUID()}::text, s.draft_id, ${postId}::text, ${name}::text, ${body}::text
    FROM ${draftShares} AS s
    JOIN ${drafts} AS d ON d.id = s.draft_id
    WHERE s.token = ${token}
      AND d.posts @> jsonb_build_array(jsonb_build_object('id', ${postId}::text))
      AND (SELECT count(*) FROM ${draftComments} AS c WHERE c.draft_id = s.draft_id) < ${MAX_COMMENTS_PER_DRAFT}
    RETURNING id
  `);
  if (execRows<{ id: string }>(result).length) return;

  const row = await findShared(db, token);
  if (!row) throw new HttpError(404, "This link is no longer active");
  if (!row.posts.some((post) => post.id === postId)) {
    throw new HttpError(409, "This post was removed from the draft. Refresh to see the latest version.");
  }
  throw new HttpError(403, "This draft can’t take any more comments", { code: "comment_limit" });
}
