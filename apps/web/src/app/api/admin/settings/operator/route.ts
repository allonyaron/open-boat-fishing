import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/session";
import { recordChange } from "@/lib/audit";
import { operators } from "@openboat/db";
import { eq } from "drizzle-orm";

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req);
  if (auth instanceof NextResponse) return auth;
  const { session } = auth;

  const [op] = await db
    .select()
    .from(operators)
    .where(eq(operators.id, session.operatorId));

  if (!op) return NextResponse.json({ error: "Operator not found" }, { status: 404 });
  return NextResponse.json(op);
}

export async function PATCH(req: NextRequest) {
  const auth = await requireAdmin(req);
  if (auth instanceof NextResponse) return auth;
  const { session, ctx } = auth;

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

  const allowed = [
    "name", "emailFrom", "emailDomain", "phone", "dockAddress", "dockMapsUrl",
    "arriveMinutesBefore", "termsUrl", "twilioFromNumber", "feesIncluded",
    "cancelWindowHrs", "settleGraceHrs", "onlineCutoffMinutes",
  ] as const;

  const patch: Record<string, unknown> = { updatedAt: new Date() };
  for (const key of allowed) {
    if (key in body) patch[key] = body[key];
  }

  if ("arriveMinutesBefore" in patch) {
    const v = patch.arriveMinutesBefore;
    if (v === null || v === "" || v === undefined) {
      patch.arriveMinutesBefore = null;
    } else {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1)
        return NextResponse.json({ error: "arriveMinutesBefore must be a positive integer" }, { status: 400 });
      patch.arriveMinutesBefore = n;
    }
  }
  if ("feesIncluded" in patch && typeof patch.feesIncluded !== "boolean")
    return NextResponse.json({ error: "feesIncluded must be true or false" }, { status: 400 });
  if ("cancelWindowHrs" in patch) {
    const v = Number(patch.cancelWindowHrs);
    if (!Number.isInteger(v) || v < 0)
      return NextResponse.json({ error: "cancelWindowHrs must be a non-negative integer" }, { status: 400 });
    patch.cancelWindowHrs = v;
  }
  if ("settleGraceHrs" in patch) {
    const v = Number(patch.settleGraceHrs);
    if (!Number.isInteger(v) || v < 0)
      return NextResponse.json({ error: "settleGraceHrs must be a non-negative integer" }, { status: 400 });
    patch.settleGraceHrs = v;
  }

  if ("onlineCutoffMinutes" in patch) {
    // A cleared field arrives as null; Number(null) is 0, which would silently
    // switch the operator to "sell until departure".
    const raw = patch.onlineCutoffMinutes;
    const v = raw === null || raw === "" ? NaN : Number(raw);
    if (!Number.isInteger(v) || v < 0)
      return NextResponse.json({ error: "onlineCutoffMinutes must be a non-negative integer" }, { status: 400 });
    patch.onlineCutoffMinutes = v;
  }

  const updated = await db.transaction(async (tx) => {
    const [before] = await tx.select().from(operators).where(eq(operators.id, session.operatorId)).for("update");
    const [row] = await tx
      .update(operators)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .set(patch as any)
      .where(eq(operators.id, session.operatorId))
      .returning();
    await recordChange(tx, ctx, {
      operatorId: session.operatorId,
      action: "operator.update",
      targetTable: "operators",
      targetId: session.operatorId,
      before,
      set: patch,
    });
    return row;
  });

  return NextResponse.json(updated);
}
