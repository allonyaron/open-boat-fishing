import {
  pgTable,
  pgEnum,
  uuid,
  text,
  integer,
  boolean,
  timestamp,
  time,
  date,
  jsonb,
  unique,
  index,
  check,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";

// ─── Enums ────────────────────────────────────────────────────────────────────

export const staffRoleEnum = pgEnum("staff_role", ["admin", "mate"]);
export const dayOfWeekEnum = pgEnum("day_of_week", [
  "mon", "tue", "wed", "thu", "fri", "sat", "sun",
]);
export const bookingStatusEnum = pgEnum("booking_status", [
  "pending",    // payment not yet confirmed
  "confirmed",  // payment_intent.succeeded received
  "cancelled",  // refunded or admin-cancelled
]);
export const ticketTypeEnum = pgEnum("ticket_type", [
  "adult", "child", "senior",
]);
// Set only through apps/web/src/lib/tickets. Only `live` boards, counts as
// sold and earns the platform fee.
export const ticketStatusEnum = pgEnum("ticket_status", [
  "held",      // booking awaiting payment; the seat is taken, nothing else
  "live",      // payment_intent.succeeded received
  "refunded",  // money returned (office refund, trip cancel, Dashboard refund)
  "voided",    // never paid: the hold expired or was released, or the trip was cancelled first
  "disputed",  // chargeback opened
]);
export const checkInMethodEnum = pgEnum("check_in_method", [
  "qr", "name_search", "manual",
]);
export const tripStatusEnum = pgEnum("trip_status", [
  "scheduled",          // future trip, bookable
  "pending_settlement", // departure passed; waiting out the grace window
  "sailed",             // grace window cleared; fees earned
  "cancelled",          // captain cancelled; fees reversed
]);
export const feeStatusEnum = pgEnum("fee_status", ["held", "earned", "reversed"]);
export const feeBearerEnum = pgEnum("fee_bearer", ["passenger", "operator"]);
export const feeDisplayEnum = pgEnum("fee_display", ["itemized", "folded"]);

// ─── Operators ─────────────────────────────────────────────────────────────────
// One row per fishing boat business. In production each deployment has exactly
// one row — the client that owns this deployment.

export const operators = pgTable("operators", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  stripeAccountId: text("stripe_account_id"),        // Stripe Connect account
  stripeOnboardingComplete: boolean("stripe_onboarding_complete").notNull().default(false),
  emailFrom: text("email_from").notNull(),            // e.g. office@youroperator.com
  emailDomain: text("email_domain").notNull(),        // e.g. youroperator.com
  twilioFromNumber: text("twilio_from_number"),
  termsUrl: text("terms_url"),
  phone: text("phone"),
  dockAddress: text("dock_address"),
  dockMapsUrl: text("dock_maps_url"),
  arriveMinutesBefore: integer("arrive_minutes_before"), // null = no arrive-early note shown
  feeBearer: feeBearerEnum("fee_bearer").notNull().default("passenger"),
  feeDisplay: feeDisplayEnum("fee_display").notNull().default("itemized"),
  // true: the fare includes the platform fee and card processing (the operator
  // pays them). false: checkout adds one booking fee that covers both, so the
  // operator keeps the full fare (row 36). Replaces feeBearer / feeDisplay.
  feesIncluded: boolean("fees_included").notNull().default(true),
  cancelWindowHrs: integer("cancel_window_hrs").notNull().default(48),
  settleGraceHrs: integer("settle_grace_hrs").notNull().default(48),
  // Online sales stop this many minutes before departure. A trip can override
  // it with trips.online_cutoff_minutes. 0 = sales run right up to departure.
  onlineCutoffMinutes: integer("online_cutoff_minutes").notNull().default(30),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  check("operators_online_cutoff_minutes_check", sql`${t.onlineCutoffMinutes} >= 0`),
]);

// ─── Vessels ──────────────────────────────────────────────────────────────────

export const vessels = pgTable("vessels", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  color: text("color").notNull(),                    // hex, e.g. "#1D4ED8"
  code: text("code"),                                // short display code, e.g. "LLX"
  capacity: integer("capacity").notNull(),
  certificateCapacity: integer("certificate_capacity"),   // legal max; null = not configured
  description: text("description"),
  active: boolean("active").notNull().default(true),
  // Group discount: null = disabled. When a single booking has >= threshold
  // tickets on this vessel, groupDiscountPct% is deducted from those tickets.
  groupDiscountThreshold: integer("group_discount_threshold"),
  groupDiscountPct: integer("group_discount_pct"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  unique().on(t.operatorId, t.slug),
]);

