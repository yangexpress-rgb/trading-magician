-- N499 (ADR 0143): each pattern occurrence keeps its own event-study path, and
-- the Local Companion's factor coverage report has a one-row home, so the cloud
-- stops reading its copy of the factor store while research runs on the companion.
ALTER TABLE pattern_occurrence ADD COLUMN path real[];
--> statement-breakpoint
GRANT UPDATE (path) ON TABLE pattern_occurrence TO tm_secrets;
--> statement-breakpoint
CREATE TABLE factor_coverage_report (
    id smallint DEFAULT 1 NOT NULL,
    report jsonb NOT NULL,
    made_at timestamp with time zone NOT NULL,
    source text NOT NULL,
    CONSTRAINT factor_coverage_report_one CHECK ((id = 1)),
    CONSTRAINT factor_coverage_report_pkey PRIMARY KEY (id)
);
--> statement-breakpoint
GRANT SELECT ON TABLE factor_coverage_report TO tm_app;
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE ON TABLE factor_coverage_report TO tm_secrets;
