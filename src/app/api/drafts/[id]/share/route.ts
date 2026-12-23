import { getDb } from "@/lib/db";
import { errorResponse } from "@/lib/errors";
import { assertSameOrigin } from "@/lib/http";
import { limitNamed } from "@/lib/ratelimit";
import { requireUserId } from "@/lib/session";
import { createShare, getFeedback, revokeShare } from "@/lib/shares";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, { params }: Ctx) {
  try {
    const userId = await requireUserId();
    const { id } = await params;
    return Response.json(await getFeedback(await getDb(), userId, id));
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: Request, { params }: Ctx) {
  try {
    assertSameOrigin(req);
    const userId = await requireUserId();
    const db = await getDb();
    await limitNamed(db, "share", userId);
    const { id } = await params;
    return Response.json({ url: await createShare(db, userId, id) });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(req: Request, { params }: Ctx) {
  try {
    assertSameOrigin(req);
    const userId = await requireUserId();
    const { id } = await params;
    await revokeShare(await getDb(), userId, id);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
