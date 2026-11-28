import { sql } from "drizzle-orm";
import type { DB } from "@/lib/db";
import { execRows } from "@/lib/credits";
import { env } from "@/lib/env";
import { runDuePublishing, type GetClient, type PublishResult } from "@/lib/publisher";

/**
 * Due index: a Redis sorted set of draft ids scored by the time the cron next needs the database for them.
 *
 * Why: the cron runs every minute. If every run queried Postgres, Neon could never scale to zero and a free project
 * burns ~180 CU-hours a month doing nothing. With the index, a run first asks Redis "is anything due?" and only
 * touches the database when the answer is yes (or the hourly full check is due).
 *
 * Correctness rule: the index may only ever be EARLY, never late. A stale or extra entry costs one cheap database
 * check; a missing one delays a post until the next full check (at most FULL_CHECK_MS). So:
 * - scheduling adds an entry (score = max(scheduledAt, now), so it can't be swept by a run already in flight);
 * - a run removes only entries due before it started, re-adds each claimed draft at its reclaim time (so a run that
 *   dies mid-publish is retried after the publisher's 10-minute lock, as today), then settles each result;
 * - unschedule/delete remove entries as a courtesy; leaving them is harmless.
 * Any Redis error fails open: the run checks the database, exactly like the pre-index behavior.
 */

const DUE = "mykfully:due";
const FULL_AT = "mykfully:due:full-at";
const MORE = "__more__"; // a run hit its claim limit: run again next minute
/** Full database check (and index repair) at least this often, even when the index says nothing is due. */
export const FULL_CHECK_MS = 60 * 60 * 1000;
/** publisher.ts reclaims rows stuck in `publishing` after 10 minutes; check one minute after that. */
const RECLAIM_MS = 11 * 60 * 1000;
const CLAIM_LIMIT = 10;

type Cmd = (string | number)[];
export type Kv = { exec(cmds: Cmd[]): Promise<unknown[]> };

/** Upstash Redis REST pipeline (`POST /pipeline`). Throws on HTTP or per-command errors. */
export function restKv(url: string, token: string, fetchImpl: typeof fetch = fetch): Kv {
  return {
    async exec(cmds) {
      const res = await fetchImpl(`${url}/pipeline`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(cmds.map((c) => c.map(String))),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) throw new Error(`kv http ${res.status}`);
      const out = (await res.json()) as { result?: unknown; error?: string }[];
      const bad = out.find((r) => r.error);
      if (bad) throw new Error(`kv error: ${bad.error}`);
      return out.map((r) => r.result);
    },
  };
}

export function kvFromEnv(): Kv | null {
  const cfg = env.kvRest;
  return cfg ? restKv(cfg.url, cfg.token) : null;
}

/** Log without the error body (it could echo the request, which carries the token in some proxies). */
function warn(what: string, e: unknown) {
  console.error(`due-index: ${what} failed`, e instanceof Error ? e.message.slice(0, 120) : typeof e);
}

/** A draft was scheduled for `at`. Best effort: never fails the caller's request. */
export async function noteScheduled(id: string, at: Date, kv: Kv | null = kvFromEnv(), now = Date.now()) {
  if (!kv) return;
  try {
    await kv.exec([["ZADD", DUE, Math.max(at.getTime(), now), id]]);
  } catch (e) {
    warn("noteScheduled", e); // the next full check (<= FULL_CHECK_MS) re-adds it
  }
}

/** A draft was unscheduled or deleted. Optional: a leftover entry only costs one database check. */
export async function noteUnscheduled(id: string, kv: Kv | null = kvFromEnv()) {
  if (!kv) return;
  try {
    await kv.exec([["ZREM", DUE, id]]);
  } catch (e) {
    warn("noteUnscheduled", e);
  }
}

export type Gate = { run: boolean; full: boolean };

/** Should this run touch the database? Fails open. */
export async function gate(kv: Kv, now: number): Promise<Gate> {
  try {
    const [due, fullAt] = await kv.exec([
      ["ZRANGEBYSCORE", DUE, "-inf", now, "LIMIT", 0, 1],
      ["GET", FULL_AT],
    ]);
    const last = Number(fullAt ?? 0);
    const full = !Number.isFinite(last) || now - last >= FULL_CHECK_MS;
    return { run: full || (Array.isArray(due) && due.length > 0), full };
  } catch (e) {
    warn("gate", e);
    return { run: true, full: true };
  }
}

export type CronRun = { skipped: boolean; full: boolean; results: PublishResult[] };

/**
 * The cron entry point. Without a KV it is exactly `runDuePublishing`. With one, it skips the database when nothing
 * is due and keeps the index in step with what it claimed and how each draft ended.
 */
export async function runCron(
  getDb: () => Promise<DB>,
  getClient: GetClient,
  opts: { kv?: Kv | null; now?: number; limit?: number } = {},
): Promise<CronRun> {
  const kv = opts.kv === undefined ? kvFromEnv() : opts.kv;
  const limit = opts.limit ?? CLAIM_LIMIT;
  if (!kv) return { skipped: false, full: false, results: await runDuePublishing(await getDb(), getClient, limit) };

  const startedAt = opts.now ?? Date.now();
  const g = await gate(kv, startedAt);
  if (!g.run) return { skipped: true, full: false, results: [] };

  const db = await getDb();
  const results = await runDuePublishing(db, getClient, limit, {
    async onClaimed(rows) {
      // Sweep what this run covers, then park each claimed draft at its reclaim time before posting anything.
      const cmds: Cmd[] = [["ZREMRANGEBYSCORE", DUE, "-inf", `(${startedAt}`]];
      for (const r of rows) cmds.push(["ZADD", DUE, startedAt + RECLAIM_MS, r.id]);
      if (rows.length >= limit) cmds.push(["ZADD", DUE, startedAt, MORE]);
      await kv.exec(cmds).catch((e) => warn("claim", e));
    },
  });

  const settle: Cmd[] = [];
  for (const r of results) {
    // Retries go back to `scheduled` with a past scheduled_at: due again next minute, like before.
    if (r.status === "scheduled") settle.push(["ZADD", DUE, startedAt, r.id]);
    // Published is terminal, so its entry can go. A failed draft keeps its reclaim-time entry: the user may
    // reschedule it at any moment, and removing it here could race that new entry away.
    else if (r.status === "published") settle.push(["ZREM", DUE, r.id]);
  }
  if (g.full) {
    // Repair: re-add everything the database says is pending. Adds only, never removes, so it can't race a
    // concurrent schedule into a lost entry.
    const pending = execRows<{ id: string; at: string | Date }>(
      await db.execute(sql`
        SELECT id, scheduled_at AS at FROM drafts WHERE status = 'scheduled' AND scheduled_at IS NOT NULL
        UNION ALL
        SELECT id, locked_at + interval '11 minutes' AS at FROM drafts WHERE status = 'publishing' AND locked_at IS NOT NULL
      `),
    );
    for (const p of pending) settle.push(["ZADD", DUE, Math.max(new Date(p.at).getTime(), startedAt), p.id]);
    settle.push(["SET", FULL_AT, startedAt]);
  }
  if (settle.length) await kv.exec(settle).catch((e) => warn("settle", e));
  return { skipped: false, full: g.full, results };
}
