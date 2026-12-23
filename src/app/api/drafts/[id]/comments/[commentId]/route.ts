import { getDb } from "@/lib/db";
import { errorResponse } from "@/lib/errors";
import { assertSameOrigin } from "@/lib/http";
import { requireUserId } from "@/lib/session";
import { deleteComment } from "@/lib/shares";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; commentId: string }> };

export async function DELETE(req: Request, { params }: Ctx) {
  try {
    assertSameOrigin(req);
    const userId = await requireUserId();
    const { id, commentId } = await params;
    await deleteComment(await getDb(), userId, id, commentId);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
