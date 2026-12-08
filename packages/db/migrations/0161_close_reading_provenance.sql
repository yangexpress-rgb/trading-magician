-- Where each close reading's values came from (N652, ADR 0176): feed and bars, kept at decision time.
ALTER TABLE "machine_close_decision" ADD COLUMN "provenance" jsonb;