// ─── Products ─────────────────────────────────────────────────────────────────
// Trip type per vessel (e.g. "Sea Bass Fishing Express" on Blue Wave Express).
// category = fish species label ("Sea Bass"), displayName = full name shown in UI.

export const products = pgTable("products", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  vesselId: uuid("vessel_id").notNull().references(() => vessels.id),
  category: text("category").notNull(),              // "Sea Bass", "Fluke", "Night Stripers"
  displayName: text("display_name").notNull(),       // "Sea Bass Fishing Express"
  description: text("description"),
  imageUrl: text("image_url"),
  whatToBring: text("what_to_bring").array().notNull().default([]),
  showRemaining: boolean("show_remaining").notNull().default(false),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// ─── Product Prices ───────────────────────────────────────────────────────────
// Per-ticket-type pricing within a product. Adult, Child, Senior each get a row.

export const productPrices = pgTable("product_prices", {
  id: uuid("id").primaryKey().defaultRandom(),
  productId: uuid("product_id").notNull().references(() => products.id),
  ticketType: ticketTypeEnum("ticket_type").notNull(),
  priceCents: integer("price_cents").notNull(),       // e.g. 6800 = $68.00
  active: boolean("active").notNull().default(true),
}, (t) => [
  unique().on(t.productId, t.ticketType),
]);

// ─── Schedules ────────────────────────────────────────────────────────────────
// Recurring patterns. Trips are materialized from these on save.

export const schedules = pgTable("schedules", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  productId: uuid("product_id").notNull().references(() => products.id),
  startDate: date("start_date").notNull(),
  endDate: date("end_date").notNull(),
  daysOfWeek: dayOfWeekEnum("days_of_week").array().notNull(),
  departureTime: time("departure_time").notNull(),
  returnTime: time("return_time").notNull(),          // fishing trips span 4-5 hours
  capacity: integer("capacity").notNull(),            // can differ from vessel default
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// ─── Schedule Prices ──────────────────────────────────────────────────────────
// Per-schedule price overrides. Takes precedence over product_prices at booking
// time. Enables weekday vs. weekend pricing by having separate schedules (e.g.
// Mon–Fri at $58, Sat–Sun at $62) each with their own price rows.
// Falls back to product_prices when no schedule-level price exists.

export const schedulePrices = pgTable("schedule_prices", {
  id: uuid("id").primaryKey().defaultRandom(),
  scheduleId: uuid("schedule_id").notNull().references(() => schedules.id),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  ticketType: ticketTypeEnum("ticket_type").notNull(),
  priceCents: integer("price_cents").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  unique().on(t.scheduleId, t.ticketType),
  index("schedule_prices_schedule_idx").on(t.scheduleId),
]);

// ─── Holiday Dates ────────────────────────────────────────────────────────────
// Dates that should be priced as weekend/holiday regardless of day of week.
// Labor Day (Mon), Memorial Day (Mon), July 4th (any), etc. The operator adds
// these via the admin dashboard; the weekend schedule's price rows then apply.

export const holidayDates = pgTable("holiday_dates", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  date: date("date").notNull(),
  label: text("label").notNull(),                    // "Labor Day 2026"
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  unique().on(t.operatorId, t.date),
]);

// ─── Trips ────────────────────────────────────────────────────────────────────
// Materialized individual departures. Written by the materialize-on-save logic
// and the admin re-materialize action. (schedule_id, departure_date) is unique.

export const trips = pgTable("trips", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  scheduleId: uuid("schedule_id").references(() => schedules.id), // null = one-off "Add a departure", not generated by a weekly pattern
  productId: uuid("product_id").notNull().references(() => products.id),
  vesselId: uuid("vessel_id").notNull().references(() => vessels.id),
  departureDate: date("departure_date").notNull(),
  startTime: timestamp("start_time", { withTimezone: true }).notNull(),
  endTime: timestamp("end_time", { withTimezone: true }).notNull(),
  capacity: integer("capacity").notNull(),
  seatsRemaining: integer("seats_remaining").notNull(),
  status: tripStatusEnum("status").notNull().default("scheduled"),
  statusChangedAt: timestamp("status_changed_at", { withTimezone: true }), // set by transitionTrips
  sailedAt: timestamp("sailed_at", { withTimezone: true }),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  cancellationReason: text("cancellation_reason"),
  boardingTime: time("boarding_time"),              // 06:30 board / 07:00 depart
  durationDay: integer("duration_day").notNull().default(0),
  durationHr: integer("duration_hr"),
  durationMin: integer("duration_min"),
  // Deprecated: never read or written. Superseded by onlineCutoffMinutes; drop
  // in a follow-up deploy once no running code selects it (expand, then contract).
  onlineCutoff: timestamp("online_cutoff", { withTimezone: true }),
  onlineCutoffMinutes: integer("online_cutoff_minutes"), // null = operator default
  depositPercentage: integer("deposit_percentage"), // null = pay in full
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  unique().on(t.scheduleId, t.departureDate),
  index("trips_operator_date_idx").on(t.operatorId, t.departureDate),
  check("trips_online_cutoff_minutes_check", sql`${t.onlineCutoffMinutes} >= 0`),
]);

