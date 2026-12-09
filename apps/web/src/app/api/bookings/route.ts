import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { stripe } from "@/lib/stripe";
import { onAccount } from "@/lib/stripe-account";
import {
  vessels,
  products,
  trips,
  bookings,
  bookingItems,
  tickets,
  operators,
} from "@openboat/db";
import { and, eq, inArray } from "drizzle-orm";
import { randomBytes, randomUUID } from "crypto";
import { checkRateLimit, resetRateLimit, clientIp, tooManyRequests } from "@/lib/rate-limit";
import { getOperatorContext, getOperatorId } from "@/lib/operator";
import { cancelPendingBooking } from "@/lib/bookings/cancel";
import { customerContactSchema } from "@/lib/bookings/contact";
import { signHoldToken, verifyHoldToken } from "@/lib/bookings/hold-token";
import { reclaimExpiredHolds } from "@/lib/bookings/reclaim-expired-holds";
import { ALLOWED_PAYMENT_METHOD_TYPES } from "@/lib/payment-methods";
import { assertCartBookable, cartSchema, seatsByTrip } from "@/lib/bookings/cart";
import { loadPriceBook } from "@/lib/bookings/price-book";
import { priceCart } from "@/lib/bookings/price-cart";
import { isTicketLive } from "@/lib/tickets/status";
import { InventoryError, takeSeats } from "@/lib/inventory/seats";
import { z } from "zod";

const WALLET_WINDOW_MS = 15 * 60 * 1000;
const WALLET_MAX_ATTEMPTS = 5;
const MIN_RESPONSE_MS = 150; // floor prevents email-existence timing oracle

const BOOKING_RATE_WINDOW_MS = 15 * 60 * 1000;
const BOOKING_RATE_MAX = 20; // per IP per 15 min

const bookingBodySchema = customerContactSchema.extend({
  // The checkout's previous booking, which this one supersedes: the cart
  // changed, or its hold ran out. Released here, so a lost release call
  // can't leave it holding seats (P2-3).
  replaces: z.object({ bookingId: z.string().uuid(), holdToken: z.string().max(1000) }).nullish(),
  notes: z.string().max(500).nullish(),
  cart: cartSchema,
});

async function enforceMinDelay(startMs: number) {
  const elapsed = Date.now() - startMs;
  if (elapsed < MIN_RESPONSE_MS) {
    await new Promise((r) => setTimeout(r, MIN_RESPONSE_MS - elapsed));
  }
}

function confirmationCode() {
  return randomBytes(3).toString("hex").toUpperCase();
}

