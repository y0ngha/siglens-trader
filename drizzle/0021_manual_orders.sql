CREATE TABLE "manual_orders" (
	"id" serial PRIMARY KEY NOT NULL,
	"broker" text DEFAULT 'toss' NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"quantity" integer NOT NULL,
	"status" text NOT NULL,
	"filled_quantity" integer DEFAULT 0 NOT NULL,
	"filled_price" numeric,
	"broker_order_id" text,
	"client_order_id" text NOT NULL,
	"reject_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"user_id" uuid,
	CONSTRAINT "manual_orders_client_order_id_unique" UNIQUE("client_order_id")
);
--> statement-breakpoint
ALTER TABLE "manual_orders" ADD CONSTRAINT "manual_orders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_manual_orders_broker_created" ON "manual_orders" USING btree ("broker","created_at");