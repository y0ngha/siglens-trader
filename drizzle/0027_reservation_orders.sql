ALTER TABLE "conditional_orders" ADD COLUMN "request_id" text;--> statement-breakpoint
ALTER TABLE "manual_orders" ADD COLUMN "cancel_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "manual_orders" ADD COLUMN "condition_id" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_conditional_orders_request" ON "conditional_orders" USING btree ("request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_manual_orders_open_condition" ON "manual_orders" USING btree ("condition_id") WHERE "manual_orders"."resolved_at" is null;