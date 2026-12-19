CREATE TABLE "sec_time_correction" (
	"table_name" text NOT NULL,
	"row_key" text NOT NULL,
	"old_at" timestamp with time zone NOT NULL,
	"new_at" timestamp with time zone NOT NULL,
	"applied" boolean NOT NULL,
	"corrected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sec_time_correction_pk" PRIMARY KEY("table_name","row_key")
);
--> statement-breakpoint
-- N797: EDGAR's acceptanceDateTime is UTC, but it was read as New York wall
-- time, so every stored acceptance time is 4-5 hours late. Each stored time
-- is read back as the UTC clock it came from. A corrected time outside
-- EDGAR's hours (06:00-22:00 New York) can't be right, so that row is left as
-- it was (applied = false). Times that are the 17:30 filing-date stand-in
-- were never read from EDGAR and are not touched. Every value before and
-- after is kept in sec_time_correction, so the change can be undone.
INSERT INTO "sec_time_correction" ("table_name", "row_key", "old_at", "new_at", "applied")
SELECT 'earnings_release', r."id"::text, r."announced_at", f."at",
       (f."at" AT TIME ZONE 'America/New_York')::time BETWEEN '06:00' AND '22:00'
FROM "earnings_release" r
CROSS JOIN LATERAL (SELECT (r."announced_at" AT TIME ZONE 'America/New_York') AT TIME ZONE 'UTC' AS "at") f
WHERE r."time_known";
--> statement-breakpoint
INSERT INTO "sec_time_correction" ("table_name", "row_key", "old_at", "new_at", "applied")
SELECT 'earnings_sue', s."symbol" || '|' || s."fiscal_quarter_end", s."announced_at", c."new_at", c."applied"
FROM "earnings_sue" s
JOIN "earnings_release" r ON r."symbol" = s."symbol" AND r."fiscal_quarter_end" = s."fiscal_quarter_end"
JOIN "sec_time_correction" c ON c."table_name" = 'earnings_release' AND c."row_key" = r."id"::text
WHERE s."announced_at" = r."announced_at";
--> statement-breakpoint
INSERT INTO "sec_time_correction" ("table_name", "row_key", "old_at", "new_at", "applied")
SELECT 'deal_status_history', h."id"::text, h."changed_at", f."at",
       (f."at" AT TIME ZONE 'America/New_York')::time BETWEEN '06:00' AND '22:00'
FROM "deal_status_history" h
CROSS JOIN LATERAL (SELECT (h."changed_at" AT TIME ZONE 'America/New_York') AT TIME ZONE 'UTC' AS "at") f
WHERE (h."changed_at" AT TIME ZONE 'America/New_York')::time <> '17:30:00';
--> statement-breakpoint
INSERT INTO "sec_time_correction" ("table_name", "row_key", "old_at", "new_at", "applied")
SELECT 'fundamental_observation', o."cik" || '|' || o."field" || '|' || o."accession", o."available_from", f."at",
       (f."at" AT TIME ZONE 'America/New_York')::time BETWEEN '06:00' AND '22:00'
FROM "fundamental_observation" o
CROSS JOIN LATERAL (SELECT (o."available_from" AT TIME ZONE 'America/New_York') AT TIME ZONE 'UTC' AS "at") f
WHERE (o."available_from" AT TIME ZONE 'America/New_York')::time <> '17:30:00';
--> statement-breakpoint
UPDATE "earnings_release" r
SET "announced_at" = c."new_at", "announced_date" = (c."new_at" AT TIME ZONE 'America/New_York')::date
FROM "sec_time_correction" c
WHERE c."table_name" = 'earnings_release' AND c."row_key" = r."id"::text AND c."applied";
--> statement-breakpoint
UPDATE "earnings_sue" s
SET "announced_at" = c."new_at"
FROM "sec_time_correction" c
WHERE c."table_name" = 'earnings_sue' AND c."row_key" = s."symbol" || '|' || s."fiscal_quarter_end" AND c."applied";
--> statement-breakpoint
UPDATE "deal_status_history" h
SET "changed_at" = c."new_at", "changed_date" = (c."new_at" AT TIME ZONE 'America/New_York')::date
FROM "sec_time_correction" c
WHERE c."table_name" = 'deal_status_history' AND c."row_key" = h."id"::text AND c."applied";
--> statement-breakpoint
UPDATE "fundamental_observation" o
SET "available_from" = c."new_at"
FROM "sec_time_correction" c
WHERE c."table_name" = 'fundamental_observation'
  AND c."row_key" = o."cik" || '|' || o."field" || '|' || o."accession" AND c."applied";
