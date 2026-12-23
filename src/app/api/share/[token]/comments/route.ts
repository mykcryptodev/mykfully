import { getDb } from "@/lib/db";
import { errorResponse } from "@/lib/errors";
import { assertJson, assertSameOrigin, clientIp } from "@/lib/http";
import { readMediaJson } from "@/lib/media";
import { limitNamed } from "@/lib/ratelimit";
import { addComment } from "@/lib/shares";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ token: string }> };

/** Public: no session. The share token is the only credential. */
export async function POST(req: Request, { params }: Ctx) {
  try {
    assertSameOrigin(req);
    assertJson(req);
    const db = await getDb();
    await limitNamed(db, "shareComment", clientIp(req));
    const input = await readMediaJson(req); // bounded read (4 KB)
    const { token } = await params;
    await limitNamed(db, "shareCommentLink", token.slice(0, 32));
    await addComment(db, token, input);
    return Response.json({ ok: true }, { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}
