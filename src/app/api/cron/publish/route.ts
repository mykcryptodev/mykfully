import { timingSafeEqual } from "node:crypto";
import { getDb } from "@/lib/db";
import { env } from "@/lib/env";
import { errorResponse } from "@/lib/errors";
import { getMeteredXClient } from "@/lib/x/metered";
import { runCron } from "@/lib/due-index";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorized(req: Request): boolean {
  let secret: string;
  try {
    secret = env.cronSecret;
  } catch {
    return false; // CRON_SECRET unset => endpoint disabled
  }
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

async function handle(req: Request) {
  if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
  try {
    // Metered: each post is debited from the draft owner's credits (ref = draft id).
    // With a KV configured, runs where nothing is due never open the database (due-index.ts).
    const run = await runCron(getDb, getMeteredXClient);
    return Response.json({ processed: run.results.length, skipped: run.skipped, full: run.full, results: run.results });
  } catch (e) {
    console.error("cron publish failed", e);
    return errorResponse(e);
  }
}

export const GET = handle;
export const POST = handle;