// ─── Trip Overrides ───────────────────────────────────────────────────────────
// Admin-applied exceptions: cancellations or capacity changes for a specific trip.

export const tripOverrides = pgTable("trip_overrides", {
  id: uuid("id").primaryKey().defaultRandom(),
  tripId: uuid("trip_id").notNull().references(() => trips.id),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  cancelled: boolean("cancelled"),
  capacityOverride: integer("capacity_override"),
  reason: text("reason"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ─── Customers ────────────────────────────────────────────────────────────────
// Consumer-facing accounts. Email-based auth. Separate from staff — incompatible
// login mechanisms and different data (order history vs. boat assignment).

export const customers = pgTable("customers", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  email: text("email").notNull(),
  firstName: text("first_name"),
  lastName: text("last_name"),
  phone: text("phone"),
  passwordHash: text("password_hash"),               // null = guest checkout
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  unique().on(t.operatorId, t.email),
]);

// ─── Staff ────────────────────────────────────────────────────────────────────
// Admin and mate accounts. PIN-based auth (mates use tablet at gangway).

export const staff = pgTable("staff", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  name: text("name").notNull(),
  email: text("email").notNull(),
  pinHash: text("pin_hash"),                         // for mate tablet login
  passwordHash: text("password_hash"),               // for admin web login
  role: staffRoleEnum("role").notNull(),
  vesselId: uuid("vessel_id").references(() => vessels.id), // mates assigned to a boat
  active: boolean("active").notNull().default(true),
  // Sealed into the admin session at sign-in and compared on every request
  // (row 12, P5-1). Deactivating the account or setting a new password or
  // PIN adds one, which ends every session issued before.
  sessionVersion: integer("session_version").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  unique().on(t.operatorId, t.email),
]);

// ─── Bookings ────────────────────────────────────────────────────────────────
// One per customer purchase session. Can span multiple trips (multi-trip cart).
// Tickets hang off booking_items, not directly off bookings.

export const bookings = pgTable("bookings", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  customerId: uuid("customer_id").references(() => customers.id), // null = guest
  confirmationCode: text("confirmation_code").notNull().unique(),  // 6-char alphanumeric
  status: bookingStatusEnum("status").notNull().default("pending"),
  statusChangedAt: timestamp("status_changed_at", { withTimezone: true }), // set by transitionBookings
  stripePaymentIntentId: text("stripe_payment_intent_id").unique(),
  // The operator's Stripe account the PaymentIntent was created on (direct
  // charges, row 32). Every later call on it uses this, not the operator's
  // current account, which changes if the operator reconnects.
  stripeAccountId: text("stripe_account_id"),
  totalCents: integer("total_cents").notNull(),
  platformFeeCents: integer("platform_fee_cents").notNull(),       // $1.50 × ticket count
  groupDiscountCents: integer("group_discount_cents").notNull().default(0),
  // Added at checkout when the operator's fees aren't included (row 36); part of totalCents.
  bookingFeeCents: integer("booking_fee_cents").notNull().default(0),
  customerName: text("customer_name"),
  customerEmail: text("customer_email").notNull(),
  customerPhone: text("customer_phone"),
  notes: text("notes"),
  termsVersion: text("terms_version"),
  termsAcceptedAt: timestamp("terms_accepted_at"),
  holdExpiresAt: timestamp("hold_expires_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  index("bookings_operator_status_idx").on(t.operatorId, t.status),
  index("bookings_payment_intent_idx").on(t.stripePaymentIntentId),
]);

// ─── Booking Items ────────────────────────────────────────────────────────────
// One row per trip within a booking (multi-trip cart support).

export const bookingItems = pgTable("booking_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  bookingId: uuid("booking_id").notNull().references(() => bookings.id),
  tripId: uuid("trip_id").notNull().references(() => trips.id),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  subtotalCents: integer("subtotal_cents").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("booking_items_booking_idx").on(t.bookingId),
]);

// ─── Tickets ──────────────────────────────────────────────────────────────────
// One per passenger. Hangs off a booking_item (which points at the trip).

