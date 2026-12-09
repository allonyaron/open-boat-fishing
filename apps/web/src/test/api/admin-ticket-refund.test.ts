import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { seedOperator, cleanupOperator, testDb, adminAuth, auditRowsFor } from "../db-helpers";
import type { SeedResult } from "../db-helpers";
import { bookings, bookingItems, tickets, payments, trips, stripeCommands } from "@openboat/db";
import { eq, and, desc } from "drizzle-orm";
import { randomUUID } from "crypto";

vi.mock("@/lib/session", () => ({
  requireAdmin: vi.fn(),
}));

vi.mock("@/lib/stripe", () => ({
  stripe: {
    refunds: {
      create: vi.fn().mockResolvedValue({ id: "re_test_mock" }),
    },
    applicationFees: {
      createRefund: vi.fn().mockResolvedValue({ id: "afe_test_mock" }),
    },
  },
}));

import { requireAdmin } from "@/lib/session";
import { stripe } from "@/lib/stripe";

let ctx: SeedResult;

beforeAll(async () => {
  ctx = await seedOperator();
});

afterAll(async () => {
  await cleanupOperator(ctx.operatorId);
});

beforeEach(() => {
  vi.mocked(requireAdmin).mockResolvedValue(adminAuth(ctx) as any);
  vi.mocked(stripe.refunds.create).mockResolvedValue({ id: "re_test_mock" } as any);
});

async function seedRefundableBooking(opts: { voided?: boolean; bookingFeeCents?: number } = {}) {
  const bookingFeeCents = opts.bookingFeeCents ?? 0;
  const piId = `pi_test_${randomUUID().slice(0, 8)}`;
  const [booking] = await testDb
    .insert(bookings)
    .values({
      operatorId: ctx.operatorId,
      confirmationCode: randomUUID().slice(0, 6).toUpperCase(),
      status: "confirmed",
      totalCents: 10000 + bookingFeeCents,
      bookingFeeCents,
      platformFeeCents: 150,
      customerEmail: `test-${randomUUID().slice(0, 6)}@test.com`,
      stripePaymentIntentId: piId,
      holdExpiresAt: new Date(Date.now() - 60_000),
    })
    .returning({ id: bookings.id });

  const [item] = await testDb
    .insert(bookingItems)
    .values({
      bookingId: booking.id,
      tripId: ctx.tripId,
      operatorId: ctx.operatorId,
      subtotalCents: 10000,
    })
    .returning({ id: bookingItems.id });

  const [ticket] = await testDb
    .insert(tickets)
    .values({
      bookingItemId: item.id,
      bookingId: booking.id,
      operatorId: ctx.operatorId,
      ticketType: "adult",
      priceCents: 10000,
      bookingFeeCents,
      feeAmountCents: 150,
      qrPayload: randomUUID(),
      status: opts.voided ? "refunded" : "live",
      voided: opts.voided ?? false,
    })
    .returning({ id: tickets.id });

  await testDb.insert(payments).values({
    bookingId: booking.id,
    operatorId: ctx.operatorId,
    stripePaymentIntentId: piId,
    amountCents: 10000 + bookingFeeCents,
    applicationFeeCents: 150,
    status: "succeeded",
  });

  return { bookingId: booking.id, ticketId: ticket.id };
}

function postReq(ticketId: string) {
  return new NextRequest(`http://localhost/api/admin/tickets/${ticketId}/refund`, {
    method: "POST",
    headers: { "content-type": "application/json" },
  });
}

