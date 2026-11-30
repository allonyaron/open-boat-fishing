import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { seedOperator, cleanupOperator, seedBooking, testDb, adminAuth, auditRowsFor } from "../db-helpers";
import type { SeedResult } from "../db-helpers";
import { trips, tickets, bookingItems, capacityChanges } from "@openboat/db";
import { eq, and, inArray, sql, desc } from "drizzle-orm";

vi.mock("@/lib/session", () => ({
  requireAdmin: vi.fn(),
}));

import { requireAdmin } from "@/lib/session";

let ctx: SeedResult;
let cancelledTripId: string;

beforeAll(async () => {
  ctx = await seedOperator();

  const [ct] = await testDb
    .insert(trips)
    .values({
      operatorId: ctx.operatorId,
      scheduleId: ctx.scheduleId,
      vesselId: ctx.vesselId,
      productId: ctx.productId,
      departureDate: "2099-12-31",
      startTime: new Date("2099-12-31T07:00:00Z"),
      endTime: new Date("2099-12-31T15:00:00Z"),
      capacity: 20,
      seatsRemaining: 0,
      status: "cancelled",
    })
    .returning({ id: trips.id });
  cancelledTripId = ct.id;
});

afterAll(async () => {
  await cleanupOperator(ctx.operatorId);
});

function adminSession() {
  return adminAuth(ctx);
}

