-- Reflection retry budget: a transcript that never yields usable model output stops being
-- retried instead of blocking the queue. Mirrors src/domain/episode/sqlite-store.ts.
ALTER TABLE episode ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
