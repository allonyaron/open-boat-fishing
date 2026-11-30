import { and, eq } from "drizzle-orm";
import { bookingItems, bookings, payments, tickets } from "@openboat/db";
import { db } from "@/lib/db";
import { recordAudit } from "@/lib/audit";
import { giveBackSeatsForTickets } from "@/lib/inventory/seats";
import { queueFeeRefund, queueRefund } from "@/lib/payments/commands";
import type { RequestContext } from "@/lib/request-context";
import { moveTickets } from "@/lib/tickets/lifecycle";
import { isTicketLive } from "@/lib/tickets/status";

/**
 * What the office's refund of one ticket pays back: what the ticket paid and,
 * when a booking fee was added on top (row 36), its $1.50 platform fee part
 * but not the card-processing part, which Stripe keeps on a refund (decided,
 * user 2026-11-30: a refund the passenger asked for leaves the operator
 * whole; a trip the operator cancels refunds all of it). The refund dialog
 * shows this same figure.
 */
export function officeRefundCents(ticket: { priceCents: number; bookingFeeCents: number; feeAmountCents: number }): number {
  return ticket.priceCents + Math.min(ticket.bookingFeeCents, ticket.feeAmountCents);
}

export type RefundTicketResult =
  | { kind: "not_found" }
  | { kind: "unpaid" }
  | { kind: "already_refunded" }
  | { kind: "not_refundable" }
  | { kind: "refunded"; refundedCents: number; commandIds: string[] };

/**
 * The office's per-ticket refund: the ticket is refunded, its seat comes
 * back and the refund is queued in one transaction, with who did it (row 12).
 * Refunds officeRefundCents: what the ticket paid (net of any group
 * discount; P2-2, not its list price) plus $1.50 of any booking fee, on the
 * operator's account (row 32).
 * The ticket's platform fee is refunded exactly, from the platform, by the
 * fee's id or, until the payment has it, by its charge.
 * The caller sends the queued commands after this returns.
 */
export async function refundTicket(
  ctx: RequestContext,
  input: { operatorId: string; ticketId: string },
): Promise<RefundTicketResult> {
  const { operatorId, ticketId } = input;
  const [row] = await db
    .select({ ticket: tickets, booking: bookings, payment: payments })
    .from(tickets)
    .innerJoin(bookingItems, eq(tickets.bookingItemId, bookingItems.id))
    .innerJoin(bookings, eq(tickets.bookingId, bookings.id))
    .innerJoin(payments, eq(payments.bookingId, bookings.id))
    .where(and(eq(tickets.id, ticketId), eq(tickets.operatorId, operatorId)));
  if (!row) return { kind: "not_found" };

  const { ticket, booking, payment } = row;
  if (!isTicketLive(ticket)) return { kind: ticket.status === "held" ? "unpaid" : "already_refunded" };
  if (booking.status !== "confirmed" || !booking.stripePaymentIntentId) return { kind: "not_refundable" };

  const feeOrChargeId = payment.applicationFeeId ?? payment.stripeChargeId;
  const hasExactFee = !!feeOrChargeId;
  const paymentIntentId = booking.stripePaymentIntentId;
  const refundCents = officeRefundCents(ticket);

  // The refund is recorded before Stripe is asked, so it can't be lost or
  // sent twice (row 10). The move is conditional, so a second submit queues
  // nothing.
  const commandIds = await db.transaction(async (tx) => {
    const moved = await moveTickets(tx, { operatorId, ticketIds: [ticketId] }, "live", "refunded");
    if (moved.length === 0) return null;
    await giveBackSeatsForTickets(tx, operatorId, moved, "refund");

    const ids = [
      await queueRefund(tx, {
        ctx,
        operatorId,
        bookingId: booking.id,
        paymentIntentId,
        stripeAccount: booking.stripeAccountId,
        amountCents: refundCents,
        reason: "admin_ticket_refund",
        refundApplicationFee: !hasExactFee,
        metadata: { ticketId },
      }),
    ];
    if (hasExactFee) {
      ids.push(
        await queueFeeRefund(tx, {
          ctx,
          operatorId,
          bookingId: booking.id,
          feeOrChargeId: feeOrChargeId!,
          amountCents: ticket.feeAmountCents,
          reason: "admin_ticket_refund",
          metadata: { ticketId },
        }),
      );
    }
    await recordAudit(tx, ctx, {
      operatorId,
      action: "ticket.refund",
      targetTable: "tickets",
      targetId: ticketId,
      before: { status: "live" },
      after: { status: "refunded", refundCents, bookingId: booking.id, commandIds: ids },
    });
    return ids;
  });
  if (!commandIds) return { kind: "already_refunded" };
  return { kind: "refunded", refundedCents: refundCents, commandIds };
}