function unauthorized() {
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

beforeEach(() => {
  vi.mocked(requireAdmin).mockResolvedValue(adminSession() as any);
});

function getReq(path: string) {
  return new NextRequest(`http://localhost${path}`);
}

function patchReq(path: string, body: object) {
  return new NextRequest(`http://localhost${path}`, {
    method: "PATCH",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

function postReq(path: string, body: object) {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

describe("GET /api/admin/trips", () => {
  it("returns 401 when not authenticated", async () => {
    vi.mocked(requireAdmin).mockResolvedValueOnce(unauthorized());
    const { GET } = await import("@/app/api/admin/trips/route");
    const res = await GET(getReq("/api/admin/trips"));
    expect(res.status).toBe(401);
  });

  it("returns 200 with an array of trips", async () => {
    const { GET } = await import("@/app/api/admin/trips/route");
    const res = await GET(getReq(`/api/admin/trips?from=2000-01-01`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
    const trip = body.find((t: { id: string }) => t.id === ctx.tripId);
    expect(trip).toBeDefined();
    expect(trip).toMatchObject({ id: ctx.tripId, status: "scheduled" });
    expect(trip.vessel).toBeDefined();
    expect(trip.product).toBeDefined();
  });

  it("respects the optional to bound, excluding trips after it", async () => {
    const { GET } = await import("@/app/api/admin/trips/route");
    const res = await GET(getReq(`/api/admin/trips?from=2000-01-01&to=2050-01-01`));
    expect(res.status).toBe(200);
    const body = await res.json();
    const inRange = body.find((t: { id: string }) => t.id === ctx.tripId);
    expect(inRange).toBeDefined();
    const outOfRange = body.find((t: { id: string }) => t.id === cancelledTripId); // seeded at 2099-12-31
    expect(outOfRange).toBeUndefined();
  });
});

describe("POST /api/admin/trips — Add a departure", () => {
  const validBody = {
    productId: "",
    departureDate: "2098-06-15",
    departureTime: "07:00",
    returnTime: "12:00",
    capacity: 30,
  };

  beforeAll(() => {
    validBody.productId = ctx.productId;
  });

  it("returns 401 when not authenticated", async () => {
    vi.mocked(requireAdmin).mockResolvedValueOnce(unauthorized());
    const { POST } = await import("@/app/api/admin/trips/route");
    const res = await POST(postReq("/api/admin/trips", validBody));
    expect(res.status).toBe(401);
  });

  it("returns 400 for a malformed departureDate", async () => {
    const { POST } = await import("@/app/api/admin/trips/route");
    const res = await POST(postReq("/api/admin/trips", { ...validBody, departureDate: "not-a-date" }));
    expect(res.status).toBe(400);
  });

  it("returns 400 for a non-positive capacity", async () => {
    const { POST } = await import("@/app/api/admin/trips/route");
    const res = await POST(postReq("/api/admin/trips", { ...validBody, capacity: 0 }));
    expect(res.status).toBe(400);
  });

  it("returns 404 for a product belonging to another operator", async () => {
    const { POST } = await import("@/app/api/admin/trips/route");
    const res = await POST(
      postReq("/api/admin/trips", { ...validBody, productId: "00000000-0000-0000-0000-000000000000" }),
    );
    expect(res.status).toBe(404);
  });

  it("returns 201 and creates a trip with scheduleId null", async () => {
    const { POST } = await import("@/app/api/admin/trips/route");
    const res = await POST(postReq("/api/admin/trips", validBody));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.scheduleId).toBeNull();
    expect(body.capacity).toBe(30);
    expect(body.seatsRemaining).toBe(30);
    expect(body.departureDate).toBe("2098-06-15");

    const [audit] = await auditRowsFor("trips", body.id);
    expect(audit).toMatchObject({ action: "trip.create", actorId: ctx.staffId, after: { capacity: 30, departureDate: "2098-06-15" } });
  });

  it("computes an overnight endTime when returnTime is earlier than departureTime", async () => {
    const { POST } = await import("@/app/api/admin/trips/route");
    const res = await POST(
      postReq("/api/admin/trips", {
        ...validBody,
        departureDate: "2098-06-16",
        departureTime: "20:00",
        returnTime: "01:00",
      }),
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    const [row] = await testDb.select({ endTime: trips.endTime }).from(trips).where(eq(trips.id, body.id));
    expect(row.endTime.toISOString().slice(0, 10)).toBe("2098-06-17");
  });

  it("interprets departureTime as Eastern time, not literal UTC", async () => {
    // Typed times are ET wall-clock per the "Everything is Eastern time"
    // invariant — the stored UTC instant must convert back to the same
    // clock time in America/New_York, not the raw digits taken as UTC.
    const { POST } = await import("@/app/api/admin/trips/route");
    const res = await POST(
      postReq("/api/admin/trips", { ...validBody, departureDate: "2098-06-20", departureTime: "19:00" }),
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    const [row] = await testDb.select({ startTime: trips.startTime }).from(trips).where(eq(trips.id, body.id));
    const etHour = new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      hour12: false,
      timeZone: "America/New_York",
    }).format(row.startTime);
    expect(etHour).toBe("19");
  });
});

describe("GET /api/admin/trips/[tripId]", () => {
  it("returns 401 when not authenticated", async () => {
    vi.mocked(requireAdmin).mockResolvedValueOnce(unauthorized());
    const { GET } = await import("@/app/api/admin/trips/[tripId]/route");
    const res = await GET(getReq(`/api/admin/trips/${ctx.tripId}`), { params: { tripId: ctx.tripId } });
    expect(res.status).toBe(401);
  });

  it("returns 404 for unknown tripId", async () => {
    const { GET } = await import("@/app/api/admin/trips/[tripId]/route");
    const res = await GET(getReq("/api/admin/trips/00000000-0000-0000-0000-000000000000"), {
      params: { tripId: "00000000-0000-0000-0000-000000000000" },
    });
    expect(res.status).toBe(404);
  });

  it("returns 200 with trip and bookings array", async () => {
    const { GET } = await import("@/app/api/admin/trips/[tripId]/route");
    const res = await GET(getReq(`/api/admin/trips/${ctx.tripId}`), { params: { tripId: ctx.tripId } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.trip).toMatchObject({ id: ctx.tripId });
    expect(Array.isArray(body.bookings)).toBe(true);
  });
  it("says what refunding each ticket pays back: its price, plus $1.50 of a booking fee added on top (row 36)", async () => {
    const { bookingId } = await seedBooking(ctx, { status: "confirmed" });
    await testDb.update(tickets).set({ bookingFeeCents: 453 }).where(eq(tickets.bookingId, bookingId));
    const { GET } = await import("@/app/api/admin/trips/[tripId]/route");
    const body = await (await GET(getReq(`/api/admin/trips/${ctx.tripId}`), { params: { tripId: ctx.tripId } })).json();
    const ticket = body.bookings.find((b: { id: string }) => b.id === bookingId).tickets[0];
    expect(ticket.refundCents).toBe(ticket.priceCents + 150);
  });
});

describe("PATCH /api/admin/trips/[tripId] — capacity", () => {
  it("returns 401 when not authenticated", async () => {
    vi.mocked(requireAdmin).mockResolvedValueOnce(unauthorized());
    const { PATCH } = await import("@/app/api/admin/trips/[tripId]/route");
    const res = await PATCH(patchReq(`/api/admin/trips/${ctx.tripId}`, { capacity: 25 }), {
      params: { tripId: ctx.tripId },
    });
    expect(res.status).toBe(401);
  });

  it("returns 400 for non-integer capacity", async () => {
    const { PATCH } = await import("@/app/api/admin/trips/[tripId]/route");
    const res = await PATCH(patchReq(`/api/admin/trips/${ctx.tripId}`, { capacity: "bad" }), {
      params: { tripId: ctx.tripId },
    });
    expect(res.status).toBe(400);
  });

  it("returns 409 for a cancelled trip", async () => {
    const { PATCH } = await import("@/app/api/admin/trips/[tripId]/route");
    const res = await PATCH(patchReq(`/api/admin/trips/${cancelledTripId}`, { capacity: 25 }), {
      params: { tripId: cancelledTripId },
    });
    expect(res.status).toBe(409);
  });

  it("returns 422 when capacity is below tickets sold", async () => {
    // Seed 2 tickets so sold=2; then set capacity=1 to trigger the floor check.
    // (capacity=0 would be rejected as invalid before reaching the sold check.)
    await seedBooking(ctx, { status: "pending" });
    await seedBooking(ctx, { status: "pending" });

    const { PATCH } = await import("@/app/api/admin/trips/[tripId]/route");
    const res = await PATCH(patchReq(`/api/admin/trips/${ctx.tripId}`, { capacity: 1 }), {
      params: { tripId: ctx.tripId },
    });
    expect(res.status).toBe(422);
  });

  it("returns 200, sets seatsRemaining to capacity minus seats taken, and writes a ledger row", async () => {
    const [before] = await testDb
      .select({ capacity: trips.capacity, seatsRemaining: trips.seatsRemaining })
      .from(trips)
      .where(eq(trips.id, ctx.tripId));
    const [{ taken }] = await testDb
      .select({ taken: sql<number>`cast(count(*) as int)` })
      .from(tickets)
      .innerJoin(bookingItems, eq(tickets.bookingItemId, bookingItems.id))
      .where(and(eq(bookingItems.tripId, ctx.tripId), inArray(tickets.status, ["held", "live", "disputed"])));

    const newCapacity = before.capacity + 5;
    const { PATCH } = await import("@/app/api/admin/trips/[tripId]/route");
    const res = await PATCH(patchReq(`/api/admin/trips/${ctx.tripId}`, { capacity: newCapacity }), {
      params: { tripId: ctx.tripId },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.capacity).toBe(newCapacity);
    // A capacity edit is a recount by construction (AR-7): the seeded tickets
    // never took seats, so this also corrects that drift.
    expect(body.seatsRemaining).toBe(newCapacity - taken);

    const [change] = await testDb
      .select()
      .from(capacityChanges)
      .where(and(eq(capacityChanges.tripId, ctx.tripId), eq(capacityChanges.reason, "capacity_edit")))
      .orderBy(desc(capacityChanges.changedAt))
      .limit(1);
    expect(change.previousCapacity).toBe(before.capacity);
    expect(change.newCapacity).toBe(newCapacity);
    expect(change.delta).toBe(newCapacity - taken - before.seatsRemaining);
    expect(change.seatsRemainingAfter).toBe(newCapacity - taken);
    expect(change.staffId).toBe(ctx.staffId);

    const audit = (await auditRowsFor("trips", ctx.tripId)).filter((r) => r.action === "trip.set_capacity").at(-1);
    expect(audit).toMatchObject({
      actorKind: "staff",
      actorId: ctx.staffId,
      before: { capacity: before.capacity, seatsRemaining: before.seatsRemaining },
      after: { capacity: newCapacity, seatsRemaining: newCapacity - taken },
    });
  });
});

describe("PATCH /api/admin/trips/[tripId] — online sales cutoff override (P2-1)", () => {
  async function patch(body: object) {
    const { PATCH } = await import("@/app/api/admin/trips/[tripId]/route");
    return PATCH(patchReq(`/api/admin/trips/${ctx.tripId}`, body), { params: { tripId: ctx.tripId } });
  }
  async function stored() {
    const [row] = await testDb
      .select({ capacity: trips.capacity, onlineCutoffMinutes: trips.onlineCutoffMinutes })
      .from(trips)
      .where(eq(trips.id, ctx.tripId));
    return row;
  }

  it("returns 400 when neither capacity nor onlineCutoffMinutes is sent", async () => {
    expect((await patch({})).status).toBe(400);
  });

  it("returns 400 for a negative or non-integer override", async () => {
    expect((await patch({ onlineCutoffMinutes: -5 })).status).toBe(400);
    expect((await patch({ onlineCutoffMinutes: 2.5 })).status).toBe(400);
    expect((await patch({ onlineCutoffMinutes: "" })).status).toBe(400);
  });

  it("records who changed the override, and only when it changed", async () => {
    const updates = async () =>
      (await auditRowsFor("trips", ctx.tripId)).filter((r) => r.action === "trip.update");
    await patch({ onlineCutoffMinutes: 45 });
    const n = (await updates()).length;
    await patch({ onlineCutoffMinutes: 90 });
    const rows = await updates();
    expect(rows).toHaveLength(n + 1);
    expect(rows.at(-1)).toMatchObject({
      actorId: ctx.staffId,
      before: { onlineCutoffMinutes: 45 },
      after: { onlineCutoffMinutes: 90 },
    });
    await patch({ onlineCutoffMinutes: 90 });
    expect(await updates()).toHaveLength(n + 1);
    await patch({ onlineCutoffMinutes: null });
  });

  it("sets the override alone without touching capacity", async () => {
    const before = await stored();
    const res = await patch({ onlineCutoffMinutes: 90 });
    expect(res.status).toBe(200);
    expect((await res.json()).onlineCutoffMinutes).toBe(90);
    expect(await stored()).toEqual({ capacity: before.capacity, onlineCutoffMinutes: 90 });
  });

  it("accepts 0 (sell until departure) as an override", async () => {
    expect((await patch({ onlineCutoffMinutes: 0 })).status).toBe(200);
    expect((await stored()).onlineCutoffMinutes).toBe(0);
  });

  it("clears the override with null", async () => {
    expect((await patch({ onlineCutoffMinutes: null })).status).toBe(200);
    expect((await stored()).onlineCutoffMinutes).toBeNull();
  });

  it("updates capacity and the override together", async () => {
    const before = await stored();
    const res = await patch({ capacity: before.capacity + 1, onlineCutoffMinutes: 45 });
    expect(res.status).toBe(200);
    expect(await stored()).toEqual({ capacity: before.capacity + 1, onlineCutoffMinutes: 45 });
  });
});