export const tickets = pgTable("tickets", {
  id: uuid("id").primaryKey().defaultRandom(),
  bookingItemId: uuid("booking_item_id").notNull().references(() => bookingItems.id),
  bookingId: uuid("booking_id").notNull().references(() => bookings.id),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  ticketType: ticketTypeEnum("ticket_type").notNull(),
  // What this ticket's share of the charge was: its fare minus its share of
  // any group discount (priceCart's netCents). Refunds pay this back.
  priceCents: integer("price_cents").notNull(),
  // The fare before any discount, for display. Null on tickets written before
  // it existed; read it as priceCents then.
  listPriceCents: integer("list_price_cents"),
  feeAmountCents: integer("fee_amount_cents").notNull().default(150), // snapshot at write time
  // This ticket's share of bookings.booking_fee_cents (row 36); the shares sum to it.
  bookingFeeCents: integer("booking_fee_cents").notNull().default(0),
  feeStatus: feeStatusEnum("fee_status").notNull().default("held"),
  passengerName: text("passenger_name"),
  qrPayload: text("qr_payload").notNull(),           // encodes ticket id for scanning
  status: ticketStatusEnum("status").notNull().default("held"),
  // Superseded by status; still written (true unless held/live) for code
  // deployed before it. Dropped in a later release.
  voided: boolean("voided").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ─── Check-ins ────────────────────────────────────────────────────────────────

export const checkIns = pgTable("check_ins", {
  id: uuid("id").primaryKey().defaultRandom(),
  ticketId: uuid("ticket_id").notNull().references(() => tickets.id),
  tripId: uuid("trip_id").notNull().references(() => trips.id),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  staffId: uuid("staff_id").references(() => staff.id),
  method: checkInMethodEnum("method").notNull(),
  note: text("note"),                                // for manual override (walk-ups, comps)
  checkedInAt: timestamp("checked_in_at", { withTimezone: true }).notNull().defaultNow(),
  syncedAt: timestamp("synced_at", { withTimezone: true }),  // null = originated offline
}, (t) => [
  unique().on(t.ticketId),                           // one check-in per ticket
  index("check_ins_trip_idx").on(t.tripId),
]);

// ─── Capacity Changes ─────────────────────────────────────────────────────────
// Audit log of captain-initiated capacity adjustments on a trip.

// Every change to trips.seats_remaining and trips.capacity, written by
// lib/inventory only. sum(delta) over a trip's rows reconciles to its
// seats_remaining; a recount row records any drift it corrected.
export const seatChangeReasonEnum = pgEnum("seat_change_reason", [
  "hold",          // seats taken for a new booking
  "release",       // an unpaid hold gave its seats back
  "refund",        // a paid ticket was refunded
  "trip_cancel",   // the trip was cancelled
  "capacity_edit", // staff changed the trip's capacity
  "recount",       // seats_remaining reset to capacity - seats taken
]);

export const capacityChanges = pgTable("capacity_changes", {
  id: uuid("id").primaryKey().defaultRandom(),
  tripId: uuid("trip_id").notNull().references(() => trips.id),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  staffId: uuid("staff_id").references(() => staff.id),
  // Capacity before and after; null on rows that only moved seats_remaining.
  previousCapacity: integer("previous_capacity"),
  newCapacity: integer("new_capacity"),
  // Change to seats_remaining (negative takes seats). Null on rows written
  // before the ledger existed.
  delta: integer("delta"),
  reason: seatChangeReasonEnum("reason"),
  seatsRemainingAfter: integer("seats_remaining_after"),
  bookingId: uuid("booking_id").references(() => bookings.id, { onDelete: "set null" }),
  ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "set null" }),
  changedAt: timestamp("changed_at").notNull().defaultNow(),
}, (t) => [
  index("capacity_changes_trip_idx").on(t.tripId),
]);

// ─── Fishing Reports ──────────────────────────────────────────────────────────
// Captain posts after each trip. One report per trip (unique on trip_id).
// photoUrls stored as Vercel Blob URLs. fishCounts is free-text species counts.

export const fishingReports = pgTable("fishing_reports", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  tripId: uuid("trip_id").notNull().references(() => trips.id).unique(),
  vesselId: uuid("vessel_id").notNull().references(() => vessels.id),
  staffId: uuid("staff_id").references(() => staff.id),
  catchSummary: text("catch_summary"),
  fishCounts: jsonb("fish_counts").$type<{ species: string; count: number }[]>().notNull().default([]),
  photoUrls: text("photo_urls").array().notNull().default([]),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  index("fishing_reports_operator_idx").on(t.operatorId),
  index("fishing_reports_vessel_idx").on(t.vesselId),
]);

