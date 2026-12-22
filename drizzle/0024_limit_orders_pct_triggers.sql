ALTER TABLE "conditional_orders" ADD COLUMN "trigger_basis" text;--> statement-breakpoint
ALTER TABLE "conditional_orders" ADD COLUMN "trigger_pct" numeric;--> statement-breakpoint
ALTER TABLE "manual_orders" ADD COLUMN "limit_price" numeric;--> statement-breakpoint
ALTER TABLE "manual_orders" ADD COLUMN "fills" jsonb DEFAULT '[]'::jsonb NOT NULL;