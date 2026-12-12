CREATE TABLE "ledger_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"amount" integer NOT NULL,
	"entry_type" text NOT NULL,
	"turn_id" uuid,
	"idempotency_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_entry_type_valid" CHECK ("ledger_entries"."entry_type" IN ('credit','debit','refund')),
	CONSTRAINT "ledger_sign_rule" CHECK (("ledger_entries"."entry_type" = 'debit') = ("ledger_entries"."amount" < 0)),
	CONSTRAINT "ledger_credit_has_no_turn" CHECK (("ledger_entries"."entry_type" = 'credit') = ("ledger_entries"."turn_id" IS NULL)),
	CONSTRAINT "ledger_credit_has_key" CHECK (("ledger_entries"."entry_type" = 'credit') = ("ledger_entries"."idempotency_key" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "turns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text NOT NULL,
	"cost" integer NOT NULL,
	"body" text,
	"failure_reason" text,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "turns_user_key_uq" UNIQUE("user_id","idempotency_key"),
	CONSTRAINT "turns_status_valid" CHECK ("turns"."status" IN ('generating','completed','refunded')),
	CONSTRAINT "turns_cost_positive" CHECK ("turns"."cost" > 0),
	CONSTRAINT "turns_completed_has_body" CHECK ("turns"."status" <> 'completed' OR "turns"."body" IS NOT NULL),
	CONSTRAINT "turns_generating_has_lease" CHECK ("turns"."status" <> 'generating' OR "turns"."lease_expires_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "wallets" (
	"user_id" text PRIMARY KEY NOT NULL,
	"balance" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallets_balance_non_negative" CHECK ("wallets"."balance" >= 0)
);
--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_user_id_wallets_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."wallets"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_turn_id_turns_id_fk" FOREIGN KEY ("turn_id") REFERENCES "public"."turns"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "turns_user_id_wallets_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."wallets"("user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_credit_key_uq" ON "ledger_entries" USING btree ("user_id","idempotency_key") WHERE "ledger_entries"."entry_type" = 'credit';--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_debit_turn_uq" ON "ledger_entries" USING btree ("turn_id") WHERE "ledger_entries"."entry_type" = 'debit';--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_refund_turn_uq" ON "ledger_entries" USING btree ("turn_id") WHERE "ledger_entries"."entry_type" = 'refund';--> statement-breakpoint
CREATE INDEX "turns_stale_idx" ON "turns" USING btree ("lease_expires_at") WHERE "turns"."status" = 'generating';