describe("POST /api/admin/tickets/[ticketId]/refund", () => {
  it("returns 401 when not authenticated", async () => {
    vi.mocked(requireAdmin).mockResolvedValueOnce(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const { POST } = await import("@/app/api/admin/tickets/[ticketId]/refund/route");
    const res = await POST(postReq("any-id"), { params: { ticketId: "any-id" } });
    expect(res.status).toBe(401);
  });

  it("returns 404 for unknown ticketId", async () => {
    const fakeId = "00000000-0000-0000-0000-000000000000";
    const { POST } = await import("@/app/api/admin/tickets/[ticketId]/refund/route");
    const res = await POST(postReq(fakeId), { params: { ticketId: fakeId } });
    expect(res.status).toBe(404);
  });

  it("returns 409 when ticket is already voided", async () => {
    const { ticketId } = await seedRefundableBooking({ voided: true });
    const { POST } = await import("@/app/api/admin/tickets/[ticketId]/refund/route");
    const res = await POST(postReq(ticketId), { params: { ticketId } });
    expect(res.status).toBe(409);
  });

  it("returns 200, voids ticket, restores seat, and calls Stripe", async () => {
    const [tripBefore] = await testDb
      .select({ seatsRemaining: trips.seatsRemaining })
      .from(trips)
      .where(eq(trips.id, ctx.tripId));

    const { ticketId } = await seedRefundableBooking();

    const { POST } = await import("@/app/api/admin/tickets/[ticketId]/refund/route");
    const res = await POST(postReq(ticketId), { params: { ticketId } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.ticketId).toBe(ticketId);
    expect(body.refundedCents).toBe(10000);

    expect(body.refund).toBe("sent");
    // The refund was recorded before it was sent; its id is the idempotency
    // key and travels in the refund's metadata (row 10).
    const [command] = await testDb
      .select()
      .from(stripeCommands)
      .where(and(eq(stripeCommands.kind, "refund"), eq(stripeCommands.amountCents, 10000)))
      .orderBy(desc(stripeCommands.createdAt))
      .limit(1);
    expect(command).toMatchObject({ status: "sent", stripeObjectId: "re_test_mock", reason: "admin_ticket_refund" });
    expect(stripe.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({
        payment_intent: expect.stringContaining("pi_test_"),
        amount: 10000,
        metadata: expect.objectContaining({ command_id: command.id, ticketId }),
      }),
      { idempotencyKey: command.id },
    );
    // Who did it, in the database and on Stripe (row 12).
    expect(vi.mocked(stripe.refunds.create).mock.calls.at(-1)![0]!.metadata).toMatchObject({
      actor_kind: "staff",
      actor_id: ctx.staffId,
    });
    const [audit] = await auditRowsFor("tickets", ticketId);
    expect(audit).toMatchObject({
      operatorId: ctx.operatorId,
      actorKind: "staff",
      actorId: ctx.staffId,
      action: "ticket.refund",
      requestId: "test-request",
      before: { status: "live" },
    });
    expect(audit.after).toMatchObject({ status: "refunded", refundCents: 10000 });
    const [queued] = await auditRowsFor("stripe_commands", command.id);
    expect(queued).toMatchObject({ action: "refund.queue", actorKind: "staff", actorId: ctx.staffId });
    expect(queued.after).toMatchObject({ amountCents: 10000, reason: "admin_ticket_refund" });

    const [updatedTicket] = await testDb
      .select({ voided: tickets.voided })
      .from(tickets)
      .where(eq(tickets.id, ticketId));
    expect(updatedTicket.voided).toBe(true);

    const [tripAfter] = await testDb
      .select({ seatsRemaining: trips.seatsRemaining })
      .from(trips)
      .where(eq(trips.id, ctx.tripId));
    expect(tripAfter.seatsRemaining).toBe(tripBefore.seatsRemaining + 1);
  });

  it("refunds the fare only when a booking fee was added on top, and the platform keeps its $1.50 (row 36)", async () => {
    const earned = async () => {
      const { GET } = await import("@/app/api/admin/revenue/route");
      const res = await GET(new NextRequest("http://localhost/api/admin/revenue?from=2000-01-01&to=2099-12-31"));
      return (await res.json()).totals.earnedCents as number;
    };
    const earnedBefore = await earned();
    // $100 fare + $4.53 booking fee: $1.50 platform fee + $3.03 card processing.
    const { ticketId } = await seedRefundableBooking({ bookingFeeCents: 453 });
    vi.mocked(stripe.applicationFees.createRefund).mockClear();

    const { POST } = await import("@/app/api/admin/tickets/[ticketId]/refund/route");
    const res = await POST(postReq(ticketId), { params: { ticketId } });
    expect(res.status).toBe(200);
    expect((await res.json()).refundedCents).toBe(10000);
    const params = vi.mocked(stripe.refunds.create).mock.lastCall![0]!;
    expect(params).toMatchObject({ amount: 10000, metadata: expect.objectContaining({ ticketId }) });
    expect(params.refund_application_fee).toBeFalsy();
    expect(stripe.applicationFees.createRefund).not.toHaveBeenCalled();

    const [row] = await testDb.select().from(tickets).where(eq(tickets.id, ticketId));
    expect(row).toMatchObject({ status: "refunded", feeStatus: "earned" });
    const [audit] = await auditRowsFor("tickets", ticketId);
    expect(audit.after).toMatchObject({ refundCents: 10000, feeKept: true });
    // The kept fee is platform revenue.
    expect(await earned()).toBe(earnedBefore + 150);
  });

  it("refunds the ticket and queues the money when Stripe is unreachable", async () => {
    vi.mocked(stripe.refunds.create).mockRejectedValueOnce(
      Object.assign(new Error("connection reset"), { type: "StripeConnectionError" }),
    );
    const { ticketId } = await seedRefundableBooking();

    const { POST } = await import("@/app/api/admin/tickets/[ticketId]/refund/route");
    const res = await POST(postReq(ticketId), { params: { ticketId } });
    expect(res.status).toBe(200);
    expect((await res.json()).refund).toBe("queued");

    const [t] = await testDb.select({ status: tickets.status }).from(tickets).where(eq(tickets.id, ticketId));
    expect(t.status).toBe("refunded");
    const [command] = await testDb
      .select()
      .from(stripeCommands)
      .where(eq(stripeCommands.reason, "admin_ticket_refund"))
      .orderBy(desc(stripeCommands.createdAt))
      .limit(1);
    expect(command).toMatchObject({ status: "pending", attempts: 1 });
    expect(command.lastError).toMatch(/connection reset/);
  });
});
