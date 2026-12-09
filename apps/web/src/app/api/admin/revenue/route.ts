import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/session";
import { settleTrips } from "@/lib/settle-trips";
import { trips, vessels, products, bookingItems, tickets, payments } from "@openboat/db";
import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { feeEarned, isLive } from "@/lib/tickets/queries";

export const dynamic = "force-dynamic";

const wasCharged = inArray(tickets.status, ["refunded", "disputed"]);

export async function GET(req: NextRequest) {
  const auth = await requireAdmin(req);
  if (auth instanceof NextResponse) return auth;
  const { session } = auth;

  // Run lazy settlement before any fee reads
  await settleTrips(session.operatorId);

  const { searchParams } = new URL(req.url);
  // Default: last 90 days
  const toDate = searchParams.get("to") ?? new Date().toISOString().slice(0, 10);
  const fromDate =
    searchParams.get("from") ??
    new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  // Per-trip fee summary: earned / held / reversed counts and cents
  const tripRows = await db
    .select({
      tripId: trips.id,
      departureDate: trips.departureDate,
      startTime: trips.startTime,
      status: trips.status,
      vesselName: vessels.name,
      vesselColor: vessels.color,
      productName: products.displayName,
      // Earned and held count paid tickets only. Reversed counts fees that were
      // charged and given back; an unpaid hold's fee was never charged, so its
      // voided ticket isn't a reversal.
      // Earned includes a fee kept on an office refund (row 36).
      earnedCount: sql<number>`cast(sum(case when ${feeEarned} then 1 else 0 end) as int)`,
      heldCount: sql<number>`cast(sum(case when ${tickets.feeStatus} = 'held' and ${isLive} then 1 else 0 end) as int)`,
      reversedCount: sql<number>`cast(sum(case when ${tickets.feeStatus} = 'reversed' and ${wasCharged} then 1 else 0 end) as int)`,
      earnedCents: sql<number>`cast(sum(case when ${feeEarned} then ${tickets.feeAmountCents} else 0 end) as int)`,
      heldCents: sql<number>`cast(sum(case when ${tickets.feeStatus} = 'held' and ${isLive} then ${tickets.feeAmountCents} else 0 end) as int)`,
      reversedCents: sql<number>`cast(sum(case when ${tickets.feeStatus} = 'reversed' and ${wasCharged} then ${tickets.feeAmountCents} else 0 end) as int)`,
    })
    .from(trips)
    .innerJoin(vessels, eq(trips.vesselId, vessels.id))
    .innerJoin(products, eq(trips.productId, products.id))
    .innerJoin(bookingItems, eq(bookingItems.tripId, trips.id))
    .innerJoin(tickets, eq(tickets.bookingItemId, bookingItems.id))
    .where(
      and(
        eq(trips.operatorId, session.operatorId),
        gte(trips.departureDate, fromDate),
        lte(trips.departureDate, toDate),
      ),
    )
    .groupBy(trips.id, vessels.name, vessels.color, products.displayName)
    .orderBy(trips.startTime);

  const totals = tripRows.reduce(
    (acc, r) => ({
      earnedCents: acc.earnedCents + Number(r.earnedCents),
      heldCents: acc.heldCents + Number(r.heldCents),
      reversedCents: acc.reversedCents + Number(r.reversedCents),
      earnedCount: acc.earnedCount + Number(r.earnedCount),
      heldCount: acc.heldCount + Number(r.heldCount),
      reversedCount: acc.reversedCount + Number(r.reversedCount),
    }),
    {
      earnedCents: 0,
      heldCents: 0,
      reversedCents: 0,
      earnedCount: 0,
      heldCount: 0,
      reversedCount: 0,
    },
  );

  // Stripe's processing fee on the payments taken in the period (row 32).
  // Payments are direct charges, so Stripe takes it from the operator's own
  // balance; it is not part of the platform fee above. A payment recorded
  // before Stripe's fee was read has none.
  const [processing] = await db
    .select({
      stripeFeeCents: sql<number>`cast(coalesce(sum(${payments.stripeFeeCents}), 0) as int)`,
      payments: sql<number>`cast(count(*) as int)`,
      recorded: sql<number>`cast(count(${payments.stripeFeeCents}) as int)`,
    })
    .from(payments)
    .where(
      and(
        eq(payments.operatorId, session.operatorId),
        gte(payments.createdAt, new Date(`${fromDate}T00:00:00Z`)),
        lte(payments.createdAt, new Date(`${toDate}T23:59:59.999Z`)),
      ),
    );

  return NextResponse.json({ fromDate, toDate, totals, processing, trips: tripRows });
}
