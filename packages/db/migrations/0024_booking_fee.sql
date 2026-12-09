ALTER TABLE "bookings" ADD COLUMN "booking_fee_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "operators" ADD COLUMN "fees_included" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "booking_fee_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
COMMENT ON COLUMN "operators"."fees_included" IS 'true: the fare includes the platform fee and card processing, which the operator pays. false: checkout adds one booking fee covering both, so the operator keeps the full fare (row 36). Replaces fee_bearer / fee_display.';--> statement-breakpoint
COMMENT ON COLUMN "bookings"."booking_fee_cents" IS 'The booking fee added at checkout when the operator''s fees are not included (row 36); part of total_cents. 0 when included.';--> statement-breakpoint
COMMENT ON COLUMN "tickets"."booking_fee_cents" IS 'This ticket''s share of bookings.booking_fee_cents: its platform fee plus its share of the card processing part. The shares sum to the booking''s.';--> statement-breakpoint
COMMENT ON COLUMN "operators"."fee_bearer" IS 'Unused since row 36 (see fees_included); dropped in a later migration.';--> statement-breakpoint
COMMENT ON COLUMN "operators"."fee_display" IS 'Unused since row 36 (see fees_included); dropped in a later migration.';
