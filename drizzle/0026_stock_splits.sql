CREATE TABLE "price_marks" (
	"symbol" text PRIMARY KEY NOT NULL,
	"price" numeric NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"prior_close" numeric
);
--> statement-breakpoint
CREATE TABLE "stock_splits" (
	"id" serial PRIMARY KEY NOT NULL,
	"symbol" text NOT NULL,
	"split_date" text NOT NULL,
	"numerator" numeric NOT NULL,
	"denominator" numeric NOT NULL,
	"share_factor" numeric NOT NULL,
	"effective_at" timestamp with time zone NOT NULL,
	"detail" jsonb NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	"orders_at" timestamp with time zone,
	"settled_brokers" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "conditional_orders" ADD COLUMN "set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conditional_orders" ADD COLUMN "ref_price" numeric;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_stock_splits_symbol_date" ON "stock_splits" USING btree ("symbol","split_date");