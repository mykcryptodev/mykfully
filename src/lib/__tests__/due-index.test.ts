import { beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import * as schema from "@/lib/db/schema";
import type { DB } from "@/lib/db";
import { XApiError, type XClient, type XMediaResponse } from "@/lib/x/types";
import { FULL_CHECK_MS, gate, noteScheduled, noteUnscheduled, restKv, runCron, type Kv } from "@/lib/due-index";

const { drafts, users } = schema;
const DUE = "mykfully:due";
const FULL_AT = "mykfully:due:full-at";

class FakeX implements XClient {
  calls: string[] = [];
  alwaysFail = false;
  private n = 0;
  async me() {
    return { id: "u1", username: "me", name: "Me" };
  }
  async requestMedia(): Promise<XMediaResponse> {
    return {};
  }
  async postTweet(text: string) {
    if (this.alwaysFail) throw new XApiError(503, JSON.stringify({ title: "Service Unavailable" }));
    this.calls.push(text);
    return { id: `t${++this.n}` };
  }
  async lookupUsernames() {
    return [];
  }
  async searchUsers() {
    return [];
  }
}

/** In-memory Redis with just the commands the due index uses. */
class FakeKv implements Kv {
  zset = new Map<string, number>();
  strings = new Map<string, string>();
  fail = false;
  calls = 0;
  async exec(cmds: (string | number)[][]) {
    this.calls++;
    if (this.fail) throw new Error("kv down");
    return cmds.map((c) => this.run(c.map(String)));
  }
  private bound(s: string, min: boolean): (v: number) => boolean {
    if (s === "-inf") return () => true;
    if (s === "+inf") return () => true;
    if (s.startsWith("(")) {
      const n = Number(s.slice(1));
      return min ? (v) => v > n : (v) => v < n;
    }
    const n = Number(s);
    return min ? (v) => v >= n : (v) => v <= n;
  }
  private run([cmd, key, ...a]: string[]): unknown {
    switch (cmd) {
      case "ZADD":
        this.zset.set(a[1], Number(a[0]));
        return 1;
      case "ZREM":
        return this.zset.delete(a[0]) ? 1 : 0;
      case "ZRANGEBYSCORE": {
        const lo = this.bound(a[0], true);
        const hi = this.bound(a[1], false);
        const hits = [...this.zset].filter(([, s]) => lo(s) && hi(s)).sort((x, y) => x[1] - y[1]);
        const limit = a[2] === "LIMIT" ? Number(a[4]) : hits.length;
        return hits.slice(0, limit).map(([m]) => m);
      }
      case "ZREMRANGEBYSCORE": {
        const lo = this.bound(a[0], true);
        const hi = this.bound(a[1], false);
        let n = 0;
        for (const [m, s] of [...this.zset]) if (lo(s) && hi(s)) n += Number(this.zset.delete(m));
        return n;
      }
      case "GET":
        return this.strings.get(key) ?? null;
      case "SET":
        this.strings.set(key, a[0]);
        return "OK";
      default:
        throw new Error(`unsupported ${cmd}`);
    }
  }
}

let db: DB;
let x: FakeX;
let kv: FakeKv;
let dbOpened: number;
const getDb = async () => {
  dbOpened++;
  return db;
};
const getClient = async () => x;

async function insertDraft(id: string, scheduledAt: Date, status: schema.DraftStatus = "scheduled") {
  await db.insert(drafts).values({ id, userId: "u1", posts: [{ id: "a", text: `post ${id}` }], status, scheduledAt });
}
const statusOf = async (id: string) => (await db.select().from(drafts).where(eq(drafts.id, id)))[0]?.status;

beforeEach(async () => {
  const client = new PGlite();
  const d = drizzle(client, { schema });
  await migrate(d, { migrationsFolder: "./drizzle" });
  db = d as unknown as DB;
  await db.insert(users).values([{ id: "u1", username: "me", name: "Me" }]);
  x = new FakeX();
  kv = new FakeKv();
  dbOpened = 0;
});

describe("runCron without a KV", () => {
  it("checks the database every run, as before", async () => {
    await insertDraft("d1", new Date(Date.now() - 1000));
    const run = await runCron(getDb, getClient, { kv: null });
    expect(run.skipped).toBe(false);
    expect(run.results).toEqual([{ id: "d1", status: "published" }]);
    expect(dbOpened).toBe(1);
  });
});

describe("runCron with a KV", () => {
  it("first run does a full check: publishes what's due and indexes what's pending", async () => {
    const now = Date.now();
    await insertDraft("due", new Date(now - 1000));
    await insertDraft("later", new Date(now + 3_600_000));
    const run = await runCron(getDb, getClient, { kv, now });
    expect(run).toMatchObject({ skipped: false, full: true });
    expect(await statusOf("due")).toBe("published");
    expect(kv.zset.has("due")).toBe(false);
    expect(kv.zset.get("later")).toBe(now + 3_600_000);
    expect(kv.strings.get(FULL_AT)).toBe(String(now));
  });

  it("skips the database entirely when nothing is due and the full check is fresh", async () => {
    const now = Date.now();
    kv.strings.set(FULL_AT, String(now - 1000));
    kv.zset.set("later", now + 60_000);
    const run = await runCron(getDb, getClient, { kv, now });
    expect(run).toEqual({ skipped: true, full: false, results: [] });
    expect(dbOpened).toBe(0);
  });

  it("runs once a scheduled draft comes due", async () => {
    const now = Date.now();
    kv.strings.set(FULL_AT, String(now));
    await insertDraft("d1", new Date(now + 60_000));
    await noteScheduled("d1", new Date(now + 60_000), kv, now);

    expect((await runCron(getDb, getClient, { kv, now: now + 30_000 })).skipped).toBe(true);
    const run = await runCron(getDb, getClient, { kv, now: now + 61_000 });
    expect(run.skipped).toBe(false);
    // PGlite's now() is real time, so the draft only counts as due by the DB clock once it actually is; move it back.
    expect(run.results).toEqual([]);
    await db.update(drafts).set({ scheduledAt: new Date(Date.now() - 1000) }).where(eq(drafts.id, "d1"));
    await noteScheduled("d1", new Date(Date.now() - 1000), kv, Date.now());
    const run2 = await runCron(getDb, getClient, { kv, now: Date.now() + 1 });
    expect(run2.results).toEqual([{ id: "d1", status: "published" }]);
    expect(kv.zset.has("d1")).toBe(false);
  });

  it("never scores an entry in the past, so a run already in flight can't sweep it", async () => {
    const now = Date.now();
    await noteScheduled("d1", new Date(now - 5000), kv, now);
    expect(kv.zset.get("d1")).toBe(now);
  });

  it("parks claimed drafts at their reclaim time before posting", async () => {
    const now = Date.now();
    await insertDraft("d1", new Date(now - 1000));
    let parkedAt: number | undefined;
    await runCron(
      getDb,
      async () => {
        parkedAt = kv.zset.get("d1");
        return x;
      },
      { kv, now },
    );
    expect(parkedAt).toBe(now + 11 * 60_000);
  });

  it("keeps a retrying draft due for the next minute", async () => {
    const now = Date.now();
    await insertDraft("d1", new Date(now - 1000));
    x.alwaysFail = true;
    const run = await runCron(getDb, getClient, { kv, now });
    expect(run.results[0]).toMatchObject({ id: "d1", status: "scheduled" });
    expect(kv.zset.get("d1")).toBe(now);
    expect((await gate(kv, now + 60_000)).run).toBe(true);
  });

  it("runs again next minute when it hit the claim limit", async () => {
    const now = Date.now();
    for (const id of ["a", "b", "c"]) await insertDraft(id, new Date(now - 1000));
    const run = await runCron(getDb, getClient, { kv, now, limit: 2 });
    expect(run.results).toHaveLength(2);
    expect((await gate(kv, now + 60_000)).run).toBe(true);
    const next = await runCron(getDb, getClient, { kv, now: now + 60_000, limit: 2 });
    expect(next.results.map((r) => r.id)).toEqual(["c"]);
  });

  it("re-adds drafts the index lost on the hourly full check", async () => {
    const now = Date.now();
    kv.strings.set(FULL_AT, String(now - FULL_CHECK_MS));
    await insertDraft("lost", new Date(now + 3_600_000)); // scheduled while Redis was unreachable
    const run = await runCron(getDb, getClient, { kv, now });
    expect(run.full).toBe(true);
    expect(kv.zset.get("lost")).toBe(now + 3_600_000);
  });

  it("fails open: a KV error means the database is checked", async () => {
    await insertDraft("d1", new Date(Date.now() - 1000));
    kv.fail = true;
    const run = await runCron(getDb, getClient, { kv });
    expect(run.skipped).toBe(false);
    expect(run.results).toEqual([{ id: "d1", status: "published" }]);
  });

  it("note helpers never throw", async () => {
    kv.fail = true;
    await expect(noteScheduled("d1", new Date(), kv)).resolves.toBeUndefined();
    await expect(noteUnscheduled("d1", kv)).resolves.toBeUndefined();
  });
});

describe("restKv", () => {
  it("posts a pipeline and returns results; throws on a command error", async () => {
    const seen: { url: string; body: unknown; auth: string | null }[] = [];
    const ok = restKv("https://kv.example", "tok", (async (url: string, init: RequestInit) => {
      seen.push({ url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get("authorization") });
      return new Response(JSON.stringify([{ result: 1 }, { result: null }]));
    }) as typeof fetch);
    expect(await ok.exec([["ZADD", DUE, 5, "d1"], ["GET", FULL_AT]])).toEqual([1, null]);
    expect(seen[0]).toEqual({ url: "https://kv.example/pipeline", body: [["ZADD", DUE, "5", "d1"], ["GET", FULL_AT]], auth: "Bearer tok" });

    const bad = restKv("https://kv.example", "tok", (async () => new Response(JSON.stringify([{ error: "WRONGTYPE" }]))) as typeof fetch);
    await expect(bad.exec([["GET", "k"]])).rejects.toThrow(/WRONGTYPE/);
  });
});
