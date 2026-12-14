CREATE TABLE jev_assessment_attempts (
  attempt_id TEXT PRIMARY KEY,
  assessment_type TEXT NOT NULL CHECK (assessment_type IN ('capture_on_demand', 'playlist_readiness')),
  attempted_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  model TEXT,
  error_status INTEGER CHECK (error_status IS NULL OR error_status BETWEEN 400 AND 599),
  CHECK ((outcome = 'succeeded' AND error_status IS NULL) OR outcome = 'failed')
);

CREATE INDEX jev_assessment_attempts_type_time_idx
  ON jev_assessment_attempts(assessment_type, attempted_at DESC);
