-- The AI cron claims documents first, then images, each in queue order. One index range per kind
-- keeps a claim at a few rows read even with thousands of image jobs waiting (#14).
CREATE INDEX ai_jobs_state_kind_created_idx ON ai_jobs (state, kind, created_at);
