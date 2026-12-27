-- 0204 added setup and setup_at to research_companion, but the app's role may update that table by
-- column only (0112, 0196): every companion hello carrying a Setup report then failed with
-- "permission denied for table research_companion".
GRANT UPDATE ("setup", "setup_at") ON "research_companion" TO tm_app;