// ─── Payments ─────────────────────────────────────────────────────────────────
// Stripe payment record. Written after payment_intent.succeeded webhook.

export const payments = pgTable("payments", {
  id: uuid("id").primaryKey().defaultRandom(),
  bookingId: uuid("booking_id").notNull().references(() => bookings.id).unique(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  stripePaymentIntentId: text("stripe_payment_intent_id").notNull().unique(),
  stripeChargeId: text("stripe_charge_id"),
  stripeAccountId: text("stripe_account_id"),     // the connected account the charge is on (row 32)
  stripeTransferId: text("stripe_transfer_id"),   // destination charges only (before row 32); unused, dropped later
  applicationFeeId: text("application_fee_id"),   // set when known; direct-charge fees are created asynchronously
  amountCents: integer("amount_cents").notNull(),
  applicationFeeCents: integer("application_fee_cents").notNull(),
  stripeFeeCents: integer("stripe_fee_cents"),    // Stripe's processing fee, paid by the operator (row 32)
  currency: text("currency").notNull().default("usd"),
  status: text("status").notNull(),
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ─── Domains ──────────────────────────────────────────────────────────────────
// Domain → operator_id mapping. An operator may have multiple domains
// (e.g. two websites) all pointing at the same operator record.

export const domains = pgTable("domains", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  domain: text("domain").notNull().unique(),         // e.g. "youroperator.com"
  primary: boolean("primary").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ─── Magic Link OTPs ──────────────────────────────────────────────────────────
// 6-digit one-time codes for email-based customer sign-in. Expires in 15 min.

export const magicLinkOtps = pgTable("magic_link_otps", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  email: text("email").notNull(),
  otpHash: text("otp_hash").notNull(),               // bcrypt hash of the 6-digit code
  expiresAt: timestamp("expires_at").notNull(),
  used: boolean("used").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// ─── Push Tokens ──────────────────────────────────────────────────────────────
// Expo push tokens for customer devices. Customer email is populated at checkout
// or sign-in so cancellation/reminder pushes can target the right devices.

export const pushTokens = pgTable("push_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  expoToken: text("expo_token").notNull(),
  customerId: uuid("customer_id").references(() => customers.id),
  customerEmail: text("customer_email"),             // denormalized for guest lookup
  active: boolean("active").notNull().default(true),
  notifyReminders: boolean("notify_reminders").notNull().default(true),
  notifyCancellations: boolean("notify_cancellations").notNull().default(true),
  notifyConfirmations: boolean("notify_confirmations").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  unique().on(t.operatorId, t.expoToken),
]);

// ─── Relations ────────────────────────────────────────────────────────────────

export const operatorsRelations = relations(operators, ({ many }) => ({
  vessels: many(vessels),
  products: many(products),
  schedules: many(schedules),
  trips: many(trips),
  customers: many(customers),
  staff: many(staff),
  bookings: many(bookings),
  domains: many(domains),
  holidayDates: many(holidayDates),
  pushTokens: many(pushTokens),
  fishingReports: many(fishingReports),
}));

export const vesselsRelations = relations(vessels, ({ one, many }) => ({
  operator: one(operators, { fields: [vessels.operatorId], references: [operators.id] }),
  products: many(products),
  trips: many(trips),
  staff: many(staff),
  fishingReports: many(fishingReports),
}));

export const productsRelations = relations(products, ({ one, many }) => ({
  operator: one(operators, { fields: [products.operatorId], references: [operators.id] }),
  vessel: one(vessels, { fields: [products.vesselId], references: [vessels.id] }),
  prices: many(productPrices),
  schedules: many(schedules),
  trips: many(trips),
}));

export const productPricesRelations = relations(productPrices, ({ one }) => ({
  product: one(products, { fields: [productPrices.productId], references: [products.id] }),
}));

export const schedulesRelations = relations(schedules, ({ one, many }) => ({
  operator: one(operators, { fields: [schedules.operatorId], references: [operators.id] }),
  product: one(products, { fields: [schedules.productId], references: [products.id] }),
  trips: many(trips),
  prices: many(schedulePrices),
}));

export const schedulePricesRelations = relations(schedulePrices, ({ one }) => ({
  schedule: one(schedules, { fields: [schedulePrices.scheduleId], references: [schedules.id] }),
  operator: one(operators, { fields: [schedulePrices.operatorId], references: [operators.id] }),
}));

export const holidayDatesRelations = relations(holidayDates, ({ one }) => ({
  operator: one(operators, { fields: [holidayDates.operatorId], references: [operators.id] }),
}));

export const tripsRelations = relations(trips, ({ one, many }) => ({
  operator: one(operators, { fields: [trips.operatorId], references: [operators.id] }),
  schedule: one(schedules, { fields: [trips.scheduleId], references: [schedules.id] }),
  product: one(products, { fields: [trips.productId], references: [products.id] }),
  vessel: one(vessels, { fields: [trips.vesselId], references: [vessels.id] }),
  overrides: many(tripOverrides),
  bookingItems: many(bookingItems),
  checkIns: many(checkIns),
  fishingReport: one(fishingReports, { fields: [trips.id], references: [fishingReports.tripId] }),
}));

export const tripOverridesRelations = relations(tripOverrides, ({ one }) => ({
  trip: one(trips, { fields: [tripOverrides.tripId], references: [trips.id] }),
  operator: one(operators, { fields: [tripOverrides.operatorId], references: [operators.id] }),
}));

export const customersRelations = relations(customers, ({ one, many }) => ({
  operator: one(operators, { fields: [customers.operatorId], references: [operators.id] }),
  bookings: many(bookings),
}));

export const staffRelations = relations(staff, ({ one, many }) => ({
  operator: one(operators, { fields: [staff.operatorId], references: [operators.id] }),
  vessel: one(vessels, { fields: [staff.vesselId], references: [vessels.id] }),
  checkIns: many(checkIns),
  fishingReports: many(fishingReports),
}));

export const bookingsRelations = relations(bookings, ({ one, many }) => ({
  operator: one(operators, { fields: [bookings.operatorId], references: [operators.id] }),
  customer: one(customers, { fields: [bookings.customerId], references: [customers.id] }),
  items: many(bookingItems),
  tickets: many(tickets),
  payment: one(payments, { fields: [bookings.id], references: [payments.bookingId] }),
}));

export const bookingItemsRelations = relations(bookingItems, ({ one, many }) => ({
  booking: one(bookings, { fields: [bookingItems.bookingId], references: [bookings.id] }),
  trip: one(trips, { fields: [bookingItems.tripId], references: [trips.id] }),
  operator: one(operators, { fields: [bookingItems.operatorId], references: [operators.id] }),
  tickets: many(tickets),
}));

export const ticketsRelations = relations(tickets, ({ one }) => ({
  bookingItem: one(bookingItems, { fields: [tickets.bookingItemId], references: [bookingItems.id] }),
  booking: one(bookings, { fields: [tickets.bookingId], references: [bookings.id] }),
  operator: one(operators, { fields: [tickets.operatorId], references: [operators.id] }),
  checkIn: one(checkIns, { fields: [tickets.id], references: [checkIns.ticketId] }),
}));

export const checkInsRelations = relations(checkIns, ({ one }) => ({
  ticket: one(tickets, { fields: [checkIns.ticketId], references: [tickets.id] }),
  trip: one(trips, { fields: [checkIns.tripId], references: [trips.id] }),
  operator: one(operators, { fields: [checkIns.operatorId], references: [operators.id] }),
  staff: one(staff, { fields: [checkIns.staffId], references: [staff.id] }),
}));

export const paymentsRelations = relations(payments, ({ one }) => ({
  booking: one(bookings, { fields: [payments.bookingId], references: [bookings.id] }),
  operator: one(operators, { fields: [payments.operatorId], references: [operators.id] }),
}));

export const domainsRelations = relations(domains, ({ one }) => ({
  operator: one(operators, { fields: [domains.operatorId], references: [operators.id] }),
}));

export const magicLinkOtpsRelations = relations(magicLinkOtps, ({ one }) => ({
  operator: one(operators, { fields: [magicLinkOtps.operatorId], references: [operators.id] }),
}));

export const pushTokensRelations = relations(pushTokens, ({ one }) => ({
  operator: one(operators, { fields: [pushTokens.operatorId], references: [operators.id] }),
  customer: one(customers, { fields: [pushTokens.customerId], references: [customers.id] }),
}));

export const fishingReportsRelations = relations(fishingReports, ({ one }) => ({
  operator: one(operators, { fields: [fishingReports.operatorId], references: [operators.id] }),
  trip: one(trips, { fields: [fishingReports.tripId], references: [trips.id] }),
  vessel: one(vessels, { fields: [fishingReports.vesselId], references: [vessels.id] }),
  staff: one(staff, { fields: [fishingReports.staffId], references: [staff.id] }),
}));

// ─── Rate Limits ───────────────────────────────────────────────────────────────
// One row per rate-limit bucket (e.g. "otp-request:ip:1.2.3.4").
// Cleaned up by the expire-pending-bookings cron via DELETE WHERE window_start
// is older than 1 day. No relations — standalone lookup table.

export const rateLimits = pgTable("rate_limits", {
  key: text("key").primaryKey(),
  count: integer("count").notNull().default(1),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull().defaultNow(),
});

// ─── Stripe events (inbox) ───────────────────────────────────────────────────
// Every webhook event, saved before it is acted on (row 10, AR-6). The webhook
// inserts the row (a duplicate delivery is a no-op on the primary key), then
// processes it; a retryable failure leaves processed_at null and the webhook
// answers 500 so Stripe redelivers. The expiry cron drains anything left over.
// Platform-level: an event names its operator only once it is resolved.

export const stripeEventOutcomeEnum = pgEnum("stripe_event_outcome", [
  "handled",      // acted on
  "ignored",      // not ours (another deployment's payment, a connected account's own event) or nothing to do
  "needs_review", // ours, but the app can't act on it safely: shown on the Money page
]);

export const stripeEvents = pgTable("stripe_events", {
  id: text("id").primaryKey(),                       // Stripe event id (evt_…)
  type: text("type").notNull(),
  account: text("account"),                          // set only on events from a connected account
  livemode: boolean("livemode").notNull(),
  stripeCreatedAt: timestamp("stripe_created_at", { withTimezone: true }).notNull(),
  payload: jsonb("payload").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  processedAt: timestamp("processed_at", { withTimezone: true }),
  outcome: stripeEventOutcomeEnum("outcome"),
  operatorId: uuid("operator_id").references(() => operators.id),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),   // a person dealt with a needs_review event
  resolvedBy: uuid("resolved_by").references(() => staff.id, { onDelete: "set null" }),
}, (t) => [
  index("stripe_events_unprocessed_idx").on(t.stripeCreatedAt).where(sql`${t.processedAt} is null`),
  index("stripe_events_operator_outcome_idx").on(t.operatorId, t.outcome),
]);

// ─── Stripe commands (outbox) ────────────────────────────────────────────────
// Every refund the app asks Stripe for, written in the same transaction as the
// ticket and seat changes it pays for, then sent (row 10, AR-6). The row id is
// the Stripe idempotency key and travels in the refund's metadata as
// command_id, so a retry sends the same request and a lost answer can be found
// again on Stripe. Unsent rows are retried by the expiry cron.

export const stripeCommandKindEnum = pgEnum("stripe_command_kind", [
  "refund",            // refund (part of) a PaymentIntent
  "fee_refund",        // refund (part of) the platform's application fee
  "transfer_reversal", // destination charges only (row 11); unused since row 32, kept until a contract migration
  "transfer",          // destination charges only (row 11); unused since row 32, kept until a contract migration
]);

export const stripeCommandStatusEnum = pgEnum("stripe_command_status", [
  "pending",   // written, not yet accepted by Stripe
  "sent",      // Stripe accepted it; a refund is confirmed when charge.refunded arrives
  "confirmed", // done
  "failed",    // Stripe refused it: shown on the Money page
]);

export const stripeCommands = pgTable("stripe_commands", {
  id: uuid("id").primaryKey(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  kind: stripeCommandKindEnum("kind").notNull(),
  bookingId: uuid("booking_id").references(() => bookings.id, { onDelete: "set null" }),
  reason: text("reason").notNull(),                  // admin_ticket_refund, trip_cancelled, auto_refund, dashboard_refund_fee, chargeback, dashboard_refund, chargeback_won
  targetId: text("target_id").notNull(),             // pi_… refund; fee_… (or ch_…, until the fee exists) fee refund
  stripeAccount: text("stripe_account"),             // the connected account a refund is made on (row 32); null = platform
  amountCents: integer("amount_cents"),              // null = everything left
  params: jsonb("params").notNull(),                 // the exact request sent to Stripe
  dedupeKey: text("dedupe_key").unique(),            // set when the same command could be queued twice
  status: stripeCommandStatusEnum("status").notNull().default("pending"),
  stripeObjectId: text("stripe_object_id"),          // re_…, fr_…, trr_… or tr_…
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),   // a person dealt with a failed command
  resolvedBy: uuid("resolved_by").references(() => staff.id, { onDelete: "set null" }),
}, (t) => [
  index("stripe_commands_status_idx").on(t.status, t.createdAt),
  index("stripe_commands_operator_status_idx").on(t.operatorId, t.status),
  index("stripe_commands_booking_idx").on(t.bookingId),
]);

// ─── Disputes (chargebacks) ──────────────────────────────────────────────────
// The read model of each chargeback on a booking (row 11), kept up to date by
// the charge.dispute.* handlers. The Money page and the passenger list read
// it. With direct charges (row 32), Stripe takes the disputed amount and its
// fee from the operator's own account; the app moves the tickets and returns
// the platform fee when a dispute is lost.

export const disputes = pgTable("disputes", {
  id: text("id").primaryKey(),                       // Stripe dispute id (du_…)
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  bookingId: uuid("booking_id").references(() => bookings.id, { onDelete: "set null" }),
  paymentIntentId: text("payment_intent_id").notNull(),
  chargeId: text("charge_id"),
  amountCents: integer("amount_cents").notNull(),
  reason: text("reason").notNull(),                  // Stripe's reason: fraudulent, product_not_received, …
  status: text("status").notNull(),                  // Stripe's status: warning_*, needs_response, under_review, won, lost
  respondBy: timestamp("respond_by", { withTimezone: true }),
  stripeFeeCents: integer("stripe_fee_cents"),       // Stripe's dispute fees net of any returned, set when it closes
  openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("disputes_operator_opened_idx").on(t.operatorId, t.openedAt),
  index("disputes_booking_idx").on(t.bookingId),
]);

// ─── Operator debts ──────────────────────────────────────────────────────────
// Unused since row 32: with direct charges Stripe takes a chargeback's fee from
// the operator itself. Kept until a contract migration drops it.
// Money an operator owes the platform: the Stripe fee on a chargeback (row 11).
// Standard connected accounts can't be debited, so a debt is collected by
// adding it to the platform fee on the operator's next booking: reserved to
// that booking at checkout, collected when its payment succeeds, and owed
// again if the booking is cancelled unpaid.

export const operatorDebtKindEnum = pgEnum("operator_debt_kind", [
  "dispute_fee", // Stripe's fee on a chargeback
]);

export const operatorDebtStatusEnum = pgEnum("operator_debt_status", [
  "owed",      // waiting for the operator's next booking
  "reserved",  // added to the platform fee of booking_id, which isn't paid yet
  "collected", // booking_id's payment carried it
]);

export const operatorDebts = pgTable("operator_debts", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").notNull().references(() => operators.id),
  kind: operatorDebtKindEnum("kind").notNull(),
  disputeId: text("dispute_id").references(() => disputes.id).unique(),
  amountCents: integer("amount_cents").notNull(),
  status: operatorDebtStatusEnum("status").notNull().default("owed"),
  bookingId: uuid("booking_id").references(() => bookings.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  collectedAt: timestamp("collected_at", { withTimezone: true }),
}, (t) => [
  index("operator_debts_operator_status_idx").on(t.operatorId, t.status, t.createdAt),
  index("operator_debts_booking_idx").on(t.bookingId),
]);

// ─── Platform users ──────────────────────────────────────────────────────────
// Named accounts for the platform console (/platform), which creates
// operators (row 12, AR-9). Signed in with email and password, as admins are.
// PLATFORM_SECRET only creates the first account; after that it is the key
// every platform session is bound to, so changing it signs everyone out.

export const platformUsers = pgTable("platform_users", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  active: boolean("active").notNull().default(true),
  sessionVersion: integer("session_version").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ─── Audit log ───────────────────────────────────────────────────────────────
// Who changed money, seats or settings (row 12, AR-9). Each command writes its
// row in the transaction that makes the change. target_id is text with no
// foreign key, so the row outlives what it describes.

export const auditActorKindEnum = pgEnum("audit_actor_kind", [
  "staff",    // an operator's admin (web) or mate (app); actor_id is staff.id
  "platform", // a platform console user; actor_id is platform_users.id
  "customer", // a customer signed in by email code; actor_id is customers.id
  "system",   // a scheduled job; actor_id names it
  "stripe",   // a Stripe event; actor_id is its evt_… id
]);

export const auditLog = pgTable("audit_log", {
  id: uuid("id").primaryKey().defaultRandom(),
  operatorId: uuid("operator_id").references(() => operators.id),
  actorKind: auditActorKindEnum("actor_kind").notNull(),
  actorId: text("actor_id"),
  action: text("action").notNull(),
  targetTable: text("target_table").notNull(),
  targetId: text("target_id"),
  before: jsonb("before"),
  after: jsonb("after"),
  reason: text("reason"),
  requestId: text("request_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("audit_log_operator_created_idx").on(t.operatorId, t.createdAt),
  index("audit_log_target_idx").on(t.targetTable, t.targetId),
  index("audit_log_actor_idx").on(t.actorKind, t.actorId, t.createdAt),
]);
