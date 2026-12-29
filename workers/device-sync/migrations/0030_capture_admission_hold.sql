CREATE TABLE capture_admission_control (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  changed_at INTEGER NOT NULL DEFAULT 0,
  changed_by TEXT NOT NULL DEFAULT 'migration'
);

INSERT INTO capture_admission_control (singleton, paused, changed_at, changed_by)
VALUES (1, 0, 0, 'migration');

CREATE TRIGGER capture_jobs_admission_guard
BEFORE INSERT ON capture_jobs
WHEN NOT EXISTS (
  SELECT 1 FROM capture_admission_control WHERE singleton = 1 AND paused = 0
)
BEGIN
  SELECT RAISE(ABORT, 'capture_admission_paused');
END;
