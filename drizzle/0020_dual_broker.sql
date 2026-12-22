DROP INDEX "idx_positions_symbol_open";--> statement-breakpoint
ALTER TABLE "cron_runs" ADD COLUMN "broker" text DEFAULT 'toss' NOT NULL;--> statement-breakpoint
ALTER TABLE "order_tracking" ADD COLUMN "broker" text DEFAULT 'toss' NOT NULL;--> statement-breakpoint
ALTER TABLE "pending_orders" ADD COLUMN "broker" text DEFAULT 'toss' NOT NULL;--> statement-breakpoint
ALTER TABLE "positions" ADD COLUMN "broker" text DEFAULT 'toss' NOT NULL;--> statement-breakpoint
ALTER TABLE "trades" ADD COLUMN "broker" text DEFAULT 'toss' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_positions_broker_symbol_open" ON "positions" USING btree ("broker","symbol") WHERE status = 'open';