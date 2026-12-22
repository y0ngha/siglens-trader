CREATE TABLE "conditional_orders" (
	"id" serial PRIMARY KEY NOT NULL,
	"broker" text DEFAULT 'toss' NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"quantity" integer NOT NULL,
	"condition" text NOT NULL,
	"trigger_price" numeric,
	"status" text DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"fired_price" numeric,
	"manual_order_id" integer,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"user_id" uuid
);
--> statement-breakpoint
ALTER TABLE "conditional_orders" ADD CONSTRAINT "conditional_orders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_conditional_orders_status" ON "conditional_orders" USING btree ("status","expires_at");