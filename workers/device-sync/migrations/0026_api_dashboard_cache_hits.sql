ALTER TABLE capture_jobs ADD COLUMN api_cache_hit_count INTEGER NOT NULL DEFAULT 0 CHECK (api_cache_hit_count >= 0);