export async function POST(req: NextRequest) {
  const ip = clientIp(req);
  const opId = getOperatorId(req) ?? "unknown";
  const rl = await checkRateLimit(`booking-create:${opId}:${ip}`, BOOKING_RATE_MAX, BOOKING_RATE_WINDOW_MS);
  if (!rl.allowed) return tooManyRequests(rl.retryAfterSec);

  const rawBody = await req.json().catch(() => null);
  const parsed = bookingBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request", details: parsed.error.flatten().fieldErrors },
      { status: 400 },
    );
  }
  const { cart, customerName, customerEmail, customerPhone, notes, replaces } = parsed.data;

  const operator = await getOperatorContext(req);
  if (!operator) {
    return NextResponse.json({ error: "No operator configured" }, { status: 500 });
  }
  if (!operator.stripeAccountId) {
    return NextResponse.json({ error: "Stripe not configured for this operator" }, { status: 500 });
  }
  // The payment is a direct charge on the operator's own account (row 32).
  const stripeAccountId = operator.stripeAccountId;

  const tripIds = cart.map((c) => c.tripId);

  const seatRequestsByTrip = seatsByTrip(cart);

  // Expired holds on these trips give their seats back before we count seats,
  // so availability doesn't wait for the expiry cron (P2-3), and so does the
  // booking this one replaces. This commits on its own, before the booking
  // transaction below. A replaces entry without a valid hold token is ignored:
  // only the checkout that made a booking may release it.
  const replacing =
    replaces && verifyHoldToken(replaces.holdToken, replaces.bookingId, operator.id)
      ? replaces.bookingId
      : undefined;
  const { replacedPaid } = await reclaimExpiredHolds(operator.id, tripIds, { replacing });
  if (replacedPaid) {
    return NextResponse.json(
      { error: "Your earlier payment for these seats went through.", code: "replaced_booking_paid" },
      { status: 409 },
    );
  }

  // All seat-sensitive work runs in one transaction. FOR UPDATE on trip rows
  // serializes concurrent bookings — the second request waits here until the
  // first commits, then reads the already-decremented seat count.
  let booking: typeof bookings.$inferSelect;
  let totalCents: number;
  let ticketCount: number;
  let groupDiscountCents: number;
  let bookingFeeCents: number;
  let holdExpiresAt: Date;

  try {
    ({ booking, totalCents, ticketCount, groupDiscountCents, bookingFeeCents, holdExpiresAt } = await db.transaction(
      async (tx) => {
        // Locked in id order, so concurrent multi-trip carts can't deadlock.
        const tripRows = await tx
          .select()
          .from(trips)
          .where(and(inArray(trips.id, tripIds), eq(trips.operatorId, operator.id)))
          .orderBy(trips.id)
          .for("update");

        // One clock for every check in this request, read after the locks are held.
        const now = new Date();
        assertCartBookable(cart, tripRows, operator.onlineCutoffMinutes, now);

        const priced = priceCart(cart, tripRows, await loadPriceBook(operator.id, tripRows, tx), operator);
        // totalCents is the fares plus any booking fee (row 36): the amount charged.
        const { totalCents, ticketCount, feeCents: platformFeeCents, bookingFeeCents } = priced;
        const groupDiscountCents = priced.discountCents;

        // Hold window: 10 min when any trip is near-full (<4 seats or <15% capacity),
        // 60 min otherwise (long enough that no countdown is shown).
        const nearFull = tripRows.some((trip) => {
          const requested = seatRequestsByTrip[trip.id] ?? 0;
          const afterDecrement = (trip.seatsRemaining ?? 0) - requested;
          return afterDecrement < 4 || afterDecrement / trip.capacity < 0.15;
        });
        const holdMinutes = nearFull ? 10 : 60;
        // A booking started before the cutoff may finish paying, but never after
        // the boat leaves: cap the hold at the cart's earliest departure.
        const earliestDepartureMs = Math.min(...tripRows.map((t) => t.startTime.getTime()));
        const holdExpiresAt = new Date(
          Math.min(now.getTime() + holdMinutes * 60 * 1000, earliestDepartureMs),
        );

        const [booking] = await tx
          .insert(bookings)
          .values({
            operatorId: operator.id,
            confirmationCode: confirmationCode(),
            status: "pending",
            totalCents,
            platformFeeCents,
            groupDiscountCents,
            bookingFeeCents,
            stripeAccountId,
            customerName: customerName ?? null,
            customerEmail,
            customerPhone,
            notes: notes ?? null,
            termsVersion: operator.termsUrl ?? "unversioned",
            termsAcceptedAt: new Date(),
            holdExpiresAt,
          })
          .returning();

        // Take the seats now, while we hold the row locks. assertCartBookable
        // already checked them; the inventory module refuses rather than
        // going negative if anything changed in between.
        for (const tripId of Object.keys(seatRequestsByTrip).sort()) {
          await takeSeats(tx, {
            operatorId: operator.id,
            tripId,
            seats: seatRequestsByTrip[tripId],
            bookingId: booking.id,
          });
        }

        for (const line of priced.lines) {
          const [bookingItem] = await tx
            .insert(bookingItems)
            .values({
              bookingId: booking.id,
              tripId: line.tripId,
              operatorId: operator.id,
              subtotalCents: line.netCents,
            })
            .returning();

          // priceCents is what this ticket's fare came to (a refund pays it
          // back); listPriceCents is the fare shown; bookingFeeCents is its
          // share of any booking fee.
          const ticketValues = line.tickets.map((t) => {
            const id = randomUUID();
            return {
              id,
              bookingItemId: bookingItem.id,
              bookingId: booking.id,
              operatorId: operator.id,
              ticketType: t.ticketType as (typeof tickets.$inferInsert)["ticketType"],
              priceCents: t.netCents,
              listPriceCents: t.listCents,
              feeAmountCents: t.feeCents,
              bookingFeeCents: t.bookingFeeCents,
              feeStatus: "held" as const,
              // Takes the seat but can't board until payment_intent.succeeded
              // makes it live (lib/tickets).
              status: "held" as const,
              qrPayload: id,
            };
          });

          if (ticketValues.length > 0) {
            await tx.insert(tickets).values(ticketValues);
          }
        }

        return { booking, totalCents, ticketCount, groupDiscountCents, bookingFeeCents, holdExpiresAt };
      },
    ));
  } catch (err: unknown) {
    const status = err instanceof InventoryError ? err.httpStatus : (err as { httpStatus?: number }).httpStatus;
    if (status) {
      return NextResponse.json({ error: (err as Error).message }, { status });
    }
    throw err;
  }

  // Stripe PI creation is outside the transaction. If it fails, restore seats
  // and cancel the booking so no ghost holds accumulate.
  let paymentIntent;
  try {
    // A direct charge (row 32): made on the operator's account, which pays
    // Stripe's fee; the platform's application fee is exactly the tickets' fees.
    paymentIntent = await stripe.paymentIntents.create(
      {
        amount: totalCents,
        currency: "usd",
        // Pinned so Dashboard settings can't enable a delayed-settlement method (P2-5).
        payment_method_types: [...ALLOWED_PAYMENT_METHOD_TYPES],
        application_fee_amount: booking.platformFeeCents,
        metadata: {
          bookingId: booking.id,
          operatorId: operator.id,
          confirmationCode: booking.confirmationCode,
        },
      },
      onAccount(stripeAccountId),
    );
  } catch (err) {
    await cancelPendingBooking(booking.id);
    console.error("Stripe PaymentIntent creation failed, booking cancelled:", err);
    return NextResponse.json({ error: "Payment service unavailable" }, { status: 502 });
  }

  await db
    .update(bookings)
    .set({ stripePaymentIntentId: paymentIntent.id })
    .where(eq(bookings.id, booking.id));

  return NextResponse.json({
    clientSecret: paymentIntent.client_secret,
    // Stripe.js and the PaymentSheet must load on this account to find the PI.
    stripeAccountId,
    bookingId: booking.id,
    confirmationCode: booking.confirmationCode,
    totalCents,
    ticketCount,
    groupDiscountCents,
    bookingFeeCents,
    holdExpiresAt: holdExpiresAt.toISOString(),
    // Required by extend-hold, contact and release on this booking. Timed from
    // this request's clock, not booking.createdAt: that column has no time
    // zone, so a database not set to UTC hands it back shifted.
    holdToken: signHoldToken({ bookingId: booking.id, operatorId: operator.id }, new Date()),
  });
}

