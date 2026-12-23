import { getDb } from "@/lib/db";
import { errorResponse } from "@/lib/errors";
import { clientIp } from "@/lib/http";
import { limitNamed } from "@/lib/ratelimit";
import { sharedMediaResponse } from "@/lib/shares";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ token: string; id: string }> };

/** Public: no session. Serves only files attached to the shared draft. */
export async function GET(req: Request, { params }: Ctx) {
  try {
    const db = await getDb();
    await limitNamed(db, "shareMedia", clientIp(req));
    const { token, id } = await params;
    return await sharedMediaResponse(db, token, id, req.headers.get("range"));
  } catch (e) {
    return errorResponse(e);
  }
}
