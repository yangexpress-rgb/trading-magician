ALTER TABLE "list_layout" ADD COLUMN "sort" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "list_layout" ADD COLUMN "filters" jsonb;