// GET /api/bookings?email=<email>&code=<confirmationCode>
// Requires both params — code alone is guessable (16.7M combos); the pair is not.
// Returns only confirmed bookings with full trip/vessel/product detail for the
// mobile SQLite wallet cache.
export async function GET(req: NextRequest) {
  const start = Date.now();

  const { searchParams } = new URL(req.url);
  const email = searchParams.get("email")?.toLowerCase().trim();
  const code = searchParams.get("code")?.toUpperCase().trim();

  if (!email || !code) {
    return NextResponse.json({ error: "Missing email or code" }, { status: 400 });
  }

  const opId = getOperatorId(req) ?? "unknown";
  const emailKey = `wallet-lookup:${opId}:email:${email}`;
  const ipKey = `wallet-lookup:${opId}:ip:${clientIp(req)}`;

  const [emailCheck, ipCheck] = await Promise.all([
    checkRateLimit(emailKey, WALLET_MAX_ATTEMPTS, WALLET_WINDOW_MS),
    checkRateLimit(ipKey, WALLET_MAX_ATTEMPTS, WALLET_WINDOW_MS),
  ]);

  if (!emailCheck.allowed || !ipCheck.allowed) {
    const retryAfterSec = Math.max(emailCheck.retryAfterSec, ipCheck.retryAfterSec);
    await enforceMinDelay(start);
    return NextResponse.json(
      { error: "Too many attempts. Try again later." },
      { status: 429, headers: { "Retry-After": String(retryAfterSec) } },
    );
  }

  const operatorId = getOperatorId(req);
  if (!operatorId) {
    await enforceMinDelay(start);
    return NextResponse.json({ error: "Booking not found" }, { status: 404 });
  }

  const [booking] = await db
    .select()
    .from(bookings)
    .where(
      and(
        eq(bookings.operatorId, operatorId),
        eq(bookings.customerEmail, email),
        eq(bookings.confirmationCode, code),
        eq(bookings.status, "confirmed"),
      ),
    );

  if (!booking) {
    await enforceMinDelay(start);
    return NextResponse.json({ error: "Booking not found" }, { status: 404 });
  }

  // Reset only the email bucket on success so a valid pair can't exhaust the IP budget for others.
  await resetRateLimit(emailKey);

  const itemRows = await db
    .select()
    .from(bookingItems)
    .where(eq(bookingItems.bookingId, booking.id));

  const tripIds = itemRows.map((i) => i.tripId);

  const [ticketRows, tripRows] = await Promise.all([
    db
      .select()
      .from(tickets)
      .where(and(eq(tickets.bookingId, booking.id), eq(tickets.operatorId, operatorId))),
    tripIds.length > 0
      ? db.select().from(trips).where(inArray(trips.id, tripIds))
      : Promise.resolve([] as (typeof trips.$inferSelect)[]),
  ]);

  const vesselIds = [...new Set(tripRows.map((t) => t.vesselId))];
  const productIds = [...new Set(tripRows.map((t) => t.productId))];

  const [vesselRows, productRows, [operatorRow]] = await Promise.all([
    vesselIds.length > 0
      ? db.select().from(vessels).where(inArray(vessels.id, vesselIds))
      : Promise.resolve([] as (typeof vessels.$inferSelect)[]),
    productIds.length > 0
      ? db.select().from(products).where(inArray(products.id, productIds))
      : Promise.resolve([] as (typeof products.$inferSelect)[]),
    db
      .select({
        dockAddress: operators.dockAddress,
        dockMapsUrl: operators.dockMapsUrl,
        arriveMinutesBefore: operators.arriveMinutesBefore,
      })
      .from(operators)
      .where(eq(operators.id, operatorId)),
  ]);

  const items = itemRows.map((item) => {
    const trip = tripRows.find((t) => t.id === item.tripId)!;
    const vessel = vesselRows.find((v) => v.id === trip.vesselId)!;
    const product = productRows.find((p) => p.id === trip.productId)!;
    const itemTickets = ticketRows.filter((t) => t.bookingItemId === item.id);

    return {
      id: item.id,
      tripId: item.tripId,
      subtotalCents: item.subtotalCents,
      trip: {
        id: trip.id,
        startTime: trip.startTime,
        endTime: trip.endTime,
        departureDate: trip.departureDate,
        boardingTime: trip.boardingTime,
        status: trip.status,
        vessel: {
          id: vessel.id,
          name: vessel.name,
          color: vessel.color,
        },
        product: {
          id: product.id,
          displayName: product.displayName,
          category: product.category,
          whatToBring: product.whatToBring,
        },
      },
      tickets: itemTickets.map((t) => ({
        id: t.id,
        ticketType: t.ticketType,
        // What the ticket paid (its share of the charge) and its fare.
        priceCents: t.priceCents,
        listPriceCents: t.listPriceCents ?? t.priceCents,
        feeAmountCents: t.feeAmountCents,
        qrPayload: t.qrPayload,
        status: t.status,
        // Installed apps read only `voided`: anything that can't board must
        // read as voided.
        voided: !isTicketLive(t),
      })),
    };
  });

  return NextResponse.json({
    id: booking.id,
    confirmationCode: booking.confirmationCode,
    customerName: booking.customerName,
    customerEmail: booking.customerEmail,
    customerPhone: booking.customerPhone,
    notes: booking.notes,
    totalCents: booking.totalCents,
    groupDiscountCents: booking.groupDiscountCents,
    createdAt: booking.createdAt,
    operator: operatorRow ?? null,
    items,
  });
}
