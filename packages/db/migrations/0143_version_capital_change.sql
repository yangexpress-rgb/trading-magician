-- A version that changed the strategy's initial capital (N535, ADR 0148): at Start,
-- from the editor (also while runs are live), or when the field was first filled
-- in from a running run. Version history marks it as a capital change.
ALTER TABLE "strategy_version" ADD COLUMN "capital_change" boolean DEFAULT false NOT NULL;