CREATE TABLE "pricing" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"price_per_turn" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pricing_single_row" CHECK ("pricing"."id"),
	CONSTRAINT "pricing_price_positive" CHECK ("pricing"."price_per_turn" > 0)
);
--> statement-breakpoint
CREATE TABLE "pricing_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"previous_price_per_turn" integer NOT NULL,
	"price_per_turn" integer NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pricing_changes_price_positive" CHECK ("pricing_changes"."price_per_turn" > 0 AND "pricing_changes"."previous_price_per_turn" > 0)
);
--> statement-breakpoint
-- 처음 가격. 과제의 "메시지 한 번에 코인 10".
INSERT INTO "pricing" ("id", "price_per_turn") VALUES (true, 10);
