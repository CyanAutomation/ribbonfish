ALTER TABLE capture_decisions ADD COLUMN policy_version TEXT NOT NULL DEFAULT 'legacy';

ALTER TABLE capture_quality_reviews ADD COLUMN reason TEXT
  CHECK (reason IN ('loading', 'missing_content', 'authentication', 'layout', 'other'));

ALTER TABLE capture_duration_samples ADD COLUMN browser_ms_header_status TEXT NOT NULL DEFAULT 'legacy_unknown'
  CHECK (browser_ms_header_status IN ('present', 'missing', 'invalid', 'unavailable', 'legacy_unknown'));
